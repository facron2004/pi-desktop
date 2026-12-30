/**
 * Presentation helpers for the thinking disclosure.
 *
 * Reasoning is plain text and often arrives in long runs with no blank line —
 * a model can emit a thousand characters of continuous prose before one `\n\n`.
 * Splitting only on blank lines then hands the reader a wall of grey text with
 * raw `**` and backticks showing through. These helpers keep the model's own
 * paragraph and line breaks, break only genuinely long single paragraphs at
 * sentence boundaries (with a prefix-stable cut so a step never re-wraps after
 * it was drawn), draw the few inline marks that carry structure, and summarise
 * the latest thought for the folded row.
 */

/** A paragraph longer than this is broken into smaller reading steps. */
export const THINKING_WRAP_MAX_CHARS = 300
/** The lower edge of the search window for a soft wrap's cut point. */
export const THINKING_WRAP_MIN_CHARS = 150

const SENTENCE_END_RE = /[。！？!?；;\n]/
const CLOSING_PUNCT_RE = /["'”’）)\]]/
const WHITESPACE_RE = /\s/

/**
 * Where the soft wrap's next cut lands: the last sentence boundary in the
 * window `[start + minChars, start + maxChars]`, else the last clause boundary,
 * else the window's end. Shared by the one-shot paragraph wrap and the
 * streaming splitter, which runs it at a `wrapStart` that only moves forward
 * over characters that have already arrived.
 */
function chooseWrapCut(text: string, start: number, minChars: number, maxChars: number): number {
  const low = start + minChars
  const high = start + maxChars
  let sentenceCut = -1
  let clauseCut = -1
  for (let i = low; i <= high; i += 1) {
    const ch = text[i]
    if (SENTENCE_END_RE.test(ch)) {
      let next = i + 1
      while (next <= high && CLOSING_PUNCT_RE.test(text[next])) next += 1
      sentenceCut = next
    } else if (ch === '.' && (i + 1 >= text.length || WHITESPACE_RE.test(text[i + 1]))) {
      // A dot only ends a sentence before whitespace: `file.ts`, `v1.2` and
      // `3.14` stay inside the sentence they belong to.
      sentenceCut = i + 1
    } else if (ch === ' ' || ch === '，' || ch === ',') {
      clauseCut = i + 1
    }
  }
  return sentenceCut !== -1 ? sentenceCut : clauseCut !== -1 ? clauseCut : high
}

/**
 * Break one long paragraph into steps at sentence (then clause) boundaries.
 *
 * The cut for a chunk is chosen inside `[start + minChars, start + maxChars]`.
 * Because every character in that window has already arrived before the loop
 * can advance past `start + maxChars`, a chunk that has been cut never changes
 * its boundary when more deltas arrive — only the trailing, still-open chunk
 * keeps growing (and later splits once itself).
 */
export function wrapLongThinkingParagraph(
  paragraph: string,
  minChars: number = THINKING_WRAP_MIN_CHARS,
  maxChars: number = THINKING_WRAP_MAX_CHARS
): string[] {
  if (!paragraph) return []
  if (paragraph.length <= maxChars) return [paragraph]

  const chunks: string[] = []
  let start = 0
  while (paragraph.length - start > maxChars) {
    const cut = chooseWrapCut(paragraph, start, minChars, maxChars)
    const piece = paragraph.slice(start, cut).trim()
    if (piece) chunks.push(piece)
    let next = cut
    while (next < paragraph.length && WHITESPACE_RE.test(paragraph[next])) next += 1
    start = Math.max(next, start + 1)
  }
  const tail = paragraph.slice(start).trim()
  if (tail) chunks.push(tail)
  return chunks.length > 0 ? chunks : [paragraph]
}

/**
 * Split a stretch of thinking into display paragraphs.
 *
 * Blank lines are the model's own paragraph breaks; a single newline inside a
 * paragraph stays a line break (`white-space: pre-wrap` draws it and the DOM's
 * `textContent` keeps it). Only paragraphs past `THINKING_WRAP_MAX_CHARS` are
 * soft-wrapped at sentence boundaries.
 */
export function splitThinkingParagraphs(text: string): string[] {
  const paragraphs: string[] = []
  for (const block of text.split(/\n[ \t]*\n/)) {
    const trimmed = block.trim()
    if (!trimmed) continue
    for (const chunk of wrapLongThinkingParagraph(trimmed)) paragraphs.push(chunk)
  }
  return paragraphs
}

/** The characters a thinking stretch occupies once its parts are joined. */
export function joinedThinkingLength(parts: readonly string[]): number {
  if (parts.length === 0) return 0
  let total = 2 * (parts.length - 1)
  for (const part of parts) total += part.length
  return total
}

const SPLITTER_HEAD_SAMPLE = 64
const SPLITTER_MID_SAMPLE = 24
const SPLITTER_TAIL_SAMPLE = 32

/** Clamp a reveal cut so it never bisects a UTF-16 surrogate pair. */
function safePartCut(text: string, cut: number): number {
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) return cut + 1
  }
  return cut
}

