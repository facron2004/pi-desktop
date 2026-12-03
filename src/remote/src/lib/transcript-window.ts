/**
 * Which rows the phone mounts.
 *
 * The server sends at most a hundred messages, and a phone renders what it mounts:
 * a long conversation therefore costs a markdown parse per message before the
 * reader sees anything. The desktop folds its history by turns and so does this:
 * the newest page is mounted and the rows above it wait behind one control. The
 * counts are the same as the desktop's (`HISTORY_PAGE_TURNS` is twenty turns), but
 * a phone screen holds fewer, so its page is smaller.
 */
import type { ThreadItem } from '@renderer/lib/thread'

/** How many turns the phone opens with, and how many each "earlier" tap adds. */
export const REMOTE_PAGE_TURNS = 12

/** How many turns a transcript holds: every user message starts one. */
export function countTurns(items: readonly ThreadItem[]): number {
  let turns = 0
  for (const item of items) if (item.kind === 'user') turns += 1
  return turns
}

/**
 * Where the newest `turns` turns start.
 *
 * The window has to begin at a turn: a transcript sliced mid-answer would show a
 * tool row whose question is above the fold. A `roundBreak` belongs to the turn
 * below it, so it comes along. `0` means everything fits.
 */
export function visibleStart(items: readonly ThreadItem[], turns: number): number {
  const wanted = Math.max(1, Math.floor(turns))
  let remaining = wanted
  let start = -1
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index]?.kind !== 'user') continue
    remaining -= 1
    if (remaining === 0) {
      start = index
      break
    }
  }
  if (start < 0) return 0
  while (start > 0 && items[start - 1]?.kind === 'roundBreak') start -= 1
  return start
}
