import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { hunkIndexAfterJump, hunkJumpNeedsMoreRows, rowIndexAfterKey } from '../src/renderer/src/lib/row-nav'

/**
 * Row lists beyond the ones that already had arrows — the two changed-file
 * lists (Review page and the tool panel's File changes page) — walk with the
 * same rule, so a reader looking at twenty changed files can move through them
 * without twenty presses of Down. The rule is bounded: an arrow at the end
 * stops, because a list that also drives a preview must not jump back to the
 * top.
 */

test('the arrows move one row and stop at the ends', () => {
  assert.equal(rowIndexAfterKey('ArrowDown', 0, 3), 1)
  assert.equal(rowIndexAfterKey('ArrowDown', 2, 3), 2, 'the last row does not wrap')
  assert.equal(rowIndexAfterKey('ArrowUp', 0, 3), 0, 'the first row does not wrap')
  assert.equal(rowIndexAfterKey('ArrowUp', 2, 3), 1)
})

test('home and end jump to the ends', () => {
  assert.equal(rowIndexAfterKey('Home', 2, 5), 0)
  assert.equal(rowIndexAfterKey('End', 0, 5), 4)
  assert.equal(rowIndexAfterKey('End', 4, 5), 4)
})

test('keys the list does not own are left to the row', () => {
  for (const key of ['Enter', ' ', 'Tab', 'Escape', 'a', 'PageDown']) {
    assert.equal(rowIndexAfterKey(key, 1, 3), undefined, key)
  }
  assert.equal(rowIndexAfterKey('ArrowDown', 0, 0), undefined, 'an empty list has nowhere to move')
  assert.equal(rowIndexAfterKey('ArrowDown', -1, 3), undefined)
  assert.equal(rowIndexAfterKey('ArrowDown', 3, 3), undefined, 'a stale index is not a row')
})

test('both changed-file lists mark their rows and use the shared rule', () => {
  const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')
  const review = read('src/renderer/src/components/ReviewView.tsx')
  const inspector = read('src/renderer/src/components/InspectorPanel.tsx')
  const scheduled = read('src/renderer/src/components/ScheduledTasksDialog.tsx')
  for (const [name, source] of [['ReviewView', review], ['InspectorPanel', inspector]]) {
    assert.match(source, /data-change-file=/, `${name} rows carry no marker`)
    assert.match(
      source,
      /rowIndexAfterKey\(event\.key, rows\.indexOf\(target\), rows\.length\)/,
      `${name} does not walk its rows with the shared rule`
    )
    assert.match(source, /rows\[next\]\.focus\(\)/, `${name} does not move the focus`)
    assert.match(source, /rows\[next\]\.click\(\)/, `${name} does not show the file it moved to`)
  }
  // The scheduled list was the first bounded row column; it now shares the rule
  // instead of keeping its own copy of it.
  assert.match(scheduled, /rowIndexAfterKey\(event\.key, rows\.indexOf\(target\), rows\.length\)/)
  assert.doesNotMatch(scheduled, /event\.key === 'Home'\s*\?/, 'the scheduled list kept its own copy')
})

test('the commit history walks its rows without applying a message', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/CommitDialog.tsx'),
    'utf8'
  )
  assert.match(source, /data-commit-row=\{commit\.hash\}/, 'the history rows carry no marker')
  assert.match(
    source,
    /rowIndexAfterKey\(event\.key, rows\.indexOf\(target\), rows\.length\)/,
    'the history does not walk its rows with the shared rule'
  )
  assert.match(source, /rows\[next\]\.focus\(\)/, 'the history does not move the focus')
  // An arrow is a look, not a pick: Enter on the row is still the way to apply.
  assert.doesNotMatch(source, /rows\[next\]\.click\(\)/, 'an arrow applies the commit message')
})

test('the commit detail file list walks its rows without opening a diff', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/CommitDetailDialog.tsx'),
    'utf8'
  )
  assert.match(
    source,
    /data-commit-detail-row=\{file\.path\}/,
    'the detail rows carry no marker'
  )
  assert.match(
    source,
    /rowIndexAfterKey\(event\.key, rows\.indexOf\(target\), rows\.length\)/,
    'the detail list does not walk its rows with the shared rule'
  )
  assert.match(source, /rows\[next\]\.focus\(\)/, 'the detail list does not move the focus')
  // Expanding a file reads it from git; an arrow must not trigger that read.
  assert.doesNotMatch(source, /rows\[next\]\.click\(\)/, 'an arrow expands the file diff')
})

