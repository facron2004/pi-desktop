import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { useDialogFocus } from '../../hooks/useDialogFocus'
import { useT } from '../../lib/i18n'
import { errorText } from '../../lib/ipc-error'
import { parseThemeJson, type ThemeImportPatch } from '../../lib/theme-import'

/**
 * The other half of the Appearance page's Export/Copy pair: a theme comes back
 * in as JSON, from the clipboard or from the file the export wrote.
 *
 * The dialog reads the text and checks its shape; the page owns the one settings
 * write, because a theme that lands and a dialog that stays open must not be two
 * different sources of truth. A file picker is offered beside the field — the
 * export writes a file, so importing one should not require opening it first.
 */
export function ThemeImportDialog({
  onCancel,
  onApply
}: {
  onCancel: () => void
  onApply: (patch: ThemeImportPatch) => Promise<boolean>
}) {
  const t = useT()
  const dialogRef = useRef<HTMLDivElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [applying, setApplying] = useState(false)
  const dismiss = () => {
    if (!applying) onCancel()
  }
  useDialogFocus(dialogRef, dismiss)

  const apply = async () => {
    if (applying) return
    const result = parseThemeJson(text)
    if (!result.ok) {
      setError(
        t(
          result.error === 'json'
            ? 'That theme file is not valid JSON.'
            : 'That text is not a Pi Desktop theme.'
        )
      )
      return
    }
    setError('')
    setApplying(true)
    const closed = await onApply(result.patch)
    // A successful apply closes the dialog; a failed write keeps the text on
    // screen so the reader can try again.
    if (!closed) setApplying(false)
  }

  const pickFile = async (file: File | undefined) => {
    if (!file) return
    setError('')
    try {
      setText(await file.text())
    } catch (failure) {
      setError(t(errorText(failure)))
    }
  }

  return createPortal(
    <div className="modal-layer" onMouseDown={dismiss}>
      <div
        ref={dialogRef}
        className="modal modal--narrow theme-import"
        role="dialog"
        aria-modal="true"
        aria-labelledby="theme-import-title"
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal__head">
          <h2 id="theme-import-title" className="modal__title">
            {t('Import theme')}
          </h2>
          <button
            className="icon-btn"
            type="button"
            onClick={dismiss}
            disabled={applying}
            aria-label={t('Close')}
            title={t('Close')}
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal__body">
          <p className="theme-import__hint">
            {t('Paste a theme JSON below, or choose a file exported from this app.')}
          </p>
          <textarea
            className="input theme-import__text"
            value={text}
            disabled={applying}
            placeholder={t('Paste a theme JSON here…')}
            aria-label={t('Theme JSON')}
            spellCheck={false}
            autoFocus
            onChange={(event) => {
              setText(event.target.value)
              setError('')
            }}
          />
          <div className="theme-import__actions">
            <button
              type="button"
              className="btn btn--sm"
              disabled={applying}
              onClick={() => fileRef.current?.click()}
            >
              {t('Choose a file…')}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".json,application/json"
              hidden
              onChange={(event) => {
                void pickFile(event.target.files?.[0])
                event.target.value = ''
              }}
            />
          </div>
          {error ? (
            <div className="theme-import__error" role="alert">
              {error}
            </div>
          ) : null}
        </div>

        <div className="modal__foot">
          <button type="button" className="btn" disabled={applying} onClick={dismiss}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={applying || !text.trim()}
            aria-busy={applying || undefined}
            onClick={() => void apply()}
          >
            {applying ? t('Applying…') : t('Apply')}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
