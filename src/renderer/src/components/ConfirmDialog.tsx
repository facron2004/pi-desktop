import { X } from 'lucide-react'
import { useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useDialogFocus } from '../hooks/useDialogFocus'
import { useT } from '../lib/i18n'

interface ConfirmDialogProps {
  className?: string
  title: string
  body: string
  /** A quiet second line, e.g. the version a notice is about. */
  detail?: string
  confirmLabel?: string | null
  confirmDisabled?: boolean
  /** The confirm control is in flight, not merely unavailable. */
  confirmBusy?: boolean
  children?: ReactNode
  /** `null` asks nothing: the dialog is then a single-button notice. */
  cancelLabel?: string | null
  tone?: 'danger' | 'default'
  onConfirm: () => void
  onCancel: () => void
}

/**
 * One question, asked over whatever is on screen.
 *
 * The layer is portalled to `body` instead of rendering where the caller sits.
 * A `position: fixed` child is laid out against the nearest ancestor that
 * creates a containing block — a transform, a filter, `will-change` — and
 * settings pages, panels and menus are exactly the places that grow one, so a
 * confirmation opened from inside the settings dialog used to be centred on
 * that card instead of the window. Portalling keeps every confirmation centred
 * on the window it is asking about.
 */
export function ConfirmDialog({
  className,
  title,
  body,
  detail,
  confirmLabel = 'Confirm',
  confirmDisabled,
  confirmBusy,
  children,
  cancelLabel = 'Cancel',
  tone = 'default',
  onConfirm,
  onCancel
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const t = useT()
  // A confirm that is already writing must not vanish: backdrop, Escape and
  // the close control all come through here.
  const dismiss = () => {
    if (confirmBusy) return
    onCancel()
  }
  useDialogFocus(dialogRef, dismiss)
  return createPortal(
    <div className="modal-layer" onMouseDown={dismiss}>
      <div
        ref={dialogRef}
        className={className ? `modal modal--narrow ${className}` : 'modal modal--narrow'}
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal__head">
          <h2 id="confirm-title" className="modal__title">{title}</h2>
          <button
            className="icon-btn"
            type="button"
            onClick={dismiss}
            disabled={confirmBusy || undefined}
            aria-label={t('Close')}
            title={t('Close')}
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal__body">
          <p className="confirm__body">{body}</p>
          {detail ? <p className="confirm__detail">{detail}</p> : null}
          {children}
        </div>

        <div className="modal__foot">
          {cancelLabel === null ? null : (
            <button type="button" className="btn" onClick={dismiss} disabled={confirmBusy || undefined}>
              {t(cancelLabel)}
            </button>
          )}
          {confirmLabel === null ? null : (
            <button
              type="button"
              className={tone === 'danger' ? 'btn btn--danger' : 'btn btn--primary'}
              disabled={Boolean(confirmDisabled || confirmBusy)}
              aria-busy={confirmBusy || undefined}
              onClick={onConfirm}
            >
              {t(confirmLabel)}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}
