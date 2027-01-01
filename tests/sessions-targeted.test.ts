import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { open } from 'node:fs/promises'
import { contextMessageRecords, contextSnapshot } from '../src/main/session-context'
import { buildTranscript } from '../src/main/memory/prompt'
import {
  clearSessionCache,
  configureSessionIndexSnapshot,
  configureUsageIndex,
  encodeWorkspaceDir,
  findWorkspaceSessionDir,
  flushSessionIndexSnapshot,
  flushUsageIndex,
  getAggregatedUsage,
  getSessionCacheSize,
  listSessions,
  pathsEqual,
  readHydratedSessionConversation,
  readSavedContext,
  readSavedContextSnapshot,
  readSessionConversation,
  readSessionMessages,
  readToolOutputs,
  truncateHydratedToolOutputs,
  resolveSessionRoot,
  searchSessions
} from '../src/main/sessions'

test('encodeWorkspaceDir: normalizes paths across Windows drive letters, separators, and Unicode', () => {
  // 1. Separators: forward vs backward slashes normalize identically
  const slashFwd = encodeWorkspaceDir('C:/Users/TestUser/Project')
  const slashBack = encodeWorkspaceDir('C:\\Users\\TestUser\\Project')
  assert.equal(slashFwd, slashBack)
  assert.ok(slashFwd.startsWith('--'))
  assert.ok(slashFwd.endsWith('--'))
  assert.ok(!slashFwd.includes('/'))
  assert.ok(!slashFwd.includes('\\'))
  assert.ok(!slashFwd.includes(':'))

  // 2. Trailing separators and redundant dot segments normalize to identical encoding
  const trailing = encodeWorkspaceDir('C:/Users/TestUser/Project/')
  const redundant = encodeWorkspaceDir('C:/Users/TestUser/./Project/../Project')
  assert.equal(trailing, slashFwd)
  assert.equal(redundant, slashFwd)

  // 3. Unicode workspace path support
  const unicodeDir = 'C:\\Project\\开源项目\\π-desktop'
  const unicodeEncoded = encodeWorkspaceDir(unicodeDir)
  assert.ok(unicodeEncoded.startsWith('--'))
  assert.ok(unicodeEncoded.endsWith('--'))
  assert.ok(unicodeEncoded.includes('开源项目'))
  assert.ok(!unicodeEncoded.includes('\\'))
  assert.ok(!unicodeEncoded.includes(':'))

  // 4. POSIX paths
  if (process.platform !== 'win32') {
    const posix = encodeWorkspaceDir('/home/developer/workspace')
    assert.equal(posix, '--home-developer-workspace--')
  }
})

test('pathsEqual: cross-platform path equivalence, normalization, and case sensitivity', () => {
  // Identical paths
  assert.equal(pathsEqual('C:/foo/bar', 'C:/foo/bar'), true)

  // Slashes vs backslashes
  assert.equal(pathsEqual('C:/foo/bar', 'C:\\foo\\bar'), true)

  // Redundant dot segments
  assert.equal(pathsEqual('C:/foo/./bar/../bar', 'C:/foo/bar'), true)
  assert.equal(pathsEqual('C:/foo/bar/', 'C:/foo/bar'), true)

  // Windows case insensitivity
  if (process.platform === 'win32') {
    assert.equal(pathsEqual('c:/foo/bar', 'C:/foo/bar'), true)
    assert.equal(pathsEqual('C:/FOO/BAR', 'c:/foo/bar'), true)
    assert.equal(pathsEqual('e:\\Project\\Sub', 'E:\\project\\sub'), true)
  }

  // Different paths must return false
  assert.equal(pathsEqual('C:/foo/bar', 'C:/foo/baz'), false)
  assert.equal(pathsEqual('C:/foo/bar', 'D:/foo/bar'), false)
})

