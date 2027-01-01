import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { buildSplitDiff, splitDiffPage } from '../src/renderer/src/lib/diff-split'
import {
  buildDiff,
  buildWorkingTreeDiff,
  diffStats,
  foldDiff,
  type DiffRow
} from '../src/renderer/src/lib/diff-fold'

test('split pages pair long changes before clipping and count hidden rows across blocks', () => {
  const removed = Array.from({ length: 500 }, (_, i): DiffRow =>
    ({ kind: 'del', oldLine: i + 1, newLine: null, text: 'old ' + i }))
  const added = Array.from({ length: 402 }, (_, i): DiffRow =>
    ({ kind: 'add', oldLine: null, newLine: i + 1, text: 'new ' + i }))
  const gap: DiffRow = { kind: 'gap', key: 'g', hidden: removed, oldLine: null, newLine: null, text: '' }
  const blocks = [[...removed, ...added], [gap, ...added]]
  const first = splitDiffPage(blocks, 400)
  assert.equal(first.visible.length, 1)
  assert.equal(first.visible[0].length, 400)
  assert.equal(first.visible[0][399].right?.text, 'new 399')
  assert.equal(first.hiddenRows, 503)
  const next = splitDiffPage(blocks, 502)
  assert.equal(next.visible[0][402].right, null)
  assert.deepEqual(next.visible[1][0].gap, { key: 'g', count: 500 })
  assert.equal(next.visible[1][1].left, null)
  assert.equal(next.hiddenRows, 401)
  assert.deepEqual(splitDiffPage(blocks, 903), { visible: blocks.map(buildSplitDiff), hiddenRows: 0 })
})

test('working-tree diff ignores CRLF conversion when it matches Git counts', () => {
  const oldText = 'one\ntwo\nthree\n'
  const newText = 'one\r\nchanged\r\nthree\r\n'
  const block = buildWorkingTreeDiff(oldText, newText, 1, 1)
  assert.deepEqual(diffStats(block), { added: 1, removed: 1 })
  assert.deepEqual(block.rows.filter((row) => row.kind === 'ctx').map((row) => row.text), ['one', 'three'])
})

test('working-tree diff retains line-ending changes when Git counts them', () => {
  const block = buildWorkingTreeDiff('one\ntwo\n', 'one\r\ntwo\r\n', 2, 2)
  assert.deepEqual(diffStats(block), { added: 2, removed: 2 })
})

test('folding a hunk does not duplicate short context between gaps and changes', () => {
  const context = (line: number): DiffRow => ({ kind: 'ctx', oldLine: line, newLine: line, text: `line ${line}` })
  const rows: DiffRow[] = [
    { kind: 'gap', oldLine: 1, newLine: 1, text: '', hidden: [context(1)], key: 'before' },
    context(2), context(3), context(4),
    { kind: 'del', oldLine: 5, newLine: null, text: 'old' },
    { kind: 'add', oldLine: null, newLine: 5, text: 'new' },
    context(6), context(7), context(8),
    { kind: 'gap', oldLine: 9, newLine: 9, text: '', hidden: [context(9)], key: 'after' }
  ]
  assert.deepEqual(
    foldDiff(rows).filter((row) => row.kind === 'ctx').map((row) => row.text),
    ['line 2', 'line 3', 'line 4', 'line 6', 'line 7', 'line 8']
  )
})

test('a wholly rewritten file is replaced in one pass instead of giving up', () => {
  // Two halves with nothing in common: Myers has no common prefix or suffix
  // to trim, and this shape measured 3.1 s at 4 000 lines. The budget is 5 ms,
  // which Myers cannot meet — so a result that is not degraded is the linear
  // replacement, not a machine that happened to be fast.
  const oldText = Array.from({ length: 4_000 }, (_, index) => `before ${index}`).join('\n')
  const newText = Array.from({ length: 4_000 }, (_, index) => `after ${3_999 - index}`).join('\n')
  const block = buildDiff(oldText, newText, 5)
  assert.equal(block.degraded, undefined)
  assert.deepEqual(diffStats(block), { added: 4_000, removed: 4_000 })
  assert.deepEqual(block.rows[0], { kind: 'del', oldLine: 1, newLine: null, text: 'before 0' })
  assert.deepEqual(block.rows[3_999], { kind: 'del', oldLine: 4_000, newLine: null, text: 'before 3999' })
  assert.deepEqual(block.rows[4_000], { kind: 'add', oldLine: null, newLine: 1, text: 'after 3999' })
  assert.deepEqual(block.rows[7_999], { kind: 'add', oldLine: null, newLine: 4_000, text: 'after 0' })
})

