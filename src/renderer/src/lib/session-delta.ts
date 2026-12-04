/**
 * Applying a refresh's delta to the conversation list on screen.
 *
 * A refresh after a turn says which conversation grew, and the main process
 * answers with the rows it read again and the files that left — one row instead of
 * every row (a library of six thousand conversations answers with eighteen hundred
 * kilobytes today). The list on screen is updated from that: the changed rows
 * replace their old selves by file, the removed files are dropped, and a new
 * conversation is inserted where its `updatedAt` puts it. Every other row keeps its
 * object, so the sidebar re-renders the rows that changed and nothing else.
 *
 * `null` means the delta does not fit the list on screen — `total` disagrees with
 * what the merge produced, which is how a caller learns its list is stale. The
 * caller asks for the whole list again; a delta is never trusted over a count.
 */
import type { SessionListDelta, SessionMeta } from '@shared/types'

export function applySessionDelta(
  current: readonly SessionMeta[],
  delta: SessionListDelta
): SessionMeta[] | null {
  const removed = new Set(delta.removed)
  const changed = new Map(delta.changed.map((row) => [row.file, row]))
  const next: SessionMeta[] = []
  for (const row of current) {
    if (removed.has(row.file)) continue
    const replacement = changed.get(row.file)
    if (replacement === undefined) {
      next.push(row)
      continue
    }
    changed.delete(row.file)
    next.push(replacement)
  }
  for (const row of changed.values()) next.push(row)
  if (delta.total !== next.length) return null
  next.sort((left, right) => right.updatedAt - left.updatedAt || left.file.localeCompare(right.file))
  return next
}
