import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import QRCode from 'qrcode'
import {
  Cloud,
  Copy,
  Globe2,
  RefreshCw,
  ShieldAlert,
  ShieldOff,
  Smartphone,
  Wifi
} from 'lucide-react'
import type { RemoteAccessAddressKind, RemoteAccessStatus } from '@shared/types'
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

type NetworkAction = 'port' | 'publicUrl' | 'tunnel'

const ADDRESS_KIND_KEY: Record<RemoteAccessAddressKind, string> = {
  lan: 'Same Wi-Fi',
  tailscale: 'Tailscale',
  tunnel: 'Public address'
}

export function RemoteAccessSettings() {
  const t = useT()
  const language = useAppStore((state) => state.settings.language)
  const showToast = useAppStore((state) => state.showToast)
  const [status, setStatus] = useState<RemoteAccessStatus>()
  const [qrCode, setQrCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [action, setAction] = useState<'pairing' | 'revoke' | null>(null)
  const [networkAction, setNetworkAction] = useState<NetworkAction | null>(null)
  const [networkError, setNetworkError] = useState('')
  const [pollError, setPollError] = useState('')
  const [actionError, setActionError] = useState('')
  const [pendingRevoke, setPendingRevoke] = useState<{ id: string; name: string } | null>(null)
  const [selectedUrl, setSelectedUrl] = useState('')
  const [portDraft, setPortDraft] = useState('')
  const [publicDraft, setPublicDraft] = useState('')
  const [portDirty, setPortDirty] = useState(false)
  const [publicDirty, setPublicDirty] = useState(false)
  const [portError, setPortError] = useState('')
  const [publicError, setPublicError] = useState('')
  const portErrorId = useId()
  const publicErrorId = useId()
  const pageRef = useRef<HTMLDivElement>(null)
  const switchRowRef = useRef<HTMLDivElement>(null)
  const copyUrlBtnRef = useRef<HTMLButtonElement>(null)
  const createPairingBtnRef = useRef<HTMLButtonElement>(null)
  const portRef = useRef<HTMLInputElement>(null)
  const publicRef = useRef<HTMLInputElement>(null)
  const pendingFocusRef = useRef<RemoteFocusIntent | null>(null)
  const statusGenRef = useRef(0)
  const inFlightMutationsRef = useRef(0)

  const refresh = useCallback(async () => {
    if (inFlightMutationsRef.current > 0) return
    const gen = statusGenRef.current
    try {
      const next = await window.pi.remote.status()
      if (inFlightMutationsRef.current > 0 || statusGenRef.current !== gen) return
      setStatus(next)
      setPollError('')
    } catch (cause) {
      if (inFlightMutationsRef.current > 0 || statusGenRef.current !== gen) return
      setPollError(errorTextOr(cause, t('Could not read remote access status')))
    }
  }, [t])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), 3000)
    return () => window.clearInterval(timer)
  }, [refresh])

  // The fields follow the saved values, but never under the reader's caret:
  // the page polls every three seconds, and a poll that rewrote a half-typed
  // address would be a field that fights its typist.
  useEffect(() => {
    if (!status) return
    if (!portDirty && !portError && document.activeElement !== portRef.current) {
      setPortDraft(status.requestedPort ? String(status.requestedPort) : '')
    }
    if (!publicDirty && !publicError && document.activeElement !== publicRef.current) {
      setPublicDraft(status.publicUrl ?? '')
    }
  }, [status, portDirty, portError, publicDirty, publicError])

  const addresses = useMemo(() => status?.addresses ?? [], [status])
  const selectedAddress = addresses.find((address) => address.url === selectedUrl) ?? addresses[0]
  const pairingUrls = status?.pairingUrls ?? []
  const pairingUrl = selectedAddress
    ? pairingUrls.find((entry) => entry.url.split('#')[0] === selectedAddress.url)?.url
    : pairingUrls[0]?.url

  useEffect(() => {
    if (addresses.length === 0) {
      if (selectedUrl) setSelectedUrl('')
      return
    }
    if (!addresses.some((address) => address.url === selectedUrl)) {
      const first = addresses[0]
      if (first) setSelectedUrl(first.url)
    }
  }, [addresses, selectedUrl])

  useEffect(() => {
    let cancelled = false
    if (!pairingUrl) {
      setQrCode('')
      return
    }
    void QRCode.toDataURL(pairingUrl, {
      width: 220,
      margin: 1,
      color: { dark: '#17181c', light: '#ffffff' }
    }).then((dataUrl) => {
      if (!cancelled) setQrCode(dataUrl)
    }).catch(() => {
      if (!cancelled) setQrCode('')
    })
    return () => { cancelled = true }
  }, [pairingUrl])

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
    statusGenRef.current += 1
    inFlightMutationsRef.current += 1
    setBusy(true)
    setActionError('')
    try {
      const next = await window.pi.remote.setEnabled(enabled)
      statusGenRef.current += 1
      setStatus(next)
      setPollError('')
    } catch (cause) {
      setActionError(errorTextOr(cause, t('Could not change remote access')))
    } finally {
      inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1)
      setBusy(false)
    }
  }

  const createPairing = async () => {
    pendingFocusRef.current = { kind: 'pairing' }
    statusGenRef.current += 1
    inFlightMutationsRef.current += 1
    setBusy(true)
    setAction('pairing')
    setActionError('')
    try {
      const next = await window.pi.remote.newPairing()
      statusGenRef.current += 1
      setStatus(next)
      setPollError('')
    } catch (cause) {
      setActionError(errorTextOr(cause, t('Could not create a pairing code')))
    } finally {
      inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1)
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
    statusGenRef.current += 1
    inFlightMutationsRef.current += 1
    setBusy(true)
    setAction('revoke')
    setActionError('')
    try {
      const next = await window.pi.remote.revokeDevice(target.id)
      statusGenRef.current += 1
      setStatus(next)
      setPollError('')
    } catch (cause) {
      setActionError(errorTextOr(cause, t('Could not remove the paired phone')))
    } finally {
      inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1)
      setBusy(false)
      setAction(null)
      setPendingRevoke(null)
    }
  }

  const copyAddress = async (url: string) => {
    if (!url) return
    setActionError('')
    try {
      await navigator.clipboard.writeText(url)
      showToast(t('Copied to clipboard'))
    } catch {
      setActionError(t('Could not copy the address'))
    }
  }

  const configure = async (kind: NetworkAction, options: { port?: number; publicUrl?: string; tunnel?: boolean }) => {
    if (networkAction) return
    statusGenRef.current += 1
    inFlightMutationsRef.current += 1
    setNetworkAction(kind)
    if (kind === 'port') setPortError('')
    else if (kind === 'publicUrl') setPublicError('')
    setNetworkError('')
    setActionError('')
    try {
      const next = await window.pi.remote.configure(options)
      statusGenRef.current += 1
      setStatus(next)
      if (kind === 'port') {
        setPortDraft(next.requestedPort ? String(next.requestedPort) : '')
        setPortDirty(false)
        setPortError('')
      } else if (kind === 'publicUrl') {
        setPublicDraft(next.publicUrl ?? '')
        setPublicDirty(false)
        setPublicError('')
      }
      setPollError('')
    } catch (cause) {
      const message = errorTextOr(cause, 'Could not change the remote address')
      if (kind === 'port') {
        setPortError(message)
        setPortDirty(true)
      } else if (kind === 'publicUrl') {
        setPublicError(message)
        setPublicDirty(true)
      } else {
        setNetworkError(message)
      }
    } finally {
      inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1)
      setNetworkAction(null)
    }
  }

  const commitPort = (): void => {
    if (!status) return
    if (networkAction) {
      // Another address write is in flight; committing now would race it. Say
      // so instead of dropping the edit silently while the field stays dirty.
      if (portDirty) setPortError('Wait for the current change to finish, then try again.')
      return
    }
    const raw = portDraft.trim()
    if (!raw) {
      setPortError('')
      if (status.requestedPort) {
        void configure('port', { port: 0 })
      } else {
        setPortDraft('')
        setPortDirty(false)
      }
      return
    }
    const value = Number(raw)
    if (!Number.isInteger(value) || value < 1024 || value > 65535) {
      setPortError('Enter a port between 1024 and 65535, or leave it empty for automatic.')
      setPortDirty(true)
      setNetworkError('')
      return
    }
    if (value === status.requestedPort) {
      setPortDraft(String(value))
      setPortError('')
      setPortDirty(false)
      return
    }
    void configure('port', { port: value })
  }

  const commitPublicUrl = (): void => {
    if (!status) return
    if (networkAction) {
      if (publicDirty) setPublicError('Wait for the current change to finish, then try again.')
      return
    }
    const value = publicDraft.trim()
    if (value === (status.publicUrl ?? '')) {
      setPublicDraft(value)
      setPublicError('')
      setPublicDirty(false)
      return
    }
    void configure('publicUrl', { publicUrl: value })
  }

  const displayError = actionError || status?.error || pollError
  // Pairing and revoke name themselves. Turning the server on or off is the
  // remaining busy state, and the switch stays on the old side until it returns.
  const enabling = busy && action === null
  const tunnelBusy = networkAction === 'tunnel'
  const tunnelRunning = status?.tunnel.state === 'running'
  const tunnelStarting = status?.tunnel.state === 'starting'
  const hasTailscale = addresses.some((address) => address.kind === 'tailscale')

  return (
    <div className="settings-page settings-page--compact remote-access-settings" ref={pageRef} tabIndex={-1}>
      <header className="settings-page-head">
        <p>
          {t('Connect a phone on the same Wi-Fi network, or reach this desktop from anywhere through Tailscale or a public tunnel.')}
        </p>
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
            action={status.pairingExpiresAt ? (
              <span className="remote-access-expiry">{t('Code expires in 3 minutes')}</span>
            ) : undefined}
          >
            {addresses.length > 0 ? (
              <div className="remote-access-addresses" aria-label={t('Addresses for this desktop')}>
                {addresses.map((address) => (
                  <div
                    className="remote-access-address-row"
                    key={address.url}
                    data-selected={address.url === selectedAddress?.url ? 'true' : undefined}
                  >
                    <button
                      type="button"
                      className="remote-access-address-pick"
                      aria-pressed={address.url === selectedAddress?.url}
                      onClick={() => setSelectedUrl(address.url)}
                    >
                      <span className="remote-access-address-kind">
                        {address.kind === 'tunnel'
                          ? <Globe2 size={13} aria-hidden="true" />
                          : address.kind === 'tailscale'
                            ? <Cloud size={13} aria-hidden="true" />
                            : <Wifi size={13} aria-hidden="true" />}
                        {t(ADDRESS_KIND_KEY[address.kind])}
                      </span>
                      <code>{address.url}</code>
                    </button>
                    <button
                      type="button"
                      className="btn btn--sm"
                      aria-label={`${t('Copy address')}: ${address.url}`}
                      onClick={() => void copyAddress(address.url)}
                    >
                      <Copy size={13} /> {t('Copy address')}
                    </button>
                  </div>
                ))}
                <p className="remote-access-addresses__hint">
                  {t('Pick the address the QR code opens. A public address works from any network; Wi-Fi is the fastest.')}
                </p>
              </div>
            ) : (
              <p className="remote-access-addresses__empty">
                {t('No address yet. Join Wi-Fi, sign in to Tailscale, or turn on the public tunnel below.')}
              </p>
            )}

            {!pairingUrl && status.pairingExpiresAt ? (
              <div className="remote-access-pairing__waiting">
                <span>{t('Waiting for an address to show the pairing code. This can take a few seconds while the tunnel starts.')}</span>
                <button
                  type="button"
                  className="btn btn--sm"
                  disabled={busy}
                  onClick={() => void createPairing()}
                >
                  <RefreshCw size={13} /> {t('Create a new code')}
                </button>
              </div>
            ) : pairingUrl ? (
              <div className="remote-access-pairing__content">
                {qrCode ? <img src={qrCode} width={176} height={176} alt={t('Phone pairing QR code')} /> : null}
                <div className="remote-access-pairing__info">
                  <strong>{t('Scan with your phone camera')}</strong>
                  <span>{t('Open the link in a mobile browser, then tap Connect.')}</span>
                  <small>{t('The QR code works once and expires after 3 minutes.')}</small>
                  <button
                    type="button"
                    className="btn btn--sm"
                    ref={copyUrlBtnRef}
                    disabled={!selectedAddress}
                    aria-label={selectedAddress ? `${t('Copy address')}: ${selectedAddress.url}` : t('Copy address')}
                    onClick={() => void copyAddress(selectedAddress?.url ?? '')}
                  >
                    <Copy size={13} /> {t('Copy address')}
                  </button>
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

          <SettingsGroup title={t('Beyond the local network')}>
            <div className="settings-item-row settings-item-row--agent">
              <div className="settings-item-row__info">
                <span className="settings-item-row__title">{t('Public tunnel (Cloudflare)')}</span>
                <span className="settings-item-row__desc">
                  {tunnelBusy
                    ? t('Updating…')
                    : tunnelStarting
                      ? t('Starting the tunnel…')
                      : tunnelRunning && status.tunnel.url
                        ? `${t('Tunnel running at')} ${status.tunnel.url}`
                        : status.tunnel.state === 'error'
                          ? t(status.tunnel.error ?? 'The public tunnel could not start.')
                          : t('Run a temporary HTTPS address that reaches this desktop from anywhere. Requires cloudflared.')}
                </span>
              </div>
              <Switch
                checked={status.tunnelEnabled}
                busy={tunnelBusy}
                disabled={busy || tunnelBusy}
                label={tunnelBusy ? `${t('Public tunnel (Cloudflare)')} · ${t('Updating…')}` : t('Public tunnel (Cloudflare)')}
                onChange={(value) => void configure('tunnel', { tunnel: value })}
              />
            </div>

            <div className="settings-item-row settings-item-row--agent">
              <div className="settings-item-row__info">
                <span className="settings-item-row__title">{t('Your own public address')}</span>
                <span className="settings-item-row__desc">
                  {t('If you run a tunnel yourself, paste its https address here. Requests to any other address are refused.')}
                </span>
                {publicError ? (
                  <p id={publicErrorId} className="remote-access-field-error" role="alert">
                    <ShieldAlert size={14} aria-hidden="true" /> {t(publicError)}
                  </p>
                ) : null}
              </div>
              <input
                className="input remote-access-input"
                ref={publicRef}
                value={publicDraft}
                placeholder="https://pi.example.com"
                spellCheck={false}
                aria-label={t('Your own public address')}
                aria-invalid={publicError ? true : undefined}
                aria-describedby={publicError ? publicErrorId : undefined}
                disabled={networkAction === 'publicUrl'}
                onChange={(event) => {
                  const value = event.target.value
                  setPublicDraft(value)
                  setPublicError('')
                  setPublicDirty(value.trim() !== (status.publicUrl ?? ''))
                }}
                onBlur={commitPublicUrl}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    event.currentTarget.blur()
                  }
                }}
              />
            </div>

            <div className="settings-item-row settings-item-row--agent">
              <div className="settings-item-row__info">
                <span className="settings-item-row__title">{t('Local port')}</span>
                <span className="settings-item-row__desc">
                  {t('A fixed port keeps the installed icon working after a restart. Empty means automatic.')}
                </span>
                {portError ? (
                  <p id={portErrorId} className="remote-access-field-error" role="alert">
                    <ShieldAlert size={14} aria-hidden="true" /> {t(portError)}
                  </p>
                ) : null}
              </div>
              <input
                className="input remote-access-input remote-access-input--port"
                ref={portRef}
                value={portDraft}
                placeholder={status.port ? `${t('Automatic')} (${status.port})` : t('Automatic')}
                inputMode="numeric"
                aria-label={t('Local port')}
                aria-invalid={portError ? true : undefined}
                aria-describedby={portError ? portErrorId : undefined}
                disabled={networkAction === 'port'}
                onChange={(event) => {
                  const value = event.target.value.replace(/[^\d]/g, '')
                  setPortDraft(value)
                  setPortError('')
                  const saved = status.requestedPort ? String(status.requestedPort) : ''
                  setPortDirty(value.trim() !== saved)
                }}
                onBlur={commitPort}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    event.currentTarget.blur()
                  }
                }}
              />
            </div>

            <p className="remote-access-note">
              {hasTailscale
                ? t('Tailscale is available. A phone signed in to the same tailnet can use its address from any network.')
                : t('Install Tailscale on both devices, or run a tunnel and paste its address above, to connect outside this Wi-Fi.')}
            </p>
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

      {networkError ? (
        <div className="remote-access-error" role="alert">
          <ShieldAlert size={15} aria-hidden="true" /> {t(networkError)}
        </div>
      ) : null}
      {displayError ? (
        <div className="remote-access-error" role="alert">
          <ShieldAlert size={15} aria-hidden="true" /> {t(displayError)}
        </div>
      ) : null}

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
