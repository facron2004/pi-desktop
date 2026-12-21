import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * The conversation row's action menu.
 *
 * The row's ellipsis and a right-click on the row are the same menu; it is
 * pinned here as a shape (order, shortcut letters, submenus) because every
 * item has to stay reachable from the row and the labels are what a reader
 * scans.
 */
const read = (relPath: string): string => readFileSync(path.resolve(process.cwd(), relPath), 'utf8')

test('the conversation menu reads pin, rename, copy, unread, branch, archive, delete', () => {
  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  const menu = sidebar.slice(sidebar.indexOf("aria-label={t('More actions')}"))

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
  assert.match(sidebar, /onContextMenu=\{openActionsFromPointer\}/)
  assert.match(sidebar, /if \(more\.getAttribute\('aria-expanded'\) !== 'true'\) more\.click\(\)/)
})

test('the copy and branch rows are submenus, and P/R/A are menu accelerators', () => {
  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  assert.match(sidebar, /<MenuSub label=\{t\('Copy'\)\} icon=\{<Copy size=\{12\} \/>\}>/)
  assert.match(sidebar, /t\('Copy conversation'\)/)
  assert.match(sidebar, /t\('Copy the last answer'\)/)
  assert.match(sidebar, /<MenuSub label=\{t\('Branch'\)\} icon=\{<GitFork size=\{12\} \/>\}>/)
  assert.match(sidebar, /t\('Fork from the latest state'\)/)
  assert.match(sidebar, /t\('Duplicate this conversation'\)/)

  assert.match(sidebar, /aria-keyshortcuts="P"/)
  assert.match(sidebar, /aria-keyshortcuts="R"/)
  assert.match(sidebar, /aria-keyshortcuts="A"/)
  assert.match(sidebar, /event\.key === 'p' \|\| event\.key === 'P'/)
  assert.match(sidebar, /event\.key === 'r' \|\| event\.key === 'R'/)
  assert.match(sidebar, /event\.key === 'a' \|\| event\.key === 'A'/)
  assert.match(sidebar, /className="popover__hint"/)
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

test('the menu rows take 30px, a hint column and an indented submenu', () => {
  const css = read('src/renderer/src/styles/global.css')
  const session = css.match(/\.popover\.session-actions-menu \.popover__item \{[^}]*\}/)
  assert.ok(session, 'the conversation menu row rule exists')
  assert.match(session[0], /min-height: 30px/)
  assert.match(session[0], /font-size: var\(--text-small\)/)
  assert.match(css, /\.popover__hint \{[^}]*margin-left: auto/)
  assert.match(css, /\.popover__chevron \{[^}]*margin-left: auto/)
  assert.match(css, /\.menu-sub__panel \{[^}]*border-left: 1px solid var\(--border-soft\)/)
})
