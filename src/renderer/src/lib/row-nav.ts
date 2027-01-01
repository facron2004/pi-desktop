/**
 * Where a row-list key moves the keyboard.
 *
 * Several columns in the app are "one keyboard stop per row plus the arrows":
 * the scheduled-task list, the two changed-file lists, the commit dialog's
 * recent commits and its detail dialog's file list keep every row reachable by
 * Tab and add bounded Up/Down plus Home/End on top, so a reading of twenty rows
 * does not mean twenty presses of Down. The rule is the same each time, and it
 * lives here so the column that is added next does not write it a fifth way.
 *
 * Returns `undefined` for a key the list does not own, so a caller can leave it
 * to the row's own button behaviour. The move is bounded, never wrapping: an
 * arrow at the end stops there instead of jumping back to the top, which in a
 * list that also shows a preview would read as a jump.
 *
 * The rule only says where the keyboard goes. What the caller does with the row
 * is its own decision: the changed-file lists select the row so the diff
 * follows a click, while the commit history only moves the focus — applying a
 * commit message because an arrow passed over it would be a misfire.
 */
export function rowIndexAfterKey(key: string, index: number, count: number): number | undefined {
  if (count <= 0 || index < 0 || index >= count) return undefined
  switch (key) {
    case 'ArrowDown':
      return Math.min(count - 1, index + 1)
    case 'ArrowUp':
      return Math.max(0, index - 1)
    case 'Home':
      return 0
    case 'End':
      return count - 1
    default:
      return undefined
  }
}

/**
 * Which hunk a jump lands on, from each hunk's top relative to the top of the
 * diff's scroll area.
 *
 * Forward lands on the first hunk that starts below the top edge. Backward
 * lands on the last hunk that starts above it. Both stop at the ends.
 * A hunk within slack pixels of the edge counts as aligned with it.
 */
export function hunkIndexAfterJump(
  tops: readonly number[],
  direction: 1 | -1,
  slack = 4
): number | undefined {
  if (tops.length === 0) return undefined
  if (direction === 1) {
    const next = tops.findIndex((top) => top > slack)
    return next === -1 ? tops.length - 1 : next
  }
  for (let index = tops.length - 1; index >= 0; index -= 1) {
    if (tops[index] < -slack) return index
  }
  return 0
}

/**
 * Whether a forward hunk jump is stuck on the last rendered hunk while the
 * diff still has rows behind "Show more".
 *
 * The diff paints at most a page of rows, so the next changed hunk may not be
 * in the document yet. Forward then lands on the last rendered block, and if
 * that block is already at or above the top edge the jump cannot move. The
 * caller loads the next page and asks again. A last block that still starts
 * below the edge is a real destination, so it is not treated as stuck.
 */
export function hunkJumpNeedsMoreRows(
  index: number | undefined,
  blockCount: number,
  targetTop: number | undefined,
  hasMore: boolean,
  direction: 1 | -1,
  slack = 4
): boolean {
  if (direction !== 1 || !hasMore || index === undefined || blockCount <= 0) return false
  if (index !== blockCount - 1) return false
  return targetTop !== undefined && targetTop <= slack
}
