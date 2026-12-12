import type { ProgressAnimation } from '@shared/types'
import { useAppStore } from '../store/useAppStore'

/**
 * The columns of the matrix variant: half-width katakana, the alphabet the
 * film's rain is made of. Each column is a fixed strip of glyphs that steps
 * through a one-line window, so the motion stays on the compositor and the
 * characters stay out of the accessibility tree.
 */
const MATRIX_COLUMNS = [
  'ﾊﾐﾋｰｳｼﾅﾓﾆｻﾜﾂｵ',
  'ﾘｱﾎﾃﾏｹﾒｴｶｷﾑﾕﾗ',
  'ｾﾈｽﾀﾇﾍｦﾁﾂｸﾐﾋｰ'
] as const

/**
 * A live label's ellipsis. The ellipsis character stays in the DOM, clipped,
 * so the transcript's text still reads "Working…" to tests and screen
 * readers; what is drawn in its place is decorative and is the only thing
 * that moves.
 */
export function AnimatedEllipsis({
  variant = 'dots'
}: { variant?: ProgressAnimation } = {}) {
  return (
    <span className={`ellipsis-anim ellipsis-anim--${variant}`}>
      <span className="ellipsis-anim__text">…</span>
      <span className="ellipsis-anim__dots" aria-hidden="true">
        <span>.</span>
        <span>.</span>
        <span>.</span>
      </span>
      {variant === 'matrix' ? (
        <span className="ellipsis-anim__rain" aria-hidden="true">
          {MATRIX_COLUMNS.map((glyphs, column) => (
            <span className="ellipsis-anim__rain-col" key={column}>
              <span
                className="ellipsis-anim__rain-stream"
                style={{ animationDelay: `${column * -0.37}s` }}
              >
                {[...glyphs].map((glyph, index) => (
                  <span className="ellipsis-anim__rain-glyph" key={index}>
                    {glyph}
                  </span>
                ))}
              </span>
            </span>
          ))}
        </span>
      ) : null}
    </span>
  )
}

/** Split a translated live label at its trailing ellipsis and animate it. */
export function LabelWithEllipsis({ text }: { text: string }) {
  const animation = useAppStore((state) => state.settings.progressAnimation)
  if (!text.endsWith('…')) return <>{text}</>
  return (
    <>
      {text.slice(0, -1)}
      <AnimatedEllipsis variant={animation === 'matrix' ? 'matrix' : 'dots'} />
    </>
  )
}
