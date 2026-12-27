import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ipcMain } from 'electron'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import fsPromises, { open, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  appendSessionName,
  clearSessionCache,
  configureSessionIndexSnapshot,
  configureSessionMetaCache,
  configureSessionSearchIndex,
  warmSessionSearchIndexes,
  warmRemainingSessionSearchIndexes,
  configureUsageIndex,
  encodeWorkspaceDir,
  flushSessionIndexSnapshot,
  flushUsageIndex,
  forgetSessionSearchIndex,
  getAggregatedUsage,
  getAggregatedUsageCacheStats,
  getSearchCandidatesCacheStats,
  getSessionConversationCacheStats,
  getSessionMetaCacheStats,
  getSessionListStats,
  getSessionSearchIndexCacheStats,
  getSessionSearchTextCacheStats,
  getUsageCacheStats,
  getUsageIndexStats,
  getSessionCacheSize,
  getSessionMeta,
  getSessionPathCacheStats,
  getSessionVerificationStats,
  getToolOutputStats,
  invalidateSessionCache,
  listSessions,
  listSessionsForProjects,
  normalizeSessionListAnswer,
  openSessionFile,
  parseLargeSessionMeta,
  parseSession,
  pruneSessionSearchIndexFiles,
  readJsonlLines,
  readSessionConversation,
  readSessionHeadMessages,
  readSessionMessages,
  readToolOutput,
  readToolOutputs,
  resolveSessionFilePath,
  searchSessions,
  truncateHydratedToolOutputs
} from '../src/main/sessions'
import { canonicalChildPath, canonicalKnownPath, canonicalSessionFile } from '../src/main/pi/session-file'
import { isScratchSessionCwd } from '../src/main/scratch-path'
import {
  EXTERNAL_CONTEXT_CHECKED_ENTRY,
  EXTERNAL_CONTEXT_CLASSIFICATION_VERSION,
  EXTERNAL_CONTEXT_UNKNOWN_ENTRY
} from '../src/main/memory/policy'
import { TASK_MODE_STATUS_KEY } from '@shared/types'
import { SIDE_CHAT_TURN_META_ENTRY_TYPE } from '@shared/side-chat'
import { registerIpc, type IpcContext } from '../src/main/ipc'

/**
 * Hold the event loop open for the duration of one awaited background call.
 *
 * `warmRemainingSessionSearchIndexes` paces its pages with an **unref'd** timer
 * on purpose: a quit must not wait for the rest of the library. That is right
 * for the app and wrong for a test that awaits the warm — with nothing else in
 * the event loop, node exits under the pending timer and the test is cancelled
 * ("Promise resolution is still pending but the event loop has already
 * resolved"). Node 22 does; node 24, which this suite was written on, does not.
 */
async function withEventLoopHeld<T>(run: () => Promise<T>): Promise<T> {
  const handle = setInterval(() => {}, 20)
  try {
    return await run()
  } finally {
    clearInterval(handle)
  }
}

