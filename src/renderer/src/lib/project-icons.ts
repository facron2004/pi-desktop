import type { ProjectIconColor } from '@shared/types'

/**
 * The tints a project icon can wear, in the order MCode offers them.
 *
 * The colour itself lives in the stylesheet: the component only writes the
 * name into `data-icon-color`, and the token behind it is picked per theme.
 */
export const PROJECT_ICON_COLORS: ProjectIconColor[] = [
  'neutral',
  'yellow',
  'orange',
  'green',
  'blue',
  'purple',
  'pink',
  'red'
]

export const DEFAULT_PROJECT_ICON_COLOR: ProjectIconColor = 'neutral'

/** The colour of a project that never picked one. */
export function projectIconColor(color: string | undefined): ProjectIconColor {
  return PROJECT_ICON_COLORS.includes(color as ProjectIconColor)
    ? (color as ProjectIconColor)
    : DEFAULT_PROJECT_ICON_COLOR
}

const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' })

/**
 * The emoji a project wears, or undefined when it wears the folder icon.
 *
 * A valid emoji is a single visual grapheme cluster (including variation
 * selectors, ZWJ sequences, keycaps, and regional-indicator flags), never
 * plain ASCII, control characters, or multi-grapheme text.
 */
export function projectIconEmoji(icon: string | undefined): string | undefined {
  if (!icon) return undefined
  const trimmed = icon.trim()
  if (!trimmed || trimmed.length > 32) return undefined
  if (/[\p{Cc}\p{Cs}]/u.test(trimmed)) return undefined
  if (/^[\u0020-\u007e]+$/.test(trimmed)) return undefined
  const iterator = graphemeSegmenter.segment(trimmed)[Symbol.iterator]()
  const first = iterator.next()
  if (first.done) return undefined
  return iterator.next().done ? trimmed : undefined
}
