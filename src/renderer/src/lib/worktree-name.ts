/**
 * The next free branch for a session-start worktree.
 *
 * The current branch is the stem (`main` → `main-wt`, then `main-wt-2`), and
 * a branch that was itself created this way is stripped back first so a
 * worktree of a worktree does not stack `-wt-wt`.
 */
export function nextWorktreeBranch(current: string | undefined, taken: Iterable<string>): string {
  const used = new Set(taken)
  const stripped = (current ?? '')
    .trim()
    .replace(/-wt(?:-\d+)?$/, '')
    .replace(/[^A-Za-z0-9._/-]+/g, '-')
    .replace(/\/{2,}/g, '/')
    .replace(/^[-./]+|[-./]+$/g, '')
  const base = (stripped || 'worktree').slice(0, 200)
  const stem = `${base}-wt`
  if (!used.has(stem)) return stem
  let n = 2
  while (used.has(`${stem}-${n}`)) n += 1
  return `${stem}-${n}`
}

/** A conversation has started once it has a user prompt or an assistant reply. */
export function conversationStarted(items: readonly { kind: string }[]): boolean {
  return items.some((item) => item.kind === 'user' || item.kind === 'assistant')
}

/**
 * True when a conversation has something to show before its first item exists.
 *
 * The prompt a reader sends leaves the composer before Pi echoes it back, and a
 * cold process takes seconds: the view has no items yet, and the shell drew the
 * welcome screen for that whole window — the greeting a brand new chat shows.
 * The reader had just sent a message and was looking at a new chat again, with
 * the prompt, the wait row and the failure banners all out of sight. A run that
 * is opening (or the failure that ended one) is a conversation on screen, not a
 * new chat.
 */
export function conversationOpening(
  thread: { isStreaming?: boolean; run?: { settled?: boolean }; error?: string } | undefined
): boolean {
  if (!thread) return false
  return Boolean(thread.isStreaming) || thread.run?.settled === false || Boolean(thread.error)
}