test('small legacy sessions with local tool calls need a current branch classification', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-session-context-check-'))
  const file = path.join(root, 'session.jsonl')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const entries = [
    { type: 'session', id: 'context-check', version: 3, cwd: root },
    {
      type: 'message', id: 'user-1', parentId: null,
      message: { role: 'user', content: 'Review the project setup.', timestamp: 1 }
    },
    {
      type: 'message', id: 'assistant-1', parentId: 'user-1',
      message: {
        role: 'assistant', timestamp: 2,
        content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'README.md' } }]
      }
    }
  ]
  const writeEntries = () => writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`)

  writeEntries()
  await parseSession(file)
  assert.equal((await readSessionConversation(file)).contextChecked, false)

  entries.push({
    type: 'custom', id: 'old-check', parentId: 'assistant-1',
    customType: EXTERNAL_CONTEXT_CHECKED_ENTRY, data: {}
  })
  writeEntries()
  clearSessionCache()
  assert.equal((await readSessionConversation(file)).contextChecked, false)

  entries[3] = {
    type: 'custom', id: 'current-check', parentId: 'assistant-1',
    customType: EXTERNAL_CONTEXT_CHECKED_ENTRY,
    data: { version: EXTERNAL_CONTEXT_CLASSIFICATION_VERSION }
  }
  writeEntries()
  clearSessionCache()
  assert.equal((await readSessionConversation(file)).contextChecked, true)

  entries.push({
    type: 'custom', id: 'unknown-check', parentId: 'current-check',
    customType: EXTERNAL_CONTEXT_UNKNOWN_ENTRY, data: {}
  })
  writeEntries()
  clearSessionCache()
  assert.equal((await readSessionConversation(file)).contextChecked, false)

  entries.push({
    type: 'message', id: 'user-2', parentId: 'unknown-check',
    message: { role: 'user', content: 'Continue the review.', timestamp: 3 }
  })
  writeEntries()
  clearSessionCache()
  assert.equal((await readSessionConversation(file)).contextChecked, false)

  const plainFile = path.join(root, 'session-plain.jsonl')
  writeFileSync(plainFile, [
    JSON.stringify({ type: 'session', id: 'plain', version: 3, cwd: root }),
    JSON.stringify({
      type: 'message', id: 'plain-user', parentId: null,
      message: { role: 'user', content: 'A plain old conversation.', timestamp: 1 }
    })
  ].join('\n') + '\n')
  assert.equal((await readSessionConversation(plainFile)).contextChecked, true)
})

test('session paths are restricted to regular JSONL files under the session root', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-path-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, '--C--project--')
  try {
    mkdirSync(workspace, { recursive: true })
    const session = path.join(workspace, 'session.jsonl')
    const outside = path.join(parent, 'private.jsonl')
    writeFileSync(session, '{}\n', 'utf8')
    writeFileSync(outside, 'private data\n', 'utf8')
    assert.equal(await resolveSessionFilePath(session, root), session)
    assert.equal(await resolveSessionFilePath(outside, root), null)
    assert.equal(await resolveSessionFilePath(path.join(root, '..', 'private.jsonl'), root), null)
    assert.equal(await resolveSessionFilePath(path.join(workspace, 'settings.json'), root), null)
    assert.equal(await resolveSessionFilePath(workspace, root), null)

    const hardLink = path.join(workspace, 'linked.jsonl')
    try {
      linkSync(outside, hardLink)
      assert.equal(await openSessionFile(hardLink, root), null)
      assert.equal(await resolveSessionFilePath(hardLink, root), null)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP' || code === 'EXDEV') {
        t.diagnostic(`hard links are unavailable (${code})`)
      } else {
        throw error
      }
    }

    const link = path.join(root, 'external')
    try {
      symlinkSync(parent, link, process.platform === 'win32' ? 'junction' : 'dir')
      assert.equal(await resolveSessionFilePath(path.join(link, 'private.jsonl'), root), null)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
        t.diagnostic(`directory links are unavailable (${code})`)
      } else {
        throw error
      }
    }
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('session listing ignores JSONL symlinks that escape the session root', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-list-link-'))
  const root = path.join(parent, 'sessions')
  const project = path.join(parent, 'project')
  const workspace = path.join(root, encodeWorkspaceDir(project))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  try {
    mkdirSync(workspace, { recursive: true })
    mkdirSync(project)
    const makeSession = (id: string, text: string) => [
      JSON.stringify({ type: 'session', version: 3, id, cwd: project }),
      JSON.stringify({
        type: 'message', id: 'm1', parentId: null,
        message: { role: 'user', content: text, timestamp: 1 }
      })
    ].join('\n') + '\n'
    writeFileSync(path.join(workspace, 'inside.jsonl'), makeSession('inside', 'visible prompt'), 'utf8')
    const outside = path.join(parent, 'outside.jsonl')
    writeFileSync(outside, makeSession('outside', 'private prompt'), 'utf8')
    assert.equal(await getSessionMeta(outside, root), null)
    try {
      symlinkSync(outside, path.join(workspace, 'linked.jsonl'), 'file')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
        t.diagnostic(`file links are unavailable (${code})`)
      } else {
        throw error
      }
    }

    process.env.PI_CODING_AGENT_SESSION_DIR = root
    const sessions = await listSessions(project)
    assert.deepEqual(sessions.map((session) => session.id), ['inside'])
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  }
})

/**
 * A listing of a folder it already resolved asks the filesystem for the least it can.
 *
 * The walk resolves each session folder once and checks it is below the root,
 * so containment is structural from there on: a file needs one `lstat` (to know
 * it is a single-link regular file) and one open. Those are counts, not times,
 * so the assertion does not move with the machine's load.
 */
test('a session listing resolves no path it already walked, and opens each conversation once', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-list-fast-'))
  const root = path.join(parent, 'sessions')
  const project = path.join(parent, 'project')
  const workspace = path.join(root, encodeWorkspaceDir(project))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  const files: string[] = []
  t.after(() => {
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(project)
  for (let index = 0; index < 12; index += 1) {
    const file = path.join(workspace, `fast-${index}.jsonl`)
    writeCacheTestSession(file, project, [[`question ${index}`, `answer ${index}`]])
    files.push(file)
  }
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  clearSessionCache()

  const beforeCold = {
    verification: getSessionVerificationStats(),
    paths: getSessionPathCacheStats()
  }
  const cold = await listSessions(project)
  const afterCold = {
    verification: getSessionVerificationStats(),
    paths: getSessionPathCacheStats()
  }
  assert.equal(cold.length, files.length, 'every conversation is listed')
  assert.equal(
    afterCold.verification.fileOpens - beforeCold.verification.fileOpens,
    files.length,
    'a cold listing opens each conversation exactly once'
  )
  assert.equal(
    afterCold.verification.pathVerifications - beforeCold.verification.pathVerifications,
    0,
    'a folder the walk resolved is not resolved again per file'
  )
  assert.equal(
    afterCold.paths.syncResolutions - beforeCold.paths.syncResolutions,
    0,
    'and nothing blocks the main thread on a path resolution'
  )

  // The same walk again reads the same files' stats and opens none of them.
  const beforeWarm = getSessionVerificationStats()
  const warm = await listSessions(project)
  assert.equal(getSessionVerificationStats().fileOpens, beforeWarm.fileOpens, 'a warm listing opens no file')
  assert.equal(warm.length, cold.length)
  assert.deepEqual(
    warm.map((session) => session.id).sort(),
    cold.map((session) => session.id).sort()
  )
})

/**
 * The key a verified listing files a conversation under is the canonical key.
 *
 * The rest of the app keys the same conversations by `canonicalSessionFile`,
 * which resolves the path on disk. If the two spellings disagreed, every later
 * `invalidateSessionCache` and cache hit would miss the entry the listing made.
 */
test('a verified listing key is the key the rest of the app uses', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-list-key-'))
  const root = path.join(parent, 'sessions')
  const project = path.join(parent, 'project')
  const workspace = path.join(root, encodeWorkspaceDir(project))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  mkdirSync(workspace, { recursive: true })
  mkdirSync(project)
  const file = path.join(workspace, 'key.jsonl')
  writeCacheTestSession(file, project, [['prompt', 'answer']])
  const realWorkspace = realpathSync(workspace)
  assert.equal(
    canonicalKnownPath(path.join(realWorkspace, path.basename(file))),
    canonicalSessionFile(file)
  )
})

/**
 * A link a person placed inside a session folder still lists when it stays inside.
 *
 * The walk cannot vouch for what a link points at, so a link leaves the fast
 * path and goes through the full gate — which resolves it and checks it is still
 * below the root. What comes back is the one conversation the file is: a link
 * and its target share a canonical key, so the listing keeps one row, and the
 * real file is the name that row carries. (Both lists before this work collapsed
 * them too — one file is one conversation, and a second row would be the same
 * transcript under another name.)
 */
test('a session listing follows a link that stays inside the session root', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-list-link-inside-'))
  const root = path.join(parent, 'sessions')
  const project = path.join(parent, 'project')
  const workspace = path.join(root, encodeWorkspaceDir(project))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  t.after(() => {
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(project)
  const target = path.join(workspace, 'target.jsonl')
  writeCacheTestSession(target, project, [['visible prompt', 'answer']])
  try {
    symlinkSync(target, path.join(workspace, 'linked.jsonl'), 'file')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
      t.skip(`file links are unavailable (${code})`)
      return
    }
    throw error
  }
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  clearSessionCache()
  const sessions = await listSessions(project)
  assert.deepEqual(sessions.map((session) => session.id), ['target'])
  assert.equal(sessions[0]?.file, target, 'the real file names the conversation, not the link')
})

/**
 * A launch answers its first listing from the index the last one saved.
 *
 * The index is only a warm start, but it is the difference between a launch
 * that parses the whole library and one that reads a `lstat` a conversation —
 * so the listing must answer from it and must re-read only what changed.
 */
test('a launch answers its first listing from the index it saved', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-index-'))
  const root = path.join(parent, 'sessions')
  const project = path.join(parent, 'project')
  const workspace = path.join(root, encodeWorkspaceDir(project))
  const snapshot = path.join(parent, 'session-index.json')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  t.after(() => {
    configureSessionIndexSnapshot(null)
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(project)
  const files: string[] = []
  for (let index = 0; index < 12; index += 1) {
    const file = path.join(workspace, `indexed-${index}.jsonl`)
    writeCacheTestSession(file, project, [[`question ${index}`, `answer ${index}`]])
    files.push(file)
  }
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  clearSessionCache()

  const first = await listSessions(project)
  assert.equal(first.length, files.length)
  const scansAfterFirst = getSessionMetaCacheStats().scans
  assert.equal(scansAfterFirst, files.length, 'the cold walk parsed every conversation')

  // Save the index, then start over the way a new process does: nothing in
  // memory, an index file on disk.
  configureSessionIndexSnapshot(snapshot)
  await flushSessionIndexSnapshot()
  assert.ok(existsSync(snapshot), 'the index was written')

  clearSessionCache()
  configureSessionIndexSnapshot(snapshot)
  const beforeReload = getSessionMetaCacheStats().scans
  const reloaded = await listSessions(project)
  assert.deepEqual(
    reloaded.map((session) => session.id).sort(),
    first.map((session) => session.id).sort(),
    'the same conversations come back'
  )
  assert.equal(
    getSessionMetaCacheStats().scans,
    beforeReload,
    'and the index answered without parsing a file'
  )
  assert.equal(
    reloaded.find((session) => session.id === path.basename(files[0], '.jsonl'))?.messageCount,
    2
  )

  // A launch that answered entirely from the index rewrites nothing: the file
  // already says what the cache found, and on a library bigger than the cache
  // that write is megabytes on every start.
  const mtimeBefore = statSync(snapshot).mtimeMs
  const payloadBefore = readFileSync(snapshot, 'utf8')
  await flushSessionIndexSnapshot()
  assert.equal(statSync(snapshot).mtimeMs, mtimeBefore, 'the index was rewritten for a launch that changed nothing')
  assert.equal(readFileSync(snapshot, 'utf8'), payloadBefore)

  // A conversation that changed *is* news: it is parsed and written back, so the
  // next launch reads what this one saw.
  writeCacheTestSession(files[0], project, [
    ['question 0', 'answer 0'],
    ['again', 'and again']
  ])
  clearSessionCache()
  configureSessionIndexSnapshot(snapshot)
  const afterChange = await listSessions(project)
  assert.equal(
    afterChange.find((session) => session.id === path.basename(files[0], '.jsonl'))?.messageCount,
    4,
    'the changed conversation was answered from a stale index'
  )
  await flushSessionIndexSnapshot()
  assert.notEqual(readFileSync(snapshot, 'utf8'), payloadBefore, 'the changed conversation was not written back')
})

/**
 * The index is re-validated against the disk, not trusted.
 *
 * A conversation that changed is parsed again, a deleted one is gone and a new
 * one appears: the index only saves the parse for files that did not move.
 */
test('the saved index re-reads only the conversations that changed', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-index-stale-'))
  const root = path.join(parent, 'sessions')
  const project = path.join(parent, 'project')
  const workspace = path.join(root, encodeWorkspaceDir(project))
  const snapshot = path.join(parent, 'session-index.json')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  t.after(() => {
    configureSessionIndexSnapshot(null)
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(project)
  const files: string[] = []
  for (let index = 0; index < 6; index += 1) {
    const file = path.join(workspace, `stale-${index}.jsonl`)
    writeCacheTestSession(file, project, [[`question ${index}`, `answer ${index}`]])
    files.push(file)
  }
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  clearSessionCache()
  await listSessions(project)
  configureSessionIndexSnapshot(snapshot)
  await flushSessionIndexSnapshot()

  // One conversation grows by a turn, one is deleted, one is new.
  writeCacheTestSession(files[0], project, [
    ['question 0', 'answer 0'],
    ['question 0b', 'answer 0b']
  ])
  rmSync(files[1])
  writeCacheTestSession(path.join(workspace, 'fresh.jsonl'), project, [['fresh', 'answer']])

  clearSessionCache()
  configureSessionIndexSnapshot(snapshot)
  const before = getSessionMetaCacheStats().scans
  const listed = await listSessions(project)
  assert.equal(listed.length, 6, 'five survivors plus the new conversation')
  assert.equal(getSessionMetaCacheStats().scans - before, 2, 'only the changed and the new file are parsed')
  const changed = listed.find((session) => session.id === path.basename(files[0], '.jsonl'))
  assert.equal(changed?.messageCount, 4, 'the changed conversation is read again')
  assert.equal(listed.some((session) => session.id === path.basename(files[1], '.jsonl')), false, 'the deleted one is gone')
  assert.equal(listed.some((session) => session.id === 'fresh'), true, 'the new one is listed')
})

/**
 * An index file is data from outside this process.
 *
 * A malformed entry, a key that is not a session path under a root this
 * process knows, and a foreign version are all dropped, and the walk simply
 * does the work again.
 */
test('an index from outside is refused entry by entry', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-index-bad-'))
  const root = path.join(parent, 'sessions')
  const project = path.join(parent, 'project')
  const workspace = path.join(root, encodeWorkspaceDir(project))
  const snapshot = path.join(parent, 'session-index.json')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  t.after(() => {
    configureSessionIndexSnapshot(null)
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(project)
  const file = path.join(workspace, 'honest.jsonl')
  writeCacheTestSession(file, project, [['prompt', 'answer']])
  const outside = path.join(parent, 'outside.jsonl')
  writeCacheTestSession(outside, project, [['secret', 'answer']])
  process.env.PI_CODING_AGENT_SESSION_DIR = root

  const outsideEntry = {
    key: canonicalKnownPath(outside),
    identity: '1:2',
    mtime: 1,
    size: 2,
    meta: { id: 'outside', file: outside, cwd: project, preview: 'secret', updatedAt: 1, messageCount: 2 }
  }
  writeFileSync(
    snapshot,
    JSON.stringify({
      version: 1,
      entries: [
        outsideEntry,
        { key: 42 },
        null,
        { key: canonicalKnownPath(file), identity: 'x', mtime: 'soon', size: 1, meta: {} }
      ]
    })
  )
  clearSessionCache()
  configureSessionIndexSnapshot(snapshot)
  const before = getSessionMetaCacheStats().scans
  const listed = await listSessions(project)
  assert.deepEqual(listed.map((session) => session.id), ['honest'])
  assert.equal(getSessionMetaCacheStats().scans - before, 1, 'the refused entries bought nothing; the walk read the file')

  // A file with a foreign version is not read at all.
  writeFileSync(snapshot, JSON.stringify({ version: 99, entries: [outsideEntry] }))
  clearSessionCache()
  configureSessionIndexSnapshot(snapshot)
  const afterVersion = getSessionMetaCacheStats().scans
  assert.deepEqual((await listSessions(project)).map((session) => session.id), ['honest'])
  assert.equal(getSessionMetaCacheStats().scans - afterVersion, 1)
})

/**
 * A refresh that names the one conversation it knows changed reads one.
 *
 * The listing keeps what it found, so the work after a turn is proportional to
 * what the turn changed rather than to the library. A caller that cannot name
 * the file still gets a full walk, which is what keeps the optimization honest.
 */
test('an incremental refresh reads only the conversation it is told changed', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-refresh-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/refresh'))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  t.after(() => {
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(workspace, { recursive: true })
  clearSessionCache()
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  const files: string[] = []
  for (let index = 0; index < 6; index += 1) {
    const file = path.join(workspace, `refresh-${index}.jsonl`)
    writeCacheTestSession(file, 'C:/refresh', [[`question ${index}`, `answer ${index}`]])
    files.push(file)
  }
  assert.equal((await listSessions()).length, 6)

  // A turn lands in the first conversation, continuing its branch.
  appendFileSync(
    files[0],
    JSON.stringify({
      type: 'message',
      id: 'extra',
      parentId: 'a-0',
      timestamp: Date.now(),
      message: { role: 'user', content: 'one more' }
    }) + '\n'
  )
  const before = getSessionListStats()
  const scansBefore = getSessionMetaCacheStats().scans
  const refreshed = await listSessions(undefined, undefined, { changed: [files[0]] })
  const after = getSessionListStats()
  assert.equal(after.metaChecks - before.metaChecks, 1, 'only the changed conversation is read')
  assert.equal(after.reused - before.reused, 5, 'the rest comes from the kept listing')
  assert.equal(getSessionMetaCacheStats().scans, scansBefore, 'the changed conversation is extended, not parsed')
  assert.equal(refreshed.length, 6)
  assert.equal(refreshed.find((meta) => meta.file === files[0])?.messageCount, 3)

  // A caller with no hint (a rename, a project switch) still walks everything.
  const beforeFull = getSessionListStats()
  await listSessions()
  assert.equal(getSessionListStats().metaChecks - beforeFull.metaChecks, 6, 'a full walk checks every conversation')
})

/**
 * The reader's library leaves the OS temp folder alone.
 *
 * Pi's own runtime folders and a test harness that runs `pi` in a `mkdtemp`
 * folder leave real sessions behind — a `faux` provider, `hello`/`seed`
 * prompts, `pi-runtime-*` names — and every distinct cwd used to become a
 * sidebar project the reader never opened. `isScratchSessionCwd` recognises
 * the folder, and a library listing (what `sessions:list` asks for) drops
 * those rows before the snapshot and the delta are built, so a kept listing
 * cannot keep one and a delta reports it as removed. A caller listing on
 * behalf of an explicit folder (the phone's project pages, the tests that
 * fixture a whole run under temp) keeps its rows.
 */
test('a library listing leaves sessions recorded in the OS temp folder out', async (t) => {
  clearSessionCache()
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-scratch-'))
  const root = path.join(parent, 'sessions')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  t.after(() => {
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  clearSessionCache()
  process.env.PI_CODING_AGENT_SESSION_DIR = root

  const project = 'C:/scratch-library'
  const scratchCwd = path.join(tmpdir(), 'pi-runtime-scratch-fixture')
  const projectDir = path.join(root, encodeWorkspaceDir(project))
  const scratchDir = path.join(root, encodeWorkspaceDir(scratchCwd))
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(scratchDir, { recursive: true })
  writeCacheTestSession(path.join(projectDir, 'real.jsonl'), project, [['real question', 'answer']])
  const scratchFile = path.join(scratchDir, 'fixture.jsonl')
  writeCacheTestSession(scratchFile, scratchCwd, [['hello', 'one']])

  // The helper itself: the temp root and anything below it, and nothing that
  // merely shares a name with it.
  assert.equal(isScratchSessionCwd(''), false)
  assert.equal(isScratchSessionCwd(tmpdir()), true)
  assert.equal(isScratchSessionCwd(scratchCwd), true)
  assert.equal(isScratchSessionCwd(`${tmpdir()}-not-a-child`), false)
  assert.equal(isScratchSessionCwd(project), false)

  // A caller that names no library (a phone route, a test fixture) still sees
  // every row; that is what keeps an explicitly opened folder working.
  const plain = await listSessions()
  assert.deepEqual(plain.map((session) => session.id).sort(), ['fixture', 'real'])
  // A targeted listing is one folder a caller asked for by name; the library
  // rule must not hide a project from the door that opens it explicitly.
  assert.deepEqual((await listSessions(scratchCwd)).map((session) => session.id), ['fixture'])

  // The non-library listing above filled the kept snapshot with both rows.
  // A library delta must drop the fixture and say so, and its total must agree
  // with the filtered list the renderer holds.
  const delta = await listSessions(undefined, undefined, { changed: [], delta: true, hideScratch: true })
  assert.deepEqual(delta.changed, [])
  assert.equal(delta.total, 1)
  assert.deepEqual(delta.removed, [scratchFile])

  // The library: the project row is there, the fixture is not.
  const library = await listSessions(undefined, undefined, { hideScratch: true })
  assert.deepEqual(library.map((session) => session.id), ['real'])

  // A delta that re-reads the fixture (a harness writes into it while the app
  // runs) must not hand the renderer a row the library does not hold.
  const touched = await listSessions(undefined, undefined, {
    changed: [scratchFile],
    delta: true,
    hideScratch: true
  })
  assert.deepEqual(touched.changed, [])
  assert.equal(touched.total, 1)

  // A folder the reader registered is kept even under the temp folder: the
  // rule belongs to the library, and a project the reader chose is the
  // library's. This is the keep list `sessions:list` builds from settings.
  const kept = await listSessions(undefined, undefined, {
    hideScratch: true,
    scratchKeep: [scratchCwd]
  })
  assert.deepEqual(kept.map((session) => session.id).sort(), ['fixture', 'real'])
})

/**
 * The kept listing is checked against the directory names, not trusted.
 *
 * A conversation added while the app runs is read; one that was deleted is
 * dropped without a read, because the walk does not see its name.
 */
test('an incremental refresh notices conversations added and removed', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-refresh-names-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/refresh-names'))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  t.after(() => {
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(workspace, { recursive: true })
  clearSessionCache()
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  const files = ['one', 'two', 'three', 'four'].map((name) => {
    const file = path.join(workspace, `${name}.jsonl`)
    writeCacheTestSession(file, 'C:/refresh-names', [[name, 'answer']])
    return file
  })
  assert.equal((await listSessions()).length, 4)

  rmSync(files[1]!)
  writeCacheTestSession(path.join(workspace, 'fresh.jsonl'), 'C:/refresh-names', [['fresh', 'answer']])
  const before = getSessionListStats()
  const refreshed = await listSessions(undefined, undefined, { changed: [] })
  assert.equal(getSessionListStats().metaChecks - before.metaChecks, 1, 'only the new conversation is read')
  assert.equal(refreshed.length, 4)
  assert.equal(refreshed.some((meta) => meta.id === 'two'), false, 'the deleted one is gone')
  assert.equal(refreshed.some((meta) => meta.id === 'fresh'), true, 'the new one is listed')
})

/**
 * The phone's project listing answers from the kept listing.
 *
 * `/api/home`, `/api/activity`, the project page and every `resolveSession` are
 * project-scoped listings, and they run after every settled turn and every
 * reconnect. A caller that cannot name the file that changed used to pay one
 * `lstat` per conversation; `reuse` lets it answer from the last full walk
 * within the same staleness bound, and the folder enumeration still finds a
 * conversation another process added or deleted. The flag is opt-in: a rename
 * or a project switch keeps its walk, because those must see an append at once.
 */
test('a project listing can answer from the kept listing, and still sees files come and go', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-project-reuse-'))
  const root = path.join(parent, 'sessions')
  const one = path.join(root, encodeWorkspaceDir('C:/phone-one'))
  const two = path.join(root, encodeWorkspaceDir('C:/phone-two'))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  t.after(() => {
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(one, { recursive: true })
  mkdirSync(two, { recursive: true })
  clearSessionCache()
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  const files: string[] = []
  for (const name of ['alpha', 'beta', 'gamma']) {
    const file = path.join(one, `${name}.jsonl`)
    writeCacheTestSession(file, 'C:/phone-one', [[`question ${name}`, `answer ${name}`]])
    files.push(file)
    writeCacheTestSession(path.join(two, `${name}.jsonl`), 'C:/phone-two', [[`q ${name}`, `a ${name}`]])
  }
  // A full walk is what gives the project listings something to reuse.
  assert.equal((await listSessions()).length, 6)

  const before = getSessionListStats()
  const listed = await listSessions('C:/phone-one', undefined, { reuse: true })
  const after = getSessionListStats()
  assert.deepEqual(listed.map((meta) => meta.id).sort(), ['alpha', 'beta', 'gamma'])
  assert.equal(after.metaChecks - before.metaChecks, 0, 'a project listing must read no conversation')
  assert.equal(after.reused - before.reused, 3, 'its three rows come from the kept listing')

  // Without the flag the same call checks every conversation: the shortcut is
  // the caller's decision, not a change to what a walk means.
  const strictBefore = getSessionListStats()
  await listSessions('C:/phone-one')
  assert.equal(getSessionListStats().metaChecks - strictBefore.metaChecks, 3, 'a project walk still checks every file')

  // The enumeration is what finds a conversation another process added, and a
  // deleted one leaves no row.
  rmSync(files[1]!)
  writeCacheTestSession(path.join(one, 'delta.jsonl'), 'C:/phone-one', [['new', 'answer']])
  const changedBefore = getSessionListStats()
  const refreshed = await listSessions('C:/phone-one', undefined, { reuse: true })
  assert.equal(getSessionListStats().metaChecks - changedBefore.metaChecks, 1, 'only the new conversation is read')
  assert.equal(refreshed.some((meta) => meta.id === 'beta'), false, 'the deleted one is gone')
  assert.equal(refreshed.some((meta) => meta.id === 'delta'), true, 'the new one is listed')
  assert.equal(refreshed.length, 3, 'the project still has three conversations')
})

/**
 * The append point travels with the index, so the first turn after a launch
 * extends the conversation instead of reading it again.
 *
 * The launch listing admits the metadata from the index; without the append
 * state that came with it, the turn's records could not be trusted to continue
 * the branch and the file would be parsed again (141 ms for an 8 MB one).
 */
test('the append point survives the index, so the first turn after a launch extends', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-index-append-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/index-append'))
  const snapshot = path.join(parent, 'session-index.json')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  t.after(() => {
    configureSessionIndexSnapshot(null)
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(workspace, { recursive: true })
  clearSessionCache()
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  const file = path.join(workspace, 'append.jsonl')
  writeCacheTestSession(file, 'C:/index-append', [
    ['first', 'answer one'],
    ['second', 'answer two']
  ])
  configureSessionIndexSnapshot(snapshot)
  await listSessions()
  await flushSessionIndexSnapshot()

  // A launch: nothing in memory, the index on disk, then a turn lands.
  clearSessionCache()
  configureSessionIndexSnapshot(snapshot)
  await listSessions()
  appendFileSync(
    file,
    JSON.stringify({
      type: 'message',
      id: 'after-launch',
      parentId: 'a-1',
      timestamp: Date.now(),
      message: { role: 'user', content: 'after the launch' }
    }) + '\n'
  )
  const scansBefore = getSessionMetaCacheStats().scans
  const refreshed = await listSessions(undefined, undefined, { changed: [file] })
  assert.equal(getSessionMetaCacheStats().scans, scansBefore, 'the append was extended, not parsed')
  assert.equal(refreshed.find((meta) => meta.file === file)?.messageCount, 5)
})

/**
 * A reopened conversation carries a preview of a long tool output.
 *
 * The recorded text is most of a conversation's bytes and the transcript only
 * shows it when the reader opens the row, so the bridge copy keeps its first
 * bytes and the full text is read back from the file on demand.
 */
test('a hydration keeps a preview of a long tool output, and the file keeps the rest', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-hydrate-preview-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/hydrate-preview'))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  t.after(() => {
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(workspace, { recursive: true })
  const file = path.join(workspace, 'long.jsonl')
  const text = 'y'.repeat(50_000)
  const screenshot = 'png'.padEnd(40_000, 'z')
  const records = [
    { type: 'session', version: 3, id: 'preview', cwd: 'C:/hydrate-preview' },
    { type: 'message', id: 'u1', parentId: null, timestamp: 1, message: { role: 'user', content: 'read it' } },
    {
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp: 2,
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-long', name: 'read', arguments: { path: 'x' } }]
      }
    },
    {
      type: 'message',
      id: 'r1',
      parentId: 'a1',
      timestamp: 3,
      message: {
        role: 'toolResult',
        toolCallId: 'call-long',
        toolName: 'read',
        content: [{ type: 'text', text }]
      }
    },
    {
      type: 'message',
      id: 'a2',
      parentId: 'r1',
      timestamp: 4,
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-screen', name: 'computer', arguments: { action: 'screenshot' } }]
      }
    },
    {
      type: 'message',
      id: 'r2',
      parentId: 'a2',
      timestamp: 5,
      message: {
        role: 'toolResult',
        toolCallId: 'call-screen',
        toolName: 'computer',
        content: [
          { type: 'text', text: 'screenshot taken' },
          { type: 'image', data: screenshot, mimeType: 'image/png' }
        ],
        details: { action: 'screenshot', image: { data: screenshot, mimeType: 'image/png' } }
      }
    },
    {
      type: 'message',
      id: 'a3',
      parentId: 'r2',
      timestamp: 6,
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-child', name: 'subagent', arguments: { task: 'inspect' } }]
      }
    },
    {
      type: 'message',
      id: 'r3',
      parentId: 'a3',
      timestamp: 7,
      message: {
        role: 'toolResult',
        toolCallId: 'call-child',
        toolName: 'subagent',
        content: [{ type: 'text', text: '1 task completed' }],
        details: {
          results: [
            {
              task: 'inspect',
              status: 'completed',
              output: 'inspected',
              messages: Array.from({ length: 20 }, (_, index) => ({
                type: 'message',
                role: index % 2 === 0 ? 'user' : 'assistant',
                timestamp: index,
                content: `child step ${index} `.repeat(100)
              }))
            }
          ]
        }
      }
    }
  ]
  writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n')
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  clearSessionCache()

  const conversation = await readSessionConversation(file)
  const hydrated = truncateHydratedToolOutputs(conversation.messages)
  assert.equal(hydrated.truncated.length, 3, 'the long text, the screenshot and the child transcript were previewed')
  assert.equal(hydrated.truncated[0]?.toolCallId, 'call-long')
  assert.equal(hydrated.truncated[0]?.chars, text.length)
  const screen = hydrated.truncated.find((entry) => entry.toolCallId === 'call-screen')
  assert.equal(screen?.image, true, 'the screenshot is marked as left out')
  const child = hydrated.truncated.find((entry) => entry.toolCallId === 'call-child')
  assert.equal(child?.details, true, 'the child transcript is marked as left out')
  const result = hydrated.messages.find((message) => message.role === 'toolResult')
  const blocks = result?.content as Array<{ type: string; text: string }>
  assert.equal(blocks[0]?.text.length, 16 * 1024, 'the preview is the bridge copy, not the whole result')
  assert.equal(hydrated.messages.find((message) => message.role === 'user')?.content, 'read it', 'other messages are untouched')
  const clippedScreen = hydrated.messages.find(
    (message) => (message as { toolCallId?: string }).toolCallId === 'call-screen'
  ) as { content: Array<{ type: string }>; details: { image: { data: string } } }
  assert.equal(
    clippedScreen.content.some((block) => block.type === 'image'),
    false,
    'the duplicated image block is not on the bridge'
  )
  assert.equal(clippedScreen.details.image.data, '', 'the screenshot itself is left out')
  const clippedChild = hydrated.messages.find(
    (message) => (message as { toolCallId?: string }).toolCallId === 'call-child'
  ) as { details: { results: Array<{ messages: unknown[] }> } }
  assert.equal(clippedChild.details.results[0]?.messages.length, 0, 'the child transcript is left out')

  const full = await readToolOutput(file, 'call-long', [root])
  assert.equal(full?.text, text, 'the session file still holds every character')
  assert.equal(full?.totalChars, text.length)
  const fetchedScreen = await readToolOutput(file, 'call-screen', [root])
  assert.equal(
    (fetchedScreen?.details as { image?: { data?: string } })?.image?.data,
    screenshot,
    'the screenshot is read back'
  )
  const fetchedChild = await readToolOutput(file, 'call-child', [root])
  assert.equal(
    (fetchedChild?.details as { results?: Array<{ messages?: unknown[] }> })?.results?.[0]?.messages?.length,
    20,
    'the child transcript is read back'
  )
  // The rows that open together share one scan of the conversation.
  const scansBefore = getToolOutputStats().scans
  const batch = await readToolOutputs(file, ['call-long', 'call-screen', 'call-child', 'call-missing'], [root])
  assert.equal(getToolOutputStats().scans - scansBefore, 1, 'the batch read the conversation once')
  assert.equal(batch['call-long']?.text, text)
  assert.equal((batch['call-screen']?.details as { image?: { data?: string } })?.image?.data, screenshot)
  assert.equal(
    (batch['call-child']?.details as { results?: Array<{ messages?: unknown[] }> })?.results?.[0]?.messages?.length,
    20
  )
  assert.equal('call-missing' in batch, false, 'an id the file does not hold is absent')
  assert.equal(await readToolOutput(path.join(parent, 'outside.jsonl'), 'call-long', [root]), null)
  assert.equal(await readToolOutput(file, 'call-that-does-not-exist', [root]), null)
})

test('session search and usage ignore JSONL symlinks that escape their scan root', async (t) => {  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-scan-link-'))
  const root = path.join(parent, 'sessions')
  const project = path.join(parent, 'project')
  const workspace = path.join(root, encodeWorkspaceDir(project))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  const insideFile = path.join(workspace, 'inside.jsonl')
  const outsideFile = path.join(parent, 'outside.jsonl')
  try {
    mkdirSync(workspace, { recursive: true })
    mkdirSync(project)
    const makeSession = (id: string, text: string, tokens: number) => [
      JSON.stringify({ type: 'session', version: 3, id, cwd: project }),
      JSON.stringify({
        type: 'message', id: `${id}-user`, parentId: null,
        message: { role: 'user', content: text, timestamp: Date.now() }
      }),
      JSON.stringify({
        type: 'message', id: `${id}-assistant`, parentId: `${id}-user`,
        timestamp: new Date().toISOString(),
        message: { role: 'assistant', model: 'test/model', usage: { input: tokens, totalTokens: tokens } }
      })
    ].join('\n') + '\n'
    writeFileSync(insideFile, makeSession('inside', 'ordinary prompt', 7), 'utf8')
    writeFileSync(outsideFile, makeSession('outside', 'secretmarker prompt', 900), 'utf8')
    process.env.PI_CODING_AGENT_SESSION_DIR = root
    clearSessionCache()

    try {
      symlinkSync(outsideFile, path.join(workspace, 'linked.jsonl'), 'file')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
        t.diagnostic(`file links are unavailable (${code})`)
      } else {
        throw error
      }
    }

    assert.equal(await openSessionFile(outsideFile, root), null)
    assert.deepEqual(await searchSessions('secretmarker'), [])
    const usage = await getAggregatedUsage(root)
    assert.equal(usage.allTime.tokens.totalTokens, 7)
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  }
})

test('session search keeps JSONL symlinks whose target stays inside the root', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-session-search-internal-link-'))
  const workspace = path.join(root, '--C--proj--')
  const target = path.join(workspace, 'target.jsonl')
  const link = path.join(workspace, 'linked.jsonl')
  mkdirSync(workspace, { recursive: true })
  configureSessionSearchIndex(null)
  try {
    writeFileSync(target, [
      JSON.stringify({ type: 'session', version: 3, id: 'linked', cwd: 'C:/proj' }),
      JSON.stringify({
        type: 'message', id: 'user', parentId: null,
        message: { role: 'user', content: 'inrootmarker', timestamp: 1 }
      })
    ].join('\n') + '\n', 'utf8')
    try {
      symlinkSync(target, link, 'file')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
        t.diagnostic(`file links are unavailable (${code})`)
        return
      }
      throw error
    }

    const hits = await searchSessions('inrootmarker', 10, { sessionRoots: [root] })
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.snippet.includes('inrootmarker'), true)
  } finally {
    configureSessionSearchIndex(null)
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('usage cache stays within its source-byte budget across large sessions', async () => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-usage-cache-budget-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/usage-cache'))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  mkdirSync(workspace, { recursive: true })
  clearSessionCache()
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  const content = 'x'.repeat(16 * 1024 * 1024)

  try {
    for (const id of ['first', 'second']) {
      const file = path.join(workspace, `${id}.jsonl`)
      writeFileSync(file, [
        JSON.stringify({ type: 'session', version: 3, id, cwd: 'C:/usage-cache' }),
        JSON.stringify({
          type: 'message',
          id: `${id}-assistant`,
          message: { role: 'assistant', model: 'test/model', content, timestamp: Date.now(), usage: { input: 1, totalTokens: 1 } }
        })
      ].join('\n') + '\n')
    }

    const usage = await getAggregatedUsage(root)
    assert.equal(usage.allTime.tokens.totalTokens, 2)
    const cache = getUsageCacheStats()
    assert.equal(cache.entries, 1)
    assert.ok(cache.sourceBytes <= 32 * 1024 * 1024)
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  }
})

test('periods and heatmap days preserve unknown Doubao input across cached scans', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-cache-rate-'))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  const workspace = path.join(root, encodeWorkspaceDir('C:/cache-rate'))
  mkdirSync(workspace, { recursive: true })
  try {
    process.env.PI_CODING_AGENT_SESSION_DIR = root
    clearSessionCache()
    const timestamp = new Date().toISOString()
    const messages = [
      { model: 'doubao-work/minimax-m4', usage: { input: 900, output: 1 } },
      { model: 'other', usage: { input: 30, output: 1, cacheRead: 50, cacheWrite: 20 } }
    ]
    const rows = messages.map((message, i) => ({
      type: 'message', id: String(i), timestamp, message: { role: 'assistant', ...message }
    }))
    const session = { type: 'session', version: 3, id: 'cache-rate', cwd: 'C:/cache-rate' }
    writeFileSync(path.join(workspace, 'rate.jsonl'), [session, ...rows].map(r => JSON.stringify(r)).join('\n') + '\n')
    for (let pass = 0; pass < 2; pass++) {
      const usage = await getAggregatedUsage(root)
      assert.equal(usage.allTime.tokens.input, 930)
      assert.equal(usage.allTime.tokens.unknownCacheInput, 900)
      assert.equal(usage.today.tokens.unknownCacheInput, 900)
      assert.equal(usage.heatmapDays?.at(-1)?.unknownCacheInput, 900)
    }
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('aggregated usage includes sessions larger than the cache budget', async () => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-usage-long-session-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/usage-long'))
  const file = path.join(workspace, 'long.jsonl')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  mkdirSync(workspace, { recursive: true })
  clearSessionCache()
  process.env.PI_CODING_AGENT_SESSION_DIR = root

  try {
    writeFileSync(file, [
      JSON.stringify({ type: 'session', version: 3, id: 'long', cwd: 'C:/usage-long' }),
      JSON.stringify({
        type: 'message',
        id: 'long-assistant',
        timestamp: new Date().toISOString(),
        message: { role: 'assistant', model: 'test/model', usage: { input: 4, output: 5, totalTokens: 9 } }
      })
    ].join('\n') + '\n')
    truncateSync(file, 33 * 1024 * 1024)

    const usage = await getAggregatedUsage(root)
    assert.equal(usage.allTime.tokens.totalTokens, 9)
    assert.equal(usage.allTime.conversationsCount, 1)
    assert.equal(usage.byModel[0]?.totalTokens, 9)
    assert.deepEqual(getUsageCacheStats(), { entries: 0, sourceBytes: 0 })
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  }
})

/**
 * The Usage page answers from the index the last launch saved.
 *
 * The reading is kept per file, so a launch re-validates it with one `lstat`
 * a conversation instead of reading the whole library again — which is what
 * made the page cost seconds on a large store.
 */
test('a launch answers the Usage page from the index it saved', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-usage-index-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/usage-index'))
  const snapshot = path.join(parent, 'usage-index.json')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  t.after(() => {
    configureUsageIndex(null)
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(workspace, { recursive: true })
  configureUsageIndex(null)
  clearSessionCache()
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  const writeUsageSession = (name: string, id: string, input: number, output: number): string => {
    const file = path.join(workspace, `${name}.jsonl`)
    writeFileSync(file, [
      JSON.stringify({ type: 'session', version: 3, id, cwd: 'C:/usage-index', timestamp: new Date().toISOString() }),
      JSON.stringify({
        type: 'message',
        id: `${id}-user`,
        parentId: null,
        timestamp: new Date().toISOString(),
        message: { role: 'user', content: 'question' }
      }),
      JSON.stringify({
        type: 'message',
        id: `${id}-assistant`,
        parentId: `${id}-user`,
        timestamp: new Date().toISOString(),
        message: {
          role: 'assistant',
          model: 'test/model',
          content: 'answer',
          usage: { input, output, totalTokens: input + output }
        }
      })
    ].join('\n') + '\n')
    return file
  }
  for (let index = 0; index < 6; index += 1) {
    writeUsageSession(`usage-${index}`, `usage-${index}`, index + 1, (index + 1) * 2)
  }

  // The app configures the index at start-up, before the page is ever opened.
  configureUsageIndex(snapshot)
  const cold = await getAggregatedUsage(root)
  assert.equal(cold.allTime.tokens.totalTokens, 3 * 21)
  assert.equal(cold.allTime.conversationsCount, 6)
  assert.equal(cold.allTime.messageCount, 6)

  await flushUsageIndex()
  assert.ok(existsSync(snapshot), 'the usage index was written')
  assert.ok(getUsageIndexStats().entries >= 6)

  // Start over the way a new process does: nothing in memory, the index on disk.
  clearSessionCache()
  configureUsageIndex(snapshot)
  const before = getSessionVerificationStats().fileOpens
  const warm = await getAggregatedUsage(root)
  assert.equal(
    getSessionVerificationStats().fileOpens,
    before,
    'the indexed page opened no conversation'
  )
  assert.deepEqual(warm.allTime, cold.allTime, 'every total is the one the cold read produced')
  assert.deepEqual(warm.byModel, cold.byModel)
  assert.deepEqual(warm.recentDays, cold.recentDays)
})

/**
 * The index is re-validated against the disk, not trusted.
 *
 * A conversation that changed is read again, one that was deleted is gone and a
 * new one appears: the index only saves the read for files that did not move.
 */
test('the saved usage index re-reads only the conversations that changed', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-usage-index-stale-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/usage-stale'))
  const snapshot = path.join(parent, 'usage-index.json')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  t.after(() => {
    configureUsageIndex(null)
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(workspace, { recursive: true })
  configureUsageIndex(null)
  clearSessionCache()
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  const writeUsageSession = (name: string, tokens: number): string => {
    const file = path.join(workspace, `${name}.jsonl`)
    writeFileSync(file, [
      JSON.stringify({ type: 'session', version: 3, id: name, cwd: 'C:/usage-stale' }),
      JSON.stringify({
        type: 'message',
        id: `${name}-assistant`,
        timestamp: new Date().toISOString(),
        message: { role: 'assistant', model: 'test/model', usage: { input: tokens, totalTokens: tokens } }
      })
    ].join('\n') + '\n')
    return file
  }
  const files = [1, 2, 3, 4].map((tokens) => writeUsageSession(`stale-${tokens}`, tokens))
  configureUsageIndex(snapshot)
  assert.equal((await getAggregatedUsage(root)).allTime.tokens.totalTokens, 10)
  await flushUsageIndex()

  // One conversation grows, one is deleted, one is new.
  writeUsageSession('stale-1', 7)
  rmSync(files[1]!)
  writeUsageSession('fresh', 50)
  writeUsageSession('fresh-2', 60)

  clearSessionCache()
  configureUsageIndex(snapshot)
  const before = getSessionVerificationStats().fileOpens
  const usage = await getAggregatedUsage(root)
  assert.equal(
    getSessionVerificationStats().fileOpens - before,
    3,
    'the changed file and the two new ones are read; the two untouched ones are not'
  )
  assert.equal(usage.allTime.tokens.totalTokens, 7 + 3 + 4 + 50 + 60)
  assert.equal(usage.allTime.conversationsCount, 5)
})

/**
 * A usage index is data from outside this process: every entry is validated.
 *
 * A malformed tuple, a key that is not a session path, a non-finite amount and
 * a reading whose identity does not match the file are all refused, and the
 * page simply does the reading again.
 */
test('a usage index from outside is refused entry by entry', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-usage-index-bad-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/usage-bad'))
  const snapshot = path.join(parent, 'usage-index.json')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  t.after(() => {
    configureUsageIndex(null)
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(workspace, { recursive: true })
  configureUsageIndex(null)
  clearSessionCache()
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  const file = path.join(workspace, 'honest.jsonl')
  writeFileSync(file, [
    JSON.stringify({ type: 'session', version: 3, id: 'honest', cwd: 'C:/usage-bad' }),
    JSON.stringify({
      type: 'message',
      id: 'honest-assistant',
      timestamp: new Date().toISOString(),
      message: { role: 'assistant', model: 'test/model', usage: { input: 3, totalTokens: 3 } }
    })
  ].join('\n') + '\n')
  const key = canonicalKnownPath(file)
  writeFileSync(
    snapshot,
    JSON.stringify({
      version: 1,
      entries: [
        // A real key with a reading that does not describe the file.
        [key, '0:0', 1, 1, 'session:honest', undefined, [], [[1, 'test/model', 999, 0, 0, 0, 999, 0, 1]]],
        // Malformed tuples.
        ['not-an-array'],
        [key, 'x', 'soon', 1, 'session:honest', undefined, [], []],
        [key, 'x', 1, 1, 'session:honest', undefined, ['today'], []],
        [key, 'x', 1, 1, 'session:honest', undefined, [], [['bad']]],
        [path.join(parent, 'outside.jsonl'), 'x', 1, 1, 'session:x', undefined, [], []]
      ]
    })
  )
  clearSessionCache()
  configureUsageIndex(snapshot)
  const before = getSessionVerificationStats().fileOpens
  const usage = await getAggregatedUsage(root)
  assert.equal(usage.allTime.tokens.totalTokens, 3, 'the refused readings bought nothing')
  assert.equal(getSessionVerificationStats().fileOpens - before, 1, 'the file was read from disk')
})

test('session hydration keeps its verified snapshot while rename refuses a replaced path', async () => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-stable-handle-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, '--C--project--')
  mkdirSync(workspace, { recursive: true })
  const file = path.join(workspace, 'chat.jsonl')
  const moved = path.join(parent, 'original.jsonl')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  clearSessionCache()
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  const makeSession = (text: string, output: number) => [
    JSON.stringify({ type: 'session', version: 3, id: 'stable', cwd: 'C:/project' }),
    JSON.stringify({
      type: 'message', id: 'm1', parentId: null,
      message: { role: 'user', content: text, timestamp: 1 }
    }),
    JSON.stringify({
      type: 'message', id: 'm2', parentId: 'm1',
      message: {
        role: 'assistant', content: 'answer', timestamp: 2,
        usage: { input: 1, output, cacheRead: 0, cacheWrite: 0, totalTokens: output + 1 }
      }
    })
  ].join('\n') + '\n'

  try {
    writeFileSync(file, makeSession('alpha prompt', 2), 'utf8')
    const replacementTime = new Date(1_700_000_000_000)
    utimesSync(file, replacementTime, replacementTime)
    assert.equal((await getSessionMeta(file, root))?.preview, 'alpha prompt')
    assert.equal((await readSessionMessages(file))[0]?.content, 'alpha prompt')
    assert.equal((await getAggregatedUsage(root)).allTime.tokens.totalTokens, 3)
    const originalStats = statSync(file)
    const opened = await openSessionFile(file, root, true)
    assert.ok(opened)
    assert.equal(opened.target, realpathSync(file))

    renameSync(file, moved)
    writeFileSync(file, makeSession('bravo prompt', 4), 'utf8')
    utimesSync(file, originalStats.atime, originalStats.mtime)
    assert.equal(statSync(file).size, originalStats.size)
    assert.equal(statSync(file).mtimeMs, originalStats.mtimeMs)
    try {
      const messages = await readSessionMessages(opened.target, opened.handle)
      assert.equal(messages[0]?.content, 'alpha prompt')
      assert.equal(await appendSessionName(opened.target, 'Original chat', opened.handle), false)
      assert.equal(readFileSync(moved, 'utf8'), makeSession('alpha prompt', 2))
      assert.equal(readFileSync(file, 'utf8'), makeSession('bravo prompt', 4))
    } finally {
      await opened.handle.close()
    }
    assert.equal((await readSessionMessages(file))[0]?.content, 'bravo prompt')
    assert.equal((await getSessionMeta(file, root))?.preview, 'bravo prompt')
    assert.equal((await getAggregatedUsage(root)).allTime.tokens.totalTokens, 5)
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  }
})

test('sessionMetaCache: cache hit returns identical metadata without redundant disk reads', async () => {
  clearSessionCache()
  assert.equal(getSessionCacheSize(), 0)

  const dir = mkdtempSync(path.join(tmpdir(), 'pi-cache-hit-'))
  const file = path.join(dir, 'session.jsonl')
  try {
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'hit-1', cwd: 'C:/test-app' }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: null,
          message: { role: 'user', content: 'Initial question for caching', timestamp: 100 }
        }),
        JSON.stringify({
          type: 'message',
          id: 'm2',
          parentId: 'm1',
          message: { role: 'assistant', content: 'Assistant response here', timestamp: 105 }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    // Cold read: reads and parses file, populates cache
    const startCold = performance.now()
    const coldMeta = await getSessionMeta(file)
    const coldDuration = performance.now() - startCold

    assert.ok(coldMeta)
    assert.equal(coldMeta.id, 'hit-1')
    assert.equal(coldMeta.preview, 'Initial question for caching')
    assert.equal(coldMeta.messageCount, 2)
    assert.equal(getSessionCacheSize(), 1)

    // Warm read: must return identical object reference from memory
    const startWarm = performance.now()
    const warmMeta = await getSessionMeta(file)
    const warmDuration = performance.now() - startWarm

    assert.equal(warmMeta, coldMeta, 'warm read must return identical cached reference')
    assert.equal(getSessionCacheSize(), 1)

    // Verify warm read is fast (sub-millisecond or markedly faster than cold parse)
    assert.ok(warmDuration <= Math.max(coldDuration, 5), 'cached read should be practically instantaneous')
  } finally {
    clearSessionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sessionMetaCache: invalidates and incrementally updates when messages are appended', async () => {
  clearSessionCache()
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-cache-append-'))
  const file = path.join(dir, 'session.jsonl')
  try {
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'append-1', cwd: 'C:/app' }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: null,
          message: { role: 'user', content: 'First message', timestamp: 100 }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    // Initial read
    const initialMeta = await getSessionMeta(file)
    assert.ok(initialMeta)
    assert.equal(initialMeta.messageCount, 1)
    assert.equal(initialMeta.preview, 'First message')

    // Append new assistant response and user followup
    const appendLines = [
      JSON.stringify({
        type: 'message',
        id: 'm2',
        parentId: 'm1',
        message: { role: 'assistant', content: 'Response from agent', timestamp: 200 }
      }),
      JSON.stringify({
        type: 'message',
        id: 'm3',
        parentId: 'm2',
        message: { role: 'user', content: 'Second user message', timestamp: 250 }
      })
    ].join('\n') + '\n'

    // Write append
    writeFileSync(file, appendLines, { flag: 'a', encoding: 'utf8' })

    // Read again: must detect size/mtime change and update
    const updatedMeta = await getSessionMeta(file)
    assert.ok(updatedMeta)
    assert.notEqual(updatedMeta, initialMeta, 'updated meta should be a refreshed object')
    assert.equal(updatedMeta.messageCount, 3)
    // Preview must remain the first user message on the active branch
    assert.equal(updatedMeta.preview, 'First message')
    assert.ok(updatedMeta.updatedAt >= initialMeta.updatedAt)
  } finally {
    clearSessionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sessionMetaCache: appendSessionName updates session_info and immediately invalidates cache', async () => {
  clearSessionCache()
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-cache-rename-'))
  const file = path.join(dir, 'session.jsonl')
  try {
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'rename-1', cwd: 'C:/app' }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: null,
          message: { role: 'user', content: 'Un-named conversation', timestamp: 100 }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    // Initial read has no name
    const beforeRename = await getSessionMeta(file)
    assert.ok(beforeRename)
    assert.equal(beforeRename.name, undefined)

    // Execute rename
    const renameOk = await appendSessionName(file, 'Renamed Session Name')
    assert.equal(renameOk, true)

    // Cache should be refreshed with new name
    const afterRename = await getSessionMeta(file)
    assert.ok(afterRename)
    assert.equal(afterRename.name, 'Renamed Session Name')

    // Blank name should be rejected without altering file or cache
    const blankReject = await appendSessionName(file, '    \n  ')
    assert.equal(blankReject, false)
  } finally {
    clearSessionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sessionMetaCache: recovers gracefully on file truncation / replacement (size < cached.size)', async () => {
  clearSessionCache()
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-cache-trunc-'))
  const file = path.join(dir, 'session.jsonl')
  try {
    // 1. Create a large session with 10 messages
    const lines = [JSON.stringify({ type: 'session', version: 3, id: 'trunc-1', cwd: 'C:/app' })]
    let lastId: string | null = null
    for (let i = 1; i <= 10; i++) {
      const id = `m${i}`
      lines.push(
        JSON.stringify({
          type: 'message',
          id,
          parentId: lastId,
          message: {
            role: i % 2 === 1 ? 'user' : 'assistant',
            content: `Message ${i} with extra padding content to make the file larger`,
            timestamp: 100 + i
          }
        })
      )
      lastId = id
    }
    writeFileSync(file, lines.join('\n') + '\n', 'utf8')

    const initialMeta = await getSessionMeta(file)
    assert.ok(initialMeta)
    assert.equal(initialMeta.messageCount, 10)

    // 2. Truncate / replace file with only 2 messages (significantly smaller byte size)
    const truncatedLines = [
      JSON.stringify({ type: 'session', version: 3, id: 'trunc-1', cwd: 'C:/app' }),
      JSON.stringify({
        type: 'message',
        id: 't1',
        parentId: null,
        message: { role: 'user', content: 'Truncated user message', timestamp: 200 }
      }),
      JSON.stringify({
        type: 'message',
        id: 't2',
        parentId: 't1',
        message: { role: 'assistant', content: 'Truncated response', timestamp: 205 }
      })
    ]
    writeFileSync(file, truncatedLines.join('\n') + '\n', 'utf8')

    // 3. Read again: must re-parse from scratch without crashing or corrupting active branch
    const truncatedMeta = await getSessionMeta(file)
    assert.ok(truncatedMeta)
    assert.equal(truncatedMeta.messageCount, 2)
    assert.equal(truncatedMeta.preview, 'Truncated user message')
    assert.equal(getSessionCacheSize(), 1)
  } finally {
    clearSessionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sessionMetaCache: in-flight Promise deduplication coalesces concurrent reads', async () => {
  clearSessionCache()
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-cache-dedup-'))
  const file = path.join(dir, 'session.jsonl')
  try {
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'dedup-1', cwd: 'C:/app' }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: null,
          message: { role: 'user', content: 'Concurrent deduplication test', timestamp: 100 }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    // Launch 10 simultaneous requests before any finishes
    const promises = Array.from({ length: 10 }, () => getSessionMeta(file))
    const results = await Promise.all(promises)

    assert.equal(results.length, 10)
    const first = results[0]
    assert.ok(first)
    assert.equal(first.id, 'dedup-1')

    // Every promise must resolve to the identical reference coalesced from the in-flight read
    for (let i = 1; i < results.length; i++) {
      assert.equal(results[i], first, `promise ${i} should coalesce to identical instance`)
    }
    assert.equal(getSessionCacheSize(), 1)
  } finally {
    clearSessionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sessionMetaCache: a library larger than the old 2,000-entry bound stays warm', async () => {
  clearSessionCache()
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-cache-bound-'))
  try {
    // The cache used to be bounded by a count, so a library larger than the
    // bound evicted the entries the next listing needed first, and every
    // listing read the whole library again. It is bounded by what it costs
    // now, so a library this size fits whole.
    const fileCount = 2500
    const files: string[] = []
    const writeTasks: Promise<void>[] = []

    for (let i = 0; i < fileCount; i++) {
      const f = path.join(dir, `s_${i}.jsonl`)
      files.push(f)
      const content =
        JSON.stringify({ type: 'session', version: 3, id: `bound-${i}`, cwd: 'C:/app' }) +
        '\n' +
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: null,
          message: { role: 'user', content: `Message ${i}`, timestamp: 1000 + i }
        }) +
        '\n'
      writeTasks.push(writeFile(f, content, 'utf8'))
    }
    await Promise.all(writeTasks)

    const first: unknown[] = []
    for (let i = 0; i < fileCount; i++) {
      const meta = await getSessionMeta(files[i])
      assert.ok(meta)
      first.push(meta)
    }

    assert.equal(getSessionCacheSize(), fileCount, 'the whole library stays cached')
    const stats = getSessionMetaCacheStats()
    assert.ok(stats.bytes <= 32 * 1024 * 1024, 'and inside its byte budget')
    const scansBefore = stats.scans

    // A second pass over the same library reads no file again, and hands back
    // the very objects the first pass built.
    for (let i = 0; i < fileCount; i++) {
      assert.strictEqual(await getSessionMeta(files[i]), first[i])
    }
    assert.equal(getSessionMetaCacheStats().scans, scansBefore)
  } finally {
    clearSessionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sessionMetaCache: fault tolerance for empty files, blank lines, and corrupted JSON records', async () => {
  clearSessionCache()
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-cache-corrupt-'))
  const emptyFile = path.join(dir, 'empty.jsonl')
  const whitespaceFile = path.join(dir, 'whitespace.jsonl')
  const corruptFile = path.join(dir, 'corrupt.jsonl')
  try {
    // 1. Empty file (0 bytes) returns null gracefully
    writeFileSync(emptyFile, '', 'utf8')
    const emptyMeta = await getSessionMeta(emptyFile)
    assert.equal(emptyMeta, null)

    // 2. Whitespace-only file returns null gracefully
    writeFileSync(whitespaceFile, '   \n\n\t  \r\n', 'utf8')
    const whitespaceMeta = await getSessionMeta(whitespaceFile)
    assert.equal(whitespaceMeta, null)

    // 3. Corrupted lines interspersed with valid records
    const corruptContent = [
      JSON.stringify({ type: 'session', version: 3, id: 'corrupt-1', cwd: 'C:/app' }),
      '{ this is invalid JSON line that was cut off mid-stream',
      '',
      JSON.stringify({
        type: 'message',
        id: 'm1',
        parentId: null,
        message: { role: 'user', content: 'Valid question despite surrounding corrupt lines', timestamp: 100 }
      }),
      '{"type": "message", "broken": ',
      'null',
      JSON.stringify({
        type: 'message',
        id: 'm2',
        parentId: 'm1',
        message: { role: 'assistant', content: 'Valid answer', timestamp: 110 }
      }),
      '   \r\n'
    ].join('\n')
    writeFileSync(corruptFile, corruptContent, 'utf8')

    // Should skip broken lines and extract valid active branch
    const meta = await getSessionMeta(corruptFile)
    assert.ok(meta)
    assert.equal(meta.id, 'corrupt-1')
    assert.equal(meta.preview, 'Valid question despite surrounding corrupt lines')
    assert.equal(meta.messageCount, 2)

    // readSessionMessages also safely recovers valid messages
    const messages = await readSessionMessages(corruptFile)
    assert.equal(messages.length, 2)
    assert.equal(messages[0].content, 'Valid question despite surrounding corrupt lines')
    assert.equal(messages[1].content, 'Valid answer')
  } finally {
    clearSessionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readJsonlLines: byte-level streaming preserves U+2028 and U+2029 without readline corruption', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-unicode-lines-'))
  const file = path.join(dir, 'unicode.jsonl')
  try {
    // U+2028: Line Separator, U+2029: Paragraph Separator
    const record = {
      type: 'message',
      text: 'First line\u2028Second line\u2029Paragraph separator line'
    }
    const jsonStr = JSON.stringify(record)
    const content = `line-header\r\n${jsonStr}\nline-footer`
    writeFileSync(file, content, 'utf8')

    const lines: string[] = []
    for await (const line of readJsonlLines(file)) {
      lines.push(line)
    }

    assert.equal(lines.length, 3)
    assert.equal(lines[0], 'line-header')
    assert.equal(lines[1], jsonStr)
    assert.equal(lines[2], 'line-footer')

    const parsed = JSON.parse(lines[1]) as { text: string }
    assert.equal(parsed.text, 'First line\u2028Second line\u2029Paragraph separator line')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sessionMetaCache: manual invalidation and clearSessionCache', async () => {
  clearSessionCache()
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-manual-inv-'))
  const file1 = path.join(dir, 's1.jsonl')
  const file2 = path.join(dir, 's2.jsonl')
  try {
    writeFileSync(file1, JSON.stringify({ type: 'session', id: 's1', cwd: 'C:/app' }) + '\n', 'utf8')
    writeFileSync(file2, JSON.stringify({ type: 'session', id: 's2', cwd: 'C:/app' }) + '\n', 'utf8')

    await getSessionMeta(file1)
    await getSessionMeta(file2)
    assert.equal(getSessionCacheSize(), 2)

    // Invalidate specific file
    invalidateSessionCache(file1)
    assert.equal(getSessionCacheSize(), 1)

    // Clear entire cache
    clearSessionCache()
    assert.equal(getSessionCacheSize(), 0)
  } finally {
    clearSessionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('canonicalSessionFile: resolves one path once and reuses the answer', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-canonical-'))
  const file = path.join(dir, 'session.jsonl')
  writeFileSync(file, '', 'utf8')
  const originalNative = realpathSync.native
  let calls = 0
  // The module imports the same `realpathSync` object, so counting its
  // `native` method measures exactly the resolutions the cache does not avoid.
  realpathSync.native = ((value: string | Buffer | URL) => {
    calls += 1
    return originalNative(value)
  }) as typeof realpathSync.native
  try {
    assert.equal(canonicalSessionFile(file), canonicalSessionFile(file))
    // The other separator spelling is the same file on every platform here.
    assert.equal(canonicalSessionFile(file.replace(/\\/g, '/')), canonicalSessionFile(file))
    assert.equal(calls, 1)
  } finally {
    realpathSync.native = originalNative
    rmSync(dir, { recursive: true, force: true })
  }
})

test('searchSessions: a superseded query stops during candidate enumeration', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-search-superseded-'))
  const folder = path.join(root, '--C--proj--')
  mkdirSync(folder)
  const newest = path.join(folder, 'new.jsonl')
  const older = path.join(folder, 'old.jsonl')
  const message = (id: string, text: string): string =>
    JSON.stringify({
      type: 'message',
      id,
      parentId: null,
      message: { role: 'user', content: text, timestamp: 100 }
    })
  const filler = 'x'.repeat(40_000)
  writeFileSync(
    newest,
    [
      JSON.stringify({ type: 'session', id: 'new', cwd: 'C:/proj' }),
      message('new-1', `nothing here ${filler}`)
    ].join('\n') + '\n',
    'utf8'
  )
  writeFileSync(
    older,
    [
      JSON.stringify({ type: 'session', id: 'old', cwd: 'C:/proj' }),
      message('old-1', `the needle is here ${filler}`)
    ].join('\n') + '\n',
    'utf8'
  )
  utimesSync(older, new Date(2020, 0, 1), new Date(2020, 0, 1))

  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  try {
    let checks = 0
    const stopped = await searchSessions('needle', 10, {
      // Cancellation arrives while bounded candidate workers are active; no
      // text-search work should continue after the worker pool settles.
      shouldStop: () => {
        checks += 1
        return checks > 7
      }
    })
    assert.deepEqual(stopped, [], 'the superseded scan must not read further files')
    assert.ok(checks > 7, 'the query was cancelled during candidate enumeration')
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(root, { recursive: true, force: true })
  }
})

test('searchSessions limits speculative reads and trims a two-hit file at an odd ceiling', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-search-dense-'))
  clearSessionCache()
  t.after(() => {
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  })
  for (let i = 0; i < 24; i++) {
    const file = path.join(root, 'chat-' + i + '.jsonl')
    const marker = i >= 22 || i === 0 ? ' sparse' : ''
    const records = [
      { type: 'session', id: 'chat-' + i, cwd: root },
      { type: 'message', id: 'a', message: { role: 'user', content: 'x'.repeat(25000) } },
      { type: 'message', id: 'b', message: { role: 'user', content: 'dense first' + marker } },
      { type: 'message', id: 'c', message: { role: 'user', content: 'dense second' + marker } }
    ]
    writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n')
    utimesSync(file, 1700000000 + i, 1700000000 + i)
  }
  const options = { sessionRoots: [root] }
  const limited = await searchSessions('dense', 30, { ...options, budgetBytes: 20000 })
  assert.equal(getSessionSearchTextCacheStats().reads, 1)
  assert.equal(limited.length, 2)
  assert.ok(limited.every((hit) => hit.file === path.join(root, 'chat-23.jsonl')))
  clearSessionCache()
  const hits = await searchSessions('dense', 29, options)
  assert.equal(getSessionSearchTextCacheStats().reads, 15)
  assert.deepEqual(hits.map((hit) => hit.sessionId),
    Array.from({ length: 29 }, (_, i) => 'chat-' + (23 - Math.floor(i / 2))))
  clearSessionCache()
  const first = await searchSessions('dense', 1, options)
  assert.equal(first[0]?.sessionId, 'chat-23')
  assert.equal(getSessionSearchTextCacheStats().reads, 1)
  clearSessionCache()
  // The first three reads can fill six slots, but the third file misses.
  // The next wave must resume and find the final two hits in the oldest file.
  const sparse = await searchSessions('sparse', 6, options)
  assert.deepEqual(sparse.map((hit) => hit.sessionId),
    ['chat-23', 'chat-23', 'chat-22', 'chat-22', 'chat-0', 'chat-0'])
})

test('searchSessions: a spent byte budget stops the scan before the oldest files', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-search-budget-'))
  const folder = path.join(root, '--C--proj--')
  mkdirSync(folder)
  const newest = path.join(folder, 'new.jsonl')
  const older = path.join(folder, 'old.jsonl')
  const message = (id: string, text: string): string =>
    JSON.stringify({
      type: 'message',
      id,
      parentId: null,
      message: { role: 'user', content: text, timestamp: 100 }
    })
  // Each file is larger than the budget used below, and only the older one
  // carries the query, so the stopped scan has to return no hits.
  const filler = 'x'.repeat(40_000)
  writeFileSync(
    newest,
    [
      JSON.stringify({ type: 'session', id: 'new', cwd: 'C:/proj' }),
      message('new-1', `nothing here ${filler}`)
    ].join('\n') + '\n',
    'utf8'
  )
  writeFileSync(
    older,
    [
      JSON.stringify({ type: 'session', id: 'old', cwd: 'C:/proj' }),
      message('old-1', `the needle is here ${filler}`)
    ].join('\n') + '\n',
    'utf8'
  )
  utimesSync(older, new Date(2020, 0, 1), new Date(2020, 0, 1))

  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  try {
    const stopped = await searchSessions('needle', 10, { budgetBytes: 20_000 })
    assert.deepEqual(stopped, [], 'the older file must not be read past the budget')

    const scanned = await searchSessions('needle', 10, { budgetBytes: 200_000 })
    assert.equal(scanned.length, 1)
    assert.equal(scanned[0]?.sessionId, 'old')
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(root, { recursive: true, force: true })
  }
})

test('readJsonlLines: a window starting mid-line yields whole records only', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-jsonl-window-'))
  const file = path.join(dir, 'session.jsonl')
  try {
    const lines = [
      JSON.stringify({ type: 'session', id: 'h' }),
      JSON.stringify({ n: 1 }),
      JSON.stringify({ n: 2 })
    ]
    writeFileSync(file, lines.join('\n') + '\n', 'utf8')

    // Offset 10 lands inside the header line: its fragment is skipped, and the
    // two whole records after it are still returned.
    const window: string[] = []
    for await (const line of readJsonlLines(file, 4096, 10)) window.push(line)
    assert.deepEqual(window, [JSON.stringify({ n: 1 }), JSON.stringify({ n: 2 })])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readJsonlLines: a short byte window keeps complete records before its boundary', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-jsonl-short-window-'))
  const file = path.join(dir, 'session.jsonl')
  try {
    const first = JSON.stringify({ n: 1 })
    writeFileSync(file, `${first}\n${'x'.repeat(128 * 1024)}\n`, 'utf8')

    const window: string[] = []
    for await (const line of readJsonlLines(file, Buffer.byteLength(first) + 1)) window.push(line)
    assert.deepEqual(window, [first])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseLargeSessionMeta: keeps id, name, model and preview from bounded windows', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-large-meta-'))
  const file = path.join(dir, 'session.jsonl')
  try {
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id: 'large-1', cwd: 'C:/proj' }),
      JSON.stringify({
        type: 'model_change',
        id: 'mc1',
        parentId: null,
        timestamp: '2026-11-01T00:00:01.000Z',
        provider: 'p',
        modelId: 'm1'
      }),
      JSON.stringify({
        type: 'message',
        id: 'u1',
        parentId: 'mc1',
        timestamp: '2026-11-01T00:00:02.000Z',
        message: { role: 'user', content: 'first prompt', timestamp: 1 }
      }),
      JSON.stringify({
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-11-01T00:00:03.000Z',
        message: { role: 'assistant', content: 'answer', timestamp: 2 }
      }),
      JSON.stringify({
        type: 'message',
        id: 't1',
        parentId: 'a1',
        timestamp: '2026-11-01T00:00:04.000Z',
        message: { role: 'toolResult', content: 'ok', timestamp: 3 }
      }),
      JSON.stringify({ type: 'session_info', id: 's1', parentId: 't1', name: 'Older name' }),
      JSON.stringify({ type: 'session_info', id: 's2', parentId: 's1', name: 'Newest name' })
    ]
    writeFileSync(file, lines.join('\n') + '\n', 'utf8')

    const meta = await parseLargeSessionMeta(file, statSync(file).size, 123)
    assert.ok(meta)
    assert.equal(meta.id, 'large-1')
    assert.equal(meta.cwd, 'C:/proj')
    assert.equal(meta.name, 'Newest name')
    assert.equal(meta.preview, 'first prompt')
    assert.equal(meta.model, 'p/m1')
    assert.equal(meta.messageCount, 3)
    assert.equal(meta.updatedAt, Date.parse('2026-11-01T00:00:04.000Z'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an oversized session stays visible and opens on its newest window', async () => {
  clearSessionCache()
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-oversize-'))
  const file = path.join(dir, 'session.jsonl')
  try {
    // A single line past the read window: the head never sees it whole and the
    // tail starts inside it, which is the case the old size gate refused.
    const filler = 'x'.repeat(25 * 1024 * 1024)
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'big-1', cwd: 'C:/proj' }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: '2026-11-01T00:00:01.000Z',
          message: { role: 'user', content: 'first prompt', timestamp: 1 }
        }),
        JSON.stringify({
          type: 'message',
          id: 'm2',
          parentId: 'm1',
          timestamp: '2026-11-01T00:00:02.000Z',
          message: { role: 'toolResult', content: filler, timestamp: 2 }
        }),
        JSON.stringify({
          type: 'message',
          id: 'm3',
          parentId: 'm2',
          timestamp: '2026-11-01T00:00:03.000Z',
          message: { role: 'assistant', content: 'recent answer', timestamp: 3 }
        }),
        JSON.stringify({
          type: 'message',
          id: 'm4',
          parentId: 'm3',
          timestamp: '2026-11-01T00:00:04.000Z',
          message: { role: 'user', content: 'recent prompt', timestamp: 4 }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    assert.ok(statSync(file).size > 24 * 1024 * 1024)
    // Pin the mtime so `updatedAt` compares against the fixture, not the clock.
    const stamp = new Date('2026-11-01T00:00:05.000Z')
    utimesSync(file, stamp, stamp)

    const meta = await getSessionMeta(file)
    assert.ok(meta, 'an oversized session must still be listed')
    assert.equal(meta.id, 'big-1')
    assert.equal(meta.preview, 'first prompt')
    assert.equal(meta.messageCount, 3)
    assert.equal(meta.updatedAt, Date.parse('2026-11-01T00:00:05.000Z'))

    const conversation = await readSessionConversation(file)
    assert.equal(conversation.historyTruncated, true, 'the hydration contract preserves the bounded-tail signal')
    const messages = conversation.messages
    assert.deepEqual(
      messages.map((message) => message.content),
      ['recent answer', 'recent prompt'],
      'the tail window keeps the newest branch records'
    )
  } finally {
    clearSessionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a long session with a metadata-only tail recovers its selected branch', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-long-selected-branch-'))
  const file = path.join(dir, 'session.jsonl')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const message = (id: string, parentId: string | null, role: string, content: string) =>
    ({ type: 'message', id, parentId, message: { role, content, timestamp: 1 } })
  const records = [
    { type: 'session', version: 3, id: 'long-selected', cwd: 'C:/proj' },
    message('root', null, 'user', 'Opening question'),
    message('unrelated', 'root', 'toolResult', 'y'.repeat(3 * 1024 * 1024)),
    { type: 'session_info', id: 'selected-name', parentId: 'root', name: 'Selected branch' },
    { type: 'model_change', id: 'selected-model', parentId: 'selected-name', provider: 'test', modelId: 'selected' },
    message('selected', 'selected-model', 'assistant', 'Answer on the selected branch'),
    message('abandoned-output', 'selected', 'toolResult', 'x'.repeat(25 * 1024 * 1024)),
    message('abandoned-reply', 'abandoned-output', 'assistant', 'Answer on the abandoned branch'),
    { type: 'model_change', id: 'abandoned-model', parentId: 'abandoned-reply', provider: 'test', modelId: 'abandoned' },
    { type: 'session_info', id: 'abandoned-name', parentId: 'abandoned-model', name: 'Abandoned branch' },
    { type: 'custom', id: 'tail', parentId: 'selected', customType: 'pi-desktop-rewind' }
  ]
  writeFileSync(file, records.map(record => JSON.stringify(record)).join('\n') + '\n', 'utf8')

  const handle = await open(file, 'r')
  try {
    const conversation = await readSessionConversation(file, handle)
    assert.equal(conversation.historyTruncated, true)
    assert.deepEqual(conversation.messages.map(({ content }) => content), [
      'Opening question', 'Answer on the selected branch'
    ])
    const meta = await parseLargeSessionMeta(file, statSync(file).size, 123, handle)
    assert.ok(meta)
    assert.equal(meta.preview, 'Opening question')
    assert.equal(meta.messageCount, conversation.messages.length)
    assert.equal(meta.model, 'test/selected')
    assert.equal(meta.name, 'Selected branch')
  } finally {
    await handle.close()
  }
})

test('an oversized trailing record does not make the conversation appear empty', async () => {
  clearSessionCache()
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-oversize-trailing-record-'))
  const file = path.join(dir, 'session.jsonl')
  try {
    const filler = 'x'.repeat(25 * 1024 * 1024)
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'big-trailing', cwd: 'C:/proj' }),
        JSON.stringify({
          type: 'message',
          id: 'user-1',
          parentId: null,
          message: { role: 'user', content: 'keep this conversation visible', timestamp: 1 }
        }),
        JSON.stringify({
          type: 'message',
          id: 'assistant-1',
          parentId: 'user-1',
          message: { role: 'assistant', content: 'recent completed answer', timestamp: 2 }
        }),
        JSON.stringify({
          type: 'message',
          id: 'tool-1',
          parentId: 'assistant-1',
          message: { role: 'toolResult', content: filler, timestamp: 3 }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    const messages = await readSessionMessages(file)
    assert.deepEqual(
      messages.map((message) => message.content),
      ['keep this conversation visible', 'recent completed answer'],
      'an oversized final result is skipped while its preceding conversation remains readable'
    )
  } finally {
    clearSessionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('appendSessionName expands past a malformed tail record to find a large active leaf', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-large-rename-'))
  const file = path.join(dir, 'session.jsonl')
  try {
    const filler = 'x'.repeat(23 * 1024 * 1024)
    const largeAnswer = 'y'.repeat(2 * 1024 * 1024)
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'large-rename', cwd: 'C:/proj' }),
        JSON.stringify({
          type: 'message',
          id: 'user-1',
          parentId: null,
          message: { role: 'user', content: 'rename this conversation', timestamp: 1 }
        }),
        JSON.stringify({
          type: 'message',
          id: 'tool-1',
          parentId: 'user-1',
          message: { role: 'toolResult', content: filler, timestamp: 2 }
        }),
        JSON.stringify({
          type: 'message',
          id: 'answer-1',
          parentId: 'tool-1',
          message: { role: 'assistant', content: largeAnswer, timestamp: 3 }
        }),
        '{"type":"message","id":"interrupted"'
      ].join('\n') + '\n',
      'utf8'
    )
    assert.ok(statSync(file).size > 24 * 1024 * 1024)

    assert.equal(await appendSessionName(file, 'Large answer session'), true)
    const last = readFileSync(file, 'utf8').trim().split('\n').at(-1)
    assert.ok(last)
    assert.equal(JSON.parse(last).parentId, 'answer-1')
    assert.equal((await getSessionMeta(file))?.name, 'Large answer session')
    const messages = await readSessionMessages(file)
    assert.equal(messages.at(-1)?.content.length, largeAnswer.length)
  } finally {
    clearSessionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('searchSessions: a long session is searchable through its index', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-search-index-'))
  const indexDir = path.join(root, 'index')
  const folder = path.join(root, '--C--proj--')
  mkdirSync(folder)
  const file = path.join(folder, 'big-search.jsonl')
  const filler = 'x'.repeat(8 * 1024 * 1024 + 512 * 1024)
  const message = (id: string, parentId: string | null, role: string, content: string, second: number): string =>
    JSON.stringify({
      type: 'message',
      id,
      parentId,
      timestamp: `2026-11-02T00:00:0${second}.000Z`,
      message: { role, content, timestamp: second }
    })
  try {
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'big-search', cwd: 'C:/proj' }),
        JSON.stringify({ type: 'session_info', id: 'name-1', parentId: null, name: 'Indexed project chat' }),
        message('u0', null, 'user', 'opening prompt', 0),
        message('t1', null, 'toolResult', filler, 1),
        message('u1', 't1', 'user', 'the zebra question', 2),
        message('a1', 'u1', 'assistant', 'the zebra answer', 3)
      ].join('\n') + '\n',
      'utf8'
    )
    const initialPadding = await open(file, 'a')
    try {
      const chunk = 'y'.repeat(1024 * 1024)
      let parentId = 'a1'
      for (let index = 0; index < 61; index += 1) {
        const id = `t2-${index}`
        await initialPadding.writeFile(`${message(id, parentId, 'toolResult', chunk, 4)}\n`)
        parentId = id
      }
    } finally {
      await initialPadding.close()
    }
    assert.ok(statSync(file).size > 64 * 1024 * 1024)

    const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
    process.env.PI_CODING_AGENT_SESSION_DIR = root
    configureSessionSearchIndex(indexDir)
    try {
      // The needle sits past the 8 MB direct-scan cap, so only the index can see it.
      const first = await searchSessions('zebra', 10)
      assert.equal(first.length, 2, 'both matching messages are reported')
      assert.equal(first[0]?.sessionId, 'big-search')
      assert.equal(first[0]?.file, file)
      assert.equal(first[0]?.cwd, 'C:/proj', 'the cold index keeps the project from the session header')
      assert.equal(first[0]?.name, 'Indexed project chat', 'the cold index keeps a name outside its tail window')
      assert.equal(first[0]?.preview, 'opening prompt', 'the cold index keeps the first prompt from the head')
      assert.equal(first[0]?.snippet.includes('zebra'), true)

      const indexFiles = readdirSync(indexDir)
      assert.equal(indexFiles.length, 1)
      const indexPath = path.join(indexDir, indexFiles[0]!)
      const builtAt = statSync(indexPath).mtimeMs
      const originalSidecar = readFileSync(indexPath, 'utf8')

      // A repeated query reuses the snapshot instead of rebuilding the index.
      await searchSessions('zebra', 10)
      assert.equal(statSync(indexPath).mtimeMs, builtAt)

      // A message appended after the build is indexed from the tail only.
      writeFileSync(file, message('u2', 'a1', 'user', 'a giraffe follow-up', 4) + '\n', {
        flag: 'a',
        encoding: 'utf8'
      })
      const second = await searchSessions('giraffe', 10)
      assert.equal(second.length, 1)
      assert.equal(second[0]?.messageIndex, 3)
      assert.equal(second[0]?.snippet.includes('giraffe'), true)
      assert.equal(readFileSync(indexPath, 'utf8'), originalSidecar, 'a small append stays in memory')

      const smallPadding = 'y'.repeat(560 * 1024)
      writeFileSync(file, [
        message('padding-1', 'u2', 'toolResult', smallPadding, 4),
        message('u3', 'padding-1', 'user', 'an oryx follow-up', 4)
      ].join('\n') + '\n', { flag: 'a', encoding: 'utf8' })
      assert.equal((await searchSessions('oryx', 10)).length, 1)
      assert.equal(readFileSync(indexPath, 'utf8'), originalSidecar, 'another small append is still batched')

      clearSessionCache()
      assert.equal((await searchSessions('oryx', 10)).length, 1, 'a cold query reads the unpersisted tail')
      assert.equal(readFileSync(indexPath, 'utf8'), originalSidecar, 'a cold query keeps the batch open')

      writeFileSync(file, message('padding-2', 'u3', 'toolResult', smallPadding, 4) + '\n', {
        flag: 'a',
        encoding: 'utf8'
      })
      assert.equal((await searchSessions('oryx', 10)).length, 1)
      const persistedHeader = JSON.parse(readFileSync(indexPath, 'utf8').split('\n', 2)[1]!)
      assert.equal(persistedHeader.sourceSize, statSync(file).size, 'the cumulative growth is persisted')

      // Extending the session must roll the index forward instead of keeping
      // every message ever seen. This delta stays within one incremental read.
      const growth = await open(file, 'a')
      try {
        const chunk = 'x'.repeat(1024 * 1024)
        let parentId = 'padding-2'
        for (let index = 0; index < 4; index += 1) {
          const id = `growth-tool-${index}`
          await growth.writeFile(`${message(id, parentId, 'toolResult', chunk, 5)}\n`)
          parentId = id
        }
      } finally {
        await growth.close()
      }

      assert.deepEqual(await searchSessions('zebra', 10), [], 'messages outside the newest 64 MB leave the index')
      const newest = await searchSessions('giraffe', 10)
      assert.equal(newest.length, 1, 'recent messages remain searchable after the window rolls')
      assert.equal(newest[0]?.snippet.includes('giraffe'), true)
    } finally {
      configureSessionSearchIndex(null)
      if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
      else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    }
  } finally {
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a launch warms the newest sidecars so its first query builds none', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-search-warm-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/warm'))
  const indexDir = path.join(parent, 'index')
  mkdirSync(workspace, { recursive: true })
  const bulk = 'The loader keeps the parsed result in a cache. '.repeat(7000)
  const write = (name: string, needle: string): string => {
    const file = path.join(workspace, name)
    const records = [
      JSON.stringify({ type: 'session', version: 3, id: name, cwd: 'C:/warm' }),
      JSON.stringify({ type: 'message', id: 'u-' + name, parentId: null, timestamp: 1,
        message: { role: 'user', content: needle } }),
      JSON.stringify({ type: 'message', id: 't-' + name, parentId: 'u-' + name, timestamp: 2,
        message: { role: 'toolResult', toolCallId: 'call-' + name, toolName: 'read',
          content: [{ type: 'text', text: bulk }] } })
    ]
    writeFileSync(file, records.join(String.fromCharCode(10)) + String.fromCharCode(10))
    return file
  }
  const older = write('older.jsonl', 'older question about warm')
  const newer = write('newer.jsonl', 'newer question about warm')
  t.after(() => {
    configureSessionSearchIndex(null)
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  })
  clearSessionCache()
  configureSessionSearchIndex(indexDir)
  // The listing the launch already has, newest first by its timestamps.
  await warmSessionSearchIndexes([{ file: newer, updatedAt: 2000 }, { file: older, updatedAt: 1000 }], [root])
  const sidecars = readdirSync(indexDir).filter((name) => name.endsWith('.json'))
  assert.equal(sidecars.length, 2, 'the warm built both sidecars')
  const readsBefore = getSessionSearchTextCacheStats().reads
  const hits = await searchSessions('question about warm', 10, { sessionRoots: [root] })
  assert.equal(getSessionSearchTextCacheStats().reads - readsBefore, 0, 'the warmed query parsed no conversation')
  assert.equal(hits.length, 2)
})

test('the pages after a launch warm build the rest of the library, so its first query reads nothing', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-search-warm-pages-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/warm-pages'))
  const indexDir = path.join(parent, 'index')
  mkdirSync(workspace, { recursive: true })
  const bulk = 'The loader keeps the parsed result in a cache. '.repeat(7000)
  const write = (name: string): string => {
    const file = path.join(workspace, name)
    const records = [
      JSON.stringify({ type: 'session', version: 3, id: name, cwd: 'C:/warm-pages' }),
      JSON.stringify({ type: 'message', id: 'u-' + name, parentId: null, timestamp: 1,
        message: { role: 'user', content: 'question about pages' } }),
      JSON.stringify({ type: 'message', id: 't-' + name, parentId: 'u-' + name, timestamp: 2,
        message: { role: 'toolResult', toolCallId: 'call-' + name, toolName: 'read',
          content: [{ type: 'text', text: bulk }] } })
    ]
    writeFileSync(file, records.join(String.fromCharCode(10)) + String.fromCharCode(10))
    return file
  }
  // Four conversations: one page of three, then the wait, then the last one.
  const files = ['one', 'two', 'three', 'four'].map((name) => write(`${name}.jsonl`))
  t.after(() => {
    configureSessionSearchIndex(null)
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  })
  clearSessionCache()
  configureSessionSearchIndex(indexDir)
  // What the launch left for the pages: the listing it already had.
  const metas = files.map((file, index) => ({ file, updatedAt: 4000 - index }))
  await withEventLoopHeld(() => warmRemainingSessionSearchIndexes(metas, [root]))
  const sidecars = readdirSync(indexDir).filter((name) => name.endsWith('.json'))
  assert.equal(sidecars.length, files.length, 'the pages built every sidecar')
  const readsBefore = getSessionSearchTextCacheStats().reads
  const hits = await searchSessions('question about pages', 10, { sessionRoots: [root] })
  assert.equal(
    getSessionSearchTextCacheStats().reads - readsBefore,
    0,
    'the first query after the pages parsed no conversation'
  )
  assert.equal(hits.length, files.length)

  // A folder that is no longer the sidecar's own takes nothing from the pages.
  clearSessionCache()
  configureSessionSearchIndex(null)
  await withEventLoopHeld(() => warmRemainingSessionSearchIndexes(metas, [root]))
  assert.equal(
    readdirSync(indexDir).length,
    sidecars.length,
    'a reconfigured folder wrote a sidecar into the old one'
  )
})

test('a warm filed through a folder alias answers the query that walks the real folder', async (t) => {
  // The listing a launch warms from may name the session folder by a path that
  // walks to the real one without being it: an 8.3 temp name on a CI runner, a
  // junction, a mapped drive. A search files a file under the folder it
  // enumerated — that folder's real path — so the warm has to file it there
  // too. Keying by the walked path made the warm count every conversation as
  // read and left the first query to read all of them again (108 of 108 on the
  // runner, and every one of them a hit that never landed).
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-search-warm-alias-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/warm-alias'))
  const indexDir = path.join(parent, 'index')
  mkdirSync(workspace, { recursive: true })
  const alias = path.join(parent, 'sessions-alias')
  symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const write = (name: string): string => {
    const file = path.join(workspace, name)
    const records = [
      JSON.stringify({ type: 'session', version: 3, id: name, cwd: 'C:/warm-alias' }),
      JSON.stringify({ type: 'message', id: 'u-' + name, parentId: null, timestamp: 1,
        message: { role: 'user', content: 'question through the alias' } }),
      JSON.stringify({ type: 'message', id: 'a-' + name, parentId: 'u-' + name, timestamp: 2,
        message: { role: 'assistant', content: [{ type: 'text', text: 'a short answer' }] } })
    ]
    writeFileSync(file, records.join(String.fromCharCode(10)) + String.fromCharCode(10))
    // The path the launch's listing hands the warm: an alias of the real folder.
    return path.join(alias, path.relative(root, file))
  }
  // Under the sidecar threshold, so these are kept as text rather than indexed.
  const files = ['one', 'two', 'three'].map((name) => write(`${name}.jsonl`))
  t.after(() => {
    configureSessionSearchIndex(null)
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  })
  clearSessionCache()
  configureSessionSearchIndex(indexDir)
  const metas = files.map((file, index) => ({ file, updatedAt: 3000 - index }))
  await withEventLoopHeld(() => warmRemainingSessionSearchIndexes(metas, [alias]))
  assert.equal(
    getSessionSearchTextCacheStats().warmed,
    files.length,
    'the warm did not read every conversation as text'
  )
  const readsBefore = getSessionSearchTextCacheStats().reads
  const hits = await searchSessions('question through the alias', 10, { sessionRoots: [root] })
  assert.equal(
    getSessionSearchTextCacheStats().reads - readsBefore,
    0,
    'the warm filed its text where the query that walks the real folder never looks'
  )
  assert.equal(hits.length, files.length)
})

test('a launch warm keeps a small conversation as text, and its first query reads nothing', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-search-warm-text-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/warm-text'))
  const indexDir = path.join(parent, 'index')
  mkdirSync(workspace, { recursive: true })
  // ~96 KB: under the sidecar threshold, so nothing is written for it, and it is
  // exactly the shape the real library's small conversations have.
  const bulk = 'The parser keeps the parsed result in a cache. '.repeat(2_000)
  const write = (name: string): string => {
    const file = path.join(workspace, name)
    const records = [
      JSON.stringify({ type: 'session', version: 3, id: name, cwd: 'C:/warm-text' }),
      JSON.stringify({ type: 'message', id: 'u-' + name, parentId: null, timestamp: 1,
        message: { role: 'user', content: `question about ${name} and the text warm` } }),
      JSON.stringify({ type: 'message', id: 't-' + name, parentId: 'u-' + name, timestamp: 2,
        message: { role: 'toolResult', toolCallId: 'call-' + name, toolName: 'read',
          content: [{ type: 'text', text: bulk }] } })
    ]
    writeFileSync(file, records.join(String.fromCharCode(10)) + String.fromCharCode(10))
    return file
  }
  const files = ['alpha', 'beta', 'gamma'].map((name) => write(`${name}.jsonl`))
  t.after(() => {
    configureSessionSearchIndex(null)
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  })

  // What the direct scan answers, before any sidecar or kept text exists.
  clearSessionCache()
  configureSessionSearchIndex(null)
  const direct = await searchSessions('question about alpha', 10, { sessionRoots: [root] })
  assert.equal(direct.length, 1)

  clearSessionCache()
  configureSessionSearchIndex(indexDir)
  const warmedBefore = getSessionSearchTextCacheStats().warmed
  await warmSessionSearchIndexes(
    files.map((file, index) => ({ file, updatedAt: 4000 - index })),
    [root]
  )
  // A small conversation costs no sidecar...
  assert.equal(
    (existsSync(indexDir) ? readdirSync(indexDir) : []).filter((name) => name.endsWith('.json')).length,
    0,
    'the warm wrote a sidecar for a conversation under the threshold'
  )
  // ...but its text is kept, so the first query parses none of them.
  assert.equal(getSessionSearchTextCacheStats().warmed - warmedBefore, files.length)
  const readsBefore = getSessionSearchTextCacheStats().reads
  const hits = await searchSessions('question about alpha', 10, { sessionRoots: [root] })
  assert.equal(
    getSessionSearchTextCacheStats().reads - readsBefore,
    0,
    'the first query after the warm parsed a conversation it had already kept'
  )
  assert.deepEqual(
    hits.map((hit) => path.basename(hit.file)),
    direct.map((hit) => path.basename(hit.file))
  )
})

test('an append that cannot be trusted is read again instead of believed', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-append-untrusted-'))
  const file = path.join(root, 'untrusted.jsonl')
  const message = (id: string, parentId: string | null, role: string, content: string): string =>
    JSON.stringify({
      type: 'message',
      id,
      parentId,
      timestamp: new Date().toISOString(),
      message: { role, content }
    })
  const write = (extra: string): void => {
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'untrusted', cwd: 'C:/proj' }),
        message('u-1', null, 'user', 'the first question'),
        message('a-1', 'u-1', 'assistant', 'the first answer')
      ].join('\n') + '\n' + extra,
      'utf8'
    )
  }

  try {
    clearSessionCache()
    write('')
    assert.equal((await getSessionMeta(file, root, root, true))?.messageCount, 2)
    assert.equal((await readSessionConversation(file)).messages.length, 2)
    const before = getSessionMetaCacheStats()

    // A record that is not JSON cannot be read, so the file is read again
    // rather than believed.
    write('{ this is not a record\n' + message('u-2', 'a-1', 'user', 'the second question') + '\n')
    const afterCorrupt = await getSessionMeta(file, root, root, true)
    assert.equal(afterCorrupt?.messageCount, 3, 'the unreadable record is skipped, the rest is counted')
    assert.ok(
      getSessionMetaCacheStats().scans > before.scans,
      'a record that cannot be read ends the fast path'
    )
    const projected = await readSessionConversation(file)
    assert.equal(projected.messages.length, 3, 'the unreadable record is not in the projection')

    // A file that was replaced by another one is a different conversation,
    // whatever its name.
    clearSessionCache()
    write(message('u-9', null, 'user', 'a different conversation') + '\n')
    const replaced = await getSessionMeta(file, root, root, true)
    assert.equal(replaced?.messageCount, 1, 'the replaced file is read as it is')
    assert.equal(replaced?.id, 'untrusted')
  } finally {
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a conversation read extends with the records Pi appended', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-conversation-append-'))
  const file = path.join(root, 'appended.jsonl')
  const message = (id: string, parentId: string | null, role: string, content: string): string =>
    JSON.stringify({
      type: 'message',
      id,
      parentId,
      timestamp: new Date().toISOString(),
      message: { role, content }
    })
  writeFileSync(
    file,
    [
      JSON.stringify({ type: 'session', version: 3, id: 'appended', cwd: 'C:/proj' }),
      message('u-1', null, 'user', 'the first question'),
      message('a-1', 'u-1', 'assistant', 'the first answer')
    ].join('\n') + '\n',
    'utf8'
  )

  try {
    clearSessionCache()
    const first = await readSessionConversation(file)
    assert.equal(first.messages.length, 2, 'the first read projects the branch')
    const afterFirst = getSessionConversationCacheStats()
    assert.equal(afterFirst.reads, 1, 'the first read read the file')

    // Pi appends a turn: the same branch, one more message.
    appendFileSync(file, message('u-2', 'a-1', 'user', 'the second question') + '\n', 'utf8')
    const second = await readSessionConversation(file)
    assert.equal(second.messages.length, 3, 'the appended message extends the projection')
    assert.equal(second.messages[2]?.content, 'the second question')
    const afterAppend = getSessionConversationCacheStats()
    assert.equal(afterAppend.appends, afterFirst.appends + 1, 'the appended record took the append path')
    assert.equal(afterAppend.reads, afterFirst.reads, 'the file was not read again')

    // A fork hangs its first record on an older entry: the branch changes,
    // so the projection has to come from the file again.
    appendFileSync(file, message('u-3', 'u-1', 'user', 'a forked question') + '\n', 'utf8')
    const forked = await readSessionConversation(file)
    assert.equal(forked.messages.length, 2, 'the fork is the branch now')
    assert.equal(forked.messages[1]?.content, 'a forked question')
    const afterFork = getSessionConversationCacheStats()
    assert.equal(afterFork.reads, afterAppend.reads + 1, 'a fork reads the file again')
  } finally {
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a conversation extends through the bookkeeping records Pi writes between turns', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-conversation-bookkeeping-'))
  const file = path.join(root, 'bookkeeping.jsonl')
  const message = (id: string, parentId: string | null, role: string, content: unknown): string =>
    JSON.stringify({
      type: 'message',
      id,
      parentId,
      timestamp: new Date().toISOString(),
      message: { role, content }
    })
  const custom = (id: string, parentId: string, customType: string, data?: unknown): string =>
    JSON.stringify({
      type: 'custom',
      id,
      parentId,
      timestamp: new Date().toISOString(),
      customType,
      ...(data === undefined ? {} : { data })
    })
  // The assistant read a file, so the external-context classification starts
  // unchecked: a checked mark is what turns it on.
  writeFileSync(
    file,
    [
      JSON.stringify({ type: 'session', version: 3, id: 'bookkeeping', cwd: 'C:/proj' }),
      message('u-1', null, 'user', 'the first question'),
      message('a-1', 'u-1', 'assistant', [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: {} }])
    ].join('\n') + '\n',
    'utf8'
  )

  try {
    clearSessionCache()
    const first = await readSessionConversation(file)
    assert.equal(first.messages.length, 2)
    assert.equal(first.contextChecked, false, 'a local tool call needs a classification')
    const afterFirst = getSessionConversationCacheStats()

    // A mode status continues the branch without touching a message: the
    // projection is extended, and the reading follows the newest status.
    appendFileSync(
      file,
      custom('mode-1', 'a-1', TASK_MODE_STATUS_KEY, {
        mode: 'goal',
        goal: { text: 'Ship the release', status: 'active' }
      }) + '\n',
      'utf8'
    )
    const withMode = await readSessionConversation(file)
    assert.equal(withMode.messages.length, 2, 'a mode status adds no message')
    assert.equal(withMode.taskMode?.mode, 'goal')
    assert.equal(withMode.taskMode?.goal?.text, 'Ship the release')
    const afterMode = getSessionConversationCacheStats()
    assert.equal(afterMode.appends, afterFirst.appends + 1, 'the mode status took the append path')
    assert.equal(afterMode.reads, afterFirst.reads, 'the status did not read the file again')

    // The classification is written after the last message, and it is what the
    // next read has to report.
    appendFileSync(
      file,
      custom('check-1', 'mode-1', EXTERNAL_CONTEXT_CHECKED_ENTRY, {
        version: EXTERNAL_CONTEXT_CLASSIFICATION_VERSION
      }) + '\n',
      'utf8'
    )
    const classified = await readSessionConversation(file)
    assert.equal(classified.contextChecked, true, 'a checked mark after the last message settles the reading')
    const afterClassified = getSessionConversationCacheStats()
    assert.equal(afterClassified.appends, afterMode.appends + 1)
    assert.equal(afterClassified.reads, afterMode.reads)

    // A side-chat reference has rules about the turn that follows it, so that
    // record still reads the file again.
    appendFileSync(
      file,
      custom('ref-1', 'check-1', SIDE_CHAT_TURN_META_ENTRY_TYPE, { references: [] }) + '\n',
      'utf8'
    )
    await readSessionConversation(file)
    const afterReference = getSessionConversationCacheStats()
    assert.equal(afterReference.reads, afterClassified.reads + 1, 'a side-chat reference re-reads the file')

    // An unclassifiable mark is cumulative: a checked mark after it cannot turn
    // the reading back on.
    appendFileSync(
      file,
      custom('unknown-1', 'ref-1', EXTERNAL_CONTEXT_UNKNOWN_ENTRY) + '\n' +
        custom('check-2', 'unknown-1', EXTERNAL_CONTEXT_CHECKED_ENTRY, {
          version: EXTERNAL_CONTEXT_CLASSIFICATION_VERSION
        }) + '\n',
      'utf8'
    )
    const unknown = await readSessionConversation(file)
    assert.equal(unknown.contextChecked, false, 'an unknown mark outranks a later checked mark')
    const afterUnknown = getSessionConversationCacheStats()
    assert.equal(afterUnknown.appends, afterReference.appends + 1, 'the classification records took the append path')
    appendFileSync(file, message('u-2', 'check-2', 'user', 'the next question') + '\n', 'utf8')
    const continued = await readSessionConversation(file)
    assert.equal(continued.messages.length, 3)
    assert.equal(continued.contextChecked, false, 'the unknown mark stays with the branch')
    assert.equal(
      getSessionConversationCacheStats().appends,
      afterUnknown.appends + 1,
      'a later message still extends the projection'
    )
  } finally {
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('session metadata extends with the records Pi appended, and a fork falls back to a full scan', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-session-append-'))
  const folder = path.join(root, '--C--proj--')
  mkdirSync(folder)
  const file = path.join(folder, 'appended.jsonl')
  const message = (id: string, parentId: string | null, role: string, content: string): string =>
    JSON.stringify({
      type: 'message',
      id,
      parentId,
      timestamp: new Date().toISOString(),
      message: { role, content }
    })
  writeFileSync(
    file,
    [
      JSON.stringify({ type: 'session', version: 3, id: 'appended', cwd: 'C:/proj' }),
      message('u-1', null, 'user', 'the first question'),
      message('a-1', 'u-1', 'assistant', 'the first answer')
    ].join('\n') + '\n',
    'utf8'
  )

  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  try {
    clearSessionCache()
    const first = await getSessionMeta(file, root, root, true)
    assert.equal(first?.messageCount, 2, 'the first scan counts the branch')
    const afterFirst = getSessionMetaCacheStats()
    assert.equal(afterFirst.scans, 1, 'the first read scanned the file')

    // Pi appends a turn: the same branch, two more records.
    appendFileSync(
      file,
      message('u-2', 'a-1', 'user', 'the second question') + '\n' +
        message('a-2', 'u-2', 'assistant', 'the second answer') + '\n',
      'utf8'
    )
    const second = await getSessionMeta(file, root, root, true)
    assert.equal(second?.messageCount, 4, 'the appended records extend the count')
    assert.equal(second?.preview, 'the first question', 'the first prompt is still the preview')
    assert.equal(second?.id, 'appended')
    const afterAppend = getSessionMetaCacheStats()
    assert.equal(afterAppend.appends, afterFirst.appends + 1, 'the appended records took the append path')
    assert.equal(afterAppend.scans, afterFirst.scans, 'the file was not read again')

    // A fork hangs its first record on an older entry: the branch changes,
    // so the count has to come from the file again.
    appendFileSync(
      file,
      message('u-3', 'u-1', 'user', 'a forked question') + '\n' +
        message('a-3', 'u-3', 'assistant', 'a forked answer') + '\n',
      'utf8'
    )
    const forked = await getSessionMeta(file, root, root, true)
    assert.equal(forked?.messageCount, 3, 'the fork is the branch now')
    const afterFork = getSessionMetaCacheStats()
    assert.equal(afterFork.scans, afterAppend.scans + 1, 'a fork reads the file again')
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('session metadata extends through the bookkeeping records between messages', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-session-append-bookkeeping-'))
  const folder = path.join(root, '--C--proj--')
  mkdirSync(folder)
  const file = path.join(folder, 'bookkeeping.jsonl')
  const message = (id: string, parentId: string | null, role: string, content: string): string =>
    JSON.stringify({
      type: 'message',
      id,
      parentId,
      timestamp: new Date().toISOString(),
      message: { role, content }
    })
  writeFileSync(
    file,
    [
      JSON.stringify({ type: 'session', version: 3, id: 'bookkeeping', cwd: 'C:/proj' }),
      message('u-1', null, 'user', 'the first question'),
      message('a-1', 'u-1', 'assistant', 'the first answer')
    ].join('\n') + '\n',
    'utf8'
  )

  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  try {
    clearSessionCache()
    const first = await getSessionMeta(file, root, root, true)
    assert.equal(first?.messageCount, 2)
    const afterFirst = getSessionMetaCacheStats()

    // Pi writes a status between turns. The record continues the chain and is
    // not counted, so the next message still extends the count instead of
    // sending the scan back to the file.
    appendFileSync(
      file,
      JSON.stringify({
        type: 'custom',
        id: 'status-1',
        parentId: 'a-1',
        timestamp: new Date().toISOString(),
        customType: TASK_MODE_STATUS_KEY,
        data: { mode: 'default' }
      }) + '\n' +
        message('u-2', 'status-1', 'user', 'the second question') + '\n',
      'utf8'
    )
    const second = await getSessionMeta(file, root, root, true)
    assert.equal(second?.messageCount, 3, 'the status is not a message and the question is counted')
    const afterAppend = getSessionMetaCacheStats()
    assert.equal(afterAppend.appends, afterFirst.appends + 1, 'the status advanced the chain')
    assert.equal(afterAppend.scans, afterFirst.scans, 'the status did not send the scan back to the file')
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('searchSessions: the kept text answers the next query without reading the file again', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-search-kept-text-'))
  const folder = path.join(root, '--C--proj--')
  mkdirSync(folder)
  const file = path.join(folder, 'kept.jsonl')
  const message = (id: string, text: string): string =>
    JSON.stringify({
      type: 'message',
      id,
      parentId: null,
      message: { role: 'user', content: text, timestamp: 100 }
    })
  writeFileSync(
    file,
    [
      JSON.stringify({ type: 'session', version: 3, id: 'kept', cwd: 'C:/proj' }),
      message('kept-1', 'the cachemark sits in this prompt')
    ].join('\n') + '\n',
    'utf8'
  )

  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  try {
    const first = await searchSessions('cachemark', 10)
    assert.equal(first.length, 1, 'the first query finds the message')
    assert.equal(first[0]?.sessionId, 'kept')
    assert.equal(first[0]?.messageIndex, 1)
    const afterFirst = getSessionSearchTextCacheStats()
    assert.equal(afterFirst.entries, 1, 'the conversation is kept for the next query')
    assert.ok(afterFirst.estimatedBytes > 0, 'the kept text is counted')

    const second = await searchSessions('cachemark', 10)
    assert.equal(second.length, 1, 'the second query finds the same message')
    assert.equal(second[0]?.snippet, first[0]?.snippet)
    assert.equal(second[0]?.messageIndex, first[0]?.messageIndex)
    assert.equal(
      getSessionSearchTextCacheStats().reads,
      afterFirst.reads,
      'the second query answered from the kept text instead of reading the file'
    )
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('searchSessions: a conversation that changed is read again', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-search-kept-changed-'))
  const folder = path.join(root, '--C--proj--')
  mkdirSync(folder)
  const file = path.join(folder, 'grew.jsonl')
  const message = (id: string, text: string): string =>
    JSON.stringify({
      type: 'message',
      id,
      parentId: null,
      message: { role: 'user', content: text, timestamp: 100 }
    })
  writeFileSync(
    file,
    [
      JSON.stringify({ type: 'session', version: 3, id: 'grew', cwd: 'C:/proj' }),
      message('grew-1', 'the first prompt')
    ].join('\n') + '\n',
    'utf8'
  )

  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  try {
    assert.equal((await searchSessions('first prompt', 10)).length, 1)
    const reads = getSessionSearchTextCacheStats().reads

    // The conversation grew: the kept text belongs to the file as it was, so
    // the file is read again and the new message is found.
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'grew', cwd: 'C:/proj' }),
        message('grew-1', 'the first prompt'),
        message('grew-2', 'a second prompt with another mark')
      ].join('\n') + '\n',
      'utf8'
    )
    const grown = await searchSessions('another mark', 10)
    assert.equal(grown.length, 1, 'the message appended after the kept text is found')
    assert.equal(grown[0]?.messageIndex, 2)
    assert.equal(getSessionSearchTextCacheStats().reads, reads + 1, 'the changed conversation was read again')
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('searchSessions: clearing the session cache drops the kept text', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-search-kept-cleared-'))
  const folder = path.join(root, '--C--proj--')
  mkdirSync(folder)
  const file = path.join(folder, 'cleared.jsonl')
  writeFileSync(
    file,
    [
      JSON.stringify({ type: 'session', version: 3, id: 'cleared', cwd: 'C:/proj' }),
      JSON.stringify({
        type: 'message',
        id: 'cleared-1',
        parentId: null,
        message: { role: 'user', content: 'a mark to keep', timestamp: 100 }
      })
    ].join('\n') + '\n',
    'utf8'
  )

  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  try {
    assert.equal((await searchSessions('mark to keep', 10)).length, 1)
    assert.equal(getSessionSearchTextCacheStats().entries, 1)
    // A removed conversation must not leave its text behind.
    invalidateSessionCache(file)
    assert.equal(getSessionSearchTextCacheStats().entries, 0, 'the removed conversation left no text behind')
    clearSessionCache()
    assert.equal(getSessionSearchTextCacheStats().entries, 0, 'the kept text goes with the cache')
    assert.equal(getSessionSearchTextCacheStats().reads, 0)
  } finally {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('searchSessions searches past the newest 240 conversations when its byte budget allows', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-search-many-sessions-'))
  const folder = path.join(root, '--C--proj--')
  mkdirSync(folder)
  const target = path.join(folder, 'oldest-match.jsonl')
  configureSessionSearchIndex(null)
  try {
    for (let index = 0; index <= 240; index += 1) {
      const file = index === 0 ? target : path.join(folder, `recent-${index}.jsonl`)
      const content = index === 0 ? 'oldestmatch' : `recent conversation ${index}`
      writeFileSync(file, [
        JSON.stringify({ type: 'session', version: 3, id: `search-${index}`, cwd: 'C:/proj' }),
        JSON.stringify({
          type: 'message', id: `user-${index}`, parentId: null,
          message: { role: 'user', content, timestamp: index }
        })
      ].join('\n') + '\n', 'utf8')
      const modified = new Date(Date.UTC(2024, 0, 1) + index * 1000)
      utimesSync(file, modified, modified)
    }

    const hits = await searchSessions('oldestmatch', 1, { sessionRoots: [root] })
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.file, target)
  } finally {
    configureSessionSearchIndex(null)
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('searchSessions: a concurrent append waits for the current index version', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-search-index-concurrent-append-'))
  const indexDir = path.join(root, 'index')
  const folder = path.join(root, '--C--proj--')
  mkdirSync(folder)
  const file = path.join(folder, 'concurrent-append.jsonl')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  configureSessionSearchIndex(indexDir)
  let initialSearch: Promise<Awaited<ReturnType<typeof searchSessions>>> | undefined
  try {
    const message = (id: string, parentId: string | null, content: string): string => JSON.stringify({
      type: 'message',
      id,
      parentId,
      message: { role: 'user', content, timestamp: 1 }
    })
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'concurrent-append', cwd: 'C:/proj' }),
        JSON.stringify({
          type: 'message',
          id: 'large-tool-result',
          parentId: null,
          message: { role: 'toolResult', content: 'x'.repeat(48 * 1024 * 1024), timestamp: 1 }
        }),
        message('first-user', 'large-tool-result', 'firstmarker')
      ].join('\n') + '\n',
      'utf8'
    )

    initialSearch = searchSessions('firstmarker', 10)
    let initialFinished = false
    void initialSearch.then(() => { initialFinished = true }, () => { initialFinished = true })
    const waitDeadline = Date.now() + 5_000
    while (
      getSessionSearchIndexCacheStats().inFlight === 0 &&
      !initialFinished &&
      Date.now() < waitDeadline
    ) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    assert.ok(getSessionSearchIndexCacheStats().inFlight > 0, 'the first query is still building its index')

    writeFileSync(file, `${message('appended-user', 'first-user', 'appendmarker')}\n`, {
      flag: 'a',
      encoding: 'utf8'
    })
    const appendedHits = await searchSessions('appendmarker', 10)
    assert.equal(appendedHits.length, 1)
    assert.equal(appendedHits[0]?.messageIndex, 2)
    assert.equal(appendedHits[0]?.snippet.includes('appendmarker'), true)
    assert.equal((await initialSearch)[0]?.snippet.includes('firstmarker'), true)
  } finally {
    await initialSearch?.catch(() => [])
    configureSessionSearchIndex(null)
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

for (const operation of ['delete', 'replace'] as const) {
  test(`searchSessions drops a hit when its source is removed during an index build (${operation})`, async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'pi-search-index-removed-'))
    const root = path.join(parent, 'sessions')
    mkdirSync(root)
    const file = path.join(root, 'first.jsonl')
    const kept = path.join(root, 'kept.jsonl')
    const message = (role: string, content: string) => JSON.stringify({
      type: 'message', message: { role, content, timestamp: 1 }
    })
    writeFileSync(file, `${message('user', 'sharedmarker in the old conversation')}\n${message('toolResult', 'x'.repeat(9 * 1024 * 1024))}\n`)
    writeFileSync(kept, `${message('user', 'sharedmarker in another conversation')}\n`)
    const earlier = new Date(Date.now() - 60_000)
    utimesSync(kept, earlier, earlier)
    configureSessionSearchIndex(path.join(parent, 'indexes'))

    const searching = searchSessions('sharedmarker', operation === 'delete' ? 1 : 10, { sessionRoots: [root] })
    try {
      const deadline = Date.now() + 5_000
      while (getSessionSearchIndexCacheStats().inFlight === 0 && Date.now() < deadline) {
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      assert.ok(getSessionSearchIndexCacheStats().inFlight > 0, 'the old file is already open for indexing')
      renameSync(file, path.join(parent, 'detached.jsonl'))
      if (operation === 'replace') {
        writeFileSync(file, `${message('user', 'replacementmarker in the new conversation')}\n`)
      } else {
        await forgetSessionSearchIndex(file)
      }

      assert.deepEqual((await searching).map(hit => hit.file), [kept])
      if (operation === 'replace') {
        assert.deepEqual((await searchSessions('replacementmarker', 10, { sessionRoots: [root] })).map(hit => hit.file), [file])
      }
    } finally {
      await searching.catch(() => {})
      configureSessionSearchIndex(null)
      rmSync(parent, { recursive: true, force: true })
    }
  })
}

test('searchSessions: an append completes a record cut by the previous index read', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-search-index-partial-'))
  const indexDir = path.join(root, 'index')
  const folder = path.join(root, '--C--proj--')
  mkdirSync(folder)
  const file = path.join(folder, 'partial-record.jsonl')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  configureSessionSearchIndex(indexDir)
  try {
    const filler = 'x'.repeat(9 * 1024 * 1024)
    const incomplete =
      '{"type":"message","id":"partial-user","parentId":"stable-user",' +
      `"message":{"role":"user","content":"partialmarker${'x'.repeat(64 * 1024)}`
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'partial-search', cwd: 'C:/proj' }),
        JSON.stringify({
          type: 'message',
          id: 'tool-1',
          parentId: null,
          message: { role: 'toolResult', content: filler, timestamp: 1 }
        }),
        JSON.stringify({
          type: 'message',
          id: 'stable-user',
          parentId: 'tool-1',
          message: { role: 'user', content: 'stablemarker', timestamp: 2 }
        }),
        incomplete
      ].join('\n'),
      'utf8'
    )
    assert.deepEqual(await searchSessions('partialmarker', 10), [])

    // The incomplete tail is deliberately larger than this query's work
    // budget. A persisted index must still serve the earlier complete hit.
    clearSessionCache()
    const reused = await searchSessions('stablemarker', 10, { budgetBytes: 20_000 })
    assert.equal(reused.length, 1)
    assert.equal(reused[0]?.snippet.includes('stablemarker'), true)

    writeFileSync(file, '","timestamp":2}}\n', { flag: 'a', encoding: 'utf8' })
    const hits = await searchSessions('partialmarker', 10)
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.sessionId, 'partial-search')
    assert.equal(hits[0]?.messageIndex, 2)
  } finally {
    configureSessionSearchIndex(null)
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('searchSessions rebuilds an index when a same-size session path is replaced', async () => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-search-index-replaced-'))
  const root = path.join(parent, 'sessions')
  const indexDir = path.join(parent, 'index')
  const folder = path.join(root, '--C--proj--')
  mkdirSync(folder, { recursive: true })
  const file = path.join(folder, 'chat.jsonl')
  const moved = path.join(parent, 'original.jsonl')
  const makeSession = (marker: string) => [
    JSON.stringify({ type: 'session', version: 3, id: 'replaced-search', cwd: 'C:/proj' }),
    JSON.stringify({
      type: 'message',
      id: 'large-user-message',
      parentId: null,
      message: { role: 'user', content: `${'x'.repeat(9 * 1024 * 1024)}${marker}`, timestamp: 1 }
    })
  ].join('\n') + '\n'
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  configureSessionSearchIndex(indexDir)
  try {
    writeFileSync(file, makeSession('oldmarker'), 'utf8')
    const replacementTime = new Date(1_700_000_000_000)
    utimesSync(file, replacementTime, replacementTime)
    const originalStats = statSync(file)
    assert.equal((await searchSessions('oldmarker', 10)).length, 1)

    renameSync(file, moved)
    writeFileSync(file, makeSession('newmarker'), 'utf8')
    utimesSync(file, originalStats.atime, originalStats.mtime)
    assert.equal(statSync(file).size, originalStats.size)
    assert.equal(statSync(file).mtimeMs, originalStats.mtimeMs)

    assert.deepEqual(await searchSessions('oldmarker', 10), [])
    assert.equal((await searchSessions('newmarker', 10)).length, 1)
  } finally {
    configureSessionSearchIndex(null)
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  }
})

