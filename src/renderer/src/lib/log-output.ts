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

/**
 * Count the lines in a text.
 *
 * A trailing newline terminates the last line; it does not open an extra
 * empty line. An empty string has no lines at all.
 */
export function countLines(text: string): number {
  if (text.length === 0) return 0
  let lines = 1
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) lines += 1
  }
  return text.endsWith('\n') ? lines - 1 : lines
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
  let end = text.length
  if (text.charCodeAt(end - 1) === 10) end -= 1
  let seen = 0
  for (let index = end - 1; index >= 0; index -= 1) {
    if (text.charCodeAt(index) !== 10) continue
    seen += 1
    if (seen === limit) return text.slice(index + 1, end)
  }
  return text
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
  let deltaNewlines = 0
  for (let index = 0; index < delta.length; index += 1) {
    if (delta.charCodeAt(index) === 10) deltaNewlines += 1
  }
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

  if (
    knownTotal !== undefined &&
    knownTotal > limit &&
    text.length > 0
  ) {
    let line = 1
    for (let index = 0; index < text.length; index += 1) {
      if (text.charCodeAt(index) !== 10) continue
      line += 1
      if (line > limit) {
        // The page's last break is the text's last character: this page is the
        // whole log, so a hint that says otherwise is stale.
        if (index + 1 === text.length) break
        return {
          visibleText: text.slice(0, index + 1),
          hiddenLines: knownTotal - limit,
          totalLines: knownTotal
        }
      }
    }
  }

  const totalLines = countLines(text)

  if (totalLines === 0 || limit >= totalLines) {
    return { visibleText: text, hiddenLines: 0, totalLines }
  }

  let line = 1
  let boundary = -1
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) !== 10) continue
    line += 1
    if (line > limit) {
      boundary = index
      break
    }
  }

  return {
    visibleText: boundary === -1 ? text : text.slice(0, boundary + 1),
    hiddenLines: totalLines - limit,
    totalLines
  }
}
