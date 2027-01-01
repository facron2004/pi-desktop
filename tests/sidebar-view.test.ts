import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SessionMeta } from '@shared/types'
import {
  buildAttentionSignature,
  filterByArchive,
  flatSessions,
  groupArchivedByProject,
  projectDepths,
  sortByMode,
  windowSessions
} from '../src/renderer/src/lib/sidebar-view'
import { sessionIndex } from '../src/renderer/src/lib/live-sessions'

const session = (file: string, updatedAt: number): SessionMeta => ({
  file,
  cwd: 'C:/work/project',
  name: file,
  updatedAt,
  createdAt: updatedAt
} as SessionMeta)

test('archive filter hides, shows or isolates archived conversations by path', () => {
  const rows = [session('C:/work/a.jsonl', 3), session('C:/work/b.jsonl', 2)]
  const archived = new Set(['c:\\WORK\\b.JSONL'])

  assert.deepEqual(filterByArchive(rows, archived, 'hidden').map((s) => s.file), [rows[0]!.file])
  assert.deepEqual(filterByArchive(rows, archived, 'all').map((s) => s.file), rows.map((s) => s.file))
  assert.deepEqual(filterByArchive(rows, archived, 'archived').map((s) => s.file), [rows[1]!.file])
  assert.equal(rows.length, 2)
})

test('updated sorting reorders projects and their conversations without mutating the input', () => {
  const old = session('C:/work/old.jsonl', 10)
  const newOne = session('C:/work/new.jsonl', 30)
  const projects = [
    { path: 'a', lastOpenedAt: 20, sessions: [old] },
    { path: 'b', lastOpenedAt: 25, sessions: [newOne] }
  ]

  assert.deepEqual(sortByMode(projects, 'manual'), projects)
  const updated = sortByMode(projects, 'updated')
  assert.deepEqual(updated.map((p) => p.path), ['b', 'a'])
  assert.equal(projects[0]!.sessions[0], old, 'the source list is unchanged')
  assert.notEqual(updated[0]!.sessions, projects[1]!.sessions)

  const mixed = [{ path: 'x', lastOpenedAt: 0, sessions: [old, newOne] }]
  assert.deepEqual(
    sortByMode(mixed, 'updated')[0]!.sessions.map((s) => s.file),
    [newOne.file, old.file]
  )
})

test('tree depth counts normalized parents but skips empty and partial prefixes', () => {
  const paths = ['/dev/app/sub', '/dev/apple', '/', '/dev/App/', '/dev/app']
  const depths = projectDepths(paths.map((path) => ({ path })))
  assert.equal(depths.get('/dev/app/sub'), 2)
  assert.equal(depths.get('/dev/apple'), 0)
  assert.equal(depths.get('/dev/app'), 0)
})

test('workspace tree derives depth from containing project folders', () => {
  const projects = [
    { path: 'C:\\Dev\\root' },
    { path: 'C:/dev/root/sub' },
    { path: 'C:/dev/root/sub/deep' },
    { path: 'D:/elsewhere' }
  ]
  const depths = projectDepths(projects)
  assert.equal(depths.get('c:/dev/root'), 0)
  assert.equal(depths.get('c:/dev/root/sub'), 1)
  assert.equal(depths.get('c:/dev/root/sub/deep'), 2)
  assert.equal(depths.get('d:/elsewhere'), 0)
})

test('the single list is one newest-first column', () => {
  const rows = [session('older', 5), session('newest', 20), session('middle', 10)]
  assert.deepEqual(flatSessions(rows).map((s) => s.file), ['newest', 'middle', 'older'])
  assert.equal(rows[0]!.file, 'older')
})

const inProject = (file: string, cwd: string, updatedAt: number): SessionMeta => ({
  ...session(file, updatedAt),
  cwd
})

test('archived conversations are grouped by the project they came from', () => {
  const rows = [
    inProject('a-old', 'C:/work/alpha', 10),
    inProject('b-new', 'C:/work/beta', 30),
    inProject('a-new', 'C:/work/alpha', 40),
    inProject('b-old', 'C:/work/beta', 20)
  ]
  const groups = groupArchivedByProject(rows, {
    projectName: (path) => ({ 'c:/work/alpha': 'Alpha', 'c:/work/beta': 'Beta' })[
      path.replace(/\\/g, '/').toLowerCase()
    ],
    projectlessName: 'No project',
    order: ['C:\\work\\alpha', 'C:/work/beta']
  })

  // The caller's project order wins over newest activity.
  assert.deepEqual(groups.map((group) => group.key), ['c:/work/alpha', 'c:/work/beta'])
  assert.deepEqual(groups.map((group) => group.name), ['Alpha', 'Beta'])
  // Inside a group the newest conversation is on top.
  assert.deepEqual(groups[0]!.sessions.map((s) => s.file), ['a-new', 'a-old'])
  assert.deepEqual(groups[1]!.sessions.map((s) => s.file), ['b-new', 'b-old'])
})

test('archived groups fall back to the folder name and put projectless chats last', () => {
  const rows = [
    inProject('loose', 'C:/work/unknown', 5),
    inProject('chat', '', 99),
    inProject('named', 'C:/work/alpha', 1)
  ]
  const groups = groupArchivedByProject(rows, {
    projectName: (path) => (path.toLowerCase().includes('alpha') ? 'Alpha' : undefined),
    projectlessName: 'No project',
    order: ['C:/work/alpha']
  })

  // A known project keeps its place; a folder the order does not name still gets
  // a heading from its own folder name and follows; chats with no folder close it.
  assert.deepEqual(groups.map((group) => group.name), ['Alpha', 'unknown', 'No project'])
  assert.deepEqual(groups.map((group) => group.sessions.length), [1, 1, 1])
  assert.equal(groups[2]!.key, '')
})