for (const cold of [false, true]) {
  test(`searchSessions rebuilds ${cold ? 'a persisted' : 'an in-memory'} index after Pi migrates its file in place`, async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'pi-search-v1-migration-'))
    const root = path.join(parent, 'sessions')
    const indexDir = path.join(parent, 'indexes')
    mkdirSync(root)
    const file = path.join(root, 'legacy.jsonl')
    const workspace = { sessionRoots: [root] }
    const records = [
      { type: 'session', version: 1, id: 'legacy', timestamp: '2020-01-01T00:00:00.000Z', cwd: root },
      { type: 'message', message: { role: 'toolResult', content: 'x'.repeat(9 * 1024 * 1024), timestamp: 1 } },
      ...Array.from({ length: 64 }, (_, i) => ({
        type: 'message', message: { role: 'user', content: `Legacy text ${i + 1}`, timestamp: 2 + i }
      }))
    ]
    configureSessionSearchIndex(indexDir)
    try {
      writeFileSync(file, records.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
      assert.equal((await searchSessions('Legacy text 64', 10, workspace))[0]?.messageIndex, 64)
      const original = statSync(file)
      if (cold) {
        assert.ok(readdirSync(indexDir).some((entry) => entry.endsWith('.json')))
        clearSessionCache()
      }

      execFileSync(process.execPath, ['--input-type=module', '-e', `
        import { SessionManager } from './node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js'
        const session = SessionManager.open(process.argv[1])
        session.appendMessage({ role: 'user', content: 'after migration marker', timestamp: 1000 })
      `, file], { timeout: 10_000 })
      const migrated = statSync(file)
      assert.equal(migrated.ino, original.ino)
      assert.ok(migrated.size > original.size)

      const hits = await searchSessions('after migration marker', 10, workspace)
      assert.equal(hits.length, 1)
      assert.equal(hits[0]?.messageIndex, 65)

      const appended = { type: 'message', id: 'follow-up', message: { role: 'user', content: 'normal append marker' } }
      writeFileSync(file, JSON.stringify(appended) + '\n', { flag: 'a' })
      const appendedHits = await searchSessions('normal append marker', 10, { ...workspace, budgetBytes: 8192 })
      assert.equal(appendedHits[0]?.messageIndex, 66, 'a normal append can reuse the index within a small budget')
    } finally {
      configureSessionSearchIndex(null)
      rmSync(parent, { recursive: true, force: true })
    }
  })
}

