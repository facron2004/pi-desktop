/**
 * Split a growing Markdown document into finished blocks and a live tail.
 *
 * `react-markdown` parses the whole document on every render. While Pi is
 * streaming, that means the cost of a long answer grows with its total length
 * on every animation frame — even though only the last paragraph changed.
 * Parsing finished blocks once and re-parsing only the tail keeps the per-frame
 * cost tied to what is actually being written.
 *
 * The split has to be conservative. A wrong boundary changes what the reader
 * sees (a list restarting at 1, a blockquote losing its bar, a reference link
 * turning into literal text), so anything this scanner is unsure about stays
 * in the tail and is parsed as part of the live document.
 *
 * A tight list (no blank line between items) used to stay in the live tail,
 * so a long bullet list was re-parsed on every frame. A new item at the list's
 * own top-level indent proves the previous item has ended, and the finished
 * items can leave the tail. Only a bullet list is cut: an ordered list's
 * rendered numbers depend on where its list started and how many items came
 * before, which a chunk of its own cannot know — models write `1.` for every
 * item often enough that the cut restarted a list at 1 mid-answer. A loose
 * list — a blank line between items — is not cut either: the blank line is
 * what keeps one list from becoming two, and a partial marker after it (`2`,
 * then `2.`) is not yet an item.
 */

import { lastLines, lineCountAfterAppend } from './log-output'

export interface StreamingMarkdownSplit {
  /** Finished block groups, safe to parse once and memoise. */
  blocks: string[]
  /** The still-growing remainder, parsed on every delta. */
  tail: string
}

/** Cap the cached unscanned tail line so a single huge newline-free line is not duplicated. */
const MAX_TRAILING_CHARS = 4096

interface TailCheckpoint {
  /** Offset in `split.tail` at a `\n` boundary before any trailing blank run or incomplete line. */
  cursor: number
  fence: { marker: string; length: number } | null
  htmlEnd: RegExp | undefined
  listIndent: number | null
  inQuote: boolean
  inIndented: boolean
  lastNonBlankLine: string
  hasRefDef: boolean
  /** Bounded unscanned suffix (`split.tail.slice(cursor)`) to avoid flattening V8 ConsStrings on append. */
  trailing?: string
  /** Whether the line immediately ending at `cursor` (when `cursor > 0`) was spaces/tabs only. */
  prevLineBlank: boolean
}

const tailCheckpoints = new WeakMap<StreamingMarkdownSplit, TailCheckpoint>()

function freshCheckpoint(hasRefDef = false): TailCheckpoint {
  return {
    cursor: 0,
    fence: null,
    htmlEnd: undefined,
    listIndent: null,
    inQuote: false,
    inIndented: false,
    lastNonBlankLine: '',
    hasRefDef,
    trailing: undefined,
    prevLineBlank: false
  }
}

function isBlankSpacesTabs(line: string): boolean {
  for (let index = 0; index < line.length; index += 1) {
    const code = line.charCodeAt(index)
    if (code !== 32 && code !== 9) return false
  }
  return true
}

/**
 * Advance a live split when text is appended to its current tail. Finished
 * blocks have already passed the safe-boundary scan, so only lines from the
 * saved checkpoint onward need scanning. A reference definition is
 * document-global and collapses the split back into a single live tail.
 */
export function appendStreamingMarkdown(
  previous: StreamingMarkdownSplit,
  delta: string
): StreamingMarkdownSplit {
  if (!delta) return previous
  const prevCheckpoint = tailCheckpoints.get(previous)
  const growingTail = previous.tail + delta
  const unscanned =
    prevCheckpoint && prevCheckpoint.trailing !== undefined
      ? prevCheckpoint.trailing + delta
      : undefined
  const checkStart = prevCheckpoint
    ? prevCheckpoint.cursor
    : Math.max(0, previous.tail.lastIndexOf('\n') + 1)
  const deltaHasRefDef =
    prevCheckpoint?.hasRefDef ||
    REFERENCE_DEFINITION.test(
      unscanned !== undefined
        ? unscanned
        : prevCheckpoint
          ? growingTail.slice(checkStart)
          : previous.blocks.length
            ? growingTail
            : previous.tail.slice(checkStart) + delta
    )

  if (deltaHasRefDef) {
    const full = previous.blocks.length ? previous.blocks.join('') + growingTail : growingTail
    const next: StreamingMarkdownSplit = { blocks: [], tail: full }
    tailCheckpoints.set(next, freshCheckpoint(true))
    return next
  }

  if (growingTail.length < MIN_SPLIT_CHARS) {
    const next: StreamingMarkdownSplit = { blocks: previous.blocks, tail: growingTail }
    tailCheckpoints.set(next, freshCheckpoint(false))
    return next
  }

  const next = scanStreamingMarkdown(
    growingTail,
    prevCheckpoint ?? freshCheckpoint(false),
    true,
    unscanned
  )
  if (!next.blocks.length) {
    if (!previous.blocks.length) return next
    const reused: StreamingMarkdownSplit = { blocks: previous.blocks, tail: next.tail }
    const cp = tailCheckpoints.get(next)
    if (cp) tailCheckpoints.set(reused, cp)
    return reused
  }
  const merged: StreamingMarkdownSplit = {
    blocks: previous.blocks.length ? [...previous.blocks, ...next.blocks] : next.blocks,
    tail: next.tail
  }
  const cp = tailCheckpoints.get(next)
  if (cp) tailCheckpoints.set(merged, cp)
  return merged
}

/** Below this a whole-document parse is cheap and splitting is not worth it. */
const MIN_SPLIT_CHARS = 1200

/**
 * Finished blocks are grouped until they reach this size. Smaller groups mean
 * a block that closes later never forces a long re-parse; larger groups keep
 * the number of `react-markdown` instances small.
 */
const CHUNK_CHARS = 1600

const LIST_ITEM = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/

/**
 * An item a cut can follow without changing the numbers a reader sees.
 *
 * An ordered list is never cut: CommonMark ignores a later item's number, so
 * the rendered number of an item depends on where its list started and how
 * many items came before it — a chunk that begins at the next item cannot know
 * that. Models write `1.` for every item often enough that guessing produced a
 * list that restarted at 1 mid-answer; the whole list now stays in the tail.
 */
