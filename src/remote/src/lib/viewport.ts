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

/** Keyboards shrink `visualViewport.height` by far more than browser chrome bars. */
const KEYBOARD_OPEN_THRESHOLD_PX = 120

export function useAppViewportHeight(): void {
  useEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    const root = document.documentElement
    let lastHeight = -1
    let lastTop = -1
    let lastKeyboardOpen: boolean | null = null
    const apply = (): void => {
      // Pinch-zoom shrinks `visualViewport.height` in CSS pixels and shifts
      // `offsetTop` while panning. Updating shell bounds while zoomed collapses
      // `.m-shell` (`overflow: hidden`) and falsely triggers keyboard-open mode.
      if (typeof viewport.scale === 'number' && viewport.scale > 1.01) return
      const height = Math.round(viewport.height)
      if (height > 0 && height !== lastHeight) {
        lastHeight = height
        root.style.setProperty('--m-viewport-h', `${height}px`)
      }
      const top = Math.max(0, Math.round(viewport.offsetTop))
      if (top !== lastTop) {
        lastTop = top
        root.style.setProperty('--m-viewport-top', `${top}px`)
      }
      // When the virtual keyboard is open, `visualViewport.height` already sits
      // flush above the keyboard: adding `env(safe-area-inset-bottom)` (~34px on
      // notched iPhones) would leave a dead gap above the keys.
      const keyboardOpen = height > 0 && window.innerHeight - height > KEYBOARD_OPEN_THRESHOLD_PX
      if (keyboardOpen !== lastKeyboardOpen) {
        lastKeyboardOpen = keyboardOpen
        if (keyboardOpen) {
          root.style.setProperty('--m-composer-bottom', '0px')
          root.dataset.keyboardOpen = 'true'
        } else {
          root.style.removeProperty('--m-composer-bottom')
          delete root.dataset.keyboardOpen
        }
      }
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
      root.style.removeProperty('--m-composer-bottom')
      delete root.dataset.keyboardOpen
    }
  }, [])
}
