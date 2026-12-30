/**
 * Paging a tool row's output on the phone.
 *
 * The phone draws one page of a tool result at a time, and the label under it
 * says how many lines are still hidden — so it needs the whole text's line
 * count, not just the page's. The desktop learned this the expensive way: an
 * open command log walked every line of everything it had already written on
 * every chunk, and `lineCountAfterAppend` / `splitLog`'s `knownTotal` are what
 * stopped it (`src/renderer/src/lib/log-output.ts`, held by the `command-log`
 * gate).
 *
 * The phone had its own version that walked the whole text on every render,
 * which is the same mistake on a smaller CPU: a command streaming into an open
 * row re-renders on every update, and each render re-counted every line. What
 * it needs is only the *new* lines since the last one.
 */
import { countLines, lineCountAfterAppend, splitLog } from '@renderer/lib/log-output'

/** The lines of a text, counted once and then by append. */
export interface LineCounter {
  (text: string): number
}

/**
 * How many characters of the old text the append check compares.
 *
 * Comparing the whole prefix is exact and costs a memcmp of the whole text —
 * more than walking its newlines, which is what this exists to avoid. A sample
 * at the boundary is O(32). A different text that agrees on the length, the
 * byte before the boundary and the 32 characters crossing it would be counted
 * from the old text's total: the number is only ever used for the "还有 N 行"
 * label, because `splitLog` re-derives the page boundaries from the text
 * itself, so a wrong one mislabels rather than mis-draws.
 */
const APPEND_SAMPLE = 32

/**
 * A counter for one growing text.
 *
 * The first call on a text counts it; a call whose text is the previous one
 * with something appended counts only the append; anything else (a shorter
 * text, a replaced result, a different tool) counts again from scratch. The
 * caller keeps one counter per row.
 */
export function createLineCounter(): LineCounter {
  let previous: { text: string; lines: number } | null = null
  return (text: string): number => {
    if (previous && previous.text.length === text.length) {
      return previous.text === text ? previous.lines : countLines(text)
    }
    if (previous && text.length > previous.text.length) {
      const at = previous.text.length
      const sample = Math.min(APPEND_SAMPLE, at)
      const appended =
        text.slice(at - sample, at) === previous.text.slice(at - sample, at) &&
        text.charCodeAt(at - 1) === previous.text.charCodeAt(at - 1)
      if (appended) {
        const lines = lineCountAfterAppend(
          previous.text.endsWith('\n'),
          previous.lines,
          text.slice(at)
        )
        previous = { text, lines }
        return lines
      }
    }
    const lines = countLines(text)
    previous = { text, lines }
    return lines
  }
}

/**
 * The page to draw and how many lines it hides.
 *
 * `splitLog` stops at the page boundary when it is given the total, so the page
 * costs O(page) and not O(log); the trailing newline of the last visible line is
 * dropped so the `<pre>` does not draw an empty line the reader never wrote — the
 * shape this replaced returned the text up to the boundary with no newline. A
 * log that fits is returned untouched, newline and all, exactly as before.
 */
export function pageToolOutput(text: string, limit: number, total: number): { visible: string; remaining: number } {
  const page = splitLog(text, limit, total)
  const cut = page.hiddenLines > 0 && page.visibleText.endsWith('\n')
  const visible = cut ? page.visibleText.slice(0, -1) : page.visibleText
  return { visible, remaining: page.hiddenLines }
}