const CUTTABLE_LIST_ITEM = /^[-+*][ \t]+/

/** A line that may still be growing into a list item marker before its trailing space arrives. */
const PARTIAL_LIST_MARKER = /^ {0,3}(?:[-+*]|\d{1,9}[.)]?)$/
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
/** Reference definitions are document-global: splitting would break tail links. */
const REFERENCE_DEFINITION = /^ {0,3}\[[^\]]+\]:[ \t]*\S/m

function htmlBlockTerminator(line: string): RegExp | undefined {
  const trimmed = line.trimStart()
  if (line.length - trimmed.length > 3) return undefined
  const tag = /^<(script|pre|style|textarea)(?:[\s/>]|$)/i.exec(trimmed)?.[1]
  if (tag) return new RegExp(`<\\/${tag}\\s*>`, 'i')
  if (trimmed.startsWith('<!--')) return /-->/
  if (trimmed.startsWith('<?')) return /\?>/
  if (/^<!\[CDATA\[/i.test(trimmed)) return /\]\]>/
  if (/^<![A-Z]/.test(trimmed)) return />/
  return undefined
}

function scanStreamingMarkdown(
  text: string,
  initial: TailCheckpoint,
  refDefChecked = false,
  unscanned?: string
): StreamingMarkdownSplit {
  const hasRefDef =
    initial.hasRefDef ||
    (!refDefChecked &&
      REFERENCE_DEFINITION.test(
        unscanned !== undefined
          ? unscanned
          : initial.cursor === 0
            ? text
            : text.slice(initial.cursor)
      ))
  if (text.length < MIN_SPLIT_CHARS || hasRefDef) {
    const split: StreamingMarkdownSplit = { blocks: [], tail: text }
    tailCheckpoints.set(split, freshCheckpoint(hasRefDef))
    return split
  }

  const scanText = unscanned !== undefined ? unscanned : text
  const baseOffset = unscanned !== undefined ? initial.cursor : 0

  const cutOffsets: number[] = []
  let blockStart = 0
  let fence = initial.fence
  let htmlEnd = initial.htmlEnd
  let listIndent = initial.listIndent
  let inQuote = initial.inQuote
  let inIndented = initial.inIndented
  let lastNonBlankLine = initial.lastNonBlankLine
  let prevLineBlank = initial.cursor > 0 ? initial.prevLineBlank : false

  let cpLocalCursor = unscanned !== undefined ? 0 : initial.cursor
  let cpFence = fence
  let cpHtmlEnd = htmlEnd
  let cpListIndent = listIndent
  let cpInQuote = inQuote
  let cpInIndented = inIndented
  let cpLastNonBlankLine = lastNonBlankLine
  let cpPrevLineBlank = prevLineBlank
  let cpFrozen = false

  let lineStart = unscanned !== undefined ? 0 : initial.cursor
  while (lineStart < scanText.length) {
    const nl = scanText.indexOf('\n', lineStart)
    const hasNewline = nl !== -1
    const lineEnd = hasNewline ? nl + 1 : scanText.length
    const lineText = scanText.slice(lineStart, hasNewline ? nl : scanText.length)
    const trimmed = lineText.trimStart()
    const indent = lineText.length - trimmed.length
    const absLineStart = baseOffset + lineStart
    const absLineEnd = baseOffset + lineEnd

    if (!hasNewline) cpFrozen = true

    // A new item at this list's own indent proves the previous item is
    // finished. The line before it must not be blank: that is a loose list,
    // and cutting it would render as two lists. Only a top-level bullet list
    // is cut — a nested item would lose its parent (its indentation means
    // nothing in a chunk of its own) and an ordered one would renumber.
    if (
      !fence &&
      !htmlEnd &&
      hasNewline &&
      listIndent === 0 &&
      indent === 0 &&
      absLineStart > blockStart &&
      CUTTABLE_LIST_ITEM.test(lineText) &&
      !prevLineBlank
    ) {
      cutOffsets.push(absLineStart)
      blockStart = absLineStart
    }

    if (fence) {
      const close = FENCE.exec(lineText)
      if (
        close &&
        close[1][0] === fence.marker &&
        close[1].length >= fence.length &&
        close[2].trim() === ''
      ) {
        fence = null
      }
      if (trimmed.length > 0) lastNonBlankLine = lineText
      if (hasNewline) prevLineBlank = isBlankSpacesTabs(lineText)
      if (!cpFrozen) {
        cpLocalCursor = lineEnd
        cpFence = fence
        cpHtmlEnd = htmlEnd
        cpListIndent = listIndent
        cpInQuote = inQuote
        cpInIndented = inIndented
        cpLastNonBlankLine = lastNonBlankLine
        cpPrevLineBlank = prevLineBlank
      }
      lineStart = lineEnd
      continue
    }

    if (htmlEnd) {
      if (htmlEnd.test(lineText)) htmlEnd = undefined
      if (trimmed.length > 0) lastNonBlankLine = lineText
      if (hasNewline) prevLineBlank = isBlankSpacesTabs(lineText)
      if (!cpFrozen) {
        cpLocalCursor = lineEnd
        cpFence = fence
        cpHtmlEnd = htmlEnd
        cpListIndent = listIndent
        cpInQuote = inQuote
        cpInIndented = inIndented
        cpLastNonBlankLine = lastNonBlankLine
        cpPrevLineBlank = prevLineBlank
      }
      lineStart = lineEnd
      continue
    }

    const open = FENCE.exec(lineText)
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { marker: open[1][0], length: open[1].length }
      lastNonBlankLine = lineText
      if (hasNewline) prevLineBlank = false
      if (!cpFrozen) {
        cpLocalCursor = lineEnd
        cpFence = fence
        cpHtmlEnd = htmlEnd
        cpListIndent = listIndent
        cpInQuote = inQuote
        cpInIndented = inIndented
        cpLastNonBlankLine = lastNonBlankLine
        cpPrevLineBlank = prevLineBlank
      }
      lineStart = lineEnd
      continue
    }

    const htmlTerminator = htmlBlockTerminator(lineText)
    if (htmlTerminator) {
      if (!htmlTerminator.test(lineText)) htmlEnd = htmlTerminator
      lastNonBlankLine = lineText
      if (hasNewline) prevLineBlank = false
      if (!cpFrozen) {
        cpLocalCursor = lineEnd
        cpFence = fence
        cpHtmlEnd = htmlEnd
        cpListIndent = listIndent
        cpInQuote = inQuote
        cpInIndented = inIndented
        cpLastNonBlankLine = lastNonBlankLine
        cpPrevLineBlank = prevLineBlank
      }
      lineStart = lineEnd
      continue
    }

    if (!trimmed) {
      // A trailing blank line is part of the live tail: there is nothing after
      // it yet that proves the block has really ended.
      let scanPos = lineEnd
      let nextLineText = ''
      let nextHasNewline = false
      let foundNonBlank = false
      while (scanPos < scanText.length) {
        const nextNl = scanText.indexOf('\n', scanPos)
        const nextEnd = nextNl !== -1 ? nextNl + 1 : scanText.length
        const candidate = scanText.slice(scanPos, nextNl !== -1 ? nextNl : scanText.length)
        if (candidate.trim()) {
          nextLineText = candidate
          nextHasNewline = nextNl !== -1
          foundNonBlank = true
          break
        }
        scanPos = nextEnd
      }
      if (!foundNonBlank) {
        // Everything after the blank line is blank as well, so the block never
        // ends here: the live tail starts at the last checkpoint and there is
        // nothing left in this text for the loop to scan.
        break
      }

      const nextTrimmed = nextLineText.trimStart()
      const nextIndent = nextLineText.length - nextTrimmed.length

      let safe = true
      if (listIndent !== null) {
        // A blank line inside a loose list is still the same list. Only a
        // non-list, non-indented line ends it; an unfinished next line that
        // could still become a list marker (`-`, `1`, `1.`) waits for more text.
        if (
          LIST_ITEM.test(nextLineText) ||
          nextIndent >= listIndent + 2 ||
          (!nextHasNewline && PARTIAL_LIST_MARKER.test(nextLineText))
        ) safe = false
        else listIndent = null
      } else if (inQuote) {
        if (nextTrimmed.startsWith('>')) {
          // A finished next quoted line proves this quoted paragraph ended.
          // The marker keeps the bar, so the next chunk is still a quote and
          // does not fall back to plain text. A partial `>` stays in the tail.
          safe = nextHasNewline
        } else inQuote = false
      } else if (inIndented) {
        if (nextIndent >= 4) safe = false
        else inIndented = false
      }

      // Raw HTML blocks can contain blank lines; never split next to one.
      if (safe && (lastNonBlankLine.trimStart().startsWith('<') || nextTrimmed.startsWith('<'))) {
        safe = false
      }

      if (safe && absLineEnd > blockStart) {
        cutOffsets.push(absLineEnd)
        blockStart = absLineEnd
      }
      if (hasNewline) prevLineBlank = isBlankSpacesTabs(lineText)
      if (!nextHasNewline) cpFrozen = true
      if (!cpFrozen) {
        cpLocalCursor = lineEnd
        cpFence = fence
        cpHtmlEnd = htmlEnd
        cpListIndent = listIndent
        cpInQuote = inQuote
        cpInIndented = inIndented
        cpLastNonBlankLine = lastNonBlankLine
        cpPrevLineBlank = prevLineBlank
      }
      lineStart = lineEnd
      continue
    }

    lastNonBlankLine = lineText
    if (LIST_ITEM.test(lineText)) {
      listIndent = indent
      inQuote = false
      inIndented = false
    } else if (listIndent !== null) {
      if (indent < listIndent + 2) {
        listIndent = null
        if (trimmed.startsWith('>')) {
          inQuote = true
          inIndented = false
        } else {
          inQuote = false
          inIndented = indent >= 4
        }
      }
    } else if (trimmed.startsWith('>')) {
      inQuote = true
      inIndented = false
    } else {
      inQuote = false
      inIndented = indent >= 4
    }

    if (hasNewline) prevLineBlank = false
    if (!cpFrozen) {
      cpLocalCursor = lineEnd
      cpFence = fence
      cpHtmlEnd = htmlEnd
      cpListIndent = listIndent
      cpInQuote = inQuote
      cpInIndented = inIndented
      cpLastNonBlankLine = lastNonBlankLine
      cpPrevLineBlank = prevLineBlank
    }
    lineStart = lineEnd
  }

  const absCpCursor = baseOffset + cpLocalCursor
  const trailingLen = scanText.length - cpLocalCursor
  const savedCheckpoint: TailCheckpoint =
    absCpCursor >= blockStart
      ? {
          cursor: absCpCursor - blockStart,
          fence: cpFence,
          htmlEnd: cpHtmlEnd,
          listIndent: cpListIndent,
          inQuote: cpInQuote,
          inIndented: cpInIndented,
          lastNonBlankLine: cpLastNonBlankLine,
          hasRefDef: false,
          trailing: trailingLen <= MAX_TRAILING_CHARS ? scanText.slice(cpLocalCursor) : undefined,
          prevLineBlank: cpPrevLineBlank
        }
      : freshCheckpoint(false)

  if (cutOffsets.length === 0) {
    const split: StreamingMarkdownSplit = { blocks: [], tail: text }
    tailCheckpoints.set(split, savedCheckpoint)
    return split
  }

  const blocks: string[] = []
  let current = ''
  let prevCut = 0
  for (const cut of cutOffsets) {
    current += text.slice(prevCut, cut)
    prevCut = cut
    if (current.length >= CHUNK_CHARS) {
      blocks.push(current)
      current = ''
    }
  }
  // Keep the small trailing chunk with the finished blocks: it is complete
  // Markdown and must not be re-parsed on every delta. Only the still-growing
  // last block is the tail. If another block completes later, this chunk is
  // re-parsed once and then stays memoised.
  if (current) blocks.push(current)
  const split: StreamingMarkdownSplit = { blocks, tail: text.slice(blockStart) }
  tailCheckpoints.set(split, savedCheckpoint)
  return split
}

