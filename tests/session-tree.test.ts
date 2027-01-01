import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  normalizeTree,
  pathToEntry,
  pathToLeaf,
  treeStats,
  branchIds,
  flattenTree,
  branchTips,
  filterTree,
  type SessionTree,
  type SessionTreeNode,
  type TreeRow
} from '../src/renderer/src/lib/session-tree'
import { treeNavAction } from '../src/renderer/src/lib/tree-nav'

function makeNode(
  id: string,
  type: string,
  role?: string,
  text?: string,
  children: SessionTreeNode[] = []
): SessionTreeNode {
  return {
    entry: {
      type,
      id,
      message: role ? { role, content: text ?? id } : undefined
    },
    children
  }
}

test('treeStats counts entries and branch split points correctly', () => {
  // Tree with 1 root and 2 branches:
  // r1 -> [c1 -> [c1_1], c2]
  const tree: SessionTree = {
    roots: [
      makeNode('r1', 'message', 'user', 'hello', [
        makeNode('c1', 'message', 'assistant', 'branch 1', [
          makeNode('c1_1', 'message', 'user', 'branch 1 child')
        ]),
        makeNode('c2', 'message', 'assistant', 'branch 2')
      ])
    ],
    leafId: 'c1_1'
  }

  const stats = treeStats(tree)
  assert.equal(stats.entries, 4)
  assert.equal(stats.forkPoints, 1) // r1 has 2 children
})

test('pathToLeaf tracks path from active leaf to root and branchIds finds parent nodes', () => {
  const tree: SessionTree = {
    roots: [
      makeNode('r1', 'message', 'user', 'root', [
        makeNode('b1', 'message', 'assistant', 'ans1', [
          makeNode('b1_leaf', 'message', 'user', 'leaf1')
        ]),
        makeNode('b2', 'message', 'assistant', 'ans2')
      ])
    ],
    leafId: 'b1_leaf'
  }

  const path = pathToLeaf(tree)
  assert.equal(path.has('b1_leaf'), true)
  assert.equal(path.has('b1'), true)
  assert.equal(path.has('r1'), true)
  assert.equal(path.has('b2'), false)

  const branches = branchIds(tree)
  assert.equal(branches.has('r1'), true)
  assert.equal(branches.has('b1'), true)
  assert.equal(branches.has('b1_leaf'), false)
  assert.equal(branches.has('b2'), false)
})

test('branchTips identifies tips of all branches and handles bookkeeping entries gracefully', () => {
  // r1 -> [b1 -> meta_leaf (custom_meta), b2]
  const tree: SessionTree = {
    roots: [
      makeNode('r1', 'message', 'user', 'prompt', [
        makeNode('b1', 'message', 'assistant', 'reply', [
          makeNode('meta1', 'custom_meta') // bookkeeping leaf without row
        ]),
        makeNode('b2', 'message', 'assistant', 'reply2')
      ])
    ],
    leafId: 'meta1'
  }

  const tips = branchTips(tree)
  assert.deepEqual(tips, ['b1', 'b2'])
})

test('flattenTree flattens visible rows with correct depth and respect for expanded set', () => {
  const tree: SessionTree = {
    roots: [
      makeNode('r1', 'message', 'user', 'prompt', [
        makeNode('a1', 'message', 'assistant', 'reply', [
          makeNode('u2', 'message', 'user', 'next prompt')
        ])
      ])
    ],
    leafId: 'u2'
  }

  // Fully expanded
  const allRows = flattenTree(tree, new Set(['r1', 'a1']))
  assert.equal(allRows.length, 3)
  assert.equal(allRows[0].id, 'r1')
  assert.equal(allRows[0].depth, 0)
  assert.equal(allRows[1].id, 'a1')
  assert.equal(allRows[1].depth, 1)
  assert.equal(allRows[2].id, 'u2')
  assert.equal(allRows[2].depth, 2)
  assert.equal(allRows[2].leaf, true)

  // Collapsed at a1
  const collapsedRows = flattenTree(tree, new Set(['r1']))
  assert.equal(collapsedRows.length, 2)
  assert.equal(collapsedRows[0].id, 'r1')
  assert.equal(collapsedRows[1].id, 'a1')
  assert.equal(collapsedRows[1].childrenOpen, false)
})

test('filterTree matches rows and keeps ancestor paths open', () => {
  const tree: SessionTree = {
    roots: [
      makeNode('r1', 'message', 'user', 'general question', [
        makeNode('a1', 'message', 'assistant', 'specific unique keyword answer')
      ])
    ],
    leafId: 'a1'
  }

  const view = filterTree(tree, new Set(), 'unique keyword')
  assert.equal(view.matched, true)
  assert.equal(view.rows.length, 2)
  assert.equal(view.rows[0].id, 'r1') // Ancestor kept
  assert.equal(view.rows[1].id, 'a1') // Matched entry
})

