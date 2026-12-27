/**
 * What the shared session-timing store costs per answer, and what it carries.
 *
 * The store is a union of every origin's measurements, so it grows with use: on
 * this machine it reached 2.8 MB and 59 324 entries, with one chat carrying 5 838
 * model durations. Two rounds fixed that — a batch became a journal line instead
 * of a rewrite, and the union keeps only what the renderer can read (128 entries
 * per field per session). Both are counts, and this holds them:
 *
 *   a batch            writes **0 bytes** of the payload and one journal line
 *   a restart          applies that line after the payload
 *   the union          128 entries a field a session, whatever was written before
 *   quit               folds the journal into the payload and drops it
 *
 *   node scripts/perf/timing-store.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const esbuild = require('esbuild')

const outDir = path.join(root, 'output', 'audit')
mkdirSync(outDir, { recursive: true })
const out = mkdtempSync(path.join(outDir, 'timing-store-'))
const bundlePath = path.join(out, 'session-timing.cjs')
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main', 'session-timing.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundlePath,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})

/* Count what the store writes, in bytes, before it loads. */

const fs = require('node:fs')
const realWriteFileSync = fs.writeFileSync
const realWriteFile = fs.promises.writeFile
const realAppendFile = fs.promises.appendFile
const counts = { payloadBytes: 0, journalBytes: 0, renames: 0 }
let payloadPath = ''
let journalPath = ''
/** The payload is written beside itself and renamed in, so its temp path counts too. */
const isPayloadPath = (file) =>
  file === payloadPath || (file.startsWith(`${payloadPath}.`) && file.endsWith('.tmp'))
const add = (which, value) => {
  counts[which] += Buffer.byteLength(String(value ?? ''), 'utf8')
}
fs.writeFileSync = function (file, value, ...rest) {
  if (isPayloadPath(String(file))) add('payloadBytes', value)
  if (String(file) === journalPath) add('journalBytes', value)
  return realWriteFileSync.call(this, file, value, ...rest)
}
fs.promises.writeFile = async function (file, value, ...rest) {
  if (isPayloadPath(String(file))) add('payloadBytes', value)
  if (String(file) === journalPath) add('journalBytes', value)
  return realWriteFile.call(this, file, value, ...rest)
}
fs.promises.appendFile = async function (file, value, ...rest) {
  if (isPayloadPath(String(file))) add('payloadBytes', value)
  if (String(file) === journalPath) add('journalBytes', value)
  return realAppendFile.call(this, file, value, ...rest)
}

const { SessionTimingStore } = require(bundlePath)

const FIELDS = ['modelDurationsMs', 'ttftDurationsMs', 'toolDurationsMs', 'runDurationsMs', 'generationWindowMs', 'generationOutputTokens']
const SESSIONS = 120
const ENTRIES = 400

const dir = mkdtempSync(path.join(out, 'data-'))
const file = path.join(dir, 'session-timing.json')
payloadPath = file
journalPath = `${file}.journal`

// A union that has grown the way a real one does: more entries a session than the
// renderer can read, six fields each.
const sessions = {}
for (let session = 0; session < SESSIONS; session += 1) {
  const record = { updatedAt: 1_700_000_000_000 + session }
  for (const field of FIELDS) {
    record[field] = {}
    for (let entry = 0; entry < ENTRIES; entry += 1) record[field][`id-${entry}`] = entry * 7
  }
  sessions[`C:/proj/session-${session}.jsonl`] = record
}
writeFileSync(file, JSON.stringify({ version: 1, timingVersion: 3, fileOriginSeeded: true, sessions }), 'utf8')
const seededKb = Math.round(statSync(file).size / 1024)

const resetCounts = () => {
  counts.payloadBytes = 0
  counts.journalBytes = 0
}
const time = (started) => Number((Number(process.hrtime.bigint() - started) / 1e6).toFixed(1))

