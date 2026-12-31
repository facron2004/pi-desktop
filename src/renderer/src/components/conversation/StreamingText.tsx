import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  OPEN_FENCE_FAST_PATH_CHARS,
  indentedTailPage,
  parseOpenFenceTail,
  parseOpenTableTail,
  releaseTailCache
} from '../../lib/streaming-markdown'
import { useStreamingMarkdown } from '../../lib/use-streaming-markdown'
import { OpenTableBlock } from './OpenTableBlock'
import { advanceReveal } from '../../lib/streaming-reveal'
import { prefersReducedMotion } from '../../lib/motion'
import { isMermaidLanguage } from '../../lib/mermaid'
import { Markdown, OpenFenceBlock } from '../Markdown'

export interface StreamingTextProps {
  text: string
  /** Stable identifier so remounting a live block resumes where the cursor left off. */
  revealKey?: string
  /** Whether this text block is still streaming (used to defer code highlighting). */
  streaming?: boolean
  /** Progress spoken before a tool call uses quieter ink than the reply. */
  commentary?: boolean
}

export interface ThreadRevealController {
  setRevealing: (id: symbol, active: boolean) => void
  noteRevealStep: () => void
}

/** Lets a parent `Thread` scroll container keep following post-settle text reveal frames. */
export const ThreadRevealContext = createContext<ThreadRevealController | null>(null)

const MAX_REVEAL_CACHE_ENTRIES = 128
const revealedOffsetCache = new Map<string, number>()

export function rememberRevealedOffset(key: string, offset: number): void {
  const normalized = Math.max(0, Math.floor(offset))
  if (revealedOffsetCache.has(key)) revealedOffsetCache.delete(key)
  revealedOffsetCache.set(key, normalized)
  while (revealedOffsetCache.size > MAX_REVEAL_CACHE_ENTRIES) {
    const oldest = revealedOffsetCache.keys().next().value
    if (oldest === undefined) break
    revealedOffsetCache.delete(oldest)
  }
}

export function readInitialRevealOffset(
  key: string | undefined,
  textLength: number,
  streaming: boolean,
  reduceMotion: boolean
): number {
  if (!streaming || reduceMotion) return textLength
  if (!key) return 0
  const remembered = revealedOffsetCache.get(key)
  return remembered === undefined ? 0 : Math.min(remembered, textLength)
}

export function hasRevealedOffset(key: string | undefined): boolean {
  return Boolean(key && revealedOffsetCache.has(key))
}

export function clearRevealedOffset(key: string): void {
  revealedOffsetCache.delete(key)
}

export function clearAllRevealedOffsets(): void {
  revealedOffsetCache.clear()
}

/**
 * Clamp a reveal cut so it never bisects a UTF-16 surrogate pair (emoji or
 * supplementary CJK glyphs), which would otherwise flash a replacement glyph
 * for one frame while streaming.
 */
export function safeRevealCut(text: string, shown: number): number {
  const cut = Math.max(0, Math.min(Math.floor(shown), text.length))
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) return cut + 1
  }
  return cut
}

export function safeRevealSlice(text: string, shown: number): string {
  const cut = safeRevealCut(text, shown)
  return cut >= text.length ? text : text.slice(0, cut)
}

const reducedMotionListeners = new Set<() => void>()
let stopReducedMotionWatch: (() => void) | null = null

function subscribeReducedMotion(listener: () => void): () => void {
  reducedMotionListeners.add(listener)
  if (!stopReducedMotionWatch && typeof window !== 'undefined') {
    const notify = () => {
      for (const fn of reducedMotionListeners) fn()
    }
    const query =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null
    query?.addEventListener?.('change', notify)
    let observer: MutationObserver | null = null
    if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement) {
      observer = new MutationObserver(notify)
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-reduce-motion']
      })
    }
    stopReducedMotionWatch = () => {
      query?.removeEventListener?.('change', notify)
      observer?.disconnect()
    }
  }
  return () => {
    reducedMotionListeners.delete(listener)
    if (reducedMotionListeners.size === 0 && stopReducedMotionWatch) {
      stopReducedMotionWatch()
      stopReducedMotionWatch = null
    }
  }
}

export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => prefersReducedMotion())
  useEffect(() => {
    const sync = () => setReduced(prefersReducedMotion())
    sync()
    return subscribeReducedMotion(sync)
  }, [])
  return reduced
}

/**
 * How much of a growing block to paint.
 *
 * The store owns the complete text; this is only a presentation cursor. It
 * matters when a provider hands over a paragraph in one delta — without it
 * the whole paragraph appears in a single frame. The cursor advances toward
 * `text.length`; once it catches up there is no timer left running, so a
 * normally streaming provider pays no extra work.
 *
 * The cursor is clamped to a line-safe cut when the block is still growing,
 * so a half-written Markdown construct is never parsed as a finished block.
 */