test('iterative traversals handle extremely deep trees without call-stack overflow', () => {
  // Construct a tree of depth 2,000
  // In recursive implementation, depth > 1000 throws RangeError: Maximum call stack size exceeded.
  const depth = 2000
  let leaf: SessionTreeNode = makeNode(`node-${depth}`, 'message', 'assistant', `reply ${depth}`)
  const leafId = `node-${depth}`

  for (let i = depth - 1; i >= 1; i--) {
    const parent: SessionTreeNode = makeNode(
      `node-${i}`,
      i % 2 === 1 ? 'message' : 'message',
      i % 2 === 1 ? 'user' : 'assistant',
      `text ${i}`,
      [leaf]
    )
    leaf = parent
  }

  const deepTree: SessionTree = {
    roots: [leaf],
    leafId
  }

  // Verify none of the 5 traversals throw RangeError
  const stats = treeStats(deepTree)
  assert.equal(stats.entries, depth)
  assert.equal(stats.forkPoints, 0)

  const path = pathToLeaf(deepTree)
  assert.equal(path.size, depth)
  assert.equal(path.has('node-1'), true)
  assert.equal(path.has(leafId), true)

  const branches = branchIds(deepTree)
  assert.equal(branches.size, depth - 1)

  const tips = branchTips(deepTree)
  assert.deepEqual(tips, [leafId])

  const rows = flattenTree(deepTree, branches)
  assert.equal(rows.length, depth)
  assert.equal(rows[0].id, 'node-1')
  assert.equal(rows[rows.length - 1].id, leafId)
  assert.deepEqual(pathToEntry(deepTree, leafId), rows.map((row) => row.id))
  const matches = filterTree(deepTree, new Set(), 'text')
  assert.equal(matches.rows.length, depth - 1)
  assert.ok(matches.rows.slice(0, -1).every((row) => row.childrenOpen))
  assert.equal(matches.rows.at(-1)?.childrenOpen, false)
})

test('normalizeTree parses raw deeply nested tree structures iteratively', () => {
  // Build raw JSON tree of depth 1,500
  let currentRaw: Record<string, unknown> = {
    entry: { type: 'message', id: 'leaf', message: { role: 'user', content: 'deep' } },
    children: []
  }

  for (let i = 1499; i >= 1; i--) {
    currentRaw = {
      entry: { type: 'message', id: `raw-${i}`, message: { role: 'assistant', content: `step ${i}` } },
      children: [currentRaw]
    }
  }

  const rawTree = {
    tree: [currentRaw],
    leafId: 'leaf'
  }

  const normalized = normalizeTree(rawTree)
  assert.equal(normalized.roots.length, 1)
  assert.equal(normalized.leafId, 'leaf')
  const stats = treeStats(normalized)
  assert.equal(stats.entries, 1500)
})

function navRow(id: string, depth: number, hasChildren = false, childrenOpen = false): TreeRow {
  return {
    id,
    depth,
    role: 'user',
    title: id,
    active: false,
    leaf: false,
    hasChildren,
    childrenOpen,
    branch: false
  }
}

test('the session tree walks visible rows and opens or closes branches', () => {
  const rows = [
    navRow('root', 0, true, true),
    navRow('a', 1, true, true),
    navRow('a1', 2),
    navRow('b', 1, true, false),
    navRow('c', 1)
  ]

  assert.deepEqual(treeNavAction(rows, 0, 'ArrowDown'), { kind: 'focus', index: 1 })
  assert.deepEqual(treeNavAction(rows, 1, 'ArrowUp'), { kind: 'focus', index: 0 })
  assert.deepEqual(treeNavAction(rows, 0, 'ArrowUp'), { kind: 'filter' })
  assert.equal(treeNavAction(rows, rows.length - 1, 'ArrowDown'), null)
  assert.deepEqual(treeNavAction(rows, 3, 'Home'), { kind: 'focus', index: 0 })
  assert.deepEqual(treeNavAction(rows, 1, 'End'), { kind: 'focus', index: rows.length - 1 })

  // Right opens a closed branch, steps into an open one, and does nothing on a
  // leaf. Left closes an open branch and otherwise climbs to the parent.
  assert.deepEqual(treeNavAction(rows, 3, 'ArrowRight'), { kind: 'toggle', id: 'b' })
  assert.deepEqual(treeNavAction(rows, 0, 'ArrowRight'), { kind: 'focus', index: 1 })
  assert.equal(treeNavAction(rows, 4, 'ArrowRight'), null)
  assert.deepEqual(treeNavAction(rows, 1, 'ArrowLeft'), { kind: 'toggle', id: 'a' })
  assert.deepEqual(treeNavAction(rows, 2, 'ArrowLeft'), { kind: 'focus', index: 1 })
  assert.deepEqual(treeNavAction(rows, 3, 'ArrowLeft'), { kind: 'focus', index: 0 })
  assert.deepEqual(treeNavAction(rows, 0, 'ArrowLeft'), { kind: 'toggle', id: 'root' })
  assert.equal(treeNavAction([navRow('leaf', 0)], 0, 'ArrowLeft'), null)

  // A collapsed branch's children are not in the visible list, so Right on it
  // toggles instead of stepping into a row that is not there.
  assert.deepEqual(treeNavAction([navRow('only', 0, true, false)], 0, 'ArrowRight'), {
    kind: 'toggle',
    id: 'only'
  })
  assert.equal(treeNavAction(rows, -1, 'ArrowDown'), null)
  assert.equal(treeNavAction(rows, rows.length, 'ArrowUp'), null)
})