test('searchSessions: oversized sidecars stay out of the per-query work budget', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-search-index-sidecar-limit-'))
  const indexDir = path.join(root, 'index')
  const folder = path.join(root, '--C--proj--')
  mkdirSync(folder)
  const file = path.join(folder, 'sidecar-budget.jsonl')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  configureSessionSearchIndex(indexDir)
  try {
    const content = `${'x'.repeat(12 * 1024 * 1024)} sidecarmark`
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'sidecar-budget', cwd: 'C:/proj' }),
        JSON.stringify({
          type: 'message',
          id: 'large-user-message',
          parentId: null,
          message: { role: 'user', content, timestamp: 1 }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    const initial = await searchSessions('sidecarmark', 10)
    assert.equal(initial.length, 1)
    const indexPath = path.join(indexDir, readdirSync(indexDir)[0]!)
    const normalIndexSize = statSync(indexPath).size
    assert.ok(normalIndexSize > 20 * 1024 * 1024)
    assert.ok(normalIndexSize <= 64 * 1024 * 1024)

    clearSessionCache()
    const appended = JSON.stringify({
      type: 'session_info',
      id: 'name-1',
      parentId: 'large-user-message',
      name: 'Budgeted session'
    }) + '\n'
    writeFileSync(file, appended, { flag: 'a', encoding: 'utf8' })
    const appendBytes = Buffer.byteLength(appended)
    const budgeted = await searchSessions('sidecarmark', 10, {
      budgetBytes: normalIndexSize + Math.ceil(appendBytes / 2)
    })
    assert.deepEqual(budgeted, [], 'the sidecar and required source update share the work budget')
    assert.equal(statSync(indexPath).size, normalIndexSize)

    writeFileSync(indexPath, '')
    truncateSync(indexPath, 64 * 1024 * 1024 + 1)
    clearSessionCache()

    const limited = await searchSessions('sidecarmark', 10, { budgetBytes: 20_000 })
    assert.deepEqual(limited, [], 'the small budget only scans the bounded direct window')
    assert.equal(existsSync(indexPath), false, 'the oversized sidecar was discarded without loading it')

    const rebuilt = await searchSessions('sidecarmark', 10)
    assert.equal(rebuilt.length, 1)
    assert.equal(rebuilt[0]?.sessionId, 'sidecar-budget')
    assert.ok(statSync(indexPath).size <= 64 * 1024 * 1024)
  } finally {
    configureSessionSearchIndex(null)
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('searchSessions: a rewound session builds its index without rereading history for metadata', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-search-rewound-budget-'))
  const file = path.join(root, 'rewound.jsonl')
  configureSessionSearchIndex(path.join(root, 'index'))
  t.after(() => {
    configureSessionSearchIndex(null)
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  })
  const mib = 1024 * 1024
  const lines = [
    { type: 'session', id: 'rewound', cwd: root },
    { type: 'session_info', id: 'name', parentId: null, name: 'Rewound conversation' },
    { type: 'message', id: 'message', parentId: 'name', message: { role: 'user', content: 'rewindmarker' } },
    ...Array.from({ length: 9 }, (_, index) => ({
      type: 'custom', id: `padding-${index}`, parentId: 'message', data: 'x'.repeat(mib)
    })),
    { type: 'custom', id: 'rewind', parentId: 'missing-parent', customType: 'pi-desktop-rewind' }
  ]
  writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n')

  let sourceBytesRead = 0
  const sourceFile = realpathSync(file)
  const originalOpen = fsPromises.open
  const trackOpen = t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await originalOpen(...args)
    if (args[0] === sourceFile) {
      const read = handle.read.bind(handle)
      t.mock.method(handle, 'read', async (buffer: Buffer, offset: number, length: number, position: number) => {
        const result = await read(buffer, offset, length, position)
        sourceBytesRead += result.bytesRead
        return result
      })
    }
    return handle
  })
  syncBuiltinESMExports()
  const size = statSync(file).size
  try {
    const [hit] = await searchSessions('rewindmarker', 1, {
      sessionRoots: [root],
      budgetBytes: size + 3 * mib + 1024
    })
    assert.equal(hit?.cwd, root)
    assert.equal(hit?.name, 'Rewound conversation')
    assert.equal(sourceBytesRead, size, 'the index scan already read the session metadata')
  } finally {
    trackOpen.mock.restore()
    syncBuiltinESMExports()
  }
})

