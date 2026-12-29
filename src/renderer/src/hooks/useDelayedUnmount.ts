import { useEffect, useRef, useState } from 'react'
import { prefersReducedMotion } from '../lib/motion'

/**
 * The closing beat of a stream disclosure, a frame past the stylesheet's
 * `--dur-base` (180ms) — the same arithmetic as the settings exit.
 */
export const DISCLOSURE_EXIT_MS = 200

/**
 * The closing half of a stream fold.
 *
 * A disclosure mounts its body when it opens, and folding unmounts it — so the
 * close is a mount-away: without help the body vanishes in one frame while
 * the caret beside it eases its own turn. This hook keeps the body mounted
 * for one exit beat while the stylesheet fades it out (`data-closing`), then
 * hands the unmount back.
 *
 * The beat is skipped under reduced motion: the blanket duration rules make
 * the animation invisible, so waiting on it would only delay the unmount.
 */
export function useDelayedUnmount(open: boolean): boolean {
  const [mounted, setMounted] = useState(open)
  const wasOpen = useRef(open)
  useEffect(() => {
    if (open) {
      wasOpen.current = true
      setMounted(true)
      return
    }
    // A body that never opened this mount has nothing to fade out — every
    // folded row in a long transcript would otherwise arm a timer.
    if (!wasOpen.current) return
    wasOpen.current = false
    if (prefersReducedMotion()) {
      setMounted(false)
      return
    }
    const timer = window.setTimeout(() => setMounted(false), DISCLOSURE_EXIT_MS)
    return () => window.clearTimeout(timer)
  }, [open])
  return mounted
}
