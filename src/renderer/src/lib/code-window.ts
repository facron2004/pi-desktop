/** How many source lines a viewer mounts before the reader asks for more. */
export const CODE_LINE_PAGE = 400

/** Zero-based, half-open bounds in one rendered page of code. */
export interface PaintedSelection {
  lines: HTMLElement[]
  start: number
  end: number
}

/** Change only the portions of a selection outside the other interval. */
export function updateLineSelection(previous: PaintedSelection | null, next: PaintedSelection | null): void {
  const shared = previous && next && previous.lines === next.lines
  const start = shared ? Math.max(previous.start, next.start) : 0
  const end = shared ? Math.min(previous.end, next.end) : 0
  const paint = (selection: PaintedSelection, selected: boolean) => {
    for (let i = selection.start; i < selection.end; i++) {
      if (i === start && end > start) {
        i = end - 1
        continue
      }
      if (selected) selection.lines[i].setAttribute('data-selected', 'true')
      else selection.lines[i].removeAttribute('data-selected')
    }
  }
  if (previous) paint(previous, false)
  if (next) paint(next, true)
}

/** The viewer counts a final empty line for navigation, unlike log output. */
export function viewerLineCount(text: string): number {
  if (!text) return 0
  let lines = 1
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) lines += 1
  return lines
}

/**
 * How many lines to mount.
 *
 * A long file is a page, not the whole buffer: mounting every line is what
 * makes opening it slow. A line the reader jumped to is included, and every
 * extra page adds another {@link CODE_LINE_PAGE} lines to that window — not to
 * the bare page number, so "Show more" still works after a jump into the
 * middle of a long file (with a plain `pages * CODE_LINE_PAGE` maximum it did
 * nothing for the first fifteen clicks).
 */
export function codeLineLimit(total: number, revealLine = 0, pages = 1): number {
  if (!Number.isFinite(total) || total <= 0) return 0
  const reveal = Number.isFinite(revealLine) ? Math.max(0, Math.floor(revealLine)) : 0
  const base = Math.max(CODE_LINE_PAGE, reveal)
  const extra = Math.max(1, Number.isFinite(pages) ? Math.floor(pages) : 1) - 1
  return Math.min(Math.floor(total), base + extra * CODE_LINE_PAGE)
}
