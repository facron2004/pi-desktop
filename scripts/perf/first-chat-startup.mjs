/**
 * First-conversation startup cost: cold Pi spawn vs claiming the startup standby.
 *
 * The old launch waited until the window painted and the renderer ran
 * `bootstrap()` before `runtime:ensure` spawned Pi and loaded all 11 desktop
 * extensions (~500–900 ms on a quiet machine, 1.5–4.1 s on heavier profiles).
 * Pre-booting one standby Pi process in the main process while Electron brings
 * up the window lets the first conversation's `runtime:ensure` claim an already
 * ready runtime purely in memory with zero child spawns.
 *
 * This benchmark runs the app's real `SessionSupervisor`, `PiRuntime`,
 * `registerIpc` (`runtime:ensure`), and bundled Pi CLI with all 11 desktop
 * extensions in paired rounds, then verifies every claimed runtime answers a
 * live `get_state` RPC.
 *
 *   node scripts/perf/first-chat-startup.mjs
 *   node scripts/perf/first-chat-startup.mjs --model  # loopback first request
 *   node scripts/perf/first-chat-startup.mjs --prefix # long tool history across prompts
 *   node scripts/perf/first-chat-startup.mjs --prefix --resume # reopen after relocating Pi
 *   node scripts/perf/first-chat-startup.mjs --prefix --warm # active refresh and idle stop
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildToolTypes } from '../build-tool-types.mts'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

// Count real Pi child process spawns across both node:child_process and cross-spawn.
const nodeChildProcess = require('node:child_process')
const realSpawn = nodeChildProcess.spawn
let spawnCount = 0
let disableProviderWarmup = false
let fixturePackageDir
nodeChildProcess.spawn = function countedSpawn(command, args, options) {
  spawnCount += 1
  if (disableProviderWarmup && options?.env?.PI_DESKTOP_BUNDLED_CLI) {
    options = { ...options, env: { ...options.env, PI_DESKTOP_BUNDLED_CLI: '' } }
  }
  if (fixturePackageDir && options?.env?.PI_DESKTOP_BUNDLED_CLI) {
    options = { ...options, env: { ...options.env, PI_PACKAGE_DIR: fixturePackageDir } }
  }
  return realSpawn.call(this, command, args, options)
}
syncBuiltinESMExports()

const tempRoot = (() => {
  const raw = tmpdir()
  try {
    return realpathSync.native(raw)
  } catch {
    return raw
  }
})()

const work = mkdtempSync(path.join(tempRoot, 'first-chat-startup-'))
const userData = path.join(work, 'userData')
const workspace = path.join(work, 'workspace')
const agentDir = path.join(work, 'agent')
const sessionDir = path.join(agentDir, 'sessions')
mkdirSync(userData, { recursive: true })
mkdirSync(workspace, { recursive: true })
mkdirSync(sessionDir, { recursive: true })

// Stub local provider so Pi boots with a deterministic model and never touches network.
writeFileSync(
  path.join(agentDir, 'models.json'),
  JSON.stringify({
    providers: {
      fixture: {
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:1/v1',
        apiKey: 'local-perf',
        models: [
          {
            id: 'bench',
            contextWindow: 32000,
            maxTokens: 1024,
            reasoning: false,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
          }
        ]
      }
    }
  }),
  'utf8'
)
writeFileSync(
  path.join(userData, 'settings.json'),
  JSON.stringify({
    workspaces: [{ id: 'ws-bench', path: workspace, name: 'workspace', lastOpenedAt: 1 }],
    activeWorkspaceId: 'ws-bench',
    model: 'fixture/bench',
    thinkingLevel: 'off',
    permissionMode: 'full',
    trustProject: false,
    desktopNotifications: false,
    memoriesEnabled: false
  }),
  'utf8'
)

// A memory-rich shape for the standby claim: the same fixture with
// memoriesEnabled and a populated store, which is what a machine that has
// used memory extraction pays. The claim must hit the summary cache the
// pre-boot's render filled instead of re-rendering the whole store.
const baseSettings = {
  workspaces: [{ id: 'ws-bench', path: workspace, name: 'workspace', lastOpenedAt: 1 }],
  activeWorkspaceId: 'ws-bench',
  model: 'fixture/bench',
  thinkingLevel: 'off',
  permissionMode: 'full',
  trustProject: false,
  desktopNotifications: false
}
const seedMemoryStore = () => {
  mkdirSync(path.join(userData, 'memories'), { recursive: true })
  const entries = []
  const KINDS = ['preference', 'environment', 'knowledge', 'failure']
  for (let i = 0; i < 200; i += 1) {
    entries.push({
      id: `mem-${i}`,
      text: `Memory ${i}: the reader prefers the compact bubble, the ruled table and the lifted code sheet, and this line is long enough to look like a real extracted memory of a workspace habit.`,
      kind: KINDS[i % KINDS.length],
      scope: i % 3 === 0 ? 'global' : 'project',
      ...(i % 3 === 0 ? {} : { projectPath: workspace, projectName: 'workspace' }),
      source: 'memory-extraction',
      createdAt: 1_700_000_000_000 + i,
      updatedAt: 1_700_000_100_000 + i
    })
  }
  writeFileSync(
    path.join(userData, 'memories', 'memories.json'),
    JSON.stringify({ version: 1, updatedAt: Date.now(), entries }),
    'utf8'
  )
}

process.env.PI_CODING_AGENT_DIR = agentDir
process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir
process.env.PI_DESKTOP_BOOT_TRACE = '0'
process.env.PI_DESKTOP_RPC_TRACE = '0'
delete process.env.PI_DESKTOP_STANDBY
delete process.env.PI_DESKTOP_SESSION
delete process.env.PI_DESKTOP_SETTINGS
delete process.env.PI_DESKTOP_EXPORT

const mockElectron = path.join(work, 'mock-electron.mjs')
writeFileSync(
  mockElectron,
  `import path from 'node:path'
const userData = ${JSON.stringify(userData)}
const appRoot = ${JSON.stringify(root)}
export const ipcHandlers = new Map()
export const app = {
  getPath: (name) => (name === 'userData' ? userData : path.join(userData, name)),
  getAppPath: () => appRoot,
  isPackaged: false,
  getVersion: () => '0.17.7',
  setAppUserModelId: () => {},
  whenReady: () => Promise.resolve(),
  on: () => {},
  exit: () => {},
  quit: () => {},
  requestSingleInstanceLock: () => true
}
export const ipcMain = {
  handle: (channel, handler) => ipcHandlers.set(channel, handler),
  removeHandler: (channel) => ipcHandlers.delete(channel),
  on: () => {},
  removeListener: () => {}
}
export const BrowserWindow = class { static getAllWindows() { return [] } isDestroyed() { return false } }
export const webContents = { getAllWebContents: () => [] }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePath: undefined }) }
export const shell = { openPath: async () => '', openExternal: async () => {}, showItemInFolder: () => {} }
export const nativeTheme = { shouldUseDarkColors: false, on: () => {} }
export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }), createFromDataURL: () => ({ isEmpty: () => true }) }
export const clipboard = { readText: () => '', writeText: () => {} }
export const powerSaveBlocker = { start: () => 1, stop: () => {}, isStarted: () => false }
export const Menu = { buildFromTemplate: () => ({}), setApplicationMenu: () => {} }
export const Tray = class { destroy() {} }
export const Notification = class { static isSupported() { return false } show() {} on() {} }
export const screen = { getAllDisplays: () => [], getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }) }
export const session = { defaultSession: { setPermissionRequestHandler: () => {}, setPermissionCheckHandler: () => {} }, fromPartition: () => ({ setPermissionRequestHandler: () => {}, setPermissionCheckHandler: () => {} }) }
export default { app, ipcMain, BrowserWindow, webContents, dialog, shell, nativeTheme, nativeImage, clipboard, powerSaveBlocker, Menu, Tray, Notification, screen, session }
`,
  'utf8'
)

const toolTypes = buildToolTypes(root)
const bundle = path.join(work, 'harness.mjs')
await esbuild.build({
  define: { __PI_TOOL_TYPES__: JSON.stringify(toolTypes) },
  stdin: {
    contents: `
export { SessionSupervisor } from './src/main/pi/supervisor'
export { PiRuntime, cleanupStaticExtensionCache, ensureStaticExtensionFiles } from './src/main/pi/runtime'
export { registerIpc, prebootStartupConversation, standbyConfigFingerprint } from './src/main/ipc'
export { SettingsStore } from './src/main/settings'
export { MemoryStore } from './src/main/memory/store'
export { MemoryService } from './src/main/memory/service'
export { ipcHandlers } from 'electron'
`,
    resolveDir: root,
    sourcefile: 'first-chat-startup-entry.ts',
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: {
    '@shared': path.join(root, 'src', 'shared'),
    electron: mockElectron
  }
})

const {
  SessionSupervisor,
  PiRuntime,
  cleanupStaticExtensionCache,
  ensureStaticExtensionFiles,
  registerIpc,
  prebootStartupConversation,
  SettingsStore,
  MemoryStore,
  MemoryService,
  ipcHandlers
} = await import(pathToFileURL(bundle).href)

const median = (values) => {
  const sorted = [...values].sort((left, right) => left - right)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
const roundMs = (value) => Math.round(value * 1000) / 1000

const settings = new SettingsStore()
const memoryStore = new MemoryStore(path.join(userData, 'memories'))
const memory = new MemoryService(memoryStore, () => settings.get())

function createSupervisor(withCapabilities = false) {
  return new SessionSupervisor(
    () =>
      new PiRuntime({
        getTrustProject: () => false,
        getPermissionMode: () => 'full',
        getComputerUse: () => withCapabilities,
        getBrowserUse: () => withCapabilities,
        getSkillContext: () => 'on-demand',
        getDefaultPlanMode: () => false
      }),
    path.join(userData, 'cwd-gate')
  )
}

function wireEnsure(supervisor) {
  ipcHandlers.clear()
  registerIpc({
    settings,
    supervisor,
    getWindow: () => null,
    terminals: { create: () => ({}) },
    memory
  })
  const handler = ipcHandlers.get('runtime:ensure')
  assert.ok(handler, 'runtime:ensure IPC handler must be registered')
  return handler
}

async function runColdOnce(index) {
  const supervisor = createSupervisor()
  const ensureIpc = wireEnsure(supervisor)
  const key = `draft:cold-${index}`
  try {
    const spawnsBefore = spawnCount
    const started = performance.now()
    const result = await ensureIpc({}, {
      sessionKey: key,
      cwd: workspace,
      model: 'fixture/bench',
      thinkingLevel: 'off',
      prewarm: true
    })
    const ms = performance.now() - started
    const spawns = spawnCount - spawnsBefore
    assert.deepEqual(result, { ok: true }, `cold ensure failed: ${JSON.stringify(result)}`)
    assert.equal(spawns, 1, `cold ensure expected 1 Pi spawn, got ${spawns}`)
    const state = await supervisor.request(key, 'get_state', {}, 10_000)
    assert.ok(state && typeof state.sessionId === 'string' && state.sessionId.length > 0)
    return { ms, spawns }
  } finally {
    await supervisor.stop()
  }
}

async function runStandbyOnce(index) {
  const supervisor = createSupervisor()
  const ensureIpc = wireEnsure(supervisor)
  const key = `draft:standby-${index}`
  let statusReady = false
  supervisor.on('status', (payload) => {
    if (payload.ownerId === key && payload.status.phase === 'ready') statusReady = true
  })
  try {
    const prebooted = await prebootStartupConversation({ settings, supervisor, memory })
    assert.equal(prebooted, true, 'prebootStartupConversation must start a standby runtime')
    await supervisor.waitForStandby()
    assert.equal(supervisor.isStandbyReady(), true, 'standby runtime must be ready before claim')

    const spawnsBefore = spawnCount
    const started = performance.now()
    const result = await ensureIpc({}, {
      sessionKey: key,
      cwd: workspace,
      model: 'fixture/bench',
      thinkingLevel: 'off',
      prewarm: true
    })
    const ms = performance.now() - started
    const spawnsDuringEnsure = spawnCount - spawnsBefore
    assert.deepEqual(result, { ok: true }, `standby ensure failed: ${JSON.stringify(result)}`)
    assert.equal(spawnsDuringEnsure, 0, `standby claim must spawn 0 processes, got ${spawnsDuringEnsure}`)
    assert.equal(statusReady, true, 'standby claim must emit status: ready')
    const state = await supervisor.request(key, 'get_state', {}, 10_000)
    assert.ok(state && typeof state.sessionId === 'string' && state.sessionId.length > 0)
    assert.ok(state && typeof state.sessionFile === 'string' && state.sessionFile.length > 0)
    return { ms, spawnsDuringEnsure, verifiedRealState: true }
  } finally {
    await supervisor.stop()
  }
}

async function runSupervisorClaimOnce(index) {
  const supervisor = createSupervisor()
  const key = `draft:sup-standby-${index}`
  try {
    assert.equal(
      supervisor.prebootStandby({
        cwd: workspace,
        model: 'fixture/bench',
        thinkingLevel: 'off',
        defaultAgentMode: 'default',
        configFingerprint: 'bench-fp'
      }),
      true
    )
    await supervisor.waitForStandby()
    const spawnsBefore = spawnCount
    const started = performance.now()
    const result = await supervisor.ensure(
      {
        sessionKey: key,
        cwd: workspace,
        model: 'fixture/bench',
        thinkingLevel: 'off',
        defaultAgentMode: 'default',
        prewarm: true
      },
      undefined,
      'bench-fp'
    )
    const ms = performance.now() - started
    const spawnsDuringEnsure = spawnCount - spawnsBefore
    assert.deepEqual(result, { ok: true })
    assert.equal(spawnsDuringEnsure, 0)
    const state = await supervisor.request(key, 'get_state', {}, 10_000)
    assert.ok(state && typeof state.sessionId === 'string' && state.sessionId.length > 0)
    return { ms, spawnsDuringEnsure }
  } finally {
    await supervisor.stop()
  }
}

/**
 * The memory-rich claim: the same standby claim with memoriesEnabled and a
 * populated 200-entry store, which is what a machine that has used memory
 * extraction pays. The pre-boot renders the memory prompt (filling the
 * summary cache); the claim must serve it from the cache, not re-render the
 * store into the first conversation's wait.
 */
