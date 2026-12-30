/**
 * What the sidebar's list costs after every turn.
 *
 * When a turn settles, the renderer refreshes the conversation list. That list
 * is global — every conversation of every project — so the refresh walks every
 * session file: one stat each, and a full parse of the file that changed.
 *
 * This measures the three shapes: the first listing (cold: every file is
 * parsed), the listing that follows (warm: the files are unchanged, so only
 * their stats are read), and the listing after the active conversation grew
 * (the shape every turn pays: the stats, plus one file parsed again).
 *
 * A turn that wrote a bookkeeping record (a mode status) between its messages
 * must still extend the metadata instead of re-reading the file, and the
 * hydration read after that turn must extend the conversation the same way;
 * both are the shape a real session has and are held as counts.
 *
 * It then lists a library **larger than the caches' old bounds** twice. The
 * metadata cache used to hold 2 000 entries and the canonical-path cache 5 000,
 * both with plain LRU eviction, and a listing walks every conversation: a walk
 * larger than the bound evicted the entries the same walk was about to need, so
 * every listing after the first read the whole library again — 13.9 s for a
 * second listing of 6 000 conversations, against 0.7 s now. The bounds are byte
 * budgets, and that second listing must read no file and resolve no path.
 *
 * The cold listing is held to **what it asks the filesystem**, not to a time.
 * The walk resolves each session folder once and checks it is below the root,
 * so a file inside it needs one `lstat` and one open: the counts below say that
 * the per-file `realpath`s (and the synchronous resolution each one paid) are
 * gone, and a count does not move with the runner's load.
 *
 *   node scripts/perf/session-list.mjs
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'session-list-'))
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
  listSessions,
  listSessionsForProjects,
  clearSessionCache,
  configureSessionIndexSnapshot,
  encodeWorkspaceDir,
  flushSessionIndexSnapshot,
  getSessionConversationCacheStats,
  getSessionListStats,
  getSessionMetaCacheStats,
  getSessionPathCacheStats,
  getSessionVerificationStats,
  readSessionConversation
} = require(bundle)

const COUNT = Number(process.env.PI_DESKTOP_AUDIT_SESSIONS ?? 300)
const DIRS = 3
const TURNS = Number(process.env.PI_DESKTOP_AUDIT_TURNS ?? 6)

/** How many turns the active conversation holds: a long one, so its parse shows. */
const ACTIVE_TURNS = Number(process.env.PI_DESKTOP_AUDIT_ACTIVE_TURNS ?? 2000)

function buildLibrary(dir) {
  const sessions = path.join(dir, 'sessions')
  mkdirSync(sessions, { recursive: true })
  for (let index = 0; index < DIRS; index += 1) {
    const folder = path.join(sessions, '--proj-' + index + '--')
    mkdirSync(folder, { recursive: true })
    for (let conversation = 0; conversation < COUNT / DIRS; conversation += 1) {
      // The first conversation of the first project is the long one: it is the
      // file a turn appends to, and the one whose parse the turn pays.
      const turns = index === 0 && conversation === 0 ? ACTIVE_TURNS : TURNS
      const records = [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 's-' + index + '-' + conversation,
          cwd: 'C:/proj' + index,
          timestamp: new Date().toISOString()
        })
      ]
      for (let turn = 0; turn < turns; turn += 1) {
        records.push(
          JSON.stringify({
            type: 'message',
            id: 'u-' + conversation + '-' + turn,
            parentId: turn === 0 ? null : 'a-' + conversation + '-' + (turn - 1),
            timestamp: Date.now(),
            message: { role: 'user', content: 'Question ' + turn + ' about the module and its exports.' }
          }),
          JSON.stringify({
            type: 'message',
            id: 'a-' + conversation + '-' + turn,
            parentId: 'u-' + conversation + '-' + turn,
            timestamp: Date.now(),
            message: { role: 'assistant', content: 'Answer ' + turn + ': the module exports a loader and a parser.' }
          })
        )
      }
      writeFileSync(
        path.join(folder, 's-' + index + '-' + conversation + '.jsonl'),
        records.join('\n') + '\n',
        'utf8'
      )
    }
  }
  return sessions
}

const library = buildLibrary(out)
const active = path.join(library, '--proj-0--', 's-0-0.jsonl')
// The listing walks every root it knows: the fixture and whatever Pi's own
// session folder is. Only the fixture belongs to this measurement.
process.env.PI_CODING_AGENT_SESSION_DIR = library

const time = async (task) => {
  const started = process.hrtime.bigint()
  await task()
  return Number(process.hrtime.bigint() - started) / 1e6
}

