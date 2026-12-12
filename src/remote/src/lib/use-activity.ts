/**
 * Background work is watched, not streamed.
 *
 * `/api/activity` is the cross-project answer to "is anything still running, and
 * is anything waiting for me?". Polling it is deliberate: a phone that kept one
 * SSE connection per conversation alive would spend its battery on transcripts
 * nobody is reading, and the activity payload is a dozen rows.
 *
 * The clock follows the answer: while something is moving the phone asks again
 * after four seconds, because that is when a row may change from running to
 * "waiting for you"; an idle library is asked every twelve. The timer stops
 * while the page is hidden and fires immediately on return, so the first thing
 * a reader sees after unlocking the phone is current.
 */
import { useEffect } from 'react'
import { useAppStore } from './store'

/** While a run exists, a row can change state any moment. */
const POLL_ACTIVE_MS = 4_000
/** Nothing moving: a slower clock is enough to notice work starting elsewhere. */
const POLL_IDLE_MS = 12_000

export function useActivityPolling(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let cancelled = false
    let inFlight = false

    const loop = (): void => {
      if (cancelled) return
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      if (inFlight) return
      inFlight = true
      void useAppStore
        .getState()
        .refreshActivity()
        .finally(() => {
          inFlight = false
          if (cancelled || document.visibilityState !== 'visible') return
          const busy = (useAppStore.getState().activity?.runs.length ?? 0) > 0
          timer = setTimeout(loop, busy ? POLL_ACTIVE_MS : POLL_IDLE_MS)
        })
    }

    const stop = (): void => {
      if (!timer) return
      clearTimeout(timer)
      timer = undefined
    }

    loop()

    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') loop()
      else stop()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelled = true
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [enabled])
}
