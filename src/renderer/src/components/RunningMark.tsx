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
 * the matrix variant fades a pixel grid in the accent ink along a diagonal
 * wave. The row supplies the accessible "Running" status, so the drawing stays
 * out of the accessibility tree and out of a copied selection.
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
            // One diagonal wave, with every third row nudged a little so the
            // grid never reads as a plain marching band. The step is wide
            // enough that the lit band stays narrow against the dim grid.
            style={{ animationDelay: `${-(row + column) * 80 - (row % 3) * 40}ms` }}
          />
        ))}
      </span>
    </span>
  )
}
