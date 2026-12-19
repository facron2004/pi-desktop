import { useCallback, useEffect, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { Copy, RefreshCw, ShieldOff, Smartphone, Wifi } from 'lucide-react'
import type { RemoteAccessStatus } from '@shared/types'
import { REMOTE_ACCESS_WARNING, useT } from '../lib/i18n'
import { errorTextOr } from '../lib/ipc-error'
import { formatDefaultDateTime } from '../lib/intl'
import { useAppStore } from '../store/useAppStore'
import { ConfirmDialog } from './ConfirmDialog'
import { SettingsGroup } from './settings/SettingsShared'
import { Switch } from './Switch'
import '../styles/remote-access-settings.css'

type RemoteFocusIntent =
  | { kind: 'switch' }
  | { kind: 'pairing' }
  | { kind: 'revoke'; deletedId: string; afterIds: string[]; beforeIds: string[] }

export function RemoteAccessSettings() {
  const t = useT()
  const language = useAppStore((state) => state.settings.language)
  const showToast = useAppStore((state) => state.showToast)
  const [status, setStatus] = useState<RemoteAccessStatus>()
  const [qrCode, setQrCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [action, setAction] = useState<'pairing' | 'revoke' | null>(null)
  const [pollError, setPollError] = useState('')
  const [actionError, setActionError] = useState('')
  const [pendingRevoke, setPendingRevoke] = useState<{ id: string; name: string } | null>(null)
  const pageRef = useRef<HTMLDivElement>(null)
  const switchRowRef = useRef<HTMLDivElement>(null)
  const copyUrlBtnRef = useRef<HTMLButtonElement>(null)
  const createPairingBtnRef = useRef<HTMLButtonElement>(null)
  const pendingFocusRef = useRef<RemoteFocusIntent | null>(null)

  const refresh = useCallback(async () => {
    try {
      setStatus(await window.pi.remote.status())
      setPollError('')
    } catch (cause) {
      setPollError(errorTextOr(cause, t('Could not read remote access status')))
    }
  }, [t])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), 3000)
    return () => window.clearInterval(timer)
  }, [refresh])

  useEffect(() => {
    let cancelled = false
    if (!status?.pairingUrl) {
      setQrCode('')
      return
    }
    void QRCode.toDataURL(status.pairingUrl, {
      width: 220,
      margin: 1,
      color: { dark: '#17181c', light: '#ffffff' }
    }).then((dataUrl) => {
      if (!cancelled) setQrCode(dataUrl)
    }).catch(() => {
      if (!cancelled) setQrCode('')
    })
    return () => { cancelled = true }
  }, [status?.pairingUrl])

  useEffect(() => {
    if (busy || pendingRevoke || !status) return
    const pending = pendingFocusRef.current
    if (!pending) return
    pendingFocusRef.current = null

    const frame = window.requestAnimationFrame(() => {
      const active = document.activeElement
      if (
        active &&
        active !== document.body &&
        active !== document.documentElement &&
        active !== pageRef.current
      ) {
        return
      }
      const page = pageRef.current
      if (!page) return

      const switchTarget = (): HTMLElement | null => {
        const el = switchRowRef.current?.querySelector<HTMLButtonElement>('[role="switch"]')
        return el && !el.disabled ? el : null
      }

      let target: HTMLElement | null = null
      if (pending.kind === 'switch') {
        target = switchTarget()
      } else if (pending.kind === 'pairing') {
        if (createPairingBtnRef.current && !createPairingBtnRef.current.disabled) {
          target = createPairingBtnRef.current
        } else if (copyUrlBtnRef.current && !copyUrlBtnRef.current.disabled) {
          target = copyUrlBtnRef.current
        } else {
          target = switchTarget()
        }
      } else {
        const rows = Array.from(page.querySelectorAll<HTMLElement>('[data-device-id]'))
        const findRevokeBtn = (id: string): HTMLButtonElement | null => {
          const row = rows.find((el) => el.getAttribute('data-device-id') === id)
          const btn = row?.querySelector<HTMLButtonElement>('.remote-access-revoke')
          return btn && !btn.disabled ? btn : null
        }
        for (const id of [pending.deletedId, ...pending.afterIds, ...pending.beforeIds]) {
          target = findRevokeBtn(id)
          if (target) break
        }
        if (!target) {
          target = page.querySelector<HTMLButtonElement>('.remote-access-revoke:not(:disabled)')
        }
        if (!target) {
          if (copyUrlBtnRef.current && !copyUrlBtnRef.current.disabled) {
            target = copyUrlBtnRef.current
          } else if (createPairingBtnRef.current && !createPairingBtnRef.current.disabled) {
            target = createPairingBtnRef.current
          } else {
            target = switchTarget()
          }
        }
      }
      ;(target ?? page).focus()
    })

    return () => window.cancelAnimationFrame(frame)
  }, [busy, pendingRevoke, status])

  const setEnabled = async (enabled: boolean) => {
    pendingFocusRef.current = { kind: 'switch' }
    setBusy(true)
    setActionError('')
    try {
      const next = await window.pi.remote.setEnabled(enabled)
      setStatus(next)
      setPollError('')
    } catch (cause) {
      setActionError(errorTextOr(cause, t('Could not change remote access')))
    } finally {
      setBusy(false)
    }
  }

  const createPairing = async () => {
    pendingFocusRef.current = { kind: 'pairing' }
    setBusy(true)
    setAction('pairing')
    setActionError('')
    try {
      const next = await window.pi.remote.newPairing()
      setStatus(next)
      setPollError('')
    } catch (cause) {
      setActionError(errorTextOr(cause, t('Could not create a pairing code')))
    } finally {
      setBusy(false)
      setAction(null)
    }
  }

  const confirmRevoke = async () => {
    const target = pendingRevoke
    if (!target || action === 'revoke') return
    const ids = (status?.devices ?? []).map((device) => device.id)
    const index = ids.indexOf(target.id)
    pendingFocusRef.current = {
      kind: 'revoke',
      deletedId: target.id,
      afterIds: index >= 0 ? ids.slice(index + 1) : [],
      beforeIds: index > 0 ? ids.slice(0, index).reverse() : []
    }
    // The question stays up until the phone is actually removed. Closing it
    // first left every row disabled, with nothing saying which write was running.
    setBusy(true)
    setAction('revoke')
    setActionError('')
    try {
      setStatus(await window.pi.remote.revokeDevice(target.id))
      setPollError('')
    } catch (cause) {
      setActionError(errorTextOr(cause, t('Could not remove the paired phone')))
    } finally {
      setBusy(false)
      setAction(null)
      setPendingRevoke(null)
    }
  }

  const copyUrl = async () => {
    const url = status?.urls[0]
    if (!url) return
    setActionError('')
    try {
      await navigator.clipboard.writeText(url)
      showToast(t('Copied to clipboard'))
    } catch {
      setActionError(t('Could not copy the address'))
    }
  }

  const displayError = actionError || status?.error || pollError
  // Pairing and revoke name themselves. Turning the server on or off is the
  // remaining busy state, and the switch stays on the old side until it returns.
  const enabling = busy && action === null

  return (
    <div className="settings-page settings-page--compact remote-access-settings" ref={pageRef} tabIndex={-1}>
      <header className="settings-page-head">
        <p>{t('Connect a phone on the same Wi-Fi network to view conversations and send messages.')}</p>
      </header>

      <SettingsGroup title={t('Connection')}>
        <div className="settings-item-row settings-item-row--agent" ref={switchRowRef}>
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Enable remote access')}</span>
            <span className="settings-item-row__desc">
              {enabling
                ? t('Updating…')
                : t('The mobile page can browse registered projects and send messages to existing conversations.')}
            </span>
          </div>
          <Switch
            checked={status?.enabled === true}
            busy={enabling}
            disabled={busy || !status}
            label={enabling ? `${t('Enable remote access')} · ${t('Updating…')}` : t('Enable remote access')}
            onChange={(value) => void setEnabled(value)}
          />
        </div>
      </SettingsGroup>

      <div className="remote-access-warning">
        <Wifi size={16} />
        <p>{t(REMOTE_ACCESS_WARNING)}</p>
      </div>

      {status?.enabled ? (
        <>
          <SettingsGroup
            className="remote-access-pairing"
            title={t('Pair a phone')}
            action={status.pairingUrl ? (
              <span className="remote-access-expiry">{t('Code expires in 3 minutes')}</span>
            ) : undefined}
          >
            {status.pairingUrl ? (
              <div className="remote-access-pairing__content">
                {qrCode ? <img src={qrCode} width={176} height={176} alt={t('Phone pairing QR code')} /> : null}
                <div className="remote-access-pairing__info">
                  <strong>{t('Scan with your phone camera')}</strong>
                  <span>{t('Open the link in a mobile browser, then tap Connect.')}</span>
                  <div className="remote-access-address">
                    <code>{status.urls[0]}</code>
                    <button type="button" className="btn btn--sm" ref={copyUrlBtnRef} onClick={() => void copyUrl()}>
                      <Copy size={13} /> {t('Copy address')}
                    </button>
                  </div>
                  <small>{t('The QR code works once and expires after 3 minutes.')}</small>
                </div>
              </div>
            ) : (
              <div className="remote-access-new-pairing">
                <span>{t('No pairing code is active. Create one to connect another phone.')}</span>
                <button
                  type="button"
                  className="btn btn--sm"
                  ref={createPairingBtnRef}
                  disabled={busy}
                  aria-busy={action === 'pairing' || undefined}
                  onClick={() => void createPairing()}
                >
                  <RefreshCw size={13} className={action === 'pairing' ? 'spin' : undefined} />{' '}
                  {t(action === 'pairing' ? 'Creating…' : 'Create pairing QR code')}
                </button>
              </div>
            )}
          </SettingsGroup>

          <SettingsGroup title={t('Paired phones')}>
            {status.devices.map((device) => (
              <div className="settings-item-row settings-item-row--agent" key={device.id} data-device-id={device.id}>
                <div className="settings-item-row__info remote-access-device">
                  <Smartphone size={16} />
                  <span><strong>{device.name}</strong><small>{formatDefaultDateTime(new Date(device.pairedAt), language)}</small></span>
                </div>
                <button
                  type="button"
                  className="icon-btn remote-access-revoke"
                  aria-label={`${t('Remove paired phone')}: ${device.name}`}
                  aria-haspopup="dialog"
                  title={`${t('Remove paired phone')}: ${device.name}`}
                  disabled={busy}
                  onClick={() => setPendingRevoke({ id: device.id, name: device.name })}
                ><ShieldOff size={15} /></button>
              </div>
            ))}
            {!status.devices.length ? <p className="remote-access-empty">{t('No phones are paired.')}</p> : null}
          </SettingsGroup>
        </>
      ) : null}

      {displayError ? <div className="remote-access-error" role="alert">{t(displayError)}</div> : null}

      {pendingRevoke ? (
        <ConfirmDialog
          title={t('Remove paired phone?')}
          body={t('“{name}” will lose access immediately and will need a new pairing code to reconnect.').replace(
            '{name}',
            () => pendingRevoke.name
          )}
          confirmLabel={action === 'revoke' ? 'Removing…' : 'Remove'}
          confirmBusy={action === 'revoke'}
          tone="danger"
          onConfirm={() => void confirmRevoke()}
          onCancel={() => {
            if (action === 'revoke') return
            pendingFocusRef.current = null
            setPendingRevoke(null)
          }}
        />
      ) : null}
    </div>
  )
}
