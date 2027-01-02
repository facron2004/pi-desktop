import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { buildDiff, buildWorkingTreeDiff, diffStats } from '../src/renderer/src/lib/diff-fold'

/**
 * Escape is the stop key while an agent runs.
 *
 * `Composer` listens on the window and stops the run on any Escape that nobody
 * has marked as handled (`event.defaultPrevented`). Everything else that closes
 * on Escape therefore has to `preventDefault()` — otherwise cancelling a rename
 * or dismissing a tip would end the run the reader is waiting on.
 *
 * These are source assertions because the rule is about how a handler treats
 * the event, not about a value a unit can compute; the real key press is driven
 * by `output/audit/check-escape-ownership.mjs`.
 */
const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the composer stops a run only on an escape nobody handled', () => {
  const composer = read('src/renderer/src/components/Composer.tsx')
  assert.match(
    composer,
    /if \(event\.defaultPrevented\) return/,
    'the composer no longer checks whether another control handled Escape'
  )
  assert.match(composer, /stopCurrent\(\)/, 'the composer no longer stops the run')
})

test('a project rename marks its Escape as handled', () => {
  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  // A tempered window: the handler must call preventDefault before it closes
  // the field. Without the temper this matches the old unprevented branch.
  const body = /e\.key === 'Escape'\) \{((?:(?!preventDefault)[\s\S]){0,240}?)setRenamingProjectId\(null\)/
  assert.doesNotMatch(sidebar, body, 'cancelling a project rename no longer marks Escape as handled')
})

test('the update tip and the hover card consume Escape', () => {
  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  assert.match(
    sidebar,
    /event\.key !== 'Escape'\) return[\s\S]{0,200}?event\.preventDefault\(\)[\s\S]{0,80}?clear\(\)/,
    'the update tip dismisses without marking Escape as handled'
  )
  const tip = read('src/renderer/src/components/SidebarTip.tsx')
  assert.match(
    tip,
    /event\.key !== 'Escape'\) return[\s\S]{0,200}?event\.preventDefault\(\)[\s\S]{0,80}?dismiss\(\)/,
    'the hover card dismisses without marking Escape as handled'
  )
})

test('the tab menu consumes Escape while it is open', () => {
  const panel = read('src/renderer/src/components/ToolPanel.tsx')
  assert.match(
    panel,
    /event\.key !== 'Escape'\) return[\s\S]{0,200}?event\.preventDefault\(\)[\s\S]{0,80}?close\(\)/,
    'the tab menu closes without marking Escape as handled'
  )
})

test('the in-thread hover card consumes Escape only while it is showing', () => {
  const tip = read('src/renderer/src/components/HoverTip.tsx')
  assert.match(
    tip,
    /if \(state\.visible\) event\.preventDefault\(\)/,
    'the hover card hides without marking Escape as handled while it is on screen'
  )
})

test('a branch rename marks its Escape as handled', () => {
  const menu = read('src/renderer/src/components/BranchMenu.tsx')
  assert.match(
    menu,
    /event\.key === 'Escape'\) \{[\s\S]{0,200}?event\.preventDefault\(\)[\s\S]{0,120}?event\.stopPropagation\(\)/,
    'cancelling a branch name stops the event but leaves it unmarked'
  )
})

/**
 * The net under the rule: any handler that reacts to Escape has to say so.
 *
 * This is a coarse check — a marking call within one screenful of the branch is
 * enough — but it catches the shape that caused the last three bugs, where a
 * new handler closes something and lets the key travel on to the stop handler.
 * Two files are exempt by nature: `TrayPopup` runs in its own window, and
 * `lib/shortcuts.ts` only turns a key into a label.
 */
test('every Escape handler marks the key', () => {
  const exempt = new Set(['TrayPopup.tsx', 'shortcuts.ts'])
  const misses: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry)
      if (statSync(full).isDirectory()) {
        walk(full)
        continue
      }
      if (!/\.(ts|tsx)$/.test(entry) || exempt.has(entry)) continue
      const source = readFileSync(full, 'utf8')
      const occurrences = [...source.matchAll(/'Escape'/g)].map((match) => match.index ?? 0)
      for (const [index, at] of occurrences.entries()) {
        // The mark has to belong to this handler: the window ends where the
        // next `'Escape'` starts, so a neighbour's preventDefault cannot pass
        // for this one.
        const until = Math.min(occurrences[index + 1] ?? source.length, at + 1800)
        const body = source.slice(at, until)
        if (/preventDefault|stopPropagation|stopImmediatePropagation/.test(body)) continue
        const line = source.slice(0, at).split('\n').length
        misses.push(`${path.relative(process.cwd(), full)}:${line}`)
      }
    }
  }
  walk(path.resolve(process.cwd(), 'src/renderer/src'))
  assert.deepEqual(
    misses,
    [],
    `these handlers react to Escape without marking the key: ${misses.join(', ')}`
  )
})