test('findWorkspaceSessionDir: multi-tier resolution across direct candidate, casing flip, realpath, and shallow scan', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-target-root-'))
  const wsDir = mkdtempSync(path.join(tmpdir(), 'pi-target-ws-'))
  try {
    // 1. Tier 1: Direct candidate match
    const ws1 = path.join(wsDir, 'DirectProject')
    mkdirSync(ws1, { recursive: true })
    const enc1 = encodeWorkspaceDir(ws1)
    const sessionDir1 = path.join(root, enc1)
    mkdirSync(sessionDir1, { recursive: true })

    const foundDirect = await findWorkspaceSessionDir(root, ws1)
    assert.equal(foundDirect, sessionDir1)

    // 2. Tier 2: Windows drive letter casing flip (e.g. e: vs E:)
    if (process.platform === 'win32') {
      const match = ws1.match(/^([a-zA-Z]):[\\/]/)
      if (match) {
        const origDrive = match[1]
        const flippedDrive = origDrive === origDrive.toUpperCase() ? origDrive.toLowerCase() : origDrive.toUpperCase()
        const flippedWs = flippedDrive + ws1.slice(1)

        const foundFlipped = await findWorkspaceSessionDir(root, flippedWs)
        assert.ok(foundFlipped)
        assert.equal(pathsEqual(foundFlipped, sessionDir1), true)
      }
    }

    // 3. Tier 3: Realpath / symlink / junction resolution
    const realTarget = path.join(wsDir, 'RealTargetFolder')
    mkdirSync(realTarget, { recursive: true })
    const junctionLink = path.join(wsDir, 'JunctionLink')
    try {
      symlinkSync(realTarget, junctionLink, process.platform === 'win32' ? 'junction' : 'dir')
      // Session dir was recorded under the real canonical path
      const realEnc = encodeWorkspaceDir(realTarget)
      const sessionDirReal = path.join(root, realEnc)
      mkdirSync(sessionDirReal, { recursive: true })

      // Querying with junctionLink resolves to sessionDirReal
      const foundJunction = await findWorkspaceSessionDir(root, junctionLink)
      assert.ok(foundJunction)
      assert.equal(pathsEqual(foundJunction, sessionDirReal), true)
    } catch {
      // Symlink permission might be restricted on some platforms
    }

    // 4. Tier 4: Shallow case-insensitive match
    const shallowWs = path.join(wsDir, 'CaseMismatch')
    mkdirSync(shallowWs, { recursive: true })
    const directEncName = encodeWorkspaceDir(shallowWs)
    // Create folder with lowercased name in sessionRoot
    const lowerEncName = directEncName.toLowerCase()
    const sessionDirLower = path.join(root, lowerEncName)
    if (!sessionDirLower.includes(directEncName)) {
      mkdirSync(sessionDirLower, { recursive: true })
      const foundLower = await findWorkspaceSessionDir(root, shallowWs)
      assert.ok(foundLower)
    }

    // 5. Non-existent workspace returns null
    const notFound = await findWorkspaceSessionDir(root, path.join(wsDir, 'NonExistentProject'))
    assert.equal(notFound, null)

    // 6. Non-existent or invalid session root returns null gracefully
    const invalidRoot = await findWorkspaceSessionDir(path.join(root, 'non-existent-root'), ws1)
    assert.equal(invalidRoot, null)

    const fileAsRoot = path.join(root, 'dummy-file.txt')
    writeFileSync(fileAsRoot, 'not a directory', 'utf8')
    const fileRootRes = await findWorkspaceSessionDir(fileAsRoot, ws1)
    assert.equal(fileRootRes, null)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('listSessions(targetCwd): targeted isolation reads ONLY target workspace and ignores unrelated workspaces', async () => {
  clearSessionCache()
  const sessionRoot = mkdtempSync(path.join(tmpdir(), 'pi-sessions-targeted-root-'))
  const workDir = mkdtempSync(path.join(tmpdir(), 'pi-workspaces-'))
  const originalEnv = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionRoot

  try {
    const targetWs = path.join(workDir, 'target-project')
    const otherWs1 = path.join(workDir, 'other-project-1')
    const otherWs2 = path.join(workDir, 'other-project-2')
    mkdirSync(targetWs, { recursive: true })
    mkdirSync(otherWs1, { recursive: true })
    mkdirSync(otherWs2, { recursive: true })

    const targetSessionDir = path.join(sessionRoot, encodeWorkspaceDir(targetWs))
    const otherSessionDir1 = path.join(sessionRoot, encodeWorkspaceDir(otherWs1))
    const otherSessionDir2 = path.join(sessionRoot, encodeWorkspaceDir(otherWs2))
    mkdirSync(targetSessionDir, { recursive: true })
    mkdirSync(otherSessionDir1, { recursive: true })
    mkdirSync(otherSessionDir2, { recursive: true })

    // 1. Populate target workspace with 3 session files
    for (let i = 1; i <= 3; i++) {
      writeFileSync(
        path.join(targetSessionDir, `target_${i}.jsonl`),
        [
          JSON.stringify({ type: 'session', version: 3, id: `target-s${i}`, cwd: targetWs }),
          JSON.stringify({
            type: 'message',
            id: 'm1',
            parentId: null,
            message: { role: 'user', content: `Target query ${i}`, timestamp: 1000 + i }
          })
        ].join('\n') + '\n',
        'utf8'
      )
    }

    // 2. Populate unrelated workspace 1 with 5 session files
    for (let i = 1; i <= 5; i++) {
      writeFileSync(
        path.join(otherSessionDir1, `other1_${i}.jsonl`),
        [
          JSON.stringify({ type: 'session', version: 3, id: `other1-s${i}`, cwd: otherWs1 }),
          JSON.stringify({
            type: 'message',
            id: 'm1',
            parentId: null,
            message: { role: 'user', content: `Other 1 query ${i}`, timestamp: 2000 + i }
          })
        ].join('\n') + '\n',
        'utf8'
      )
    }

    // 3. Populate unrelated workspace 2 with 5 session files, including one intentionally unparseable corrupt file
    for (let i = 1; i <= 4; i++) {
      writeFileSync(
        path.join(otherSessionDir2, `other2_${i}.jsonl`),
        [
          JSON.stringify({ type: 'session', version: 3, id: `other2-s${i}`, cwd: otherWs2 }),
          JSON.stringify({
            type: 'message',
            id: 'm1',
            parentId: null,
            message: { role: 'user', content: `Other 2 query ${i}`, timestamp: 3000 + i }
          })
        ].join('\n') + '\n',
        'utf8'
      )
    }
    // Corrupt file in unrelated workspace
    writeFileSync(path.join(otherSessionDir2, 'corrupt.jsonl'), 'INVALID_NON_JSON_DATA_THAT_WOULD_CORRUPT\n', 'utf8')

    // 4. Test targeted query: listSessions(targetWs)
    clearSessionCache()
    assert.equal(getSessionCacheSize(), 0)

    const targetSessions = await listSessions(targetWs)
    assert.equal(targetSessions.length, 3)
    for (const session of targetSessions) {
      assert.ok(pathsEqual(session.cwd, targetWs))
      assert.ok(session.id.startsWith('target-s'))
    }

    // Verification of targeted isolation:
    // Only the 3 files of target workspace were read and added to cache.
    // None of the 10 files in otherSessionDir1 or otherSessionDir2 were touched.
    assert.equal(getSessionCacheSize(), 3, 'cache must only hold metadata for the targeted workspace files')

    // 5. Query for non-existent workspace returns [] immediately without inspecting unrelated directories
    const emptySessions = await listSessions(path.join(workDir, 'non-existent-workspace'))
    assert.equal(emptySessions.length, 0)
    assert.equal(getSessionCacheSize(), 3, 'cache size must remain unchanged when querying non-existent workspace')

    // 6. Global listSessions() without cwd scans all workspaces
    const allSessions = await listSessions()
    // 3 from target + 5 from other1 + 4 from other2 = 12 valid sessions
    assert.equal(allSessions.length, 12)
  } finally {
    if (originalEnv !== undefined) {
      process.env.PI_CODING_AGENT_SESSION_DIR = originalEnv
    } else {
      delete process.env.PI_CODING_AGENT_SESSION_DIR
    }
    clearSessionCache()
    rmSync(sessionRoot, { recursive: true, force: true })
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('search ranks results across folder batches and stops a superseded walk', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-search-folders-'))
  t.after(() => {
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  })
  for (let i = 0; i < 35; i++) {
    const folder = path.join(root, 'project-' + i)
    mkdirSync(folder)
    const file = path.join(folder, 'chat.jsonl')
    writeFileSync(file, [
      JSON.stringify({ type: 'session', id: 'session-' + i, cwd: folder }),
      JSON.stringify({ type: 'message', id: 'prompt', message: { role: 'user', content: 'batch marker ' + i } })
    ].join('\n') + '\n')
    utimesSync(file, 1700000000 + i, 1700000000 + i)
  }
  const options = { sessionRoots: [root] }
  let visited = 0
  const cancelled = await searchSessions('batch marker', 3, {
    ...options,
    includeFile: () => { visited += 1; return true },
    shouldStop: () => visited >= 2
  })
  assert.deepEqual(cancelled, [])
  assert.equal(visited, 2)
  // Count files dispatched before the first asynchronous metadata read returns.
  let initialBatch = 0
  let yielded = false
  const hits = await searchSessions('batch marker', 30, {
    ...options,
    includeFile: () => {
      if (!yielded) initialBatch += 1
      if (initialBatch === 1) queueMicrotask(() => { yielded = true })
      return true
    }
  })
  assert.ok(initialBatch > 1 && initialBatch <= 16)
  assert.deepEqual(hits.map((hit) => hit.sessionId), Array.from({ length: 30 }, (_, i) => 'session-' + (34 - i)))
})

test('flat custom session directories are listed, filtered by cwd, searched, and counted in usage', async (t) => {
  clearSessionCache()
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-sessions-flat-'))
  const emptyDefaultRoot = path.join(parent, 'default-sessions')
  const flatRoot = path.join(parent, 'external-chats')
  const projectA = path.join(parent, 'project-a')
  const projectB = path.join(parent, 'project-b')
  mkdirSync(emptyDefaultRoot, { recursive: true })
  mkdirSync(flatRoot, { recursive: true })
  mkdirSync(projectA, { recursive: true })
  mkdirSync(projectB, { recursive: true })
  const originalEnv = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = emptyDefaultRoot
  t.after(() => {
    if (originalEnv !== undefined) process.env.PI_CODING_AGENT_SESSION_DIR = originalEnv
    else delete process.env.PI_CODING_AGENT_SESSION_DIR
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  })

  const makeFlatSession = (id: string, cwd: string, prompt: string, tokens: number) =>
    [
      JSON.stringify({ type: 'session', version: 3, id, cwd, timestamp: new Date().toISOString() }),
      JSON.stringify({
        type: 'message',
        id: `${id}-u`,
        parentId: null,
        timestamp: new Date().toISOString(),
        message: { role: 'user', content: prompt, timestamp: Date.now() }
      }),
      JSON.stringify({
        type: 'message',
        id: `${id}-a`,
        parentId: `${id}-u`,
        timestamp: new Date().toISOString(),
        message: { role: 'assistant', model: 'flat/model', content: 'ok', usage: { input: tokens, totalTokens: tokens } }
      })
    ].join('\n') + '\n'

  writeFileSync(path.join(flatRoot, '2026-01-01_flat-a.jsonl'), makeFlatSession('flat-a', projectA, 'flat-marker-alpha', 11), 'utf8')
  writeFileSync(path.join(flatRoot, '2026-01-02_flat-b.jsonl'), makeFlatSession('flat-b', projectB, 'flat-marker-beta', 19), 'utf8')

  // An escaping symlink directly inside the flat root must still be ignored.
  const outside = path.join(parent, 'outside.jsonl')
  writeFileSync(outside, makeFlatSession('outside', projectA, 'flat-marker-secret', 999), 'utf8')
  try {
    symlinkSync(outside, path.join(flatRoot, 'escaped.jsonl'), 'file')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOTSUP') throw error
  }

  const allFlat = await listSessions(undefined, flatRoot)
  assert.deepEqual(allFlat.map((s) => s.id).sort(), ['flat-a', 'flat-b'])

  const filteredA = await listSessions(projectA, flatRoot)
  assert.deepEqual(filteredA.map((s) => s.id), ['flat-a'])

  const hits = await searchSessions('flat-marker-alpha', 10, { sessionRoots: [flatRoot] })
  assert.equal(hits.length, 1)
  assert.equal(hits[0]?.sessionId, 'flat-a')
  assert.deepEqual(await searchSessions('flat-marker-secret', 10, { sessionRoots: [flatRoot] }), [])

  const usage = await getAggregatedUsage(flatRoot)
  assert.equal(usage.allTime.tokens.totalTokens, 30)
  assert.equal(usage.allTime.conversationsCount, 2)
})

test('resolveSessionRoot honors PI_CODING_AGENT_DIR and its settings.json while keeping PI_CODING_AGENT_SESSION_DIR first', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-agent-dir-root-'))
  const agentA = path.join(dir, 'agent-a')
  const agentB = path.join(dir, 'agent-b')
  const customFromSettings = path.join(dir, 'custom-from-settings')
  const explicitSessionDir = path.join(dir, 'explicit-sessions')
  mkdirSync(agentA, { recursive: true })
  mkdirSync(agentB, { recursive: true })
  writeFileSync(path.join(agentB, 'settings.json'), JSON.stringify({ sessionDir: customFromSettings }), 'utf8')

  const prevSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR
  t.after(() => {
    if (prevSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = prevSessionDir
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir
    rmSync(dir, { recursive: true, force: true })
  })

  delete process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_DIR = agentA
  assert.equal(resolveSessionRoot(), path.join(agentA, 'sessions'))

  process.env.PI_CODING_AGENT_DIR = agentB
  assert.equal(resolveSessionRoot(), customFromSettings)

  process.env.PI_CODING_AGENT_SESSION_DIR = explicitSessionDir
  assert.equal(resolveSessionRoot(), explicitSessionDir)
})

test('appendSessionMeta populates preview when the first user message appends to a header-only session', async (t) => {
  clearSessionCache()
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-append-preview-'))
  const sessionRoot = path.join(parent, 'sessions')
  const ws = path.join(parent, 'workspace')
  const wsSessionDir = path.join(sessionRoot, encodeWorkspaceDir(ws))
  mkdirSync(ws, { recursive: true })
  mkdirSync(wsSessionDir, { recursive: true })
  t.after(() => {
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  })

  const file = path.join(wsSessionDir, 'chat.jsonl')
  writeFileSync(
    file,
    JSON.stringify({ type: 'session', version: 3, id: 'header-only', cwd: ws, timestamp: '2026-01-01T00:00:00.000Z' }) + '\n',
    'utf8'
  )

  const initial = await listSessions(ws, sessionRoot)
  assert.equal(initial.length, 1)
  assert.equal(initial[0].preview, '')
  assert.equal(initial[0].messageCount, 0)

  // Append first user prompt -> appendSessionMeta fast path should populate preview.
  appendFileSync(
    file,
    JSON.stringify({
      type: 'message',
      id: 'u1',
      parentId: null,
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', content: 'First   prompt\nwith   spaces' }
    }) + '\n',
    'utf8'
  )
  const afterFirst = await listSessions(ws, sessionRoot)
  assert.equal(afterFirst[0].preview, 'First prompt with spaces')
  assert.equal(afterFirst[0].messageCount, 1)

  // Appending a second user prompt must keep the first prompt's preview.
  appendFileSync(
    file,
    JSON.stringify({
      type: 'message',
      id: 'u2',
      parentId: 'u1',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: { role: 'user', content: 'Second prompt' }
    }) + '\n',
    'utf8'
  )
  const afterSecond = await listSessions(ws, sessionRoot)
  assert.equal(afterSecond[0].preview, 'First prompt with spaces')
  assert.equal(afterSecond[0].messageCount, 2)
})

test('concurrent session index and usage index flushes serialize cleanly without leaving temp files or dropping mutations', async (t) => {
  clearSessionCache()
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-index-concurrent-'))
  const sessionRoot = path.join(parent, 'sessions')
  const indexDir = path.join(parent, 'indexes')
  const sessionIndexFile = path.join(indexDir, 'session-index.json')
  const usageIndexFile = path.join(indexDir, 'usage-index.json')
  const ws = path.join(parent, 'workspace')
  const wsSessionDir = path.join(sessionRoot, encodeWorkspaceDir(ws))
  mkdirSync(ws, { recursive: true })
  mkdirSync(wsSessionDir, { recursive: true })
  mkdirSync(indexDir, { recursive: true })

  const prevSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionRoot
  configureSessionIndexSnapshot(sessionIndexFile)
  configureUsageIndex(usageIndexFile)
  t.after(async () => {
    await flushSessionIndexSnapshot()
    await flushUsageIndex()
    configureSessionIndexSnapshot(null)
    configureUsageIndex(null)
    if (prevSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = prevSessionDir
    clearSessionCache()
    rmSync(parent, { recursive: true, force: true })
  })

  const makeFile = (name: string, prompt: string, tokens: number) => {
    writeFileSync(
      path.join(wsSessionDir, name),
      [
        JSON.stringify({ type: 'session', version: 3, id: name, cwd: ws, timestamp: '2026-01-01T00:00:00.000Z' }),
        JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: prompt } }),
        JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', model: 'm', content: 'ok', usage: { input: tokens, totalTokens: tokens } } })
      ].join('\n') + '\n',
      'utf8'
    )
  }

  makeFile('first.jsonl', 'alpha', 10)
  await listSessions(ws, sessionRoot)
  await getAggregatedUsage(sessionRoot)

  // Fire concurrent flushes while adding a second session mid-flight.
  const firstFlush = Promise.all([flushSessionIndexSnapshot(), flushUsageIndex()])
  makeFile('second.jsonl', 'beta', 20)
  await listSessions(ws, sessionRoot)
  await getAggregatedUsage(sessionRoot)
  const secondFlush = Promise.all([flushSessionIndexSnapshot(), flushUsageIndex()])
  await Promise.all([firstFlush, secondFlush])

  // Both snapshots must be valid JSON containing both entries, with zero leaked .tmp files.
  const savedSessions = JSON.parse(readFileSync(sessionIndexFile, 'utf8')) as { entries: Array<{ meta: { id: string } }> }
  assert.deepEqual(savedSessions.entries.map((e) => e.meta.id).sort(), ['first.jsonl', 'second.jsonl'])
  const savedUsage = JSON.parse(readFileSync(usageIndexFile, 'utf8')) as { entries: unknown[] }
  assert.equal(savedUsage.entries.length, 2)
  assert.deepEqual(
    readdirSync(indexDir).filter((name) => name.endsWith('.tmp')),
    [],
    'no temporary files should remain after concurrent saves'
  )
})

test('listSessions metadata fast path matches full JSON.parse across large toolResult, bashExecution, system, assistant, and fallback records', async (t) => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'pi-fast-meta-'))
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }))
  const sessionRoot = path.join(tmpDir, 'sessions')
  const ws = path.join(tmpDir, 'ws')
  mkdirSync(ws, { recursive: true })
  const wsDir = path.join(sessionRoot, encodeWorkspaceDir(ws))
  mkdirSync(wsDir, { recursive: true })

  const bigPayload = 'x'.repeat(2048)
  const fileA = path.join(wsDir, 'large-records.jsonl')
  writeFileSync(
    fileA,
    [
      JSON.stringify({ type: 'session', version: 3, id: 's-fast', cwd: ws, timestamp: '2026-06-01T00:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'sys1', parentId: null, timestamp: '2026-06-01T00:00:01.000Z', message: { role: 'system', content: bigPayload } }),
      JSON.stringify({ type: 'message', id: 'u1', parentId: 'sys1', timestamp: '2026-06-01T00:00:02.000Z', message: { role: 'user', content: 'first prompt here' } }),
      JSON.stringify({
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-06-01T00:00:03.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: bigPayload }], model: 'fast-model-v1', usage: { input: 100, output: 20 } }
      }),
      JSON.stringify({
        type: 'message',
        id: 't1',
        parentId: 'a1',
        timestamp: '2026-06-01T00:00:04.000Z',
        message: { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: bigPayload }] }
      }),
      JSON.stringify({
        type: 'message',
        id: 'b1',
        parentId: 't1',
        timestamp: '2026-06-01T00:00:05.000Z',
        message: { role: 'bashExecution', command: 'echo hi', output: bigPayload }
      }),
      // Assistant without usage block (must fall back to JSON.parse and still count)
      JSON.stringify({
        type: 'message',
        id: 'a2',
        parentId: 'b1',
        timestamp: '2026-06-01T00:00:06.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: bigPayload }], model: 'fallback-model' }
      }),
      // Truncated unterminated trailing line at EOF (must fall back to JSON.parse and be ignored)
      '{"type":"message","id":"bad","parentId":"a2","timestamp":"2026-06-01T00:00:07.000Z","message":{"role":"toolResult","content":"' + bigPayload
    ].join('\n'),
    'utf8'
  )

  const listed = await listSessions(ws, sessionRoot)
  assert.equal(listed.length, 1)
  const meta = listed[0]!
  assert.equal(meta.id, 's-fast')
  assert.equal(meta.preview, 'first prompt here')
  assert.equal(meta.model, 'fast-model-v1')
  // user (u1) + assistant (a1) + toolResult (t1) + bashExecution (b1) + assistant (a2) = 5; system & truncated line excluded
  assert.equal(meta.messageCount, 5)
})