test('searchSessions: the index respects the work budget before build and during cached scans', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-search-index-budget-'))
  const indexDir = path.join(root, 'index')
  const folder = path.join(root, '--C--proj--')
  mkdirSync(folder)
  const file = path.join(folder, 'budgeted.jsonl')
  const content = `needle-start${'x'.repeat(9 * 1024 * 1024)}lateword`
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  configureSessionSearchIndex(indexDir)
  try {
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'budgeted', cwd: 'C:/proj' }),
        JSON.stringify({
          type: 'message',
          id: 'large-user-message',
          parentId: null,
          message: { role: 'user', content, timestamp: 1 }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    assert.ok(statSync(file).size > 8 * 1024 * 1024)

    const coldBudget = await searchSessions('lateword', 10, { budgetBytes: 20_000 })
    assert.deepEqual(coldBudget, [])
    assert.equal(existsSync(indexDir), false, 'a small budget must not trigger a full index build')

    const sourceBudget = await searchSessions('lateword', 10, {
      budgetBytes: statSync(file).size
    })
    assert.deepEqual(sourceBudget, [], 'the cold build needs work budget for both reading and matching')
    assert.equal(existsSync(indexDir), false, 'the source read alone would spend the whole budget')

    const built = await searchSessions('needle-start', 10)
    assert.equal(built.length, 1)
    assert.equal(built[0]?.sessionId, 'budgeted')

    const cachedBudget = await searchSessions('lateword', 10, { budgetBytes: 20_000 })
    assert.deepEqual(cachedBudget, [], 'cached text scanning stops at the remaining budget')
    const complete = await searchSessions('lateword', 10)
    assert.equal(complete.length, 1, 'the same indexed query finds the tail when budget permits')
  } finally {
    configureSessionSearchIndex(null)
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('search index cache stays within its estimated memory budget across sessions', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-search-index-cache-budget-'))
  const indexDir = path.join(root, 'index')
  const folder = path.join(root, '--C--proj--')
  mkdirSync(folder)
  const content = `cachemark${'x'.repeat(9 * 1024 * 1024)}`
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  configureSessionSearchIndex(indexDir)
  try {
    for (const id of ['first', 'second']) {
      const file = path.join(folder, `${id}.jsonl`)
      writeFileSync(
        file,
        [
          JSON.stringify({ type: 'session', version: 3, id, cwd: 'C:/proj' }),
          JSON.stringify({
            type: 'message',
            id: `${id}-user`,
            parentId: null,
            message: { role: 'user', content, timestamp: 1 }
          })
        ].join('\n') + '\n',
        'utf8'
      )
    }

    const hits = await searchSessions('cachemark', 10)
    assert.equal(hits.length, 2)
    const cache = getSessionSearchIndexCacheStats()
    assert.equal(cache.entries, 1, 'the byte cap evicts one of two individually cacheable indexes')
    assert.ok(cache.estimatedBytes <= 64 * 1024 * 1024)
  } finally {
    configureSessionSearchIndex(null)
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('persistent search indexes prune oldest sidecars to honor byte and file limits', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-search-index-prune-'))
  const indexDir = path.join(root, 'index')
  mkdirSync(indexDir)
  configureSessionSearchIndex(indexDir)
  try {
    for (const [name, content, year] of [
      ['old.json', '0123456789', 2020],
      ['middle.json', '01234567890123456789', 2021],
      ['new.json', '012345678901234567890123456789', 2022]
    ] as const) {
      const file = path.join(indexDir, name)
      writeFileSync(file, content)
      const timestamp = new Date(`${year}-01-01T00:00:00.000Z`)
      utimesSync(file, timestamp, timestamp)
    }

    const abandonedTemp = path.join(indexDir, 'abandoned.json.1234.tmp')
    writeFileSync(abandonedTemp, '12345')
    const abandonedAt = new Date('2019-01-01T00:00:00.000Z')
    utimesSync(abandonedTemp, abandonedAt, abandonedAt)
    await pruneSessionSearchIndexFiles(62)
    assert.equal(existsSync(abandonedTemp), false, 'an orphaned write must count toward the disk cap')
    assert.deepEqual(readdirSync(indexDir).sort(), ['middle.json', 'new.json', 'old.json'])
    if (process.platform !== 'win32') {
      assert.equal(statSync(indexDir).mode & 0o777, 0o700)
      for (const name of readdirSync(indexDir)) {
        assert.equal(statSync(path.join(indexDir, name)).mode & 0o777, 0o600)
      }
    }

    await pruneSessionSearchIndexFiles(35)
    assert.deepEqual(readdirSync(indexDir), ['new.json'])

    for (let index = 0; index < 513; index += 1) {
      writeFileSync(path.join(indexDir, `index-${String(index).padStart(3, '0')}.json`), 'x')
    }
    await pruneSessionSearchIndexFiles(Number.MAX_SAFE_INTEGER)
    const remaining = readdirSync(indexDir).sort()
    assert.equal(remaining.length, 512)
    assert.equal(remaining.includes('index-000.json'), false)
  } finally {
    configureSessionSearchIndex(null)
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  }
})

function writeCacheTestSession(file: string, cwd: string, pairs: Array<[string, string]>): void {
  const lines = [JSON.stringify({ type: 'session', id: path.basename(file, '.jsonl'), version: 3, cwd })]
  let parentId: string | null = null
  let step = 0
  for (const [userText, assistantText] of pairs) {
    const userId = `u-${step}`
    const asstId = `a-${step}`
    lines.push(JSON.stringify({
      type: 'message',
      id: userId,
      parentId,
      message: { role: 'user', content: userText, timestamp: 1_000 + step * 2 }
    }))
    lines.push(JSON.stringify({
      type: 'message',
      id: asstId,
      parentId: userId,
      message: { role: 'assistant', content: assistantText, timestamp: 1_001 + step * 2 }
    }))
    parentId = asstId
    step += 1
  }
  writeFileSync(file, `${lines.join('\n')}\n`)
}

test('parseSession does not evict entries in the 12-slot sessionMessagesCache', async (t) => {
  clearSessionCache()
  const root = mkdtempSync(path.join(tmpdir(), 'pi-cache-decouple-'))
  t.after(() => {
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  })

  const files: string[] = []
  for (let i = 0; i < 16; i += 1) {
    const file = path.join(root, `session-${i}.jsonl`)
    writeCacheTestSession(file, root, [[`question ${i}`, `answer ${i}`]])
    files.push(file)
  }

  const warmRefs: unknown[] = []
  for (let i = 0; i < 12; i += 1) {
    warmRefs.push(await readSessionMessages(files[i]))
  }
  assert.strictEqual(await readSessionMessages(files[0]), warmRefs[0])

  // Scanning extra sessions for metadata must NOT populate/evict sessionMessagesCache
  for (let i = 12; i < 16; i += 1) {
    const meta = await parseSession(files[i])
    assert.ok(meta)
  }
  assert.strictEqual(
    await readSessionMessages(files[0]),
    warmRefs[0],
    'metadata-only parseSession scans must not thrash live sessionMessagesCache'
  )
})

test('getSessionMeta promotes cache hits in LRU order under its byte budget', async (t) => {
  clearSessionCache()
  // The real budget takes tens of thousands of conversations to fill, so a
  // small one lets a test watch a single eviction.
  const budget = 8 * 1024
  configureSessionMetaCache({ maxBytes: budget })
  const root = mkdtempSync(path.join(tmpdir(), 'pi-meta-lru-'))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  t.after(() => {
    configureSessionMetaCache({ maxBytes: null })
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  })

  const workspaceDir = path.join(root, encodeWorkspaceDir(root))
  mkdirSync(workspaceDir, { recursive: true })
  const files: string[] = []
  for (let i = 0; i <= 40; i += 1) {
    const file = path.join(workspaceDir, `meta-${i}.jsonl`)
    writeCacheTestSession(file, root, [[`q ${i}`, `a ${i}`]])
    files.push(file)
  }

  // Fill past the budget: what survives is the newest end of the walk.
  const metas: unknown[] = []
  for (let i = 0; i < 40; i += 1) {
    metas.push(await getSessionMeta(files[i], [root]))
  }
  const kept = getSessionCacheSize()
  assert.ok(kept >= 2 && kept < 40, `the budget must evict (kept ${kept} of 40)`)
  assert.ok(getSessionMetaCacheStats().bytes <= budget, 'and the cache stays inside it')

  // The oldest survivor is the one a listing would need first. Touching it
  // moves it to the most-recently-used end, so the next insertion evicts the
  // entry after it instead.
  const oldest = 40 - kept
  assert.strictEqual(await getSessionMeta(files[oldest], [root]), metas[oldest], 'the oldest survivor is cached')
  await getSessionMeta(files[40], [root])
  assert.strictEqual(
    await getSessionMeta(files[oldest], [root]),
    metas[oldest],
    'LRU-promoted entry must survive eviction'
  )
  assert.notStrictEqual(
    await getSessionMeta(files[oldest + 1], [root]),
    metas[oldest + 1],
    'untouched oldest entry must be evicted'
  )
})

test('readSessionHeadMessages reads first exchange on large files and reuses warm sessionMessagesCache', async (t) => {
  clearSessionCache()
  const root = mkdtempSync(path.join(tmpdir(), 'pi-head-msgs-'))
  t.after(() => {
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  })

  const file = path.join(root, 'multi-turn.jsonl')
  writeCacheTestSession(file, root, [
    ['First user prompt', 'First assistant response'],
    ['Second user prompt', `Second assistant response ${'x'.repeat(2_200_000)}`]
  ])

  const head = await readSessionHeadMessages(file)
  assert.equal(head.length, 2, 'large session stops reading after first user+assistant exchange')
  assert.equal(head[0].content, 'First user prompt')
  assert.equal(head[1].content, 'First assistant response')

  const full = await readSessionMessages(file)
  assert.equal(full.length, 4)
  assert.strictEqual(await readSessionHeadMessages(file), full, 'warm cache hit returns cached full thread')
})

test('getSessionMeta fast cache check still rejects an escaping directory link or external hardlink', async (t) => {
  clearSessionCache()
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-meta-cache-symlink-'))
  const root = path.join(parent, 'sessions')
  const wsDir = path.join(root, '--C--proj--')
  const file = path.join(wsDir, 's.jsonl')
  const outsideDir = path.join(parent, 'outside-dir')
  const outsideFile = path.join(outsideDir, 's.jsonl')
  t.after(() => {
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(wsDir, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  writeCacheTestSession(file, 'C:\\proj', [['hi', 'hello']])
  writeCacheTestSession(outsideFile, 'C:\\proj', [['secret', 'hidden']])

  const warm = await getSessionMeta(file, root)
  assert.equal(warm?.preview, 'hi')
  assert.strictEqual(await getSessionMeta(file, root), warm)

  // Replace the workspace session folder with a directory link/junction pointing outside root
  rmSync(wsDir, { recursive: true, force: true })
  try {
    symlinkSync(outsideDir, wsDir, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
      t.skip(`directory links are unavailable (${code})`)
      return
    }
    throw error
  }
  assert.equal(await getSessionMeta(file, root), null, 'cached file behind an escaping folder link must be rejected')
})

test('session hydration reads goals on the active branch through both the disk and cache paths', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-goal-hydration-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'goal.jsonl')
  const goal = {
    text: 'Verify the original fix\n  Include the integration test',
    status: 'blocked',
    summary: 'The test fixture is missing.'
  }
  const entries = [
    { type: 'session', version: 3, id: 'goal-hydration', cwd: root },
    { type: 'custom', id: 'g1', parentId: null, customType: 'pi-desktop-mode', data: { mode: 'goal', goal } },
    { type: 'custom', id: 'other', parentId: 'g1', customType: 'pi-desktop-mode', data: { mode: 'default' } },
    { type: 'message', id: 'u1', parentId: 'g1', message: { role: 'user', content: 'Verify the fix', timestamp: 1 } }
  ]
  const writeEntries = () => writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
  writeEntries()

  assert.deepEqual((await readSessionConversation(file)).taskMode, { mode: 'goal', goal })
  assert.deepEqual((await readSessionConversation(file)).taskMode, { mode: 'goal', goal })
  invalidateSessionCache(file)
  await parseSession(file, undefined, undefined, { cacheMessages: true })
  assert.deepEqual((await readSessionConversation(file)).taskMode, { mode: 'goal', goal })

  entries.push({
    type: 'custom', id: 'clear', parentId: 'u1', customType: 'pi-desktop-mode', data: { mode: 'default' }
  })
  writeEntries()
  assert.deepEqual((await readSessionConversation(file)).taskMode, { mode: 'default' })
})

test('readSessionConversation projects desktop-goal-continue custom_message without changing meta counts', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-goal-conv-'))
  const wsDir = path.join(root, 'ws-a')
  mkdirSync(wsDir, { recursive: true })
  const sessionFile = path.join(wsDir, 'goal.jsonl')
  const entries = [
    { type: 'session', version: 3, id: 's-goal', timestamp: '2026-01-01T00:00:00.000Z', cwd: 'E:/repo' },
    {
      type: 'message',
      id: 'm1',
      parentId: null,
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'Run goal' }], timestamp: 1767225601000 },
    },
    {
      type: 'message',
      id: 'm2',
      parentId: 'm1',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Round 1 done' }], timestamp: 1767225602000 },
    },
    {
      type: 'custom_message',
      id: 'c1',
      parentId: 'm2',
      timestamp: '2026-01-01T00:00:03.000Z',
      customType: 'desktop-goal-continue',
      content: 'Continue goal',
      display: false,
    },
    {
      type: 'message',
      id: 'm3',
      parentId: 'c1',
      timestamp: '2026-01-01T00:00:04.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Round 2 done' }], timestamp: 1767225604000 },
    },
  ]
  writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')

  try {
    const meta = await getSessionMeta(sessionFile, root)
    assert.ok(meta)
    assert.equal(meta.messageCount, 3)

    const conv = await readSessionConversation(sessionFile)
    assert.ok(conv)
    const roles = conv.messages.map((m) => m.role)
    assert.deepEqual(roles, ['user', 'assistant', 'custom', 'assistant'])
    const custom = conv.messages[2]
    assert.equal(custom.role, 'custom')
    if (custom.role !== 'custom') throw new Error('expected custom message')
    assert.equal(custom.customType, 'desktop-goal-continue')
    assert.equal(custom.entryId, 'c1')
    assert.equal(custom.timestamp, Date.parse('2026-01-01T00:00:03.000Z'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('getAggregatedUsage fast-paths large non-usage lines while preserving activity and token counts', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-usage-fastpath-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/usage-fastpath'))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  mkdirSync(workspace, { recursive: true })
  clearSessionCache()
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  t.after(() => {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  })

  const nowIso = new Date().toISOString()
  const nowMs = Date.now()
  const file = path.join(workspace, 'fastpath.jsonl')
  writeFileSync(
    file,
    [
      JSON.stringify({ type: 'session', version: 3, id: 'fastpath', cwd: 'C:/usage-fastpath' }),
      // Large non-usage line with top-level ISO timestamp
      JSON.stringify({
        type: 'message',
        id: 'tool-1',
        timestamp: nowIso,
        message: { role: 'toolResult', content: 'A'.repeat(16_384), timestamp: nowMs }
      }),
      // Large non-usage line with only trailing numeric message.timestamp
      JSON.stringify({
        type: 'message',
        id: 'user-1',
        message: { role: 'user', content: 'B'.repeat(8_192), timestamp: nowMs }
      }),
      // Assistant message with usage must still be fully parsed
      JSON.stringify({
        type: 'message',
        id: 'asst-1',
        timestamp: nowIso,
        message: {
          role: 'assistant',
          model: 'test/fast-model',
          content: 'done',
          usage: { input: 10, output: 20, totalTokens: 30, cost: { total: 0.05 } }
        }
      })
    ].join('\n') + '\n',
    'utf8'
  )

  const usage = await getAggregatedUsage(root)
  assert.equal(usage.today.conversationsCount, 1)
  assert.equal(usage.allTime.tokens.input, 10)
  assert.equal(usage.allTime.tokens.output, 20)
  assert.equal(usage.allTime.tokens.totalTokens, 30)
  assert.equal(usage.allTime.tokens.cost, 0.05)
  assert.equal(usage.byModel[0]?.model, 'test/fast-model')
})

test('a rename far from the end of a long session is still read', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-session-deep-name-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'deep.jsonl')
  const header = JSON.stringify({ type: 'session', version: 3, id: 'deep', cwd: dir, timestamp: new Date(1700000000000).toISOString() })
  // Pi appends a rename as the last record; this one sits about 2 MB before
  // EOF, outside the fixed 1 MB tail window the metadata reader used to read.
  writeFileSync(file, Buffer.concat([
    Buffer.from(header + '\n'),
    Buffer.from((' '.repeat(1024 * 1024) + '\n').repeat(22), 'utf8'),
    Buffer.from(JSON.stringify({ type: 'session_info', name: '深埋的标题' }) + '\n'),
    Buffer.from((' '.repeat(1024 * 1024) + '\n').repeat(2), 'utf8')
  ]))
  const stats = statSync(file)
  assert.ok(stats.size > 24 * 1024 * 1024, 'the fixture must take the large-session path')
  const meta = await parseLargeSessionMeta(file, stats.size, stats.mtimeMs)
  assert.equal(meta?.name, '深埋的标题')
})

