/**
 * Where the keyboard goes when the tab it was on is removed.
 *
 * A tab's close button is its own Tab stop, so pressing Enter on it removes the
 * node that held focus and the browser drops the keyboard on `<body>`: the next
 * Tab starts at the top of the app, not in the strip the reader was working in.
 * The tabs pattern keeps the keyboard in the strip — the tab that moved into
 * the closed one's place takes it, and the new last tab is the landing spot
 * when the closed one was last.
 *
 * Returns -1 when there is nothing left to focus.
 */
export function tabIndexAfterClose(closedIndex: number, remaining: number): number {
  if (remaining <= 0) return -1
  if (closedIndex < 0) return -1
  return Math.min(closedIndex, remaining - 1)
}

/**
 * The tab one step from the active one, wrapping at both ends.
 *
 * `Ctrl+Tab` is the desktop convention for walking a strip without focusing it.
 * An active tab that is not in the list (a page that was just closed) starts at
 * the first tab going forward and the last going back.
 */
export function adjacentTabId(
  ids: readonly string[],
  active: string | null,
  step: 1 | -1
): string | undefined {
  if (ids.length === 0) return undefined
  const index = active ? ids.indexOf(active) : -1
  if (index === -1) return step > 0 ? ids[0] : ids[ids.length - 1]
  return ids[(index + step + ids.length) % ids.length]
}