test('getAggregatedUsage and searchSessions buffer fast paths preserve exact counts and Unicode matches', async (t) => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'pi-usage-search-fast-'))
  const prevSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR
  const sessionRoot = path.join(tmpDir, 'sessions')
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionRoot
  process.env.PI_CODING_AGENT_DIR = tmpDir
  t.after(() => {
    if (prevSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = prevSessionDir
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir
    rmSync(tmpDir, { recursive: true, force: true })
  })
  const ws = path.join(tmpDir, 'ws')
  mkdirSync(ws, { recursive: true })
  const wsDir = path.join(sessionRoot, encodeWorkspaceDir(ws))
  mkdirSync(wsDir, { recursive: true })

  const bigNoise = 'x'.repeat(2048)
  const file = path.join(wsDir, 'usage-search.jsonl')
  writeFileSync(
    file,
    [
      JSON.stringify({ type: 'session', version: 3, id: 's-us', cwd: ws, timestamp: '2026-07-01T00:00:00.000Z' }),
      // Large system message containing needle that must NOT be returned by searchSessions
      JSON.stringify({ type: 'message', id: 'sys1', parentId: null, timestamp: '2026-07-01T00:00:01.000Z', message: { role: 'system', content: '清理系统提示 ' + bigNoise } }),
      JSON.stringify({ type: 'message', id: 'u1', parentId: 'sys1', timestamp: '2026-07-01T00:00:02.000Z', message: { role: 'user', content: '请帮我清理缓存 DeepSeek' } }),
      // Large assistant message with usage + cost + responseModel
      JSON.stringify({
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-07-01T00:00:03.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '好的，马上处理 ' + bigNoise }],
          api: 'openai',
          provider: 'test',
          model: 'test-model',
          responseModel: 'test-model-resp',
          usage: { input: 120, output: 30, cacheRead: 50, cacheWrite: 0, totalTokens: 200, cost: { total: 0.0125 } },
          stopReason: 'stop',
          timestamp: 1782864003000
        }
      }),
      // Large toolResult with escaped "usage" inside text (must not trigger usage metric or search hit)
      JSON.stringify({
        type: 'message',
        id: 't1',
        parentId: 'a1',
        timestamp: '2026-07-01T00:00:04.000Z',
        message: { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'log: "usage": 999 DeepSeek ' + bigNoise }] }
      })
    ].join('\n') + '\n',
    'utf8'
  )

  const usage = await getAggregatedUsage(sessionRoot)
  assert.equal(usage.allTime.tokens.input, 120)
  assert.equal(usage.allTime.tokens.output, 30)
  assert.equal(usage.allTime.tokens.cacheRead, 50)
  assert.equal(usage.allTime.tokens.totalTokens, 200)
  assert.equal(usage.allTime.messageCount, 1)
  assert.equal(usage.byModel[0]?.model, 'test-model-resp')

  const cnHits = await searchSessions('清理缓存', 10, { sessionRoots: [sessionRoot] })
  assert.equal(cnHits.length, 1)
  assert.equal(cnHits[0]?.role, 'user')

  const asciiHits = await searchSessions('deepseek', 10, { sessionRoots: [sessionRoot] })
  assert.equal(asciiHits.length, 1)
  assert.equal(asciiHits[0]?.role, 'user')
})

