import test from 'node:test'
import assert from 'node:assert/strict'
import {
  collectProjectDescriptors,
  collectProjects,
  overlayProjectsWithLiveSessions,
  sortProjects
} from '../src/renderer/src/lib/projects'
import { normalisePathKey, samePath } from '../src/renderer/src/lib/path'

test('normalisePathKey handles Windows backslashes, trailing slashes, and casing', () => {
  assert.equal(normalisePathKey('E:\\Program\\Pi Desktop\\'), 'e:/program/pi desktop')
  assert.equal(normalisePathKey('e:/Program/Pi Desktop'), 'e:/program/pi desktop')
  assert.equal(samePath('E:\\Program\\Pi Desktop', 'e:/program/pi desktop/'), true)
})

test('collectProjects deduplicates workspaces and sessions pointing to the same folder', () => {
  const workspaces = [
    {
      id: 'ws-1',
      path: 'E:\\Program\\Pi Desktop',
      name: 'Pi Desktop',
      lastOpenedAt: 1000
    }
  ]
  const sessions = [
    {
      id: 'sess-1',
      file: 'sess-1.json',
      cwd: 'e:/Program/Pi Desktop',
      updatedAt: 2000
    },
    {
      id: 'sess-2',
      file: 'sess-2.json',
      cwd: 'E:\\Program\\Pi Desktop\\',
      updatedAt: 3000
    }
  ]

  const projects = collectProjects(workspaces, sessions)
  assert.equal(projects.length, 1, 'Only one project should exist after deduplication')
  assert.equal(projects[0].name, 'Pi Desktop')
  assert.equal(projects[0].registered, true)
  assert.equal(projects[0].sessions.length, 2, 'Sessions should be merged into the single project')
})

test('sortProjects keeps creation order even when another project was opened later', () => {
  const projects = [
    {
      path: 'C:\\Users\\User\\Other',
      name: 'Other',
      registered: true,
      lastOpenedAt: 5000,
      sessions: []
    },
    {
      path: 'E:\\Program\\Pi Desktop',
      name: 'Pi Desktop',
      registered: true,
      lastOpenedAt: 1000,
      sessions: []
    }
  ]

  const sorted = sortProjects(projects, 'e:/Program/Pi Desktop/')
  assert.deepEqual(sorted.map((project) => project.name), ['Other', 'Pi Desktop'])
})

test('a removed project stays gone even when its conversations are still on disk', () => {
  const sessions = [
    { id: 's', file: 's.jsonl', cwd: 'E:\\Work\\demo', preview: 'hi', updatedAt: 1, messageCount: 1 }
  ]
  assert.equal(collectProjects([], sessions, ['e:/work/demo']).length, 0)
  const broughtBack = collectProjects(
    [{ id: 'w', path: 'E:\\Work\\demo', name: 'demo', lastOpenedAt: 1 }],
    sessions,
    ['e:/work/demo']
  )
  assert.equal(broughtBack.length, 1)
  assert.equal(broughtBack[0].registered, true)
  assert.equal(broughtBack[0].sessions.length, 1)
})

test('chats without a project do not create a project entry', () => {
  const sessions = [
    { id: 'chat', file: 'chat.jsonl', cwd: '', preview: 'General chat', updatedAt: 1, messageCount: 1 }
  ]
  assert.deepEqual(collectProjects([], sessions), [])
})

test('projectOrder keeps a session-only project in place when it becomes registered', () => {
  const sessions = [
    { id: 'a', file: 'a.jsonl', cwd: 'C:/alpha', preview: 'a', updatedAt: 30, messageCount: 1 },
    { id: 'b', file: 'b.jsonl', cwd: 'C:/beta', preview: 'b', updatedAt: 20, messageCount: 1 }
  ]
  const order = ['C:/alpha', 'C:/beta']

  assert.deepEqual(
    collectProjects([], sessions, [], order).map((project) => project.name),
    ['alpha', 'beta']
  )
  // Registering beta (as opening it does) must not move it ahead of alpha.
  assert.deepEqual(
    collectProjects(
      [{ id: 'beta', path: 'C:/beta', name: 'beta', lastOpenedAt: Date.now() }],
      sessions,
      [],
      order
    ).map((project) => project.name),
    ['alpha', 'beta']
  )
})

test('the order addWorkspace writes is the order the sidebar draws', () => {
  // `addWorkspace` puts a newly added folder in front of `projectOrder`; the
  // row list has to follow it, or the row would still look like it had been
  // appended to the end.
  const workspaces = [
    { id: 'alpha', path: 'C:/alpha', name: 'alpha', lastOpenedAt: 10 },
    { id: 'newest', path: 'C:/newest', name: 'newest', lastOpenedAt: 20 }
  ]
  assert.deepEqual(
    collectProjects(workspaces, [], [], ['C:/newest', 'C:/alpha']).map((project) => project.name),
    ['newest', 'alpha']
  )
})

test('a project missing from projectOrder joins at the end', () => {
  const sessions = [
    { id: 'a', file: 'a.jsonl', cwd: 'C:/alpha', preview: 'a', updatedAt: 30, messageCount: 1 },
    { id: 'b', file: 'b.jsonl', cwd: 'C:/beta', preview: 'b', updatedAt: 20, messageCount: 1 }
  ]

  assert.deepEqual(
    collectProjects([], sessions, [], ['C:/beta']).map((project) => project.name),
    ['beta', 'alpha']
  )
})

