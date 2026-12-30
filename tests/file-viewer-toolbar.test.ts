import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const read = (file: string) => readFileSync(resolve(process.cwd(), file), 'utf8')

/**
 * The file viewer's bar is read left to right: the path and its size, then the
 * actions, and the door out of the app at the far right. These assertions hold
 * the order and the doors that left the bar for the split's menu.
 */
test('the viewer bar reads path and size on the left and keeps every action on the right', () => {
  const viewer = read('src/renderer/src/components/FileViewer.tsx')
  const css = read('src/renderer/src/styles/file-viewer.css')

  // The size follows the name it describes; the line count is not the bar's
  // reading any more.
  assert.match(
    viewer,
    /<span className="viewer__meta">\{content\.size \? formatBytes\(content\.size\) : ''\}<\/span>/
  )
  assert.doesNotMatch(viewer, /lineCount === 1 \? t\('line'\)/)

  // The primary cluster is eye → refresh → copy → open, and the open split is
  // the last control in it.
  const actions = viewer.slice(
    viewer.indexOf('<div className="viewer__actions">'),
    viewer.indexOf('{codeTools && findOpen ?')
  )
  const eye = actions.indexOf('viewer__preview-toggle')
  const refresh = actions.indexOf('onClick={refreshFile}')
  const copy = actions.indexOf("copy('file')")
  const open = actions.indexOf('viewer__open-main')
  assert.ok(eye > 0, 'the markdown preview toggle left the bar')
  assert.ok(refresh > eye, 'refresh does not follow the preview toggle')
  assert.ok(copy > refresh, 'copy does not follow refresh')
  assert.ok(open > copy, 'the open control is not the bar’s last action')

  // The path is the part that gives way; the actions take the leftover width,
  // which is what keeps the open door on the right edge.
  assert.match(css, /\.viewer \.viewer__crumb \{[^}]*flex: 0 1 auto;/)
  assert.match(css, /\.viewer__actions \{[^}]*justify-content: flex-end;/)
  // The primary cluster is never split across a wrapped line.
  assert.match(css, /\.viewer__primary \{[^}]*flex: 0 0 auto;/)
  assert.match(viewer, /className="viewer__primary"/)
})