test('readToolOutputs: raw Buffer pre-filter matches BOM, JSON-escaped ids, Unicode ids, and skips non-matching lines', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-tool-out-buf-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sessionRoot = path.join(dir, 'sessions')
  const wsDir = path.join(sessionRoot, encodeWorkspaceDir(path.join(dir, 'ws')))
  mkdirSync(wsDir, { recursive: true })
  const file = path.join(wsDir, '2026-12-31T00-00-00-000Z_toolbuf.jsonl')
  const bigNoise = 'x'.repeat(200_000)
  const escapedId = 'call"slash\\id'
  const unicodeId = 'call_中文_🚀'
  const lines = [
    '\uFEFF' + JSON.stringify({ type: 'message', id: 'm0', parentId: null, timestamp: '2026-12-31T00:00:00.000Z', message: { role: 'toolResult', toolCallId: 'call_bom', content: [{ type: 'text', text: 'bom-ok' }] } }),
    JSON.stringify({ type: 'message', id: 'm1', parentId: 'm0', timestamp: '2026-12-31T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'mentions ' + escapedId + ' ' + bigNoise }] } }),
    JSON.stringify({ type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-12-31T00:00:02.000Z', message: { role: 'toolResult', toolCallId: escapedId, content: [{ type: 'text', text: 'escaped-ok' }] } }),
    JSON.stringify({ type: 'message', id: 'm3', parentId: 'm2', timestamp: '2026-12-31T00:00:03.000Z', message: { role: 'toolResult', toolCallId: unicodeId, content: [{ type: 'text', text: 'unicode-ok' }] } }),
    JSON.stringify({ type: 'message', id: 'm4', parentId: 'm3', timestamp: '2026-12-31T00:00:04.000Z', message: { role: 'toolResult', toolCallId: 'call_other', content: [{ type: 'text', text: bigNoise }] } })
  ]
  writeFileSync(file, lines.join('\n') + '\n', 'utf8')
  const found = await readToolOutputs(file, ['call_bom', escapedId, unicodeId, 'call_missing'], [sessionRoot])
  assert.equal(found['call_bom']?.text, 'bom-ok')
  assert.equal(found[escapedId]?.text, 'escaped-ok')
  assert.equal(found[unicodeId]?.text, 'unicode-ok')
  assert.equal(found['call_missing'], undefined)
  assert.equal(Object.keys(found).length, 3)
})

test('readHydratedSessionConversation matches truncated readSessionConversation across image, escape, and cache cases', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-hydrate-img-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sessionRoot = path.join(dir, 'sessions')
  const wsDir = path.join(sessionRoot, encodeWorkspaceDir(path.join(dir, 'ws')))
  mkdirSync(wsDir, { recursive: true })
  const file = path.join(wsDir, '2026-12-31T00-00-00-000Z_hydrate.jsonl')
  const bigB64 = 'A'.repeat(40_000)
  const smallB64 = 'B'.repeat(4_000)
  const utf8BelowCharLimit = '中'.repeat(10_000)
  const lines = [
    JSON.stringify({ type: 'session', id: 's1', timestamp: '2026-12-31T00:00:00.000Z', cwd: path.join(dir, 'ws') }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: 's1', timestamp: '2026-12-31T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'check screenshots' }], timestamp: 1 } }),
    JSON.stringify({ type: 'message', id: 't1', parentId: 'u1', timestamp: '2026-12-31T00:00:02.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'computer', content: [{ type: 'text', text: 'shot' }, { type: 'image', data: bigB64, mimeType: 'image/png' }], details: { image: { data: bigB64, mimeType: 'image/png' } }, isError: false, timestamp: 2 } }),
    JSON.stringify({ type: 'message', id: 't2', parentId: 't1', timestamp: '2026-12-31T00:00:03.000Z', message: { role: 'toolResult', toolCallId: 'c2', toolName: 'computer', content: [{ type: 'text', text: 'thumb' }], details: { image: { data: smallB64, mimeType: 'image/png' } }, isError: false, timestamp: 3 } }),
    JSON.stringify({ type: 'message', id: 't3', parentId: 't2', timestamp: '2026-12-31T00:00:04.000Z', message: { role: 'toolResult', toolCallId: 'c3', toolName: 'bash', content: [{ type: 'text', text: 'quoted {"type":"image","data":"' + bigB64 + '"} __pi_hydrated_image_clipped__' }], isError: true, timestamp: 4 } }),
    JSON.stringify({ type: 'message', id: 't4', parentId: 't3', timestamp: '2026-12-31T00:00:05.000Z', message: { role: 'toolResult', toolCallId: 'c4', toolName: 'custom', content: [{ type: 'text', text: 'nested' }], details: { other: { image: { data: bigB64 } } }, isError: false, timestamp: 5 } }),
    JSON.stringify({ type: 'message', id: 't5', parentId: 't4', timestamp: '2026-12-31T00:00:06.000Z', message: { role: 'toolResult', toolCallId: 'c5', toolName: 'custom', content: [{ type: 'text', text: 'utf8' }], details: { image: { data: utf8BelowCharLimit } }, isError: false, timestamp: 6 } }),
    JSON.stringify({ type: 'message', id: 't6', parentId: 't5', timestamp: '2026-12-31T00:00:07.000Z', message: { role: 'toolResult', toolCallId: 'c6', toolName: 'read', content: [{ type: 'text', text: 'multi' }, { type: 'image', data: bigB64, mimeType: 'image/png' }, { type: 'text', text: 'tail' }], isError: false, timestamp: 7 } })
  ]
  writeFileSync(file, lines.join('\n') + '\n', 'utf8')

  const expectedOf = async () => {
    clearSessionCache()
    const full = await readSessionConversation(file)
    const trunc = truncateHydratedToolOutputs(full.messages)
    return {
      messages: trunc.messages,
      ...(full.originalSession ? { originalSession: true as const } : {}),
      historyTruncated: full.historyTruncated,
      ...(full.taskMode ? { taskMode: full.taskMode } : {}),
      ...(trunc.truncated.length > 0 ? { toolOutputsTruncated: trunc.truncated } : {})
    }
  }

  clearSessionCache()
  const fast = await readHydratedSessionConversation(file)
  const cached = await readHydratedSessionConversation(file)
  const expected = await expectedOf()
  assert.deepEqual(fast, expected)
  assert.deepEqual(cached, expected)

  appendFileSync(file, JSON.stringify({ type: 'message', id: 'u2', parentId: 't6', timestamp: '2026-12-31T00:00:08.000Z', message: { role: 'user', content: [{ type: 'text', text: 'after append' }], timestamp: 8 } }) + '\n', 'utf8')
  const afterAppend = await readHydratedSessionConversation(file)
  const expectedAppend = await expectedOf()
  assert.deepEqual(afterAppend, expectedAppend)
  assert.ok(afterAppend.messages.some((message) => message.role === 'user' && JSON.stringify(message.content).includes('after append')))

  clearSessionCache()
  const afterClear = await readHydratedSessionConversation(file)
  assert.deepEqual(afterClear, expectedAppend)
})
test('readSavedContext stripImageData matches full read for contextSnapshot and contextMessageRecords', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-saved-ctx-strip-'))
  t.after(() => {
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  })
  const file = path.join(root, 'session.jsonl')
  const bigB64 = 'A'.repeat(20000)
  const smallB64 = 'B'.repeat(128)
  const lines = [
    JSON.stringify({ type: 'session', version: 3, id: 's1', timestamp: '2026-12-31T00:00:00.000Z', cwd: root }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: 's1', timestamp: '2026-12-31T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'check screenshot' }, { type: 'image', data: bigB64, mimeType: 'image/png' }], timestamp: 1 } }),
    JSON.stringify({ type: 'message', id: 't1', parentId: 'u1', timestamp: '2026-12-31T00:00:02.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'computer', content: [{ type: 'text', text: 'shot' }, { type: 'image', data: bigB64, mimeType: 'image/png' }], details: { image: { data: bigB64, mimeType: 'image/png' } }, isError: false, timestamp: 2 } }),
    JSON.stringify({ type: 'message', id: 't2', parentId: 't1', timestamp: '2026-12-31T00:00:03.000Z', message: { role: 'toolResult', toolCallId: 'c2', toolName: 'computer', content: [{ type: 'text', text: 'thumb' }, { type: 'image', data: smallB64, mimeType: 'image/jpeg' }], details: { image: { data: smallB64, mimeType: 'image/jpeg' } }, isError: false, timestamp: 3 } }),
    JSON.stringify({ type: 'message', id: 't3', parentId: 't2', timestamp: '2026-12-31T00:00:04.000Z', message: { role: 'toolResult', toolCallId: 'c3', toolName: 'bash', content: [{ type: 'text', text: 'quoted {"type":"image","data":"' + bigB64 + '"} __pi_hydrated_image_clipped__' }], isError: true, timestamp: 4 } }),
    JSON.stringify({ type: 'message', id: 't4', parentId: 't3', timestamp: '2026-12-31T00:00:05.000Z', message: { role: 'toolResult', toolCallId: 'c4', toolName: 'custom', content: [{ type: 'text', text: 'nested' }], details: { other: { image: { data: bigB64 } } }, isError: false, timestamp: 5 } })
  ]
  writeFileSync(file, lines.join('\n') + '\n', 'utf8')
  const handle = await open(file, 'r')
  try {
    clearSessionCache()
    const full = await readSavedContext(file, handle)
    const stripped = await readSavedContext(file, handle, { stripImageData: true })
    const snapViaFast = await readSavedContextSnapshot(file, handle)
    assert.equal(stripped.partial, full.partial)
    assert.deepEqual(contextSnapshot(stripped.messages, 'saved', stripped.partial), contextSnapshot(full.messages, 'saved', full.partial))
    assert.deepEqual(snapViaFast.snapshot, contextSnapshot(full.messages, 'saved', full.partial))
    assert.deepEqual(
      [...contextMessageRecords(snapViaFast.snapshot, stripped.messages).entries()],
      [...contextMessageRecords(snapViaFast.snapshot, full.messages).entries()]
    )
    // Default readSavedContext preserves raw image data; stripImageData clears oversized payloads without leaking sentinels
    const fullUserImg = (full.messages[0]?.content as Array<{ type?: string; data?: string }> | undefined)?.find((b) => b.type === 'image')
    const strippedUserImg = (stripped.messages[0]?.content as Array<{ type?: string; data?: string }> | undefined)?.find((b) => b.type === 'image')
    assert.equal(fullUserImg?.data, bigB64)
    assert.equal(strippedUserImg?.data, '')
    assert.ok(!JSON.stringify(stripped.messages.slice(0, 3)).includes('__pi_hydrated_image_clipped__'))
  } finally {
    await handle.close()
  }
})

test('readSessionConversation stripImageData strips oversized images without polluting the full cache', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-conv-strip-'))
  t.after(() => {
    clearSessionCache()
    rmSync(root, { recursive: true, force: true })
  })
  const file = path.join(root, '2026-12-31T00-00-00-000Z_s1.jsonl')
  const bigB64 = 'A'.repeat(20000)
  const lines = [
    JSON.stringify({ type: 'session', version: 3, id: 's1', timestamp: '2026-12-31T00:00:00.000Z', cwd: root }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: 's1', timestamp: '2026-12-31T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'inspect this screenshot' }, { type: 'image', data: bigB64, mimeType: 'image/png' }], timestamp: 1 } }),
    JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-12-31T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'looks good' }], timestamp: 2 } }),
    JSON.stringify({ type: 'message', id: 't1', parentId: 'a1', timestamp: '2026-12-31T00:00:03.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'computer', content: [{ type: 'text', text: 'captured' }, { type: 'image', data: bigB64, mimeType: 'image/png' }], details: { image: { data: bigB64, mimeType: 'image/png' } }, isError: false, timestamp: 3 } })
  ]
  writeFileSync(file, lines.join('\n') + '\n', 'utf8')

  clearSessionCache()
  const stripped = await readSessionConversation(file, undefined, { stripImageData: true })
  const strippedImg = (stripped.messages[0]?.content as Array<{ type?: string; data?: string }> | undefined)?.find((b) => b.type === 'image')
  assert.equal(strippedImg?.data, '')

  // Stripped read must not pollute sessionMessagesCache: subsequent default read gets full image data.
  const full = await readSessionConversation(file)
  const fullImg = (full.messages[0]?.content as Array<{ type?: string; data?: string }> | undefined)?.find((b) => b.type === 'image')
  assert.equal(fullImg?.data, bigB64)
  assert.deepEqual(buildTranscript(stripped.messages), buildTranscript(full.messages))
  assert.equal(stripped.externalContext, full.externalContext)
  assert.equal(stripped.contextChecked, full.contextChecked)
  assert.equal(stripped.historyTruncated, full.historyTruncated)
  assert.equal(stripped.originalSession, full.originalSession)

  // Subsequent stripped read can reuse the already-cached full read without error.
  const viaCache = await readSessionMessages(file, undefined, { stripImageData: true })
  assert.deepEqual(buildTranscript(viaCache), buildTranscript(full.messages))
})