const coldBefore = { verification: getSessionVerificationStats(), paths: getSessionPathCacheStats(), list: getSessionListStats() }
const cold = await time(() => listSessions(undefined, library))
const coldAfter = { verification: getSessionVerificationStats(), paths: getSessionPathCacheStats(), list: getSessionListStats() }
// A listing keys each row from the folder it enumerated: these two counts say it
// formats a handful of folder paths rather than one per conversation, and that
// none of its folders needed a `realpath`.
const coldKnownPathCalls = coldAfter.paths.knownPathCalls - coldBefore.paths.knownPathCalls
const coldFolderRealpaths = coldAfter.list.folderRealpaths - coldBefore.list.folderRealpaths
const warmBefore = getSessionVerificationStats()
const warm = await time(() => listSessions(undefined, library))
const warmAfter = getSessionVerificationStats()
const scansBefore = getSessionMetaCacheStats().scans
// The turn that changes things: Pi appended to the active conversation. The
// records continue the same branch, so the metadata is extended from them
// rather than read from the file again.
appendFileSync(
  active,
  JSON.stringify({
    type: 'message',
    id: 'appended',
    // The appended record hangs on the branch's last entry: that is what a
    // turn writes, and it is what the append path recognises.
    parentId: 'a-0-' + (ACTIVE_TURNS - 1),
    timestamp: Date.now(),
    message: { role: 'user', content: 'one more' }
  }) + '\n',
  'utf8'
)
const afterAppend = await time(() => listSessions(undefined, library))
const warmAgain = await time(() => listSessions(undefined, library))
const stats = getSessionMetaCacheStats()

/* ------------------------------- the refresh after a settled turn */

// A second turn lands in the active conversation, and the renderer says which
// file changed. The listing answers from the one it holds: one conversation
// read, the rest returned as they are. The turn writes a bookkeeping status
// between its records — the shape Pi's extension entries have — and the
// metadata fast path must advance through it rather than read the file again.
appendFileSync(
  active,
  JSON.stringify({
    type: 'custom',
    id: 'appended-status',
    parentId: 'appended',
    timestamp: Date.now(),
    customType: 'pi-desktop-mode',
    data: { mode: 'default' }
  }) + '\n',
  'utf8'
)
appendFileSync(
  active,
  JSON.stringify({
    type: 'message',
    id: 'appended-2',
    parentId: 'appended-status',
    timestamp: Date.now(),
    message: { role: 'user', content: 'and another' }
  }) + '\n',
  'utf8'
)
const incrementalBefore = {
  list: getSessionListStats(),
  meta: getSessionMetaCacheStats(),
  paths: getSessionPathCacheStats()
}
const incrementalStarted = process.hrtime.bigint()
const incrementalList = await listSessions(undefined, library, { changed: [active] })
const incrementalMs = Number(process.hrtime.bigint() - incrementalStarted) / 1e6
const incrementalAfter = {
  list: getSessionListStats(),
  meta: getSessionMetaCacheStats(),
  paths: getSessionPathCacheStats()
}
const incremental = {
  ms: Math.round(incrementalMs),
  metaChecks: incrementalAfter.list.metaChecks - incrementalBefore.list.metaChecks,
  reused: incrementalAfter.list.reused - incrementalBefore.list.reused,
  scans: incrementalAfter.meta.scans - incrementalBefore.meta.scans,
  listed: incrementalList.length,
  changedMessageCount: incrementalList.find((meta) => meta.file === active)?.messageCount,
  knownPathCalls: incrementalAfter.paths.knownPathCalls - incrementalBefore.paths.knownPathCalls,
  folderRealpaths:
    incrementalAfter.list.folderRealpaths - incrementalBefore.list.folderRealpaths
}

/* ------------------- a hydrate after a run extends instead of re-reading */

/**
 * Opening a conversation a turn appended to is the reader's hydration read.
 * The appended records carry their own parents, and a bookkeeping status sits
 * between them exactly as Pi writes it, so the projection is extended from the
 * delta rather than read whole.
 */
const hydrateFile = path.join(library, '--proj-0--', 's-0-1.jsonl')
const hydrateBefore = getSessionConversationCacheStats()
await readSessionConversation(hydrateFile)
const hydrateFirst = getSessionConversationCacheStats()
appendFileSync(
  hydrateFile,
  JSON.stringify({
    type: 'custom',
    id: 'hydrate-status',
    parentId: 'a-1-' + (TURNS - 1),
    timestamp: Date.now(),
    customType: 'pi-desktop-mode',
    data: { mode: 'default' }
  }) + '\n' +
    JSON.stringify({
      type: 'message',
      id: 'hydrate-message',
      parentId: 'hydrate-status',
      timestamp: Date.now(),
      message: { role: 'user', content: 'after the status' }
    }) + '\n',
  'utf8'
)
const hydrateStarted = process.hrtime.bigint()
const hydrateSecond = await readSessionConversation(hydrateFile)
const hydrateMs = Number(process.hrtime.bigint() - hydrateStarted) / 1e6
const hydrateAfter = getSessionConversationCacheStats()
const hydrate = {
  ms: Math.round(hydrateMs * 10) / 10,
  reads: hydrateAfter.reads - hydrateFirst.reads,
  appends: hydrateAfter.appends - hydrateFirst.appends,
  messages: hydrateSecond.messages.length,
  cachedBefore: hydrateBefore.entries
}