export type StreamingTailFastPath =
  | { kind: 'fence'; language?: string; code: string }
  | { kind: 'table'; table: OpenTableTail }
  | { kind: 'indented'; code: string; hiddenLines: number }
  | { kind: 'markdown' }

/**
 * The live tail, when it is a shape Markdown would re-parse in full on every
 * frame and does not need to: an open fence (not a diagram), a table, or an
 * indented code block. Anything else, including a mermaid fence, stays on the
 * Markdown path.
 */
export function streamingTailFastPath(tail: string, key?: string): StreamingTailFastPath {
  if (!tail) return { kind: 'markdown' }
  if (tail.length >= OPEN_FENCE_FAST_PATH_CHARS) {
    const fence = parseOpenFenceTail(tail, key)
    const language = fence?.language?.toLowerCase()
    if (fence && language !== 'mermaid' && language !== 'mmd') {
      return { kind: 'fence', language: fence.language, code: fence.code }
    }
  }
  const table = parseOpenTableTail(tail, key)
  if (table) return { kind: 'table', table }
  const indented = indentedTailPage(tail, key)
  if (indented) return { kind: 'indented', code: indented.code, hiddenLines: indented.hiddenLines }
  return { kind: 'markdown' }
}

export function splitStreamingMarkdown(text: string): StreamingMarkdownSplit {
  return scanStreamingMarkdown(text, freshCheckpoint(false))
}

