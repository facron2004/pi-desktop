import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { translate } from '../src/renderer/src/lib/i18n'

const read = (rel: string) => readFileSync(path.resolve(process.cwd(), rel), 'utf8')

test('reduced motion keeps .spin and .spinner visible and spinning', () => {
  const globalCss = read('src/renderer/src/styles/global.css')
  const start = globalCss.lastIndexOf('@media (prefers-reduced-motion: reduce)')
  assert.ok(start >= 0, 'global reduced-motion block is missing')
  const block = globalCss.slice(start, start + 600)
  assert.doesNotMatch(
    block,
    /\.spin,\s*\.spinner[\s\S]{0,80}display:\s*none/,
    'reduced motion must not hide .spin/.spinner with display: none'
  )
  assert.match(block, /\.spin\s*\{[\s\S]*?animation-iteration-count:\s*infinite\s*!important/)
  assert.match(block, /\.spinner\s*\{[\s\S]*?animation-iteration-count:\s*infinite\s*!important/)
})

test('ConfirmDialog footer keeps primary accent styling and visible cancel chip in both themes', () => {
  const globalCss = read('src/renderer/src/styles/global.css')
  assert.match(
    globalCss,
    /\.modal--narrow \.modal__foot \.btn:not\(\.btn--danger\):not\(\.btn--primary\)\s*\{[\s\S]*?border-color:\s*var\(--border\)/
  )
  assert.match(
    globalCss,
    /\.modal--narrow \.modal__foot \.btn--primary\s*\{[\s\S]*?background:\s*var\(--accent\)[\s\S]*?color:\s*var\(--accent-contrast\)/
  )
})

test('composer image-chip flex shrink and OS drag-over styling are present in global.css', () => {
  const globalCss = read('src/renderer/src/styles/global.css')
  assert.match(
    globalCss,
    /\.composer__bar > \.popover-wrap:has\(\.composer__image-chip\.model-chip\)\s*\{[\s\S]*?flex:\s*0 1 auto;[\s\S]*?min-width:\s*0;[\s\S]*?overflow:\s*hidden;/
  )
  assert.match(globalCss, /\.composer\[data-drag-over='true'\]/)
})

test('ImChannelSettings uses styled fields, separate checkbox label, cancelable delete, busy translated test, and valid theme tokens', () => {
  const tsx = read('src/renderer/src/components/ImChannelSettings.tsx')
  const css = read('src/renderer/src/styles/remote-access-settings.css')

  assert.doesNotMatch(css, /var\(--warning\b|var\(--danger\b/, 'undefined --warning/--danger tokens remain')
  assert.match(css, /var\(--status-warning\)/)
  assert.match(css, /var\(--status-danger\)/)
  assert.doesNotMatch(css, /font-size:\s*\d+px/, 'raw pixel font-size remains in remote-access-settings.css')
  assert.match(css, /\.im-channel-row-actions\b/)
  assert.match(css, /\.im-channel-form\b/)
  assert.match(css, /\.im-channel-field\b/)
  assert.match(css, /\.im-channel-checkbox\b/)
  assert.match(css, /\.im-channel-hint\b/)

  assert.match(tsx, /className="im-channel-checkbox"[\s\S]{0,220}type="checkbox"/)
  assert.match(tsx, /className="input settings-select"/)
  assert.match(tsx, /Confirm removal[\s\S]{0,240}setConfirmRemove\(null\)/)
  assert.match(tsx, /t\(result\.error \?\? 'Connection failed'\)/)
  assert.match(tsx, /testingId === channel\.id \? t\('Testing…'\) : t\('Test'\)/)
  assert.match(tsx, /showToast\(t\('Copied to clipboard'\)\)/)
  assert.match(tsx, /className="remote-access-error" role="alert"/)
})

test('Popover respects defaultPrevented on arrows and DateTimeField/ColorField focus their dialog popovers', () => {
  const popover = read('src/renderer/src/components/Popover.tsx')
  const dateTime = read('src/renderer/src/components/DateTimeField.tsx')
  const colorPicker = read('src/renderer/src/components/ColorPicker.tsx')

  assert.match(
    popover,
    /if \(\['ArrowDown', 'ArrowUp', 'Home', 'End'\]\.includes\(event\.key\)\) \{[\s\S]{0,260}?if \(event\.defaultPrevented\) return/
  )
  assert.match(popover, /\[role="application"\]/)
  assert.match(dateTime, /className="datetime-field__popover"[\s\S]{0,40}?focusPanel/)
  assert.match(dateTime, /className="datetime-field"[\s\S]{0,120}?role="dialog"/)
  assert.match(colorPicker, /className="color-picker__popover"[\s\S]{0,40}?focusPanel/)
  assert.match(colorPicker, /className="color-picker" role="dialog"/)
})

test('ScheduledTasksDialog active tab selector, inline notice scroll, and translated run error are wired', () => {
  const css = read('src/renderer/src/styles/scheduled-tasks.css')
  const tsx = read('src/renderer/src/components/ScheduledTasksDialog.tsx')

  assert.doesNotMatch(css, /\.scheduled-detail__tab\[aria-selected='true'\]/)
  assert.match(css, /\.scheduled-detail__tab\[aria-pressed='true'\]/)
  assert.match(css, /\.scheduled-detail__tab\[aria-pressed='true'\]::after/)
  assert.match(tsx, /unsavedRef\.current\?\.scrollIntoView/)
  assert.match(tsx, /deleteConfirmRef\.current\?\.scrollIntoView/)
  assert.match(tsx, /className="scheduled-detail__record-error">\{t\(selectedTask\.lastError\)\}/)
})

test('AppearanceSettings fixes export/copy labels, mode toggle ARIA, and expands Advanced for search hits', () => {
  const appearance = read('src/renderer/src/components/settings/AppearanceSettings.tsx')
  const settingsDialog = read('src/renderer/src/components/SettingsDialog.tsx')

  assert.doesNotMatch(appearance, /Export this conversation as HTML/)
  assert.match(appearance, /title=\{t\('Export theme'\)\}[\s\S]{0,80}?aria-label=\{t\('Export theme'\)\}/)
  assert.match(appearance, /title=\{t\('Copy theme'\)\}[\s\S]{0,80}?aria-label=\{t\('Copy theme'\)\}/)
  assert.doesNotMatch(appearance, /role="radiogroup"/)
  assert.match(appearance, /className="appearance-mode-picker" role="group"/)
  assert.match(appearance, /aria-pressed=\{settings\.theme === 'system'\}/)
  assert.match(appearance, /aria-expanded=\{showAdvanced\}/)
  assert.match(appearance, /className="settings-item-row__title">\{t\('Desktop notifications'\)\}/)
  assert.match(settingsDialog, /<AppearanceSettings revealHit=\{hit\} \/>/)
  assert.match(appearance, /revealHit\?:\s*\{\s*text:\s*string;\s*seq:\s*number\s*\}/)
})

test('UsageSettings renders visible switch titles and error/retry state', () => {
  const usage = read('src/renderer/src/components/settings/UsageSettings.tsx')
  assert.match(usage, /className="settings-item-row__title">\{t\('Compact automatically'\)\}/)
  assert.match(usage, /className="settings-item-row__title">\{t\('Retry automatically'\)\}/)
  assert.match(usage, /role="alert"[\s\S]{0,240}?t\('Try again'\)/)
})

test('ShortcutsList claims Escape before dialog close and Settings search gets a focus ring', () => {
  const shortcuts = read('src/renderer/src/components/ShortcutsList.tsx')
  const focusCss = read('src/renderer/src/styles/base/focus.css')

  assert.match(shortcuts, /data-escape-clears=""/)
  assert.match(focusCss, /\.settings-nav__search,/)
})

test('EditProjectDialog submits on Enter, guards double-submit and mid-save close, and hints empty folders', () => {
  const dialog = read('src/renderer/src/components/EditProjectDialog.tsx')
  assert.match(dialog, /onSubmit=\{\(event\) => \{[\s\S]{0,80}?handleSave\(\)/)
  assert.match(dialog, /if \(saving\) return/)
  assert.match(dialog, /const requestClose = \(\) => \{\s*if \(!saving\) onClose\(\)\s*\}/)
  assert.match(dialog, /useDialogFocus\(dialogRef, requestClose\)/)
  assert.match(dialog, /className="modal-layer" onMouseDown=\{requestClose\}/)
  assert.match(dialog, /className="icon-btn modal__close"[\s\S]{0,120}?disabled=\{saving\}[\s\S]{0,120}?onClick=\{requestClose\}/)
  assert.match(dialog, /type="submit"[\s\S]{0,80}?disabled=\{!hasFolders \|\| saving\}/)
  assert.match(dialog, /role="alert"/)
})

test('RemoteAccessSettings, UpdateResultDialog, CommitDetailDialog, ModelList, and archived-settings fixes hold', () => {
  const remote = read('src/renderer/src/components/RemoteAccessSettings.tsx')
  assert.match(remote, /const \[pollError, setPollError\]/)
  assert.match(remote, /const \[actionError, setActionError\]/)
  assert.match(remote, /<ConfirmDialog[\s\S]{0,200}?Remove paired phone\?/)
  assert.match(remote, /showToast\(t\('Copied to clipboard'\)\)/)
  assert.match(remote, /className="remote-access-error" role="alert"/)

  const updateDialog = read('src/renderer/src/components/UpdateResultDialog.tsx')
  assert.match(updateDialog, /notice\.kind === 'error'\s*\?\s*t\(notice\.error\)/)

  const commitDetail = read('src/renderer/src/components/CommitDetailDialog.tsx')
  assert.match(commitDetail, /diffs\[file\.path\] && diffs\[file\.path\] !== 'error'/)
  assert.match(commitDetail, /Could not read the changes of this file\.[\s\S]{0,400}?Try again/)

  const modelList = read('src/renderer/src/components/models/ModelList.tsx')
  assert.match(modelList, /aria-controls=\{expanded \? detailsId : undefined\}/)

  const archived = read('src/renderer/src/components/ArchivedSessionsSettings.tsx')
  assert.match(archived, /className="archived-group__head"[\s\S]*?aria-expanded=\{open\}[\s\S]*?onClick=\{\(\) => toggle\(group\.key\)\}/)
  assert.match(archived, /<ChevronDown[\s\S]*?className="archived-group__caret"[\s\S]*?\/>[\s\S]*?<span className="archived-group__name"/)
  assert.match(archived, /<span className="archived-group__name"[\s\S]*?<\/span>[\s\S]*?<span className="archived-group__count">[\s\S]*?group\.sessions\.length/)

  const archivedCss = read('src/renderer/src/styles/archived-settings.css')
  const archivedHead = archivedCss.match(/\.archived-group__head \{([\s\S]*?)\n\}/)?.[1] ?? ''
  const archivedHover = archivedCss.match(/\.archived-group__head:hover \{([\s\S]*?)\n\}/)?.[1] ?? ''
  const archivedCaret = archivedCss.match(/\.archived-group__caret \{([\s\S]*?)\n\}/)?.[1] ?? ''
  assert.match(archivedHead, /background:\s*none/)
  assert.doesNotMatch(archivedHover, /background\s*:/)
  assert.doesNotMatch(archivedCaret, /margin-left\s*:/)
  assert.match(archivedCss, /\.archived-group__count \{[\s\S]*?margin-left:\s*auto/)
})

test('Wave 1 i18n keys resolve to Chinese readings without missing placeholders', () => {
  const keys = [
    'Export theme',
    'Copy theme',
    'Testing…',
    'Could not load usage statistics',
    'Could not save project',
    'Remove paired phone?',
    'Tool',
    'Loading skills…',
    'Stop the current run before changing modes',
    'Image is too large to attach',
    'Clear',
    'Rename project',
    'No matching conversations',
    '1 conversation',
    '{count} conversations',
    'Try again',
    'Copy',
    'Edit',
    'Timed out'
  ]
  for (const key of keys) {
    const zh = translate(key, 'zh-CN')
    assert.notEqual(zh, key, `${key} has no zh-CN translation`)
    assert.ok(zh.length > 0, `${key} translated to empty string`)
  }
  const revokeBody = translate(
    '“{name}” will lose access immediately and will need a new pairing code to reconnect.',
    'zh-CN'
  )
  assert.ok(revokeBody.includes('{name}'), 'revoke confirmation lost {name} placeholder')
  assert.notEqual(
    revokeBody,
    '“{name}” will lose access immediately and will need a new pairing code to reconnect.'
  )
})
