import { useEffect } from 'react'
import { useAppStore } from '../lib/store'

/** One line, auto-dismissed, never a modal: a phone toast interrupts reading. */
export function Toast() {
  const toast = useAppStore((state) => state.toast)
  const clearToast = useAppStore((state) => state.clearToast)

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => clearToast(), 3_200)
    return () => clearTimeout(timer)
  }, [toast, clearToast])

  if (!toast) return null
  return (
    <div className="m-toast" data-toast role="status">
      {toast}
    </div>
  )
}