async function runStandbyMemoryOnce(index, settingsFile) {
  writeFileSync(settingsFile, JSON.stringify({ ...baseSettings, memoriesEnabled: true }), 'utf8')
  const memorySettings = new SettingsStore()
  const memoryStore = new MemoryStore(path.join(userData, 'memories'))
  const memory = new MemoryService(memoryStore, () => memorySettings.get())
  const supervisor = createSupervisor()
  const key = `draft:mem-standby-${index}`
  ipcHandlers.clear()
  registerIpc({
    settings: memorySettings,
    supervisor,
    getWindow: () => null,
    terminals: { create: () => ({}) },
    memory
  })
  const ensureIpc = ipcHandlers.get('runtime:ensure')
  assert.ok(ensureIpc, 'runtime:ensure IPC handler must be registered')
  try {
    const promptBefore = memory.promptFor(workspace)
    assert.ok(promptBefore.length > 0, 'the memory store must hold a rendered prompt')
    const prebooted = await prebootStartupConversation({
      settings: memorySettings,
      supervisor,
      memory
    })
    assert.equal(prebooted, true, 'memory-rich preboot must start a standby runtime')
    await supervisor.waitForStandby()
    assert.equal(supervisor.isStandbyReady(), true, 'memory-rich standby must be ready before claim')

    const spawnsBefore = spawnCount
    const started = performance.now()
    const result = await ensureIpc({}, {
      sessionKey: key,
      cwd: workspace,
      model: 'fixture/bench',
      thinkingLevel: 'off',
      prewarm: true
    })
    const ms = performance.now() - started
    const spawnsDuringEnsure = spawnCount - spawnsBefore
    assert.deepEqual(result, { ok: true }, `memory-rich claim failed: ${JSON.stringify(result)}`)
    assert.equal(spawnsDuringEnsure, 0, `memory-rich claim must spawn 0 processes, got ${spawnsDuringEnsure}`)
    const state = await supervisor.request(key, 'get_state', {}, 10_000)
    assert.ok(state && typeof state.sessionId === 'string' && state.sessionId.length > 0)
    return { ms, spawnsDuringEnsure }
  } finally {
    await supervisor.stop()
    memory.dispose()
  }
}