// A launch: read the union, which trims it as it is sanitized.
const store = new SessionTimingStore(file)
let started = process.hrtime.bigint()
await store.load()
const loadMs = time(started)
const loaded = store.snapshot()
const loadedRecords = Object.values(loaded)
const loadedSessions = loadedRecords.length
const loadedEntries = loadedRecords.reduce(
  (sum, record) => sum + FIELDS.reduce((inner, field) => inner + Object.keys(record[field] ?? {}).length, 0),
  0
)
const CAP = 128
const fieldCounts = loadedRecords.flatMap((record) => FIELDS.map((field) => Object.keys(record[field] ?? {}).length))
const largestAfterLoad = fieldCounts.length > 0 ? Math.max(...fieldCounts) : 0
const smallestAfterLoad = fieldCounts.length > 0 ? Math.min(...fieldCounts) : 0
let minRetainedIndex = Number.POSITIVE_INFINITY
let maxRetainedIndex = Number.NEGATIVE_INFINITY
let keptNewest = loadedSessions === SESSIONS
for (const record of loadedRecords) {
  for (const field of FIELDS) {
    const keys = Object.keys(record[field] ?? {})
    if (keys.length !== CAP) keptNewest = false
    for (const key of keys) {
      const idx = key.startsWith('id-') ? Number(key.slice(3)) : Number.NaN
      if (!Number.isInteger(idx)) {
        keptNewest = false
        continue
      }
      if (idx < minRetainedIndex) minRetainedIndex = idx
      if (idx > maxRetainedIndex) maxRetainedIndex = idx
    }
  }
}
if (minRetainedIndex !== ENTRIES - CAP || maxRetainedIndex !== ENTRIES - 1) {
  keptNewest = false
}

// One answer's batch: two samples, and a save the debounce would have taken.
resetCounts()
started = process.hrtime.bigint()
store.applyBatch({
  samples: [
    { sessionKey: 'C:/proj/session-0.jsonl', field: 'modelDurationsMs', id: 'turn-a', duration: 1_200 },
    { sessionKey: 'C:/proj/session-0.jsonl', field: 'ttftDurationsMs', id: 'run-a', duration: 300 }
  ]
})
await store.save()
const batchMs = time(started)
const batch = { ...counts }

// A restart: a new instance over the same files.
resetCounts()
const restarted = new SessionTimingStore(file)
await restarted.load()
const restartedSnapshot = restarted.snapshot()
const restartedHasSample = restartedSnapshot['C:/proj/session-0.jsonl']?.ttftDurationsMs?.['run-a'] === 300

// Quit: the payload is written whole and the journal goes away.
resetCounts()
// A change is what makes quit fold: the restart itself wrote nothing, and a
// store with nothing new to say must not rewrite the file.
restarted.applyBatch({
  samples: [{ sessionKey: 'C:/proj/session-1.jsonl', field: 'ttftDurationsMs', id: 'run-b', duration: 420 }]
})
started = process.hrtime.bigint()
restarted.flushSync()
const foldMs = time(started)
const fold = { ...counts }
const payloadKb = Math.round(statSync(file).size / 1024)
const journalLeft = fs.existsSync(`${file}.journal`)

console.log(JSON.stringify({
  seeded: { sessions: SESSIONS, entriesPerField: ENTRIES, kb: seededKb },
  load: {
    ms: loadMs,
    sessions: loadedSessions,
    entries: loadedEntries,
    entriesPerFieldAfterLoad: largestAfterLoad,
    smallestPerFieldAfterLoad: smallestAfterLoad,
    minRetainedIndex: Number.isFinite(minRetainedIndex) ? minRetainedIndex : null,
    maxRetainedIndex: Number.isFinite(maxRetainedIndex) ? maxRetainedIndex : null,
    keptNewest
  },
  batch: { payloadBytes: batch.payloadBytes, journalBytes: batch.journalBytes, ms: batchMs },
  restart: { hasSample: restartedHasSample },
  fold: { payloadBytes: fold.payloadBytes, ms: foldMs, payloadKb, journalLeft },
  cap: 128
}, null, 2))

rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
rmSync(out, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
