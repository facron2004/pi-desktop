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
  if (charsBehind > 1200) return 2400
  // At 120 Hz even three characters per frame outrun 220 chars/s. Start
  // catching up as the queue grows, aiming to drain about 1/4 per 60 Hz
  // frame (1/8 at 120 Hz), within the existing small and medium speeds.
  return Math.min(800, Math.max(220, charsBehind * 15))
}

// This much queued text takes at least a second at the fastest live pace.
const MAX_SETTLED_REVEAL_CHARS = 2400

/**
 * Advance the visible character count by one frame.
 *
 * While the block is growing, clamp elapsed time to keep the reveal steady
 * after a stalled frame. Once the text is final, show a large backlog in full
 * so the reader can use the answer as soon as it is available.
 */
export function advanceReveal(shown: number, target: number, elapsedMs: number, streaming: boolean): number {
  if (shown >= target) return target
  if (!streaming && target - shown > MAX_SETTLED_REVEAL_CHARS) return target
  const elapsed = Math.min(64, Math.max(0, elapsedMs))
  const step = Math.max(1, Math.round((revealSpeed(target - shown) * elapsed) / 1000))
  return Math.min(target, shown + step)
}