function useRevealedText(text: string, streaming: boolean, revealKey?: string): string {
  const reduceMotion = useReducedMotion()
  // A block that mounts already settled is a history message: show it whole.
  // A live block remounting after switching views resumes from its remembered
  // offset instead of blanking and re-typing from char 0.
  const [cursor, setShown] = useState(() =>
    readInitialRevealOffset(revealKey, text.length, streaming, reduceMotion)
  )
  // text_start may have mounted an empty block. Show the first few characters
  // on the render that receives them, without waiting for a second frame.
  const shown = Math.max(cursor, Math.min(text.length, 4))
  const shownRef = useRef(shown)
  shownRef.current = shown
  const target = text.length
  const targetRef = useRef(target)
  targetRef.current = target
  const streamingRef = useRef(streaming)
  streamingRef.current = streaming
  const revealKeyRef = useRef(revealKey)
  revealKeyRef.current = revealKey
  const revealController = useContext(ThreadRevealContext)
  const revealControllerRef = useRef(revealController)
  revealControllerRef.current = revealController
  const revealIdRef = useRef<symbol | null>(null)
  if (!revealIdRef.current) revealIdRef.current = Symbol('reveal')
  const wasRevealingRef = useRef(false)
  const frameRef = useRef(0)
  const lastRef = useRef(0)
  const settledAtRef = useRef<number | null>(null)
  const lastPaintRef = useRef(shown)

  useEffect(
    () => () => {
      if (frameRef.current !== 0) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = 0
      }
      lastRef.current = 0
      if (wasRevealingRef.current && revealIdRef.current) {
        wasRevealingRef.current = false
        revealControllerRef.current?.setRevealing(revealIdRef.current, false)
      }
      const key = revealKeyRef.current
      if (key) {
        if (streamingRef.current) rememberRevealedOffset(key, shownRef.current)
        else clearRevealedOffset(key)
      }
    },
    []
  )

  useLayoutEffect(() => {
    const controller = revealControllerRef.current
    const id = revealIdRef.current
    const advanced = lastPaintRef.current !== shown
    lastPaintRef.current = shown
    if (!controller || !id) return
    if (!reduceMotion && shown < target) {
      if (!wasRevealingRef.current) {
        wasRevealingRef.current = true
        controller.setRevealing(id, true)
      }
      if (advanced) controller.noteRevealStep()
      return
    }
    if (wasRevealingRef.current) {
      wasRevealingRef.current = false
      // Mark the frame where shown catches up before clearing active state so
      // Thread's ResizeObserver follows the final expansion to the bottom.
      controller.noteRevealStep()
      controller.setRevealing(id, false)
    }
  }, [shown, target, reduceMotion])

  useEffect(() => {
    if (streaming || reduceMotion) settledAtRef.current = null
    if (reduceMotion) {
      if (frameRef.current !== 0) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = 0
      }
      lastRef.current = 0
      shownRef.current = target
      if (revealKey) {
        if (streaming) rememberRevealedOffset(revealKey, target)
        else clearRevealedOffset(revealKey)
      }
      setShown(target)
      return
    }
    // A shorter text is a replacement (text_end is authoritative), not a delta.
    // Clamp to the new end instead of restarting from zero: the replacement is
    // the same answer with something removed (trailing whitespace, an echoed
    // prompt, a normalised run), so re-typing it would blank the reply and
    // replay seconds of text for a one-character difference.
    if (shownRef.current > target) {
      shownRef.current = target
      lastRef.current = 0
      if (revealKey) {
        if (streaming) rememberRevealedOffset(revealKey, target)
        else clearRevealedOffset(revealKey)
      }
      setShown(target)
    }
    // A settled block that is already fully revealed needs no timer at all.
    if (!streaming && shownRef.current >= target) {
      if (revealKey) clearRevealedOffset(revealKey)
      return
    }
    // Keep the running animation frame loop alive as deltas arrive so `lastRef`
    // measures real inter-frame elapsed time instead of resetting to 0 each frame.
    if (shownRef.current >= target || frameRef.current !== 0) return

    const tick = (now: number) => {
      frameRef.current = 0
      const currentTarget = targetRef.current
      if (shownRef.current > currentTarget) {
        // The replacement arrived while the cursor was running: jump to its
        // end, never back to the start (see the effect above).
        shownRef.current = currentTarget
        lastRef.current = 0
      }
      const elapsed = lastRef.current === 0 ? 16 : now - lastRef.current
      lastRef.current = now
      if (streamingRef.current) settledAtRef.current = null
      else settledAtRef.current ??= now
      const next = advanceReveal(
        shownRef.current, currentTarget, elapsed, streamingRef.current,
        now - (settledAtRef.current ?? now)
      )
      if (next !== shownRef.current) {
        shownRef.current = next
        if (revealKeyRef.current && streamingRef.current) {
          rememberRevealedOffset(revealKeyRef.current, next)
        }
        setShown(next)
      }
      // Finish revealing a short tail even after text_end or message_end.
      if (next < currentTarget) {
        frameRef.current = requestAnimationFrame(tick)
      } else {
        lastRef.current = 0
        settledAtRef.current = null
        if (revealKeyRef.current && !streamingRef.current) {
          clearRevealedOffset(revealKeyRef.current)
        }
      }
    }
    frameRef.current = requestAnimationFrame(tick)
  }, [streaming, reduceMotion, target, revealKey])

  if (reduceMotion || (!streaming && shown >= target)) return text
  return safeRevealSlice(text, shown)
}

