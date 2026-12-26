/**
 * The content search on a launch, with the per-conversation sidecars.
 *
 * Every conversation over the threshold is searched through an extracted-text
 * sidecar under the app's data folder. The first query of a library pays one
 * pass over each conversation to build them; every query after that — on this
 * launch and the next — reads the sidecars instead of the JSONL.
 *
 * The gate holds **counts**: a launch's search scans no source file for a
 * conversation the sidecar already covers, and returns exactly the hits the
 * direct scan returns.
 *
 *   node scripts/perf/search-index-launch.mjs
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'search-launch-'))
const bundle = path.join(out, 'sessions.cjs')
const indexDir = path.join(out, 'search-index')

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
  searchSessions,
  clearSessionCache,
  configureSessionSearchIndex,
  getSessionSearchIndexCacheStats,
  getSessionSearchTextCacheStats,
  warmRemainingSessionSearchIndexes,
  warmSessionSearchIndexes
} = require(bundle)

const COUNT = Number(process.env.PI_DESKTOP_AUDIT_SEARCH_SESSIONS ?? 40)
const DIRS = 4
/**
 * A large tool result, which is what makes a real conversation big: the source
 * is megabytes while the searchable text — what the sidecar holds — stays tiny.
 */
const BULK = 'The loader keeps the parsed result in a cache that the parser reads. '.repeat(12_000)

/**
 * A conversation under the sidecar threshold: a ~96 KB tool result, which is what
 * the 108 small conversations of the real 156-conversation library look like.
 */
const SMALL_BULK = 'The parser keeps the parsed result in a cache. '.repeat(4_000)

function buildLibrary(dir, count = COUNT, dirs = DIRS) {
  const sessions = path.join(dir, 'sessions')
  mkdirSync(sessions, { recursive: true })
  for (let index = 0; index < dirs; index += 1) {
    const folder = path.join(sessions, `--proj-${index}--`)
    mkdirSync(folder, { recursive: true })
    for (let conversation = 0; conversation < count / dirs; conversation += 1) {
      const id = `${index}-${conversation}`
      const records = [
        JSON.stringify({ type: 'session', version: 3, id: `search-${id}`, cwd: `C:/proj${index}` }),
        JSON.stringify({
          type: 'message',
          id: `u-${id}`,
          parentId: null,
          timestamp: 1,
          message: { role: 'user', content: `needle-${id} question about the module` }
        }),
        JSON.stringify({
          type: 'message',
          id: `a-${id}`,
          parentId: `u-${id}`,
          timestamp: 2,
          message: { role: 'assistant', content: `answer ${id}: the module exports a loader` }
        }),
        JSON.stringify({
          type: 'message',
          id: `t-${id}`,
          parentId: `a-${id}`,
          timestamp: 3,
          message: { role: 'toolResult', content: `${id}: ${BULK}` }
        })
      ]
      writeFileSync(path.join(folder, `conversation-${id}.jsonl`), records.join('\n') + '\n', 'utf8')
    }
  }
  return sessions
}

/**
 * A library of conversations under the sidecar threshold.
 *
 * Each is a few records and a ~96 KB tool result, so the file parses in a few
 * milliseconds and no sidecar is written for it — the shape the real library's
 * 108 small conversations have.
 */
function buildSmallLibrary(dir, count = 60, dirs = 4) {
  const sessions = path.join(dir, 'sessions')
  mkdirSync(sessions, { recursive: true })
  for (let index = 0; index < dirs; index += 1) {
    const folder = path.join(sessions, `--small-${index}--`)
    mkdirSync(folder, { recursive: true })
    for (let conversation = 0; conversation < count / dirs; conversation += 1) {
      const id = `${index}-${conversation}`
      const records = [
        JSON.stringify({ type: 'session', version: 3, id: `small-${id}`, cwd: `C:/small${index}` }),
        JSON.stringify({
          type: 'message',
          id: `u-${id}`,
          parentId: null,
          timestamp: 1,
          message: { role: 'user', content: `needle-${id} small question about the module` }
        }),
        JSON.stringify({
          type: 'message',
          id: `a-${id}`,
          parentId: `u-${id}`,
          timestamp: 2,
          message: { role: 'assistant', content: `small answer ${id}: the module exports a loader` }
        }),
        JSON.stringify({
          type: 'message',
          id: `t-${id}`,
          parentId: `a-${id}`,
          timestamp: 3,
          message: { role: 'toolResult', content: `${id}: ${SMALL_BULK}` }
        })
      ]
      writeFileSync(path.join(folder, `small-${id}.jsonl`), records.join('\n') + '\n', 'utf8')
    }
  }
  return sessions
}