// A caller that cannot say what changed (a rename, a project switch) still
// walks the whole library: the hint is an optimization, never the truth.
const fullBefore = getSessionListStats()
await listSessions(undefined, library)
const fullMetaChecks = getSessionListStats().metaChecks - fullBefore.metaChecks

/* ------------------- the phone's project listing answers from the kept one */

/**
 * `/api/home`, the project page, `/api/activity` and every `resolveSession` are
 * project-scoped listings, and they run after every settled turn and every
 * reconnect. A caller that cannot name the file that changed used to pay one
 * `lstat` per conversation; `reuse` lets it answer from the last full walk
 * within the same staleness bound, while the folder enumeration still finds a
 * conversation another Pi process added or deleted. The flag is the caller's
 * choice: without it the same project listing walks every file.
 */
const PHONE_PROJECTS = 3
const PHONE_CONVERSATIONS = 120
const phoneLibrary = path.join(out, 'phone-projects')
mkdirSync(phoneLibrary, { recursive: true })
const phoneCwd = 'C:/phone-project-0'
for (let projectIndex = 0; projectIndex < PHONE_PROJECTS; projectIndex += 1) {
  const cwd = 'C:/phone-project-' + projectIndex
  const folder = path.join(phoneLibrary, encodeWorkspaceDir(cwd))
  mkdirSync(folder, { recursive: true })
  for (let conversation = 0; conversation < PHONE_CONVERSATIONS; conversation += 1) {
    writeFileSync(
      path.join(folder, 'p-' + projectIndex + '-' + conversation + '.jsonl'),
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'p-' + projectIndex + '-' + conversation,
          cwd,
          timestamp: new Date().toISOString()
        }),
        JSON.stringify({
          type: 'message',
          id: 'u-' + conversation,
          parentId: null,
          timestamp: Date.now(),
          message: { role: 'user', content: 'phone question' }
        }),
        JSON.stringify({
          type: 'message',
          id: 'a-' + conversation,
          parentId: 'u-' + conversation,
          timestamp: Date.now(),
          message: { role: 'assistant', content: 'phone answer' }
        })
      ].join('\n') + '\n',
      'utf8'
    )
  }
}
// The desktop's own global listing is what keeps the rows (a launch and every
// settled turn run it); the phone's routes then answer from it.
await listSessions(undefined, phoneLibrary)
const phoneReuseBefore = getSessionListStats()
const phoneReuseStarted = process.hrtime.bigint()
const phoneListed = await listSessions(phoneCwd, phoneLibrary, { reuse: true })
const phoneReuseMs = Number(process.hrtime.bigint() - phoneReuseStarted) / 1e6
const phoneReuseAfter = getSessionListStats()
// The same call again: the first one may be paying the folder's own first
// touch (a `stat` and a `readdir` on a path this process has not seen).
const phoneReuseAgainStarted = process.hrtime.bigint()
const phoneReuseAgainList = await listSessions(phoneCwd, phoneLibrary, { reuse: true })
const phoneReuseAgainMs = Number(process.hrtime.bigint() - phoneReuseAgainStarted) / 1e6
const phoneReuseAgainAfter = getSessionListStats()
const phoneFullBefore = getSessionListStats()
const phoneFullStarted = process.hrtime.bigint()
await listSessions(phoneCwd, phoneLibrary)
const phoneFullMs = Number(process.hrtime.bigint() - phoneFullStarted) / 1e6
const phoneFullChecks = getSessionListStats().metaChecks - phoneFullBefore.metaChecks
// The enumeration still runs: a conversation another process added is read, and
// a deleted one leaves no row.
const phoneFolder = path.join(phoneLibrary, encodeWorkspaceDir(phoneCwd))
const phoneAdded = path.join(phoneFolder, 'added.jsonl')
writeFileSync(
  phoneAdded,
  [
    JSON.stringify({ type: 'session', version: 3, id: 'added', cwd: phoneCwd, timestamp: new Date().toISOString() }),
    JSON.stringify({
      type: 'message',
      id: 'u',
      parentId: null,
      timestamp: Date.now(),
      message: { role: 'user', content: 'new phone question' }
    }),
    JSON.stringify({
      type: 'message',
      id: 'a',
      parentId: 'u',
      timestamp: Date.now(),
      message: { role: 'assistant', content: 'new phone answer' }
    })
  ].join('\n') + '\n',
  'utf8'
)
const phoneAddedBefore = getSessionListStats()
const phoneAddedList = await listSessions(phoneCwd, phoneLibrary, { reuse: true })
const phoneAddedChecks = getSessionListStats().metaChecks - phoneAddedBefore.metaChecks
rmSync(phoneAdded)
const phoneRemovedList = await listSessions(phoneCwd, phoneLibrary, { reuse: true })
const projectReuse = {
  conversations: PHONE_CONVERSATIONS,
  listed: phoneListed.length,
  metaChecks: phoneReuseAfter.metaChecks - phoneReuseBefore.metaChecks,
  reused: phoneReuseAfter.reused - phoneReuseBefore.reused,
  ms: Math.round(phoneReuseMs * 10) / 10,
  againMs: Math.round(phoneReuseAgainMs * 10) / 10,
  againChecks: phoneReuseAgainAfter.metaChecks - phoneReuseAfter.metaChecks,
  againReused: phoneReuseAgainAfter.reused - phoneReuseAfter.reused,
  againListed: phoneReuseAgainList.length,
  fullMs: Math.round(phoneFullMs * 10) / 10,
  fullChecks: phoneFullChecks,
  addedChecks: phoneAddedChecks,
  addedListed: phoneAddedList.length,
  removedListed: phoneRemovedList.length
}