/** An open fenced code block at the start of a live tail. */
export interface OpenFenceTail {
  /** The first token of the info string, when the fence has one. */
  language?: string
  /** The fence's content as it stands: no opener line, no closing fence. */
  code: string
}

/** Below this the Markdown parse of an open fence is cheap; above it, it is not. */
export const OPEN_FENCE_FAST_PATH_CHARS = MIN_SPLIT_CHARS

/** Strip up to `indent` leading spaces from each line, as CommonMark does for an indented fence. */
function stripFenceIndent(text: string, indent: number): string {
  const spaces = new RegExp(`^ {0,${indent}}`, 'gm')
  return text.replace(spaces, '')
}

/**
 * What a tail that only grows lets this module keep, instead of re-reading it.
 *
 * One entry per tail (see {@link TAIL_CACHE_KEYS}), and each is valid only for
 * the exact tail it was built from: a caller that hands over a different string
 * of the same length gets a fresh parse, because a prefix/suffix guard cannot
 * see the middle. The checks are the cheap half of "is this the same document
 * plus an append".
 */
interface OpenFenceCache {
  fingerprint: TailFingerprint
  language?: string
  contentStart: number
  markerChar: string
  markerLength: number
  indent: number
}

/**
 * How many live tails keep a parse between frames.
 *
 * These caches used to be a single entry per shape for the whole process, so a
 * second live tail cleared the first one's parse on every call and neither ever
 * extended — each frame re-read the whole growing block. The key is the tail's
 * identity (`StreamingText` passes its `revealKey`); the bound keeps a long
 * transcript of live blocks from growing the cache without limit. An entry
 * keeps a bounded fingerprint of its tail (see {@link TailFingerprint}) rather
 * than the string itself, so eight entries hold samples, not eight blocks;
 * `releaseTailCache` drops a block's slot once it settles.
 */
const TAIL_CACHE_KEYS = 8
/** A caller with no key shares one slot, which is all a single-tail surface needs. */
const DEFAULT_TAIL_KEY = ''

/** Remember an entry and keep the map bounded, oldest first. */
function rememberTail<V>(caches: Map<string, V>, slot: string, value: V): V {
  caches.delete(slot)
  caches.set(slot, value)
  while (caches.size > TAIL_CACHE_KEYS) {
    const oldest = caches.keys().next().value
    if (oldest === undefined) break
    caches.delete(oldest)
  }
  return value
}

const openFenceCaches = new Map<string, OpenFenceCache>()

/**
 * Bounded samples of a tail, enough to tell an append from a replacement.
 *
 * The samples are what makes a cache entry's memory constant. An entry used to
 * keep its whole tail string, so eight settled tables, logs or diff blocks
 * pinned their full text after the conversation was closed — the entry count
 * was bounded but an entry was not. The head, a middle window and the end are
 * the same comparison "is this the previous tail plus an append" always made;
 * `lastLineHead` is what lets a closing fence completed across a delta
 * boundary be tested without the previous string, and it lives here because
 * the previous string is exactly what is no longer kept.
 */
interface TailFingerprint {
  /** Length of the tail the samples were taken from. */
  length: number
  /** First `FINGERPRINT_HEAD` characters. */
  head: string
  /** Up to `FINGERPRINT_MIDDLE` characters from the middle of the tail. */
  middle: string
  /** Last up to `FINGERPRINT_END` characters. */
  end: string
  /** Whether the tail ended with a newline. */
  endsWithNewline: boolean
  /** Offset of the last line's first character. */
  lastLineStart: number
  /** Up to `FINGERPRINT_LAST_LINE` first characters of the last line. */
  lastLineHead: string
  /** Whether the last line is longer than its stored head. */
  lastLineLong: boolean
}

const FINGERPRINT_HEAD = 24
const FINGERPRINT_MIDDLE = 24
const FINGERPRINT_END = 64
const FINGERPRINT_LAST_LINE = 64

function fingerprintOf(tail: string): TailFingerprint {
  const middleStart = tail.length >> 1
  const lastLineStart = tail.lastIndexOf('\n') + 1
  return {
    length: tail.length,
    head: tail.slice(0, FINGERPRINT_HEAD),
    middle: tail.slice(middleStart, middleStart + FINGERPRINT_MIDDLE),
    end: tail.slice(Math.max(0, tail.length - FINGERPRINT_END)),
    endsWithNewline: tail.endsWith('\n'),
    lastLineStart,
    lastLineHead: tail.slice(lastLineStart, lastLineStart + FINGERPRINT_LAST_LINE),
    lastLineLong: tail.length - lastLineStart > FINGERPRINT_LAST_LINE
  }
}

/**
 * The fingerprint of an appended tail, without reading the whole block again.
 *
 * `fingerprintOf` finds the last line with `lastIndexOf`, which walks to the
 * start of that line — on a streamed minified file or a long log line that is
 * the whole block, on every frame. An append only adds `delta`, so the last
 * newline is the last one in the delta (or the line stays where it was) and
 * only the growing samples are sliced again.
 */