export interface ThinkingSplitter {
  /**
   * The steps of the stretch's revealed prefix, exactly what
   * `splitThinkingParagraphs` of that prefix would draw. Blocks a blank line
   * has already closed — and soft-wrap chunks a completed window has already
   * cut — are frozen and reused by reference, so a frame pays only for the
   * characters the cursor just revealed, never for the whole stretch again.
   */
  advance(parts: readonly string[], budget: number): string[]
  /** Forget everything; the next advance starts from scratch. */
  reset(): void
}

interface OpenBlockState {
  /** Where the still-growing block begins (part-local). */
  blockStart: number
  /** Where the blank-line scan continues (part-local). */
  scanFrom: number
  /** The block's first non-whitespace character, once one has arrived. */
  contentStart: number | null
  /** One past the block's last non-whitespace character revealed so far. */
  contentEnd: number
  /** How far the whitespace scan has looked (part-local). */
  scannedTo: number
  /** The soft wrap's cursor: chunks before it are final (part-local). */
  wrapStart: number
}

function freshBlockState(at: number): OpenBlockState {
  return {
    blockStart: at,
    scanFrom: at,
    contentStart: null,
    contentEnd: at,
    scannedTo: at,
    wrapStart: at
  }
}

/**
 * An incremental `splitThinkingParagraphs` for a stretch that is revealed
 * frame by frame.
 *
 * The store owns the full text; `useThinkingReveal` hands this a character
 * budget, and only that prefix is ever read. The splitter keeps three
 * monotonically forward cursors inside the one part the budget has reached —
 * the blank-line scan, the whitespace scan that finds where content ends, and
 * the soft wrap itself — so every character is examined a bounded number of
 * times across the whole stream instead of once per frame:
 *
 * - A part is final once the budget has covered its every character: the blank
 *   line the join inserts after it can only close its blocks, never extend them.
 * - A block is final once a complete `\n[ \t]*\n` has arrived after it, and the
 *   cut of a soft-wrap chunk is final once its window has arrived, so steps
 *   already drawn never re-wrap while more deltas come.
 * - A cache is only valid for the string it was built from: a part that shrank
 *   or changed (`thinking_end` replaces text) is caught by sampled head,
 *   middle and tail checks, and the whole split restarts rather than trusting
 *   a stale prefix.
 */