/**
 * The assistant's spoken text.
 *
 * It is a document block, not a chat bubble: the reply keeps the conversation
 * column and the trace shares its left edge.
 *
 * While the block is still growing it is split into finished Markdown blocks
 * and a live tail, so a delta re-parses only the paragraph being written
 * instead of the whole reply. The finished blocks are wrapped in one `.md`
 * container, which keeps block spacing identical to a single document.
 */
const LiveStreamingText = memo(function LiveStreamingText({
  text,
  revealKey,
  streaming,
  commentary = false
}: StreamingTextProps) {
  const visible = useRevealedText(text, Boolean(streaming), revealKey)
  // Keep code highlighting and settled-cache writes deferred while the
  // typewriter cursor is still moving, including the brief tail after
  // streaming flips false.
  const revealing = Boolean(streaming) || visible.length < text.length
  const split = useStreamingMarkdown(visible, revealing)
  const finishedBlocks = useMemo(
    () => split.blocks.map((block, index) => (
      // `live` tells a code block its answer is still being written: a fence
      // that has already closed does not fold until the whole reply settles.
      <Markdown key={`block-${index}`} bare live={revealing}>
        {block}
      </Markdown>
    )),
    [split.blocks, revealing]
  )
  // A long fence that is still open is the one tail Markdown cannot bound: its
  // content is literal, so parse it once as the code block it will be instead of
  // re-parsing the whole growing text on every frame. Diagrams stay on the
  // Markdown path — a mermaid fence becomes a rendered diagram, not a code block.
  // The keys keep this block's parse: another live tail (another reply, the
  // subagent stage) must not clear it between two of its own frames.
  const openFence = useMemo(
    () =>
      split.tail.length >= OPEN_FENCE_FAST_PATH_CHARS
        ? parseOpenFenceTail(split.tail, revealKey)
        : null,
    [revealKey, split.tail]
  )
  const codeTail = openFence && !isMermaidLanguage(openFence.language) ? openFence : null
  const openTable = useMemo(
    () => (revealing && !codeTail ? parseOpenTableTail(split.tail, revealKey) : null),
    [revealKey, revealing, codeTail, split.tail]
  )
  // Only while the block is still growing. A settled reply's last block also
  // stays in the tail, and a fast path drawing it would be the final
  // rendering: a table's cells would never be parsed as Markdown, and a long
  // indented block would keep showing only its last page.
  const indentedCode = useMemo(
    () => (revealing && !codeTail && !openTable ? indentedTailPage(split.tail, revealKey) : null),
    [revealKey, revealing, codeTail, openTable, split.tail]
  )
  const usedTailCacheRef = useRef(false)
  if (openFence || openTable || indentedCode) {
    usedTailCacheRef.current = true
  }
  const settledFence = !revealing && openFence !== null
  useEffect(() => {
    if (!revealing && (revealKey !== undefined || usedTailCacheRef.current)) {
      usedTailCacheRef.current = false
      releaseTailCache(revealKey)
    }
  }, [revealing, revealKey, settledFence])
  useEffect(
    () => () => {
      if (revealKey !== undefined || usedTailCacheRef.current) {
        usedTailCacheRef.current = false
        releaseTailCache(revealKey)
      }
    },
    [revealKey]
  )

  return (
    <div className="assistant__text" data-search-chunk={revealKey} data-commentary={commentary || undefined}>
      <div className="md">
        {finishedBlocks}
        {codeTail ? (
          <OpenFenceBlock code={codeTail.code} language={codeTail.language} streaming={revealing} />
        ) : openTable ? (
          <OpenTableBlock table={openTable} />
        ) : indentedCode ? (
          <pre>
            <code>{indentedCode.code}</code>
          </pre>
        ) : split.tail ? (
          <Markdown key="tail" bare streaming={revealing}>
            {split.tail}
          </Markdown>
        ) : null}
      </div>
    </div>
  )
})

/**
 * Settled historical replies skip the live typewriter, reduced-motion
 * subscription, incremental Markdown splitter, and tail-cache effects.
 * A block that starts streaming stays on `LiveStreamingText` through settle so
 * its reveal tail finishes without remounting.
 */
export const StreamingText = memo(function StreamingText({
  text,
  revealKey,
  streaming,
  commentary = false
}: StreamingTextProps) {
  const everLiveRef = useRef(Boolean(streaming) || hasRevealedOffset(revealKey))
  if (streaming) everLiveRef.current = true
  if (!everLiveRef.current) {
    return (
      <div className="assistant__text" data-search-chunk={revealKey} data-commentary={commentary || undefined}>
        <div className="md">
          <Markdown bare>{text}</Markdown>
        </div>
      </div>
    )
  }
  return (
    <LiveStreamingText
      text={text}
      revealKey={revealKey}
      streaming={streaming}
      commentary={commentary}
    />
  )
})