/* ------------------------------------- the next launch's first listing */

/** What a launch pays for its first listing when the last launch left an index. */
const snapshotFile = path.join(out, 'session-index.json')
configureSessionIndexSnapshot(snapshotFile)
await flushSessionIndexSnapshot()
const snapshotBytes = statSync(snapshotFile).size
clearSessionCache()
configureSessionIndexSnapshot(snapshotFile)
const snapshotBefore = {
  meta: getSessionMetaCacheStats(),
  verification: getSessionVerificationStats()
}
const snapshotListing = await time(() => listSessions(undefined, library))
const snapshotAfter = {
  meta: getSessionMetaCacheStats(),
  verification: getSessionVerificationStats()
}
const snapshot = {
  bytes: snapshotBytes,
  listingMs: Math.round(snapshotListing),
  perFileMs: Math.round((snapshotListing / Math.max(1, COUNT)) * 1000) / 1000,
  scans: snapshotAfter.meta.scans - snapshotBefore.meta.scans,
  opens: snapshotAfter.verification.fileOpens - snapshotBefore.verification.fileOpens,
  pathVerifications:
    snapshotAfter.verification.pathVerifications - snapshotBefore.verification.pathVerifications
}
configureSessionIndexSnapshot(null)

/* ------------------------------ a library larger than the caches' old bounds */

/** Bigger than the old 2 000-entry and 5 000-path bounds, so a count bound shows. */
const LARGE_COUNT = Number(process.env.PI_DESKTOP_AUDIT_LARGE_SESSIONS ?? 6000)
const LARGE_DIRS = 10

function buildLargeLibrary(dir) {
  const sessions = path.join(dir, 'sessions')
  mkdirSync(sessions, { recursive: true })
  for (let index = 0; index < LARGE_DIRS; index += 1) {
    const folder = path.join(sessions, '--proj-' + index + '--')
    mkdirSync(folder, { recursive: true })
    for (let conversation = 0; conversation < LARGE_COUNT / LARGE_DIRS; conversation += 1) {
      const records = [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'l-' + index + '-' + conversation,
          cwd: 'C:/proj' + index,
          timestamp: new Date().toISOString()
        }),
        JSON.stringify({
          type: 'message',
          id: 'u-' + conversation,
          parentId: null,
          timestamp: Date.now(),
          message: { role: 'user', content: 'Question about the module and its exports.' }
        }),
        JSON.stringify({
          type: 'message',
          id: 'a-' + conversation,
          parentId: 'u-' + conversation,
          timestamp: Date.now(),
          message: { role: 'assistant', content: 'Answer: the module exports a loader and a parser.' }
        })
      ]
      writeFileSync(
        path.join(folder, 'l-' + index + '-' + conversation + '.jsonl'),
        records.join('\n') + '\n',
        'utf8'
      )
    }
  }
  return sessions
}

const largeLibrary = buildLargeLibrary(path.join(out, 'large'))
const largeCold = await time(() => listSessions(undefined, largeLibrary))
const largeBefore = { meta: getSessionMetaCacheStats(), paths: getSessionPathCacheStats() }
const largeWarm = await time(() => listSessions(undefined, largeLibrary))
const largeAfter = { meta: getSessionMetaCacheStats(), paths: getSessionPathCacheStats() }

