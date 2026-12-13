import { Loader2 } from 'lucide-react'
import type { ProgressAnimation } from '@shared/types'

/** A 5×5 pixel grid: the matrix is drawn in squares, never in characters. */
export const MATRIX_SIZE = 5
export const MATRIX_PIXELS = Array.from({ length: MATRIX_SIZE * MATRIX_SIZE }, (_, index) => ({
  row: Math.floor(index / MATRIX_SIZE),
  column: index % MATRIX_SIZE
}))

/**
 * The sidebar's running mark. The default is the spinner it has always worn;
 * the matrix variant lights a pixel grid in a diagonal wave, the same reading
 * the startup screen's brand tiles give. The row supplies the accessible
 * "Running" status, so the drawing stays out of the accessibility tree and out
 * of a copied selection.
 */
export function RunningMark({ variant }: { variant?: ProgressAnimation }) {
  if (variant !== 'matrix') return <Loader2 size={12} strokeWidth={1.5} className="spin" aria-hidden="true" />
  return (
    <span className="running-mark running-mark--matrix" aria-hidden="true">
      <Loader2 size={12} strokeWidth={1.5} className="spin running-mark__fallback" />
      <span className="running-mark__pixels">
        {MATRIX_PIXELS.map(({ row, column }, index) => (
          <span
            className="running-mark__pixel"
            key={index}
            // The startup screen's stagger: one diagonal wave, with every third
            // row nudged so the grid never reads as a plain marching band.
            style={{ animationDelay: `${-(row + column) * 52 - (row % 3) * 90}ms` }}
          />
        ))}
      </span>
    </span>
  )
}
