/**
 * Does this machine draw an emoji on its own?
 *
 * The app hands Chromium the system emoji font's bytes at launch, because an
 * image can have Segoe UI Emoji registered with an empty path and then every
 * emoji in the UI is a tofu box. That repair costs a 10 MB read, a 10 MB copy
 * across the bridge and a font parse in the renderer — on **every** launch, on
 * every machine, healthy or not (measured at 13–50 ms in the launch trace, and
 * the copy and the parse happen on the renderer's main thread while the first
 * screen is painting).
 *
 * So it is asked first: a real emoji and a codepoint no font contains are drawn
 * with the same font, and their bitmaps are compared. Identical bitmaps mean the
 * box, and only then is the font fetched. The generic family is used on purpose:
 * a registered `FontFace` is not part of Chromium's fallback list, so this
 * answers for the *system*, not for what the app has already loaded.
 *
 * The direction of the uncertainty is deliberate: a probe that cannot be taken
 * (no canvas) answers "no", which loads the font — the old behaviour rather than
 * a screen full of boxes.
 */

/** A surface that draws text and answers the bitmap, so this is testable. */
export interface EmojiSurface {
  render(text: string, font: string): string
}

/** A codepoint no font has; whatever it draws is this machine's tofu. */
const ABSENT_CODEPOINT = '\u{10FFFF}'
const EMOJI = '\u{1F600}'
/** A family no app stylesheet names, so a webfont cannot be part of the answer. */
const PROBE_FONT = '32px sans-serif'

/** Whether the system draws a real glyph for an emoji. */
export function systemRendersEmoji(surface: EmojiSurface | undefined): boolean {
  if (!surface) return false
  let emoji: string
  let tofu: string
  try {
    emoji = surface.render(EMOJI, PROBE_FONT)
    tofu = surface.render(ABSENT_CODEPOINT, PROBE_FONT)
  } catch {
    // A probe that throws is a probe that could not be taken.
    return false
  }
  // An empty answer is a surface that did not draw: treat it as "unknown".
  return emoji !== '' && emoji !== tofu
}

/** The document's own surface, or `undefined` when it cannot draw. */
export function canvasEmojiSurface(): EmojiSurface | undefined {
  try {
    const canvas = document.createElement('canvas')
    canvas.width = 48
    canvas.height = 48
    const context = canvas.getContext('2d')
    if (!context) return undefined
    return {
      render: (text, font) => {
        context.clearRect(0, 0, canvas.width, canvas.height)
        context.font = font
        context.fillStyle = '#000'
        context.fillText(text, 4, 34)
        return canvas.toDataURL()
      }
    }
  } catch {
    return undefined
  }
}
