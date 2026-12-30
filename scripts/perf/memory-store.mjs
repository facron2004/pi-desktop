/**
 * What one settled turn costs the memory store.
 *
 * `MemoryService` schedules an extraction after every settled turn, and both
 * halves of its bookkeeping were synchronous file work on a full store: the
 * learning record (`state.json`, one row per conversation ever considered,
 * capped at 2 000) was re-read, parsed, deep-cloned and rewritten whole for
 * every mark, and the rollout folder was listed with a `stat` per note every
 * time a note was rewritten — 200 stats to learn that no file was added.
 *
 * The checks are counts, because a count does not move with the machine:
 *
 *   markProcessed, repeat   reads the learning record **once** — the read is not
 *                           cached: a store that cannot read the record must fail
 *                           the mark rather than proceed on a cached copy, and a
 *                           test pins that
 *   a note rewrite          lists the rollout folder **0** times (a rewrite
 *                           cannot add a file; the counters already know the
 *                           folder's size) and writes **3** files (the note, the
 *                           memory list and its summary)
 *   an empty commit         writes **1** file (the note) and creates **0**
 *                           folders: an extraction that found nothing durable
 *                           does not rewrite the list it did not change, and a
 *                           folder that exists is not created again
 *   a settled turn          writes the learning record **0** times: the revision
 *                           mark is one line appended to the journal
 *                           (`revisions.log`), and the record is written only
 *                           when a turn learns something or the journal is folded
 *   a note rewrite          reads the record **0** times too: a turn that learned
 *                           something needs the memory list for its merge and the
 *                           record's generation (its own small file), not the
 *                           205 KB of revision marks
 *
 * A cold store still lists the folder once — that is what seeds the counter — so
 * the fixture is warmed before the measured calls. The milliseconds are reported
 * beside the counts; on a machine where the writes it removes are cached the
 * count is what moves, which is why the gate holds the counts.
 *
 *   node scripts/perf/memory-store.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
// Inside the repository, unlike the other instruments: a bundle in the system
// temp folder cannot resolve `proper-lockfile` from this project's node_modules.
const outDir = path.join(root, 'output', 'audit')
mkdirSync(outDir, { recursive: true })
const out = mkdtempSync(path.join(outDir, 'memory-store-'))
const bundlePath = path.join(out, 'memory-store.cjs')

// `output/` is not in version control, so the Electron stub this bundle needs is
// written here rather than borrowed from another probe: a gate that only runs on
// the machine that built it is not a gate.
const stubPath = path.join(out, 'electron-stub.cjs')
writeFileSync(
  stubPath,
  [
    '/** The tiniest stand-in for `electron`: this bundle only needs the app\'s module path at load. */',
    'const path = require("node:path")',
    'exports.app = {',
    '  getAppPath: () => process.env.PI_AUDIT_APP_PATH || path.resolve(__dirname, "..", "..", ".."),',
    '  getPath: (name) => path.join(process.env.TEMP || "/tmp", "pi-audit-" + name),',
    '  getName: () => "pi-desktop-audit",',
    '  isPackaged: false',
    '}',
    'exports.ipcMain = { handle() {}, on() {}, removeHandler() {} }',
    'exports.BrowserWindow = class {}',
    'exports.dialog = {}',
    'exports.Notification = class { static isSupported() { return false } }',
    'exports.shell = {}',
    'exports.screen = {}',
    'exports.nativeTheme = { on() {}, shouldUseDarkColors: false }',
    'exports.Menu = { buildFromTemplate: () => ({}), setApplicationMenu() {} }',
    'exports.Tray = class {}',
    'exports.nativeImage = { createFromPath: () => ({}) }',
    'exports.session = { defaultSession: { webRequest: { onBeforeRequest() {} } } }',
    ''
  ].join('\n'),
  'utf8'
)

const esbuild = require('esbuild')
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main', 'memory', 'store.ts')],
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

/* Count the file work before the bundle loads: it requires `node:fs` lazily. */

