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

/**
 * A large paste of ordinary lines is one paragraph with explicit breaks.
 * Keep every character in one text node. Any possible block, inline markup,
 * autolink or paragraph boundary stays with the Markdown parser.
 */
export function isLongPlainPrompt(text: string): boolean {
  if (text.length < 8192 || !text.includes('\n')) return false
  if (/[^\p{L}\p{M}\p{N} .,;:!?，。；：！？、\n]/u.test(text) || /www\./i.test(text)) return false
  if (text.endsWith('\n') || text.includes('\n\n') || text.includes(' \n')) return false
  for (let start = 0; start < text.length;) {
    if (lineStartsWithBlockMarker(text, start)) return false
    const next = text.indexOf('\n', start)
    if (next === -1) break
    start = next + 1
  }
  return true
}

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

/**
 * Conservative pure-text pre-check for whether a user prompt could possibly
 * wrap beyond `USER_PROMPT_FOLD_LINES` (16 lines) at any supported viewport
 * width (including narrow Side Chat) or font scale (up to 130%).
 *
 * Short plain single-paragraph prompts cannot exceed 16 lines, so skipping
 * `getComputedStyle` / `offsetHeight` / `ResizeObserver` for them keeps
 * off-screen `.turn { content-visibility: auto }` containers layout-skipped.
 */
const SHORT_PROMPT_WEIGHTED_CHARS = 80
const SHORT_PROMPT_NEWLINE_LIMIT = 6

function lineStartsWithBlockMarker(text: string, start: number): boolean {
  if (start >= text.length) return false
  const ch = text.charCodeAt(start)
  // Leading indentation (indented lists/code/quotes), headings, quotes, rules, or bullets.
  if (
    ch === 32 || // ' '
    ch === 9 || // '\t'
    ch === 35 || // '#'
    ch === 62 || // '>'
    ch === 45 || // '-'
    ch === 42 || // '*'
    ch === 43 || // '+'
    ch === 95 // '_'
  ) {
    return true
  }
  // Ordered list item (`1. `, `12) `, etc.).
  if (ch >= 48 && ch <= 57) {
    let cursor = start + 1
    while (cursor < text.length) {
      const next = text.charCodeAt(cursor)
      if (next >= 48 && next <= 57) {
        cursor += 1
        continue
      }
      return next === 46 || next === 41 // '.' or ')'
    }
  }
  return false
}

export function mayOverflowPromptFold(text: string): boolean {
  if (!text) return false
  if (
    text.includes('\n\n') ||
    text.includes('\r\n\r\n') ||
    text.includes('![') ||
    text.includes('<img') ||
    text.includes('```') ||
    text.includes('~~~') ||
    text.includes('|')
  ) {
    return true
  }
  if (lineStartsWithBlockMarker(text, 0)) return true
  let newlines = 0
  let weightedChars = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 10) {
      newlines += 1
      if (newlines > SHORT_PROMPT_NEWLINE_LIMIT) return true
      if (lineStartsWithBlockMarker(text, index + 1)) return true
      continue
    }
    // Wide / non-ASCII glyphs (CJK, emoji) count double so narrow bubbles stay safe.
    weightedChars += code > 0x7f ? 2 : 1
    if (weightedChars >= SHORT_PROMPT_WEIGHTED_CHARS) return true
  }
  return false
}