test('a search hit carries the name Pi writes as the last record', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-search-last-name-'))
  const root = path.join(parent, 'sessions')
  const project = path.join(parent, 'project')
  const workspace = path.join(root, encodeWorkspaceDir(project))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  mkdirSync(project, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  clearSessionCache()
  t.after(() => {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  })
  writeFileSync(path.join(workspace, 'named.jsonl'), [
    JSON.stringify({ type: 'session', version: 3, id: 'named', cwd: project }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'find the zebra marker', timestamp: Date.now() } }),
    JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', timestamp: new Date().toISOString(), message: { role: 'assistant', model: 'test/model', usage: { input: 1, totalTokens: 1 } } }),
    JSON.stringify({ type: 'session_info', name: 'Zebra 讨论' })
  ].join('\n') + '\n')
  const hits = await searchSessions('zebra')
  assert.equal(hits.length, 1)
  // The scan breaks before the last record, so the hit used to show the first
  // prompt while the sidebar row showed this title.
  assert.equal(hits[0].name, 'Zebra 讨论')
})

test('aggregate usage includes Pi tool, summary and standalone charges without counting extra turns', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-billed-session-usage-'))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  t.after(() => {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  })
  const file = path.join(root, 'billed-session.jsonl')
  const timestamp = new Date().toISOString()
  const lines = (...records: object[]) => records.map(record => JSON.stringify({ timestamp, ...record })).join('\n') + '\n'
  writeFileSync(file, lines(
    { type: 'session', id: 'billed-session', cwd: 'C:/proj' },
    { type: 'message', message: {
      role: 'assistant', model: 'test/assistant', usage: { input: 8, output: 2, cost: { total: 0.25 } }
    } }
  ))
  assert.equal((await getAggregatedUsage(root)).allTime.tokens.totalTokens, 10)
  writeFileSync(file, lines(
    { type: 'message', message: { role: 'toolResult', usage: { input: 2, output: 3, cost: { total: 0.125 } } } },
    { type: 'compaction', summary: 'summary', usage: { input: 5, output: 1, cost: { total: 0.5 } } },
    { type: 'branch_summary', summary: 'branch', usage: { input: 6, output: 1, cost: { total: 0.25 } } },
    { type: 'usage', kind: 'cache_warm', model: 'test/cache', usage: { cacheRead: 8, cost: { total: 0.125 } } },
    { type: 'custom', customType: 'unrelated', usage: { input: 999, cost: { total: 99 } } }
  ), { flag: 'a' })

  const expectedTokens = { input: 21, output: 7, cacheRead: 8, cacheWrite: 0, totalTokens: 36, cost: 1.25 }
  for (const cache of ['warm', 'cold'] as const) {
    if (cache === 'cold') clearSessionCache()
    const usage = await getAggregatedUsage(root)
    assert.deepEqual(usage.allTime.tokens, expectedTokens)
    assert.deepEqual(usage.today.tokens, expectedTokens)
    assert.equal(usage.allTime.messageCount, 1)
    assert.equal(usage.recentDays.at(-1)?.messageCount, 1)
    assert.equal(usage.recentDays.at(-1)?.totalTokens, 36)
    assert.deepEqual(usage.byModel.map(({ model, totalTokens, messageCount }) => [model, totalTokens, messageCount]), [
      ['Tools/summaries', 18, 0],
      ['test/assistant', 10, 1],
      ['test/cache', 8, 0]
    ])
  }
})

