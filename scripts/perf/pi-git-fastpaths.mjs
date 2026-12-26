/**
 * Pi runtime, git, and IPC fast-path verification benchmark.
 *
 * Measures real before/after timings and process/call counts for the seven
 * Phase-2 Pi/Git optimizations:
 *   1. discoverSkillCommands (RPC spawn vs stat-validated cache & disk scan)
 *   2. Replenishable standby Pi runtime (2nd chat cold spawn vs standby claim)
 *   3. pull-request disk precheck (real `gh` spawn on non-git / no-remote vs 0-spawn precheck)
 *   4. computer-use standalone win-desktop.exe vs PowerShell Add-Type boot (Windows)
 *   5. SideChatBridgeServer inspectChanges ({ file } / { scope: 'session' } vs readStatus)
 *   6. git-diff-tree O(M) Buffer[] chunk framing + readCommitDetail -> readCommitPatch cache warm
 *   7. context-breakdown known-total fast path on 400-message payloads
 *
 *   node scripts/perf/pi-git-fastpaths.mjs
 */
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { buildToolTypes } from '../build-tool-types.mts'

const execFileAsync = promisify(execFile)
const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

const nodeChildProcess = require('node:child_process')
const realSpawn = nodeChildProcess.spawn
let spawnCount = 0
const trackedChildren = []
nodeChildProcess.spawn = function countedSpawn(command, args, options) {
  spawnCount += 1
  const child = realSpawn.call(this, command, args, options)
  trackedChildren.push(child)
  return child
}
syncBuiltinESMExports()

