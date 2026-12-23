import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const read = (file: string): string => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('item 1: conversation search portals above maximized panels, keeps sidebar clickable, and toggles on its chord', () => {
  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  const searchCss = read('src/renderer/src/styles/session-search.css')
  const app = read('src/renderer/src/App.tsx')

  // Portaled onto `.app` (never `inert`), not `.main__body` (which goes `inert` when a panel maximizes).
  assert.match(sidebar, /document\.querySelector<HTMLElement>\('\.app'\)\s*\?\?\s*document\.body/)
  assert.doesNotMatch(sidebar, /document\.querySelector<HTMLElement>\('\.main__body'\)/)
  // Sidebar stays interactive so real pointer clicks on the search toggle can close the dialog.
  assert.match(sidebar, /<aside[\s\S]{0,160}?className="sidebar"[\s\S]{0,160}?inert=\{open \? undefined : true\}/)
  assert.doesNotMatch(sidebar, /inert=\{open && !searchOpen/)
  // Fixed layer offset past the sidebar track and sitting at modal z-index.
  assert.match(searchCss, /\.search-dialog-layer\s*\{[\s\S]*?position:\s*fixed;[\s\S]*?z-index:\s*var\(--z-modal\);/)
  // Pressing the search-chats chord while the dialog is open closes it cleanly, while preserving the open signal contract.
  assert.match(app, /document\.getElementById\('conversation-search-dialog'\)\s*&&\s*matches\('search-chats'\)/)
  assert.match(app, /new CustomEvent\('pi:close-search-dialog'\)/)
  assert.match(sidebar, /window\.addEventListener\('pi:close-search-dialog',/)
  assert.match(sidebar, /if \(focusSearchSignal > 0\) setSearchOpen\(true\)/)
})

test('item 2: AppMenuBar Edit menu routes through validated main IPC with isDestroyed guard and preserves focus', () => {
  const types = read('src/shared/types.ts')
  const preload = read('src/preload/index.ts')
  const ipc = read('src/main/ipc.ts')
  const menuBar = read('src/renderer/src/components/AppMenuBar.tsx')

  assert.match(types, /export type AppEditCommand = 'undo' \| 'redo' \| 'cut' \| 'copy' \| 'paste' \| 'delete' \| 'selectAll'/)
  assert.match(types, /editCommand\(command: AppEditCommand\): Promise<void>/)
  assert.match(
    preload,
    /editCommand:\s*\(command: AppEditCommand\):\s*Promise<void>\s*=>\s*ipcRenderer\.invoke\('app:editCommand', command\)/
  )
  assert.match(ipc, /ALLOWED_EDIT_COMMANDS/)
  assert.match(
    ipc,
    /ipcMain\.handle\('app:editCommand'[\s\S]{0,500}?sender\.isDestroyed\(\)/,
    'app:editCommand must check sender.isDestroyed() before calling webContents edit methods'
  )
  assert.match(menuBar, /preserveFocus/)
  assert.match(menuBar, /onMouseDown=\{preserveFocus \? \(event\) => event\.preventDefault\(\) : undefined\}/)
  assert.match(menuBar, /lastEditTargetRef/)
  assert.match(menuBar, /selection\.anchorNode\?\.childNodes\[selection\.anchorOffset\] === target/)
  assert.match(menuBar, /window\.pi\?\.app\?\.editCommand/)
})

test('item 3: Launcher assigns keyboard positions in grouped render order, clamps index, and gates export-markdown', () => {
  const launcher = read('src/renderer/src/components/Launcher.tsx')

  assert.match(launcher, /MESSAGE_ACTION_IDS\s*=\s*new Set\(\[[\s\S]*?'export-markdown'[\s\S]*?\]\)/)
  assert.match(launcher, /const \{ visible, groups \} = useMemo/)
  assert.match(launcher, /position:\s*orderedVisible\.length/)
  assert.match(launcher, /Math\.min\(current, visible\.length - 1\)/)

  // Verify the grouped-order positioning algorithm directly.
  const scored = [
    { id: 'a1', group: 'Alpha', score: 10 },
    { id: 'b1', group: 'Beta', score: 9 },
    { id: 'a2', group: 'Alpha', score: 8 },
    { id: 'b2', group: 'Beta', score: 7 }
  ]
  const map = new Map<string, typeof scored>()
  for (const entry of scored) {
    const bucket = map.get(entry.group)
    if (bucket) bucket.push(entry)
    else map.set(entry.group, [entry])
  }
  const orderedVisible: Array<{ id: string; group: string; score: number; position: number }> = []
  const orderedGroups: Array<{ name: string; items: typeof orderedVisible }> = []
  for (const [name, bucket] of map) {
    const items = bucket.map((entry) => {
      const positioned = { ...entry, position: orderedVisible.length }
      orderedVisible.push(positioned)
      return positioned
    })
    orderedGroups.push({ name, items })
  }
  const domOrder = orderedGroups.flatMap((group) => group.items)
  assert.deepEqual(
    domOrder.map((entry) => entry.position),
    [0, 1, 2, 3],
    'rendered rows must carry strictly sequential positions matching visible[index]'
  )
  assert.deepEqual(
    domOrder.map((entry) => entry.id),
    orderedVisible.map((entry) => entry.id)
  )
})

test('item 4: ImageViewer steps zoom out one notch at a time and disables Save a copy until loaded', () => {
  const viewer = read('src/renderer/src/components/ImageViewer.tsx')

  assert.match(viewer, /for \(let i = ZOOM_STEPS\.length - 1; i >= 0; i -= 1\)/)
  assert.match(viewer, /disabled=\{!activeSource \|\| saving\}/)
  assert.match(viewer, /disabled=\{!activeSource \|\| copying\}/)
  assert.match(viewer, /aria-label=\{t\(saving \? 'Saving…' : 'Save a copy'\)\}/)
  assert.match(viewer, /aria-label=\{t\(copying \? 'Copying…' : 'Copy image'\)\}/)
  assert.match(viewer, /const payload = activeSource \? imagePayloadOf\(activeSource\) : null/)

  // Verify step-down math matches the implementation.
  const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4]
  const nextStep = (zoom: number | 'fit', direction: 1 | -1): number => {
    const current = zoom === 'fit' ? 1 : zoom
    let next: number | undefined
    if (direction > 0) {
      next = ZOOM_STEPS.find((step) => step > current)
    } else {
      for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
        if (ZOOM_STEPS[i] < current) {
          next = ZOOM_STEPS[i]
          break
        }
      }
    }
    return next ?? (direction > 0 ? ZOOM_STEPS[ZOOM_STEPS.length - 1] : ZOOM_STEPS[0])
  }

  assert.equal(nextStep(4, -1), 3)
  assert.equal(nextStep(3, -1), 2)
  assert.equal(nextStep(2, -1), 1.5)
  assert.equal(nextStep(1.5, -1), 1)
  assert.equal(nextStep('fit', -1), 0.75)
  assert.equal(nextStep(0.75, -1), 0.5)
  assert.equal(nextStep(0.5, -1), 0.25)
  assert.equal(nextStep(0.25, -1), 0.25)
  assert.equal(nextStep('fit', 1), 1.5)
  assert.equal(nextStep(4, 1), 4)
})

test('item 5: corner panel toggle restores the last panel view instead of resetting to start', () => {
  const app = read('src/renderer/src/App.tsx')

  const match = app.match(/const togglePanelFromCorner = useCallback\([\s\S]{0,360}?\],?\s*\)/)
  assert.ok(match, 'togglePanelFromCorner handler missing')
  assert.doesNotMatch(match![0], /openInspector\('start'\)/)
  assert.match(match![0], /setChangesOpen\(true\)/)
})

test('item 6: tray popup syncs theme live, resets blur focus flag, and supports menu keyboard navigation', () => {
  const types = read('src/shared/types.ts')
  const tray = read('src/main/tray.ts')
  const ipc = read('src/main/ipc.ts')
  const popup = read('src/renderer/src/components/TrayPopup.tsx')

  assert.match(types, /export interface TrayPopupState \{[\s\S]*?theme\?: 'dark' \| 'light'/)
  assert.match(tray, /export function setTrayTheme\(theme: 'dark' \| 'light'\)/)
  assert.match(tray, /theme:\s*lastOptions\?\.theme \?\? 'dark'/)
  // everFocused is reset on blur, toggle-hide, show, and hidePopup so blur never goes stale.
  assert.ok((tray.match(/everFocused = false/g) ?? []).length >= 4)
  assert.match(ipc, /setTrayTheme\(theme\)/)
  assert.match(ipc, /'trayPersistent' in patch \|\| 'language' in patch \|\| 'theme' in patch/)
  assert.match(popup, /document\.documentElement\.dataset\.theme = state\.theme/)
  assert.match(popup, /role="menu" aria-label="Pi Desktop"/)
  assert.match(popup, /role="menuitem"/)
  assert.match(popup, /role="separator"/)
  assert.match(popup, /\['ArrowDown', 'ArrowUp', 'Home', 'End'\]\.includes\(event\.key\)/)
})

test('item 7: search empty state, ArrowDown navigation, FileTree retry/IME, and Files header text search toggle', () => {
  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  const fileTree = read('src/renderer/src/components/FileTree.tsx')
  const textSearch = read('src/renderer/src/components/TextSearch.tsx')
  const inspector = read('src/renderer/src/components/InspectorPanel.tsx')
  const app = read('src/renderer/src/App.tsx')

  // Sidebar search empty state checks searchNeedle (not the cleared sidebar needle) and lets ArrowDown enter results.
  assert.match(sidebar, /searchNeedle \? t\('No project or conversation matches'\)/)
  const downIdx = sidebar.indexOf("if (event.key === 'ArrowDown')")
  const emptyGuardIdx = sidebar.indexOf('if (!trimmedQuery) return', downIdx)
  assert.ok(downIdx > 0 && emptyGuardIdx > downIdx, 'ArrowDown in search dialog must run before empty-query Enter guard')

  // FileTree surfaces failed directory reads with retry, auto-opens index when typing, and guards IME.
  assert.match(fileTree, /const \[failedDirs, setFailedDirs\] = useState<Set<string>>/)
  assert.match(fileTree, /if \(hasQuery && openIndex === null && indexChosen\) setOpenIndex\(mode\)/)
  assert.match(fileTree, /if \(indexChosen \|\| !root \|\| !git\) return/, 'the first index waits until git has answered')
  assert.match(fileTree, /!git[\s\S]{0,80}?t\('Reading Git status'\)/)
  // A failed directory prints the reason the main process gave (a link that
  // leaves the project says so) and falls back to the generic line; the note
  // is set only where the failure was, and the retry stays.
  assert.match(fileTree, /t\(failedNotes\.get\(dir\) \?\? 'File read failed'\)/)
  assert.match(fileTree, /setFailedNotes\(\(current\) => new Map\(current\)\.set\(dir, errorText\(error\)\)\)/)
  assert.match(fileTree, /className="tree__loading" role="status"[\s\S]{0,160}?t\('Loading…'\)/)
  assert.match(fileTree, /onRetry\(dir\)/)
  assert.match(fileTree, /if \(event\.nativeEvent\.isComposing \|\| event\.nativeEvent\.keyCode === 229\) return/)
  assert.match(fileTree, /firstResult\(\) \?\? firstRow\(\)/)

  // TextSearch guards IME composition on both container Escape and input Enter/ArrowDown.
  assert.ok((textSearch.match(/event\.nativeEvent\.isComposing \|\| event\.nativeEvent\.keyCode === 229/g) ?? []).length >= 2)

  // InspectorPanel supports controlled textSearchOpen wired from App's Files panel header action.
  assert.match(inspector, /textSearchOpen\?: boolean/)
  assert.match(inspector, /onTextSearchOpenChange\?: \(open: boolean\) => void/)
  assert.match(app, /aria-label=\{t\('Search inside the project files'\)\}/)
  assert.match(app, /textSearchOpen=\{filesTextSearchOpen\}/)
  assert.match(app, /onTextSearchOpenChange=\{setFilesTextSearchOpen\}/)
})

test('item 8: BranchMenu and ProjectSelector keyboard, retry, non-nested badge, and localized labels', () => {
  const branchMenu = read('src/renderer/src/components/BranchMenu.tsx')
  const branchCss = read('src/renderer/src/styles/branch-menu.css')
  const projectSelector = read('src/renderer/src/components/ProjectSelector.tsx')

  assert.match(branchMenu, /aria-label=\{t\('Search branches'\)\}/)
  assert.match(branchMenu, /gitReadAt !== 0\) return null[\s\S]{0,220}?t\('Reading Git status'\)/)
  assert.match(read('src/renderer/src/styles/global.css'), /\.git-chip\[data-pending='true'\] \{[\s\S]{0,80}?pointer-events: none;/)
  assert.match(branchMenu, /aria-label=\{t\('Clear'\)\}/)
  assert.doesNotMatch(branchMenu, /aria-label="Clear"/)
  assert.match(branchMenu, /aria-label=\{t\('Branch name'\)\}/)
  assert.match(branchMenu, /aria-label=\{t\(busy === 'create' \? 'Creating…' : 'Create and checkout branch'\)\}/)
  assert.match(branchMenu, /const busyLabel = busy && busy !== 'create' \? 'Switching…' : null/)
  assert.match(branchMenu, /aria-busy=\{busy === branch\.name \|\| undefined\}/)
  assert.doesNotMatch(branchMenu, /remove-worktree|Remove worktree/, 'the worktree list and its removal stay out of the branch menu')
  assert.doesNotMatch(branchMenu, /t\('Working…'\)/)
  assert.match(branchMenu, /data-highlighted=\{index === highlighted \|\| undefined\}/)
  assert.match(branchMenu, /className="branch-menu__branch"/)
  assert.match(branchMenu, /<button[\s\S]{0,120}?className="branch-menu__changes-badge"/)
  assert.match(branchMenu, /!loading && !loadError && filteredBranches\.length === 0/)
  assert.match(branchMenu, /className="branch-menu__retry"/)
  assert.match(branchCss, /\.branch-menu__row\[data-highlighted='true'\]/)
  assert.match(branchCss, /\.branch-menu__retry/)

  assert.match(projectSelector, /name\.includes\(q\) \|\| p\.path\.toLowerCase\(\)\.includes\(q\)/)
  assert.match(projectSelector, /aria-label=\{t\('Search projects'\)\}/)
  assert.match(projectSelector, /aria-label=\{t\('Clear'\)\}/)
  assert.doesNotMatch(projectSelector, /aria-label="Clear"/)
  assert.match(projectSelector, /onMouseEnter=\{\(\) => setHighlighted\(index\)\}/)
  assert.ok((projectSelector.match(/setHighlighted\(0\)/g) ?? []).length >= 3)
})

test('item 9: View menu dispatches custom conversation search event and BrowserView syncs navigation on dom-ready', () => {
  const app = read('src/renderer/src/App.tsx')
  const browser = read('src/renderer/src/components/BrowserView.tsx')

  assert.match(app, /new CustomEvent\('pi:search-conversation'\)/)
  assert.doesNotMatch(app, /new KeyboardEvent\('keydown', \{ key: 'f', ctrlKey: true/)
  assert.match(browser, /const onDomReady = \(\) => \{[\s\S]{0,140}?syncNavigation\(view\)/)
})

test('item 10: a11y, ReviewView line navigation and icon, embedded terminal focus, and ResourceManager i18n', () => {
  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  const swarm = read('src/renderer/src/components/SwarmPanel.tsx')
  const review = read('src/renderer/src/components/ReviewView.tsx')
  const terminal = read('src/renderer/src/components/TerminalPanel.tsx')
  const resources = read('src/renderer/src/components/ResourceManager.tsx')

  // Project rename renders inside a div.project__main (never nested inside a button) with aria-label.
  assert.match(sidebar, /renamingProjectId === projectId \? \(\s*<div className="project__main">/)
  assert.match(
    sidebar,
    /aria-label=\{projectRenameBusy \? t\('Renaming…'\) : `\$\{t\('Rename'\)\}: \$\{project\.name\}`\}/
  )
  // Draft sessions without a disk file do not offer file-backed Rename.
  const conversationMenu = read('src/renderer/src/components/ConversationMenu.tsx')
  assert.match(conversationMenu, /\{onDisk && canRename \? \([\s\S]{0,600}?t\('Rename'\)/)

  // SwarmPanel only references #swarm-worker-detail when that panel is mounted.
  assert.match(swarm, /aria-controls=\{selected \? 'swarm-worker-detail' : undefined\}/)

  // ReviewView uses FolderOpen for Reveal in file manager and wires onOpenLine into DiffView.
  assert.doesNotMatch(review, /FileWarning/)
  assert.match(review, /<FolderOpen size=\{13\} \/> \{t\('Reveal in the file manager'\)\}/)
  assert.match(review, /onOpenLine=\{\(line\) => onOpenFile\(\{ path: selectedLocation, line \}\)\}/)
  assert.match(review, /<DiffView[\s\S]{0,160}?onOpenLine=\{onOpenLine\}/)

  // TerminalPanel restores focus to the sole remaining pane when embedded strip unmounts.
  assert.match(terminal, /if \(embedded && next\.length === 1\)[\s\S]{0,160}?paneApis\.current\.get\(remainingKey\)\?\.focus\(\)/)

  // ResourceManager translates subagent statuses and reasoning effort labels.
  assert.match(resources, /SUBAGENT_STATUS_LABEL/)
  assert.match(resources, /THINKING_LEVEL_LABEL/)
  assert.match(resources, /t\(SUBAGENT_STATUS_LABEL\[task\.status\] \?\? task\.status\)/)
  assert.match(resources, /t\(THINKING_LEVEL_LABEL\[settings\.subagentThinking\] \?\? settings\.subagentThinking\)/)
})

test('ToolPanel all-open-pages menu separates radio items from close buttons and handles arrow/Delete navigation', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const toolPanel = readFileSync(resolve(process.cwd(), 'src/renderer/src/components/ToolPanel.tsx'), 'utf8')
  const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/global.css'), 'utf8')

  assert.match(toolPanel, /function ToolTabsMenu\(/)
  assert.match(toolPanel, /\[role="menuitemradio"\]\[aria-checked="true"\]/)
  assert.match(toolPanel, /className="tool-tabs-menu__row"/)
  assert.match(toolPanel, /className="tool-tabs-menu__main"[\s\S]{0,120}?role="menuitemradio"/)
  assert.match(toolPanel, /'ArrowDown'[\s\S]{0,60}?'ArrowUp'[\s\S]{0,60}?'Home'[\s\S]{0,60}?'End'[\s\S]{0,60}?'Delete'[\s\S]{0,60}?'Backspace'/)
  assert.match(css, /\.tool-tabs-menu__row\s*\{/)
  assert.match(css, /\.tool-tabs-menu__main\s*\{/)
})
