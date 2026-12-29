import { useEffect, useRef, useState } from 'react'
import { advanceReveal } from '../lib/streaming-reveal'
import { useReducedMotion } from '../components/conversation/StreamingText'

/**
 * How much of a thinking stretch to paint while it is open and streaming.
 *
 * The store owns the full text; this is only a presentation cursor — a
 * character count, not a re-sliced string — that paces out large incoming
 * reasoning chunks over animation frames instead of letting a whole paragraph
 * land in one frame. Two rules keep it out of the reader's way:
 *
 * - While collapsed (or under reduced motion) there is no cursor work at all
 *   and no backlog: the offset stays pinned to the end of the text, so
 *   expanding a row shows what is already written immediately and paces only
 *   what arrives next — it never re-types old reasoning in front of the
 *   reader.
 * - Once the block stops streaming, the remaining tail finishes through
 *   `advanceReveal`'s settled rules (a large backlog appears at once, a short
 *   tail finishes within its deadline).
 */
export function useThinkingReveal(length: number, active: boolean, streaming: boolean): number {
  const reduceMotion = useReducedMotion()
  const [cursor, setCursor] = useState(() => length)
  const cursorRef = useRef(cursor)
  const targetRef = useRef(length)
  targetRef.current = length
  const streamingRef = useRef(streaming)
  streamingRef.current = streaming
  const frameRef = useRef(0)
  const lastRef = useRef(0)
  const settledAtRef = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (frameRef.current !== 0) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = 0
      }
    },
    []
  )

  useEffect(() => {
    if (!active || reduceMotion) {
      if (frameRef.current !== 0) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = 0
      }
      lastRef.current = 0
      settledAtRef.current = null
      cursorRef.current = length
      setCursor((previous) => (previous === length ? previous : length))
      return
    }

    // A shorter text is an authoritative replacement (`thinking_end`), not a
    // delta: clamp to its end instead of replaying from the start.
    if (cursorRef.current > length) {
      cursorRef.current = length
      lastRef.current = 0
      settledAtRef.current = null
      setCursor(length)
    }
    if (cursorRef.current >= targetRef.current || frameRef.current !== 0) return

    const tick = (now: number) => {
      frameRef.current = 0
      const target = targetRef.current
      if (cursorRef.current > target) cursorRef.current = target
      const elapsed = lastRef.current === 0 ? 16 : now - lastRef.current
      lastRef.current = now
      if (streamingRef.current) settledAtRef.current = null
      else settledAtRef.current ??= now
      const next = advanceReveal(
        cursorRef.current,
        target,
        elapsed,
        streamingRef.current,
        now - (settledAtRef.current ?? now)
      )
      if (next !== cursorRef.current) {
        cursorRef.current = next
        setCursor(next)
      }
      if (next < targetRef.current) {
        frameRef.current = requestAnimationFrame(tick)
      } else {
        lastRef.current = 0
        settledAtRef.current = null
      }
    }
    frameRef.current = requestAnimationFrame(tick)
  }, [active, reduceMotion, streaming, length])

  if (!active || reduceMotion) return length
  return Math.max(0, Math.min(cursor, length))
}
