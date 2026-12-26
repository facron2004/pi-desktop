/**
 * Pacing for a streamed answer that arrives in one large chunk.
 *
 * Pi's deltas are painted once per animation frame, but a provider can still
 * hand over a whole paragraph at once. When that happens the reader sees a
 * wall of text appear in a single frame. This module supplies the visible
 * character count for a small typewriter layer: the full text stays in the
 * store as the source of truth, and this only decides how much of it is
 * painted so far.
 *
 * The pace is deliberately adaptive. A slow provider that already delivers a
 * few characters per frame must not be slowed down by an artificial queue,
 * and a very long reply must not take minutes to finish revealing.
 */

/** Characters per second at the current distance from the full text. */
export function revealSpeed(charsBehind: number): number {
  // Spread small batches out. For sustained fast output let the rate rise
  // continuously with the queue instead of jumping 3x at 1,200 characters.
  const pace = Math.min(charsBehind * 14, 480 + charsBehind * 6)
  return Math.min(4800, Math.max(150, pace))
}

const MAX_SETTLED_REVEAL_CHARS = 2400
const SETTLED_TAIL_MS = 280

/**
 * Advance the visible character count by one frame.
 *
 * While the block is growing, clamp elapsed time to keep the reveal steady
 * after a stalled frame. Once the text is final, show a large backlog in full
 * so the reader can use the answer as soon as it is available.
 */
export function advanceReveal(
  shown: number,
  target: number,
  elapsedMs: number,
  streaming: boolean,
  settledMs = 0
): number {
  if (shown >= target) return target
  const behind = target - shown
  if (!streaming && (behind > MAX_SETTLED_REVEAL_CHARS || settledMs >= SETTLED_TAIL_MS)) return target
  const elapsed = Math.min(32, Math.max(0, elapsedMs))
  // Keep the first post-stream frame at the live pace, then distribute the
  // remainder over the time left. A slow paint still counts toward the deadline.
  const minimum = streaming || settledMs <= 0 ? 0 : behind * elapsed / (SETTLED_TAIL_MS - settledMs + elapsed)
  const step = Math.max(1, Math.ceil(minimum), Math.round((revealSpeed(behind) * elapsed) / 1000))
  return Math.min(target, shown + step)
}
