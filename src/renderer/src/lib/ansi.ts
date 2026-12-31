/**
 * A very small ANSI reader for the terminal drawer.
 *
 * Programs colour their output with SGR sequences (`ESC [ ... m`). Showing
 * those bytes literally turns the log into noise, and dropping the whole
 * output would lose the text, so the text is split into runs that share one
 * style and the sequences themselves disappear.
 *
 * Only the SGR codes the drawer can render are honoured: 30–37/90–97 for the
 * foreground, 1/2/22 for intensity and 0/39 to go back to the default. Every
 * other escape — cursor movement, screen clearing, OSC titles, charsets — is
 * removed rather than printed; the drawer is not a full terminal emulator and
 * should not pretend to be one.
 */

export type AnsiTone =
  | 'black'
  | 'red'
  | 'green'
  | 'yellow'
  | 'blue'
  | 'magenta'
  | 'cyan'
  | 'white'
  | 'bright-black'
  | 'bright-red'
  | 'bright-green'
  | 'bright-yellow'
  | 'bright-blue'
  | 'bright-magenta'
  | 'bright-cyan'
  | 'bright-white'
  | 'dim'

export interface AnsiSegment {
  text: string
  tone?: AnsiTone
  bold?: boolean
  dim?: boolean
}

const ESC = '\u001b'
const ESC_CODE = 0x1b
const BEL_CODE = 0x07
const LBRACKET_CODE = 0x5b // '['
const RBRACKET_CODE = 0x5d // ']'
const BACKSLASH_CODE = 0x5c // '\'
const LOWER_M_CODE = 0x6d // 'm'
const LOWER_C_CODE = 0x63 // 'c'

const BASIC_TONES: readonly AnsiTone[] = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white'
]

const BRIGHT_TONES: readonly AnsiTone[] = [
  'bright-black',
  'bright-red',
  'bright-green',
  'bright-yellow',
  'bright-blue',
  'bright-magenta',
  'bright-cyan',
  'bright-white'
]

/** The style a run of text is drawn with. `tone` is absent at the default. */
interface Style {
  tone?: AnsiTone
  bold: boolean
  dim: boolean
}

function resetStyle(style: Style): void {
  style.tone = undefined
  style.bold = false
  style.dim = false
}

function append(segments: AnsiSegment[], text: string, style: Style): void {
  if (!text) return
  const last = segments[segments.length - 1]
  if (
    last &&
    last.tone === style.tone &&
    (last.bold === true) === style.bold &&
    (last.dim === true) === style.dim
  ) {
    last.text += text
    return
  }
  const segment: AnsiSegment = { text }
  if (style.tone) segment.tone = style.tone
  if (style.bold) segment.bold = true
  if (style.dim) segment.dim = true
  segments.push(segment)
}

/**
 * Apply one SGR sequence directly from `text[start..end)` without slicing
 * the parameter substring or allocating a temporary `number[]`.
 *
 * An empty parameter is 0, as the spec says, and an empty body (`ESC [ m`)
 * is a reset.
 */
function applySgrRange(text: string, start: number, end: number, style: Style): void {
  if (start >= end) {
    resetStyle(style)
    return
  }

  let index = start
  let pendingExt = false
  let skip = 0

  while (true) {
    let value = 0
    let hasDigit = false

    while (index < end) {
      const ch = text.charCodeAt(index)
      if (ch === 59 || ch === 58) {
        // ';' or ':' separator
        break
      }
      if (ch >= 48 && ch <= 57) {
        value = value * 10 + (ch - 48)
        hasDigit = true
        index += 1
      } else if (!hasDigit) {
        if (ch === 32) {
          index += 1
        } else {
          // Non-numeric token: advance to next separator and treat as 0.
          index += 1
          while (index < end) {
            const next = text.charCodeAt(index)
            if (next === 59 || next === 58) break
            index += 1
          }
          value = 0
          hasDigit = false
          break
        }
      } else {
        // Trailing non-digits after digits (matches parseInt stopping early).
        index += 1
        while (index < end) {
          const next = text.charCodeAt(index)
          if (next === 59 || next === 58) break
          index += 1
        }
        break
      }
    }

    const code = hasDigit ? value : 0
    if (skip > 0) {
      skip -= 1
    } else {
      let consumed = false
      if (pendingExt) {
        pendingExt = false
        if (code === 5) {
          skip = 1
          consumed = true
        } else if (code === 2) {
          skip = 3
          consumed = true
        }
      }
      if (!consumed) {
        if (code === 0) {
          resetStyle(style)
        } else if (code === 1) {
          style.bold = true
        } else if (code === 2) {
          style.dim = true
          if (!style.tone) style.tone = 'dim'
        } else if (code === 22) {
          style.bold = false
          style.dim = false
          if (style.tone === 'dim') style.tone = undefined
        } else if (code === 39) {
          style.tone = undefined
        } else if (code >= 30 && code <= 37) {
          style.tone = BASIC_TONES[code - 30]
        } else if (code >= 90 && code <= 97) {
          style.tone = BRIGHT_TONES[code - 90]
        } else if (code === 38 || code === 48 || code === 58) {
          // Extended colour (256-colour or true colour). Unsupported, but its
          // arguments still have to be consumed or they read as SGR codes.
          pendingExt = true
        }
      }
    }

    if (index >= end) break
    // Step past ';' or ':'; a trailing separator produces one more empty (0) param.
    index += 1
  }
}