function fingerprintAfter(previous: TailFingerprint, tail: string): TailFingerprint {
  const delta = tail.slice(previous.length)
  const newline = delta.lastIndexOf('\n')
  const lastLineStart = newline === -1 ? previous.lastLineStart : previous.length + newline + 1
  const middleStart = tail.length >> 1
  return {
    length: tail.length,
    head:
      previous.head.length >= FINGERPRINT_HEAD ? previous.head : tail.slice(0, FINGERPRINT_HEAD),
    middle: tail.slice(middleStart, middleStart + FINGERPRINT_MIDDLE),
    end: tail.slice(Math.max(0, tail.length - FINGERPRINT_END)),
    endsWithNewline: delta.endsWith('\n'),
    lastLineStart,
    lastLineHead:
      newline === -1 && previous.lastLineHead.length >= FINGERPRINT_LAST_LINE
        ? previous.lastLineHead
        : tail.slice(lastLineStart, lastLineStart + FINGERPRINT_LAST_LINE),
    lastLineLong: tail.length - lastLineStart > FINGERPRINT_LAST_LINE
  }
}

/**
 * Whether `next` is the fingerprinted tail plus an append.
 *
 * An append keeps every earlier character, so the head, a middle sample and
 * the end must all match. It is a filter, not a proof — which is why a tail
 * whose length is not larger than the cached one is parsed fresh instead of
 * being served from the cache.
 */
function continuesAfter(previous: TailFingerprint, next: string, head: number, tail: number): boolean {
  if (next.length < previous.length || previous.length < 4) return false
  const headChars = Math.min(head, previous.head.length)
  if (next.slice(0, headChars) !== previous.head.slice(0, headChars)) return false
  const anchor = Math.min(tail, previous.end.length)
  if (
    next.slice(previous.length - anchor, previous.length) !==
    previous.end.slice(previous.end.length - anchor)
  ) {
    return false
  }
  const middle = previous.length >> 1
  return next.slice(middle, middle + previous.middle.length) === previous.middle
}

function fenceContinues(previous: TailFingerprint, next: string): boolean {
  return continuesAfter(previous, next, 8, 32)
}

/**
 * Whether `line` can close the fence. `openEnded` says the stored line is only
 * its beginning (the rest was longer than the fingerprint keeps): then a run of
 * markers is enough to call it a possible close, and the fresh parse — which
 * reads the whole tail — decides. Guessing "closed" costs one full parse;
 * guessing "open" would draw the closing fence as code.
 */
function isClosingFencePrefix(
  line: string,
  markerChar: string,
  markerLength: number,
  openEnded: boolean
): boolean {
  let index = 0
  while (index < line.length && index < 3 && line.charCodeAt(index) === 32) index += 1
  if (line[index] !== markerChar) return false
  let marks = 0
  while (index < line.length && line[index] === markerChar) {
    marks += 1
    index += 1
  }
  if (marks < markerLength) return false
  if (openEnded) return true
  for (; index < line.length; index += 1) {
    const code = line.charCodeAt(index)
    if (code !== 32 && code !== 9) return false
  }
  return true
}

function isClosingFenceLine(line: string, markerChar: string, markerLength: number): boolean {
  return isClosingFencePrefix(line, markerChar, markerLength, false)
}

/**
 * Whether the appended text closes the fence.
 *
 * When the cached tail did not end on a newline, the delta's first characters
 * finish the line it left open: a closing fence split by the provider — '``'
 * and then '`\n' — completes there and must be seen, or its line and the prose
 * after it become code. Only the delta's later lines are complete on their own.
 */
function deltaClosesFence(
  previous: TailFingerprint,
  delta: string,
  markerChar: string,
  markerLength: number
): boolean {
  let index = 0
  if (!previous.endsWithNewline) {
    const newline = delta.indexOf('\n')
    const firstEnd = newline === -1 ? delta.length : newline
    const completed = previous.lastLineHead + delta.slice(0, firstEnd)
    if (isClosingFencePrefix(completed, markerChar, markerLength, previous.lastLineLong)) return true
    if (newline === -1) return false
    index = newline + 1
  }
  while (index < delta.length) {
    const newline = delta.indexOf('\n', index)
    const end = newline === -1 ? delta.length : newline
    if (isClosingFenceLine(delta.slice(index, end), markerChar, markerLength)) return true
    if (newline === -1) break
    index = newline + 1
  }
  return false
}

function presentFence(stored: string, language?: string): OpenFenceTail {
  return {
    language,
    code: stored.endsWith('\n') ? stored.slice(0, -1) : stored
  }
}