test('shared blank lines do not pull a rewrite back into Myers', () => {
  // A generated file still shares its blank lines. Those matches are noise:
  // aligning them is the quadratic case, and the replacement stays linear.
  const oldText = Array.from({ length: 4_000 }, (_, index) => (index % 20 === 0 ? '' : `before ${index}`)).join('\n')
  const newText = Array.from({ length: 4_000 }, (_, index) => (index % 20 === 0 ? '' : `after ${index}`)).join('\n')
  const block = buildDiff(oldText, newText, 5)
  assert.equal(block.degraded, undefined)
  assert.deepEqual(diffStats(block), { added: 4_000, removed: 4_000 })
})

test('a rewrite counts repeated lines only up to their frequency on the other side', () => {
  const before = Array.from({ length: 2000 }, (_, i) => i < 200 ? 'shared ' + (i % 10) : 'before ' + i)
  const after = Array.from({ length: 2100 }, (_, i) => i < 10 ? 'shared ' + i : 'after ' + i)
  // Only ten lines can match. Counting each of the 200 repetitions would
  // incorrectly select alignment rather than the wholesale replacement.
  for (const [left, right] of [[before, after], [after, before]]) {
    const block = buildDiff(left.join('\r\n'), right.join('\r\n'), 5)
    assert.equal(block.degraded, undefined)
    assert.deepEqual(diffStats(block), { added: right.length, removed: left.length })
    assert.equal(block.rows[0].text, 'shared 0\r')
    assert.equal(block.rows.at(-1)?.text, right.at(-1))
  }
})

test('kept unique lines anchor a large diff inside a budget Myers cannot meet', () => {
  // Every fifth line is unchanged and unique. Myers measured 1 754 ms for this
  // shape and reported 3 200 additions. A 5 ms budget cannot finish that
  // search, so a finished diff is the anchor walk.
  const oldText = Array.from({ length: 4_000 }, (_, index) => `keep ${index}`).join('\n')
  const newText = Array.from({ length: 4_000 }, (_, index) =>
    index % 5 === 0 ? `keep ${index}` : `changed ${index}`
  ).join('\n')
  const block = buildDiff(oldText, newText, 5)
  assert.equal(block.degraded, undefined)
  assert.deepEqual(diffStats(block), { added: 3_200, removed: 3_200 })
  assert.deepEqual(
    block.rows.find((row) => row.kind === 'ctx' && row.text === 'keep 0'),
    { kind: 'ctx', oldLine: 1, newLine: 1, text: 'keep 0' }
  )
  assert.deepEqual(
    block.rows.find((row) => row.kind === 'ctx' && row.text === 'keep 5'),
    { kind: 'ctx', oldLine: 6, newLine: 6, text: 'keep 5' }
  )
})

test('a repetitive large diff still gives up inside the budget', () => {
  // Every line is repeated, so nothing is an anchor, and the two sides are a
  // rotation of the same lines. Myers is the alignment. Git's counts cannot
  // match a diff that never finishes, and a second attempt would only spend
  // the budget again.
  //
  // The earlier fixture (4 000 lines, period 400, shift 200) had an edit
  // distance small enough that a warm engine finished Myers inside the 5 ms
  // budget, so the assertion depended on how loaded the machine was. This one
  // rotates a 2 000-line period by half, which is a distance of 2 000 lines —
  // far more than 5 ms of Myers on any machine.
  const oldText = Array.from({ length: 20_000 }, (_, index) => `row ${index % 2_000}`).join('\n')
  const newText = Array.from({ length: 20_000 }, (_, index) => `row ${(index + 1_000) % 2_000}`).join('\n')
  const block = buildWorkingTreeDiff(oldText, newText, 0, 0, 5)
  assert.equal(block.degraded, true)
  assert.deepEqual(block.rows, [])
})

