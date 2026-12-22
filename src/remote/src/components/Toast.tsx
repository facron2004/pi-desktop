import { useEffect, useRef } from 'react'
import { useAppStore } from '../lib/store'

/**
 * One line, auto-dismissed, never a modal: a phone toast interrupts reading.
 *
 * Polite and assertive live regions stay mounted persistently so assistive tech
 * catches announcements without waiting for a freshly mounted role node. The
 * visual pill uses a manual popover when supported so it sits in the top layer
 * above any open `<dialog>`, and its 3.2 s timer lives solely in `store.ts`.
 */
export function Toast() {
  const toast = useAppStore((state) => state.toast)
  const toastTone = useAppStore((state) => state.toastTone)
  const sheet = useAppStore((state) => state.sheet)
  const pillRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const element = pillRef.current as (HTMLDivElement & {
      showPopover?: () => void
      hidePopover?: () => void
    }) | null
    if (!element) return
    if (!toast) {
      try {
        if (element.matches(':popover-open')) element.hidePopover?.()
      } catch {
        /* ignore unsupported popover teardown */
      }
      return
    }
    try {
      if (element.matches(':popover-open')) element.hidePopover?.()
      element.showPopover?.()
    } catch {
      /* fallback fixed positioning applies when popover API is unavailable */
    }
  }, [toast, toastTone, sheet])

  return (
    <>
      <div className="m-sr-only" role="status" aria-live="polite" aria-atomic="true">
        {toast && toastTone === 'polite' ? toast : ''}
      </div>
      <div className="m-sr-only" role="alert" aria-live="assertive" aria-atomic="true">
        {toast && toastTone === 'error' ? toast : ''}
      </div>
      {toast ? (
        <div
          ref={pillRef}
          className={toastTone === 'error' ? 'm-toast m-toast--error' : 'm-toast'}
          data-toast
          data-tone={toastTone}
          popover="manual"
          aria-hidden="true"
        >
          {toast}
        </div>
      ) : null}
    </>
  )
}