function parseOpenFenceTailFresh(tail: string): OpenFenceCache | null {
  if (!/^ {0,3}[`~]/.test(tail)) return null
  const openerEnd = tail.indexOf('\n')
  // Without a newline the opener line itself is still growing: there is no
  // content to render yet and the info string is not final.
  if (openerEnd === -1) return null
  const openerLine = tail.slice(0, openerEnd)
  const opener = FENCE.exec(openerLine)
  if (!opener) return null
  const marker = opener[1]
  const info = opener[2].trim()
  // A backtick fence's info string cannot contain a backtick; such a line is
  // an inline code span, not a fence.
  if (marker[0] === '`' && info.includes('`')) return null

  // One native multiline scan for a closing line: the same test per line in a
  // JavaScript loop was the only part of this fast path that grew with the block.
  const closing = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*$`, 'm')
  const content = tail.slice(openerEnd + 1)
  if (closing.test(content)) return null

  const indent = openerLine.length - openerLine.trimStart().length
  return {
    fingerprint: fingerprintOf(tail),
    language: info ? info.split(/[ \t]+/)[0] : undefined,
    contentStart: openerEnd + 1,
    markerChar: marker[0],
    markerLength: marker.length,
    indent
  }
}

function fenceCode(tail: string, cached: OpenFenceCache): OpenFenceTail {
  if (cached.indent > 0) {
    const stored = stripFenceIndent(tail.slice(cached.contentStart), cached.indent)
    return presentFence(stored, cached.language)
  }
  // The tail is already the string the caller holds. A slice shares it; reading
  // the last character decides whether the final newline is content.
  const end = tail.charCodeAt(tail.length - 1) === 10 ? tail.length - 1 : tail.length
  return {
    language: cached.language,
    code: tail.slice(cached.contentStart, end)
  }
}

/**
 * Read a live tail that is exactly one still-open fenced code block.
 *
 * A fence is the one Markdown construct whose content the parser copies
 * verbatim, so it does not need Markdown at all while it is still being
 * written — and re-parsing it on every frame is the most expensive thing the
 * transcript can do, because a streamed log or diff is exactly the kind of
 * block that grows to tens of kilobytes. `StreamingText` uses this to render
 * the open fence as the same code block `Markdown` would produce, straight
 * from the text, and only parses `Markdown` again once the fence closes.
 *
 * Returns `null` for anything that is not a single open fence — a closed one,
 * a fence that follows other text, or an opener whose own line is still
 * arriving.
 */
export function parseOpenFenceTail(tail: string, key?: string): OpenFenceTail | null {
  const slot = key ?? DEFAULT_TAIL_KEY
  const cached = openFenceCaches.get(slot)
  if (cached && tail.length > cached.fingerprint.length && fenceContinues(cached.fingerprint, tail)) {
    const delta = tail.slice(cached.fingerprint.length)
    if (!deltaClosesFence(cached.fingerprint, delta, cached.markerChar, cached.markerLength)) {
      const extended = { ...cached, fingerprint: fingerprintAfter(cached.fingerprint, tail) }
      return fenceCode(tail, rememberTail(openFenceCaches, slot, extended))
    }
  }
  const parsed = parseOpenFenceTailFresh(tail)
  if (!parsed) {
    openFenceCaches.delete(slot)
    return null
  }
  rememberTail(openFenceCaches, slot, parsed)
  return fenceCode(tail, parsed)
}

const TABLE_SEPARATOR = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/

export interface OpenTableTail {
  aligns: Array<'left' | 'center' | 'right'>
  header: string[]
  /** Rows whose line has already ended. */
  rows: string[][]
  /** The row still being written, if the tail does not end on a newline. */
  live: string[] | null
}

function splitTableRow(line: string): string[] {
  let body = line.trim()
  if (body.startsWith('|')) body = body.slice(1)
  if (body.endsWith('|')) body = body.slice(0, -1)
  return body.split('|').map((cell) => cell.trim())
}

function tableAlign(cell: string): 'left' | 'center' | 'right' {
  const left = cell.trim().startsWith(':')
  const right = cell.trim().endsWith(':')
  if (left && right) return 'center'
  if (right) return 'right'
  return 'left'
}

/**
 * Characters a cell would not read as literal text.
 *
 * The fast path draws cells as text, so a tail that Markdown would emphasise,
 * link, strike, code, document as HTML, decode as an entity, autolink or
 * unescape stays on the Markdown path: the reader would otherwise watch
 * `**bold**`, `www.example.com` or `2\\.0` change shape the moment the table's
 * block ended. A backslash before any ASCII punctuation is an escape (the GFM
 * autolink literals are the other half), so both are refused.
 */
const TABLE_INLINE_MARKUP = /[`*_[\]<>~&]|\\[!-/:-@[-`{-~]|\bwww\.|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|https?:\/\//

/** A line that opens a different block, so it cannot be a table's live row. */
const TABLE_BLOCK_START = /^(?:#{1,6}\s|[-+*]\s|>\s?|~{3}|`{3}|\d{1,9}[.)]\s|<|(?:[-*_][ \t]*){3,}$)/

/**
 * GFM drops a row's extra cells and pads its missing ones to the header's
 * width. The fast path draws exactly the cells this returns, so it has to
 * agree — a row being typed (`| row 20 |`) is one short for one frame.
 */
function fitTableRow(cells: string[], width: number): string[] {
  if (cells.length === width) return cells
  if (cells.length > width) return cells.slice(0, width)
  const fitted = cells.slice()
  while (fitted.length < width) fitted.push('')
  return fitted
}

/** A line that can belong to a GFM table body rather than ending or opening another block. */
function isTableRowLine(line: string): boolean {
  const trimmed = line.trim()
  return trimmed !== '' && trimmed.includes('|') && !TABLE_BLOCK_START.test(trimmed)
}

/**
 * A live tail that is only a GFM table.
 *
 * A table has no blank line between its rows, so the ordinary split leaves the
 * whole table in the tail and react-markdown re-parses every finished row on
 * every frame. The separator line is the proof that this is a table; until it
 * has ended, the tail stays on the Markdown path.
 *
 * The shape checks are what keep this honest: GFM requires the separator row to
 * have the header's width (otherwise the text is not a table at all), and a
 * line that opens another block ends the table rather than becoming a cell.
 */
function parseOpenTableTailFresh(tail: string): OpenTableTail | null {
  const body = tail.trimStart()
  if (!body.startsWith('|') || TABLE_INLINE_MARKUP.test(body)) return null
  const endsWithNewline = body.endsWith('\n')
  const lines = body.split('\n')
  if (endsWithNewline) lines.pop()
  if (lines.length < 2 || !TABLE_SEPARATOR.test(lines[1])) return null
  const separatorFinished = lines.length > 2 || endsWithNewline
  if (!separatorFinished) return null
  const header = splitTableRow(lines[0])
  if (header.length < 2) return null
  const separator = splitTableRow(lines[1])
  if (separator.length !== header.length) return null
  const aligns = separator.map(tableAlign)
  const data = lines.slice(2)
  const lastLine = !endsWithNewline && data.length > 0 ? data[data.length - 1] ?? '' : null
  const complete = lastLine !== null ? data.slice(0, -1) : data
  if (complete.some((line) => !isTableRowLine(line))) return null
  let live: string[] | null = null
  if (lastLine !== null && lastLine.trim() !== '') {
    if (!isTableRowLine(lastLine)) return null
    live = fitTableRow(splitTableRow(lastLine), header.length)
  }
  return {
    aligns,
    header,
    rows: complete.map((line) => fitTableRow(splitTableRow(line), header.length)),
    live
  }
}

/**
 * The open table each tail last parsed, so a growing tail does not re-split its
 * finished rows. The rows are the parse the fast path draws — what the tail
 * string itself no longer is: an entry keeps a fingerprint of its tail, not a
 * second copy of the document.
 */
const tableTailCaches = new Map<string, { fingerprint: TailFingerprint; table: OpenTableTail }>()

function tableLinesFrom(
  text: string,
  rows: string[][],
  width: number
): { rows: string[][]; live: string[] | null } | null {
  if (!text) return { rows, live: null }
  if (TABLE_INLINE_MARKUP.test(text)) return null
  const ends = text.endsWith('\n')
  const lines = text.split('\n')
  if (ends) lines.pop()
  const complete = ends ? lines : lines.slice(0, -1)
  let next = rows
  if (complete.length > 0) {
    next = rows.slice()
    for (const line of complete) {
      if (!isTableRowLine(line)) return null
      next.push(fitTableRow(splitTableRow(line), width))
    }
  }
  if (!ends && lines.length > 0) {
    const liveLine = lines[lines.length - 1] ?? ''
    if (liveLine.trim() === '') return { rows: next, live: null }
    if (!isTableRowLine(liveLine)) return null
    return { rows: next, live: fitTableRow(splitTableRow(liveLine), width) }
  }
  return { rows: next, live: null }
}

function extendOpenTable(previous: TailFingerprint, table: OpenTableTail, tail: string): OpenTableTail | null {
  const width = table.header.length
  if (!previous.endsWithNewline) {
    const liveLine = tail.slice(previous.lastLineStart)
    const newline = liveLine.indexOf('\n')
    if (newline === -1) {
      // The cell being typed is literal text, not Markdown: emphasis, a link,
      // an entity, an autolink or an escape is the settled parse's to read, and
      // the fresh parse refuses it — the incremental path must refuse it the
      // same way, or a streamed table shows asterisks that turn into bold the
      // moment the block ends.
      if (TABLE_INLINE_MARKUP.test(liveLine)) return null
      if (liveLine.trim() === '') return { ...table, live: null }
      if (!isTableRowLine(liveLine)) return null
      return { ...table, live: fitTableRow(splitTableRow(liveLine), width) }
    }
    const finished = liveLine.slice(0, newline)
    if (!isTableRowLine(finished)) return null
    // The line that just completed is a row now, and the same refusal applies
    // to it as to the live one.
    if (TABLE_INLINE_MARKUP.test(finished)) return null
    const rest = tableLinesFrom(
      liveLine.slice(newline + 1),
      [...table.rows, fitTableRow(splitTableRow(finished), width)],
      width
    )
    if (!rest) return null
    return { header: table.header, aligns: table.aligns, rows: rest.rows, live: rest.live }
  }
  const rest = tableLinesFrom(tail.slice(previous.length), table.rows, width)
  if (!rest) return null
  return { header: table.header, aligns: table.aligns, rows: rest.rows, live: rest.live }
}

/**
 * A live tail that is only a GFM table.
 *
 * While the tail only grows, finished rows are kept: a streamed cell re-parses
 * the line being typed, not the rows above it. A different string (or one that
 * appends markup the fast path cannot draw) is parsed again from the start.
 */
export function parseOpenTableTail(tail: string, key?: string): OpenTableTail | null {
  const slot = key ?? DEFAULT_TAIL_KEY
  const cached = tableTailCaches.get(slot)
  if (
    cached &&
    tail.length > cached.fingerprint.length &&
    continuesAfter(cached.fingerprint, tail, 24, 64)
  ) {
    const extended = extendOpenTable(cached.fingerprint, cached.table, tail)
    if (extended) {
      rememberTail(tableTailCaches, slot, {
        fingerprint: fingerprintAfter(cached.fingerprint, tail),
        table: extended
      })
      return extended
    }
  }
  const parsed = parseOpenTableTailFresh(tail)
  if (!parsed) {
    tableTailCaches.delete(slot)
    return null
  }
  rememberTail(tableTailCaches, slot, { fingerprint: fingerprintOf(tail), table: parsed })
  return parsed
}

/** An append, checked the same way the fence's cache checks one. */
function continuesIndented(previous: TailFingerprint, next: string): boolean {
  if (previous.length < MIN_SPLIT_CHARS) return false
  return continuesAfter(previous, next, 16, 48)
}

/** Strip one indent level from an appended piece. `atLineStart` is the tail's boundary. */
function stripIndentedDelta(delta: string, atLineStart: boolean): string | null {
  let out = ''
  let lineStart = atLineStart
  let index = 0
  while (index < delta.length) {
    if (lineStart) {
      if (delta.startsWith('    ', index)) {
        index += 4
        lineStart = false
        continue
      }
      if (delta.charCodeAt(index) === 9) {
        index += 1
        lineStart = false
        continue
      }
      if (delta.charCodeAt(index) === 10) {
        out += '\n'
        index += 1
        continue
      }
      return null
    }
    const newline = delta.indexOf('\n', index)
    if (newline === -1) {
      out += delta.slice(index)
      break
    }
    out += delta.slice(index, newline + 1)
    index = newline + 1
    lineStart = true
  }
  return out
}

// Validate without splitting the document or stripping lines outside the
// visible page. A terminal newline counts once, just as in countLines.
function indentedLineCount(tail: string): number {
  let lines = 0
  let sawCode = false
  let start = 0
  while (start < tail.length) {
    if (tail[start] !== '\n') {
      if (tail[start] !== '\t' && !tail.startsWith('    ', start)) return 0
      sawCode = true
    }
    lines += 1
    const end = tail.indexOf('\n', start)
    if (end < 0) break
    start = end + 1
  }
  return sawCode ? lines : 0
}

/**
 * The last page of an indented code tail.
 *
 * A block written with four spaces or a tab has no fence, and a blank line
 * inside it does not end it, so the ordinary split leaves the whole block in
 * the tail and react-markdown re-parses it on every frame. The content is
 * literal — one indent level comes off, the rest is the code — so it can be
 * drawn as a `<pre>` until a normal line closes it. A short tail stays on the
 * Markdown path, where the two renderings meet.
 *
 * A long block only shows the lines still being written (see
 * {@link INDENTED_PAGE_LINES}): the first look checks every line, after that
 * only the appended piece is checked and the page is sliced from the end.
 */
const INDENTED_PAGE_LINES = 120
/** The indented page each tail last drew, so its hidden-line count is kept while it grows. */
const indentedTailCaches = new Map<
  string,
  { fingerprint: TailFingerprint; lines: number; rawCode: string; hiddenLines: number }
>()

function presentIndentedCode(rawCode: string): string {
  return rawCode.endsWith('\n') ? rawCode.slice(0, -1) : rawCode
}

function indentedPageFrom(tail: string, lines: number): { rawCode: string; hiddenLines: number } | null {
  const hiddenLines = Math.max(0, lines - INDENTED_PAGE_LINES)
  const raw = hiddenLines > 0 ? lastLines(tail, INDENTED_PAGE_LINES) : tail
  const stripped = stripIndentedDelta(raw, true)
  if (stripped === null) return null
  return { rawCode: stripped, hiddenLines }
}

export function indentedTailPage(tail: string, key?: string): { code: string; hiddenLines: number } | null {
  if (!tail || tail.length < MIN_SPLIT_CHARS) return null
  const slot = key ?? DEFAULT_TAIL_KEY
  const cached = indentedTailCaches.get(slot)
  if (
    cached &&
    tail.length > cached.fingerprint.length &&
    continuesIndented(cached.fingerprint, tail)
  ) {
    const atLineStart = cached.fingerprint.endsWithNewline
    const delta = tail.slice(cached.fingerprint.length)
    const extra = stripIndentedDelta(delta, atLineStart)
    if (extra !== null) {
      const lines = lineCountAfterAppend(atLineStart, cached.lines, delta)
      const fingerprint = fingerprintAfter(cached.fingerprint, tail)
      const hiddenLines = Math.max(0, lines - INDENTED_PAGE_LINES)
      const drop = hiddenLines - cached.hiddenLines
      if (drop < INDENTED_PAGE_LINES) {
        let rawCode = cached.rawCode + extra
        if (drop > 0) {
          let pos = 0
          for (let i = 0; i < drop; i += 1) {
            const nl = rawCode.indexOf('\n', pos)
            if (nl < 0) {
              pos = rawCode.length
              break
            }
            pos = nl + 1
          }
          rawCode = rawCode.slice(pos)
        }
        rememberTail(indentedTailCaches, slot, { fingerprint, lines, rawCode, hiddenLines })
        return { code: presentIndentedCode(rawCode), hiddenLines }
      }
      const page = indentedPageFrom(tail, lines)
      if (page) {
        rememberTail(indentedTailCaches, slot, {
          fingerprint,
          lines,
          rawCode: page.rawCode,
          hiddenLines: page.hiddenLines
        })
        return { code: presentIndentedCode(page.rawCode), hiddenLines: page.hiddenLines }
      }
    }
  }
  indentedTailCaches.delete(slot)
  const lines = indentedLineCount(tail)
  if (!lines) return null
  const page = indentedPageFrom(tail, lines)
  if (!page) return null
  rememberTail(indentedTailCaches, slot, {
    fingerprint: fingerprintOf(tail),
    lines,
    rawCode: page.rawCode,
    hiddenLines: page.hiddenLines
  })
  return { code: presentIndentedCode(page.rawCode), hiddenLines: page.hiddenLines }
}

/**
 * Drop the live-tail parses kept for one block.
 *
 * An entry is only useful while its tail is still growing; a component that
 * knows the block has settled (or unmounted) can release its slot here instead
 * of waiting for eight newer tails of the same shape to evict it. With no key,
 * the shared slot a caller without one uses is released.
 */
export function releaseTailCache(key?: string): void {
  const slot = key ?? DEFAULT_TAIL_KEY
  openFenceCaches.delete(slot)
  tableTailCaches.delete(slot)
  indentedTailCaches.delete(slot)
}

/** Drop every live-tail parse, for a fresh measurement or a conversation reset. */
export function clearTailCaches(): void {
  openFenceCaches.clear()
  tableTailCaches.clear()
  indentedTailCaches.clear()
}

export interface StreamingTailCacheStats {
  /** Entries held across the fence, table and indented caches. */
  slots: number
  /** Characters of the bounded continuation samples and a fence's language label, never a whole tail. */
  sampleChars: number
  /** Characters of parsed table cells kept for the rows already finished. */
  tableChars: number
  /** Characters of the indented last page kept for the block still being written. */
  pageChars: number
}

function fingerprintChars(fingerprint: TailFingerprint): number {
  return (
    fingerprint.head.length +
    fingerprint.middle.length +
    fingerprint.end.length +
    fingerprint.lastLineHead.length
  )
}

/** What the live-tail caches retain, so a gate can hold them to samples, not blocks. */
export function getStreamingTailCacheStats(): StreamingTailCacheStats {
  let sampleChars = 0
  for (const entry of openFenceCaches.values()) {
    sampleChars += fingerprintChars(entry.fingerprint) + (entry.language?.length ?? 0)
  }
  for (const entry of indentedTailCaches.values()) sampleChars += fingerprintChars(entry.fingerprint)
  let tableChars = 0
  for (const entry of tableTailCaches.values()) {
    sampleChars += fingerprintChars(entry.fingerprint)
    for (const cell of entry.table.header) tableChars += cell.length
    for (const row of entry.table.rows) for (const cell of row) tableChars += cell.length
  }
  let pageChars = 0
  for (const entry of indentedTailCaches.values()) pageChars += entry.rawCode.length
  return {
    slots: openFenceCaches.size + tableTailCaches.size + indentedTailCaches.size,
    sampleChars,
    tableChars,
    pageChars
  }
}

const SETTLED_SPLIT_CACHE_LIMIT = 64
const MAX_CACHED_SETTLED_MARKDOWN_CHARS = 256 * 1024
const settledSplitCache = new Map<string, StreamingMarkdownSplit>()

/**
 * Reuse split block arrays across conversation switches for settled replies so
 * remounting a thread does not re-scan long Markdown documents from scratch.
 */
export function splitSettledMarkdown(text: string): StreamingMarkdownSplit {
  if (text.length < MIN_SPLIT_CHARS || text.length > MAX_CACHED_SETTLED_MARKDOWN_CHARS) {
    return splitStreamingMarkdown(text)
  }
  const hit = settledSplitCache.get(text)
  if (hit) {
    settledSplitCache.delete(text)
    settledSplitCache.set(text, hit)
    return hit
  }
  const split = splitStreamingMarkdown(text)
  settledSplitCache.set(text, split)
  while (settledSplitCache.size > SETTLED_SPLIT_CACHE_LIMIT) {
    const oldest = settledSplitCache.keys().next().value
    if (oldest === undefined) break
    settledSplitCache.delete(oldest)
  }
  return split
}
