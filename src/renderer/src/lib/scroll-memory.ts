/**
 * Per-conversation scroll memory.
 *
 * The transcript is a single scroll container that is reused when the reader
 * switches conversations. Each conversation therefore has to remember two
 * things on its own: where the reader was, and whether they were following
 * the live output. This module is the pure arithmetic; `Thread` owns the DOM
 * and the map.
 */

/** How far from the bottom still counts as "following the output". */
export const SCROLL_FOLLOW_RANGE = 80

/** What one conversation remembers. */
export interface ScrollMemoryEntry {
  /** The scroll offset the reader left the conversation at, in pixels. */
  top: number
  /** Whether the reader was at (or near) the bottom when they left. */
  atBottom: boolean
}

export interface ScrollMetrics {
  scrollHeight: number
  scrollTop: number
  clientHeight: number
}

export function distanceFromBottom(node: ScrollMetrics): number {
  return Math.max(0, node.scrollHeight - node.scrollTop - node.clientHeight)
}

/** Whether the reader is close enough to the bottom to keep following. */
export function isNearBottom(node: ScrollMetrics, range = SCROLL_FOLLOW_RANGE): boolean {
  return distanceFromBottom(node) < range
}

/** The entry to store when the reader leaves a conversation. */
export function captureScroll(node: ScrollMetrics, range = SCROLL_FOLLOW_RANGE): ScrollMemoryEntry {
  return { top: Math.max(0, node.scrollTop), atBottom: isNearBottom(node, range) }
}

/** Clamp a stored offset to what the current (possibly shorter) transcript allows. */
export function clampScrollTop(node: ScrollMetrics): number {
  return Math.max(0, Math.min(node.scrollTop, node.scrollHeight - node.clientHeight))
}

/**
 * Apply a stored entry and report the follow state the caller should adopt.
 * A conversation that was at the bottom follows again; one that was reading
 * up stays frozen.
 */
export function applyScroll(
  node: ScrollMetrics,
  entry: ScrollMemoryEntry | undefined,
  range = SCROLL_FOLLOW_RANGE
): { stick: boolean; atBottom: boolean; top: number } {
  if (!entry || entry.atBottom) {
    return { stick: true, atBottom: true, top: Math.max(0, node.scrollHeight - node.clientHeight) }
  }
  const top = Math.max(0, Math.min(entry.top, node.scrollHeight - node.clientHeight))
  return { stick: isNearBottom({ ...node, scrollTop: top }, range), atBottom: false, top }
}

/** Breathing room between the reading viewport's top edge and a chosen prompt. */
export const TURN_TOP_GUTTER = 12

/** Turn tops are ordered. Skip the current turn's eight-pixel tolerance
 * without reading a DOM rectangle for every answer in an expanded history. */
export function adjacentTurnIndex(count: number, direction: -1 | 1, top: (index: number) => number): number {
  let low = 0
  let high = count
  while (low < high) {
    const mid = (low + high) >>> 1
    if (direction === -1 ? top(mid) < -8 : top(mid) <= 8) low = mid + 1
    else high = mid
  }
  return direction === -1 ? low - 1 : low < count ? low : -1
}

/**
 * The scroll offset that puts a turn's own top edge at the top of the reading
 * viewport.
 *
 * `turnTop` is the turn's offset inside the scroll content (rect relative to
 * the container plus the current `scrollTop`). `inset` is whatever chrome
 * already covers the top of the viewport — the sticky in-conversation search
 * bar when it is open — so the prompt lands below it instead of under it. The
 * offset is clamped like any other scroll target, which matters for the last
 * turn: the transcript may not have enough content below it to reach the top.
 */
export function scrollTopForTurnTop(
  node: ScrollMetrics,
  turnTop: number,
  inset = 0,
  gutter = TURN_TOP_GUTTER
): number {
  const maxTop = Math.max(0, node.scrollHeight - node.clientHeight)
  return Math.max(0, Math.min(turnTop - inset - gutter, maxTop))
}

/* ------------------------------------------------------------------ *
 * Process-wide conversation memories
 *
 * `Thread` is unmounted whenever the active view is an empty chat. A
 * component-local Map would therefore forget the reader's place exactly when
 * they glance at a new conversation and come back. The map belongs to the
 * module, keyed by the same conversation key the store uses.
 * ------------------------------------------------------------------ */

/** The key the transcript uses for a conversation's scroll memory. */
export function scrollKeyOf(sessionFile: string | undefined, fallback = 'draft'): string {
  return sessionFile ?? fallback
}

export const MAX_SCROLL_MEMORIES = 200
const memories = new Map<string, ScrollMemoryEntry>()

function setScrollMemory(key: string, entry: ScrollMemoryEntry): void {
  if (memories.has(key)) memories.delete(key)
  memories.set(key, entry)
  while (memories.size > MAX_SCROLL_MEMORIES) {
    const oldest = memories.keys().next().value
    if (oldest === undefined) break
    memories.delete(oldest)
  }
}

export function readScrollMemory(key: string): ScrollMemoryEntry | undefined {
  const entry = memories.get(key)
  if (!entry) return undefined
  memories.delete(key)
  memories.set(key, entry)
  return entry
}

export function rememberScrollMemory(
  key: string,
  node: ScrollMetrics,
  range = SCROLL_FOLLOW_RANGE
): void {
  setScrollMemory(key, captureScroll(node, range))
}

export function rememberScrollPosition(key: string, entry: ScrollMemoryEntry): void {
  setScrollMemory(key, entry)
}

/** Move the reader's place when a draft becomes a session file. */
export function migrateScrollMemory(from: string, to: string): void {
  if (from === to) return
  const entry = memories.get(from)
  if (!entry) return
  if (!memories.has(to)) setScrollMemory(to, entry)
  memories.delete(from)
}

/** Drop one conversation's memory, or all of them. */
export function clearScrollMemory(key?: string): void {
  if (key === undefined) memories.clear()
  else memories.delete(key)
}
