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
 * Split a stretch of thinking into display steps.
 *
 * Blank lines are the model's own paragraph breaks; a single newline inside a
 * paragraph stays a line break (`white-space: pre-wrap` draws it and the DOM's
 * `textContent` keeps it). Only paragraphs past `THINKING_WRAP_MAX_CHARS` are
 * soft-wrapped at sentence boundaries. A fenced code block is one step of its
 * own: its blank lines and indentation are literal, it is never soft-wrapped,
 * and prose around it keeps its own paragraph steps.
 */
export function splitThinkingParagraphs(text: string): string[] {
  const paragraphs: string[] = []
  const pushProse = (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed) return
    for (const chunk of wrapLongThinkingParagraph(trimmed)) paragraphs.push(chunk)
  }
  let proseStart = 0
  let fence: FenceSpec | null = null
  let fenceStart = 0
  let at = 0
  while (at < text.length) {
    const newline = text.indexOf('\n', at)
    const lineEnd = newline === -1 ? text.length : newline
    const line = stripCarriageReturn(text.slice(at, lineEnd))
    if (fence) {
      if (isFenceClose(line, fence)) {
        paragraphs.push(text.slice(fenceStart, lineEnd))
        fence = null
        proseStart = newline === -1 ? text.length : lineEnd + 1
      }
    } else if (/^[ \t]*$/.test(line)) {
      pushProse(text.slice(proseStart, at))
      proseStart = newline === -1 ? text.length : lineEnd + 1
    } else {
      const spec = fenceSpecOfLine(line)
      if (spec) {
        pushProse(text.slice(proseStart, at))
        fence = spec
        fenceStart = at
      }
    }
    if (newline === -1) break
    at = lineEnd + 1
  }
  if (fence) {
    const raw = text.slice(fenceStart)
    if (raw.trim()) paragraphs.push(raw)
  } else {
    pushProse(text.slice(proseStart))
  }
  return paragraphs
}

interface FenceSpec {
  char: '`' | '~'
  length: number
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

function stripCarriageReturn(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

function fenceSpecOfLine(line: string): FenceSpec | null {
  const match = FENCE_OPEN_RE.exec(line)
  if (!match) return null
  const marker = match[1]
  return { char: marker[0] as '`' | '~', length: marker.length }
}

function isFenceClose(line: string, fence: FenceSpec): boolean {
  const match = FENCE_CLOSE_RE.exec(line)
  if (!match) return false
  const marker = match[1]
  return marker[0] === fence.char && marker.length >= fence.length
}

/** One fenced code block of reasoning, fences removed. */
export interface ThinkingCodeBlock {
  /** The opening fence's info string (its first word, e.g. `ts`), if any. */
  language: string
  /** The literal code, keeping its own blank lines and indentation. */
  code: string
}

/** Read a fenced step back into its language and literal code, or null for prose. */
export function parseThinkingCodeStep(step: string): ThinkingCodeBlock | null {
  if (!step) return null
  const newline = step.indexOf('\n')
  const firstLine = stripCarriageReturn(newline === -1 ? step : step.slice(0, newline))
  const spec = fenceSpecOfLine(firstLine)
  if (!spec) return null
  const language = (FENCE_OPEN_RE.exec(firstLine)?.[2] ?? '').trim().split(/\s+/)[0] ?? ''
  const lines = newline === -1 ? [] : step.slice(newline + 1).split('\n')
  if (lines.length > 0 && isFenceClose(stripCarriageReturn(lines[lines.length - 1]), spec)) lines.pop()
  return { language, code: lines.join('\n') }
}

export interface ThinkingListItem {
  text: string
  /** Nesting depth: leading indentation in two-space levels, capped at four. */
  depth: number
}

export type ThinkingProseBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; ordered: boolean; items: ThinkingListItem[] }

const LIST_ITEM_RE = /^([ \t]*)([-*+]|\d+[.)])[ \t]+(.*)$/

/**
 * Break one prose step into paragraphs and bullet/numbered lists.
 *
 * A plain multi-line paragraph stays one block with its line breaks and
 * indentation verbatim. Only lines that begin with a list marker become items,
 * and every item's inline marks go through `parseThinkingInline` like prose.
 */