test('Escape handlers respect IME composition, editable controls, defaultPrevented, and portaled popovers', () => {
  const thread = read('src/renderer/src/components/Thread.tsx')
  assert.match(
    thread,
    /if \(event\.key === 'Escape' && searchOpen\) \{\s*if \(event\.isComposing \|\| event\.keyCode === 229 \|\| event\.defaultPrevented\) return/
  )

  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  assert.match(
    sidebar,
    /id="conversation-search-dialog"[\s\S]{0,240}?onKeyDown=\{\(event\) => \{\s*if \(event\.nativeEvent\.isComposing \|\| event\.nativeEvent\.keyCode === 229\) return/
  )
  assert.match(
    sidebar,
    /className="session-item__input"[\s\S]{0,1400}?if \(event\.key === 'Escape'\) \{[\s\S]{0,260}?event\.preventDefault\(\)\s*if \(renamingBusy\) return/
  )

  const toolPanel = read('src/renderer/src/components/ToolPanel.tsx')
  // Both maximized and overlay Escape handlers share the Side Chat search and
  // streaming guard so Escape in Side Chat stops/closes search instead of
  // collapsing the panel.
  assert.match(
    toolPanel,
    /const sideChatOwnsEscape = useCallback\(\(\): boolean => \{[\s\S]{0,600}?\.thread-search[\s\S]{0,400}?sideThread\?\.isStreaming/
  )
  assert.match(
    toolPanel,
    /if \(!maximized \|\| concealed\) return[\s\S]{0,900}?\(target\.isContentEditable \|\| \/\^\(INPUT\|TEXTAREA\|SELECT\)\$\/\.test\(target\.tagName\)\)[\s\S]{0,400}?if \(sideChatOwnsEscape\(\)\) return[\s\S]{0,900}?restorePanel\(\)/
  )
  assert.match(
    toolPanel,
    /if \(!overlay \|\| maximized \|\| concealed\) return[\s\S]{0,900}?\(target\.isContentEditable \|\| \/\^\(INPUT\|TEXTAREA\|SELECT\)\$\/\.test\(target\.tagName\)\)[\s\S]{0,400}?if \(sideChatOwnsEscape\(\)\) return[\s\S]{0,900}?closeRef\.current\(\)/
  )

  const imageCanvas = read('src/renderer/src/components/ImageCanvas.tsx')
  assert.match(imageCanvas, /const isPortalOrEditableTarget =/)
  assert.match(imageCanvas, /if \(editor \|\| loading \|\| review \|\| isPortalOrEditableTarget\(event\.target\)\) return/)
  assert.match(imageCanvas, /if \(editor \|\| review \|\| isPortalOrEditableTarget\(event\.target\)\) return/)

  const canvasNotes = read('src/renderer/src/components/CanvasNotes.tsx')
  assert.match(
    canvasNotes,
    /if \(dialog\.current\?\.querySelector\('\.popover-wrap \[aria-expanded="true"\]'\)\) return/
  )

  const browser = read('src/renderer/src/components/BrowserView.tsx')
  assert.match(
    browser,
    /ref=\{addressInputRef\}[\s\S]{0,360}?if \(event\.nativeEvent\.isComposing \|\| event\.nativeEvent\.keyCode === 229\) return\s*if \(event\.key !== 'Escape'\) return\s*event\.preventDefault\(\)\s*event\.stopPropagation\(\)/
  )

  for (const [file, pattern] of [
    // Each search box carries a placeholder and an aria-label beside its ref, so
    // the guard sits a few hundred characters after the attribute.
    ['src/renderer/src/components/ReviewView.tsx', /ref=\{filterInputRef\}[\s\S]{0,460}?if \(event\.nativeEvent\.isComposing \|\| event\.nativeEvent\.keyCode === 229\) return\s*if \(event\.key === 'Escape'\)/],
    ['src/renderer/src/components/CommitDetailDialog.tsx', /ref=\{filterInputRef\}[\s\S]{0,460}?if \(event\.nativeEvent\.isComposing \|\| event\.nativeEvent\.keyCode === 229\) return[\s\S]{0,400}?if \(event\.key !== 'Escape' \|\| !filter\) return/],
    ['src/renderer/src/components/ScheduledTasksDialog.tsx', /ref=\{searchInputRef\}[\s\S]{0,460}?if \(event\.nativeEvent\.isComposing \|\| event\.nativeEvent\.keyCode === 229\) return[\s\S]{0,400}?if \(event\.key !== 'Escape' \|\| !search\) return/],
    ['src/renderer/src/components/Marketplace.tsx', /ref=\{searchInputRef\}[\s\S]{0,460}?if \(event\.nativeEvent\.isComposing \|\| event\.nativeEvent\.keyCode === 229\) return[\s\S]{0,400}?if \(event\.key !== 'Escape' \|\| !query\) return/],
    ['src/renderer/src/components/SwarmPanel.tsx', /ref=\{searchInputRef\}[\s\S]{0,460}?if \(event\.nativeEvent\.isComposing \|\| event\.nativeEvent\.keyCode === 229\) return[\s\S]{0,400}?if \(event\.key !== 'Escape' \|\| !searchQuery\) return/]
  ] as const) {
    assert.match(read(file), pattern, `${file} is missing an IME guard on Escape`)
  }
})


test('ArrowUp in the conversation search field moves to the last visible result', () => {
  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  const input = sidebar.slice(sidebar.indexOf('ref={searchInputRef}'))
  const handler = input.slice(0, input.indexOf('const firstResult = () =>'))
  // The recent-search popup keeps its own ArrowUp (it walks the recents).
  const recents = handler.indexOf('if (recentsVisible) {')
  const up = handler.indexOf("if (event.key === 'ArrowUp') {", recents)
  assert.ok(recents >= 0 && up > handler.indexOf('return', recents), 'ArrowUp is handled after the recents popup')
  const block = handler.slice(up)
  assert.match(block, /querySelectorAll<HTMLElement>\('\[data-search-result\]'\)/)
  assert.match(block, /row\.getClientRects\(\)\.length > 0/)
  assert.match(block, /const last = rows\[rows\.length - 1\]/)
  assert.match(block, /event\.preventDefault\(\)\s*last\.focus\(\)/)
})

test('ReviewView filter supports ArrowUp to the last file, Enter to pick the first, and / to open', () => {
  const review = read('src/renderer/src/components/ReviewView.tsx')
  const root = review.slice(review.indexOf('ref={reviewRef}'), review.indexOf('className="review__bar"'))
  assert.match(root, /if \(event\.key !== '\/' \|\| event\.ctrlKey \|\| event\.metaKey \|\| event\.altKey\) return/)
  assert.match(root, /openFilter\(\)/)
  assert.match(root, /filterInputRef\.current\?\.focus\(\)/)

  const input = review.slice(review.indexOf('ref={filterInputRef}'))
  const handler = input.slice(0, input.indexOf('Clear the filter'))
  assert.match(handler, /if \(event\.key === 'ArrowUp'\) \{[\s\S]{0,240}?querySelectorAll<HTMLElement>\('\[data-change-file\]'\)/)
  assert.match(handler, /rows\[rows\.length - 1\]/)
  assert.match(handler, /if \(event\.key === 'Enter'\) \{[\s\S]{0,240}?first\.focus\(\)[\s\S]{0,40}?first\.click\(\)/)
})

test('DiffView memoizes unified and split hunk blocks with per-block gap signatures', () => {
  const diffView = read('src/renderer/src/components/DiffView.tsx')
  assert.match(diffView, /const UnifiedDiffBlock = memo\(/)
  assert.match(diffView, /const SplitDiffBlock = memo\(/)
  assert.match(diffView, /function blockOpenSignature\(/)
  assert.match(diffView, /openSignature=\{openSignatures\[blockIndex\]\}/)
})

test('working-tree diff of a converted large file matches the slow path and keeps counted line endings', () => {
  const lines = Array.from({ length: 3000 }, (_, index) => 'const value' + index + ' = compute(' + index + ')')
  const lf = lines.join('\n') + '\n'
  const crlf = lines.join('\r\n') + '\r\n'
  const edited = lf.replace('compute(10)', 'computeX(10)')

  const ignored = buildWorkingTreeDiff(crlf, lf, 0, 0)
  assert.deepEqual(diffStats(ignored), { added: 0, removed: 0 })
  assert.equal(ignored.rows.length, 3000)
  assert.ok(ignored.rows.every((row) => row.kind === 'ctx' && !row.text.endsWith('\r')))

  const oneEdit = buildWorkingTreeDiff(crlf, edited, 1, 1)
  assert.deepEqual(diffStats(oneEdit), { added: 1, removed: 1 })

  const counted = buildWorkingTreeDiff(crlf, lf, 3000, 3000)
  assert.deepEqual(diffStats(counted), { added: 3000, removed: 3000 })
  assert.equal(counted.rows[0]?.text, lines[0] + '\r')

  const reverse = buildWorkingTreeDiff(lf, crlf, 0, 0)
  assert.deepEqual(diffStats(reverse), { added: 0, removed: 0 })
})

test('a new or deleted file diffs to one row per line, keeping carriage returns', () => {
  const text = Array.from({ length: 2500 }, (_, index) => 'line ' + index).join('\r\n') + '\r\n'
  const added = buildDiff('', text)
  assert.equal(added.rows.length, 2500)
  assert.deepEqual(added.rows[0], { kind: 'add', oldLine: null, newLine: 1, text: 'line 0\r' })
  assert.deepEqual(added.rows[2499], { kind: 'add', oldLine: null, newLine: 2500, text: 'line 2499\r' })
  const deleted = buildDiff(text, '')
  assert.equal(deleted.rows.length, 2500)
  assert.deepEqual(deleted.rows[1], { kind: 'del', oldLine: 2, newLine: null, text: 'line 1\r' })
  assert.deepEqual(buildDiff('', 'a\nb').rows.map((row) => row.text), ['a', 'b'])
  assert.deepEqual(buildDiff('', '\n').rows.map((row) => row.text), [''])
  assert.deepEqual(buildDiff('', '').rows, [])
})