/**
 * The dialog's filter field clears before the dialog closes.
 *
 * `useDialogFocus` claims Escape in the capture phase, so a plain input could
 * never clear itself: the filter's text stayed on screen only until the whole
 * dialog vanished. A field marked `data-escape-clears` owns the key while it
 * has text, and the tree filter clears itself on the same event.
 */
test('the tree filter clears on Escape before the dialog closes', () => {
  const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')
  const hook = read('src/renderer/src/hooks/useDialogFocus.ts')
  const dialog = read('src/renderer/src/components/SessionTreeDialog.tsx')
  assert.match(hook, /data-escape-clears/, 'the dialog hook does not let a marked filter own Escape')
  assert.match(dialog, /data-escape-clears=""/, 'the tree filter is not marked as clearing itself')
  assert.match(dialog, /event\.key === 'Escape' && query/, 'the tree filter does not clear on Escape')
  // A controlled `type="search"` input never receives the browser's native
  // cancel, so the hook must not keep a special case for it: such a field could
  // only stop the dialog from closing while doing nothing itself.
  assert.doesNotMatch(hook, /type === 'search'/, 'the dialog hook still special-cases search inputs')
  const settings = read('src/renderer/src/components/SettingsScreen.tsx')
  assert.match(settings, /data-escape-clears=""/, 'the settings search does not claim Escape')
})

/**
 * A leaf row has nothing to expand.
 *
 * The chevron slot is drawn on every row so the titles keep their indent, but
 * a leaf used to render it as a `disabled` button whose only child is the
 * decorative dot — an unnamed control in the accessibility tree (the probe in
 * `output/audit/check-a11y.mjs` read `sessionTree.counts.unnamed: 1`). A leaf
 * gets a non-interactive, `aria-hidden` span instead; only a row with children
 * carries a real button with an accessible name and `aria-expanded`.
 */
