import { useEffect, useState } from 'react'

/**
 * A clock a surface can re-render against.
 *
 * Relative timestamps ("2m ago", "in 5 minutes", "Ended") are computed from
 * `Date.now()` at render, so a page left open froze them: a task that ran an
 * hour ago still said "in 2 minutes", and every conversation in the sidebar
 * said "just now" until something else happened to re-render the column. A
 * slow tick keeps those readings honest.
 *
 * The interval is deliberately coarse — a minute bucket only changes when a
 * minute passes — and the tick is repeated when the window becomes visible
 * again, because a hidden window's timers are throttled and a laptop that
 * slept for an hour would otherwise show the readings from before the sleep.
 */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const tick = () => setNow(Date.now())
    const timer = window.setInterval(tick, intervalMs)
    const onVisibility = () => {
      if (document.visibilityState === 'visible') tick()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [intervalMs])
  return now
}
