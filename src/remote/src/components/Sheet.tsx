import { useEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'

interface SheetProps {
  kind: 'device' | 'install' | 'session-actions' | 'new-chat'
  title: string
  description?: string
  /** A write is in flight: Escape and the backdrop cannot dismiss the sheet. */
  locked?: boolean
  onClose: () => void
  children: ReactNode
}

/**
 * A bottom sheet, built on <dialog> so the platform owns modality, focus and
 * Escape. A phone is used one-handed; a sheet that rises from the bottom edge
 * keeps its controls under the thumb, and a centred modal does not.
 */
export function Sheet({ kind, title, description, locked, onClose, children }: SheetProps) {
  const ref = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (!dialog.open) dialog.showModal()
    return () => {
      if (dialog.open) dialog.close()
    }
  }, [])

  return (
    <dialog
      ref={ref}
      className="m-sheet"
      data-sheet={kind}
      data-dialog
      aria-label={title}
      onClose={onClose}
      // Escape closes a native <dialog> itself; while a save is running that
      // would unmount nothing (the store still says the sheet is open) and
      // leave the menu unopenable until navigation.
      onCancel={(event) => {
        if (locked) event.preventDefault()
      }}
      onClick={(event) => {
        // The backdrop is the dialog element itself; a tap outside the card
        // dismisses, a tap inside must not.
        if (event.target === ref.current) onClose()
      }}
    >
      <div className="m-sheet__card">
        <header className="m-sheet__head">
          <div>
            <h2>{title}</h2>
            {description ? <p>{description}</p> : null}
          </div>
          <button type="button" className="m-bar__icon" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </header>
        <div className="m-sheet__body">{children}</div>
      </div>
    </dialog>
  )
}