test('a large file with one change still aligns quickly', () => {
  const lines = Array.from({ length: 20_000 }, (_, index) => `line ${index}`)
  const changed = [...lines]
  changed[10_000] = 'changed'
  const block = buildDiff(lines.join('\n'), changed.join('\n'))
  // The observable contract is that the diff did not degrade: the module has its
  // own 1 s budget and reports `degraded` when it spends it. A wall-clock
  // assertion here would be stricter than that budget and would fail on a loaded
  // runner for reasons that have nothing to do with the diff.
  assert.equal(block.degraded, undefined)
  assert.deepEqual(diffStats(block), { added: 1, removed: 1 })
})

test('a normal-sized file still aligns line by line', () => {
  const block = buildDiff('one\ntwo\nthree\n', 'one\nchanged\nthree\n')
  assert.equal(block.degraded, undefined)
  assert.deepEqual(diffStats(block), { added: 1, removed: 1 })
})

test('a CRLF rewrite keeps the carriage return its hunk patch needs', () => {
  // The row text is what "Copy this hunk" and "Revert this hunk" write back to
  // the file. A CRLF file's lines end `\r\n`, and the Myers rows have always
  // carried the `\r`; dropping it in a linear pass made `git apply` reject the
  // patch and made the two halves of one diff disagree about the same line.
  const oldText = Array.from({ length: 1_600 }, (_, index) => `before ${index}`).join('\r\n')
  const newText = Array.from({ length: 1_600 }, (_, index) => `after ${index}`).join('\r\n')
  const block = buildDiff(oldText, newText, 5)
  assert.equal(block.degraded, undefined)
  assert.deepEqual(diffStats(block), { added: 1_600, removed: 1_600 })
  // Every line but each side's unterminated last one ends `\r\n`, and the row
  // keeps the `\r` the patch has to write back.
  assert.deepEqual(block.rows[0], { kind: 'del', oldLine: 1, newLine: null, text: 'before 0\r' })
  assert.deepEqual(block.rows[1_600], { kind: 'add', oldLine: null, newLine: 1, text: 'after 0\r' })
  assert.deepEqual(block.rows[1_598], { kind: 'del', oldLine: 1_599, newLine: null, text: 'before 1598\r' })
})

test('a moved line in a large file is one line moved, not a rewrite', () => {
  // One unique line moves; a thousand identical lines sit on either side. The
  // Myers read is cheap because the edit distance is two, and it must be the
  // answer the pane shows: an anchor set of one turned this into a 1 000/1 000
  // replacement while git counted 1 and 1.
  const oldText = [...Array(1_000).fill('a'), 'unique line', ...Array(1_000).fill('b')].join('\n')
  const newText = ['unique line', ...Array(1_000).fill('a'), ...Array(1_000).fill('b')].join('\n')
  const block = buildDiff(oldText, newText)
  assert.equal(block.degraded, undefined)
  assert.deepEqual(diffStats(block), { added: 1, removed: 1 })
})

test('folding shares short runs and preserves context on each edge of a gap', () => {
  const lines = (count: number): DiffRow[] => Array.from({ length: count }, (_, i) =>
    ({ kind: 'ctx', oldLine: i + 1, newLine: i + 1, text: String(i) }))
  const edit: DiffRow = { kind: 'add', oldLine: null, newLine: 1, text: '+' }
  const short = [...lines(5), edit, ...lines(8), edit, ...lines(5)]
  assert.equal(foldDiff(short), short)
  const rows = [...lines(6), edit, ...lines(9), edit, ...lines(6)]
  const folded = foldDiff(rows, 3, 'file')
  assert.deepEqual(folded.flatMap(row => row.kind === 'gap' ? row.hidden : [row]), rows)
  assert.deepEqual(folded.flatMap(row => row.kind === 'gap' ? [[row.key, row.oldLine, row.hidden.length]] : []),
    [['file:0', 1, 3], ['file:1', 4, 3], ['file:2', 4, 3]])
})