const ROUNDS = Math.max(3, Number(process.env.PI_DESKTOP_FIRST_CHAT_ROUNDS ?? 3))
const coldRuns = []
const standbyIpcRuns = []
const standbySupervisorRuns = []
const standbyMemoryRuns = []
let maxSpawnsDuringEnsure = 0
let verifiedRealState = true

async function measureStartup() {
  // Warm static extension cache and V8 compile cache once for both paths so
  // neither side pays first-ever disk writes or unoptimized JIT noise.
  await ensureStaticExtensionFiles(userData)
  await runColdOnce('warmup')
  await runStandbyOnce('warmup')
  await runSupervisorClaimOnce('warmup')

  for (let round = 0; round < ROUNDS; round += 1) {
    if (round % 2 === 0) {
      const cold = await runColdOnce(round)
      const standby = await runStandbyOnce(round)
      const direct = await runSupervisorClaimOnce(round)
      coldRuns.push(cold.ms)
      standbyIpcRuns.push(standby.ms)
      standbySupervisorRuns.push(direct.ms)
      maxSpawnsDuringEnsure = Math.max(maxSpawnsDuringEnsure, standby.spawnsDuringEnsure, direct.spawnsDuringEnsure)
      verifiedRealState = verifiedRealState && standby.verifiedRealState
    } else {
      const standby = await runStandbyOnce(round)
      const direct = await runSupervisorClaimOnce(round)
      const cold = await runColdOnce(round)
      coldRuns.push(cold.ms)
      standbyIpcRuns.push(standby.ms)
      standbySupervisorRuns.push(direct.ms)
      maxSpawnsDuringEnsure = Math.max(maxSpawnsDuringEnsure, standby.spawnsDuringEnsure, direct.spawnsDuringEnsure)
      verifiedRealState = verifiedRealState && standby.verifiedRealState
    }
  }

  // The memory-rich claim runs after the standard legs so the shared fixture
  // settings stay memoriesEnabled: false while the baseline legs measure.
  const settingsFile = path.join(userData, 'settings.json')
  seedMemoryStore()
  for (let round = 0; round < ROUNDS; round += 1) {
    const memoryLeg = await runStandbyMemoryOnce(round, settingsFile)
    standbyMemoryRuns.push(memoryLeg.ms)
    maxSpawnsDuringEnsure = Math.max(maxSpawnsDuringEnsure, memoryLeg.spawnsDuringEnsure)
  }

  const coldMedianMs = median(coldRuns)
  const standbyIpcMedianMs = median(standbyIpcRuns)
  const standbySupervisorMedianMs = median(standbySupervisorRuns)
  const standbyMemoryMedianMs = median(standbyMemoryRuns)
  const ipcRatio = Math.round(coldMedianMs / Math.max(0.001, standbyIpcMedianMs))
  const supervisorRatio = Math.round(coldMedianMs / Math.max(0.001, standbySupervisorMedianMs))
  const memoryRatio = Math.round(coldMedianMs / Math.max(0.001, standbyMemoryMedianMs))

  console.log(JSON.stringify({
    rounds: ROUNDS,
    coldMs: coldRuns.map(roundMs),
    coldMedianMs: roundMs(coldMedianMs),
    standbyIpcMs: standbyIpcRuns.map(roundMs),
    standbyIpcMedianMs: roundMs(standbyIpcMedianMs),
    ipcSpeedup: ipcRatio,
    standbySupervisorMs: standbySupervisorRuns.map(roundMs),
    standbySupervisorMedianMs: roundMs(standbySupervisorMedianMs),
    supervisorSpeedup: supervisorRatio,
    standbyMemoryIpcMs: standbyMemoryRuns.map(roundMs),
    standbyMemoryIpcMedianMs: roundMs(standbyMemoryMedianMs),
    memoryIpcSpeedup: memoryRatio,
    spawnsDuringEnsure: maxSpawnsDuringEnsure,
    verifiedRealState
  }, null, 2))
}

try {
  if (process.argv.includes('--prefix')) {
    const { measurePrefix } = await import('./model-prefix.mjs')
    await measurePrefix({ agentDir, workspace, createSupervisor, wireEnsure,
      setPackageDir: value => { fixturePackageDir = value }
    })
  } else if (process.argv.includes('--model')) {
    const { measureModelRequest } = await import('./model-request.mjs')
    await measureModelRequest({
      agentDir, workspace, createSupervisor, wireEnsure, median, roundMs, rounds: ROUNDS,
      setWarmup: enabled => { disableProviderWarmup = !enabled }
    })
  } else {
    await measureStartup()
  }
} finally {
  memory.dispose()
  await cleanupStaticExtensionCache()
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
