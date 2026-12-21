import { useEffect, useRef } from 'react'
import { AlertTriangle, Check, X } from 'lucide-react'
import { useT } from '../lib/i18n'
import { errorText } from '../lib/ipc-error'
import { useAppStore } from '../store/useAppStore'
import { findSessionMeta } from './RunStatusRow'

/**
 * The app's transient messages: one slim card in the upper part of the window,
 * above whatever is open.
 *
 * The composer used to own this slot, so every confirmation and every warning
 * pushed the input box down. A message about the app is not part of writing a
 * message; it floats over the app and leaves the composer's geometry alone.
 * It is horizontally centred, under the title bar, rather than pinned to a
 * corner: a notice anchored to the edge read as something sliding in from the
 * side. It is deliberately not in the middle of the window either — there it
 * sat on top of the answer the reader was reading.
 */
export function AppToast() {
  const toast = useAppStore((state) => state.toast)
  const clearToast = useAppStore((state) => state.clearToast)
  const holdToast = useAppStore((state) => state.holdToast)
  const releaseToast = useAppStore((state) => state.releaseToast)
  const selectSession = useAppStore((state) => state.selectSession)
  const t = useT()

  const toastRef = useRef<HTMLDivElement>(null)
  const hoveredRef = useRef(false)
  const focusedRef = useRef(false)

  useEffect(() => {
    if (!toast) {
      hoveredRef.current = false
      focusedRef.current = false
      return
    }
    // When a replacement toast remounts via `key={toast.id}`, reconcile held
    // state so a detached focus or shrunk card cannot keep the timer paused
    // forever.
    const node = toastRef.current
    if (focusedRef.current && (!node || !node.contains(document.activeElement))) {
      focusedRef.current = false
    }
    if (hoveredRef.current && node && typeof node.matches === 'function') {
      try {
        if (!node.matches(':hover')) hoveredRef.current = false
      } catch {
        /* non-browser DOM mocks may not implement :hover */
      }
    }
    if (!hoveredRef.current && !focusedRef.current) {
      releaseToast()
    }
  }, [toast, releaseToast])

  useEffect(() => {
    return () => {
      if (hoveredRef.current || focusedRef.current) {
        hoveredRef.current = false
        focusedRef.current = false
        releaseToast()
      }
    }
  }, [releaseToast])

  // Escape dismisses the toast when focus is inside it, without leaking to the
  // composer's stop-run Escape listener.
  useEffect(() => {
    if (!toast) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const node = toastRef.current
      if (!node || !node.contains(document.activeElement)) return
      event.preventDefault()
      event.stopPropagation()
      hoveredRef.current = false
      focusedRef.current = false
      clearToast()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [toast, clearToast])

  const level = toast?.level === 'error' ? 'error' : toast?.level === 'warning' ? 'warning' : 'success'
  const Icon = level === 'error' ? X : level === 'warning' ? AlertTriangle : Check

  // A toast about a conversation is also the way back to it: the reader is
  // often looking at another one when a background run finishes.
  const openSession = toast?.sessionKey
    ? () => {
        const state = useAppStore.getState()
        const meta = findSessionMeta(toast.sessionKey!, state.sessions, state.threads)
        clearToast()
        if (!meta) return
        void selectSession(meta, 'toast-open')
      }
    : undefined

  // A toast that names a file is also a way to it: the reader just exported
  // something and may want to open it, or retry a viewer that failed.
  // A toast's Open action is named by what it opens: the default is the export
  // it was built for, and a created scaffold names itself.
  const openError =
    toast?.openLabel === 'Open the created file'
      ? 'Could not open the created file: {message}'
      : 'Could not open the exported file: {message}'
  const openFile = toast?.openPath
    ? () => {
        const target = toast.openPath!
        void window.pi.shell
          .openPath(target)
          .then((failure) => {
            if (!failure) {
              clearToast()
              return
            }
            useAppStore
              .getState()
              .showToast(t(openError).replace('{message}', () => t(failure)), 'error')
          })
          .catch((error: unknown) => {
            const reason = errorText(error)
            useAppStore
              .getState()
              .showToast(t(openError).replace('{message}', () => t(reason)), 'error')
          })
      }
    : undefined

  const syncHold = () => {
    if (hoveredRef.current || focusedRef.current) holdToast()
    else releaseToast()
  }

  // Keep both live regions mounted separately so assistive technologies
  // (Narrator, NVDA) reliably announce polite and assertive toasts without
  // nesting role="alert" inside aria-live="polite".
  const toastCard = toast ? (
    <div
      key={toast.id}
      ref={toastRef}
      className="app-toast"
      data-level={level}
      // An actionable toast must not expire while the reader is reaching
      // for its button: the clock stops under the pointer or internal focus
      // and starts again only when both have left.
      onMouseEnter={() => {
        hoveredRef.current = true
        syncHold()
      }}
      onMouseLeave={() => {
        hoveredRef.current = false
        syncHold()
      }}
      onFocus={() => {
        focusedRef.current = true
        syncHold()
      }}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
        focusedRef.current = false
        syncHold()
      }}
    >
      <span className="app-toast__mark" aria-hidden="true">
        <Icon size={11} strokeWidth={level === 'success' ? 3 : 2.6} />
      </span>
      {openSession ? (
        <button type="button" className="app-toast__text app-toast__open" onClick={openSession}>
          {t(toast.text)}
        </button>
      ) : (
        <span className="app-toast__text">{t(toast.text)}</span>
      )}
      {openFile ? (
        <button
          type="button"
          className="app-toast__action"
          onClick={openFile}
          aria-label={t(toast.openLabel ?? 'Open the exported file')}
        >
          {t('Open')}
        </button>
      ) : null}
      <button
        type="button"
        className="app-toast__close"
        onClick={clearToast}
        aria-label={t('Dismiss')}
        title={t('Dismiss')}
      >
        <X size={13} strokeWidth={2} />
      </button>
    </div>
  ) : null

  return (
    <>
      <div className="app-toast-layer" role="status" aria-live="polite" aria-atomic="true">
        {level !== 'error' ? toastCard : null}
      </div>
      <div className="app-toast-layer" role="alert" aria-live="assertive" aria-atomic="true">
        {level === 'error' ? toastCard : null}
      </div>
    </>
  )
}