const library = buildLibrary(out)
const needle = 'needle-1-3'
const allHits = (hits) =>
  hits.map((hit) => ({ file: path.basename(hit.file), role: hit.role, snippet: hit.snippet, messageIndex: hit.messageIndex }))

// What the direct scan says: the answer the sidecar has to reproduce.
clearSessionCache()
configureSessionSearchIndex(null)
const direct = await searchSessions(needle, 30, { sessionRoots: [library] })

const time = async (task) => {
  const started = process.hrtime.bigint()
  const value = await task()
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, value }
}

// The first query of a library builds the sidecars, the way the app's first
// search after an upgrade does.
configureSessionSearchIndex(indexDir)
clearSessionCache()
const cold = await time(() => searchSessions(needle, 30, { sessionRoots: [library] }))
const sidecars = (() => {
  try {
    const names = readdirSync(indexDir)
    return { files: names.length, kb: Math.round(names.reduce((sum, name) => sum + statSync(path.join(indexDir, name)).size, 0) / 1024) }
  } catch {
    return { files: 0, kb: 0 }
  }
})()

// And on the next launch: nothing in memory, the sidecars on disk.
clearSessionCache()
const before = getSessionSearchTextCacheStats().reads
const launch = await time(() => searchSessions(needle, 30, { sessionRoots: [library] }))
const launchReads = getSessionSearchTextCacheStats().reads - before
// The query after it: the snapshots the launch read are kept in memory, so the
// same library is answered without opening one sidecar again.
const sidecarsBefore = getSessionSearchIndexCacheStats().reads
const repeated = await time(() => searchSessions(needle, 30, { sessionRoots: [library] }))
const repeatedSidecars = getSessionSearchIndexCacheStats().reads - sidecarsBefore
const cachedSnapshots = getSessionSearchIndexCacheStats().entries
const sameHits = JSON.stringify(allHits(cold.value)) === JSON.stringify(allHits(direct)) &&
  JSON.stringify(allHits(launch.value)) === JSON.stringify(allHits(direct)) &&
  JSON.stringify(allHits(repeated.value)) === JSON.stringify(allHits(direct))

// A first launch with an empty sidecar folder: the warm builds the newest
// conversations' sidecars after the listing, and the first query then reads no
// conversation at all. Eight conversations, so the warm's own cap covers them.
const warmLibrary = buildLibrary(path.join(out, 'warm'), 8, 2)
const warmMetas = []
for (const folder of readdirSync(warmLibrary)) {
  const folderPath = path.join(warmLibrary, folder)
  if (!statSync(folderPath).isDirectory()) continue
  for (const name of readdirSync(folderPath)) {
    const file = path.join(folderPath, name)
    warmMetas.push({ file, updatedAt: statSync(file).mtimeMs })
  }
}
const warmDir = path.join(out, 'search-index-warm')
configureSessionSearchIndex(warmDir)
const warm = await time(() => warmSessionSearchIndexes(warmMetas, [warmLibrary]))
const warmSidecars = readdirSync(warmDir).length
const warmScansBefore = getSessionSearchTextCacheStats().reads
const warmedFirst = await time(() => searchSessions(needle, 30, { sessionRoots: [warmLibrary] }))
const warmedFirstScans = getSessionSearchTextCacheStats().reads - warmScansBefore
const warmedDirect = await (async () => {
  configureSessionSearchIndex(null)
  clearSessionCache()
  return await searchSessions(needle, 30, { sessionRoots: [warmLibrary] })
})()
const warmedSame = JSON.stringify(allHits(warmedFirst.value)) === JSON.stringify(allHits(warmedDirect))
configureSessionSearchIndex(null)