function isOscLike(code: number): boolean {
  // ']' (93), 'P' (80), '^' (94), '_' (95)
  return code === RBRACKET_CODE || code === 80 || code === 94 || code === 95
}

function isCharsetDesignation(code: number): boolean {
  // '(' (40), ')' (41), '*' (42), '+' (43), '#' (35), '%' (37)
  return (code >= 40 && code <= 43) || code === 35 || code === 37
}

/**
 * Split `text` into styled runs.
 *
 * The plain text is recovered by joining the `text` of every segment, which is
 * also how `stripAnsi` works — copy must never carry the escape bytes.
 */
export function parseAnsi(text: string): AnsiSegment[] {
  const len = text.length
  let esc = text.indexOf(ESC)
  if (esc === -1) return len > 0 ? [{ text }] : []

  const segments: AnsiSegment[] = []
  const style: Style = { bold: false, dim: false }

  let index = 0
  while (index < len) {
    if (esc < index) esc = text.indexOf(ESC, index)
    if (esc === -1) {
      append(segments, text.slice(index), style)
      break
    }
    if (esc > index) {
      append(segments, text.slice(index, esc), style)
    }
    index = esc

    if (index + 1 >= len) break
    const next = text.charCodeAt(index + 1)
    if (next === LBRACKET_CODE) {
      // CSI ends on the first byte in 0x40–0x7E (the final byte).
      let end = index + 2
      while (end < len) {
        const code = text.charCodeAt(end)
        if (code >= 0x40 && code <= 0x7e) break
        end += 1
      }
      if (end >= len) break // still arriving; the next chunk completes it
      if (text.charCodeAt(end) === LOWER_M_CODE) {
        applySgrRange(text, index + 2, end, style)
      }
      index = end + 1
      continue
    }

    if (isOscLike(next)) {
      // OSC/DCS/PM/APC: terminated by BEL or by ST (`ESC \`).
      let end = index + 2
      while (end < len) {
        const ch = text.charCodeAt(end)
        if (ch === BEL_CODE) {
          end += 1
          break
        }
        if (ch === ESC_CODE && end + 1 < len && text.charCodeAt(end + 1) === BACKSLASH_CODE) {
          end += 2
          break
        }
        end += 1
      }
      index = end
      continue
    }

    if (isCharsetDesignation(next)) {
      // Character-set designation: `ESC ( B` and friends; the designator byte
      // belongs to the sequence.
      index = index + 3 < len ? index + 3 : len
      continue
    }

    // Any other two-byte escape. `ESC c` is a full reset.
    if (next === LOWER_C_CODE) {
      resetStyle(style)
    }
    index += 2
  }

  return segments
}

/** The text with every escape sequence removed — what copy and search use. */
export function stripAnsi(text: string): string {
  const len = text.length
  let esc = text.indexOf(ESC)
  if (esc === -1) return text

  const parts: string[] = []
  let index = 0
  while (index < len) {
    if (esc < index) esc = text.indexOf(ESC, index)
    if (esc === -1) {
      parts.push(text.slice(index))
      break
    }
    if (esc > index) parts.push(text.slice(index, esc))
    index = esc

    if (index + 1 >= len) break
    const next = text.charCodeAt(index + 1)
    if (next === LBRACKET_CODE) {
      let end = index + 2
      while (end < len) {
        const code = text.charCodeAt(end)
        if (code >= 0x40 && code <= 0x7e) break
        end += 1
      }
      if (end >= len) break
      index = end + 1
      continue
    }

    if (isOscLike(next)) {
      let end = index + 2
      while (end < len) {
        const ch = text.charCodeAt(end)
        if (ch === BEL_CODE) {
          end += 1
          break
        }
        if (ch === ESC_CODE && end + 1 < len && text.charCodeAt(end + 1) === BACKSLASH_CODE) {
          end += 2
          break
        }
        end += 1
      }
      index = end
      continue
    }

    if (isCharsetDesignation(next)) {
      index = index + 3 < len ? index + 3 : len
      continue
    }

    index += 2
  }

  return parts.join('')
}
