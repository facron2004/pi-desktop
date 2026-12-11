import { normalizeFontScale } from '@shared/font-scale'

/**
 * The terminal's text size.
 *
 * The terminal draws with xterm rather than the page's type scale, so it has a
 * base of its own: 12px at the standard appearance size. The Appearance page
 * may pin a size (9–24px); anything else — absent, zero, out of range — keeps
 * the terminal in step with the app text size instead.
 */
export function terminalFontSize(fontScale: number | undefined, override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 9 && override <= 24) {
    return Math.round(override)
  }
  return Math.round(12 * normalizeFontScale(fontScale))
}
