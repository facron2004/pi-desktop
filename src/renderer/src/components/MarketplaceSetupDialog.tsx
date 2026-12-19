import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, KeyRound, Loader2, Plug, X } from 'lucide-react'
import type { MarketplaceEntry } from '@shared/marketplace'
import { useDialogFocus } from '../hooks/useDialogFocus'
import { useT } from '../lib/i18n'
import { errorText } from '../lib/ipc-error'

/**
 * The finish step a shipped package declares.
 *
 * A package is not usable just because `pi install` succeeded: iFinD needs its
 * key in the CLI's credential store, and an MCP-backed package needs its server
 * in Pi's configuration. The dialog runs the manifest's own command — the
 * renderer never names one — and keeps the key out of the app's settings.
 */
export function MarketplaceSetupDialog({
  entry,
  onClose,
  onConfigured
}: {
  entry: MarketplaceEntry
  onClose: () => void
  onConfigured: (entry: MarketplaceEntry) => void
}) {
  const t = useT()
  const setup = entry.setup
  const dialogRef = useRef<HTMLDivElement>(null)
  const requestClose = () => {
    if (!busy) onClose()
  }
  useDialogFocus(dialogRef, requestClose)
  const [checking, setChecking] = useState(true)
  const [configured, setConfigured] = useState(false)
  const [detail, setDetail] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)
  const request = useRef(0)

  const check = useCallback(async () => {
    const seq = ++request.current
    setChecking(true)
    try {
      const status = await window.pi.marketplace.setupStatus(entry.id)
      if (seq !== request.current) return
      setConfigured(status.configured)
      setDetail(status.detail ?? '')
      setError('')
    } catch (cause) {
      if (seq !== request.current) return
      setError(errorText(cause))
    } finally {
      if (seq === request.current) setChecking(false)
    }
  }, [entry.id])

  useEffect(() => {
    void check()
    return () => {
      request.current += 1
    }
  }, [check])

  if (!setup) return null

  const run = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const result = await window.pi.marketplace.runSetup(
        entry.id,
        setup.kind === 'api-key' ? { apiKey } : {}
      )
      setConfigured(result.configured)
      if (result.ok) {
        setApiKey('')
        setDone(true)
        onConfigured(entry)
      } else {
        setError(result.output.trim() || 'That did not work. Try again.')
      }
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  const openHint = (url: string): void => {
    void window.pi.shell.openExternal(url).catch((cause: unknown) => setError(errorText(cause)))
  }

  const actionLabel = busy
    ? setup.kind === 'api-key'
      ? t('Saving…')
      : t('Connecting…')
    : configured
      ? setup.kind === 'api-key'
        ? t('Replace API key')
        : t('Reconnect')
      : setup.kind === 'api-key'
        ? t('Save API key')
        : t('Connect')

  return (
    <div className="modal-layer" onMouseDown={requestClose}>
      <div
        ref={dialogRef}
        className="modal modal--marketplace-setup"
        role="dialog"
        aria-modal="true"
        aria-labelledby="marketplace-setup-title"
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal__head">
          <div className="marketplace-setup__identity">
            <span className="marketplace-setup__mark" aria-hidden="true">
              {setup.kind === 'api-key' ? <KeyRound size={18} /> : <Plug size={18} />}
            </span>
            <div>
              <h2 id="marketplace-setup-title" className="modal__title">
                {t('Set up')} {entry.name}
              </h2>
              <p className="marketplace-setup__sub">
                {setup.kind === 'api-key' ? t('API key') : t('MCP connection')}
              </p>
            </div>
          </div>
          <button type="button" className="icon-btn modal__close" aria-label={t('Close')} disabled={busy} onClick={requestClose}>
            <X size={15} />
          </button>
        </div>

        <div className="modal__body marketplace-setup__body">
          {checking ? (
            <p className="marketplace-setup__note" role="status">
              <Loader2 size={12} className="spin" />
              {t('Checking…')}
            </p>
          ) : null}

          {!checking && setup.kind === 'api-key' ? (
            <>
              {configured && !done ? (
                <p className="marketplace-setup__ok">
                  <Check size={14} />
                  {t('An API key is already saved.')}
                </p>
              ) : null}
              {!configured && detail ? (
                <p className="marketplace-setup__note">{detail}</p>
              ) : null}
              {setup.hint ? (
                <p className="marketplace-setup__hint">
                  {setup.hint}
                  {setup.hintUrl ? (
                    <button
                      type="button"
                      className="btn btn--sm marketplace-setup__hint-link"
                      disabled={busy}
                      onClick={() => openHint(setup.hintUrl!)}
                    >
                      {t('Get an API key')}
                    </button>
                  ) : null}
                </p>
              ) : null}
              <label className="marketplace-setup__field">
                <span>{setup.keyLabel || t('API Key')}</span>
                <input
                  className="input"
                  type="password"
                  value={apiKey}
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  placeholder={t('Paste the API key')}
                  onChange={(event) => setApiKey(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' || busy || !apiKey.trim()) return
                    event.preventDefault()
                    void run()
                  }}
                />
              </label>
              <p className="marketplace-setup__note">
                {t('The key is saved by the package’s own CLI, not in Pi Desktop.')}
              </p>
            </>
          ) : null}

          {!checking && setup.kind === 'mcp' ? (
            <>
              <p className="marketplace-setup__hint">
                {setup.note || t('Connect this package to its MCP server.')}
              </p>
              <div className="marketplace-setup__server">
                <span>{setup.server.name}</span>
                <code>
                  {setup.server.command} {setup.server.args.join(' ')}
                </code>
              </div>
              {configured && !done ? (
                <p className="marketplace-setup__ok">
                  <Check size={14} />
                  {t('Added to Pi')}
                </p>
              ) : null}
            </>
          ) : null}

          {error ? (
            <p className="marketplace-setup__error" role="alert">
              {t(error)}
            </p>
          ) : null}

          {done ? (
            <p className="marketplace-setup__ok">
              <Check size={14} />
              {t('Done. Restart Pi Desktop to load it.')}
            </p>
          ) : null}
        </div>

        <div className="modal__foot">
          <button type="button" className="btn" disabled={busy} onClick={requestClose}>
            {done ? t('Close') : t('Cancel')}
          </button>
          {!done ? (
            <button
              type="button"
              className="btn btn--primary"
              disabled={checking || busy || (setup.kind === 'api-key' && !apiKey.trim())}
              aria-busy={busy || undefined}
              onClick={() => void run()}
            >
              {busy ? <Loader2 size={13} className="spin" /> : null}
              {actionLabel}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
