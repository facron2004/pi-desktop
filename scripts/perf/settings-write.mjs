/**
 * What a conversation switch costs the settings file.
 *
 * Every switch records which conversation was open in its project, and that was
 * the only field a switch moved — so each switch paid for a whole settings write.
 * A write is a `proper-lockfile` lock, a temporary file and a rename, and on a
 * machine with an antivirus watching the folder each of those is real time:
 * 14 ms median for a 16 KB file here (the `patch` row below is that path, kept
 * as the comparison). The hint is in memory immediately and written once — after
 * a quiet period, with the next ordinary patch, or at quit — so the counts are
 * what this gate holds:
 *
 *   a burst of 24 switches   writes nothing (the whole write is one file)
 *   the flush after it       writes the file once, with every switch in it
 *   the patch path           writes once per switch (the shape the burst replaced)
 *
 * A count does not move with the machine; the milliseconds are the reading.
 *
 *   node scripts/perf/settings-write.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
// Inside the repository, like `memory-store.mjs`: a bundle in the system temp
// folder cannot resolve `proper-lockfile` from this project's node_modules.
const outDir = path.join(root, 'output', 'audit')
mkdirSync(outDir, { recursive: true })
const out = mkdtempSync(path.join(outDir, 'settings-write-'))
const userData = path.join(out, 'userdata')
mkdirSync(userData, { recursive: true })

const stubPath = path.join(out, 'electron-stub.cjs')
writeFileSync(
  stubPath,
  [
    `module.exports = {`,
    `  app: {`,
    `    getPath: () => ${JSON.stringify(userData)},`,
    `    getAppPath: () => ${JSON.stringify(userData)},`,
    `    isPackaged: false,`,
    `    getVersion: () => '0.0.0'`,
    `  },`,
    `  shell: {},`,
    `  ipcMain: { handle() {} },`,
    `  nativeImage: {}`,
    `}`,
    ''
  ].join('\n'),
  'utf8'
)

const esbuild = require('esbuild')
const bundlePath = path.join(out, 'settings.cjs')
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main', 'settings.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundlePath,
  logLevel: 'warning',
  alias: {
    '@shared': path.join(root, 'src', 'shared'),
    electron: stubPath
  }
})

/* Count the settings file's own writes before the bundle loads. */

const fs = require('node:fs')
const realWriteFileSync = fs.writeFileSync
const realRenameSync = fs.renameSync
const counts = { writes: 0, renames: 0 }
let watched = ''
const touchesSettings = (file) => {
  const name = String(file)
  return watched !== '' && (name === watched || name.startsWith(`${watched}.`))
}
fs.writeFileSync = function (...args) {
  if (touchesSettings(args[0])) counts.writes += 1
  return realWriteFileSync.apply(this, args)
}
fs.renameSync = function (...args) {
  if (touchesSettings(args[1])) counts.renames += 1
  return realRenameSync.apply(this, args)
}

const { SettingsStore } = require(bundlePath)

/* A profile a long-lived install accumulates. */

const workspaces = Array.from({ length: 24 }, (_unused, index) => ({
  id: `workspace-${index}`,
  name: `project-${index}`,
  path: `C:/projects/project-${index}`,
  lastOpenedAt: 1_700_000_000_000 + index
}))
const project = (round) => `C:/projects/project-${round % 24}`
const settings = {
  workspaces,
  activeWorkspaceId: workspaces[0].id,
  lastSessions: Object.fromEntries(
    workspaces.map((workspace, index) => [workspace.path, `C:/projects/project-${index}/session-0.jsonl`])
  ),
  pinnedSessions: Array.from({ length: 12 }, (_unused, index) => `C:/projects/project-${index}/session-0.jsonl`),
  providerPresets: Array.from({ length: 8 }, (_unused, index) => ({
    id: `preset-${index}`,
    name: `Preset ${index}`,
    api: 'openai-completions',
    baseUrl: 'https://example.invalid/v1',
    models: Array.from({ length: 10 }, (_m, modelIndex) => ({
      id: `model-${index}-${modelIndex}`,
      contextWindow: 128000,
      maxTokens: 8192
    }))
  })),
  shortcutBindings: { 'send-message': 'Enter', 'new-chat': 'Ctrl+N', palette: 'Ctrl+Shift+P' }
}
const settingsPath = path.join(userData, 'settings.json')
writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8')
watched = settingsPath
const settingsKb = Math.round(statSize(settingsPath) / 1024)

function statSize(file) {
  return require('node:fs').statSync(file).size
}

const SWITCHES = 24
const reset = () => {
  counts.writes = 0
  counts.renames = 0
}
async function measure(task) {
  reset()
  const started = process.hrtime.bigint()
  await task()
  const ms = Number(process.hrtime.bigint() - started) / 1e6
  return { ...counts, ms: Number(ms.toFixed(2)) }
}

// The path a switch used to take: one settings patch each.
const patched = new SettingsStore('settings.json')
const patch = await measure(async () => {
  for (let round = 0; round < SWITCHES; round += 1) {
    const base = project(round)
    patched.patch({
      lastSessions: { ...patched.get().lastSessions, [base]: `${base}/session-a-${round}.jsonl` }
    })
  }
})

// The path it takes now: the hint in memory, one write after the burst.
const hinted = new SettingsStore('settings.json')
const burst = await measure(async () => {
  for (let round = 0; round < SWITCHES; round += 1) {
    const base = project(round)
    hinted.patchLastSession(base, `${base}/session-b-${round}.jsonl`)
  }
})
const flush = await measure(() => hinted.flushLastSession())
const saved = JSON.parse(require('node:fs').readFileSync(settingsPath, 'utf8')).lastSessions ?? {}
const savedEveryHint = Array.from({ length: SWITCHES }, (_unused, round) => project(round))
  .every((base, round) => saved[base] === `${base}/session-b-${round}.jsonl`)

console.log(JSON.stringify({
  settingsKb,
  switches: SWITCHES,
  patch: { writes: patch.writes, renames: patch.renames, ms: patch.ms },
  burst: { writes: burst.writes, renames: burst.renames, ms: burst.ms },
  flush: { writes: flush.writes, renames: flush.renames, ms: flush.ms },
  burstSpeedupX: Math.round(patch.ms / Math.max(burst.ms, 0.01)),
  savedEveryHint
}, null, 2))

rmSync(out, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
