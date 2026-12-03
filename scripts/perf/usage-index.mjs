/**
 * The Usage page, before and after the index it leaves behind.
 *
 * The totals read every conversation on disk. The reading of one conversation
 * is small â€?a record per billed message, not per byte â€?and it is keyed by the
 * file's identity, mtime and size, so it can be kept across launches and
 * re-validated with one `lstat` a conversation. This measures the three shapes:
 * the first page (every conversation read), the page in the same process (the
 * readings are in memory), and the page on the next launch (the index is on
 * disk).
 *
 * The gate holds **counts**, not stopwatches: a launch opens no conversation
 * the index already holds, resolves no path the walk proved, and produces the
 * same totals as the cold read.
 *
 *   node scripts/perf/usage-index.mjs
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'usage-index-'))
const bundle = path.join(out, 'sessions.cjs')

await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main', 'sessions.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})

const {
  getAggregatedUsage,
  clearSessionCache,
  configureUsageIndex,
  flushUsageIndex,
  getUsageIndexStats,
  getSessionVerificationStats
} = require(bundle)

const COUNT = Number(process.env.PI_DESKTOP_AUDIT_USAGE_SESSIONS ?? 200)
const DIRS = 4
const TURNS = 3

/** A turn's answer is large, because a real conversation is: the page reads it whole. */
const ANSWER = `Answer: the module exports a loader and a parser. ${'The loader keeps the parsed result in a cache the parser reads. '.repeat(350)}`

function buildLibrary(dir) {
  const sessions = path.join(dir, 'sessions')
  mkdirSync(sessions, { recursive: true })
  for (let index = 0; index < DIRS; index += 1) {
    const folder = path.join(sessions, `--proj-${index}--`)
    mkdirSync(folder, { recursive: true })
    for (let conversation = 0; conversation < COUNT / DIRS; conversation += 1) {
      const id = `${index}-${conversation}`
      const records = [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: `usage-${id}`,
          cwd: `C:/proj${index}`,
          timestamp: new Date(Date.now() - conversation * 60_000).toISOString()
        })
      ]
      for (let turn = 0; turn < TURNS; turn += 1) {
        records.push(
          JSON.stringify({
            type: 'message',
            id: `u-${id}-${turn}`,
            parentId: turn === 0 ? null : `a-${id}-${turn - 1}`,
            timestamp: new Date(Date.now() - conversation * 60_000 + turn * 1000).toISOString(),
            message: { role: 'user', content: `Question ${turn} about the module.` }
          }),
          JSON.stringify({
            type: 'message',
            id: `a-${id}-${turn}`,
            parentId: `u-${id}-${turn}`,
            timestamp: new Date(Date.now() - conversation * 60_000 + turn * 1000 + 500).toISOString(),
            message: {
              role: 'assistant',
              model: 'fixture/model',
              content: ANSWER,
              usage: { input: 10 + turn, output: 20 + conversation, totalTokens: 30 + turn + conversation }
            }
          })
        )
      }
      writeFileSync(path.join(folder, `usage-${id}.jsonl`), records.join('\n') + '\n', 'utf8')
    }
  }
  return sessions
}

const library = buildLibrary(out)
const snapshot = path.join(out, 'usage-index.json')
process.env.PI_CODING_AGENT_SESSION_DIR = library

const time = async (task) => {
  const started = process.hrtime.bigint()
  const value = await task()
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, value }
}
const summary = (usage) => ({
  allTime: usage.allTime,
  today: usage.today,
  week: usage.week,
  month: usage.month,
  byModel: usage.byModel,
  recentDays: usage.recentDays,
  heatmapDays: usage.heatmapDays
})

configureUsageIndex(snapshot)
clearSessionCache()
const cold = await time(() => getAggregatedUsage(library))
const coldStats = getSessionVerificationStats()
await flushUsageIndex()
const indexBytes = statSync(snapshot).size
const inMemory = getUsageIndexStats().entries

// The page again, in the same process: memory answers it.
const sameProcess = await time(() => getAggregatedUsage(library))

// And on the next launch: nothing in memory, the index on disk.
clearSessionCache()
configureUsageIndex(snapshot)
const beforeIndexed = getSessionVerificationStats()
const indexed = await time(() => getAggregatedUsage(library))
const afterIndexed = getSessionVerificationStats()
configureUsageIndex(null)

const indexedOpens = afterIndexed.fileOpens - beforeIndexed.fileOpens
const indexedPathVerifications = afterIndexed.pathVerifications - beforeIndexed.pathVerifications
const sameTotals = JSON.stringify(summary(cold.value)) === JSON.stringify(summary(indexed.value))

console.log(
  JSON.stringify(
    {
      conversations: COUNT,
      coldMs: Math.round(cold.ms),
      coldOpens: coldStats.fileOpens,
      coldPathVerifications: coldStats.pathVerifications,
      sameProcessMs: Math.round(sameProcess.ms),
      indexedMs: Math.round(indexed.ms),
      indexedOpens,
      indexedPathVerifications,
      indexEntries: inMemory,
      indexKb: Math.round(indexBytes / 1024),
      sameTotals
    },
    null,
    2
  )
)
rmSync(out, { recursive: true, force: true })

/**
 * A launch's Usage page does not read a conversation the index already holds.
 *
 * Counts first: an open per conversation is the shape the cold page pays, and
 * a count does not move with the runner's load. The totals have to agree with
 * the cold read exactly, or the index has changed what the page says.
 */
assert.equal(indexedOpens, 0, `a launch opened ${indexedOpens} conversations the index already held`)
assert.equal(
  indexedPathVerifications,
  0,
  `a launch resolved ${indexedPathVerifications} paths the walk already proved`
)
assert.equal(sameTotals, true, 'the indexed page and the cold page disagree')
assert.ok(indexBytes > 0, 'the index was not written')
assert.ok(
  indexed.ms <= Math.max(1, cold.ms) * 0.6,
  `the indexed page (${Math.round(indexed.ms)} ms) must be well under the cold one (${Math.round(cold.ms)} ms)`
)
console.log(
  `[usage-index] PASS a launch's Usage page opens no conversation ` +
    `(${Math.round(indexed.ms)} ms against ${Math.round(cold.ms)} ms cold, ` +
    `${Math.round(indexBytes / 1024)} KB of index for ${COUNT} conversations), ` +
    `resolves no path, and reports exactly the totals of the cold read`
)
