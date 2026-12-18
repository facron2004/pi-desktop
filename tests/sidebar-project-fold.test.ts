import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import {
  projectExpanded,
  readCollapsedProjects,
  toggleCollapsedProject,
  writeCollapsedProjects
} from '../src/renderer/src/lib/sidebar-project-fold'
import {
  rememberRestoreReveal,
  resetRevealMemoryForTests,
  revealAction,
  seenReveal,
  takeRestoreReveal
} from '../src/renderer/src/lib/sidebar-reveal'

function fakeStore(): {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  data: Map<string, string>
} {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value) }
  }
}

test('a project starts open and remembers that it was folded', () => {
  const store = fakeStore()
  assert.deepEqual(readCollapsedProjects(store), new Set())
  assert.equal(projectExpanded(readCollapsedProjects(store), 'C:/work/app', false), true)

  const folded = toggleCollapsedProject(readCollapsedProjects(store), 'C:/work/app')
  writeCollapsedProjects(folded, store)
  // The next launch is a new reader over the same storage.
  const reloaded = readCollapsedProjects(store)
  assert.equal(projectExpanded(reloaded, 'C:/work/app', false), false)
  assert.equal(projectExpanded(reloaded, 'C:/work/other', false), true)

  const reopened = toggleCollapsedProject(reloaded, 'C:/work/app')
  writeCollapsedProjects(reopened, store)
  assert.deepEqual([...readCollapsedProjects(store)], [])
})

test('two spellings of one folder are one fold', () => {
  const store = fakeStore()
  writeCollapsedProjects(['C:\\Work\\App\\'], store)
  const folded = readCollapsedProjects(store)
  assert.deepEqual([...folded], ['c:/work/app'])
  assert.equal(projectExpanded(folded, 'c:/work/app', false), false)
  assert.equal(projectExpanded(folded, 'C:\\WORK\\APP\\', false), false)

  // Toggling with another spelling reopens the one row instead of adding a
  // second key that would never match.
  const reopened = toggleCollapsedProject(folded, 'C:/WORK/APP')
  assert.equal(projectExpanded(reopened, 'c:\\work\\app', false), true)
  writeCollapsedProjects(reopened, store)
  assert.deepEqual([...readCollapsedProjects(store)], [])
})

test('a filter opens a folded project without clearing the fold', () => {
  const store = fakeStore()
  writeCollapsedProjects(['c:/work/app'], store)
  const folded = readCollapsedProjects(store)
  assert.equal(projectExpanded(folded, 'c:/work/app', false), false)
  assert.equal(projectExpanded(folded, 'c:/work/app', true), true)
  assert.equal(folded.has('c:/work/app'), true, 'the filter must not erase the saved fold')
})

test('an unreadable or broken store means every project is open', () => {
  const broken = fakeStore()
  broken.setItem('pi-desktop.sidebar.collapsed-projects', '{not json')
  assert.deepEqual(readCollapsedProjects(broken), new Set())

  const wrongShape = fakeStore()
  wrongShape.setItem('pi-desktop.sidebar.collapsed-projects', '{"c:/work/app":true}')
  assert.deepEqual(readCollapsedProjects(wrongShape), new Set())

  // Only strings survive; the rest of the array is not a reason to forget it.
  const mixed = fakeStore()
  mixed.setItem('pi-desktop.sidebar.collapsed-projects', '["C:\\\\Work\\\\App", 7, null]')
  assert.deepEqual([...readCollapsedProjects(mixed)], ['c:/work/app'])

  // Writing never throws, even when the store refuses the value.
  const refusing = {
    getItem: () => null,
    setItem: () => { throw new Error('quota') }
  }
  assert.doesNotThrow(() => writeCollapsedProjects(['c:/work/app'], refusing))
})

const EMPTY_REVEAL = { key: null, identity: null }

test('a launch restore is remembered, not revealed', () => {
  assert.equal(revealAction('draft:one', 'client-one', EMPTY_REVEAL, true), 'remember')
})