test('a leaf row draws its chevron as decoration, not as a disabled button', () => {
  const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')
  const dialog = read('src/renderer/src/components/SessionTreeDialog.tsx')
  assert.match(
    dialog,
    /row\.hasChildren \? \(\s*<button[\s\S]{0,400}?aria-expanded=\{row\.childrenOpen\}[\s\S]{0,300}?aria-label=\{row\.childrenOpen \? t\('Collapse this branch'\) : t\('Expand this branch'\)\}/,
    'an expandable row does not carry its own name and expanded state'
  )
  assert.match(
    dialog,
    /session-tree__chevron session-tree__chevron--leaf" aria-hidden="true"/,
    'a leaf row still renders an interactive chevron'
  )
  assert.doesNotMatch(dialog, /disabled=\{!row\.hasChildren\}/, 'a leaf chevron is a disabled button again')
  const css = read('src/renderer/src/styles/session-tree.css')
  assert.match(css, /\.session-tree__chevron--leaf \{\s*cursor: default;/, 'the leaf slot is not styled as decoration')
  assert.doesNotMatch(css, /\.session-tree__chevron:disabled/, 'the stylesheet still has a disabled-chevron rule')
})

test('SessionTreeDialog offers inline clear-filter recovery on empty search results and Welcome reads the store\'s catalog instead of probing', () => {
  const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')
  const tree = read('src/renderer/src/components/SessionTreeDialog.tsx')
  assert.match(
    tree,
    /!view\.matched \? \(\s*<div className="session-tree__state">[\s\S]{0,500}?t\('Clear the filter'\)/
  )

  const welcome = read('src/renderer/src/components/Welcome.tsx')
  // One `providers.list()` for the whole app: the store reads the catalog at
  // bootstrap and publishes when it has an answer, and this screen waits for
  // that flag. Probing here mounted with no models in hand on every launch, so a
  // start read the 96 KB catalog twice (two `providers:list` handlers, 40 and 58
  // ms in the launch trace under `scripts/perf/launch-ipc.mjs`).
  // The bridge access is what must be gone; the comment above it names it.
  assert.doesNotMatch(welcome, /window\.pi\??\.providers/)
  assert.match(welcome, /const catalogLoaded = useAppStore\(\(state\) => state\.catalogLoaded\)/)
  assert.match(welcome, /catalogLoaded && models\.length === 0/)
  const store = read('src/renderer/src/store/useAppStore.ts')
  assert.match(store, /catalogLoaded: false/)
  assert.match(store, /async refreshModelCatalog\(\)[\s\S]{0,1200}?catalogLoaded: true/)
})

/**
 * The 10 MB emoji font is fetched only when the system cannot draw one.
 *
 * The repair is real (an image can register Segoe UI Emoji with an empty path),
 * but it used to run on every launch on every machine: a 10 MB read, a 10 MB
 * bridge copy and a font parse while the first screen paints. `lib/emoji-probe.ts`
 * asks the system first; this holds the wiring so a later edit cannot drop the
 * question and quietly bring the fetch back.
 */
test('the emoji font is fetched only when the system cannot draw one', () => {
  const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')
  const app = read('src/renderer/src/App.tsx')
  assert.match(app, /if \(systemRendersEmoji\(canvasEmojiSurface\(\)\)\) return/)
  assert.match(app, /\.emojiFont\(\)/)
})

test('the session tree filter is reachable with / and steps into the rows with arrows and Enter', () => {
  const dialog = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/SessionTreeDialog.tsx'), 'utf8')
  // '/' focuses the filter from anywhere in the dialog, except while typing or composing.
  assert.match(dialog, /event\.key === '\/'[\s\S]{0,200}?event\.nativeEvent\.isComposing/)
  assert.match(dialog, /const input = filterRef\.current\s*if \(!editable && input\) \{[\s\S]{0,160}?input\.focus\(\)\s*input\.select\(\)/)
  // Down and Enter go to the first visible row, Up to the last visible row.
  assert.match(
    dialog,
    /if \(event\.key === 'ArrowDown' \|\| event\.key === 'Enter'\) \{\s*const first = dialogRef\.current\?\.querySelector<HTMLElement>\('\[data-tree-row-id\]'\)/
  )
  assert.match(
    dialog,
    /if \(event\.key !== 'ArrowUp'\) return\s*const rows = dialogRef\.current\?\.querySelectorAll<HTMLElement>\('\[data-tree-row-id\]'\)[\s\S]{0,200}?last\.focus\(\)/
  )
})

test('bounded title shortening and cached index invariants match full tree semantics', () => {
  const tree = normalizeTree({
    tree: [
      {
        entry: {
          id: 'u1',
          type: 'message',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: '  Hello\u00a0\t\nworld  ' },
              { type: 'text', text: '  from  multi-block  ' }
            ]
          }
        },
        children: [
          {
            entry: {
              id: 'a1',
              type: 'message',
              message: {
                role: 'assistant',
                content: [
                  { type: 'text', text: '' },
                  { type: 'text', text: '   ' },
                  { type: 'text', text: 'x'.repeat(148) + '   tail-beyond-limit ' + 'y'.repeat(10_000) }
                ]
              }
            },
            children: [{ entry: { id: 'bk1', type: 'custom_bookkeeping' }, children: [] }]
          },
          {
            entry: {
              id: 'a2',
              type: 'message',
              message: {
                role: 'assistant',
                content: '  exact150 ' + 'z'.repeat(141)
              }
            },
            children: []
          }
        ]
      }
    ],
    leafId: 'bk1'
  })

  // Mutation isolation: mutating returned sets/arrays must not corrupt cached index.
  const b1 = branchIds(tree)
  b1.clear()
  assert.deepEqual([...branchIds(tree)], ['u1', 'a1'])

  const p1 = pathToLeaf(tree)
  p1.clear()
  assert.deepEqual([...pathToLeaf(tree)], ['bk1', 'a1', 'u1'])

  const t1 = branchTips(tree)
  t1.length = 0
  assert.deepEqual(branchTips(tree), ['a1', 'a2'])

  const rows = flattenTree(tree, branchIds(tree))
  assert.equal(rows[0].title, 'Hello world from multi-block')
  assert.equal(rows[0].prompt, 'Hello world from multi-block')
  assert.equal(rows[1].title, 'x'.repeat(148) + '…')
  assert.equal(rows[1].leaf, true)
  assert.equal(rows[2].title, 'exact150 ' + 'z'.repeat(141))

  // Updating leafId invalidates the cached active/leaf projection.
  tree.leafId = 'a2'
  assert.deepEqual([...pathToLeaf(tree)], ['a2', 'u1'])
  const updatedRows = flattenTree(tree, branchIds(tree))
  assert.equal(updatedRows[1].leaf, false)
  assert.equal(updatedRows[2].leaf, true)
})