const fs = require('node:fs')
const counts = {
  ledgerReads: 0,
  /** Writes and renames that touch the learning record itself. */
  recordWrites: 0,
  /** Lines appended to the revision journal. */
  journalAppends: 0,
  rolloutListings: 0,
  stats: 0,
  /**
   * The store's rollout prune walks the folder through `node:fs/promises`
   * (`readdir`/`stat`), not the sync forms: a wrapper that counted only `fs.statSync`
   * read "7 stats per rewrite" while the prune it was looking for ran 200 async
   * stats beside it. Both forms are counted now, so a count means the call.
   */
  asyncStats: 0,
  writes: 0,
  renames: 0,
  mkdirs: 0
}
const realReadFileSync = fs.readFileSync
const realReaddirSync = fs.readdirSync
const realStatSync = fs.statSync
const realWriteFileSync = fs.writeFileSync
const realRenameSync = fs.renameSync
const realMkdirSync = fs.mkdirSync
const realAppendFileSync = fs.appendFileSync
const watchedLedgers = new Set()
const watchedRollouts = new Set()
let watchedRecord = ''
const touchesRecord = (file) => {
  const name = String(file)
  return watchedRecord !== '' && (name === watchedRecord || name.startsWith(`${watchedRecord}.`))
}
fs.readFileSync = function (file, ...rest) {
  if (watchedLedgers.has(String(file))) counts.ledgerReads += 1
  return realReadFileSync.call(this, file, ...rest)
}
fs.readdirSync = function (dir, ...rest) {
  if (watchedRollouts.has(String(dir))) counts.rolloutListings += 1
  return realReaddirSync.call(this, dir, ...rest)
}
fs.statSync = function (file, ...rest) {
  counts.stats += 1
  return realStatSync.call(this, file, ...rest)
}
fs.writeFileSync = function (...args) {
  counts.writes += 1
  if (touchesRecord(args[0])) counts.recordWrites += 1
  return realWriteFileSync.apply(this, args)
}
fs.renameSync = function (...args) {
  counts.renames += 1
  if (touchesRecord(args[1])) counts.recordWrites += 1
  return realRenameSync.apply(this, args)
}
fs.mkdirSync = function (...args) {
  counts.mkdirs += 1
  return realMkdirSync.apply(this, args)
}

const asyncFs = require('node:fs/promises')
const realAsyncReaddir = asyncFs.readdir
const realAsyncStat = asyncFs.stat
asyncFs.readdir = function (dir, ...rest) {
  if (watchedRollouts.has(String(dir))) counts.rolloutListings += 1
  return realAsyncReaddir.call(this, dir, ...rest)
}
asyncFs.stat = function (file, ...rest) {
  counts.asyncStats += 1
  return realAsyncStat.call(this, file, ...rest)
}
fs.appendFileSync = function (...args) {
  counts.writes += 1
  counts.journalAppends += 1
  return realAppendFileSync.apply(this, args)
}

const { MemoryStore, MAX_ROLLOUT_NOTES } = require(bundlePath)

const LEDGER_ROWS = 2_000
const MEMORIES = 300

function buildStore() {
  const rootDir = mkdtempSync(path.join(out, 'memory-'))
  const store = new MemoryStore(rootDir)
  watchedLedgers.add(store.ledgerFile)
  watchedRollouts.add(store.rolloutDir)
  watchedRecord = store.ledgerFile
  mkdirSync(store.rolloutDir, { recursive: true })
  const sessions = {}
  for (let index = 0; index < LEDGER_ROWS; index += 1) {
    sessions['C:/proj/session-' + index + '.jsonl'] = {
      mtimeMs: 1_700_000_000_000 + index,
      size: 1024,
      identity: '1:' + index,
      at: 1_700_000_000_000 + index
    }
  }
  writeFileSync(store.ledgerFile, JSON.stringify({ version: 1, generation: 7, sessions }), 'utf8')
  const entries = []
  for (let index = 0; index < MEMORIES; index += 1) {
    entries.push({
      id: 'entry-' + index,
      scope: 'project',
      kind: 'fact',
      text: 'The build reads its bundler configuration from the repository root, entry ' + index + '.',
      projectPath: 'C:/proj',
      updatedAt: 1_700_000_000_000 + index
    })
  }
  writeFileSync(store.entriesFile, JSON.stringify({ version: 1, entries }), 'utf8')
  for (let index = 0; index < MAX_ROLLOUT_NOTES; index += 1) {
    // A mature folder: a real note is the session's entries plus the model's own
    // output, and the output is capped at 20 000 characters. 200 of those are
    // ~4 MB, which is the size at which the byte recheck used to list the folder
    // on every rewrite — a shape the tiny notes below never reached.
    const modelOutput = 'x'.repeat(22_000)
    writeFileSync(
      path.join(store.rolloutDir, 'session-' + index + '.md'),
      [
        '# Session memory',
        '',
        '- session: C:/proj/session-' + index + '.jsonl',
        '- cwd: C:/proj',
        '- learned_at: 2026-01-01T00:00:00.000Z',
        '',
        '## Model output',
        '',
        '```text',
        modelOutput,
        '```',
        ''
      ].join('\n'),
      'utf8'
    )
  }
  return store
}