test('the commit detail filter clears before the dialog closes', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/CommitDetailDialog.tsx'),
    'utf8'
  )
  assert.match(
    source,
    /data-escape-clears=""/,
    'the detail filter does not claim Escape from the dialog hook'
  )
  assert.match(
    source,
    /event\.key !== 'Escape' \|\| !filter/,
    'the detail filter does not clear itself on Escape'
  )
})

test('] and [ step between diff hunks and stop at the ends', () => {
  // Hunks starting above, at, and below the top edge of the scroll area.
  assert.equal(hunkIndexAfterJump([-800, -200, 150, 600], 1), 2, '] goes to the first hunk below the edge')
  assert.equal(hunkIndexAfterJump([-800, -200, 150, 600], -1), 1, '[ goes to the last hunk above the edge')
  assert.equal(hunkIndexAfterJump([0, 300, 700], 1), 1, 'a hunk aligned at the top is the current one')
  assert.equal(hunkIndexAfterJump([0, 300, 700], -1), 0, '[ at the first hunk stays there')
  assert.equal(hunkIndexAfterJump([-900, -300, 2], 1), 2, 'the last hunk stays put when nothing follows')
  assert.equal(hunkIndexAfterJump([-900, -300, 2], -1), 1)
  assert.equal(hunkIndexAfterJump([], 1), undefined)
  assert.equal(hunkIndexAfterJump([], -1), undefined)
})

test('Review binds ] and [ to hunk jumps outside editable controls', () => {
  const review = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/ReviewView.tsx'), 'utf8')
  const root = review.slice(review.indexOf('ref={reviewRef}'), review.indexOf('className="review__bar"'))
  assert.match(root, /event\.key === '\]' \|\| event\.key === '\['/)
  assert.match(root, /!event\.nativeEvent\.isComposing/)
  assert.match(root, /target\.isContentEditable/)
  assert.match(root, /hunkIndexAfterJump\(tops, direction\)/)
  assert.match(root, /hunkJumpNeedsMoreRows\(/)
  assert.ok(root.includes(".diff > button.diff__gap"))
  assert.match(root, /\.change-preview__body/)
})

test('a forward hunk jump asks for the next page only when the last rendered hunk cannot move', () => {
  // Last rendered hunk is already at the top, and more rows are hidden.
  assert.equal(hunkJumpNeedsMoreRows(2, 3, 0, true, 1), true)
  assert.equal(hunkJumpNeedsMoreRows(2, 3, -120, true, 1), true)
  // The last rendered hunk still starts below the edge, so it is the destination.
  assert.equal(hunkJumpNeedsMoreRows(2, 3, 180, true, 1), false)
  // A hunk before the last rendered one is reachable without loading more.
  assert.equal(hunkJumpNeedsMoreRows(1, 3, 0, true, 1), false)
  // Nothing more to load, or the jump goes backward.
  assert.equal(hunkJumpNeedsMoreRows(2, 3, 0, false, 1), false)
  assert.equal(hunkJumpNeedsMoreRows(2, 3, -40, true, -1), false)
  assert.equal(hunkJumpNeedsMoreRows(undefined, 0, undefined, true, 1), false)
})

test('the commit detail filter is reachable with / and moves focus into the file list', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/CommitDetailDialog.tsx'),
    'utf8'
  )
  assert.match(source, /event\.key !== '\/' \|\|[\s\S]{0,200}?event\.nativeEvent\.keyCode === 229/)
  assert.match(source, /const input = filterInputRef\.current\s*if \(editable \|\| !input\) return/)
  assert.match(source, /if \(focusCommitDetailFilterRow\(event, dialogRef\.current\)\) return/)
  const helper = source.slice(
    source.indexOf('function focusCommitDetailFilterRow('),
    source.indexOf('const FILTER_THRESHOLD = 6')
  )
  // Down and Enter focus the first matching file, Up the last; neither opens a diff.
  assert.match(helper, /event\.key !== 'ArrowDown' && event\.key !== 'Enter' && event\.key !== 'ArrowUp'/)
  assert.match(helper, /event\.key === 'ArrowUp' \? rows\[rows\.length - 1\] : rows\[0\]/)
  assert.doesNotMatch(helper, /\.click\(\)/, 'a filter key opens the file diff')
})