test('a project keeps its registered start date and falls back to its oldest conversation', () => {
  const sessions = [
    { id: 'a', file: 'a.jsonl', cwd: 'C:/alpha', preview: 'a', createdAt: 500, updatedAt: 900, messageCount: 1 },
    { id: 'b', file: 'b.jsonl', cwd: 'C:/beta', preview: 'b', updatedAt: 200, messageCount: 1 }
  ]

  const [alpha, beta] = collectProjects(
    // A folder registered before the field existed has no date of its own.
    [{ id: 'alpha', path: 'C:/alpha', name: 'alpha', lastOpenedAt: 10 }],
    sessions
  )
  assert.equal(alpha.createdAt, 500, 'A registered project falls back to its oldest conversation')
  assert.equal(beta.createdAt, 200, 'A conversation with no start date falls back to its last activity')

  const [dated] = collectProjects(
    [{ id: 'alpha', path: 'C:/alpha', name: 'alpha', lastOpenedAt: 10, createdAt: 100 }],
    sessions
  )
  assert.equal(dated.createdAt, 100, 'The registered date outranks the conversations')
})

test('collectProjectDescriptors matches collectProjects order and multi-folder deduplication', () => {
  const workspaces = [
    {
      id: 'alpha',
      path: 'C:\\Work\\Alpha',
      name: 'Alpha App',
      lastOpenedAt: 20,
      folders: ['C:\\Work\\Alpha', 'C:\\Work\\Alpha-Extra']
    }
  ]
  const sessions = [
    { id: 's1', file: 's1.jsonl', cwd: 'c:/work/alpha-extra/', updatedAt: 100, messageCount: 1 },
    { id: 's2', file: 's2.jsonl', cwd: 'C:/Work/Hidden', updatedAt: 90, messageCount: 1 },
    { id: 's3', file: 's3.jsonl', cwd: 'C:/Work/Beta', updatedAt: 80, messageCount: 1 },
    { id: 's4', file: 's4.jsonl', cwd: '', updatedAt: 70, messageCount: 1 }
  ]
  const hidden = ['c:/work/hidden']
  const order = ['C:/Work/Beta', 'C:/Work/Alpha']

  const full = collectProjects(workspaces, sessions, hidden, order)
  const descriptors = collectProjectDescriptors(workspaces, sessions, hidden, order)

  assert.deepEqual(
    descriptors,
    full.map((project) => ({ path: project.path, name: project.name }))
  )
  assert.deepEqual(descriptors.map((p) => p.name), ['Beta', 'Alpha App'])
})

test('overlayProjectsWithLiveSessions matches full collectProjects across existing, secondary, and new folders', () => {
  const workspaces = [
    {
      id: 'alpha',
      path: 'C:/work/alpha',
      name: 'Alpha',
      lastOpenedAt: 10,
      folders: ['C:/work/alpha', 'C:/work/alpha-sub']
    }
  ]
  const disk = [
    { id: 'd1', file: 'd1.jsonl', cwd: 'C:/work/alpha', createdAt: 100, updatedAt: 200, messageCount: 2 },
    { id: 'd2', file: 'd2.jsonl', cwd: 'C:/work/beta', createdAt: 150, updatedAt: 180, messageCount: 1 }
  ]
  const live = [
    { id: 'l1', file: 'draft:1', cwd: 'C:/work/alpha-sub', createdAt: 300, updatedAt: 300, messageCount: 1 },
    { id: 'l2', file: 'draft:2', cwd: 'C:/work/gamma', createdAt: 250, updatedAt: 250, messageCount: 1 },
    { id: 'l3', file: 'draft:3', cwd: 'C:/work/hidden', createdAt: 260, updatedAt: 260, messageCount: 1 }
  ]
  const hidden = ['C:/work/hidden']
  const order = ['C:/work/gamma', 'C:/work/alpha', 'C:/work/beta']

  const base = collectProjects(workspaces, disk, hidden, order)
  // Empty overlay reuses base project list directly.
  assert.equal(overlayProjectsWithLiveSessions(base, [], hidden, order), base)

  const overlaid = overlayProjectsWithLiveSessions(base, live, hidden, order)
  const expected = collectProjects(workspaces, [...live, ...disk], hidden, order)
  assert.deepEqual(overlaid, expected)

  // Multiple live sessions in the same brand-new unregistered folder must all
  // join that newly created project instead of dropping the 2nd+ session.
  const multiLive = [
    { id: 'n1', file: 'draft:n1', cwd: 'C:/work/brand-new', createdAt: 100, updatedAt: 200, messageCount: 1 },
    { id: 'n2', file: 'draft:n2', cwd: 'c:\\WORK\\brand-new\\', createdAt: 50, updatedAt: 300, messageCount: 2 }
  ]
  const multiOverlaid = overlayProjectsWithLiveSessions([], multiLive, [], [])
  const multiExpected = collectProjects([], multiLive, [], [])
  assert.deepEqual(multiOverlaid, multiExpected)
  assert.equal(multiOverlaid[0].sessions.length, 2)
})