export function createThinkingSplitter(): ThinkingSplitter {
  let steps: string[] = []
  /** Index of the part the budget has reached; earlier parts are final. */
  let partIndex = 0
  /** Where the reached part begins in the stretch's joined coordinates. */
  let partBase = 0
  /** Cheap canaries for the parts already frozen into `steps`. */
  let frozenParts: { length: number; tail: string }[] = []
  let open = freshBlockState(0)
  let seen = 0
  let headSample = ''
  let midSample = ''
  let tailSample = ''
  let midAt = -1

  const reset = () => {
    steps = []
    partIndex = 0
    partBase = 0
    frozenParts = []
    open = freshBlockState(0)
    seen = 0
    headSample = ''
    midSample = ''
    tailSample = ''
    midAt = -1
  }

  /** Extend the content cursors over a range of the open block. */
  const scanContent = (text: string, from: number, to: number) => {
    for (let i = from; i < to; i += 1) {
      if (!WHITESPACE_RE.test(text[i])) {
        if (open.contentStart === null) open.contentStart = i
        open.contentEnd = i + 1
      }
    }
    if (to > open.scannedTo) open.scannedTo = to
  }

  /** Run the soft wrap forward to `bound`, freezing the chunks it cuts. */
  const wrapAdvance = (text: string, bound: number) => {
    if (open.contentStart !== null && open.wrapStart < open.contentStart) {
      open.wrapStart = open.contentStart
    }
    while (open.wrapStart < bound && WHITESPACE_RE.test(text[open.wrapStart])) {
      open.wrapStart += 1
    }
    while (bound - open.wrapStart > THINKING_WRAP_MAX_CHARS) {
      const cut = chooseWrapCut(text, open.wrapStart, THINKING_WRAP_MIN_CHARS, THINKING_WRAP_MAX_CHARS)
      const piece = text.slice(open.wrapStart, cut).trim()
      if (piece) steps.push(piece)
      let next = cut
      while (next < bound && WHITESPACE_RE.test(text[next])) next += 1
      open.wrapStart = Math.max(next, open.wrapStart + 1)
    }
  }

  /** Close the open block at a completed blank line and open the next one. */
  const closeBlock = (text: string, separatorStart: number, separatorEnd: number) => {
    scanContent(text, open.scannedTo, separatorStart)
    wrapAdvance(text, open.contentEnd)
    const tail = open.contentStart === null ? '' : text.slice(open.wrapStart, open.contentEnd).trim()
    if (tail) steps.push(tail)
    open = freshBlockState(separatorEnd)
  }

  const recordSample = (text: string, revealed: number) => {
    seen = revealed
    headSample = text.slice(0, Math.min(SPLITTER_HEAD_SAMPLE, revealed))
    tailSample = text.slice(Math.max(0, revealed - SPLITTER_TAIL_SAMPLE), revealed)
    if (revealed > SPLITTER_HEAD_SAMPLE + SPLITTER_MID_SAMPLE + SPLITTER_TAIL_SAMPLE) {
      midAt = Math.floor(revealed / 2) - Math.floor(SPLITTER_MID_SAMPLE / 2)
      midSample = text.slice(midAt, midAt + SPLITTER_MID_SAMPLE)
    } else {
      midAt = -1
      midSample = ''
    }
  }

  const verifyParts = (parts: readonly string[]): boolean => {
    if (partIndex > parts.length) return false
    for (let index = 0; index < partIndex; index += 1) {
      const canary = frozenParts[index]
      if (
        !canary ||
        parts[index].length !== canary.length ||
        parts[index].slice(-SPLITTER_TAIL_SAMPLE) !== canary.tail
      ) {
        return false
      }
    }
    if (partIndex < parts.length) {
      const text = parts[partIndex]
      if (text.length < seen) return false
      if (seen > 0) {
        if (text.slice(0, headSample.length) !== headSample) return false
        if (text.slice(seen - tailSample.length, seen) !== tailSample) return false
        if (midAt >= 0 && text.slice(midAt, midAt + SPLITTER_MID_SAMPLE) !== midSample) return false
      }
    }
    return true
  }

  /**
   * Reveal one part up to `cut`, closing blocks on blank lines as they
   * complete. Returns the still-open block's step; `finalize` instead pushes
   * it and every remaining chunk as final steps.
   */
  const processPart = (text: string, cut: number, finalize: boolean): string => {
    let at = open.scanFrom
    while (at < cut) {
      if (text[at] !== '\n') {
        at += 1
        continue
      }
      let after = at + 1
      while (after < cut && (text[after] === ' ' || text[after] === '\t')) after += 1
      if (after >= cut) break
      if (text[after] === '\n') {
        closeBlock(text, at, after + 1)
        at = after + 1
        continue
      }
      // A non-newline followed the spaces, so no separator starts at `at`.
      at = after + 1
    }
    open.scanFrom = at
    scanContent(text, open.scannedTo, cut)
    wrapAdvance(text, open.contentEnd)
    const openStep = open.contentStart === null ? '' : text.slice(open.wrapStart, open.contentEnd).trim()
    if (finalize && openStep) steps.push(openStep)
    return finalize ? '' : openStep
  }

  const advance = (parts: readonly string[], budget: number): string[] => {
    if (parts.length === 0) {
      reset()
      return []
    }
    if (!verifyParts(parts)) reset()
    let base = partBase
    while (partIndex < parts.length) {
      const text = parts[partIndex]
      const end = base + text.length
      if (budget >= end) {
        processPart(text, text.length, true)
        frozenParts[partIndex] = { length: text.length, tail: text.slice(-SPLITTER_TAIL_SAMPLE) }
        partIndex += 1
        partBase = end + 2
        open = freshBlockState(0)
        seen = 0
        headSample = ''
        midSample = ''
        tailSample = ''
        midAt = -1
        base = partBase
        continue
      }
      const cut = safePartCut(text, Math.max(0, budget - base))
      const openStep = processPart(text, cut, false)
      recordSample(text, cut)
      return openStep ? [...steps, openStep] : [...steps]
    }
    return [...steps]
  }

  return { advance, reset }
}