test('the inspector changes filter owns /, Escape, and Arrow/Enter jumps into the file list', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/InspectorPanel.tsx'),
    'utf8'
  )
  assert.match(source, /event\.key !== '\/' \||[\s\S]{0,200}?event\.nativeEvent\.keyCode === 229/)
  assert.match(source, /if \(fileFilterOpen\) \{[\s\S]{0,120}?fileFilterRef\.current\?\.select\(\)/)
  assert.match(source, /if \(event\.key === 'Escape'\) \{[\s\S]{0,180}?if \(fileFilter\) setFileFilter\(''\)[\s\S]{0,60}?else setFileFilterOpen\(false\)/)
  assert.match(source, /if \(event\.key === 'ArrowDown'\) \{[\s\S]{0,120}?changesListRef\.current\?\.querySelector<HTMLElement>\('\[data-change-file\]'\)/)
  assert.match(source, /if \(event\.key === 'ArrowUp'\) \{[\s\S]{0,160}?changesListRef\.current\?\.querySelectorAll<HTMLElement>\('\[data-change-file\]'\)/)
  assert.match(source, /if \(event\.key === 'Enter'\) \{[\s\S]{0,320}?first\.focus\(\)[\s\S]{0,80}?first\.click\(\)/)
})

test('the session context panel owns /, IME-guarded Escape, filter jumps, and bounded row navigation', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/SessionContextPanel.tsx'),
    'utf8'
  )
  assert.match(source, /import \{ rowIndexAfterKey \} from '\.\.\/lib\/row-nav'/)
  assert.match(source, /event\.key === '\/' && !event\.shiftKey/)
  assert.match(source, /searchRef\.current\.focus\(\)[\s\S]{0,40}?searchRef\.current\.select\(\)/)
  assert.match(source, /rowIndexAfterKey\(event\.key, rows\.indexOf\(target\), rows\.length\)/)
  assert.match(source, /event\.key === 'ArrowDown' \|\| event\.key === 'Enter' \|\| event\.key === 'ArrowUp'/)
})

test('the marketplace owns /, IME-guarded Escape, search-to-card jumps, and bounded card navigation', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/Marketplace.tsx'),
    'utf8'
  )
  assert.match(source, /import \{ rowIndexAfterKey \} from '\.\.\/lib\/row-nav'/)
  assert.match(source, /view !== 'marketplace' \|\|[\s\S]{0,220}?event\.nativeEvent\.keyCode === 229/)
  assert.match(source, /searchInputRef\.current\.focus\(\)[\s\S]{0,40}?searchInputRef\.current\.select\(\)/)
  assert.match(source, /if \(event\.key === 'ArrowDown' \|\| event\.key === 'Enter' \|\| event\.key === 'ArrowUp'\) \{[\s\S]{0,120}?focusMarketplaceCard\(gridRef\.current, event\)/)
  assert.match(source, /function focusMarketplaceCard\([\s\S]{0,200}?\.marketplace-card__trigger/)
  assert.match(source, /rowIndexAfterKey\(event\.key, cards\.indexOf\(target\), cards\.length\)/)
})

test('text search owns / to refocus the search box and ArrowUp to jump to the last hit', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/TextSearch.tsx'),
    'utf8'
  )
  assert.match(source, /event\.key === '\/'/)
  assert.match(source, /inputRef\.current\.focus\(\)[\s\S]{0,40}?inputRef\.current\.select\(\)/)
  assert.match(source, /if \(event\.key === 'ArrowUp'\) \{[\s\S]{0,220}?\[data-text-search-hit\]/)
})

test('branch menu and project selector support / to jump back to their search input', () => {
  for (const rel of [
    'src/renderer/src/components/BranchMenu.tsx',
    'src/renderer/src/components/ProjectSelector.tsx'
  ]) {
    const source = readFileSync(path.resolve(process.cwd(), rel), 'utf8')
    assert.match(source, /if \(event\.key === '\/' && searchInputRef\.current\)/)
    assert.match(source, /searchInputRef\.current\.focus\(\)[\s\S]{0,40}?searchInputRef\.current\.select\(\)/)
  }
})