// The same library on the next launch: the index the listing just kept, read
// back after nothing is left in memory.
configureSessionIndexSnapshot(snapshotFile)
await flushSessionIndexSnapshot()
const largeSnapshotBytes = statSync(snapshotFile).size
clearSessionCache()
configureSessionIndexSnapshot(snapshotFile)
const largeSnapshotBefore = {
  meta: getSessionMetaCacheStats(),
  verification: getSessionVerificationStats()
}
const largeIndexed = await time(() => listSessions(undefined, largeLibrary))
const largeSnapshotAfter = {
  meta: getSessionMetaCacheStats(),
  verification: getSessionVerificationStats()
}
configureSessionIndexSnapshot(null)

// A turn settles in one of the 6 000 conversations: the refresh reads that one.
const largeActive = path.join(largeLibrary, '--proj-0--', 'l-0-0.jsonl')
appendFileSync(
  largeActive,
  JSON.stringify({
    type: 'message',
    id: 'l-appended',
    parentId: 'a-0',
    timestamp: Date.now(),
    message: { role: 'user', content: 'one more' }
  }) + '\n',
  'utf8'
)
const largeIncrementalBefore = {
  list: getSessionListStats(),
  meta: getSessionMetaCacheStats(),
  paths: getSessionPathCacheStats()
}
const largeIncrementalStarted = process.hrtime.bigint()
const largeIncrementalList = await listSessions(undefined, largeLibrary, { changed: [largeActive] })
const largeIncrementalMs = Number(process.hrtime.bigint() - largeIncrementalStarted) / 1e6
const largeIncrementalAfter = {
  list: getSessionListStats(),
  meta: getSessionMetaCacheStats(),
  paths: getSessionPathCacheStats()
}

const large = {
  conversations: LARGE_COUNT,
  folders: LARGE_DIRS,
  coldMs: Math.round(largeCold),
  warmMs: Math.round(largeWarm),
  incrementalMs: Math.round(largeIncrementalMs),
  incrementalMetaChecks: largeIncrementalAfter.list.metaChecks - largeIncrementalBefore.list.metaChecks,
  incrementalReused: largeIncrementalAfter.list.reused - largeIncrementalBefore.list.reused,
  incrementalScans: largeIncrementalAfter.meta.scans - largeIncrementalBefore.meta.scans,
  incrementalListed: largeIncrementalList.length,
  incrementalFolderScans:
    largeIncrementalAfter.list.scans - largeIncrementalBefore.list.scans,
  incrementalKnownPathCalls:
    largeIncrementalAfter.paths.knownPathCalls - largeIncrementalBefore.paths.knownPathCalls,
  incrementalFolderRealpaths:
    largeIncrementalAfter.list.folderRealpaths - largeIncrementalBefore.list.folderRealpaths,
  indexedMs: Math.round(largeIndexed),
  indexedBytes: largeSnapshotBytes,
  indexedScans: largeSnapshotAfter.meta.scans - largeSnapshotBefore.meta.scans,
  scansOnWarm: largeAfter.meta.scans - largeBefore.meta.scans,
  pathMissesOnWarm: largeAfter.paths.misses - largeBefore.paths.misses,
  entries: largeAfter.meta.entries,
  bytes: largeAfter.meta.bytes
}

/* ------------------- the phone's home screen lists every project at once */

/**
 * `/api/home` and `/api/activity` answer every registered project at once, and
 * they used to call the project listing once per project. Each of those calls
 * repeats the listing's fixed work — the sessions root's own stat/realpath and
 * readdir, the folder resolution, the folder's realpath — so a home screen with
 * twenty-four projects paid it twenty-four times, one after another. One call
 * for every project shares that work and still enumerates each folder.
 *
 * The count is the guard: twenty-four project listings are twenty-four
 * listings, and the one call that replaces them is one. The time is evidence,
 * measured moments apart on one machine.
 */
const HOME_PROJECTS = 24
const HOME_CONVERSATIONS = 60
const homeLibrary = path.join(out, 'home-projects')
mkdirSync(homeLibrary, { recursive: true })
const homeCwds = []
for (let projectIndex = 0; projectIndex < HOME_PROJECTS; projectIndex += 1) {
  const cwd = 'C:/home-project-' + projectIndex
  homeCwds.push(cwd)
  const folder = path.join(homeLibrary, encodeWorkspaceDir(cwd))
  mkdirSync(folder, { recursive: true })
  for (let conversation = 0; conversation < HOME_CONVERSATIONS; conversation += 1) {
    writeFileSync(
      path.join(folder, 'h-' + projectIndex + '-' + conversation + '.jsonl'),
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'h-' + projectIndex + '-' + conversation,
          cwd,
          timestamp: new Date().toISOString()
        }),
        JSON.stringify({
          type: 'message',
          id: 'u-' + conversation,
          parentId: null,
          timestamp: Date.now(),
          message: { role: 'user', content: 'home question' }
        }),
        JSON.stringify({
          type: 'message',
          id: 'a-' + conversation,
          parentId: 'u-' + conversation,
          timestamp: Date.now(),
          message: { role: 'assistant', content: 'home answer' }
        })
      ].join('\n') + '\n',
      'utf8'
    )
  }
}
// The kept listing a launch and every settled turn build.
await listSessions(undefined, homeLibrary)

