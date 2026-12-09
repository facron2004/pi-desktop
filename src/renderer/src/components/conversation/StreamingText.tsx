import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  appendStreamingMarkdown,
  OPEN_FENCE_FAST_PATH_CHARS,
  indentedTailPage,
  parseOpenFenceTail,
  parseOpenTableTail,
  splitSettledMarkdown,
  splitStreamingMarkdown,
  type OpenTableTail,
  type StreamingMarkdownSplit
} from '../../lib/streaming-markdown'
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

export function clearRevealedOffset(key: string): void {
  revealedOffsetCache.delete(key)
}

export function clearAllRevealedOffsets(): void {
  revealedOffsetCache.clear()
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
  const reduceMotion = useMemo(() => prefersReducedMotion(), [])
  // A block that mounts already settled is a history message: show it whole.
  // A live block remounting after switching views resumes from its remembered
  // offset instead of blanking and re-typing from char 0.
  const [shown, setShown] = useState(() =>
    readInitialRevealOffset(revealKey, text.length, streaming, reduceMotion)
  )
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
    if (!controller || !id) return
    if (!reduceMotion && shown < target) {
      wasRevealingRef.current = true
      controller.setRevealing(id, true)
      controller.noteRevealStep()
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
      const next = advanceReveal(shownRef.current, currentTarget, elapsed)
      if (next !== shownRef.current) {
        shownRef.current = next
        if (revealKeyRef.current && streamingRef.current) {
          rememberRevealedOffset(revealKeyRef.current, next)
        }
        setShown(next)
      }
      // Keep revealing even after streaming flips false: text_end and
      // message_end land in quick succession, and stopping here would make
      // a big chunk jump to its end just as it started appearing.
      if (next < currentTarget) {
        frameRef.current = requestAnimationFrame(tick)
      } else {
        lastRef.current = 0
        if (revealKeyRef.current && !streamingRef.current) {
          clearRevealedOffset(revealKeyRef.current)
        }
      }
    }
    frameRef.current = requestAnimationFrame(tick)
  }, [streaming, reduceMotion, target, revealKey])

  if (reduceMotion || (!streaming && shown >= target)) return text
  return text.slice(0, Math.min(shown, target))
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
export const StreamingText = memo(function StreamingText({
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
  const previous = useRef<{ text: string; revealing: boolean; split: StreamingMarkdownSplit } | null>(null)
  const split = useMemo(() => {
    const cached = previous.current
    const next = cached && visible === cached.text && cached.revealing === revealing
      ? cached.split
      : cached && cached.revealing && revealing && visible.startsWith(cached.text)
        ? appendStreamingMarkdown(cached.split, visible.slice(cached.text.length))
        : revealing
          ? splitStreamingMarkdown(visible)
          : splitSettledMarkdown(visible)
    previous.current = { text: visible, revealing, split: next }
    return next
  }, [visible, revealing])
  const finishedBlocks = useMemo(
    () => split.blocks.map((block, index) => (
      <Markdown key={`block-${index}`} bare>
        {block}
      </Markdown>
    )),
    [split.blocks]
  )
  // A long fence that is still open is the one tail Markdown cannot bound: its
  // content is literal, so parse it once as the code block it will be instead of
  // re-parsing the whole growing text on every frame. Diagrams stay on the
  // Markdown path — a mermaid fence becomes a rendered diagram, not a code block.
  const openFence = useMemo(
    () => (split.tail.length >= OPEN_FENCE_FAST_PATH_CHARS ? parseOpenFenceTail(split.tail) : null),
    [split.tail]
  )
  const codeTail = openFence && !isMermaidLanguage(openFence.language) ? openFence : null
  const openTable = useMemo(
    () => (revealing && !codeTail ? parseOpenTableTail(split.tail) : null),
    [revealing, codeTail, split.tail]
  )
  // Only while the block is still growing. A settled reply's last block also
  // stays in the tail, and a fast path drawing it would be the final
  // rendering: a table's cells would never be parsed as Markdown, and a long
  // indented block would keep showing only its last page.
  const indentedCode = useMemo(
    () => (revealing && !codeTail && !openTable ? indentedTailPage(split.tail) : null),
    [revealing, codeTail, openTable, split.tail]
  )

  return (
    <div className="assistant__text" data-commentary={commentary || undefined}>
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

const OpenTableBlock = memo(function OpenTableBlock({ table }: { table: OpenTableTail }) {
  const rowSignature = `${table.rows.length}\u0000${table.rows[table.rows.length - 1]?.join('\u0001') ?? ''}`
  const body = useMemo(
    () => table.rows.map((row, index) => (
      <tr key={index}>
        {row.map((cell, cellIndex) => (
          <td key={cellIndex} align={table.aligns[cellIndex]}>{cell}</td>
        ))}
      </tr>
    )),
    // The signature changes only when a row finishes, so a cell that is still
    // being typed does not rebuild every finished row.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rowSignature]
  )
  return (
    <table>
      <thead>
        <tr>
          {table.header.map((cell, index) => (
            <th key={index} align={table.aligns[index]}>{cell}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {body}
        {table.live ? (
          <tr>
            {table.live.map((cell, index) => (
              <td key={index} align={table.aligns[index]}>{cell}</td>
            ))}
          </tr>
        ) : null}
      </tbody>
    </table>
  )
})
