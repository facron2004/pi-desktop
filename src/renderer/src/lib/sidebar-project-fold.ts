/**
 * Fold state for the sidebar's project rows: which folders the reader closed.
 *
 * A project row folds the list of conversations under it, so the fold is view
 * state, not anything the session index owns. Like the section heads
 * (`lib/sidebar-fold.ts`) and the archived groups (`lib/archive-fold.ts`) it
 * lives in localStorage and never in `settings.json`.
 *
 * The key is the folder's normalised path, because that is how the project
 * list compares folders: two spellings of one folder (case, slashes, a
 * trailing slash) must be one fold, or a saved fold would miss its row on the
 * next launch.
 */

import { normalisePathKey } from './path'

const COLLAPSED_KEY = 'pi-desktop.sidebar.collapsed-projects'

/** Tests hand in a fake; in the app this is `window.localStorage`. */
export type StringStore = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function storeOrDefault(store?: StringStore): StringStore | null {
  if (store) return store
  if (typeof localStorage === 'undefined') return null
  return localStorage
}

export function readCollapsedProjects(store?: StringStore): Set<string> {
  const source = storeOrDefault(store)
  if (!source) return new Set()
  try {
    const raw = source.getItem(COLLAPSED_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    if (!Array.isArray(parsed)) return new Set()
    const keys = parsed
      .filter((key): key is string => typeof key === 'string')
      .map(normalisePathKey)
    return new Set(keys)
  } catch {
    // Unreadable storage means no fold preference: every project is open.
    return new Set()
  }
}

export function writeCollapsedProjects(collapsed: Iterable<string>, store?: StringStore): void {
  const target = storeOrDefault(store)
  if (!target) return
  try {
    target.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed].map(normalisePathKey)))
  } catch {
    // A full or disabled storage must not break the sidebar.
  }
}

/** Toggle one project without mutating the caller's set. */
export function toggleCollapsedProject(current: Set<string>, projectPath: string): Set<string> {
  const key = normalisePathKey(projectPath)
  const next = new Set(current)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
}

/**
 * Whether one project's conversations are on screen.
 *
 * A filter in the sidebar's field opens the project: a match inside a folded
 * list would be invisible. The filter never touches the saved fold, so
 * clearing it restores the column the reader left.
 */
export function projectExpanded(
  collapsed: ReadonlySet<string>,
  projectPath: string,
  filtering: boolean
): boolean {
  return filtering || !collapsed.has(normalisePathKey(projectPath))
}