const store = buildStore()
const ledgerKb = Math.round(statSync(store.ledgerFile).size / 1024)
const revision = { mtimeMs: Date.now(), size: 4096, identity: '1:active' }
const session = 'C:/proj/session-active.jsonl'
const candidates = Array.from({ length: 3 }, (_, index) => ({
  scope: 'project',
  kind: 'fact',
  projectPath: 'C:/proj',
  text: 'The bundler configuration lives in the repository root, and entry ' + index + ' confirmed it.',
  evidence: 'the build output named bundler.config.ts'
}))
const payload = { cwd: 'C:/proj', candidates, raw: 'model output '.repeat(500) }
/** What an extraction that found nothing durable sends (the common settled turn). */
const emptyPayload = { cwd: 'C:/proj', candidates: [] }

const reset = () => {
  counts.ledgerReads = 0
  counts.recordWrites = 0
  counts.journalAppends = 0
  counts.rolloutListings = 0
  counts.stats = 0
  counts.asyncStats = 0
  counts.writes = 0
  counts.renames = 0
  counts.mkdirs = 0
}
/**
 * One measured call, or the cheapest of several.
 *
 * The counts are the contract, and they do not move with the machine. A single
 * timed read does: this check went red twice on a machine where the same call is
 * 8–13 ms, at 431 ms and 661 ms, because a note rewrite is a file write and a
 * scanner can stall one. `readings > 1` runs the call again and keeps the
 * cheapest observation — a real regression inflates every reading, so the
 * budget still catches it, while one stalled write no longer does. The counts
 * reported are the last reading's.
 */
async function measure(label, task, readings = 1) {
  let cheapest = Infinity
  for (let reading = 0; reading < readings; reading += 1) {
    reset()
    const started = process.hrtime.bigint()
    await task()
    cheapest = Math.min(cheapest, Number(process.hrtime.bigint() - started) / 1e6)
  }
  return { label, ...counts, ms: Number(cheapest.toFixed(1)), readings }
}

/* Cold calls seed the cache and the rollout counters; the readings follow. */
await store.markProcessed(session, undefined, undefined, revision)
await store.commitExtraction(session, payload, store.generation())
// The empty commit's first call may create the note; the readings follow one.
await store.commitExtraction(session, emptyPayload, store.generation())

const rows = []
rows.push(await measure('markProcessed', () => store.markProcessed(session, undefined, undefined, revision)))
rows.push(await measure('note rewrite', () => store.commitExtraction(session, payload, store.generation())))
// The one row with a time net on it, so it is read three times: a settled turn
// rewrites its own note, and a single stalled write is not a regression.
rows.push(
  await measure('note rewrite, again', () => store.commitExtraction(session, payload, store.generation()), 3)
)
// The common turn: the model found nothing durable. It must not rewrite the
// memory list (the entries file and its summary) for no change.
rows.push(await measure('empty commit', () => store.commitExtraction(session, emptyPayload, store.generation())))
rows.push(await measure('empty commit, again', () => store.commitExtraction(session, emptyPayload, store.generation())))
// A settled turn as the service runs it: the commit records the revision in the
// lock that already read the record, so the turn parses it once instead of
// twice (commit for the generation check, then the mark).
rows.push(
  await measure('settled turn, one transaction', () =>
    store.commitExtraction(session, emptyPayload, store.generation(), undefined, { stats: revision })
  )
)
// The mark really landed: same file, same revision, so the next settle skips it.
const settledMarked = store.wasProcessed(session, revision)

// The bytes the *store* writes, not the fixture's: the record is compact JSON
// because every fold parses and rewrites it.
const ledgerKbWritten = Math.round(statSync(store.ledgerFile).size / 1024)
// What the settled turn actually appended: one mark, not a record.
const journalKb = Math.round((statSync(store.revisionsFile).size / 1024) * 10) / 10
console.log(
  JSON.stringify(
    {
      ledgerRows: LEDGER_ROWS,
      ledgerKb,
      ledgerKbWritten,
      journalKb,
      memories: MEMORIES,
      notes: MAX_ROLLOUT_NOTES,
      settledMarked,
      rows
    },
    null,
    2
  )
)
rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
