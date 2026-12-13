import { Loader2 } from 'lucide-react'
import type { ProgressAnimation } from '@shared/types'

/** Half-width katakana: the alphabet a Matrix rain is drawn with. */
export const MATRIX_COLUMNS = [
  'ﾊﾐﾋｰｳｼﾅﾓﾆｻﾜﾂｵ',
  'ﾘｱﾎﾃﾏｹﾒｴｶｷﾑﾕﾗ',
  'ｾﾈｽﾀﾇﾍｦﾁﾂｸﾐﾋｰ'
] as const

/**
 * The sidebar's running mark. The default is the spinner it has always worn;
 * the matrix variant drops glyphs through the same reserved 14px slot. The row
 * supplies the accessible "Running" status, so the drawing stays out of the
 * accessibility tree and out of a copied selection.
 */
export function RunningMark({
  variant,
  columns = 3
}: {
  variant?: ProgressAnimation
  columns?: number
}) {
  if (variant !== 'matrix') return <Loader2 size={12} strokeWidth={1.5} className="spin" aria-hidden="true" />
  return (
    <span className="running-mark running-mark--matrix" aria-hidden="true">
      <Loader2 size={12} strokeWidth={1.5} className="spin running-mark__fallback" />
      <span className="running-mark__rain" data-columns={columns}>
        {MATRIX_COLUMNS.slice(0, columns).map((glyphs, column) => (
          <span className="running-mark__col" key={column}>
            <span
              className="running-mark__stream"
              style={{ animationDelay: `${column * -0.37}s` }}
            >
              {[...glyphs].map((glyph, index) => (
                <span className="running-mark__glyph" key={index}>
                  {glyph}
                </span>
              ))}
            </span>
          </span>
        ))}
      </span>
    </span>
  )
}