export function parseThinkingProseBlocks(text: string): ThinkingProseBlock[] {
  const blocks: ThinkingProseBlock[] = []
  let paragraph: string[] = []
  let list: { ordered: boolean; items: ThinkingListItem[] } | null = null

  const flushParagraph = () => {
    if (paragraph.length === 0) return
    const raw = paragraph.join('\n')
    paragraph = []
    if (raw.trim()) blocks.push({ kind: 'paragraph', text: raw })
  }
  const flushList = () => {
    if (!list) return
    blocks.push({ kind: 'list', ordered: list.ordered, items: list.items })
    list = null
  }

  for (const line of text.split('\n')) {
    const match = LIST_ITEM_RE.exec(line)
    if (match) {
      flushParagraph()
      const ordered = /\d/.test(match[2][0])
      if (!list || list.ordered !== ordered) {
        flushList()
        list = { ordered, items: [] }
      }
      const indent = match[1].replace(/\t/g, '  ').length
      list.items.push({ text: match[3], depth: Math.min(4, Math.floor(indent / 2)) })
      continue
    }
    if (list && /^[ \t]+\S/.test(line)) {
      const last = list.items[list.items.length - 1]
      if (last) {
        last.text += `\n${line.trim()}`
        continue
      }
    }
    flushList()
    paragraph.push(line)
  }
  flushParagraph()
  flushList()
  if (blocks.length === 0 && text.trim()) blocks.push({ kind: 'paragraph', text })
  return blocks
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
 * budget, and only that prefix is ever read. Each part keeps forward cursors
 * for the line it is scanning, the content it has found and the soft wrap it
 * has cut, and every completed step is frozen by reference, so a frame pays
 * for the characters the cursor just revealed rather than for the stretch:
 *
 * - A prose block is final once a blank line, a fence boundary or the part's
 *   own end has arrived after it; a code block is final once its closing fence
 *   line is complete, and prose around it resumes as a new block.
 * - A soft-wrap chunk is final once its window has arrived, so steps already
 *   drawn never re-wrap while more deltas come. Fenced code never soft-wraps.
 * - An open fence continues across a part boundary: the join's `\n\n` is
 *   literal code there until a closing fence arrives. The separator is included
 *   exactly while the budget reaches it, so every prefix matches a fresh split.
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
  let mode: 'prose' | 'code' = 'prose'
  let fence: FenceSpec | null = null
  /** Part-local start of the line whose newline has not arrived yet. */
  let lineStart = 0
  /** Code from parts already consumed (with join separators), when a fence spans parts. */
  let codePrefix = ''
  /** Part-local start of this part's code slice. */
  let codeStart = 0
  /** The previous part ended inside an open fence: the next part continues it. */
  let codePending = false
  /** The opening fence line itself has not had its newline yet. */
  let openingLine = false

  const resetSamples = () => {
    seen = 0
    headSample = ''
    midSample = ''
    tailSample = ''
    midAt = -1
  }

  const reset = () => {
    steps = []
    partIndex = 0
    partBase = 0
    frozenParts = []
    open = freshBlockState(0)
    resetSamples()
    mode = 'prose'
    fence = null
    lineStart = 0
    codePrefix = ''
    codeStart = 0
    codePending = false
    openingLine = false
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

  /** Close the open prose block at `end` and push its last wrap chunk. */
  const flushProse = (text: string, end: number) => {
    scanContent(text, open.scannedTo, end)
    if (open.contentStart === null || open.contentStart >= end) return
    const contentEnd = Math.min(open.contentEnd, end)
    if (open.wrapStart < open.contentStart) open.wrapStart = open.contentStart
    if (open.wrapStart > contentEnd) open.wrapStart = contentEnd
    open.contentEnd = contentEnd
    wrapAdvance(text, contentEnd)
    const tail = text.slice(open.wrapStart, contentEnd).trim()
    if (tail) steps.push(tail)
  }

  /** Finish the fence open in `text` at `endLine`, then resume prose at `nextStart`. */
  const closeCode = (text: string, endLine: number, nextStart: number) => {
    steps.push(codePrefix + text.slice(codeStart, endLine))
    codePrefix = ''
    codeStart = 0
    fence = null
    mode = 'prose'
    openingLine = false
    open = freshBlockState(nextStart)
  }

  /**
   * Reveal one part up to `cut`: complete lines settle blank-line separators,
   * fence boundaries and closing fences; the partial last line may already
   * open a fence (as a fresh split of that same prefix would), and then the
   * remaining prose is scanned and soft-wrapped forward to `cut`.
   */
  const processPartTo = (text: string, cut: number) => {
    while (lineStart < cut) {
      const newline = text.indexOf('\n', lineStart)
      if (newline === -1 || newline >= cut) break
      const line = stripCarriageReturn(text.slice(lineStart, newline))
      if (mode === 'code') {
        if (openingLine) {
          // The opening fence line is never its own closing fence.
          openingLine = false
          lineStart = newline + 1
          continue
        }
        if (fence && isFenceClose(line, fence)) {
          closeCode(text, newline, newline + 1)
          lineStart = newline + 1
          continue
        }
      } else if (/^[ \t]*$/.test(line)) {
        flushProse(text, lineStart)
        open = freshBlockState(newline + 1)
        lineStart = newline + 1
        continue
      } else {
        const spec = fenceSpecOfLine(line)
        if (spec) {
          flushProse(text, lineStart)
          mode = 'code'
          fence = spec
          codePrefix = ''
          codeStart = lineStart
          openingLine = false
          lineStart = newline + 1
          continue
        }
      }
      lineStart = newline + 1
    }
    if (mode === 'code') return
    if (lineStart < cut) {
      const spec = fenceSpecOfLine(stripCarriageReturn(text.slice(lineStart, cut)))
      if (spec) {
        flushProse(text, lineStart)
        mode = 'code'
        fence = spec
        codePrefix = ''
        codeStart = lineStart
        openingLine = true
        return
      }
    }
    scanContent(text, open.scannedTo, cut)
    wrapAdvance(text, open.contentEnd)
  }

  /**
   * Consume a whole part: close the trailing prose block, or finish the fence
   * on the final (unterminated) line, or keep the open fence running into the
   * next part. `lineStart`, `codeStart` and the prose state are reset for the
   * next part; an open fence's text is carried in `codePrefix`.
   */
  const consumeFullPart = (text: string) => {
    processPartTo(text, text.length)
    if (mode === 'code') {
      let closed = false
      if (!openingLine && lineStart < text.length && fence) {
        const line = stripCarriageReturn(text.slice(lineStart, text.length))
        if (isFenceClose(line, fence)) {
          closeCode(text, text.length, text.length)
          closed = true
        }
      }
      if (!closed && fence) {
        codePrefix += text.slice(codeStart, text.length)
        codeStart = 0
        codePending = true
        openingLine = false
      }
    } else {
      flushProse(text, text.length)
    }
    lineStart = 0
    open = freshBlockState(0)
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

  const advance = (parts: readonly string[], budget: number): string[] => {
    if (parts.length === 0) {
      reset()
      return []
    }
    if (!verifyParts(parts)) reset()
    let base = partBase
    while (partIndex < parts.length) {
      const text = parts[partIndex]
      const start = base
      const end = base + text.length
      if (budget < start) break
      if (codePending) {
        codePrefix += '\n\n'
        codePending = false
      }
      if (budget >= end) {
        consumeFullPart(text)
        frozenParts[partIndex] = { length: text.length, tail: text.slice(-SPLITTER_TAIL_SAMPLE) }
        partIndex += 1
        partBase = end + 2
        base = partBase
        resetSamples()
        continue
      }
      const cut = safePartCut(text, Math.max(0, budget - base))
      processPartTo(text, cut)
      recordSample(text, cut)
      if (mode === 'code') {
        const openStep = codePrefix + text.slice(codeStart, cut)
        return openStep ? [...steps, openStep] : [...steps]
      }
      const openStep =
        open.contentStart === null ? '' : text.slice(open.wrapStart, open.contentEnd).trim()
      return openStep ? [...steps, openStep] : [...steps]
    }
    // The budget sits in the join before the next part, or all parts are
    // consumed. An open fence owns those separator characters as literal code.
    let openStep = ''
    if (mode === 'code') {
      const separator = partIndex < parts.length
        ? Math.max(0, Math.min(2, budget - (partBase - 2)))
        : 0
      openStep = codePrefix + (separator > 0 ? '\n\n'.slice(0, separator) : '')
    }
    return openStep ? [...steps, openStep] : [...steps]
  }

  return { advance, reset }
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