test('a fold standing for a huge unchanged run does not overflow the stack', () => {
  const context = (line: number): DiffRow => ({ kind: 'ctx', oldLine: line, newLine: line, text: `line ${line}` })
  const rows: DiffRow[] = Array.from({ length: 200_000 }, (_, index) => context(index + 1))
  rows.push({ kind: 'add', oldLine: null, newLine: 200_001, text: 'new' })
  const folded = foldDiff(rows, 3)
  assert.equal(folded[0]?.kind, 'gap')
  assert.equal(folded[0]?.kind === 'gap' ? folded[0].hidden.length : 0, 199_997)
  assert.deepEqual(folded.slice(1).map((row) => row.kind), ['ctx', 'ctx', 'ctx', 'add'])
})

test('DiffView/ReviewView gap toggling, BrowserView listener re-attach, ToolPanel concealed Escape, useIsDark singleton, and MermaidDiagram memo guards', () => {
  const read = (rel: string) => readFileSync(path.resolve(process.cwd(), rel), 'utf8')

  const diffView = read('src/renderer/src/components/DiffView.tsx')
  assert.match(diffView, /const next = new Set<string>\(expandAll \? gapKeys : \[\]\)/)
  assert.match(diffView, /if \(expandAll\) \{[\s\S]*?next\.delete\(key\)[\s\S]*?\} else \{[\s\S]*?next\.add\(key\)/)
  // A diff's line links are one keyboard column: the first line of a block takes
  // the Tab stop, the arrows walk the rest, and the roving stop follows. A stop
  // per line made an 80-line edit cost 160 presses of Tab (measured), and a
  // split row with two stops made Down move twice per row.
  assert.match(diffView, /data-diff-line=\{keyboard \? '' : undefined\}/)
  assert.match(diffView, /tabIndex=\{keyboard && first \? 0 : -1\}/)
  assert.match(diffView, /rowIndexAfterKey\(event\.key, index, handles\.length\)/)
  assert.match(diffView, /current\.tabIndex = -1/)
  assert.match(diffView, /target\.tabIndex = 0/)

  const reviewView = read('src/renderer/src/components/ReviewView.tsx')
  assert.match(reviewView, /onExpandAllChange=\{setExpandAll\}/)
  assert.match(reviewView, /onExpandAllChange=\{onExpandAllChange\}/)
  // A failed read is cached under its signature, so the notice carries its own
  // way out: the retry drops that entry and the read effect asks git again.
  assert.match(reviewView, /const retryDiff = useCallback\(\(path: string\) => \{/)
  assert.match(reviewView, /delete next\[path\]/)
  assert.match(reviewView, /onRetry=\{\(\) => retryDiff\(selectedFile\.path\)\}/)
  assert.match(
    reviewView,
    /Could not read the changes of this file\.[\s\S]{0,240}?Try again/
  )
  assert.match(reviewView, /state\.diff\.error[\s\S]{0,240}?Try again/)
  assert.match(reviewView, /t\(refreshing \? 'Retrying…' : 'Try again'\)/)

  // The embedded inspector hides its drawer header, so a drawer tab needs a
  // panel view of its own or it has no door at all.
  const toolPanelSource = read('src/renderer/src/components/ToolPanel.tsx')
  assert.match(toolPanelSource, /view: 'review'/)
  assert.match(toolPanelSource, /icon: GitCompare/)
  const appSource = read('src/renderer/src/App.tsx')
  assert.match(appSource, /panelView === 'review' \? 'review'/)
  assert.match(appSource, /panelView === 'files' \|\| panelView === 'changes' \|\| panelView === 'review'/)

  // The panel is the only place the inspector is drawn, and it hides the drawer
  // header. A tab that duplicates a panel page would be a second, unreachable
  // implementation, so the drawer keeps only the pages the panel does not have.
  const inspectorSource = read('src/renderer/src/components/InspectorPanel.tsx')
  assert.match(inspectorSource, /type Tab = 'changes' \| 'files' \| 'review'/)
  assert.doesNotMatch(inspectorSource, /tab === 'browser'|tab === 'images'/)
  assert.doesNotMatch(inspectorSource, /<BrowserView|<ImageCanvas/)

  const browserView = read('src/renderer/src/components/BrowserView.tsx')
  assert.match(browserView, /\[syncNavigation,\s*requestSeq\]/)
  // A failure names the page and why, and offers a retry; a failed subframe or
  // a superseded navigation is not a page failure.
  assert.match(browserView, /isMainFrame === false/)
  assert.match(browserView, /errorCode === -3/)
  assert.match(browserView, /errorDescription/)
  assert.match(browserView, /browser-pane__note-reason/)
  assert.match(browserView, /browser-pane__note-url/)
  assert.match(browserView, /Try again/)
  assert.match(browserView, /setFailure\(\(current\) => current \?\?/)
  // An empty view says what the address bar is for, and stops once a page loads.
  assert.match(browserView, /browser-pane__hint/)
  assert.match(browserView, /!loaded && !failure/)
  assert.match(browserView, /Type an address above to open a page\./)

  // A hunk's floating actions belong to the hunk being hovered or to their own
  // keyboard focus; a line link receiving focus must not flash them over the
  // first line of the block.
  const diffActionsCss = read('src/renderer/src/styles/diff-actions.css')
  assert.match(diffActionsCss, /\.diff__hunk-actions:focus-within/)
  assert.doesNotMatch(
    diffActionsCss,
    /\.diff__block--patchable:focus-within \.diff__hunk-actions/
  )

  const toolPanel = read('src/renderer/src/components/ToolPanel.tsx')
  assert.match(toolPanel, /if \(!maximized \|\| concealed\) return/)
  assert.match(toolPanel, /if \(!overlay \|\| maximized \|\| concealed\) return/)

  const theme = read('src/renderer/src/lib/theme.ts')
  assert.match(theme, /useSyncExternalStore/)

  const mermaid = read('src/renderer/src/components/MermaidDiagram.tsx')
  assert.match(mermaid, /export const MermaidDiagram = memo\(/)
  assert.equal(mermaid.includes('Math.abs(scale - computeFit())'), false)
})

test('ReviewView unfolds the changed-files sidebar when opening Filter the working tree', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const review = readFileSync(resolve(process.cwd(), 'src/renderer/src/components/ReviewView.tsx'), 'utf8')
  assert.match(review, /setFilesOpen\(true\)\s*setFilterOpen\(true\)/)
})

test('a revert confirmation stays up until the write finishes', () => {
  const source = (rel: string) => readFileSync(path.resolve(process.cwd(), rel), 'utf8')
  const diff = source('src/renderer/src/components/DiffView.tsx')
  const review = source('src/renderer/src/components/ReviewView.tsx')
  const dialog = source('src/renderer/src/components/ConfirmDialog.tsx')
  assert.match(diff, /confirmLabel=\{reverting \? 'Reverting…' : 'Revert'\}/)
  assert.match(diff, /confirmBusy=\{reverting\}/)
  assert.doesNotMatch(diff, /setPendingRevert\(null\)\s*if \(!target\)/, 'the hunk question must not close before git apply')
  assert.match(review, /confirmLabel=\{reverting \? 'Reverting…' : 'Revert'\}/)
  assert.match(review, /confirmBusy=\{reverting\}/)
  assert.doesNotMatch(review, /setRevertTarget\(null\)\s*if \(!target/, 'the file question must not close before the revert')
  assert.match(dialog, /if \(confirmBusy\) return/, 'a busy confirm cannot be dismissed')
  assert.match(dialog, /disabled=\{confirmBusy \|\| undefined\}/)
})

test('heavy large diff and medium multi-edit diff both align accurately', () => {
  const largeOld = Array.from({ length: 2_000 }, (_, i) => `line ${i} payload`).join('\n') + '\n'
  const largeNew = Array.from({ length: 2_000 }, (_, i) => (i % 4 === 0 ? `line ${i} edited` : `line ${i} payload`)).join('\n') + '\n'
  const largeBlock = buildDiff(largeOld, largeNew)
  assert.equal(largeBlock.degraded, undefined)
  assert.deepEqual(diffStats(largeBlock), { added: 500, removed: 500 })

  const medOld = Array.from({ length: 800 }, (_, i) => `med ${i} value`).join('\n') + '\n'
  const medNew = Array.from({ length: 800 }, (_, i) => (i % 4 === 0 ? `med ${i} changed` : `med ${i} value`)).join('\n') + '\n'
  const medBlock = buildDiff(medOld, medNew)
  assert.equal(medBlock.degraded, undefined)
  assert.deepEqual(diffStats(medBlock), { added: 200, removed: 200 })
})
