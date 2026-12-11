import { useEffect, useRef, useState } from 'react'
import { ShieldQuestion, X } from 'lucide-react'
import { useDialogFocus } from '../hooks/useDialogFocus'
import { useT } from '../lib/i18n'
import { errorTextOr } from '../lib/ipc-error'
import { useAppStore } from '../store/useAppStore'
import '../styles/project-edit.css'

/**
 * The trust question for a project that was just created.
 *
 * It is not part of the create form: the folder becomes a project first, and
 * only then is the reader asked whether that folder's own `.pi` code may run.
 * Closing the dialog (the head's close, Escape, the overlay, or "Use the
 * default") records no answer, so the project keeps following
 * Settings → Project safety.
 */
export function ProjectTrustDialog() {
  const prompt = useAppStore((state) => state.trustPrompt)
  const setWorkspaceTrust = useAppStore((state) => state.setWorkspaceTrust)
  const closeTrustPrompt = useAppStore((state) => state.closeTrustPrompt)
  const t = useT()
  const dialogRef = useRef<HTMLDivElement>(null)
  const [pending, setPending] = useState<boolean | 'default' | null>(null)
  const saving = pending !== null
  const [error, setError] = useState('')
  useEffect(() => {
    setPending(null)
    setError('')
  }, [prompt?.id])
  const requestClose = () => {
    if (!saving) closeTrustPrompt()
  }
  useDialogFocus(dialogRef, requestClose)
  if (!prompt) return null

  const choose = async (trust: boolean | undefined) => {
    if (saving) return
    setPending(trust === undefined ? 'default' : trust)
    setError('')
    try {
      await setWorkspaceTrust(prompt.id, trust)
    } catch (cause) {
      setError(errorTextOr(cause, 'Could not save workspace trust.'))
    } finally {
      setPending(null)
    }
  }

  return (
    <div className="modal-layer" onMouseDown={requestClose}>
      <div
        ref={dialogRef}
        className="modal modal--project-trust"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-trust-title"
        aria-describedby="project-trust-body"
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal__head">
          <h2 id="project-trust-title" className="modal__title">
            {t('Trust this workspace?')}
          </h2>
          <button
            type="button"
            className="icon-btn modal__close"
            aria-label={t('Close')}
            disabled={saving}
            onClick={requestClose}
          >
            <X size={15} />
          </button>
        </div>

        <div id="project-trust-body" className="project-trust__body">
          <div className="project-trust__project">
            <ShieldQuestion size={16} aria-hidden="true" />
            <span className="project-trust__name">{prompt.name}</span>
            <span className="project-trust__path" title={prompt.path}>
              {prompt.path}
            </span>
          </div>
          <p className="project-trust__hint">
            {t('Project-local extensions and settings in this folder can run code. Trust only folders you control.')}
          </p>
          <p className="project-trust__hint">
            {t('Applies the next time Pi starts in this project.')}
          </p>
          {error ? (
            <div className="memory-status" data-tone="error" role="alert">
              {t(error)}
            </div>
          ) : null}
        </div>

        <div className="modal__foot">
          <button
            type="button"
            className="btn"
            disabled={saving}
            aria-busy={pending === false || undefined}
            onClick={() => void choose(false)}
          >
            {pending === false ? t('Saving…') : t("Don't trust")}
          </button>
          <button
            type="button"
            className="btn"
            disabled={saving}
            aria-busy={pending === 'default' || undefined}
            onClick={() => void choose(undefined)}
          >
            {pending === 'default' ? t('Saving…') : t('Use the default')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={saving}
            aria-busy={pending === true || undefined}
            onClick={() => void choose(true)}
          >
            {pending === true ? t('Saving…') : t('Trust this workspace')}
          </button>
        </div>
      </div>
    </div>
  )
}