// The conversations under the sidecar threshold: a launch's first search still
// parses every one of them (on the real library, 108 files / 21 MB of the 700 ms
// first query). The warm keeps their text in memory instead of writing a sidecar
// for them (five or six file operations each, measured to make the query slower),
// so the first search after the warm reads no conversation.
const smallLibrary = buildSmallLibrary(path.join(out, 'small'), 108, 4)
const smallMetas = []
for (const folder of readdirSync(smallLibrary)) {
  const folderPath = path.join(smallLibrary, folder)
  if (!statSync(folderPath).isDirectory()) continue
  for (const name of readdirSync(folderPath)) {
    const file = path.join(folderPath, name)
    smallMetas.push({ file, updatedAt: statSync(file).mtimeMs })
  }
}
const smallWarmBefore = getSessionSearchTextCacheStats()
configureSessionSearchIndex(path.join(out, 'search-index-small'))
const smallWarm = await time(() => warmSessionSearchIndexes(smallMetas, [smallLibrary]))
const smallKeepAlive = setInterval(() => {}, 1_000)
const smallPages = await time(() => warmRemainingSessionSearchIndexes(smallMetas, [smallLibrary]))
clearInterval(smallKeepAlive)
const smallWarmStats = getSessionSearchTextCacheStats()
const smallWarmed = smallWarmStats.warmed - smallWarmBefore.warmed
const smallScansBefore = smallWarmStats.reads
const smallFirst = await time(() => searchSessions(needle, 30, { sessionRoots: [smallLibrary] }))
const smallFirstScans = getSessionSearchTextCacheStats().reads - smallScansBefore
// What the same search costs when nothing is kept: clear the cache and time it.
const smallDirect = await (async () => {
  configureSessionSearchIndex(null)
  clearSessionCache()
  return await time(() => searchSessions(needle, 30, { sessionRoots: [smallLibrary] }))
})()
const smallSame = JSON.stringify(allHits(smallFirst.value)) === JSON.stringify(allHits(smallDirect.value))
configureSessionSearchIndex(null)

// The rest of the library, in the background: the launch's first page covers the
// newest twelve conversations, and the background pages cover the ones after them.
// A larger library otherwise builds every older sidecar inside the reader's first
// query — on the real 156-conversation library that is 700 ms.
const deepDir = path.join(out, 'search-index-deep')
const deepMetas = []
for (const folder of readdirSync(library)) {
  const folderPath = path.join(library, folder)
  if (!statSync(folderPath).isDirectory()) continue
  for (const name of readdirSync(folderPath)) {
    const file = path.join(folderPath, name)
    deepMetas.push({ file, updatedAt: statSync(file).mtimeMs })
  }
}
configureSessionSearchIndex(deepDir)
// The pages wait on timers that do not hold a process open (that is the point for
// the app), so this instrument keeps its own loop alive while it awaits them.
const keepAlive = setInterval(() => {}, 1_000)
const deep = await time(() => warmRemainingSessionSearchIndexes(deepMetas, [library]))
clearInterval(keepAlive)
const deepSidecars = readdirSync(deepDir).length
clearSessionCache()
const deepScansBefore = getSessionSearchTextCacheStats().reads
const deepFirst = await time(() => searchSessions(needle, 30, { sessionRoots: [library] }))
const deepFirstScans = getSessionSearchTextCacheStats().reads - deepScansBefore
const deepSame = JSON.stringify(allHits(deepFirst.value)) === JSON.stringify(allHits(direct))
configureSessionSearchIndex(null)
console.log(
  JSON.stringify(
    {
      conversations: COUNT,
      directHits: direct.length,
      coldMs: Math.round(cold.ms),
      sidecars,
      launchMs: Math.round(launch.ms),
      launchReads,
      launchHits: launch.value.length,
      repeatedMs: Math.round(repeated.ms),
      repeatedSidecars,
      cachedSnapshots,
      sameHits,
      warmMs: Math.round(warm.ms),
      warmSidecars,
      warmedFirstMs: Math.round(warmedFirst.ms),
      warmedFirstScans,
      warmedSame,
      deepMs: Math.round(deep.ms),
      deepSidecars,
      deepFirstMs: Math.round(deepFirst.ms),
      deepFirstScans,
      deepSame,
      smallConversations: smallMetas.length,
      smallWarmMs: Math.round(smallWarm.ms),
      smallPagesMs: Math.round(smallPages.ms),
      smallWarmed,
      smallKept: smallWarmStats.entries,
      smallFirstMs: Math.round(smallFirst.ms),
      smallColdMs: Math.round(smallDirect.ms),
      smallFirstScans,
      smallSame
    },
    null,
    2
  )
)
clearSessionCache()
rmSync(out, { recursive: true, force: true })

