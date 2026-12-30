import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  clearFileScroll,
  readFileScroll,
  readPageFile,
  readTreeExpanded,
  rememberFileScroll,
  rememberPageFile,
  writeTreeExpanded
} from '../src/renderer/src/lib/panel-memory'

/**
 * Wave 11: a tool-panel page keeps its reading position.
 *
 * The panel draws one page at a time, so opening the terminal unmounted the
 * file page and everything in it: the folders the reader had opened in the
 * tree, and how far they had scrolled through a long file. A tab that forgets
 * that is not a tab; the state is presentation-only, so it lives outside the
 * store (a module map for scroll offsets, one localStorage record per project
 * for the tree's open folders).
 */

test('a file remembers how far it was read, within a bounded map', () => {
  clearFileScroll('a.ts')
  assert.equal(readFileScroll('a.ts'), 0)
  rememberFileScroll('a.ts', 412.6)
  assert.equal(readFileScroll('a.ts'), 413, 'the offset is rounded to whole pixels')
  rememberFileScroll('a.ts', 900)
  assert.equal(readFileScroll('a.ts'), 900, 'the newest position wins')
  // Junk cannot poison the map.
  rememberFileScroll('', 100)
  rememberFileScroll('b.ts', Number.NaN)
  rememberFileScroll('c.ts', -5)
  assert.equal(readFileScroll(''), 0)
  assert.equal(readFileScroll('b.ts'), 0)
  assert.equal(readFileScroll('c.ts'), 0)
  clearFileScroll('a.ts')
  assert.equal(readFileScroll('a.ts'), 0)
  // Bounded: the oldest entry leaves once the map is full.
  for (let index = 0; index < 205; index += 1) rememberFileScroll(`file-${index}.ts`, index + 1)
  assert.equal(readFileScroll('file-0.ts'), 0, 'the oldest entry is evicted')
  assert.equal(readFileScroll('file-204.ts'), 205)
})

test('the tree keeps its open folders per project root', () => {
  const store = new Map<string, string>()
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key)
    }
  })
  try {
    assert.deepEqual(readTreeExpanded('C:\\one'), [])
    writeTreeExpanded('C:\\one', ['C:\\one\\src', 'C:\\one\\src\\lib'])
    assert.deepEqual(readTreeExpanded('C:\\one'), ['C:\\one\\src', 'C:\\one\\src\\lib'])
    // Another root is another record.
    assert.deepEqual(readTreeExpanded('C:\\two'), [])
    writeTreeExpanded('C:\\two', ['C:\\two\\app'])
    assert.deepEqual(readTreeExpanded('C:\\one'), ['C:\\one\\src', 'C:\\one\\src\\lib'])
    // An empty set clears the record instead of storing "[]".
    writeTreeExpanded('C:\\one', [])
    assert.deepEqual(readTreeExpanded('C:\\one'), [])
    // A stored value that is not a list is ignored, not thrown.
    store.set('pi-desktop:tree-expanded:C:\\two', '{"nope":true}')
    assert.deepEqual(readTreeExpanded('C:\\two'), [])
  } finally {
    if (saved) Object.defineProperty(globalThis, 'localStorage', saved)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

test('an inspector page remembers which file was selected', () => {
  assert.equal(readPageFile('review:one'), null)
  rememberPageFile('review:one', 'b.txt')
  assert.equal(readPageFile('review:one'), 'b.txt')
  // A different conversation is a different review list.
  assert.equal(readPageFile('review:two'), null)
  rememberPageFile('review:two', 'c.txt')
  assert.equal(readPageFile('review:one'), 'b.txt')
  assert.equal(readPageFile('review:two'), 'c.txt')
  // Clearing the selection clears the record.
  rememberPageFile('review:one', null)
  assert.equal(readPageFile('review:one'), null)
  // An empty scope is not a record.
  rememberPageFile('', 'x.txt')
  assert.equal(readPageFile(''), null)
})

test('a page remembers which file was selected', () => {
  // The reviewer's place is the diff they were reading: a remount used to fall
  // back to the first changed file because the selection lived in component
  // state only. ReviewView (the File changes page's git fallback) and the
  // Inspector's conversation-changes pane both read/write this map.
  const review = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/ReviewView.tsx'),
    'utf8'
  )
  assert.match(review, /readPageFile\(selectionScope\)/)
  assert.match(review, /rememberPageFile\(selectionScope, next\)/)
  assert.match(review, /onClick=\{\(\) => selectPath\(file\.path\)\}/)

  const inspector = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/InspectorPanel.tsx'),
    'utf8'
  )
  assert.match(inspector, /readPageFile\(`changes:/)
  assert.match(inspector, /rememberPageFile\(`changes:/)
  assert.match(inspector, /onClick=\{\(\) => selectChangePath\(change\.path\)\}/)
})

test('the tree and the file viewer use that memory', () => {
  const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')
  const tree = read('src/renderer/src/components/FileTree.tsx')
  assert.match(tree, /useState<Set<string>>\(\(\) => new Set\(readTreeExpanded\(root\)\)\)/)
  // The restore reads the new project's own memory and hands it to the state,
  // so a switch still never carries the previous project's open folders over.
  assert.match(
    tree,
    /const restored = new Set\(readTreeExpanded\(root\)\)[\s\S]{0,600}?setExpanded\(restored\)/,
    'a project switch still empties the tree'
  )
  assert.match(tree, /writeTreeExpanded\(root, expanded\)/)
  assert.doesNotMatch(tree, /setExpanded\(new Set\(\)\)/, 'the reset still throws the open folders away')

  const viewer = read('src/renderer/src/components/FileViewer.tsx')
  assert.match(viewer, /rememberFileScroll\(key, node\.scrollTop\)/, 'the viewer never records a scroll offset')
  assert.match(viewer, /readFileScroll\(key\)/)
  assert.match(viewer, /const saved = line \? 0 : readFileScroll\(key\)/, 'a jump to a line must win over the remembered offset')

  const app = read('src/renderer/src/App.tsx')
  assert.match(
    app,
    /filesFileRef\.current = inspectorFileRef\.current/,
    'leaving the Files page no longer keeps its open preview'
  )
  assert.match(
    app,
    /if \(view === 'files'\) setInspectorFile\(filesFileRef\.current\)/,
    'returning to the Files page does not put the preview back'
  )
  assert.doesNotMatch(
    app,
    /if \(view !== 'files'\) \{\s*setInspectorFile\(null\)/,
    'leaving the Files page still throws the open file away'
  )
})