test('aggregate usage counts copied records once per fork lineage across session roots', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-fork-usage-'))
  const root = path.join(parent, 'sessions')
  const otherRoot = path.join(parent, 'external')
  mkdirSync(root)
  mkdirSync(otherRoot)
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  t.after(() => {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  })
  const timestamp = new Date().toISOString()
  const original = path.join(root, 'original.jsonl')
  const branch = path.join(otherRoot, 'branch.jsonl')
  const nested = path.join(root, 'nested-fork.jsonl')
  const sibling = path.join(otherRoot, 'sibling.jsonl')
  const assistant = (id: string, input: number, cost: number) => ({
    id, type: 'message', timestamp, message: { role: 'assistant', model: 'test/model', usage: { input, cost } }
  })
  const common = assistant('common', 10, 0.25)
  const summary = { type: 'branch_summary', id: 'branch-summary', timestamp, usage: { input: 7, cost: 0.5 } }
  const write = (file: string, parentSession: string | undefined, ...entries: object[]) => {
    const header = { type: 'session', id: path.basename(file, '.jsonl'), timestamp, cwd: 'C:/proj', parentSession }
    writeFileSync(file, [header, ...entries].map(entry => JSON.stringify(entry)).join('\n') + '\n')
  }
  write(original, undefined, common, assistant('original-only', 3, 0.125))
  write(branch, original, { ...common, parentId: 'rewritten-parent' }, summary)
  write(nested, branch, common, summary)
  write(sibling, original, common, assistant('sibling-only', 2, 0.125))
  write(path.join(root, 'unrelated.jsonl'), undefined, common)

  const assertTotals = async (tokens: number, cost: number, messages: number) => {
    const usage = await getAggregatedUsage(otherRoot)
    assert.equal(usage.allTime.tokens.totalTokens, tokens)
    assert.equal(usage.allTime.tokens.cost, cost)
    assert.equal(usage.allTime.messageCount, messages)
    assert.equal(usage.today.tokens.totalTokens, tokens)
    assert.equal(usage.recentDays.at(-1)?.totalTokens, tokens)
    assert.equal(usage.recentDays.at(-1)?.conversationsCount, usage.allTime.conversationsCount)
    assert.equal(usage.byModel.reduce((total, model) => total + model.totalTokens, 0), tokens)
  }
  await assertTotals(32, 1.25, 4)
  rmSync(original)
  await assertTotals(29, 1.125, 3)
  writeFileSync(nested, JSON.stringify(assistant('nested-only', 4, 0.125)) + '\n', { flag: 'a' })
  clearSessionCache()
  await assertTotals(33, 1.25, 4)
})

test('aggregate usage counts shared records in copies of the same session only once', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-usage-copied-root-'))
  const root = path.join(parent, 'sessions')
  const otherRoot = path.join(parent, 'relocated')
  mkdirSync(root)
  mkdirSync(otherRoot)
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  t.after(() => {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  })
  const timestamp = new Date().toISOString()
  const assistant = (id: string, input: number, cost: number) => ({
    id, type: 'message', timestamp, message: { role: 'assistant', model: 'test/model', usage: { input, cost } }
  })
  const write = (file: string, id: string, ...entries: object[]) => {
    const header = { type: 'session', version: 3, id, timestamp, cwd: parent }
    writeFileSync(file, [header, ...entries].map(entry => JSON.stringify(entry)).join('\n') + '\n')
  }
  const original = path.join(root, 'original.jsonl')
  const shared = assistant('shared', 10, 0.25)
  write(original, 'same-session', shared, assistant('original-only', 2, 0.125))
  write(path.join(otherRoot, 'original.jsonl'), 'unrelated-session', shared)

  const assertTotals = async (tokens: number, cost: number, messages: number) => {
    const usage = await getAggregatedUsage(otherRoot)
    assert.equal(usage.allTime.tokens.totalTokens, tokens)
    assert.equal(usage.allTime.tokens.cost, cost)
    assert.equal(usage.allTime.messageCount, messages)
    assert.equal(usage.today.tokens.totalTokens, tokens)
    assert.equal(usage.today.conversationsCount, 2)
    assert.equal(usage.allTime.conversationsCount, 2)
    assert.equal(usage.recentDays.at(-1)?.totalTokens, tokens)
    assert.equal(usage.recentDays.at(-1)?.conversationsCount, 2)
    assert.equal(usage.byModel[0]?.totalTokens, tokens)
  }
  await assertTotals(22, 0.625, 3)
  write(path.join(otherRoot, 'renamed-copy.jsonl'), 'same-session', shared, assistant('copy-only', 3, 0.125))
  await assertTotals(25, 0.75, 4)
  clearSessionCache()
  await assertTotals(25, 0.75, 4)
  rmSync(original)
  await assertTotals(23, 0.625, 3)
})

test('malformed usage numbers cannot poison the totals', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-usage-malformed-'))
  const root = path.join(parent, 'sessions')
  const project = path.join(parent, 'project')
  const workspace = path.join(root, encodeWorkspaceDir(project))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  mkdirSync(project, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  clearSessionCache()
  t.after(() => {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  })
  // A negative input, a negative reported total and a negative cost used to
  // flow straight into every total and percentage on the Usage page.
  writeFileSync(path.join(workspace, 'bad.jsonl'), [
    JSON.stringify({ type: 'session', version: 3, id: 'bad', cwd: project }),
    '{"type":"message","id":"a1","timestamp":' + JSON.stringify(new Date().toISOString()) + ',"message":{"role":"assistant","model":"test/model","usage":{"input":-8e12,"output":1,"totalTokens":-1,"cost":-3}}}'
  ].join('\n') + '\n')
  const usage = await getAggregatedUsage(root)
  assert.equal(usage.allTime.tokens.totalTokens, 1)
  assert.equal(usage.allTime.tokens.cost, 0)
  assert.ok(usage.allTime.tokens.input >= 0)
})

test('a long session without an index is searched from its newest window', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-search-tail-window-'))
  const root = path.join(parent, 'sessions')
  const project = path.join(parent, 'project')
  const workspace = path.join(root, encodeWorkspaceDir(project))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  mkdirSync(project, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  clearSessionCache()
  t.after(() => {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  })
  writeFileSync(path.join(workspace, 'long.jsonl'), Buffer.concat([
    Buffer.from(JSON.stringify({ type: 'session', version: 3, id: 'long', cwd: project }) + '\n'),
    Buffer.from((' '.repeat(1024 * 1024) + '\n').repeat(9), 'utf8'),
    Buffer.from(JSON.stringify({ type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'the tailword is only here', timestamp: Date.now() } }) + '\n')
  ]))
  const hits = await searchSessions('tailword')
  assert.equal(hits.length, 1, 'the newest window of a long session was not searched')
  assert.match(hits[0].snippet ?? '', /tailword/)
})

test('a hit whose fold changes the string length highlights the original text', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-search-fold-'))
  const root = path.join(parent, 'sessions')
  const project = path.join(parent, 'project')
  const workspace = path.join(root, encodeWorkspaceDir(project))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  mkdirSync(project, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  clearSessionCache()
  t.after(() => {
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  })
  // 'İ'.toLowerCase() is two code units, so an offset found in the folded copy
  // points one character early in the original and the snippet highlighted
  // 'tanbul' instead of 'stanbul'.
  writeFileSync(path.join(workspace, 'fold.jsonl'), [
    JSON.stringify({ type: 'session', version: 3, id: 'fold', cwd: project }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'İstanbul meeting notes', timestamp: 1 } })
  ].join('\n') + '\n')
  const hits = await searchSessions('stanbul')
  assert.equal(hits.length, 1)
  assert.ok(hits[0].snippet.startsWith('İstanbul'), 'the snippet is ' + JSON.stringify(hits[0].snippet))
})

test('a refresh that says what changed answers with the delta, not every row', async () => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-list-delta-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/delta'))
  mkdirSync(workspace, { recursive: true })
  const prior = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  const write = (name: string, text: string): string => {
    const file = path.join(workspace, name)
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: name.replace('.jsonl', ''), cwd: 'C:/delta' }),
        JSON.stringify({
          type: 'message',
          id: `m1-${name}`,
          parentId: null,
          timestamp: 1,
          message: { role: 'user', content: text }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    return file
  }
  try {
    const kept = write('kept.jsonl', 'first question')
    const gone = write('gone.jsonl', 'second question')
    clearSessionCache()
    const full = await listSessions()
    assert.equal(full.length, 2)

    // A turn grows one conversation, and another file is deleted while nothing is
    // watching: the delta has to report both.
    appendFileSync(
      kept,
      JSON.stringify({
        type: 'message',
        id: 'm2-kept',
        parentId: 'm1-kept.jsonl',
        timestamp: 2,
        message: { role: 'assistant', content: 'an answer' }
      }) + '\n'
    )
    rmSync(gone)
    const delta = await listSessions(undefined, undefined, { changed: [kept], delta: true })
    assert.equal(delta.total, 1, 'the listing holds one conversation now')
    assert.deepEqual(
      delta.changed.map((row) => path.basename(row.file)),
      ['kept.jsonl'],
      'the conversation that grew is the changed row'
    )
    assert.deepEqual(
      delta.removed.map((file) => path.basename(file)),
      ['gone.jsonl'],
      'the deleted conversation is reported as removed'
    )

    // Without the hint there is no delta: the caller gets the whole list.
    const whole = await listSessions()
    assert.equal(Array.isArray(whole), true)
    assert.equal((whole as { length: number }).length, 1)
  } finally {
    clearSessionCache()
    if (prior === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = prior
    rmSync(parent, { recursive: true, force: true })
  }
})

/**
 * A delta request has two answers, and the handler must survive both.
 *
 * The listing answers a `SessionListDelta` only while the kept listing can
 * serve the hint; a cold launch (no snapshot yet), a stale snapshot and a
 * project-scoped listing all answer every row instead. The IPC handler cast the
 * answer to the delta and read `changed` off it, which crashed a turn's first
 * refresh after a restart. `normalizeSessionListAnswer` is the one place that
 * tells the shapes apart.
 */
