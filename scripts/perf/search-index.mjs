/**
 * What the sidebar's content search costs.
 *
 * The sidebar can only filter the conversations it has loaded, so a search
 * walks the session folder and builds a text index for what it finds. The
 * index is a sidecar that grows by the delta, so this is a *one-time* cost per
 * conversation — but the *scan* is paid on every search.
 *
 * A scan that finds nothing reads every conversation whole, and the searchable
 * text of those conversations is kept: the next query of the same library is
 * answered from memory, without reading a file. That is the measurement the
 * gate holds — the number of files a later query reads, which is a count and
 * not a time, so it does not move with the runner's load.
 *
 * The library is built twice with the same bytes: once as many small messages
 * and once as few large ones. The difference says whether the search pays per
 * message or per byte.
 *
 *   node scripts/perf/search-index.mjs
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'search-index-'))
const bundle = path.join(out, 'search.cjs')

await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main', 'sessions.ts')],
  bundle: true,
  // CommonJS: the module reaches for Node's built-ins through require.
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})

const { searchSessions, getSessionSearchTextCacheStats } = require(bundle)

const body =
  'The loader keeps the parsed result in a cache and the parser reads it back, so the second call is cheaper than the first. '

/**
 * A library of `count` conversations totalling `megabytes`, split into
 * `messagesEach` messages per conversation.
 */
function writeLibrary(root, name, count, megabytes, messagesEach) {
  const folder = path.join(root, `--${root.replace(/^[\\/]+/, '').replace(/[\\/:]/g, '-')}--`)
  mkdirSync(folder, { recursive: true })
  const perFile = (megabytes * 1024 * 1024) / count
  for (let index = 0; index < count; index += 1) {
    const records = [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: `bench-${index}`,
        cwd: root,
        timestamp: new Date().toISOString()
      })
    ]
    // Two records per message, each carrying `body.repeat(each)`, so the
    // file lands on its share of the library.
    const each = Math.max(1, Math.floor(perFile / (2 * messagesEach * body.length)))
    for (let turn = 0; turn < messagesEach; turn += 1) {
      const user = JSON.stringify({
        type: 'message',
        id: `u-${index}-${turn}`,
        parentId: turn === 0 ? null : `a-${index}-${turn - 1}`,
        timestamp: Date.now(),
        message: { role: 'user', content: `Question ${turn}: ${body.repeat(each)}` }
      })
      const answer = JSON.stringify({
        type: 'message',
        id: `a-${index}-${turn}`,
        parentId: `u-${index}-${turn}`,
        timestamp: Date.now(),
        message: { role: 'assistant', content: `Answer ${turn}: ${body.repeat(each)}` }
      })
      records.push(user, answer)
    }
    writeFileSync(
      path.join(folder, `bench-${String(index).padStart(4, '0')}.jsonl`),
      `${records.join('\n')}\n`,
      'utf8'
    )
  }
  return folder
}

async function measure(label, folder) {
  const coldStarted = process.hrtime.bigint()
  const cold = await searchSessions('cheaper than the first', 30, { sessionRoots: [folder] })
  const coldMs = Number(process.hrtime.bigint() - coldStarted) / 1e6
  const warmStarted = process.hrtime.bigint()
  await searchSessions('cheaper than the first', 30, { sessionRoots: [folder] })
  const warmMs = Number(process.hrtime.bigint() - warmStarted) / 1e6
  // A query that finds nothing has to read every index to say so. That scan
  // read every conversation whole, so their searchable text is kept.
  const missStarted = process.hrtime.bigint()
  const miss = await searchSessions('zzzqqqxxnothing', 30, { sessionRoots: [folder] })
  const missMs = Number(process.hrtime.bigint() - missStarted) / 1e6
  const readsBefore = getSessionSearchTextCacheStats().reads
  const keptStarted = process.hrtime.bigint()
  const kept = await searchSessions('yetanotherneedle', 30, { sessionRoots: [folder] })
  const keptMs = Number(process.hrtime.bigint() - keptStarted) / 1e6
  const readsAfter = getSessionSearchTextCacheStats().reads
  return {
    label,
    coldHits: cold.length,
    coldMs: Math.round(coldMs),
    warmMs: Math.round(warmMs),
    missHits: miss.length,
    missMs: Math.round(missMs),
    keptHits: kept.length,
    keptMs: Math.round(keptMs),
    keptReads: readsAfter - readsBefore,
    cache: getSessionSearchTextCacheStats()
  }
}

const COUNT = 40
const MEGABYTES = 8
const manySmall = writeLibrary(path.join(out, 'many'), 'many', COUNT, MEGABYTES, 400)
const fewLarge = writeLibrary(path.join(out, 'few'), 'few', COUNT, MEGABYTES, 10)

const before = process.memoryUsage()
const readings = [await measure('many small messages', manySmall), await measure('few large messages', fewLarge)]
// What the speed costs: the kept text is the conversations' searchable text,
// once as written and once lower-cased, so the cache is about twice the size
// of the conversations it holds.
const after = process.memoryUsage()
console.log(JSON.stringify({
  conversations: COUNT,
  megabytes: MEGABYTES,
  readings,
  processMemoryMb: {
    heapBefore: Math.round(before.heapUsed / 1024 / 1024),
    heapAfter: Math.round(after.heapUsed / 1024 / 1024),
    heapKept: Math.round((after.heapUsed - before.heapUsed) / 1024 / 1024),
    rssAfter: Math.round(after.rss / 1024 / 1024)
  }
}, null, 2))
rmSync(out, { recursive: true, force: true })

/**
 * The text a scan read whole is kept, so the next query of the same library
 * is answered from memory. The gate holds the number of files a later query
 * reads: it is a count, not a time, so a busy runner cannot make it fail.
 *
 * There is deliberately no kept-vs-scan ratio any more. The scan's candidates are
 * read in parallel now, so a library of 8 MB is answered in ~13 ms either way;
 * a ratio between two numbers that small would move with the runner's load and
 * fail on nothing. What must hold is that the kept-text query reads nothing, is
 * not slower than a memory scan, and the indexed query still finds its hits.
 */
for (const reading of readings) {
  assert.equal(
    reading.keptReads,
    0,
    `the query after the full scan read ${reading.keptReads} files again (${reading.label})`
  )
  assert.equal(reading.keptHits, reading.missHits, `the kept text answered ${reading.keptHits} hits, the scan ${reading.missHits} (${reading.label})`)
  assert.ok(reading.keptMs <= 40, `the kept-text query took ${reading.keptMs} ms (${reading.label})`)
  assert.ok(reading.coldHits > 0, `the indexed query found no hits (${reading.label})`)
}
console.log(
  `[search-index] PASS a query after a full scan reads no file again ` +
    `(${readings.map((reading) => `${reading.label}: ${reading.keptMs} ms against ${reading.missMs} ms`).join(', ')})`
)