/**
 * One quiet line of context for a collapsed thinking row: the newest thought's
 * tail, with whitespace flattened and the noisiest inline markers (`**`, `` ` ``)
 * removed. Only the tail window is scanned, so a 50 KB stretch costs O(1) per
 * streamed frame.
 */
export function thinkingPreview(parts: readonly string[], maxChars = 110): string {
  if (maxChars < 8) return ''
  const windowSize = maxChars * 4
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index]
    if (!part || !part.trim()) continue
    const flat = part
      .slice(-windowSize)
      .replace(/\s+/g, ' ')
      .replace(/\*\*|`/g, '')
      .trim()
    if (!flat) continue
    if (flat.length <= maxChars) return flat
    const slice = flat.slice(flat.length - (maxChars - 1))
    // For Latin prose, avoid opening mid-word when a space is near the front.
    const firstSpace = slice.indexOf(' ')
    const body =
      firstSpace > 0 && firstSpace < Math.floor(maxChars * 0.25)
        ? slice.slice(firstSpace + 1)
        : slice
    return `…${body}`
  }
  return ''
}

export type ThinkingInlineToken =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strong'; children: ThinkingInlineToken[] }
  | { type: 'del'; children: ThinkingInlineToken[] }

function parseCodeSpans(text: string): ThinkingInlineToken[] {
  const tokens: ThinkingInlineToken[] = []
  let buffer = ''
  let i = 0
  const flush = () => {
    if (buffer) {
      tokens.push({ type: 'text', text: buffer })
      buffer = ''
    }
  }
  while (i < text.length) {
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1)
      if (end > i + 1) {
        const inner = text.slice(i + 1, end)
        if (!inner.includes('\n')) {
          flush()
          tokens.push({ type: 'code', text: inner })
          i = end + 1
          continue
        }
      }
    }
    buffer += text[i]
    i += 1
  }
  flush()
  return tokens
}

/**
 * Lightweight inline marks for reasoning: `` `code` ``, `**bold**` and `~~del~~`
 * (with code spans inside bold or strike). Deliberately no `*italic*` or
 * `_snake_`: reasoning prose is full of `*.ts` globs, `a * b` maths and
 * `snake_case` identifiers, and guessing italics there mangles real tokens.
 *
 * Plain text segments keep their exact characters — including `\n` and leading
 * indentation — so `.thinking__text`'s `textContent` stays faithful to the model's
 * own words, and an unclosed marker mid-stream renders as literal text until its
 * closing half arrives.
 */
export function parseThinkingInline(text: string): ThinkingInlineToken[] {
  const tokens: ThinkingInlineToken[] = []
  let buffer = ''
  let i = 0
  const flush = () => {
    if (buffer) {
      tokens.push({ type: 'text', text: buffer })
      buffer = ''
    }
  }
  while (i < text.length) {
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1)
      if (end > i + 1) {
        const inner = text.slice(i + 1, end)
        if (!inner.includes('\n')) {
          flush()
          tokens.push({ type: 'code', text: inner })
          i = end + 1
          continue
        }
      }
    }
    const marker = text.slice(i, i + 2)
    if (marker === '**' || marker === '~~') {
      const end = text.indexOf(marker, i + 2)
      if (end > i + 2) {
        const inner = text.slice(i + 2, end)
        // CommonMark does not close emphasis across a blank line, and rejects
        // emphasis whose content starts or ends with whitespace (`2 ** 3`).
        if (!inner.includes('\n') && !/^\s|\s$/.test(inner)) {
          flush()
          tokens.push({
            type: marker === '**' ? 'strong' : 'del',
            children: parseCodeSpans(inner)
          })
          i = end + 2
          continue
        }
      }
    }
    buffer += text[i]
    i += 1
  }
  flush()
  return tokens
}

/** The text a browser's `textContent` reads back from rendered inline tokens. */
export function thinkingInlinePlainText(tokens: readonly ThinkingInlineToken[]): string {
  let out = ''
  for (const token of tokens) {
    out += token.type === 'text' || token.type === 'code' ? token.text : thinkingInlinePlainText(token.children)
  }
  return out
}