const homeSequentialScansBefore = getSessionListStats().scans
const homeSequentialStarted = process.hrtime.bigint()
const homeSequentialRows = []
for (const cwd of homeCwds) {
  homeSequentialRows.push(...(await listSessions(cwd, homeLibrary, { reuse: true })))
}
const homeSequentialMs = Number(process.hrtime.bigint() - homeSequentialStarted) / 1e6
const homeSequentialScans = getSessionListStats().scans - homeSequentialScansBefore

const homeOneScansBefore = getSessionListStats().scans
const homeOneStarted = process.hrtime.bigint()
const homeOneRows = await listSessionsForProjects(homeCwds, homeLibrary, { reuse: true })
const homeOneMs = Number(process.hrtime.bigint() - homeOneStarted) / 1e6
const homeOneScans = getSessionListStats().scans - homeOneScansBefore

const home = {
  projects: HOME_PROJECTS,
  conversations: HOME_CONVERSATIONS,
  sequentialMs: Math.round(homeSequentialMs * 10) / 10,
  oneMs: Math.round(homeOneMs * 10) / 10,
  scansSequential: homeSequentialScans,
  scansOne: homeOneScans,
  rows: homeOneRows.length,
  sameRows:
    homeSequentialRows.map((meta) => meta.file).sort().join('\n') ===
    homeOneRows.map((meta) => meta.file).sort().join('\n')
}

console.log(
  JSON.stringify({
    sessions: COUNT,
    activeTurns: ACTIVE_TURNS,
    coldMs: Math.round(cold),
    warmMs: Math.round(warm),
    afterAppendMs: Math.round(afterAppend),
    warmAgainMs: Math.round(warmAgain),
    perFileMs: Math.round((warm / Math.max(1, COUNT)) * 1000) / 1000,
    /** What the cold listing asked the filesystem, per conversation. */
    coldOpens: coldAfter.verification.fileOpens - coldBefore.verification.fileOpens,
    coldPathVerifications:
      coldAfter.verification.pathVerifications - coldBefore.verification.pathVerifications,
    coldSyncResolutions: coldAfter.paths.syncResolutions - coldBefore.paths.syncResolutions,
    coldKnownPathCalls,
    coldFolderRealpaths,
    warmOpens: warmAfter.fileOpens - warmBefore.fileOpens,
    incremental,
    hydrate,
    fullMetaChecks,
    projectReuse,
    home,
    snapshot,
    scansBeforeAppend: scansBefore,
    scansAfterAppend: stats.scans,
    appends: stats.appends,
    large
  }, null, 2)
)
rmSync(out, { recursive: true, force: true })

/**
 * A cold listing opens each conversation once, and resolves no path twice.
 *
 * These are counts: the walk already resolved the folder, so what is left per
 * file is an `lstat` and an open. A `realpath` per file, or a synchronous one
 * anywhere on the walk, is the shape the fast path replaced.
 */
assert.equal(
  coldAfter.verification.fileOpens - coldBefore.verification.fileOpens,
  COUNT,
  'a cold listing must open each conversation exactly once'
)
assert.equal(
  coldAfter.verification.pathVerifications - coldBefore.verification.pathVerifications,
  0,
  'a cold listing must not resolve a path the walk already proved'
)
assert.equal(
  coldAfter.paths.syncResolutions - coldBefore.paths.syncResolutions,
  0,
  'a cold listing must not resolve a path synchronously on the main thread'
)
assert.equal(warmAfter.fileOpens - warmBefore.fileOpens, 0, 'a warm listing must open no file')

/**
 * A listing keys its rows from the folder it enumerated.
 *
 * Counts, not times: a 300-conversation listing (3 folders) formats a handful of
 * folder paths, never one per conversation, and none of its folders needed a
 * `realpath` — the root's own `readdir` is the proof. A revert to
 * `canonicalKnownPath` per file shows up as ~one call a conversation, and a
 * revert to a folder `realpath` as ~one per project.
 */
assert.ok(
  coldKnownPathCalls <= 12,
  `a cold listing formatted ${coldKnownPathCalls} paths for ${COUNT} conversations`
)
assert.equal(coldFolderRealpaths, 0, `a cold listing resolved ${coldFolderRealpaths} folder paths`)
assert.ok(
  incremental.knownPathCalls <= 12,
  `a refresh formatted ${incremental.knownPathCalls} paths for ${COUNT} conversations`
)
assert.equal(
  incremental.folderRealpaths,
  0,
  `a refresh resolved ${incremental.folderRealpaths} folder paths`
)

