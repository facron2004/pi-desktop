/**
 * What the sidebar's reveal has already accounted for.
 *
 * The reveal follows a reader's selection, not the app putting a conversation
 * back on screen. A launch or window reload restores the conversation the
 * reader left, the return from Settings paints the same conversation again,
 * and Pi writing a draft to disk renames one conversation under the reveal —
 * none of those is a selection, and each must leave a folded project folded.
 *
 * The Sidebar unmounts while Settings is open, so a component ref cannot
 * remember the last conversation; this module does, for the life of the
 * window. The store records the restore it owns (`rememberRestoreReveal`),
 * because only it knows which conversation `bootstrap` opened.
 */

export interface RevealMemory {
  /** The conversation key the column is standing on. */
  key: string | null
  /** The thread's stable identity; it survives a draft becoming a file. */
  identity: string | null
}

export type RevealAction = 'skip' | 'remember' | 'reveal'

let seen: RevealMemory = { key: null, identity: null }
let restore: { key: string; identity: string } | null = null

/**
 * Decide what the reveal should do for one conversation.
 *
 * - `skip`: the column is already standing on it (a refresh, or the return
 *   from Settings).
 * - `remember`: the app itself put it on screen — a restore, or the same
 *   conversation under the file name Pi wrote its draft to. Its project fold
 *   stands as saved.
 * - `reveal`: the reader selected a different conversation; its project opens
 *   and the row is scrolled into view.
 */
export function revealAction(
  key: string,
  identity: string,
  memory: RevealMemory,
  restored: boolean
): RevealAction {
  if (memory.key === key) return 'skip'
  if (memory.identity !== null && memory.identity === identity) return 'remember'
  if (restored) return 'remember'
  return 'reveal'
}

/** The store records the conversation `bootstrap` restored, once. */
export function rememberRestoreReveal(key: string, identity: string): void {
  restore = { key, identity }
}

/**
 * The restored conversation's identity when this key is the one the store
 * recorded, else `null`.
 *
 * The record is one-shot, and a key that no longer matches is stale: if the
 * reader is already somewhere else, that selection must still reveal.
 */
export function takeRestoreReveal(key: string): string | null {
  if (!restore) return null
  const identity = restore.key === key ? restore.identity : null
  restore = null
  return identity
}

export function seenReveal(): RevealMemory {
  return seen
}

/** Record the conversation the column has accounted for. */
export function rememberSeenReveal(key: string, identity: string): void {
  seen = { key, identity }
}

/** Tests start from an empty window's memory. */
export function resetRevealMemoryForTests(): void {
  seen = { key: null, identity: null }
  restore = null
}