test('the column already standing on a conversation skips it', () => {
  const seen = { key: 'draft:one', identity: 'client-one' }
  assert.equal(revealAction('draft:one', 'client-one', seen, false), 'skip')
})

test('a draft Pi wrote to disk is the same conversation', () => {
  const seen = { key: 'draft:one', identity: 'client-one' }
  // The key changes, but the thread's clientKey rides along.
  assert.equal(revealAction('C:/sessions/one.jsonl', 'client-one', seen, false), 'remember')
})

test('selecting another conversation reveals its project', () => {
  const seen = { key: 'draft:one', identity: 'client-one' }
  assert.equal(revealAction('C:/sessions/two.jsonl', 'client-two', seen, false), 'reveal')
})

test('a restore record is one-shot and a stale one never suppresses a reveal', () => {
  resetRevealMemoryForTests()
  rememberRestoreReveal('draft:restored', 'client-restored')
  // The reader was already somewhere else when the record was read: the stale
  // record is dropped, and that selection still opens its project.
  assert.equal(takeRestoreReveal('C:/sessions/other.jsonl'), null)
  assert.equal(
    revealAction(
      'C:/sessions/other.jsonl',
      'client-other',
      seenReveal(),
      takeRestoreReveal('C:/sessions/other.jsonl') !== null
    ),
    'reveal'
  )

  resetRevealMemoryForTests()
  rememberRestoreReveal('draft:restored', 'client-restored')
  assert.equal(takeRestoreReveal('draft:restored'), 'client-restored')
  assert.equal(takeRestoreReveal('draft:restored'), null)
})

const rendererRoot = path.resolve(process.cwd(), 'src', 'renderer', 'src')

test('the sidebar reads the saved folds at mount and saves every change', () => {
  const sidebar = readFileSync(path.join(rendererRoot, 'components', 'Sidebar.tsx'), 'utf8')
  assert.match(
    sidebar,
    /useState<Set<string>>\(\(\) =>\s*readCollapsedProjects\(\)\s*\)/,
    'the project folds must be read from storage when the sidebar mounts'
  )
  assert.match(
    sidebar,
    /useEffect\(\(\) => \{\s*writeCollapsedProjects\(collapsedProjects\)\s*\}, \[collapsedProjects\]\)/,
    'every fold change, from the row or from the reveal, must be saved'
  )
  assert.match(
    sidebar,
    /projectExpanded\(collapsedProjects, project\.path, Boolean\(needle\)\)/,
    'the row must paint the saved fold through the shared rule'
  )
  assert.match(
    sidebar,
    /toggleCollapsedProject\(current, project\.path\)/,
    'the row toggle must write the same normalised key the module saves'
  )
})

test('a launch restore is not a reveal and leaves the saved folds alone', () => {
  const sidebar = readFileSync(path.join(rendererRoot, 'components', 'Sidebar.tsx'), 'utf8')
  const store = readFileSync(path.join(rendererRoot, 'store', 'useAppStore.ts'), 'utf8')
  // The store records the conversation bootstrap restored under its stable
  // identity; the sidebar consumes that record instead of treating the first
  // conversation it sees as a selection.
  assert.match(store, /sourceAction\.startsWith\('restore-'\)/)
  assert.match(store, /rememberRestoreReveal\(activeKey, thread\.clientKey\)/)
  assert.match(sidebar, /const restoredIdentity = takeRestoreReveal\(key\)/)
  assert.match(
    sidebar,
    /revealAction\(key, identity, seenReveal\(\), restoredIdentity !== null\)/,
    'the reveal must ask what the app itself put on screen'
  )
  assert.match(sidebar, /rememberSeenReveal\(key, restoredIdentity \?\? identity\)/)
  // A real selection still reveals its row, and the mark lands only after the
  // row was scrolled into view; the restore guard must not have replaced that.
  assert.match(sidebar, /if \(!row\) return[\s\S]{0,160}rememberSeenReveal\(key, identity\)/)
  assert.match(
    sidebar,
    /row\.scrollIntoView\(\{ block: 'nearest' \}\)\s*\n\s*rememberSeenReveal\(key, identity\)/
  )
})
