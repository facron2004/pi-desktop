import { Loader2 } from 'lucide-react'
import type { ProgressAnimation } from '@shared/types'

/** A 5×5 pixel grid: the matrix is drawn in squares, never in characters. */
export const MATRIX_SIZE = 5

/**
 * One revolution of the sweep. `sidebar-workspace.css` animates at this same
 * clock, so a pixel's delay is a fraction of the revolution rather than a step
 * in a wave — change one and the other has to move with it.
 */
export const MATRIX_CYCLE_MS = 1800

/** The middle cell of an odd grid, measured in cell steps from the first one. */
const MATRIX_CENTRE = (MATRIX_SIZE - 1) / 2

/**
 * Where a pixel sits on the circle drawn around the centre: 0 at twelve
 * o'clock, a quarter turn at three, growing clockwise. Two pixels on one ray
 * share a turn, so the band lights them together as one arm; the centre pixel
 * lies on every ray at once, so it takes the start of the revolution.
 */
export function matrixTurn(row: number, column: number): number {
  const across = column - MATRIX_CENTRE
  const down = row - MATRIX_CENTRE
  if (across === 0 && down === 0) return 0
  // The screen's y grows downward, so "up" is -down: the angle is zero at
  // twelve o'clock and grows toward three.
  const angle = Math.atan2(across, -down)
  return (angle < 0 ? angle + Math.PI * 2 : angle) / (Math.PI * 2)
}

/**
 * When a pixel's pulse peaks, as a delay into one revolution. Every delay is
 * negative, so a pixel is already mid-pulse when the mark mounts; the pixel
 * further clockwise peaks later, which sends the lit band around the centre
 * clockwise instead of up a diagonal.
 */
export function matrixDelay(row: number, column: number): number {
  return Math.round((matrixTurn(row, column) - 1) * MATRIX_CYCLE_MS)
}

export const MATRIX_PIXELS = Array.from({ length: MATRIX_SIZE * MATRIX_SIZE }, (_, index) => {
  const row = Math.floor(index / MATRIX_SIZE)
  const column = index % MATRIX_SIZE
  return { row, column, delay: matrixDelay(row, column) }
})

/**
 * The sidebar's running mark. The default is the spinner it has always worn;
 * the matrix variant lights a pixel grid in the accent ink and turns the lit
 * band around the grid's centre. The row supplies the accessible "Running"
 * status, so the drawing stays out of the accessibility tree and out of a
 * copied selection.
 */
export function RunningMark({ variant }: { variant?: ProgressAnimation }) {
  if (variant !== 'matrix') return <Loader2 size={12} strokeWidth={1.5} className="spin" aria-hidden="true" />
  return (
    <span className="running-mark running-mark--matrix" aria-hidden="true">
      <Loader2 size={12} strokeWidth={1.5} className="spin running-mark__fallback" />
      <span className="running-mark__pixels">
        {MATRIX_PIXELS.map(({ delay }, index) => (
          <span className="running-mark__pixel" key={index} style={{ animationDelay: `${delay}ms` }} />
        ))}
      </span>
    </span>
  )
}