/**
 * A refresh that names the one conversation it knows changed reads one.
 *
 * The count is the whole point of the kept listing: the work is proportional
 * to what changed, not to the library. The append also takes the metadata
 * fast path, so nothing is parsed. A caller with no hint still gets a walk,
 * which is the escape hatch that keeps the optimization honest.
 */
assert.equal(incremental.metaChecks, 1, `a refresh read ${incremental.metaChecks} conversations for one changed file`)
assert.equal(incremental.reused, incremental.listed - 1, 'every other conversation comes from the kept listing')
assert.equal(incremental.scans, 0, 'the changed conversation must be extended, not parsed again')
assert.equal(incremental.changedMessageCount, 2 * ACTIVE_TURNS + 2, 'the changed row carries the new turn')
assert.equal(fullMetaChecks, COUNT, 'a full walk must check every conversation')

/**
 * A hydrate after a run extends the projection instead of reading the file.
 *
 * The appended status is the record that used to end the fast path: the chain
 * was only advanced through messages, so the next message hung on an entry the
 * fast path had skipped and the file was read whole. A count, not a time.
 */
assert.equal(hydrate.reads, 0, `a hydrate after a run read the file ${hydrate.reads} more times`)
assert.equal(hydrate.appends, 1, 'a hydrate after a run did not take the append path')
assert.equal(hydrate.messages, 2 * TURNS + 1, 'the hydration carries the appended message')

/**
 * The phone's project listing answers from the kept listing.
 *
 * A count, not a time: a project listing that cannot name the file that changed
 * reads no conversation when it is allowed to reuse the last full walk, and the
 * folder enumeration is what finds a conversation another process added or
 * deleted. Without the flag the same listing checks every file — the walk is
 * still there for the callers that must see an append at once.
 */
assert.equal(projectReuse.metaChecks, 0, `a project listing read ${projectReuse.metaChecks} conversations`)
assert.equal(projectReuse.reused, PHONE_CONVERSATIONS, 'the project rows must come from the kept listing')
assert.equal(projectReuse.againChecks, 0, `a repeated project listing read ${projectReuse.againChecks} conversations`)
assert.equal(projectReuse.againReused, PHONE_CONVERSATIONS, 'a repeated project listing must reuse every row')
assert.equal(projectReuse.againListed, PHONE_CONVERSATIONS, 'a repeated project listing must answer every row')
assert.equal(projectReuse.listed, PHONE_CONVERSATIONS)
assert.equal(projectReuse.fullChecks, PHONE_CONVERSATIONS, 'a project walk without the flag must check every file')
assert.equal(projectReuse.addedChecks, 1, 'a conversation another process added must be read')
assert.equal(projectReuse.addedListed, PHONE_CONVERSATIONS + 1, 'the added conversation must be listed')
assert.equal(projectReuse.removedListed, PHONE_CONVERSATIONS, 'the deleted conversation must be gone')

/**
 * One listing answers the home screen's projects, not one listing each.
 *
 * Counts, not times: the loop is one listing per project and the call that
 * replaces it is one, which a fast runner cannot hide. The rows must be the
 * same ones, or the home screen would show a different library than the project
 * page. The time is evidence, measured moments apart on the same machine.
 */
assert.equal(
  home.scansSequential,
  HOME_PROJECTS,
  `the loop listed ${home.scansSequential} of ${HOME_PROJECTS} projects`
)
assert.equal(home.scansOne, 1, `the home listing ran ${home.scansOne} times`)
assert.equal(
  home.rows,
  HOME_PROJECTS * HOME_CONVERSATIONS,
  `the home listing answered ${home.rows} rows`
)
assert.equal(home.sameRows, true, 'the one call answered different rows than the per-project listings')
assert.ok(
  home.oneMs < home.sequentialMs,
  `the one call (${home.oneMs} ms) must beat ${HOME_PROJECTS} project listings (${home.sequentialMs} ms)`
)

/**
 * A launch's first listing answers from the index the last one wrote.
 *
 * The count is the guard: no conversation is parsed again. The time is
 * evidence, with a floor far below a re-parse — a loaded machine moves both
 * sides of the comparison the same way.
 */
assert.equal(snapshot.scans, 0, 'a launch must not parse a conversation the index already holds')
// No time comparison at this size. For three hundred conversations the index's
// 380 KB of JSON can lose to three hundred tiny files the page cache already
// holds: 21 ms against 75 ms on a quiet machine, 203 against 72 on a busy one.
// The count above is what says the index was used, and the library below is
// where the ratio has the headroom to mean something.

/**
 * The index is what makes a *large* library's first listing affordable.
 *
 * Counts first: a launch parses none of the 6 000 conversations the index
 * holds. The time is evidence next to the cold listing of the same library,
 * measured on the same machine moments earlier.
 */
