/** How many source lines a viewer mounts before the reader asks for more. */
export const CODE_LINE_PAGE = 400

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
