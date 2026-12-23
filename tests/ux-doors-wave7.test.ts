import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { translate } from '../src/renderer/src/lib/i18n'
import { buildApplicationMenuTemplate } from '../src/main/menu'
import type { AppMenuAction } from '../src/shared/types'

/**
 * Wave 7: a cold door answers the press.
 *
 * Every dialog the app can open is a lazy chunk. The first press of
 * `Ctrl+Shift+P`, `Ctrl+,` or `Ctrl+Shift+T` used to render a `null` fallback,
 * so the window looked as if it had missed the key for the ~320 ms the chunk
 * took to arrive (measured with `output/audit/check-door-feedback.mjs`). The
 * fallback is now a small loading pill, delayed just long enough that a warm
 * open (11 ms) never flashes it.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the loading pill is announced and delayed', () => {
  const source = read('src/renderer/src/components/OverlayLoading.tsx')
  assert.match(source, /window\.setTimeout\(\(\) => setVisible\(true\), 120\)/, 'the pill is not delayed')
  assert.match(source, /if \(!visible\) return null/, 'the pill would paint before the delay')
  assert.match(source, /className="overlay-loading" role="status" aria-live="polite"/, 'the pill is not a polite status')
  assert.match(source, /t\('Loading…'\)/, 'the pill has no translated label')
  // The pill is a door's answer, not a page: it must not invent a second
  // translated string for the same wait.
  const i18n = read('src/renderer/src/lib/i18n.ts')
  assert.match(i18n, /'Loading…': '正在加载…'/, 'the loading label has no Chinese reading')
  assert.equal(translate('Loading…', 'zh-CN'), '正在加载…')
})

test('every lazy dialog uses the pill; the question dock does not', () => {
  const app = read('src/renderer/src/App.tsx')
  const fallbacks = [...app.matchAll(/<Suspense fallback=\{<OverlayLoading \/>\}>/g)].length
  // Six doors needed the pill until settings became a page of the shell: a page
  // answers with the page's own loading mark (`FeatureLoading`), like the other
  // desk pages, and a full-window pill over it would read as a dialog. The
  // trust prompt a new project opens is the sixth dialog, and it keeps the pill.
  assert.equal(fallbacks, 6, `expected the six dialog doors to use the pill, found ${fallbacks}`)
  assert.match(
    app,
    /const ProjectTrustDialog = lazyDoor\([\s\S]{0,220}<OverlayLoading \/>/,
    'the project trust prompt lost its pill'
  )
  assert.match(app, /import \{ OverlayLoading \} from '\.\/components\/OverlayLoading'/, 'App does not import the pill')
  // The extension dialog is a blocking question, not a door the reader opened:
  // a question must arrive whole, and its own dock draws the wait.
  assert.match(
    app,
    /extensionDialogMounted \? \([\s\S]{0,160}?<Suspense fallback=\{null\}>/,
    'the extension dialog gained a loading pill'
  )
})

test('the pill is a quiet fixed mark above the page', () => {
  const css = read('src/renderer/src/styles/global.css')
  assert.match(
    css,
    /\.overlay-loading \{[\s\S]{0,600}?position: fixed;[\s\S]{0,400}?z-index: var\(--z-modal\);[\s\S]{0,600}?pointer-events: none;/,
    'the pill is not a fixed, click-through mark above the page'
  )
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))
  assert.match(reduced, /\.overlay-loading,/, 'the pill still fades in under reduced motion')
})

test('openInspector preserves Files preview across tab changes and supports review tab', () => {
  const app = read('src/renderer/src/App.tsx')
  const types = read('src/shared/types.ts')

  assert.match(
    types,
    /export interface InspectorRequest \{[\s\S]{0,120}?'review'/,
    "InspectorRequest['tab'] must include 'review'"
  )
  assert.match(
    app,
    /const openInspector = useCallback\(\(view: ToolPanelView\) => \{[\s\S]{0,180}?handlePanelViewChange\(view\)/,
    'openInspector must delegate to handlePanelViewChange so Files preview survives view changes'
  )
  assert.match(
    app,
    /handlePanelViewChange = useCallback\(\(view: ToolPanelView\) => \{[\s\S]{0,360}?if \(panelViewRef\.current === 'files'\)\s*\{\s*filesFileRef\.current = inspectorFileRef\.current\s*\}[\s\S]{0,80}?if \(view === 'files'\) setInspectorFile\(filesFileRef\.current\)/,
    're-opening Files while already on Files must sync and preserve the active preview'
  )
  assert.match(
    app,
    /request\?\.tab === 'review' \? 'review' : 'changes'/,
    'pi:open-inspector must handle the review tab'
  )
})

test('Launcher copy-project-path confirms with toast, gates invisible settings toggles, and macOS View menu matches AppMenuBar', () => {
  const launcher = read('src/renderer/src/components/Launcher.tsx')
  const app = read('src/renderer/src/App.tsx')

  assert.match(
    launcher,
    /id:\s*'copy-project-path'[\s\S]{0,240}?writeText\(workspace\.path\)[\s\S]{0,120}?showToast\(t\('Copied to clipboard'\)\)/
  )
  assert.match(launcher, /if \(action\.id === 'sidebar'\) return shell\.sidebarAvailable !== false/)
  assert.match(launcher, /if \(action\.id === 'toggle-panel'\) return shell\.panelAvailable !== false/)
  assert.match(app, /sidebarAvailable:\s*deskPage !== 'settings'/)
  assert.match(app, /panelAvailable:\s*deskPage !== 'settings'/)

  const actions: AppMenuAction[] = []
  const enMenu = buildApplicationMenuTemplate({
    platform: 'darwin',
    language: 'en',
    isPackaged: true,
    onAction: (action) => actions.push(action),
    openExternal: () => {}
  })
  assert.ok(enMenu)
  const viewMenu = enMenu.find((item) => item.label === 'View')
  const sub = Array.isArray(viewMenu?.submenu) ? viewMenu.submenu : []
  for (const label of [
    'Toggle tools panel',
    'Review',
    'Images',
    'Swarm',
    'Scheduled tasks',
    'Plugin and skill marketplace'
  ]) {
    const entry = sub.find((item) => item.label === label)
    assert.ok(entry, `macOS View menu is missing ${label}`)
    entry.click?.({} as never, undefined, {} as never)
  }
  assert.deepEqual(actions, [
    'toggle-tools-panel',
    'open-review',
    'open-images',
    'open-swarm',
    'open-scheduled',
    'open-marketplace'
  ])
  for (const menuCase of [
    "case 'toggle-tools-panel':",
    "case 'open-review':",
    "case 'open-images':",
    "case 'open-swarm':",
    "case 'open-scheduled':",
    "case 'open-marketplace':"
  ]) {
    assert.ok(app.includes(menuCase), `App onMenuAction missing ${menuCase}`)
  }
})

test('Wave 4 titlebar More actions alignment, rename guards, and Settings/Launcher thread gating hold', () => {
  const app = read('src/renderer/src/App.tsx')
  const css = read('src/renderer/src/styles/global.css')
  const menuBar = read('src/renderer/src/components/AppMenuBar.tsx')
  const launcher = read('src/renderer/src/components/Launcher.tsx')

  assert.match(css, /\.titlebar__identity > \.popover-wrap \{\s*flex: 0 0 auto;/)
  assert.match(app, /<Popover\s+key=\{activeSessionKey\}\s+align="left"\s+width=\{200\}\s+className="session-actions-menu"/)
  assert.match(app, /<ConversationMenu/)
  assert.match(app, /canRename=\{!subagentSelection\}/)
  assert.match(app, /aria-label=\{t\('More actions'\)\}/)
  assert.match(app, /if \(deskPage \|\| subagentSelection\) setRenaming\(false\)/)
  assert.match(app, /if \(deskPage \|\| subagentSelection \|\| !\(hasItems \|\| activeSessionFile \|\| sessionName\)\) return/)
  const conversationMenu = read('src/renderer/src/components/ConversationMenu.tsx')
  assert.match(conversationMenu, /\{onDisk && canRename \? \([\s\S]{0,600}?t\('Rename'\)/)
  assert.match(app, /conversationAvailable:\s*deskPage !== 'settings'/)
  assert.match(app, /renameAvailable:\s*!deskPage && !subagentSelection/)

  assert.doesNotMatch(menuBar, /Open project folder/)
  assert.match(menuBar, /label: t\('Search conversation'\),[\s\S]{0,120}?disabled: !hasItems \|\| settingsOpen/)
  assert.match(launcher, /if \(action\.id === 'rename'\) return hasMessages && shell\.renameAvailable !== false/)
})