test('branch menu and project selector clear active search on Escape before closing the popover', () => {
  for (const rel of [
    'src/renderer/src/components/BranchMenu.tsx',
    'src/renderer/src/components/ProjectSelector.tsx'
  ]) {
    const source = readFileSync(path.resolve(process.cwd(), rel), 'utf8')
    assert.match(
      source,
      /if \(event\.key === 'Escape' && searchQuery\) \{[\s\S]{0,160}?event\.preventDefault\(\)[\s\S]{0,80}?event\.stopPropagation\(\)[\s\S]{0,80}?setSearchQuery\(''\)/,
      rel + ' must clear active search on Escape and mark Escape handled before checking filtered count'
    )
  }
})
test('settings screen supports / outside editable controls and open popovers to focus settings search', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/SettingsScreen.tsx'),
    'utf8'
  )
  assert.match(source, /event\.key === '\/'/)
  assert.match(source, /searchRef\.current\?\.focus\(\)[\s\S]{0,60}?searchRef\.current\?\.select\(\)/)
})

test('font picker supports / to refocus search and ArrowUp from search to jump to the last font', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/settings/AppearanceSettings.tsx'),
    'utf8'
  )
  assert.match(source, /event\.key === '\/'[\s\S]{0,800}?fontSearchRef\.current\?\.focus\(\)[\s\S]{0,60}?fontSearchRef\.current\?\.select\(\)/)
  assert.match(source, /if \(event\.key === 'ArrowUp'\) \{[\s\S]{0,400}?items\[items\.length - 1\]/)
})

test('project icon picker supports / to refocus emoji search and Escape to clear active filter from options', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/ProjectIconPicker.tsx'),
    'utf8'
  )
  assert.match(source, /event\.key === '\/'[\s\S]{0,800}?searchRef\.current\?\.focus\(\)[\s\S]{0,60}?searchRef\.current\?\.select\(\)/)
  assert.match(source, /event\.key === 'Escape' && query && event\.target !== searchRef\.current/)
})

test('file viewer supports / to open find outside editable controls and F3/Shift+F3 to step matches', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/FileViewer.tsx'),
    'utf8'
  )
  assert.match(source, /event\.key === '\/'[\s\S]{0,600}?openFind\(\)/)
  assert.match(source, /event\.key === 'F3'[\s\S]{0,200}?findOpenRef\.current[\s\S]{0,200}?step\(event\.shiftKey \? -1 : 1\)/)
})

test('model list supports ArrowDown/ArrowUp/Home/End keyboard navigation across expand buttons', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/models/ModelList.tsx'),
    'utf8'
  )
  assert.match(source, /rowIndexAfterKey\(event\.key,\s*buttons\.indexOf\(event\.currentTarget\),\s*buttons\.length\)/)
  assert.match(source, /onKeyDown=\{moveExpandFocus\}/)
})

test('file viewer focuses the find input synchronously on open without requestAnimationFrame lag', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/FileViewer.tsx'),
    'utf8'
  )
  assert.match(source, /useLayoutEffect\(\(\) => \{[\s\S]{0,160}?findInputRef\.current[\s\S]{0,80}?input\.focus\(\)/)
  assert.doesNotMatch(source, /const openFind = useCallback\([\s\S]{0,400}?requestAnimationFrame/)
})

test('resource manager supports ArrowLeft/ArrowRight/Home/End across segmented resource filters', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/ResourceManager.tsx'),
    'utf8'
  )
  assert.match(source, /marketplace-manage__filters[\s\S]{0,600}?event\.key === 'ArrowRight'[\s\S]{0,200}?event\.key === 'ArrowLeft'[\s\S]{0,200}?event\.key === 'Home'[\s\S]{0,200}?event\.key === 'End'/)
})

test('commit dialog template chips support ArrowLeft/ArrowRight/Home/End focus navigation', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/CommitDialog.tsx'),
    'utf8'
  )
  assert.match(
    source,
    /commit__templates[\s\S]{0,900}?event\.key === 'ArrowRight'[\s\S]{0,200}?event\.key === 'ArrowLeft'[\s\S]{0,200}?event\.key === 'Home'[\s\S]{0,200}?event\.key === 'End'[\s\S]{0,200}?buttons\[next\]\?\.focus\(\)/
  )
})