test('folders outside the project order come newest-first, and no rows make no groups', () => {
  const rows = [
    inProject('older-folder', 'C:/work/one', 10),
    inProject('newer-folder', 'C:/work/two', 50)
  ]
  const groups = groupArchivedByProject(rows, { projectlessName: 'No project' })
  assert.deepEqual(groups.map((group) => group.name), ['two', 'one'])
  assert.deepEqual(groupArchivedByProject([], { projectlessName: 'No project' }), [])
})

test('a long column mounts its first page, and keeps the conversation that needs to stay', () => {
  const rows = Array.from({ length: 6_000 }, (_, index) => session(`C:/work/${index}.jsonl`, index))
  const untouched = windowSessions(rows, 40)
  assert.equal(untouched.rows.length, 40)
  assert.equal(untouched.hidden, 5_960)
  assert.equal(untouched.rows[0], rows[0])
  assert.equal(untouched.rows[39], rows[39])

  const kept = windowSessions(rows, 40, (row) => row.file.endsWith('/5000.jsonl') || row.file.endsWith('/3.jsonl'))
  assert.equal(kept.rows.length, 41)
  assert.equal(kept.hidden, 5_959)
  assert.equal(kept.rows[40]?.file, rows[5000]?.file)
  // A row already on the page is not mounted twice.
  assert.equal(kept.rows.filter((row) => row.file === rows[3]?.file).length, 1)

  const page = rows.slice(0, 12)
  const short = windowSessions(page, 40)
  assert.equal(short.rows, page)
  assert.equal(short.hidden, 0)
})

test('filterByArchive fast-paths an empty archive set without mutating input', () => {
  const rows = [session('C:/work/a.jsonl', 3), session('C:/work/b.jsonl', 2)]
  const empty = new Set<string>()
  const hidden = filterByArchive(rows, empty, 'hidden')
  assert.deepEqual(hidden, rows)
  assert.notEqual(hidden, rows)
  assert.deepEqual(filterByArchive(rows, empty, 'archived'), [])
  assert.deepEqual(filterByArchive(rows, empty, 'all'), rows)
})

test('buildAttentionSignature resolves attention cwds via sessionIndex without scanning all sessions', () => {
  const rows = Array.from({ length: 200 }, (_, i) =>
    inProject(`C:\\work\\p${i % 4}\\s-${i}.jsonl`, `C:\\work\\p${i % 4}`, 1_000 - i)
  )
  let fileReads = 0
  const tracked = rows.map((row) => ({
    ...row,
    get file() {
      fileReads += 1
      return row.file
    }
  }))
  sessionIndex(tracked)
  fileReads = 0

  const archived = new Set(['c:/work/p2/s-10.jsonl'])
  const sig = buildAttentionSignature(
    tracked,
    {
      [rows[5].file]: { isStreaming: true, status: {} },
      [rows[10].file]: { isStreaming: true, status: {} }, // archived -> skipped
      'draft:live': { isStreaming: true, status: {} },
      'draft:side:abc': { isStreaming: true, status: { cwd: 'C:\\work\\p0' } } // side -> skipped
    },
    'C:\\work\\active',
    {
      [rows[12].file]: 'error',
      [rows[5].file]: 'unread' // shadowed by live thread
    },
    archived,
    'C:\\work\\projectless'
  )

  assert.equal(fileReads, 0, 'warm buildAttentionSignature should not re-scan session files')
  assert.ok(sig.includes(`${rows[5].file}\u0000running\u0000c:/work/p1`))
  assert.ok(sig.includes(`${rows[12].file}\u0000error\u0000c:/work/p0`))
  assert.ok(sig.includes('draft:live\u0000running\u0000c:/work/active'))
  assert.equal(sig.includes(rows[10].file), false)
  assert.equal(sig.includes('draft:side:abc'), false)

  // Projectless root is stripped from project indicators.
  const projectlessSig = buildAttentionSignature(
    tracked,
    { 'draft:free': { isStreaming: true, status: { cwd: 'c:/work/projectless/' } } },
    undefined,
    {},
    new Set(),
    'C:\\work\\projectless'
  )
  assert.equal(projectlessSig, 'draft:free\u0000running\u0000')
})

test('filterByArchive handles empty session lists and mixed-case Windows paths consistently', () => {
  const sessions = [
    { id: '1', file: 'C:\\Users\\Me\\.pi\\a.jsonl', cwd: 'E:\\Proj\\Alpha', title: 'A', createdAt: 1, updatedAt: 10 },
    { id: '2', file: 'C:\\Users\\Me\\.pi\\b.jsonl', cwd: 'E:\\Proj\\Alpha', title: 'B', createdAt: 2, updatedAt: 20 }
  ]
  const archived = new Set(['c:/users/me/.pi/a.jsonl'])
  assert.deepEqual(filterByArchive([], archived, 'hidden'), [])
  assert.deepEqual(filterByArchive(sessions, archived, 'hidden').map((s) => s.id), ['2'])
  assert.deepEqual(filterByArchive(sessions, archived, 'archived').map((s) => s.id), ['1'])
  // In-place Set mutation must still be reflected on subsequent calls.
  archived.delete('c:/users/me/.pi/a.jsonl')
  archived.add('C:\\USERS\\ME\\.PI\\B.JSONL')
  assert.deepEqual(filterByArchive(sessions, archived, 'hidden').map((s) => s.id), ['1'])
})
