/**
 * What a tool-panel page remembers while the reader is on another page.
 *
 * The panel draws one page at a time: switching to the terminal unmounts the
 * file page, and everything that lived in its components went with it — the
 * folders the reader had opened in the tree and how far they had scrolled
 * through a file. A tab that forgets that is not a tab. The state here is
 * presentation-only (no conversation data), so it lives outside the store.
 */

const FILE_SCROLL_LIMIT = 200
const fileScroll = new Map<string, number>()

/** Remember where one file was left. The newest entries stay, oldest go first. */
export function rememberFileScroll(file: string, top: number): void {
  if (!file || !Number.isFinite(top) || top < 0) return
  fileScroll.delete(file)
  fileScroll.set(file, Math.round(top))
  while (fileScroll.size > FILE_SCROLL_LIMIT) {
    const oldest = fileScroll.keys().next()
    if (oldest.done) break
    fileScroll.delete(oldest.value)
  }
}

/** Where one file was left, or 0 when it has not been read yet. */
export function readFileScroll(file: string): number {
  return fileScroll.get(file) ?? 0
}

/** Forget one file's place (a file that no longer exists). */
export function clearFileScroll(file: string): void {
  fileScroll.delete(file)
}

const PAGE_FILE_LIMIT = 100
const pageFiles = new Map<string, string>()

/**
 * The file one inspector page had selected in one conversation.
 *
 * A diff the reader was reading is their place, not conversation data: leaving
 * the Changes page for the terminal and coming back should show the same file,
 * not the first one in the list.
 */
export function rememberPageFile(scope: string, file: string | null): void {
  if (!scope) return
  pageFiles.delete(scope)
  if (file) {
    pageFiles.set(scope, file)
  }
  while (pageFiles.size > PAGE_FILE_LIMIT) {
    const oldest = pageFiles.keys().next()
    if (oldest.done) break
    pageFiles.delete(oldest.value)
  }
}

/** The file one inspector page had selected, or null. */
export function readPageFile(scope: string): string | null {
  return pageFiles.get(scope) ?? null
}

const TREE_KEY_PREFIX = 'pi-desktop:tree-expanded:'

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/** The folders the tree had open for one project root. */
export function readTreeExpanded(root: string | undefined): string[] {
  if (!root) return []
  try {
    const raw = storage()?.getItem(`${TREE_KEY_PREFIX}${root}`)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
  } catch {
    return []
  }
}

/** Save the open folders for one project root. An empty set clears the record. */
export function writeTreeExpanded(root: string | undefined, paths: Iterable<string>): void {
  if (!root) return
  try {
    const list = [...paths].filter((entry) => entry.length > 0)
    if (list.length === 0) storage()?.removeItem(`${TREE_KEY_PREFIX}${root}`)
    else storage()?.setItem(`${TREE_KEY_PREFIX}${root}`, JSON.stringify(list))
  } catch {
    // A locked-down profile must not break the tree; it just forgets.
  }
}
