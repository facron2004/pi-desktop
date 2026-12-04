import { useCallback, useRef, type MouseEvent as ReactMouseEvent } from 'react'

/** A pointer position, in client coordinates. */
export interface PointerPosition {
  x: number
  y: number
}

/**
 * Did the pointer actually move between two samples?
 *
 * The composer's two lists follow the pointer *and* walk with the keyboard.
 * Scrolling the active row into view slides new rows under a pointer that is
 * standing still, and the browser then dispatches `mouseover`/`mouseenter` for
 * whichever row landed under it — which took the highlight back from the key
 * the reader had just pressed (measured: End reached the last of 21 commands,
 * the list scrolled, and the row under a still pointer put the highlight on
 * 15). A genuine move carries a new position; a scroll under a still pointer
 * repeats the old one. So the hover is honoured only when this returns true.
 */
export function pointerMoved(previous: PointerPosition | null, next: PointerPosition): boolean {
  return previous === null || previous.x !== next.x || previous.y !== next.y
}

/**
 * Hover selection for a row of a list that the keyboard also walks.
 *
 * Returns a factory: `hoverSelection(index)` spreads the handlers a row needs.
 * The position is kept across the whole list, so moving from one row to the
 * next keeps comparing against where the pointer really was.
 *
 * The row's `onMouseMove` — not `onMouseEnter` — is the trigger, because an
 * enter is also synthesized when a scroll moves a row under a still pointer.
 */
export function useHoverSelection(onActiveChange: (index: number) => void) {
  const lastPosition = useRef<PointerPosition | null>(null)
  return useCallback(
    (index: number) => ({
      onMouseMove(event: ReactMouseEvent<HTMLElement>): void {
        const next = { x: event.clientX, y: event.clientY }
        const moved = pointerMoved(lastPosition.current, next)
        lastPosition.current = next
        if (moved) onActiveChange(index)
      }
    }),
    [onActiveChange]
  )
}