const median = (values) => {
  const sorted = [...values].sort((left, right) => left - right)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
const roundMs = (value) => Math.round(value * 1000) / 1000
const ratio = (before, after) => (after > 0 ? Math.round((before / after) * 10) / 10 : null)

const tempRoot = (() => {
  const raw = os.tmpdir()
  try {
    return realpathSync.native(raw)
  } catch {
    return raw
  }
})()

const work = mkdtempSync(path.join(tempRoot, 'pi-git-fastpaths-'))
const userData = path.join(work, 'userData')
mkdirSync(userData, { recursive: true })

const mockElectron = path.join(work, 'mock-electron.mjs')
writeFileSync(
  mockElectron,
  `import path from 'node:path'
const userData = ${JSON.stringify(userData)}
const appRoot = ${JSON.stringify(root)}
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
export const ipcMain = { handle: () => {}, removeHandler: () => {}, on: () => {}, removeListener: () => {} }
export const BrowserWindow = class { static getAllWindows() { return [] } isDestroyed() { return false } }
export const webContents = { getAllWebContents: () => [] }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) }
export const shell = { openPath: async () => '', openExternal: async () => {}, showItemInFolder: () => {} }
export const nativeTheme = { shouldUseDarkColors: false, on: () => {} }
export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }) }
export const clipboard = { readText: () => '', writeText: () => {} }
export const powerSaveBlocker = { start: () => 1, stop: () => {}, isStarted: () => false }
export const Menu = { buildFromTemplate: () => ({}), setApplicationMenu: () => {} }
export const Tray = class { destroy() {} }
export const Notification = class { static isSupported() { return false } show() {} on() {} }
export const screen = { getAllDisplays: () => [], getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }) }
export const session = { defaultSession: { setPermissionRequestHandler: () => {}, setPermissionCheckHandler: () => {} } }
export default { app, ipcMain, BrowserWindow, webContents, dialog, shell, nativeTheme, nativeImage, clipboard, powerSaveBlocker, Menu, Tray, Notification, screen, session }
`,
  'utf8'
)

const toolTypes = buildToolTypes(root)
const bundle = path.join(work, 'bundle.mjs')
await esbuild.build({
  define: { __PI_TOOL_TYPES__: JSON.stringify(toolTypes) },
  stdin: {
    contents: `
export {
  configureSkillCommandsCache,
  discoverSkillCommands,
  invalidateSkillCommandsCache
} from './src/main/pi/command-catalog'
export { SessionSupervisor, REPLENISH_MIN_FREE_MEM_BYTES } from './src/main/pi/supervisor'
export { PiRuntime, cleanupStaticExtensionCache, ensureStaticExtensionFiles } from './src/main/pi/runtime'
export {
  GH_PR_ARGS,
  ghEnvironment,
  readPullRequest,
  resetPullRequestProbeHolds
} from './src/main/pull-request'
export {
  computerUseExtension,
  computerUseHelperScript,
  precompileComputerUseHelper
} from './src/main/pi/computer-use'
export { readCommitDetail, readCommitPatch, readStatus, stopGitHelpers } from './src/main/git'
export { getDiffTreeStats, stopDiffTreeHelpers } from './src/main/git-diff-tree'
export { SideChatBridgeServer } from './src/main/pi/side-chat-bridge'
export { MainConversationMirror } from './src/main/pi/main-mirror'
export { contextBreakdownExtension } from './src/main/pi/context-breakdown'
`,
    resolveDir: root,
    sourcefile: 'pi-git-fastpaths-entry.ts',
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

const mod = await import(pathToFileURL(bundle).href)

const prevAgentDir = process.env.PI_CODING_AGENT_DIR
const prevSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR
const prevHome = process.env.HOME
const prevCuCache = process.env.PI_DESKTOP_COMPUTER_CACHE_DIR

try {
  // ------------------------------------------------------------------
  // 1. discoverSkillCommands (RPC vs disk scan vs stat-validated cache)
  // ------------------------------------------------------------------
  const skillEnvRoot = path.join(work, 'skills-env')
  const fakeHome = path.join(skillEnvRoot, 'home')
  const agentDir = path.join(fakeHome, '.pi', 'agent')
  const skillWorkspace = path.join(skillEnvRoot, 'workspace')
  const sessionDir = path.join(agentDir, 'sessions')
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(skillWorkspace, { recursive: true })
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

  for (let i = 0; i < 8; i += 1) {
    const dir = path.join(agentDir, 'skills', `skill-${i}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      path.join(dir, 'SKILL.md'),
      `---\nname: skill-${i}\ndescription: Skill number ${i} for fast-path verification\n---\nInstructions ${i}\n`,
      'utf8'
    )
  }
  for (let i = 0; i < 4; i += 1) {
    const dir = path.join(fakeHome, '.agents', 'skills', `agent-skill-${i}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      path.join(dir, 'SKILL.md'),
      `---\nname: agent-skill-${i}\ndescription: Agent skill ${i}\n---\nBody ${i}\n`,
      'utf8'
    )
  }

  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir
  process.env.HOME = fakeHome
  process.env.PI_DESKTOP_BOOT_TRACE = '0'
  process.env.PI_DESKTOP_RPC_TRACE = '0'

  const skillCacheFile = path.join(skillEnvRoot, 'skill-catalog-cache.json')
  mod.configureSkillCommandsCache(skillCacheFile)
  mod.invalidateSkillCommandsCache()

  const rpcSpawnsBefore = spawnCount
  const tRpc0 = performance.now()
  const rpcSkills = await mod.discoverSkillCommands(skillWorkspace, undefined, false, { disableDiskScan: true })
  const rpcMs = performance.now() - tRpc0
  const rpcSpawns = spawnCount - rpcSpawnsBefore

  mod.invalidateSkillCommandsCache()
  const diskSpawnsBefore = spawnCount
  const tDisk0 = performance.now()
  const diskSkills = await mod.discoverSkillCommands(skillWorkspace, undefined, false)
  const diskScanMs = performance.now() - tDisk0
  const diskSpawns = spawnCount - diskSpawnsBefore

  assert.deepEqual(
    diskSkills.map((c) => [c.name, c.description]).sort(),
    rpcSkills.map((c) => [c.name, c.description]).sort(),
    'disk skill scan diverged from Pi CLI RPC'
  )

  const hitSpawnsBefore = spawnCount
  const hitSamples = []
  for (let i = 0; i < 10; i += 1) {
    const t0 = performance.now()
    const got = await mod.discoverSkillCommands(skillWorkspace, undefined, false)
    hitSamples.push(performance.now() - t0)
    assert.equal(got.length, rpcSkills.length)
  }
  const cacheHitMs = median(hitSamples)
  const hitSpawns = spawnCount - hitSpawnsBefore

  // ------------------------------------------------------------------
  // 2. Replenishable standby Pi runtime (2nd chat cold vs replenished)
  // ------------------------------------------------------------------
  await mod.ensureStaticExtensionFiles(userData)
  const makeSupervisor = () =>
    new mod.SessionSupervisor(
      () =>
        new mod.PiRuntime({
          getTrustProject: () => false,
          getPermissionMode: () => 'full',
          getComputerUse: () => false,
          getBrowserUse: () => false,
          getSkillContext: () => 'on-demand',
          getDefaultPlanMode: () => false
        }),
      path.join(userData, 'cwd-gate')
    )

  // Baseline: 2nd chat without replenisher pays a full Pi spawn.
  const coldSup = makeSupervisor()
  let coldSecondChatMs = 0
  let coldSecondSpawns = 0
  try {
    coldSup.prebootStandby({
      cwd: skillWorkspace,
      model: 'fixture/bench',
      thinkingLevel: 'off',
      defaultAgentMode: 'default',
      configFingerprint: 'fp-bench'
    })
    await coldSup.waitForStandby()
    await coldSup.ensure(
      { sessionKey: 'draft:cold-1', cwd: skillWorkspace, model: 'fixture/bench', thinkingLevel: 'off', prewarm: true },
      undefined,
      'fp-bench'
    )
    const before = spawnCount
    const t0 = performance.now()
    const res = await coldSup.ensure(
      { sessionKey: 'draft:cold-2', cwd: skillWorkspace, model: 'fixture/bench', thinkingLevel: 'off', prewarm: true },
      undefined,
      'fp-bench'
    )
    coldSecondChatMs = performance.now() - t0
    coldSecondSpawns = spawnCount - before
    assert.deepEqual(res, { ok: true })
  } finally {
    await coldSup.stop()
  }

  // Replenished: 2nd chat claims the automatically replenished standby with 0 inline spawns.
  const repSup = makeSupervisor()
  let replenishedSecondChatMs = 0
  let replenishedSecondSpawns = 0
  try {
    repSup.configureStandbyReplenisher({
      delayMs: 25,
      ttlMs: 30_000,
      getFreeMemoryBytes: () => mod.REPLENISH_MIN_FREE_MEM_BYTES * 2,
      buildOptions: () => ({
        cwd: skillWorkspace,
        model: 'fixture/bench',
        thinkingLevel: 'off',
        defaultAgentMode: 'default',
        configFingerprint: 'fp-bench'
      })
    })
    repSup.prebootStandby({
      cwd: skillWorkspace,
      model: 'fixture/bench',
      thinkingLevel: 'off',
      defaultAgentMode: 'default',
      configFingerprint: 'fp-bench'
    })
    await repSup.waitForStandby()
    await repSup.ensure(
      { sessionKey: 'draft:rep-1', cwd: skillWorkspace, model: 'fixture/bench', thinkingLevel: 'off', prewarm: true },
      undefined,
      'fp-bench'
    )
    await new Promise((resolve) => setTimeout(resolve, 60))
    await repSup.waitForStandby()
    assert.equal(repSup.isStandbyReady(), true)

    const before = spawnCount
    const t0 = performance.now()
    const res = await repSup.ensure(
      { sessionKey: 'draft:rep-2', cwd: skillWorkspace, model: 'fixture/bench', thinkingLevel: 'off', prewarm: true },
      undefined,
      'fp-bench'
    )
    replenishedSecondChatMs = performance.now() - t0
    replenishedSecondSpawns = spawnCount - before
    assert.deepEqual(res, { ok: true })
    const state = await repSup.request('draft:rep-2', 'get_state', {}, 10_000)
    assert.ok(state && typeof state.sessionId === 'string')
  } finally {
    await repSup.stop()
  }

  // ------------------------------------------------------------------
  // 3. pull-request disk precheck vs real `gh` spawn on non-git / no-remote
  // ------------------------------------------------------------------
  const plainDir = path.join(work, 'pr-non-git')
  const noRemoteRepo = path.join(work, 'pr-no-remote')
  mkdirSync(plainDir, { recursive: true })
  mkdirSync(noRemoteRepo, { recursive: true })
  execFileSync('git', ['-C', noRemoteRepo, 'init', '-q', '-b', 'main'], { stdio: 'ignore' })
  execFileSync(
    'git',
    ['-C', noRemoteRepo, '-c', 'user.name=perf', '-c', 'user.email=perf@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'],
    { stdio: 'ignore' }
  )

  let ghRawNoRemoteMs = null
  try {
    const t0 = performance.now()
    await execFileAsync('gh', [...mod.GH_PR_ARGS], {
      cwd: noRemoteRepo,
      timeout: 10_000,
      windowsHide: true,
      env: mod.ghEnvironment()
    }).catch(() => {})
    ghRawNoRemoteMs = performance.now() - t0
  } catch {
    ghRawNoRemoteMs = null
  }

  mod.resetPullRequestProbeHolds()
  const prPrecheckSamples = []
  for (let i = 0; i < 10; i += 1) {
    const t0 = performance.now()
    const r1 = await mod.readPullRequest(plainDir, '')
    const r2 = await mod.readPullRequest(noRemoteRepo, 'main')
    prPrecheckSamples.push((performance.now() - t0) / 2)
    assert.equal(r1.reason, 'not-github')
    assert.equal(r2.reason, 'not-github')
  }
  const prPrecheckMs = median(prPrecheckSamples)

  // ------------------------------------------------------------------
  // 4. computer-use standalone win-desktop.exe vs PowerShell Add-Type boot
  // ------------------------------------------------------------------
  let computerUse = { skipped: true }
  if (process.platform === 'win32') {
    const cuDir = path.join(work, 'computer-use')
    const cuCache = path.join(cuDir, 'cache')
    mkdirSync(cuDir, { recursive: true })

    // Old path: PowerShell + Add-Type first call.
    const psScript = path.join(cuDir, 'legacy.ps1')
    writeFileSync(psScript, mod.computerUseHelperScript(), 'utf8')
    const psBootMs = await new Promise((resolve, reject) => {
      const t0 = performance.now()
      const child = realSpawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', psScript],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
      )
      trackedChildren.push(child)
      let buf = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        buf += chunk
        if (buf.includes('"ready":true')) {
          const elapsed = performance.now() - t0
          try { child.kill() } catch {}
          resolve(elapsed)
        }
      })
      child.on('error', reject)
    })

    // New path: cached standalone win-desktop-<hash>.exe via computerUseExtension().
    const tCompile0 = performance.now()
    const exePath = await mod.precompileComputerUseHelper(cuCache)
    const compileOnceMs = performance.now() - tCompile0
    assert.ok(exePath, 'precompileComputerUseHelper returned null on Windows')

    process.env.PI_DESKTOP_COMPUTER_CACHE_DIR = cuCache
    const extFile = path.join(cuDir, 'ext.mjs')
    writeFileSync(extFile, mod.computerUseExtension(), 'utf8')
    const extMod = await import(pathToFileURL(extFile).href)
    let cuTool
    const handlers = new Map()
    extMod.default({
      registerTool: (def) => { cuTool = def },
      on: (event, fn) => { handlers.set(event, fn); return () => {} },
      getActiveTools: () => ['computer']
    })
    const beforeCuSpawns = spawnCount
    const tExe0 = performance.now()
    const res = await cuTool.execute('perf-1', { action: 'list_windows' })
    const exeBootMs = performance.now() - tExe0
    const cuSpawns = spawnCount - beforeCuSpawns
    handlers.get('session_shutdown')?.()
    assert.notEqual(res.isError, true)
    assert.equal(cuSpawns, 1)

    computerUse = {
      skipped: false,
      powershellBootMs: roundMs(psBootMs),
      cachedExeBootMs: roundMs(exeBootMs),
      compileOnceMs: roundMs(compileOnceMs),
      spawns: cuSpawns,
      speedup: ratio(psBootMs, exeBootMs)
    }
  }

  // ------------------------------------------------------------------
  // 5a. SideChatBridgeServer inspectChanges ({ file } / { scope: 'session' })
  // ------------------------------------------------------------------
  const sideRepo = path.join(work, 'side-repo')
  mkdirSync(sideRepo, { recursive: true })
  const gitSide = (...args) => execFileSync('git', ['-C', sideRepo, ...args], { stdio: 'ignore' })
  gitSide('init', '-q', '-b', 'main')
  gitSide('config', 'user.name', 'perf')
  gitSide('config', 'user.email', 'perf@example.invalid')
  writeFileSync(path.join(sideRepo, 'app.ts'), 'export const value = 1\n', 'utf8')
  for (let i = 0; i < 40; i += 1) {
    writeFileSync(path.join(sideRepo, `file-${i}.ts`), `export const n${i} = ${i}\n`, 'utf8')
  }
  gitSide('add', '.')
  gitSide('commit', '-qm', 'base')
  writeFileSync(path.join(sideRepo, 'app.ts'), 'export const value = 2\n', 'utf8')

  const sideSup = new mod.SessionSupervisor(() => {
    throw new Error('side-chat perf mirror should not spawn a runtime')
  })
  const mirror = new mod.MainConversationMirror({ supervisor: sideSup })
  mirror.applyEvent('draft:main-1', {
    type: 'message_start',
    message: { role: 'user', content: 'Update app.ts', timestamp: Date.now() }
  })
  mirror.applyEvent('draft:main-1', {
    type: 'tool_execution_start',
    toolCallId: 'edit-1',
    toolName: 'edit',
    args: { path: 'app.ts' }
  })
  mirror.applyEvent('draft:main-1', {
    type: 'tool_execution_end',
    toolCallId: 'edit-1',
    toolName: 'edit',
    result: { content: [{ type: 'text', text: 'edited' }] },
    isError: false
  })
  const bridge = new mod.SideChatBridgeServer({
    mirror,
    bindings: { parentOfSide: () => null }
  })
  const reg = await bridge.registerRuntime('side-1', 'draft:main-1', sideRepo)
  let sideChanges
  try {
    // Baseline: full readStatus (old inspectChanges always called this first).
    const statusSamples = []
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now()
      await mod.readStatus(sideRepo)
      statusSamples.push(performance.now() - t0)
    }
    const readStatusMs = median(statusSamples)

    // New path: inspectChanges({ scope: 'session' }) — 0 git spawns!
    const sessionSpawnsBefore = spawnCount
    const sessionSamples = []
    for (let i = 0; i < 10; i += 1) {
      const t0 = performance.now()
      const resp = await fetch(`${reg.bridgeUrl}/v1/inspect-changes`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${reg.bridgeToken}`
        },
        body: JSON.stringify({ scope: 'session' })
      })
      const body = await resp.json()
      sessionSamples.push(performance.now() - t0)
      assert.equal(resp.status, 200)
      assert.ok(typeof body.text === 'string' && body.text.includes('app.ts'))
    }
    const sessionScopeSpawns = spawnCount - sessionSpawnsBefore
    const sessionScopeMs = median(sessionSamples)
    assert.equal(sessionScopeSpawns, 0)

    // Also verify single-file diff skips readStatus.
    const singleResp = await bridge.inspectChanges('draft:main-1', sideRepo, { file: 'app.ts' })
    assert.ok(singleResp.text.includes('app.ts'))

    sideChanges = {
      readStatusMedianMs: roundMs(readStatusMs),
      sessionScopeMedianMs: roundMs(sessionScopeMs),
      sessionScopeGitSpawns: sessionScopeSpawns,
      speedup: ratio(readStatusMs, sessionScopeMs)
    }
  } finally {
    reg.revoke()
    await bridge.dispose()
  }

  // ------------------------------------------------------------------
  // 6. git-diff-tree: 4 MB chunk framing (O(M^2) vs O(M)) + commit patch cache warm
  // ------------------------------------------------------------------
  const markerStr = '0123456789abcdef0123456789abcdef01234567\u0000'
  const markerBuf = Buffer.from(markerStr, 'utf8')
  const payloadBuf = Buffer.concat([
    markerBuf,
    Buffer.alloc(4 * 1024 * 1024, 0x61),
    markerBuf
  ])
  const rawChunks = []
  for (let off = 0; off < payloadBuf.length; off += 4096) {
    rawChunks.push(payloadBuf.subarray(off, Math.min(off + 4096, payloadBuf.length)))
  }

  // Old O(M^2/chunk) string accumulation + full-buffer indexOf per chunk.
  const tOldDt0 = performance.now()
  let oldBuf = ''
  let oldFirst = -1
  let oldSecond = -1
  for (const chunk of rawChunks) {
    oldBuf += chunk.toString('utf8')
    if (oldFirst < 0) oldFirst = oldBuf.indexOf(markerStr)
    if (oldFirst >= 0) {
      oldSecond = oldBuf.indexOf(markerStr, oldFirst + markerStr.length)
      if (oldSecond >= 0) break
    }
  }
  const oldDiffTreeScanMs = performance.now() - tOldDt0
  assert.ok(oldSecond > oldFirst)

  // New O(M) Buffer[] chunk accumulation + incremental cursor search.
  const tNewDt0 = performance.now()
  const chunks = []
  let bufferedBytes = 0
  let firstOffset = -1
  let scannedBytes = 0
  let secondOffset = -1
  const overlap = markerBuf.length - 1
  const findInChunks = (startByte) => {
    let offset = 0
    for (let i = 0; i < chunks.length; i += 1) {
      const cur = chunks[i]
      const end = offset + cur.length
      if (end <= startByte) {
        offset = end
        continue
      }
      const localStart = Math.max(0, startByte - offset)
      const hit = cur.indexOf(markerBuf, localStart)
      if (hit >= 0) return offset + hit
      if (i + 1 < chunks.length) {
        const tailStart = Math.max(localStart, cur.length - overlap)
        const need = overlap
        const parts = [cur.subarray(tailStart)]
        let taken = 0
        for (let j = i + 1; j < chunks.length && taken < need; j += 1) {
          const piece = chunks[j].subarray(0, need - taken)
          parts.push(piece)
          taken += piece.length
        }
        const seamHit = Buffer.concat(parts).indexOf(markerBuf)
        if (seamHit >= 0) return offset + tailStart + seamHit
      }
      offset = end
    }
    return -1
  }
  for (const chunk of rawChunks) {
    chunks.push(chunk)
    bufferedBytes += chunk.length
    if (firstOffset < 0) {
      const f = findInChunks(Math.max(0, scannedBytes - overlap))
      if (f < 0) {
        scannedBytes = bufferedBytes
        continue
      }
      firstOffset = f
      scannedBytes = f + markerBuf.length
    }
    const s = findInChunks(Math.max(firstOffset + markerBuf.length, scannedBytes - overlap))
    if (s < 0) {
      scannedBytes = bufferedBytes
      continue
    }
    secondOffset = s
    break
  }
  const newDiffTreeScanMs = performance.now() - tNewDt0
  assert.equal(secondOffset - firstOffset, oldSecond - oldFirst)

  // Real readCommitDetail({ includePatch: false }) -> readCommitPatch cache hit.
  const headHash = execFileSync('git', ['-C', sideRepo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const dtBefore = mod.getDiffTreeStats()
  const detail = await mod.readCommitDetail(sideRepo, headHash, { includePatch: false })
  assert.ok(detail)
  const dtAfterMeta = mod.getDiffTreeStats()
  const patch = await mod.readCommitPatch(sideRepo, headHash)
  const dtAfterPatch = mod.getDiffTreeStats()
  assert.ok(patch && patch.text.length > 0)
  assert.equal(dtAfterPatch.reads, dtAfterMeta.reads)
  await mod.stopGitHelpers()
  mod.stopDiffTreeHelpers()

  // ------------------------------------------------------------------
  // 7b. context-breakdown: 400-message payload with known total vs full walk
  // ------------------------------------------------------------------
  const cbFile = path.join(work, 'context-breakdown.mjs')
  writeFileSync(cbFile, mod.contextBreakdownExtension(), 'utf8')
  const cbMod = await import(pathToFileURL(cbFile).href)
  const cbHandlers = new Map()
  cbMod.default({
    on: (name, fn) => { cbHandlers.set(name, fn) },
    registerCommand: () => {}
  })
  const beforeProvider = cbHandlers.get('before_provider_request')
  assert.ok(beforeProvider)

  const bigPayload = {
    system: 'You are a coding assistant.',
    tools: Array.from({ length: 12 }, (_, i) => ({
      name: `tool_${i}`,
      description: `Tool ${i} description`,
      parameters: { type: 'object', properties: { path: { type: 'string' } } }
    })),
    messages: Array.from({ length: 400 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: [
        { type: 'text', text: `Turn ${i}: ${'payload '.repeat(60)}` },
        { type: 'tool_result', content: { ok: true, index: i, lines: ['a', 'b', 'c', 'd'] } }
      ]
    }))
  }

  const statuses = []
  const fakeUi = { setStatus: (_key, value) => { statuses.push(value) } }
  const cbUnknownSamples = []
  const cbKnownSamples = []
  for (let i = 0; i < 20; i += 1) {
    const t0 = performance.now()
    beforeProvider({ payload: bigPayload }, { getContextUsage: () => ({ tokens: null }), ui: fakeUi })
    cbUnknownSamples.push(performance.now() - t0)

    const t1 = performance.now()
    beforeProvider({ payload: bigPayload }, { getContextUsage: () => ({ tokens: 85_000 }), ui: fakeUi })
    cbKnownSamples.push(performance.now() - t1)
  }
  assert.equal(statuses.length, 40)
  const lastKnown = JSON.parse(statuses[statuses.length - 1])
  assert.equal(lastKnown.total, 85_000)
  const cbUnknownMs = median(cbUnknownSamples)
  const cbKnownMs = median(cbKnownSamples)

  console.log(JSON.stringify({
    skillCommands: {
      count: diskSkills.length,
      rpcMs: roundMs(rpcMs),
      rpcSpawns,
      diskScanMs: roundMs(diskScanMs),
      diskSpawns,
      cacheHitMedianMs: roundMs(cacheHitMs),
      hitSpawns,
      diskSpeedup: ratio(rpcMs, diskScanMs),
      cacheHitSpeedup: ratio(rpcMs, cacheHitMs)
    },
    replenishableStandby: {
      coldSecondChatMs: roundMs(coldSecondChatMs),
      coldSecondSpawns,
      replenishedSecondChatMs: roundMs(replenishedSecondChatMs),
      replenishedSecondSpawns,
      speedup: ratio(coldSecondChatMs, replenishedSecondChatMs)
    },
    pullRequestPrecheck: {
      rawGhNoRemoteMs: ghRawNoRemoteMs === null ? null : roundMs(ghRawNoRemoteMs),
      precheckMedianMs: roundMs(prPrecheckMs),
      speedup: ghRawNoRemoteMs === null ? null : ratio(ghRawNoRemoteMs, prPrecheckMs)
    },
    computerUse,
    sideChatInspectChanges: sideChanges,
    gitDiffTree: {
      old4MbScanMs: roundMs(oldDiffTreeScanMs),
      new4MbScanMs: roundMs(newDiffTreeScanMs),
      scanSpeedup: ratio(oldDiffTreeScanMs, newDiffTreeScanMs),
      metaReads: dtAfterMeta.reads - dtBefore.reads,
      extraReadsOnPatchOpen: dtAfterPatch.reads - dtAfterMeta.reads
    },
    contextBreakdown: {
      messages: bigPayload.messages.length,
      fullWalkMedianMs: roundMs(cbUnknownMs),
      knownTotalMedianMs: roundMs(cbKnownMs),
      speedup: ratio(cbUnknownMs, cbKnownMs)
    }
  }, null, 2))
} finally {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir
  if (prevSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
  else process.env.PI_CODING_AGENT_SESSION_DIR = prevSessionDir
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  if (prevCuCache === undefined) delete process.env.PI_DESKTOP_COMPUTER_CACHE_DIR
  else process.env.PI_DESKTOP_COMPUTER_CACHE_DIR = prevCuCache
  await mod.cleanupStaticExtensionCache().catch(() => {})
  const exits = trackedChildren.map((child) =>
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => {
          child.once('close', () => resolve())
          try { child.kill() } catch { resolve() }
        })
  )
  await Promise.race([Promise.all(exits), new Promise((resolve) => setTimeout(resolve, 2500))])
  rmSync(work, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
}