test('hooks settings form supports Ctrl/Cmd+Enter submit and Escape cancel', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/settings/HooksSettings.tsx'),
    'utf8'
  )
  assert.match(
    source,
    /className="hooks-form"[\s\S]{0,500}?event\.key === 'Enter' && \(event\.ctrlKey \|\| event\.metaKey\)[\s\S]{0,160}?void saveDraft\(\)/
  )
  assert.match(
    source,
    /className="hooks-form"[\s\S]{0,700}?event\.key !== 'Escape'[\s\S]{0,260}?cancelDraft\(\)/
  )
})

test('commands panel scope group supports ArrowLeft/ArrowRight/Home/End segmented navigation', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/CommandsPanel.tsx'),
    'utf8'
  )
  assert.match(
    source,
    /className="commands__scopes"[\s\S]{0,900}?event\.key === 'ArrowRight'[\s\S]{0,200}?event\.key === 'ArrowLeft'[\s\S]{0,200}?event\.key === 'Home'[\s\S]{0,200}?event\.key === 'End'[\s\S]{0,200}?buttons\[next\]\?\.focus\(\)[\s\S]{0,60}?buttons\[next\]\?\.click\(\)/
  )
})

test('tool panel start list supports ArrowDown/ArrowUp/Home/End focus navigation', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/ToolPanel.tsx'),
    'utf8'
  )
  assert.match(
    source,
    /className="tool-start__list"[\s\S]{0,600}?rowIndexAfterKey\(event\.key, current, buttons\.length\)[\s\S]{0,160}?buttons\[next\]\?\.focus\(\)/
  )
})

test('memory settings list supports Arrow/Home/End focus navigation and ArrowLeft/ArrowRight group toggle', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/MemorySettings.tsx'),
    'utf8'
  )
  assert.match(
    source,
    /className="memory-list"[\s\S]{0,900}?event\.key === 'ArrowRight' && !expanded[\s\S]{0,220}?event\.key === 'ArrowLeft' && expanded[\s\S]{0,400}?rowIndexAfterKey\(event\.key, heads\.indexOf\(target\), heads\.length\)/
  )
  assert.match(
    source,
    /\.memory-row__delete:not\(:disabled\)[\s\S]{0,260}?rowIndexAfterKey\(event\.key, buttons\.indexOf\(target\), buttons\.length\)[\s\S]{0,160}?buttons\[next\]\?\.focus\(\)/
  )
})

test('models settings provider rail supports ArrowDown/ArrowUp/Home/End focus navigation', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/models/ModelsSettings.tsx'),
    'utf8'
  )
  assert.match(
    source,
    /className="provider-rail"[\s\S]{0,800}?\.provider-row:not\(:disabled\), \.provider-rail__add:not\(:disabled\)[\s\S]{0,260}?rowIndexAfterKey\(event\.key, current, items\.length\)[\s\S]{0,160}?items\[next\]\?\.focus\(\)/
  )
})

test('data migration sessions list supports ArrowDown/ArrowUp/Home/End focus navigation', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/settings/DataMigrationSettings.tsx'),
    'utf8'
  )
  assert.match(
    source,
    /className="storage-sessions"[\s\S]{0,800}?\.storage-session button:not\(:disabled\)[\s\S]{0,260}?rowIndexAfterKey\(event\.key, current, buttons\.length\)[\s\S]{0,160}?buttons\[next\]\?\.focus\(\)/
  )
})

test('storage settings cleanup buttons support ArrowDown/ArrowUp/Home/End focus navigation', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/settings/StorageSettings.tsx'),
    'utf8'
  )
  assert.match(
    source,
    /className="settings-page storage-page"[\s\S]{0,800}?\.storage-area__cleanup:not\(:disabled\)[\s\S]{0,260}?rowIndexAfterKey\(event\.key, current, buttons\.length\)[\s\S]{0,160}?buttons\[next\]\?\.focus\(\)/
  )
})

