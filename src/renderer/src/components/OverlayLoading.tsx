import { useEffect, useState } from 'react'
import { useT } from '../lib/i18n'

/**
 * What a lazy dialog shows while its chunk is on the way.
 *
 * The dialogs are split out of the entry bundle, so the very first press of
 * `Ctrl+Shift+P`, `Ctrl+,` or `Ctrl+Shift+T` waits for a module the reader has
 * not opened before. A `null` fallback meant that wait had no feedback at all:
 * the window looked like it had missed the key until the dialog appeared. A
 * small pill is drawn after a short delay so a warm press (the chunk is already
 * in memory, the dialog is on screen in a frame) never flashes it.
 */
export function OverlayLoading() {
  const t = useT()
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 120)
    return () => window.clearTimeout(timer)
  }, [])
  if (!visible) return null
  return (
    <div className="overlay-loading" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      <span>{t('Loading…')}</span>
    </div>
  )
}