test('a delta request answers the whole list when the kept listing cannot serve it', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-list-delta-fallback-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/delta-fallback'))
  mkdirSync(workspace, { recursive: true })
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  t.after(() => {
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  writeCacheTestSession(path.join(workspace, 'only.jsonl'), 'C:/delta-fallback', [['a question', 'an answer']])
  clearSessionCache()

  // A cold process holds no listing to diff against, so the request has no
  // delta to answer even though it asked for one.
  const cold = await listSessions(undefined, undefined, { changed: [], delta: true })
  assert.equal(Array.isArray(cold), true, 'a cold delta request answers the whole list')
  assert.equal(Array.isArray(normalizeSessionListAnswer(cold)), true, 'the handler keeps the array shape')
  assert.equal((cold as { length: number }).length, 1)

  // Once the listing is kept, the same request answers the delta shape and
  // carries only what changed.
  const full = await listSessions()
  assert.equal(full.length, 1)
  const delta = await listSessions(undefined, undefined, { changed: [], delta: true })
  assert.equal(Array.isArray(delta), false, 'a warm delta request answers the delta')
  const normalized = normalizeSessionListAnswer(delta)
  assert.equal(Array.isArray(normalized), false)
  assert.equal((normalized as { total: number }).total, 1)
  assert.deepEqual((normalized as { changed: unknown[] }).changed, [])
  assert.deepEqual((normalized as { removed: unknown[] }).removed, [])

  // The handler is the caller that crashed on the cold shape: it read
  // `changed` off the array. It must answer every row instead.
  clearSessionCache()
  const ipc = ipcMain as unknown as {
    _reset: () => void
    _invoke: (channel: string, event: unknown, ...args: unknown[]) => Promise<unknown>
  }
  ipc._reset()
  registerIpc({
    supervisor: {},
    settings: {
      get: () => ({
        externalChatFolder: undefined,
        activeWorkspaceId: null,
        workspaces: []
      })
    },
    getWindow: () => null,
    terminals: {}
  } as unknown as IpcContext)
  const answered = await ipc._invoke('sessions:list', {}, undefined, { changed: [], delta: true })
  assert.equal(Array.isArray(answered), true, 'a cold delta request answers the whole list')
  assert.equal((answered as unknown[]).length, 1)
})

/**
 * The renderer's listing is the one that asks the library rule for.
 *
 * `hideScratch` is an option on the listing, so a caller has to pass it; the
 * sidebar only ever sees what `sessions:list` answers. A refactor that dropped
 * the flag at the handler would bring every `pi-runtime-*` fixture back as a
 * project while all the helper tests stayed green — this invokes the real
 * handler over both shapes (full list and delta) to pin the wiring.
 */
test('sessions:list is the library door: the OS temp folder stays out of it', async (t) => {
  clearSessionCache()
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-library-door-'))
  const root = path.join(parent, 'sessions')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  t.after(() => {
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  const projectDir = path.join(root, encodeWorkspaceDir('C:/library-door'))
  const scratchCwd = path.join(tmpdir(), 'pi-runtime-library-door')
  const scratchDir = path.join(root, encodeWorkspaceDir(scratchCwd))
  // A registered workspace under the temp folder is a project the reader
  // chose; the handler's keep list must not hide its conversations.
  const chosenCwd = path.join(tmpdir(), 'pi-runtime-chosen-project')
  const chosenDir = path.join(root, encodeWorkspaceDir(chosenCwd))
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(scratchDir, { recursive: true })
  mkdirSync(chosenDir, { recursive: true })
  writeCacheTestSession(path.join(projectDir, 'kept.jsonl'), 'C:/library-door', [['kept', 'answer']])
  writeCacheTestSession(path.join(scratchDir, 'fixture.jsonl'), scratchCwd, [['hello', 'one']])
  writeCacheTestSession(path.join(chosenDir, 'chosen.jsonl'), chosenCwd, [['chosen', 'answer']])

  const ipc = ipcMain as unknown as {
    _reset: () => void
    _invoke: (channel: string, event: unknown, ...args: unknown[]) => Promise<unknown>
  }
  ipc._reset()
  registerIpc({
    supervisor: {},
    settings: {
      get: () => ({
        externalChatFolder: undefined,
        activeWorkspaceId: null,
        workspaces: [{ id: 'chosen', path: chosenCwd }]
      })
    },
    getWindow: () => null,
    terminals: {}
  } as unknown as IpcContext)

  const full = (await ipc._invoke('sessions:list', {}, undefined)) as { id: string }[]
  assert.deepEqual(full.map((session) => session.id).sort(), ['chosen', 'kept'])

  const delta = (await ipc._invoke('sessions:list', {}, undefined, {
    changed: [],
    delta: true
  })) as { changed: unknown[]; total: number }
  assert.equal(Array.isArray(delta), false, 'the answer is the delta shape')
  assert.equal(delta.total, 2)
  assert.deepEqual(delta.changed, [])
})

/**
 * The phone's home and activity answers list every project in one pass.
 *
 * `/api/home` and `/api/activity` answered with one `listSessions(project)` per
 * workspace, and every call repeats the listing's fixed work — the sessions
 * root's own `stat`, `realpath` and `readdir`, the folder resolution, and the
 * folder's `realpath`. One call for every project shares that work, still
 * enumerates each project's folder (a conversation another process added is
 * found, and it is the only file read), and answers warm rows from the kept
 * listing.
 */
test('one listing answers several projects, and a warm one reads no file', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-projects-listing-'))
  const root = path.join(parent, 'sessions')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  t.after(() => {
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  clearSessionCache()
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  const projects = ['C:/multi-one', 'C:/multi-two', 'C:/multi-three']
  for (const project of projects) {
    const folder = path.join(root, encodeWorkspaceDir(project))
    mkdirSync(folder, { recursive: true })
    for (const name of ['alpha', 'beta']) {
      writeCacheTestSession(path.join(folder, `${name}.jsonl`), project, [[`q ${name}`, `a ${name}`]])
    }
  }
  // A project the caller did not ask for: its rows must not appear.
  const otherFolder = path.join(root, encodeWorkspaceDir('C:/multi-other'))
  mkdirSync(otherFolder, { recursive: true })
  writeCacheTestSession(path.join(otherFolder, 'other.jsonl'), 'C:/multi-other', [['q', 'a']])
  // The kept listing every route answers from.
  assert.equal((await listSessions()).length, 7)

  const scansBefore = getSessionListStats().scans
  const cold = await listSessionsForProjects(projects)
  assert.equal(cold.length, 6)
  assert.equal(cold.some((meta) => meta.cwd === 'C:/multi-other'), false)
  assert.equal(getSessionListStats().scans - scansBefore, 1, 'one listing, not one per project')

  const before = getSessionListStats()
  const warm = await listSessionsForProjects(projects, undefined, { reuse: true })
  const after = getSessionListStats()
  assert.equal(warm.length, 6)
  assert.equal(after.metaChecks - before.metaChecks, 0, 'a warm listing read a conversation')
  assert.equal(after.reused - before.reused, 6, 'every row came from the kept listing')

  // The folders are still enumerated: a conversation another process added is
  // listed, and reading it is the only read the listing pays.
  const freshFile = path.join(root, encodeWorkspaceDir(projects[1]!), 'fresh.jsonl')
  writeCacheTestSession(freshFile, projects[1]!, [['new question', 'new answer']])
  const freshBefore = getSessionListStats()
  const refreshed = await listSessionsForProjects(projects, undefined, { reuse: true })
  assert.equal(getSessionListStats().metaChecks - freshBefore.metaChecks, 1, 'only the new conversation is read')
  assert.equal(refreshed.length, 7)
  assert.equal(refreshed.some((meta) => meta.file === freshFile), true)

  // A project with no session folder contributes nothing, without failing the
  // listing for the projects that do have one.
  const missing = await listSessionsForProjects(['C:/multi-none'], undefined, { reuse: true })
  assert.deepEqual(missing, [])
  // No projects at all is an empty answer, not a walk.
  assert.deepEqual(await listSessionsForProjects([]), [])
})

/**
 * A listing's row keys come from the folder it enumerated, not from formatting
 * every path again.
 *
 * `canonicalKnownPath` resolves, parses and normalises a whole path — 54 ms for
 * the 6 000 files of one listing — so the listing computes the folder's
 * canonical form once and each file is a child of it. The two must produce the
 * same string, or a row would be keyed differently from the one a look-up
 * writes.
 */
test('a child key is exactly the path the full formatter would return', () => {
  const folder = path.join(tmpdir(), 'pi-child-key', '--C--proj--')
  const folders = [folder, path.join(folder, 'nested'), path.parse(tmpdir()).root]
  const names = ['s.jsonl', 'Session.JSONL', 'a b.jsonl', '日本語.jsonl']
  for (const dir of folders) {
    const canonicalDir = canonicalKnownPath(dir)
    for (const name of names) {
      assert.equal(
        canonicalChildPath(canonicalDir, name),
        canonicalKnownPath(path.join(dir, name)),
        `${dir} + ${name}`
      )
    }
  }
})

test('a listing keys its rows from the folder, not one path at a time', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-known-paths-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, encodeWorkspaceDir('C:/known-paths'))
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  t.after(() => {
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(workspace, { recursive: true })
  clearSessionCache()
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  for (let index = 0; index < 60; index += 1) {
    writeCacheTestSession(path.join(workspace, `k-${index}.jsonl`), 'C:/known-paths', [['q', 'a']])
  }

  const coldBefore = getSessionPathCacheStats().knownPathCalls
  assert.equal((await listSessions()).length, 60)
  const coldCalls = getSessionPathCacheStats().knownPathCalls - coldBefore
  assert.ok(coldCalls <= 4, `a cold listing formatted ${coldCalls} paths for 60 conversations`)

  const warmBefore = getSessionPathCacheStats().knownPathCalls
  const refreshed = await listSessions(undefined, undefined, {
    changed: [path.join(workspace, 'k-0.jsonl')]
  })
  const warmCalls = getSessionPathCacheStats().knownPathCalls - warmBefore
  assert.equal(refreshed.length, 60)
  assert.ok(warmCalls <= 4, `a refresh formatted ${warmCalls} paths for 60 conversations`)
})

test('a session folder that is a link keeps the full gate and is not listed', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-session-folder-link-'))
  const root = path.join(parent, 'sessions')
  const outside = path.join(parent, 'outside')
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  t.after(() => {
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(root, { recursive: true })
  mkdirSync(outside, { recursive: true })
  clearSessionCache()
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  writeCacheTestSession(path.join(outside, 'escaped.jsonl'), 'C:/folder-link', [['q', 'a']])
  const linkPath = path.join(root, encodeWorkspaceDir('C:/folder-link'))
  try {
    symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
      t.skip(`directory links are unavailable (${code})`)
      return
    }
    throw error
  }

  const before = getSessionListStats().folderRealpaths
  const listed = await listSessions('C:/folder-link')
  assert.deepEqual(listed, [], 'a folder link out of the root must not be listed')
  assert.ok(
    getSessionListStats().folderRealpaths - before >= 1,
    'a folder link must keep the full check'
  )
})

test('readSessionConversation caches unchanged sessions over 16 MB and readToolOutputs scans tail-first with head fallback', async (t) => {
  clearSessionCache()
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-large-cache-tool-'))
  const root = path.join(parent, 'sessions')
  const project = path.join(parent, 'project')
  const workspace = path.join(root, encodeWorkspaceDir(project))
  t.after(() => {
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(project, { recursive: true })

  // 17 MB on disk due to an inactive branch; active branch is compact -> must hit sessionMessagesCache.
  const largeFile = path.join(workspace, 'over-16mb.jsonl')
  const deadBranchPayload = 'z'.repeat(17 * 1024 * 1024)
  writeFileSync(
    largeFile,
    [
      JSON.stringify({ type: 'session', version: 3, id: 'large-cache', cwd: project }),
      JSON.stringify({
        type: 'message',
        id: 'dead-u',
        parentId: null,
        message: { role: 'user', content: deadBranchPayload, timestamp: 1 }
      }),
      JSON.stringify({
        type: 'message',
        id: 'live-u',
        parentId: null,
        message: { role: 'user', content: 'active question', timestamp: 2 }
      }),
      JSON.stringify({
        type: 'message',
        id: 'live-a',
        parentId: 'live-u',
        message: { role: 'assistant', content: [{ type: 'text', text: 'active answer' }], timestamp: 3 }
      })
    ].join('\n') + '\n',
    'utf8'
  )
  const readsBefore = getSessionConversationCacheStats().reads
  const firstRead = await readSessionConversation(largeFile)
  assert.equal(firstRead.messages.length, 2)
  assert.equal(getSessionConversationCacheStats().reads - readsBefore, 1)
  const secondRead = await readSessionConversation(largeFile)
  assert.equal(getSessionConversationCacheStats().reads - readsBefore, 1, 'unchanged >16MB file must hit cache')
  assert.strictEqual(secondRead.messages, firstRead.messages)

  // Tail-first readToolOutputs on a >4 MB file finds both tail-only and head fallback tool calls cleanly.
  const toolFile = path.join(workspace, 'tail-tools.jsonl')
  const spacer = 'p'.repeat(4_600_000)
  writeFileSync(
    toolFile,
    [
      JSON.stringify({ type: 'session', version: 3, id: 'tail-tools', cwd: project }),
      JSON.stringify({
        type: 'message',
        id: 'tr-early',
        parentId: null,
        message: { role: 'toolResult', toolCallId: 'call-early', toolName: 'read', content: [{ type: 'text', text: 'early-output' }] }
      }),
      JSON.stringify({
        type: 'message',
        id: 'spacer-msg',
        parentId: 'tr-early',
        message: { role: 'assistant', content: [{ type: 'text', text: spacer }], timestamp: 4 }
      }),
      JSON.stringify({
        type: 'message',
        id: 'tr-late',
        parentId: 'spacer-msg',
        message: { role: 'toolResult', toolCallId: 'call-late', toolName: 'read', content: [{ type: 'text', text: 'late-output' }] }
      })
    ].join('\n') + '\n',
    'utf8'
  )
  const scansStart = getToolOutputStats().scans
  const tailOnly = await readToolOutputs(toolFile, ['call-late'], [root])
  assert.equal(getToolOutputStats().scans - scansStart, 1)
  assert.equal(tailOnly['call-late']?.text, 'late-output')

  const headFallback = await readToolOutputs(toolFile, ['call-early', 'call-late'], [root])
  // Counted per physical pass: the tail window found `call-late` but not the
  // early one, so this batch read the file twice (the number the perf gate
  // holds to "one pass per batch").
  assert.equal(getToolOutputStats().scans - scansStart, 3)
  assert.equal(headFallback['call-early']?.text, 'early-output')
  assert.equal(headFallback['call-late']?.text, 'late-output')
})

/**
 * A conversation's cost is measured where its bytes actually are.
 *
 * A subagent result keeps its child transcript at `details.results[].messages`,
 * five containers deep — the part AGENTS.md names as most of a reopened
 * conversation's payload. A depth-capped estimate counted it as 64 bytes, so
 * the cache held conversation after conversation it believed were tiny.
 */
test('the conversation cache measures a deep child transcript', async (t) => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'pi-session-deep-cache-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  const file = path.join(workspace, 'deep.jsonl')
  const childText = 'c'.repeat(4000)
  const childMessages = Array.from({ length: 60 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: [{ type: 'text', text: `${index}:${childText}` }]
  }))
  writeFileSync(
    file,
    [
      JSON.stringify({ type: 'session', version: 3, id: 'deep', cwd: workspace }),
      JSON.stringify({
        type: 'message',
        id: 'child-result',
        parentId: null,
        message: {
          role: 'toolResult',
          toolCallId: 'call-child',
          toolName: 'subagent',
          content: [{ type: 'text', text: 'child finished' }],
          details: { results: [{ messages: childMessages }] }
        }
      })
    ].join('\n') + '\n',
    'utf8'
  )
  clearSessionCache()
  const before = getSessionConversationCacheStats()
  const read = await readSessionConversation(file)
  assert.equal(read.messages.length, 1)
  const after = getSessionConversationCacheStats()
  assert.equal(after.entries, 1)
  // The 240 KB child transcript is below the depth cut it used to disappear
  // behind, so the accounting has to see at least its own text.
  const childBytes = childMessages.reduce((total, message) => total + String(message.content[0]?.text ?? '').length, 0)
  assert.ok(
    after.bytes - before.bytes >= childBytes,
    `the cache counted ${after.bytes - before.bytes} bytes for a ${childBytes}-byte child transcript`
  )
})

test('getAggregatedUsage caches settled aggregates and invalidates on append, add, delete, and clear', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-usage-agg-cache-'))
  const root = path.join(parent, 'sessions')
  const folderA = path.join(root, '--proj-a--')
  const folderB = path.join(root, '--proj-b--')
  mkdirSync(folderA, { recursive: true })
  mkdirSync(folderB, { recursive: true })
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  t.after(() => {
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })

  const makeBilled = (id: string, tokens: number) =>
    [
      JSON.stringify({ type: 'session', version: 3, id, cwd: 'C:/proj' }),
      JSON.stringify({
        type: 'message',
        id: `m-${id}`,
        parentId: null,
        timestamp: new Date().toISOString(),
        message: {
          role: 'assistant',
          model: 'test/model',
          content: 'ok',
          usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens }
        }
      })
    ].join('\n') + '\n'

  const settledAt = new Date(Date.now() - 5 * 60_000)
  const settledFiles: string[] = []
  for (let i = 0; i < 4; i += 1) {
    const file = path.join(i < 2 ? folderA : folderB, `settled-${i}.jsonl`)
    writeFileSync(file, makeBilled(`settled-${i}`, 10), 'utf8')
    utimesSync(file, settledAt, settledAt)
    settledFiles.push(file)
  }
  const activeFile = path.join(folderA, 'active.jsonl')
  writeFileSync(activeFile, makeBilled('active', 15), 'utf8')
  // Backdate directory mtimes so folders are past the racy-mtime guard immediately.
  utimesSync(folderA, settledAt, settledAt)
  utimesSync(folderB, settledAt, settledAt)
  utimesSync(root, settledAt, settledAt)

  clearSessionCache()
  const first = await getAggregatedUsage(root)
  assert.equal(first.allTime.tokens.totalTokens, 55)
  assert.equal(getAggregatedUsageCacheStats().misses, 1)
  assert.equal(getAggregatedUsageCacheStats().hits, 0)

  const opensBefore = getSessionVerificationStats().fileOpens
  const second = await getAggregatedUsage(root)
  assert.equal(second.allTime.tokens.totalTokens, 55)
  assert.equal(getAggregatedUsageCacheStats().hits, 1)
  assert.equal(getSessionVerificationStats().fileOpens, opensBefore)

  // In-place append to a recent file does not change folder mtime, yet recent-file recheck catches it.
  appendFileSync(
    activeFile,
    JSON.stringify({
      type: 'message',
      id: 'm-active-2',
      parentId: 'm-active',
      timestamp: new Date().toISOString(),
      message: {
        role: 'assistant',
        model: 'test/model',
        content: 'more',
        usage: { input: 20, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 20 }
      }
    }) + '\n',
    'utf8'
  )
  const afterAppend = await getAggregatedUsage(root)
  assert.equal(afterAppend.allTime.tokens.totalTokens, 75)
  assert.equal(getAggregatedUsageCacheStats().misses, 2)

  // Adding a new file bumps folder mtime and invalidates immediately even if the file itself is backdated.
  const addedFile = path.join(folderB, 'added.jsonl')
  writeFileSync(addedFile, makeBilled('added', 25), 'utf8')
  utimesSync(addedFile, settledAt, settledAt)
  const afterAdd = await getAggregatedUsage(root)
  assert.equal(afterAdd.allTime.tokens.totalTokens, 100)

  // Deleting a settled file bumps folder mtime and drops its totals immediately.
  rmSync(settledFiles[0]!)
  const afterDelete = await getAggregatedUsage(root)
  assert.equal(afterDelete.allTime.tokens.totalTokens, 90)

  clearSessionCache()
  assert.equal(getAggregatedUsageCacheStats().cached, false)

  // Calling invalidateSessionCache on a file not in sessionMetaCache mid-flight
  // must prevent an in-flight usage/search walk from caching stale results.
  const unseenFile = path.join(folderA, 'never-in-meta-cache.jsonl')
  const pendingUsage = getAggregatedUsage(root)
  const pendingSearch = searchSessions('zzz-midflight-invalidation', 10, { sessionRoots: [root] })
  invalidateSessionCache(unseenFile)
  await Promise.all([pendingUsage, pendingSearch])
  assert.equal(
    getAggregatedUsageCacheStats().cached,
    false,
    'in-flight usage walk interrupted by invalidateSessionCache must not populate aggregate cache'
  )
  assert.equal(
    getSearchCandidatesCacheStats().entries,
    0,
    'in-flight search walk interrupted by invalidateSessionCache must not populate candidate cache'
  )
})

test('searchSessions caches >512 small conversations, reuses candidates, and skips large toolResult lines', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-search-large-text-cache-'))
  const root = path.join(parent, 'sessions')
  const indexDir = path.join(parent, 'index')
  const folders = Array.from({ length: 4 }, (_, i) => path.join(root, `--proj-${i}--`))
  for (const folder of folders) mkdirSync(folder, { recursive: true })
  const settledAt = new Date(Date.now() - 5 * 60_000)
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  t.after(() => {
    configureSessionSearchIndex(null)
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })

  for (let i = 0; i < 540; i += 1) {
    const folder = folders[i % folders.length]!
    const file = path.join(folder, `small-${String(i).padStart(4, '0')}.jsonl`)
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: `small-${i}`, cwd: `C:/proj${i % 4}` }),
        JSON.stringify({
          type: 'message',
          id: `u-${i}`,
          parentId: null,
          timestamp: 1,
          message: { role: 'user', content: `Small conversation number ${i} about widgets.` }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    utimesSync(file, settledAt, settledAt)
  }

  // One conversation containing large toolResult lines with `"user"` and `"assistant"` inside their payloads,
  // plus a real user message and an escaped-role record.
  const toolSession = path.join(folders[0]!, 'tool-heavy.jsonl')
  const toolBlob = '{"role":"user","role":"assistant","note":"tool-only-secret"} '.repeat(1200)
  writeFileSync(
    toolSession,
    [
      JSON.stringify({ type: 'session', version: 3, id: 'tool-heavy', cwd: 'C:/proj0' }),
      JSON.stringify({
        type: 'message',
        id: 't1',
        parentId: null,
        timestamp: 1,
        message: { role: 'toolResult', content: toolBlob }
      }),
      JSON.stringify({
        type: 'message',
        id: 'u-real',
        parentId: 't1',
        timestamp: 2,
        message: { role: 'user', content: 'real-user-needle-42' }
      }),
      '{"type":"message","id":"u-esc","parentId":"u-real","timestamp":3,"message":{"role":"\\u0075ser","content":"escaped-user-needle-99"}}'
    ].join('\n') + '\n',
    'utf8'
  )
  utimesSync(toolSession, settledAt, settledAt)
  for (const folder of folders) utimesSync(folder, settledAt, settledAt)
  utimesSync(root, settledAt, settledAt)

  clearSessionCache()
  configureSessionSearchIndex(null)
  const miss1 = await searchSessions('zzz-never-present-query', 20, { sessionRoots: [root] })
  assert.deepEqual(miss1, [])
  assert.ok(
    getSessionSearchTextCacheStats().entries >= 541,
    `expected >= 541 cached small conversations, got ${getSessionSearchTextCacheStats().entries}`
  )

  const readsBefore = getSessionSearchTextCacheStats().reads
  const candHitsBefore = getSearchCandidatesCacheStats().hits
  const miss2 = await searchSessions('yyy-still-not-present', 20, { sessionRoots: [root] })
  assert.deepEqual(miss2, [])
  assert.equal(getSessionSearchTextCacheStats().reads - readsBefore, 0, 'second miss read zero files from disk')
  assert.equal(getSearchCandidatesCacheStats().hits - candHitsBefore, 1, 'second query reused validated candidates')

  assert.deepEqual(await searchSessions('tool-only-secret', 20, { sessionRoots: [root] }), [])
  const realHits = await searchSessions('real-user-needle-42', 20, { sessionRoots: [root] })
  assert.equal(realHits.length, 1)
  const escapedHits = await searchSessions('escaped-user-needle-99', 20, { sessionRoots: [root] })
  assert.equal(escapedHits.length, 1)

  // Exercise scanIndexRecord path too with a >300 KB session indexed into sidecars.
  const indexedFile = path.join(folders[1]!, 'indexed-tool-heavy.jsonl')
  writeFileSync(
    indexedFile,
    [
      JSON.stringify({ type: 'session', version: 3, id: 'indexed-tool-heavy', cwd: 'C:/proj1' }),
      JSON.stringify({
        type: 'message',
        id: 't-big',
        parentId: null,
        timestamp: 1,
        message: { role: 'toolResult', content: '{"role":"user","marker":"indexed-tool-secret"} '.repeat(8000) }
      }),
      JSON.stringify({
        type: 'message',
        id: 'u-big',
        parentId: 't-big',
        timestamp: 2,
        message: { role: 'user', content: 'indexed-user-needle-77' }
      })
    ].join('\n') + '\n',
    'utf8'
  )
  configureSessionSearchIndex(indexDir)
  assert.deepEqual(await searchSessions('indexed-tool-secret', 10, { sessionRoots: [root] }), [])
  assert.equal((await searchSessions('indexed-user-needle-77', 10, { sessionRoots: [root] })).length, 1)
})

test('listSessions delta fast path skips folder re-reads when settled folders are unchanged and detects adds/deletes', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-list-delta-fastpath-'))
  const root = path.join(parent, 'sessions')
  const folderA = path.join(root, encodeWorkspaceDir('C:/fast-a'))
  const folderB = path.join(root, encodeWorkspaceDir('C:/fast-b'))
  mkdirSync(folderA, { recursive: true })
  mkdirSync(folderB, { recursive: true })
  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = root
  t.after(() => {
    clearSessionCache()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  })

  const settledAt = new Date(Date.now() - 5 * 60_000)
  const files: string[] = []
  for (let i = 0; i < 10; i += 1) {
    const file = path.join(i < 5 ? folderA : folderB, `chat-${i}.jsonl`)
    writeCacheTestSession(file, i < 5 ? 'C:/fast-a' : 'C:/fast-b', [[`prompt ${i}`, `answer ${i}`]])
    utimesSync(file, settledAt, settledAt)
    files.push(file)
  }
  utimesSync(folderA, settledAt, settledAt)
  utimesSync(folderB, settledAt, settledAt)
  utimesSync(root, settledAt, settledAt)

  clearSessionCache()
  const initial = await listSessions(undefined, root)
  assert.equal(initial.length, 10)

  // Appending to an existing conversation keeps folder mtimes unchanged and takes the stat-validated fast path.
  const active = files[0]!
  appendFileSync(
    active,
    JSON.stringify({
      type: 'message',
      id: 'm-extra',
      parentId: 'a0',
      timestamp: Date.now(),
      message: { role: 'user', content: 'follow-up turn' }
    }) + '\n',
    'utf8'
  )
  const beforeFast = getSessionListStats()
  const fastDelta = await listSessions(undefined, root, { changed: [active], delta: true })
  const afterFast = getSessionListStats()
  assert.equal(afterFast.dirFastHits - beforeFast.dirFastHits, 1, 'took the directory-stat fast path')
  assert.equal(afterFast.metaChecks - beforeFast.metaChecks, 1)
  assert.equal(afterFast.reused - beforeFast.reused, 9)
  assert.equal(fastDelta.total, 10)
  assert.equal(fastDelta.changed.length, 1)
  assert.equal(fastDelta.changed[0]?.file, active)
  assert.deepEqual(fastDelta.removed, [])

  // Adding a file bumps folderA mtime -> fast path falls back to readdir and reports the new conversation.
  const added = path.join(folderA, 'brand-new.jsonl')
  writeCacheTestSession(added, 'C:/fast-a', [['new prompt', 'new answer']])
  const beforeAdd = getSessionListStats()
  const addDelta = await listSessions(undefined, root, { changed: [], delta: true })
  const afterAdd = getSessionListStats()
  assert.equal(afterAdd.dirFastHits - beforeAdd.dirFastHits, 0, 'fell back to readdir on folder mtime change')
  assert.equal(addDelta.total, 11)
  assert.equal(addDelta.changed.length, 1)
  assert.equal(addDelta.changed[0]?.file, added)

  // Deleting a file bumps folderB mtime -> fast path falls back to readdir and reports the removal.
  rmSync(files[9]!)
  const removeDelta = await listSessions(undefined, root, { changed: [], delta: true })
  assert.equal(removeDelta.total, 10)
  assert.deepEqual(removeDelta.removed, [files[9]!])
})

test('conversation ownership survives cached and appended reads and excludes forked headers', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-session-ownership-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const kind of ['original', 'fork', 'copy']) {
    const file = path.join(root, '2026-01-01_' + kind + '.jsonl')
    const header = { type: 'session', id: kind === 'copy' ? 'original' : kind, version: 3, cwd: root,
      ...(kind === 'fork' ? { parentSession: 'parent.jsonl' } : {}) }
    const first = { type: 'message', id: 'first', parentId: null, message: { role: 'user', content: 'one', timestamp: 1 } }
    writeFileSync(file, JSON.stringify(header) + '\n' + JSON.stringify(first) + '\n')
    const expected = kind === 'original' ? true : undefined
    assert.equal((await readSessionConversation(file)).originalSession, expected)
    assert.equal((await readSessionConversation(file)).originalSession, expected)
    appendFileSync(file, JSON.stringify({ ...first, id: 'second', parentId: 'first' }) + '\n')
    assert.equal((await readSessionConversation(file)).originalSession, expected)
    clearSessionCache()
    await parseSession(file)
    assert.equal((await readSessionConversation(file)).originalSession, expected)
  }
})
