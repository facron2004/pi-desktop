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

import { countLines, lastLines, lineCountAfterAppend } from './log-output'

export interface StreamingMarkdownSplit {
  /** Finished block groups, safe to parse once and memoise. */
  blocks: string[]
  /** The still-growing remainder, parsed on every delta. */
  tail: string
}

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
    hasRefDef
  }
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
  const checkStart = prevCheckpoint
    ? prevCheckpoint.cursor
    : Math.max(0, previous.tail.lastIndexOf('\n') + 1)
  const deltaHasRefDef =
    prevCheckpoint?.hasRefDef ||
    REFERENCE_DEFINITION.test(
      prevCheckpoint ? growingTail.slice(checkStart) : previous.blocks.length ? growingTail : previous.tail.slice(checkStart) + delta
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

  const next = scanStreamingMarkdown(growingTail, prevCheckpoint ?? freshCheckpoint(false))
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

/** The line that ends at `lineStart` (the index just after its newline) is empty. */
function previousLineBlank(text: string, lineStart: number): boolean {
  if (lineStart <= 0) return false
  const prevEnd = lineStart - 1
  const prevStart = text.lastIndexOf('\n', prevEnd - 1) + 1
  for (let index = prevStart; index < prevEnd; index += 1) {
    const code = text.charCodeAt(index)
    if (code !== 32 && code !== 9) return false
  }
  return true
}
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

function scanStreamingMarkdown(text: string, initial: TailCheckpoint): StreamingMarkdownSplit {
  const hasRefDef =
    initial.hasRefDef ||
    REFERENCE_DEFINITION.test(initial.cursor === 0 ? text : text.slice(initial.cursor))
  if (text.length < MIN_SPLIT_CHARS || hasRefDef) {
    const split: StreamingMarkdownSplit = { blocks: [], tail: text }
    tailCheckpoints.set(split, freshCheckpoint(hasRefDef))
    return split
  }

  const complete: string[] = []
  let blockStart = 0
  let fence = initial.fence
  let htmlEnd = initial.htmlEnd
  let listIndent = initial.listIndent
  let inQuote = initial.inQuote
  let inIndented = initial.inIndented
  let lastNonBlankLine = initial.lastNonBlankLine

  let cpCursor = initial.cursor
  let cpFence = fence
  let cpHtmlEnd = htmlEnd
  let cpListIndent = listIndent
  let cpInQuote = inQuote
  let cpInIndented = inIndented
  let cpLastNonBlankLine = lastNonBlankLine
  let cpFrozen = false

  let lineStart = initial.cursor
  while (lineStart < text.length) {
    const nl = text.indexOf('\n', lineStart)
    const hasNewline = nl !== -1
    const lineEnd = hasNewline ? nl + 1 : text.length
    const lineText = text.slice(lineStart, hasNewline ? nl : text.length)
    const trimmed = lineText.trimStart()
    const indent = lineText.length - trimmed.length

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
      lineStart > blockStart &&
      CUTTABLE_LIST_ITEM.test(lineText) &&
      !previousLineBlank(text, lineStart)
    ) {
      complete.push(text.slice(blockStart, lineStart))
      blockStart = lineStart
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
      if (!cpFrozen) {
        cpCursor = lineEnd
        cpFence = fence
        cpHtmlEnd = htmlEnd
        cpListIndent = listIndent
        cpInQuote = inQuote
        cpInIndented = inIndented
        cpLastNonBlankLine = lastNonBlankLine
      }
      lineStart = lineEnd
      continue
    }

    if (htmlEnd) {
      if (htmlEnd.test(lineText)) htmlEnd = undefined
      if (trimmed.length > 0) lastNonBlankLine = lineText
      if (!cpFrozen) {
        cpCursor = lineEnd
        cpFence = fence
        cpHtmlEnd = htmlEnd
        cpListIndent = listIndent
        cpInQuote = inQuote
        cpInIndented = inIndented
        cpLastNonBlankLine = lastNonBlankLine
      }
      lineStart = lineEnd
      continue
    }

    const open = FENCE.exec(lineText)
    if (open) {
      fence = { marker: open[1][0], length: open[1].length }
      lastNonBlankLine = lineText
      if (!cpFrozen) {
        cpCursor = lineEnd
        cpFence = fence
        cpHtmlEnd = htmlEnd
        cpListIndent = listIndent
        cpInQuote = inQuote
        cpInIndented = inIndented
        cpLastNonBlankLine = lastNonBlankLine
      }
      lineStart = lineEnd
      continue
    }

    const htmlTerminator = htmlBlockTerminator(lineText)
    if (htmlTerminator) {
      if (!htmlTerminator.test(lineText)) htmlEnd = htmlTerminator
      lastNonBlankLine = lineText
      if (!cpFrozen) {
        cpCursor = lineEnd
        cpFence = fence
        cpHtmlEnd = htmlEnd
        cpListIndent = listIndent
        cpInQuote = inQuote
        cpInIndented = inIndented
        cpLastNonBlankLine = lastNonBlankLine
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
      while (scanPos < text.length) {
        const nextNl = text.indexOf('\n', scanPos)
        const nextEnd = nextNl !== -1 ? nextNl + 1 : text.length
        const candidate = text.slice(scanPos, nextNl !== -1 ? nextNl : text.length)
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

      if (safe && lineEnd > blockStart) {
        complete.push(text.slice(blockStart, lineEnd))
        blockStart = lineEnd
      }
      if (!nextHasNewline) cpFrozen = true
      if (!cpFrozen) {
        cpCursor = lineEnd
        cpFence = fence
        cpHtmlEnd = htmlEnd
        cpListIndent = listIndent
        cpInQuote = inQuote
        cpInIndented = inIndented
        cpLastNonBlankLine = lastNonBlankLine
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

    if (!cpFrozen) {
      cpCursor = lineEnd
      cpFence = fence
      cpHtmlEnd = htmlEnd
      cpListIndent = listIndent
      cpInQuote = inQuote
      cpInIndented = inIndented
      cpLastNonBlankLine = lastNonBlankLine
    }
    lineStart = lineEnd
  }

  const savedCheckpoint: TailCheckpoint =
    cpCursor >= blockStart
      ? {
          cursor: cpCursor - blockStart,
          fence: cpFence,
          htmlEnd: cpHtmlEnd,
          listIndent: cpListIndent,
          inQuote: cpInQuote,
          inIndented: cpInIndented,
          lastNonBlankLine: cpLastNonBlankLine,
          hasRefDef: false
        }
      : freshCheckpoint(false)

  if (complete.length === 0) {
    const split: StreamingMarkdownSplit = { blocks: [], tail: text }
    tailCheckpoints.set(split, savedCheckpoint)
    return split
  }

  const blocks: string[] = []
  let current = ''
  for (const block of complete) {
    current += block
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
export function streamingTailFastPath(tail: string): StreamingTailFastPath {
  if (!tail) return { kind: 'markdown' }
  if (tail.length >= OPEN_FENCE_FAST_PATH_CHARS) {
    const fence = parseOpenFenceTail(tail)
    const language = fence?.language?.toLowerCase()
    if (fence && language !== 'mermaid' && language !== 'mmd') {
      return { kind: 'fence', language: fence.language, code: fence.code }
    }
  }
  const table = parseOpenTableTail(tail)
  if (table) return { kind: 'table', table }
  const indented = indentedTailPage(tail)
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
 * One entry per shape, and each is valid only for the exact tail it was built
 * from: a caller that hands over a different string of the same length gets a
 * fresh parse, because a prefix/suffix guard cannot see the middle. The
 * checks are the cheap half of "is this the same document plus an append".
 */
interface OpenFenceCache {
  tail: string
  language?: string
  contentStart: number
  markerChar: string
  markerLength: number
  indent: number
}

let openFenceCache: OpenFenceCache | null = null

/**
 * Whether `next` is `previous` plus an append.
 *
 * The head, a middle sample and the tail are compared instead of the whole
 * string: an append keeps every earlier character, so all three must match,
 * and the middle is what a caller replacing text in place would have to keep
 * unchanged by coincidence. It is a filter, not a proof — the equal-length
 * case is settled by comparing the strings.
 */
function continuesAfter(previous: string, next: string, head: number, tail: number): boolean {
  if (next.length < previous.length || previous.length < 4) return false
  const headChars = Math.min(head, previous.length)
  if (next.slice(0, headChars) !== previous.slice(0, headChars)) return false
  const anchor = Math.min(tail, previous.length)
  if (next.slice(previous.length - anchor, previous.length) !== previous.slice(previous.length - anchor)) {
    return false
  }
  const middle = previous.length >> 1
  const window = Math.min(24, previous.length - middle)
  return next.slice(middle, middle + window) === previous.slice(middle, middle + window)
}

function fenceContinues(previous: string, next: string): boolean {
  return continuesAfter(previous, next, 8, 32)
}

function isClosingFenceLine(line: string, markerChar: string, markerLength: number): boolean {
  let index = 0
  while (index < line.length && index < 3 && line.charCodeAt(index) === 32) index += 1
  if (line[index] !== markerChar) return false
  let marks = 0
  while (index < line.length && line[index] === markerChar) {
    marks += 1
    index += 1
  }
  if (marks < markerLength) return false
  for (; index < line.length; index += 1) {
    const code = line.charCodeAt(index)
    if (code !== 32 && code !== 9) return false
  }
  return true
}

function deltaClosesFence(
  delta: string,
  markerChar: string,
  markerLength: number,
  atLineStart: boolean
): boolean {
  let index = 0
  if (!atLineStart) {
    const newline = delta.indexOf('\n')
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
  if (!tail) return null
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
    tail,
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
export function parseOpenFenceTail(tail: string): OpenFenceTail | null {
  const cached = openFenceCache
  if (cached && tail === cached.tail) return fenceCode(tail, cached)
  if (cached && tail.length > cached.tail.length && fenceContinues(cached.tail, tail)) {
    const atLineStart = cached.tail.endsWith('\n')
    const delta = tail.slice(cached.tail.length)
    if (!deltaClosesFence(delta, cached.markerChar, cached.markerLength, atLineStart)) {
      openFenceCache = { ...cached, tail }
      return fenceCode(tail, cached)
    }
  }
  const parsed = parseOpenFenceTailFresh(tail)
  openFenceCache = parsed
  return parsed ? fenceCode(tail, parsed) : null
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
 * link, strike, code, document as HTML or decode as an entity stays on the
 * Markdown path: the reader would otherwise watch `**bold**` turn into bold the
 * moment the table's block ended.
 */
const TABLE_INLINE_MARKUP = /[`*_[\]<>~&]|\\\||https?:\/\//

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
  if (!tail || TABLE_INLINE_MARKUP.test(tail)) return null
  const leading = tail.length - tail.trimStart().length
  if (tail.slice(0, leading).trim() !== '') return null
  const body = tail.slice(leading)
  if (!body.startsWith('|')) return null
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
  if (lastLine !== null && lastLine.trim() !== '' && TABLE_BLOCK_START.test(lastLine.trim())) return null
  const live = lastLine === null ? null : fitTableRow(splitTableRow(lastLine), header.length)
  const complete = live ? data.slice(0, -1) : data
  if (complete.some((line) => line.trim() === '' || !line.includes('|'))) return null
  return {
    aligns,
    header,
    rows: complete.map((line) => fitTableRow(splitTableRow(line), header.length)),
    live
  }
}

/** The last table this process parsed, so a growing tail does not re-split its finished rows. */
let tableParseCache: { tail: string; table: OpenTableTail } | null = null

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
      if (line.trim() === '' || !line.includes('|')) return null
      next.push(fitTableRow(splitTableRow(line), width))
    }
  }
  if (!ends && lines.length > 0) {
    const liveLine = lines[lines.length - 1] ?? ''
    if (liveLine.trim() !== '' && !liveLine.includes('|')) return null
    if (liveLine.trim() !== '' && TABLE_BLOCK_START.test(liveLine.trim())) return null
    return { rows: next, live: liveLine.trim() === '' ? null : fitTableRow(splitTableRow(liveLine), width) }
  }
  return { rows: next, live: null }
}

function extendOpenTable(previousTail: string, previous: OpenTableTail, tail: string): OpenTableTail | null {
  const delta = tail.slice(previousTail.length)
  const width = previous.header.length
  if (!previousTail.endsWith('\n')) {
    const lineStart = previousTail.lastIndexOf('\n') + 1
    const liveLine = tail.slice(lineStart)
    const newline = liveLine.indexOf('\n')
    if (newline === -1) {
      return { ...previous, live: fitTableRow(splitTableRow(liveLine), width) }
    }
    const finished = liveLine.slice(0, newline)
    if (finished.trim() === '' || !finished.includes('|')) return null
    const rest = tableLinesFrom(
      liveLine.slice(newline + 1),
      [...previous.rows, fitTableRow(splitTableRow(finished), width)],
      width
    )
    if (!rest) return null
    return { header: previous.header, aligns: previous.aligns, rows: rest.rows, live: rest.live }
  }
  const rest = tableLinesFrom(delta, previous.rows, width)
  if (!rest) return null
  return { header: previous.header, aligns: previous.aligns, rows: rest.rows, live: rest.live }
}

/**
 * A live tail that is only a GFM table.
 *
 * While the tail only grows, finished rows are kept: a streamed cell re-parses
 * the line being typed, not the rows above it. A different string (or one that
 * appends markup the fast path cannot draw) is parsed again from the start.
 */
export function parseOpenTableTail(tail: string): OpenTableTail | null {
  const cached = tableParseCache
  if (cached && tail === cached.tail) return cached.table
  if (cached && tail.length > cached.tail.length && continuesAfter(cached.tail, tail, 24, 64)) {
    const extended = extendOpenTable(cached.tail, cached.table, tail)
    if (extended) {
      tableParseCache = { tail, table: extended }
      return extended
    }
  }
  const parsed = parseOpenTableTailFresh(tail)
  tableParseCache = parsed ? { tail, table: parsed } : null
  return parsed
}

/** An append, checked the same way the fence's cache checks one. */
function continuesIndented(previous: string, next: string): boolean {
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

function parseOpenIndentedTailFresh(tail: string): { stored: string } | null {
  if (!tail || tail.length < MIN_SPLIT_CHARS) return null
  const lines = tail.split('\n')
  const code: string[] = []
  let sawCode = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === '') {
      code.push('')
      continue
    }
    if (line.startsWith('    ')) {
      sawCode = true
      code.push(line.slice(4))
      continue
    }
    if (line.startsWith('\t')) {
      sawCode = true
      code.push(line.slice(1))
      continue
    }
    return null
  }
  if (!sawCode) return null
  return { stored: code.join('\n') }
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
let indentedPageCache: { tail: string; lines: number; code: string; hiddenLines: number } | null = null

function indentedPageFrom(tail: string, lines: number): { code: string; hiddenLines: number } | null {
  const hiddenLines = Math.max(0, lines - INDENTED_PAGE_LINES)
  const raw = hiddenLines > 0 ? lastLines(tail, INDENTED_PAGE_LINES) : tail
  const stripped = stripIndentedDelta(raw, true)
  if (stripped === null) return null
  return {
    code: stripped.endsWith('\n') ? stripped.slice(0, -1) : stripped,
    hiddenLines
  }
}

export function indentedTailPage(tail: string): { code: string; hiddenLines: number } | null {
  if (!tail || tail.length < MIN_SPLIT_CHARS) return null
  const cached = indentedPageCache
  if (cached && tail === cached.tail) return { code: cached.code, hiddenLines: cached.hiddenLines }
  if (cached && tail.length > cached.tail.length && continuesIndented(cached.tail, tail)) {
    const atLineStart = cached.tail.endsWith('\n')
    const delta = tail.slice(cached.tail.length)
    const extra = stripIndentedDelta(delta, atLineStart)
    if (extra !== null) {
      const lines = lineCountAfterAppend(atLineStart, cached.lines, delta)
      if (!atLineStart && !delta.includes('\n')) {
        const code = cached.code + extra
        const hiddenLines = cached.hiddenLines
        indentedPageCache = { tail, lines, code, hiddenLines }
        return { code, hiddenLines }
      }
      const page = indentedPageFrom(tail, lines)
      if (page) {
        indentedPageCache = { tail, lines, code: page.code, hiddenLines: page.hiddenLines }
        return page
      }
    }
  }
  indentedPageCache = null
  if (!parseOpenIndentedTailFresh(tail)) return null
  const lines = countLines(tail)
  const page = indentedPageFrom(tail, lines)
  if (!page) return null
  indentedPageCache = { tail, lines, code: page.code, hiddenLines: page.hiddenLines }
  return page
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