test('edit project dialog folder list supports Arrow/Home/End focus navigation', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/EditProjectDialog.tsx'),
    'utf8'
  )
  assert.match(
    source,
    /className="project-edit__folder-list"[\s\S]{0,2200}?\.project-edit__remove-btn:not\(:disabled\), \.project-edit__add-row:not\(:disabled\)[\s\S]{0,360}?rowIndexAfterKey\(event\.key, current, buttons\.length\)[\s\S]{0,160}?buttons\[next\]\?\.focus\(\)/
  )
})

test('context statistics tabs and rows support focus-only arrow navigation', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/ContextStatistics.tsx'),
    'utf8'
  )
  assert.match(
    source,
    /className="context-stats"[\s\S]{0,1400}?context-stats__tabs'[\s\S]{0,900}?buttons\[next\]\?\.focus\(\)/
  )
  assert.match(
    source,
    /button\.context-stats__row:not\(:disabled\)[\s\S]{0,260}?rowIndexAfterKey\(event\.key, current, rows\.length\)[\s\S]{0,160}?rows\[next\]\?\.focus\(\)/
  )
  assert.doesNotMatch(source, /rows\[next\]\?\.click\(\)/)
})

test('context statistics turn view walks its non-row controls by focus only', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/ContextStatistics.tsx'),
    'utf8'
  )
  assert.match(
    source,
    /!target\.classList\.contains\('context-stats__row'\)[\s\S]{0,200}?querySelector\('\.context-turn__caption'\)[\s\S]{0,700}?controls\[next\]\?\.focus\(\)/
  )
  assert.match(source, /!button\.closest\('\.context-stats__tabs'\)/)
  assert.doesNotMatch(source, /controls\[next\]\?\.click\(\)/)
  const turns = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/ContextTurnRows.tsx'),
    'utf8'
  )
  assert.match(turns, /className="context-turn__caption"/)
  assert.match(turns, /className="context-stats__more"/)
})

test('MCP dialog walks configured servers by focus only', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/McpDialog.tsx'),
    'utf8'
  )
  assert.match(source, /import \{ rowIndexAfterKey \} from '\.\.\/lib\/row-nav'/)
  assert.match(source, /<li className="mcp__server" tabIndex=\{0\}/)
  const handler = source.slice(source.indexOf('onKeyDown={(event) => {'), source.indexOf('<div className="modal__head">'))
  assert.match(handler, /event\.defaultPrevented \|\| event\.altKey \|\| event\.ctrlKey \|\| event\.metaKey \|\| event\.shiftKey/)
  assert.match(handler, /event\.nativeEvent\.isComposing \|\| event\.nativeEvent\.keyCode === 229/)
  assert.match(handler, /rowIndexAfterKey\(event\.key, rows\.indexOf\(target as HTMLLIElement\), rows\.length\)/)
  assert.match(handler, /rows\[next\]\?\.focus\(\)/)
  assert.doesNotMatch(handler, /\.click\(|Escape|onClose|load\(\)/)
  assert.match(source, /useDialogFocus\(dialogRef, onClose, \{ initialFocus: 'dialog' \}\)/)
})

test('process trail moves focus between its disclosure and its own tool rows', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/ProcessTrail.tsx'),
    'utf8'
  )
  const handler = source.slice(source.indexOf('function moveProcessFocus'), source.indexOf('/** A consecutive group of tool calls'))
  assert.match(handler, /event\.defaultPrevented \|\| event\.altKey \|\| event\.ctrlKey \|\| event\.metaKey \|\| event\.shiftKey/)
  assert.match(handler, /event\.nativeEvent\.isComposing \|\| event\.nativeEvent\.keyCode === 229/)
  assert.match(handler, /child\.matches\('\.process__body'\) && !child\.hasAttribute\('data-closing'\)/)
  assert.match(handler, /:scope > \.tool-link > \.tool-link__toggle/)
  assert.match(handler, /rowIndexAfterKey\(key, index, available\.length\)/)
  assert.match(handler, /available\[next\]\?\.focus\(\)/)
  assert.doesNotMatch(handler, /\.click\(|Escape|setManualOpen|writeProcessOpen/)
  assert.equal((source.match(/onKeyDown=\{moveProcessFocus\}/g) ?? []).length, 2, 'both the folded and the live trail navigate')
})
