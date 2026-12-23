import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * The conversation's action menu.
 *
 * The sidebar row's ellipsis, a right-click on the row and the conversation
 * title's ellipsis are one menu (`components/ConversationMenu.tsx`); it is
 * pinned here as a shape (order, shortcut letters, submenus) because every
 * item has to stay reachable and the labels are what a reader scans.
 */
const read = (relPath: string): string => readFileSync(path.resolve(process.cwd(), relPath), 'utf8')

test('the conversation menu reads pin, rename, copy, unread, branch, archive, delete', () => {
  const menu = read('src/renderer/src/components/ConversationMenu.tsx')

  const order = [
    "t('Pin to top')",
    "t('Rename')",
    "label={t('Copy')}",
    "t('Mark as unread')",
    "label={t('Branch')}",
    "t(archived ? 'Restore' : 'Archive')",
    "t('Delete')"
  ]
  let cursor = 0
  for (const entry of order) {
    const at = menu.indexOf(entry, cursor)
    assert.ok(at >= 0, `${entry} is missing from the conversation menu, or is out of order`)
    cursor = at + entry.length
  }

  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  assert.match(sidebar, /onContextMenu=\{openActionsFromPointer\}/)
  assert.match(sidebar, /if \(more\.getAttribute\('aria-expanded'\) !== 'true'\) more\.click\(\)/)
  assert.match(sidebar, /<ConversationMenu/)
  // The sidebar card is the title card's width (200px): one menu, one size.
  assert.match(sidebar, /<Popover\s+align="right"\s+width=\{200\}\s+className="session-actions-menu"/)

  // The title's ellipsis opens the same conversation menu. Its old export and
  // session-tree rows were the app's actions, not the conversation's.
  const app = read('src/renderer/src/App.tsx')
  assert.match(app, /<ConversationMenu/)
  assert.doesNotMatch(menu, /t\('Session tree'\)/)
  assert.doesNotMatch(menu, /Export this conversation as HTML/)
  assert.doesNotMatch(app, /t\('Session tree'\)/)

  // Delete has one confirmation and one busy row: the title menu asks the
  // sidebar rather than opening a second dialog.
  assert.match(app, /requestDeleteSession\(/)
  assert.match(sidebar, /REQUEST_DELETE_SESSION_EVENT/)
})

test('the copy and branch rows are submenus, and P/R/A are menu accelerators', () => {
  const menu = read('src/renderer/src/components/ConversationMenu.tsx')
  assert.match(menu, /<MenuSub label=\{t\('Copy'\)\} icon=\{<Copy size=\{12\} \/>\}>/)
  assert.match(menu, /t\('Copy conversation'\)/)
  assert.match(menu, /t\('Copy the last answer'\)/)
  assert.match(menu, /<MenuSub label=\{t\('Branch'\)\} icon=\{<GitFork size=\{12\} \/>\}>/)
  assert.match(menu, /t\('Fork from the latest state'\)/)
  assert.match(menu, /t\('Duplicate this conversation'\)/)

  assert.match(menu, /aria-keyshortcuts="P"/)
  assert.match(menu, /aria-keyshortcuts="R"/)
  assert.match(menu, /aria-keyshortcuts="A"/)
  assert.match(menu, /event\.key === 'p' \|\| event\.key === 'P'/)
  assert.match(menu, /event\.key === 'r' \|\| event\.key === 'R'/)
  assert.match(menu, /event\.key === 'a' \|\| event\.key === 'A'/)
  assert.match(menu, /className="popover__hint"/)

  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  assert.match(sidebar, /onFork=\{\(\) => onForkSession\(session\)\}/)
  assert.match(sidebar, /onDuplicate=\{\(\) => onDuplicateSession\(session\)\}/)
})

test('copying a conversation reads a cold one from its own file and copies its text', () => {
  const store = read('src/renderer/src/store/useAppStore.ts')
  assert.match(store, /copySession: \(file: string, kind: 'conversation' \| 'answer'\) => Promise<void>/)
  assert.match(store, /window\.pi\.sessions\.hydrate\(file, 'branch'\)/)
  assert.match(store, /itemsFromMessages\(read\.messages\)/)
  assert.match(store, /transcriptOf\(items\) : lastAssistantText\(items\)/)
  assert.match(store, /navigator\.clipboard\.writeText\(text\)/)
})

test('mark as unread puts the row dot back and persists it', () => {
  const store = read('src/renderer/src/store/useAppStore.ts')
  assert.match(store, /markSessionUnread\(file\) \{/)
  assert.match(store, /notice: 'unread'/)
  assert.match(store, /get\(\)\.rememberSessionNotice\(file, 'unread'\)/)
  // A side conversation is not in the main list, so it cannot carry the mark.
  assert.match(store, /isSideKeyInState\(key, get\(\)\)\) return/)
})

test('the menu rows take 30px, and a submenu is a flyout card with a safe-triangle bridge', () => {
  const css = read('src/renderer/src/styles/global.css')
  const session = css.match(/\.popover\.session-actions-menu \.popover__item \{[^}]*\}/)
  assert.ok(session, 'the conversation menu row rule exists')
  assert.match(session[0], /min-height: 30px/)
  assert.match(session[0], /font-size: var\(--text-small\)/)
  assert.match(css, /\.popover__hint \{[^}]*margin-left: auto/)
  assert.match(css, /\.popover__chevron \{[^}]*margin-left: auto/)

  const panel = css.match(/\.popover\.menu-sub__panel \{[^}]*\}/)
  assert.ok(panel, 'the flyout card rule exists')
  assert.match(panel[0], /background: var\(--surface-overlay\)/)
  assert.doesNotMatch(panel[0], /border-left/, 'the indented submenu rule came back')
  const bridge = css.match(/\.menu-sub__bridge \{[^}]*\}/)
  assert.ok(bridge, 'the safe-triangle bridge rule exists')
  assert.match(bridge[0], /position: fixed/)

  const menu = read('src/renderer/src/components/ConversationMenu.tsx')
  assert.match(menu, /clipPath: `polygon\(/)
  assert.match(menu, /className="menu-sub__bridge"/)
  assert.match(menu, /data-popover-parent=\{parentId\}/)
  assert.match(menu, /className="popover menu-sub__panel"/)
  assert.match(menu, /role="menu"/)
})