test('an HTML file opens as the rendered page, with the same preview toggle as Markdown', () => {
  const viewer = read('src/renderer/src/components/FileViewer.tsx')
  const css = read('src/renderer/src/styles/file-viewer.css')

  assert.match(viewer, /const isHtml = content\.language === 'html'/)
  assert.match(viewer, /const codeTools = \(!isMarkdown && !isHtml\) \|\| sourceMode/)
  assert.match(viewer, /\{isMarkdown \|\| isHtml \? \(/)
  // The page is loaded from its preview address (`pi-preview:`), not handed
  // over as `srcDoc`: a `srcdoc` frame inherits the app shell's CSP, whose
  // `script-src 'self'` blocked the previewed page's own script. The text the
  // viewer holds is only the fallback for an address that was refused.
  assert.match(viewer, /isHtml && !sourceMode \? \([\s\S]{0,2000}?className="viewer__html"/)
  assert.match(viewer, /src=\{preview\.url\}/)
  assert.match(viewer, /srcDoc=\{preview \? content\.content : ''\}/)
  assert.match(viewer, /sandbox="allow-scripts allow-forms"/)
  assert.doesNotMatch(viewer, /allow-same-origin/)
  assert.match(css, /\.viewer__html \{[^}]*flex: 1 1 auto;/)
})

test('refresh reads the file again without unmounting the code', () => {
  const viewer = read('src/renderer/src/components/FileViewer.tsx')

  assert.match(viewer, /const \[refreshing, setRefreshing\] = useState\(false\)/)
  assert.match(
    viewer,
    /const refreshFile = \(\) => \{[\s\S]{0,260}?window\.pi\.fs\s*\.read\(target\)/,
    'the refresh does not read the file'
  )
  // A refresh answers for the file it was asked about, so a file switch made
  // while the read is in flight cannot land in the wrong viewer — and only the
  // newest request may answer, so leaving and coming back cannot be overwritten
  // by the older read.
  assert.match(
    viewer,
    /if \(fileRef\.current !== target \|\| refreshRequestRef\.current !== request\) return/,
    'a refresh for a file the reader left would overwrite the new file'
  )
  assert.match(viewer, /if \(refreshRequestRef\.current === request\) setRefreshing\(false\)/)
  assert.match(viewer, /refreshRequestRef\.current \+= 1\s*setRefreshing\(false\)/)
  // The reader keeps the old code while the new read is in flight; only a
  // failed read takes the screen.
  assert.match(
    viewer,
    /if \(!result\.ok\) \{[\s\S]{0,120}?setContent\(null\)\s*setError\(result\.reason\)/,
    'a failed refresh does not report the reason the first read reports'
  )
  assert.match(viewer, /disabled=\{refreshing\}/)
  assert.match(viewer, /RefreshCw size=\{14\} className=\{refreshing \? 'spin' : undefined\}/)
})

test('the far right opens the file with the system application, and its chevron holds the file actions', () => {
  const viewer = read('src/renderer/src/components/FileViewer.tsx')

  // The main segment is the viewer's own system door, judged by the same read
  // gate the page used; a refusal says why instead of doing nothing.
  assert.match(viewer, /window\.pi\.fs\.openWithDefaultApp\(content\.path\)/)
  assert.match(viewer, /Could not open the file: \{message\}/)
  assert.match(viewer, /Could not open the file'\)/)

  // The split is one pill, and its chevron is a menu.
  assert.match(viewer, /className="viewer__open"/)
  assert.match(viewer, /className="viewer__open-more"/)
  assert.match(viewer, /aria-haspopup="menu"/)
  assert.match(viewer, /aria-expanded=\{open\}/)
  // The main segment is not a second way to flip the menu: an open menu closes
  // with the click that leaves the bar.
  assert.match(viewer, /renderTrigger=\{\(\{ open, toggle, close \}\) => \{/)
  assert.match(viewer, /if \(open\) close\(\)/)
  // The menu's Escape belongs to the menu, not to the viewer's find bar or
  // line selection: the viewer's stopPropagation would starve the popover, so
  // both branches stand down while it is open (and the popover marks the key).
  assert.match(viewer, /actionsMenuOpenRef\.current = open/)
  assert.match(viewer, /event\.key === 'Escape' && findOpenRef\.current && !actionsMenuOpenRef\.current/)
  assert.match(viewer, /event\.key === 'Escape' && selectedRangeRef\.current && !actionsMenuOpenRef\.current/)

  // The actions that used to crowd the bar live in that menu now.
  assert.match(viewer, /<FolderOpen size=\{13\} \/> \{t\('Reveal in the file manager'\)\}/)
  assert.match(viewer, /<Link2 size=\{13\} \/> \{t\('Copy the path of the file'\)\}/)
  assert.match(viewer, /<MessageSquarePlus size=\{13\} \/> \{t\('Ask Pi about this file'\)\}/)
  // …and they are rows, not a second bar: no toolbar ghost button carries them.
  assert.doesNotMatch(
    viewer,
    /className="ghost-btn"[\s\S]{0,120}?t\('Copy the path of the file'\)/,
    'copy path grew a second toolbar button'
  )
})

test('the open pill is the bar’s one framed control, and the preview toggle is a view state', () => {
  const css = read('src/renderer/src/styles/file-viewer.css')

  assert.match(css, /\.viewer__open \{[^}]*height: var\(--ctl-sm\);/)
  assert.match(css, /\.viewer__open \{[^}]*border: 1px solid var\(--border\);/)
  assert.match(css, /\.viewer__open-more \{[^}]*border-left: 1px solid var\(--border\);/)
  assert.match(
    css,
    /\.viewer \.viewer__preview-toggle\[data-active='true'\] \{[^}]*background: var\(--bg-active\);/,
    'the preview toggle wears intent ink for a view state'
  )
})

test('the viewer toolbar strings are translated', () => {
  const i18n = read('src/renderer/src/lib/i18n.ts')
  for (const key of [
    'Open with default app',
    'File actions',
    'Refresh the file',
    'Could not open the file',
    'Could not open the file: {message}',
    'Copied to clipboard'
  ]) {
    assert.ok(i18n.includes(`'${key}':`), `missing translation for ${key}`)
  }
})
