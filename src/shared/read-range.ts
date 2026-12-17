/**
 * Which lines a `read` call covered.
 *
 * Pi's read tool takes a 1-indexed `offset` and a `limit` (number of lines);
 * without them it starts at line 1 and reads until its own truncation cap.
 * The row should say which lines were actually read, so the range is derived
 * from what the tool reported first and from the arguments only as a fallback.
 */
export interface ReadLineRange {
  /** First line, 1-indexed. */
  start: number
  /** Last line, inclusive. Omitted when the end is not known. */
  end?: number
  /** True when Pi's truncation or a user limit left lines unread after `end`. */
  partial?: boolean
}

export interface ReadRangeOptions {
  /**
   * The result is only a preview (a reopened conversation's first 16 KB), so
   * its line count cannot stand in for the whole file's.
   */
  preview?: boolean
  /** A failed read has no lines to report; the row already says it failed. */
  error?: boolean
  /** Pi's structured read details; a truncated read reports how many lines it showed. */
  details?: unknown
}

function positiveInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const n = Math.trunc(value)
    return n >= 1 ? n : undefined
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) && Math.trunc(n) >= 1 ? Math.trunc(n) : undefined
  }
  return undefined
}

/** A file with an image extension is read as an attachment, not as lines. */
const IMAGE_EXTENSION = /\.(?:png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i

function readPathOf(args: Record<string, unknown>): string {
  const raw = args.path ?? args.file_path ?? args.filePath
  return typeof raw === 'string' ? raw : ''
}

/** True when a `read` call names a picture rather than a text file. */
export function isImageRead(args: Record<string, unknown>): boolean {
  return IMAGE_EXTENSION.test(readPathOf(args))
}

/** The continuation notice Pi appends when a read stopped before the end. */
const SHOWING_NOTICE = /\[Showing lines (\d+)-(\d+) of (\d+)(?: \([^)]*\))?\. Use offset=\d+ to continue\.\]\s*$/
const MORE_NOTICE = /\[(\d+) more lines in file\. Use offset=(\d+) to continue\.\]\s*$/

/** The lines a result's notice says were shown, when it carries one. */
function rangeFromNotice(result: string, startHint: number): ReadLineRange | undefined {
  const shown = SHOWING_NOTICE.exec(result)
  if (shown) return { start: Number(shown[1]), end: Number(shown[2]), partial: true }
  const more = MORE_NOTICE.exec(result)
  if (more) {
    const remaining = Number(more[1])
    const nextOffset = Number(more[2])
    const end = nextOffset - 1
    // `limit: 0` shows nothing: `nextOffset` names the first line again.
    if (end < startHint) return { start: startHint, partial: true }
    return { start: startHint, end, partial: remaining > 0 }
  }
  return undefined
}

/** Lines of text a read returned, excluding Pi's own continuation notice. */
function countResultLines(result: string): number {
  const body = result
    .replace(/\n*\[(?:Showing lines \d+-\d+ of \d+(?: \([^)]*\))?|\d+ more lines in file)\. Use offset=\d+ to continue\.\]\s*$/s, '')
    .trimEnd()
  if (!body) return 0
  const lines = body.split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.length
}

/** How many lines a truncated read reported showing, from Pi's details. */
function detailsOutputLines(details: unknown): { lines: number; truncated: boolean } | undefined {
  if (!details || typeof details !== 'object') return undefined
  const truncation = (details as { truncation?: unknown }).truncation
  if (!truncation || typeof truncation !== 'object') return undefined
  const record = truncation as { outputLines?: unknown; truncated?: unknown }
  if (typeof record.outputLines !== 'number' || !Number.isFinite(record.outputLines) || record.outputLines < 0) {
    return undefined
  }
  return { lines: Math.trunc(record.outputLines), truncated: record.truncated === true }
}

/**
 * The line range a `read` call covered.
 *
 * Returns `undefined` for an image read or a failed read: a picture has no
 * lines, and a failure has none to name.
 */
export function readLineRangeOf(
  args: Record<string, unknown>,
  result?: string,
  options: ReadRangeOptions = {}
): ReadLineRange | undefined {
  if (options.error || isImageRead(args)) return undefined
  // Pi answers a picture with `Read image file [image/png]`, even when the
  // extension did not name an image type.
  if (result && /^Read image file \[/.test(result)) return undefined
  const offset = positiveInteger(args.offset)
  const limit = positiveInteger(args.limit)
  const start = offset ?? 1
  const text = result || undefined
  const notice = text ? rangeFromNotice(text, start) : undefined
  if (notice) return notice

  // Pi's details describe the lines it actually returned: a limit larger than
  // the rest of the file is trimmed there, and a truncated read says so.
  const reported = detailsOutputLines(options.details)
  if (reported) {
    if (reported.lines <= 1) return { start, partial: reported.truncated }
    return { start, end: start + reported.lines - 1, partial: reported.truncated }
  }

  const counted = text && !options.preview ? countResultLines(text) : 0
  if (counted > 0) {
    const end = start + counted - 1
    return { start, end: end > start ? end : undefined }
  }
  if (limit !== undefined) {
    const end = start + limit - 1
    return { start, end: end > start ? end : undefined }
  }
  // An offset with no result yet (or a preview) still knows where it began;
  // a whole-file read with no result at all has no end to state.
  if (offset !== undefined) return { start }
  return undefined
}

/** `12–34`, or `12` when only the start is known (matching Pi's own `:12`). */
export function formatReadLineRange(range: ReadLineRange): string {
  const start = Math.max(1, Math.trunc(range.start))
  if (range.end === undefined) return `${start}`
  const end = Math.max(start, Math.trunc(range.end))
  return end > start ? `${start}–${end}` : `${start}`
}
