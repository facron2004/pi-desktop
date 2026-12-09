/**
 * Keeping a highlighted row in view while the arrows walk a list.
 *
 * `scrollIntoView({ block: 'nearest' })` moves **every** ancestor it has to: the
 * list, the popover card, the composer's column and the page with it. Holding ↓
 * in the `/` list therefore made the whole palette travel while the list's own
 * scroll jumped one row at a time — the row landed flush against the edge and
 * the card slid with it. This scrolls the row's own scroller and nothing else,
 * keeps a few pixels of air above and below the row, and eases the move over a
 * few frames so a held key reads as one movement instead of a stutter.
 */

/** Air kept between the row and the list's edge, in pixels. */
export const REVEAL_MARGIN = 4

/** How long one reveal takes, in milliseconds. */
export const REVEAL_DURATION_MS = 110

interface Box {
  top: number
  bottom: number
}

/**
 * How far the list has to move to hold this row in view — negative to scroll
 * up — or 0 when the row is already inside the band. A row taller than the band
 * is shown from its top, which is the part a reader reads first.
 */
export function revealDelta(view: Box, row: Box, margin = REVEAL_MARGIN): number {
  if (row.top < view.top + margin) return row.top - (view.top + margin)
  if (row.bottom > view.bottom - margin) return row.bottom - (view.bottom - margin)
  return 0
}

/** The scroll offset a reveal would land on, clamped to the list's own range. */
export function revealTarget(
  list: Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>,
  view: Box,
  row: Box,
  margin = REVEAL_MARGIN
): number {
  const delta = revealDelta(view, row, margin)
  if (!delta) return list.scrollTop
  const max = Math.max(0, list.scrollHeight - list.clientHeight)
  return Math.min(max, Math.max(0, list.scrollTop + delta))
}

const running = new WeakMap<HTMLElement, number>()

function stopReveal(list: HTMLElement): void {
  const frame = running.get(list)
  if (frame === undefined) return
  cancelAnimationFrame(frame)
  running.delete(list)
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
}

function scrollToOffset(list: HTMLElement, target: number): void {
  const start = list.scrollTop
  const distance = target - start
  if (!distance) return
  if (prefersReducedMotion()) {
    list.scrollTop = target
    return
  }
  // A held arrow fires faster than the ease finishes: retarget from wherever the
  // scroll is now rather than stacking animations behind a stale one.
  stopReveal(list)
  const startedAt = performance.now()
  const step = (now: number) => {
    const progress = Math.min(1, (now - startedAt) / REVEAL_DURATION_MS)
    const eased = 1 - Math.pow(1 - progress, 3)
    list.scrollTop = start + distance * eased
    if (progress < 1) running.set(list, requestAnimationFrame(step))
    else running.delete(list)
  }
  running.set(list, requestAnimationFrame(step))
}

/**
 * The box the row is actually clipped by. A list is often wrapped in a card that
 * clips too (`.palette` is 340px tall around a 269px list), so the scroller is
 * found by walking up rather than guessed by the caller — and the walk stops
 * before the page, because the page is never what should move.
 */
function scrollParentOf(node: HTMLElement): HTMLElement | null {
  let current = node.parentElement
  while (current && current !== document.body && current !== document.documentElement) {
    const overflowY = getComputedStyle(current).overflowY
    const scrolls = overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay'
    if (scrolls && current.scrollHeight > current.clientHeight + 1) return current
    current = current.parentElement
  }
  return null
}

/** Hold `row` in view, scrolling only the list that clips it. */
export function revealRow(row: HTMLElement | null | undefined, margin = REVEAL_MARGIN): void {
  if (!row) return
  const list = scrollParentOf(row)
  if (!list) return
  const target = revealTarget(list, list.getBoundingClientRect(), row.getBoundingClientRect(), margin)
  if (target !== list.scrollTop) scrollToOffset(list, target)
}