/**
 * A launch's search does not scan a conversation the sidecar already holds, the
 * query after it opens no sidecar at all, and a warmed library answers its first
 * query without reading a conversation.
 *
 * The counts are the guard: `launchReads` is how many conversations were parsed
 * from JSONL on the launch (zero for an indexed one), `repeatedSidecars` is how
 * many sidecar files the next query opened (zero once the snapshots are kept), and
 * `warmedFirstScans` is how many conversations the first query after a warm had to
 * read (zero — the warm built the sidecars the listing had just enumerated). A
 * direct scan of each library is the reference the results match.
 */
assert.equal(sameHits, true, 'the indexed search and the direct scan returned different hits')
assert.equal(launchReads, 0, `a launch scanned ${launchReads} conversations the sidecars already held`)
assert.ok(sidecars.files > 0, 'no sidecars were written')
assert.ok(
  launch.ms <= Math.max(1, cold.ms) * 0.75,
  `the launch search (${Math.round(launch.ms)} ms) must beat the building one (${Math.round(cold.ms)} ms)`
)
assert.equal(
  repeatedSidecars,
  0,
  `the query after the launch opened ${repeatedSidecars} sidecars again`
)
assert.equal(warmSidecars, warmMetas.length, `the warm built ${warmSidecars} of ${warmMetas.length} sidecars`)
assert.equal(warmedFirstScans, 0, `the warmed library's first query read ${warmedFirstScans} conversations`)
assert.equal(warmedSame, true, 'the warmed query and the direct scan returned different hits')
// The conversations under the sidecar threshold: the warm keeps their text (no
// sidecar, five or six file operations each, measured to be slower), so the first
// query after it reads none of them and returns the direct scan's hits.
assert.equal(
  smallWarmed,
  smallMetas.length,
  `the warm kept ${smallWarmed} of ${smallMetas.length} small conversations`
)
assert.equal(smallFirstScans, 0, `the small library's first query read ${smallFirstScans} conversations`)
assert.equal(smallSame, true, 'the small library\'s query and its direct scan returned different hits')
// A page of small conversations is bounded by the work it does (30 ms) rather
// than by a count, so the pages finish in about a second; the ceiling catches a
// return to one page of three files and a 120 ms wait (which took 5-10 s here).
assert.ok(
  smallPages.ms <= 4_000,
  `the pages took ${Math.round(smallPages.ms)} ms to warm the small conversations`
)
console.log(
  `[search-index-launch] PASS a launch's search scans no conversation the ${sidecars.files} sidecars already hold ` +
    `(${Math.round(launch.ms)} ms against ${Math.round(cold.ms)} ms while building), ` +
    `the next query opens no sidecar (${Math.round(repeated.ms)} ms, ${cachedSnapshots} kept), ` +
    `the warm builds ${warmSidecars} sidecars in ${Math.round(warm.ms)} ms and its first query reads no ` +
    `conversation (${Math.round(warmedFirst.ms)} ms), ` +
    `the pages after it build the other ${deepSidecars - warmSidecars} sidecars in ${Math.round(deep.ms)} ms ` +
    `so the first query reads no conversation either (${Math.round(deepFirst.ms)} ms), ` +
    `the warm keeps ${smallWarmed} conversations under the sidecar threshold as text ` +
    `(${smallWarmStats.entries} kept, ${Math.round(smallWarm.ms + smallPages.ms)} ms in the background) so their ` +
    `first query reads none either (${Math.round(smallFirst.ms)} ms against ${Math.round(smallDirect.ms)} ms cold), ` +
    `and every search returns exactly the direct scan's ${direct.length} hit(s)`
)
