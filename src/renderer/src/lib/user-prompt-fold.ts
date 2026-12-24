/**
 * How a long prompt is folded.
 *
 * The bubble is a snapshot of what was sent, not the whole document: a pasted
 * PRD used to run for a thousand lines and push the answer and the composer off
 * the screen. The body shows this many lines and offers the rest behind one
 * control. The cap is a line count, not a pixel height, so a font-scale preset
 * keeps the same number of visible lines; the stylesheet reads the same number
 * through `--user-msg-fold-lines` (set inline from this constant, so the CSS and
 * the measurement can never disagree).
 */
export const USER_PROMPT_FOLD_LINES = 16

/** Pixel cap for a measured line box; 0 when the measurement is unusable. */
export function promptFoldHeight(lineHeight: number): number {
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) return 0
  return lineHeight * USER_PROMPT_FOLD_LINES
}

/** Does a prompt's content overflow the cap at this line box? */
export function promptOverflows(contentHeight: number, lineHeight: number): boolean {
  const cap = promptFoldHeight(lineHeight)
  return cap > 0 && Number.isFinite(contentHeight) && contentHeight > cap + 1
}