assert.equal(
  large.indexedScans,
  0,
  `a launch parsed ${large.indexedScans} of ${LARGE_COUNT} conversations the index already held`
)
assert.ok(
  large.indexedMs <= Math.max(1, large.coldMs) * 0.75,
  `the indexed listing of ${LARGE_COUNT} conversations (${large.indexedMs} ms) must beat the cold one (${large.coldMs} ms)`
)

/**
 * The turn that appends to a conversation must not read the file again.
 *
 * The count is a count and not a time: the appended records continue the same
 * branch, so the metadata is extended from them. A reader that reads the file
 * again would show up here as a scan, whatever the machine's load is.
 */
assert.equal(
  stats.scans,
  scansBefore,
  `the listing after the append read ${stats.scans - scansBefore} files again`
)
assert.ok(stats.appends >= 1, 'the appended records did not take the append path')

/**
 * A library larger than the caches' old bounds must stay warm.
 *
 * Counts, not times: a count bound below the library is exactly what this
 * catches, and a count does not move with the runner's load.
 */
assert.equal(
  large.scansOnWarm,
  0,
  `a second listing of ${LARGE_COUNT} conversations read ${large.scansOnWarm} files again`
)
assert.equal(
  large.pathMissesOnWarm,
  0,
  `a second listing of ${LARGE_COUNT} conversations resolved ${large.pathMissesOnWarm} paths again`
)
assert.equal(
  large.incrementalMetaChecks,
  1,
  `a refresh read ${large.incrementalMetaChecks} of ${LARGE_COUNT} conversations for one changed file`
)
assert.equal(large.incrementalScans, 0, 'the changed conversation must be extended, not parsed again')
// One enumeration is the contract, not a cost to remove: it is what finds a
// conversation another Pi process added or deleted. Skipping it for a few seconds
// was tried and refused by two tests: a refresh must notice both.
assert.equal(
  large.incrementalFolderScans,
  1,
  `a refresh enumerated the project folders ${large.incrementalFolderScans} times`
)
// A count, not a time: one folder's canonical form per folder, never one path
// a conversation. The refresh walks every root (the small fixture and the 6 000
// one), so the bound is its folders plus the other root's.
assert.ok(
  large.incrementalKnownPathCalls <= 20,
  `a refresh of ${LARGE_COUNT} conversations formatted ${large.incrementalKnownPathCalls} paths`
)
assert.equal(
  large.incrementalFolderRealpaths,
  0,
  `a refresh of ${LARGE_COUNT} conversations resolved ${large.incrementalFolderRealpaths} folder paths`
)
console.log(
  `[session-list] PASS a listing after a turn extends the metadata instead of reading the file ` +
    `(${stats.appends} appends, ${stats.scans} scans), a hydrate after a run ` +
    `extends the projection instead of reading it (${hydrate.appends} append, ${hydrate.reads} reads, ` +
    `${hydrate.ms} ms for ${hydrate.messages} messages), a refresh for one changed file reads ` +
    `${incremental.metaChecks} conversation and reuses ${incremental.reused} ` +
    `(${incremental.ms} ms; a full walk still checks all ${fullMetaChecks}), ` +
    `a cold listing opens each conversation once ` +
    `and resolves no path again (${coldAfter.verification.fileOpens - coldBefore.verification.fileOpens} opens, ` +
    `0 realpaths), a launch answers its first listing from the saved index ` +
    `(${snapshot.scans} parsed, ${snapshot.listingMs} ms against ${Math.round(cold)} ms cold, ` +
    `${Math.round((snapshot.bytes / 1024))} KB), a launch reads a ${LARGE_COUNT}-conversation library ` +
    `from the saved index in ${large.indexedMs} ms against ${large.coldMs} ms cold ` +
    `(${large.indexedScans} parsed), a refresh of that library for one changed conversation reads ` +
    `${large.incrementalMetaChecks} in ${large.incrementalMs} ms (warm walk ${large.warmMs} ms, ` +
    `${large.incrementalFolderScans} folder enumeration), ` +
    `a phone project listing reads ${projectReuse.metaChecks} of ${projectReuse.conversations} conversations ` +
    `in ${projectReuse.ms} ms (${projectReuse.againMs} ms repeated) against ${projectReuse.fullMs} ms for the walk ` +
    `(${projectReuse.reused} reused; the walk checks ${projectReuse.fullChecks}), ` +
    `the home screen's ${HOME_PROJECTS} projects in ${home.oneMs} ms against ` +
    `${home.sequentialMs} ms for one listing each (${home.scansOne} scan against ` +
    `${home.scansSequential}, ${home.rows} rows), ` +
    `a second listing of ${LARGE_COUNT} conversations ` +
    `reads no file and resolves no path (${large.warmMs} ms warm, ${large.coldMs} ms cold)`
)
