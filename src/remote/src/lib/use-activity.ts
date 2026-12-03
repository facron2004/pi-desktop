/**
 * Background work is watched, not streamed.
 *
 * `/api/activity` is the cross-project answer to "is anything still running, and
 * is anything waiting for me?". Polling it is deliberate: a phone that kept one
 * SSE connection per conversation alive would spend its battery on transcripts
 * nobody is reading, and the activity payload is a dozen rows. The interval
 * stops while the page is hidden and refreshes immediately on return, so the
 * first thing a reader sees after unlocking the phone is current.
 */
import { useEffect } from 'react'
import { useAppStore } from './store'

const POLL_MS = 8_000

export function useActivityPolling(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return
    let timer: ReturnType<typeof setInterval> | undefined

    const refresh = () => {
      void useAppStore.getState().refreshActivity()
    }

    const start = () => {
      if (timer) return
      timer = setInterval(refresh, POLL_MS)
    }
    const stop = () => {
      if (!timer) return
      clearInterval(timer)
      timer = undefined
    }

    refresh()
    start()

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        refresh()
        start()
      } else {
        stop()
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [enabled])
}
