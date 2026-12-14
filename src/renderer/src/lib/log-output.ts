/**
 * Line paging for long tool output.
 *
 * A command can return a hundred thousand lines, and rendering all of them in
 * one text node freezes the transcript. The stream shows one page at a time
 * instead. Paging is by line — not by character — so the page boundary never
 * cuts a line in half and the reader can still select and copy what is shown.
 */

export interface LogPage {
  /** The prefix of the source text that belongs to the visible page(s). */
  visibleText: string
  /** How many lines are still behind the "show more" control. */
  hiddenLines: number
  /** Total number of lines in the source text. */
  totalLines: number
}

/** The default page size: one screenful of a long log. */
export const LOG_PAGE_LINES = 200

function countNewlines(text: string): number {
  let count = 0
  let offset = 0
  // Native search skips long stretches of log text. For very short lines
  // the call per newline costs more than walking the characters directly.
  if (text.length >= 512) {
    while (true) {
      const index = text.indexOf('\n', offset)
      if (index < 0) return count
      count++
      offset = index + 1
      if (count === 32 && offset < 256) break
    }
  }
  for (; offset < text.length; offset++) {
    if (text.charCodeAt(offset) === 10) count++
  }
  return count
}

/**
 * Count the lines in a text.
 *
 * A trailing newline terminates the last line; it does not open an extra
 * empty line. An empty string has no lines at all.
 */
export function countLines(text: string): number {
  if (text.length === 0) return 0
  return countNewlines(text) + (text.endsWith('\n') ? 0 : 1)
}

/** Start of the last page, or zero when the whole log fits. */
export function logTailOffset(text: string, limit: number): number {
  let offset = text.endsWith('\n') ? text.length - 1 : text.length
  for (let line = 0; line < limit; line++) {
    // lastIndexOf clamps negative positions to zero. Never reuse a leading LF.
    if (offset <= 0) return 0
    offset = text.lastIndexOf('\n', offset - 1)
    if (offset < 0) return 0
  }
  return offset + 1
}

/**
 * The last `limit` lines, without building a string for every earlier line.
 *
 * A streaming log shows its tail. Splitting the whole log on every chunk
 * allocates one string per line of everything already written; walking back
 * to the limit-th newline and slicing once does not. A trailing newline
 * terminates the last line, the same way `countLines` counts it.
 */
export function lastLines(text: string, limit: number): string {
  if (limit <= 0 || text.length === 0) return ''
  const start = logTailOffset(text, limit)
  return start ? text.slice(start, text.endsWith('\n') ? -1 : undefined) : text
}

/**
 * Line count after `delta` is appended.
 *
 * `countLines` walks the whole text. A build log does that on every chunk, so
 * a 100 000-line run pays for every earlier line again. The count has a closed
 * form — newlines, and whether the text ends on one — and the previous count
 * already knows the old half. Only the new chunk is scanned. `previousLines`
 * must be `countLines` of the text these bytes are appended to; an empty
 * previous text is 0 lines and does not end on a newline.
 */
export function lineCountAfterAppend(
  previousEndsWithNewline: boolean,
  previousLines: number,
  delta: string
): number {
  if (delta.length === 0) return previousLines
  const deltaNewlines = countNewlines(delta)
  const previousNewlines = previousEndsWithNewline
    ? previousLines
    : Math.max(0, previousLines - 1)
  const totalNewlines = previousNewlines + deltaNewlines
  return delta.charCodeAt(delta.length - 1) === 10 ? totalNewlines : totalNewlines + 1
}

/**
 * Split a text into a visible prefix and the number of lines it hides.
 *
 * `visibleLines` is clamped to at least one line. When the text fits, the
 * whole text is returned unchanged — including its trailing newline — so a
 * short result is never reflowed. When it does not fit, the prefix ends right
 * after the terminating newline of the last visible line, which keeps page
 * boundaries exact and the hidden remainder independent of the visible one.
 */
export function splitLog(
  text: string,
  visibleLines: number = LOG_PAGE_LINES,
  /**
   * Line count already known to the caller. When the page is shorter than the
   * log, the scan stops at the page boundary instead of walking the rest —
   * the hidden-line label is this count minus the page. A count that runs out
   * before the page is ignored and the text is counted, so a stale hint cannot
   * hide a short log. A count that is *larger* than the real one is the one
   * thing this cannot see: the hint is only trusted for the label, so a
   * rewrite of a command's output must keep `outputLines` in step with it
   * (`withBashOutput` in `lib/thread.ts` is the one way to write it).
   */
  knownTotal?: number
): LogPage {
  const limit = Number.isFinite(visibleLines)
    ? Math.max(1, Math.floor(visibleLines))
    : LOG_PAGE_LINES

  // Find only the requested page boundary. A short log proves its own
  // count here, even if the caller's hint belongs to an older snapshot.
  let offset = 0
  for (let line = 1; line <= limit; line++) {
    const end = text.indexOf('\n', offset)
    if (end < 0 || end === text.length - 1) {
      return { visibleText: text, hiddenLines: 0, totalLines: text.length ? line : 0 }
    }
    offset = end + 1
  }

  const totalLines = knownTotal !== undefined && knownTotal > limit
    ? knownTotal
    : limit + countLines(text.slice(offset))
  return { visibleText: text.slice(0, offset), hiddenLines: totalLines - limit, totalLines }
}
