/**
 * The height of the surface the reader is actually looking at.
 *
 * `100dvh` follows the browser's chrome (an address bar collapsing), but on
 * iOS Safari the software keyboard does not change the layout viewport — it
 * shrinks the visual one. A shell sized in `dvh` therefore keeps its full
 * height, and the composer sits underneath the keyboard exactly when the
 * reader wants to type. `visualViewport.height` is the number that moves.
 *
 * The hook writes one custom property on the root; the stylesheet falls back
 * to `100dvh` when this never runs (an old browser, a page that is not
 * visible yet), so the shell is never unsized.
 */
import { useEffect } from 'react'

export function useAppViewportHeight(): void {
  useEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    const root = document.documentElement
    const apply = (): void => {
      const height = Math.round(viewport.height)
      if (height > 0) root.style.setProperty('--m-viewport-h', `${height}px`)
      const top = Math.max(0, Math.round(viewport.offsetTop))
      root.style.setProperty('--m-viewport-top', `${top}px`)
    }
    apply()
    viewport.addEventListener('resize', apply)
    // iOS scrolls the visual viewport when the keyboard opens; the height is
    // unchanged on that event but the offset moves, and re-reading it keeps the
    // shell on the visible part.
    viewport.addEventListener('scroll', apply)
    return () => {
      viewport.removeEventListener('resize', apply)
      viewport.removeEventListener('scroll', apply)
      root.style.removeProperty('--m-viewport-h')
      root.style.removeProperty('--m-viewport-top')
    }
  }, [])
}
