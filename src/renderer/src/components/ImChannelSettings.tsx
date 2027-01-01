import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, MessageCircle, Plus, RefreshCw } from 'lucide-react'
import QRCode from 'qrcode'
import type {
  ImChannelConfig,
  ImChannelKind,
  ImChannelStatus,
  SessionMeta,
  Workspace
} from '@shared/types'
import { useAppStore } from '../store/useAppStore'
import { useT } from '../lib/i18n'
import { errorTextOr } from '../lib/ipc-error'
import { SettingsSelect } from './settings/SettingsShared'
import { ImChannelLogo } from './ImChannelLogo'
import { handleListboxTriggerKeyDown, Popover } from './Popover'
import { Switch } from './Switch'
import '../styles/remote-access-settings.css'

/** The value a binding uses when the bot starts a conversation on its own. */
const AUTO_SESSION = ''

const KIND_SHORT = {
  wechat: 'WeChat',
  feishu: 'Feishu',
  wecom: 'WeCom'
} as const

function kindName(kind: ImChannelKind, t: (text: string) => string): string {
  return t(kind === 'wechat' ? 'WeChat bot' : kind === 'feishu' ? 'Feishu bot' : 'WeCom bot')
}

/** Feishu login phase; falls back for a status written before QR creation existed. */
function feishuLoginOf(status: ImChannelStatus): 'offline' | 'scanning' | 'online' {
  const feishu = status.feishu
  if (!feishu) return 'offline'
  if (feishu.login) return feishu.login
  return feishu.appId && feishu.appSecretSet ? 'online' : 'offline'
}

/** One bot's connection line: the WeChat and Feishu QR flows own the word before they are bound. */
function stateOf(status: ImChannelStatus): 'online' | 'scanning' | 'verify' | 'error' | 'off' {
  if (!status.enabled) return 'off'
  if (status.state === 'error') return 'error'
  if (status.kind === 'wechat' && status.wechat) {
    if (status.wechat.login === 'online') return 'online'
    if (status.wechat.login === 'verify') return 'verify'
    if (status.wechat.login === 'scanning') return 'scanning'
    return 'off'
  }
  if (status.kind === 'feishu' && status.feishu) {
    return feishuLoginOf(status) === 'online' && status.state === 'connected' ? 'online' : 'scanning'
  }
  return status.state === 'connected' ? 'online' : 'scanning'
}

function stateLabel(status: ImChannelStatus, t: (text: string) => string): string {
  switch (stateOf(status)) {
    case 'off': return t('Not bound')
    case 'online': return t('Connected')
    case 'scanning': return t('Connecting')
    case 'verify': return t('Verification needed')
    case 'error': return t('Connection error')
  }
}

/** Build a full config from a status; an empty secret means "keep the stored one". */
function configOf(
  status: ImChannelStatus,
  patch: {
    enabled?: boolean
    workspaceId?: string
    sessionId?: string
    allowedChatIds?: string[]
  } = {}
): ImChannelConfig {
  const binding = {
    workspaceId: patch.workspaceId ?? status.binding.workspaceId,
    sessionId: patch.sessionId ?? status.binding.sessionId
  }
  const base = { id: status.id, kind: status.kind, enabled: patch.enabled ?? status.enabled, binding }
  if (status.kind === 'feishu') {
    return {
      ...base,
      feishu: {
        appId: status.feishu?.appId ?? '',
        appSecret: '',
        ...(status.feishu?.domain ? { domain: status.feishu.domain } : {}),
        allowedChatIds: patch.allowedChatIds ?? status.feishu?.allowedChatIds ?? []
      }
    }
  }
  if (status.kind === 'wecom') {
    return {
      ...base,
      wecom: {
        botId: status.wecom?.botId ?? '',
        botSecret: '',
        allowedChatIds: patch.allowedChatIds ?? status.wecom?.allowedChatIds ?? []
      }
    }
  }
  return {
    ...base,
    wechat: { allowedChatIds: patch.allowedChatIds ?? status.wechat?.allowedChatIds ?? [] }
  }
}

function allowedIdsOf(status: ImChannelStatus): string[] {
  if (status.kind === 'wechat') return status.wechat?.allowedChatIds ?? []
  if (status.kind === 'wecom') return status.wecom?.allowedChatIds ?? []
  return status.feishu?.allowedChatIds ?? []
}

/**
 * The IM bots page: the list of bots on the left, one bot's binding on the right.
 *
 * Binding a bot is a scan, not a form. A bot is created before it knows where it
 * works — the WeChat channel opens its QR login the moment it is created — and
 * the project and conversation rows in the detail card are what place it. A bot
 * with a project but no conversation starts one with its first message, so the
 * reader never has to leave the chat app to create the thing they are about to
 * use.
 */
export function ImChannelSettings() {
  const t = useT()
  const workspaces = useAppStore((state) => state.settings.workspaces)
  const storeSessions = useAppStore((state) => state.sessions)
  const [channels, setChannels] = useState<ImChannelStatus[]>([])
  const [loaded, setLoaded] = useState(false)
  const [selectedId, setSelectedId] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [savingBindingId, setSavingBindingId] = useState('')
  const [togglingId, setTogglingId] = useState('')
  const [removingId, setRemovingId] = useState('')
  const [confirmRemove, setConfirmRemove] = useState('')
  const [testingId, setTestingId] = useState('')
  const [testResult, setTestResult] = useState<Record<string, { ok: boolean; text: string }>>({})
  const [refreshingQr, setRefreshingQr] = useState(false)
  const [loggingOut, setLoggingOut] = useState(false)
  const [confirmRebind, setConfirmRebind] = useState(false)
  const [verifyCode, setVerifyCode] = useState('')
  const [sendingCode, setSendingCode] = useState(false)
  const [qrImages, setQrImages] = useState<Record<string, string>>({})
  const [createKind, setCreateKind] = useState<'wecom' | null>(null)
  const [createForm, setCreateForm] = useState({ botId: '', botSecret: '' })
  const [sessionsByWorkspace, setSessionsByWorkspace] = useState<Record<string, SessionMeta[]>>({})
  const [allowedIdsDraft, setAllowedIdsDraft] = useState<Record<string, string>>({})
  const requestedSessions = useRef(new Set<string>())

  const refresh = useCallback(async () => {
    try {
      setChannels(await window.pi.imChannels.status())
      setError('')
    } catch (cause) {
      setError(errorTextOr(cause, t('Could not read IM channel status')))
    } finally {
      setLoaded(true)
    }
  }, [t])

  useEffect(() => {
    void refresh()
    return window.pi.imChannels.onChanged((next) => {
      setChannels(next)
      setLoaded(true)
    })
  }, [refresh])

  // The detail card shows one bot; a deleted or newly created bot moves it.
  useEffect(() => {
    if (!channels.length) {
      setSelectedId('')
      return
    }
    if (!channels.some((channel) => channel.id === selectedId)) setSelectedId(channels[0].id)
  }, [channels, selectedId])

  const selected = useMemo(
    () => channels.find((channel) => channel.id === selectedId),
    [channels, selectedId]
  )

  const workspacePath = useCallback(
    (id: string) => workspaces.find((workspace) => workspace.id === id)?.path,
    [workspaces]
  )

  // The QR login hands the renderer the payload that belongs *inside* the code
  // (an https mini-program link, or a Feishu app-creation URL), not a picture:
  // encode it here. A value that already is a picture is drawn as one.
  useEffect(() => {
    let cancelled = false
    for (const channel of channels) {
      const payload = channel.wechat?.qrDataUrl ?? channel.feishu?.qrDataUrl
      if (!payload) {
        setQrImages((current) => {
          if (!(channel.id in current)) return current
          const { [channel.id]: _drop, ...rest } = current
          return rest
        })
        continue
      }
      if (/^data:image\//i.test(payload)) {
        setQrImages((current) => (current[channel.id] === payload ? current : { ...current, [channel.id]: payload }))
        continue
      }
      void QRCode.toDataURL(payload, { width: 480, margin: 1, errorCorrectionLevel: 'M' })
        .then((url) => {
          if (!cancelled) setQrImages((current) => ({ ...current, [channel.id]: url }))
        })
        .catch(() => {})
    }
    return () => { cancelled = true }
  }, [channels])

  const loadSessions = useCallback((path: string) => {
    if (requestedSessions.current.has(path)) return
    requestedSessions.current.add(path)
    void window.pi.sessions.list(path).then((answer) => {
      const rows = Array.isArray(answer) ? answer : answer.changed
      setSessionsByWorkspace((current) => ({ ...current, [path]: rows }))
    }).catch(() => {
      requestedSessions.current.delete(path)
    })
  }, [])

  // Every bound project's conversations are listed once, so the bot rows and the
  // conversation picker can name a conversation they only store an id for.
  useEffect(() => {
    for (const channel of channels) {
      const path = workspacePath(channel.binding.workspaceId)
      if (path) loadSessions(path)
    }
    if (selected) {
      const path = workspacePath(selected.binding.workspaceId)
      if (path) loadSessions(path)
    }
  }, [channels, selected, workspacePath, loadSessions])

  const workspaceName = (id: string): string =>
    workspaces.find((workspace: Workspace) => workspace.id === id)?.name ?? ''

  const conversationName = useCallback(
    (channel: ImChannelStatus): string => {
      if (!channel.binding.sessionId) return ''
      const pools = [
        sessionsByWorkspace[workspacePath(channel.binding.workspaceId) ?? ''],
        storeSessions
      ]
      for (const pool of pools) {
        const hit = pool?.find((session) => session.id === channel.binding.sessionId)
        if (hit) return hit.name || hit.preview || hit.id
      }
      return channel.binding.sessionId
    },
    [sessionsByWorkspace, storeSessions, workspacePath]
  )

  const persist = async (
    status: ImChannelStatus,
    patch: Parameters<typeof configOf>[1] = {}
  ): Promise<ImChannelStatus[] | null> => {
    if (busy) return null
    setBusy(true)
    setSavingBindingId(status.id)
    setError('')
    try {
      const next = await window.pi.imChannels.save(configOf(status, patch))
      setChannels(next)
      return next
    } catch (cause) {
      setError(errorTextOr(cause, t('Could not save the channel')))
      return null
    } finally {
      setBusy(false)
      setSavingBindingId('')
    }
  }

  const setEnabled = async (status: ImChannelStatus, enabled: boolean) => {
    if (busy) return
    setBusy(true)
    setTogglingId(status.id)
    setError('')
    try {
      setChannels(await window.pi.imChannels.save(configOf(status, { enabled })))
    } catch (cause) {
      setError(errorTextOr(cause, t('Could not change the channel')))
    } finally {
      setBusy(false)
      setTogglingId('')
    }
  }

  const removeChannel = async (id: string) => {
    if (removingId) return
    setRemovingId(id)
    setError('')
    try {
      setChannels(await window.pi.imChannels.remove(id))
      setConfirmRemove('')
    } catch (cause) {
      setError(errorTextOr(cause, t('Could not remove the channel')))
    } finally {
      setRemovingId('')
    }
  }

  const runTest = async (id: string) => {
    if (testingId === id) return
    setTestingId(id)
    try {
      const result = await window.pi.imChannels.test(id)
      setTestResult((current) => ({
        ...current,
        [id]: { ok: result.ok, text: result.ok ? t('Connection is working') : t(result.error ?? 'Connection failed') }
      }))
    } catch (cause) {
      setTestResult((current) => ({
        ...current,
        [id]: { ok: false, text: t(errorTextOr(cause, 'Connection failed')) }
      }))
    } finally {
      setTestingId((current) => (current === id ? '' : current))
    }
  }

  const refreshQr = async () => {
    if (!selected || refreshingQr) return
    const id = selected.id
    const kind = selected.kind
    setRefreshingQr(true)
    setError('')
    try {
      const next = kind === 'feishu'
        ? await window.pi.imChannels.feishuRefreshQr(id)
        : await window.pi.imChannels.wechatLogout(id)
      setQrImages((current) => {
        if (!(id in current)) return current
        const { [id]: _drop, ...rest } = current
        return rest
      })
      setChannels(next)
    } catch (cause) {
      setError(errorTextOr(cause, t('Could not refresh the QR code')))
    } finally {
      setRefreshingQr(false)
    }
  }

  const openFeishuConsole = async (status: ImChannelStatus) => {
    const appId = status.feishu?.appId ?? ''
    const base = status.feishu?.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'
    const url = appId ? `${base}/app/${encodeURIComponent(appId)}/version` : `${base}/app`
    try {
      await window.pi.shell.openExternal(url)
    } catch (cause) {
      setError(errorTextOr(cause, t('Could not open the developer console')))
    }
  }

  const rebindWechat = async () => {
    if (!selected || refreshingQr) return
    setRefreshingQr(true)
    setError('')
    setConfirmRebind(false)
    try {
      setChannels(await window.pi.imChannels.wechatLogout(selected.id))
    } catch (cause) {
      setError(errorTextOr(cause, t('Could not log out')))
    } finally {
      setRefreshingQr(false)
    }
  }

  const logoutWechat = async () => {
    if (!selected || loggingOut) return
    setLoggingOut(true)
    setError('')
    try {
      setChannels(await window.pi.imChannels.wechatLogout(selected.id))
    } catch (cause) {
      setError(errorTextOr(cause, t('Could not log out')))
    } finally {
      setLoggingOut(false)
    }
  }

  const submitVerifyCode = async () => {
    if (!selected || !verifyCode.trim() || sendingCode) return
    setSendingCode(true)
    setError('')
    try {
      setChannels(await window.pi.imChannels.wechatLoginCode(selected.id, verifyCode.trim()))
      setVerifyCode('')
    } catch (cause) {
      setError(errorTextOr(cause, t('Could not send the code')))
    } finally {
      setSendingCode(false)
    }
  }

  const chooseProject = async (status: ImChannelStatus, workspaceId: string) => {
    // The conversation belonged to the old project; a new project starts one
    // with the first message rather than carrying a stale id into it.
    const next = await persist(status, { workspaceId, sessionId: AUTO_SESSION })
    if (next) {
      const saved = next.find((channel) => channel.id === status.id)
      if (saved) setSelectedId(saved.id)
    }
  }

  const chooseConversation = async (status: ImChannelStatus, sessionId: string) => {
    await persist(status, { sessionId })
  }

  const createBot = async (kind: ImChannelKind) => {
    setError('')
    if (kind === 'wecom') {
      setCreateKind('wecom')
      setCreateForm({ botId: '', botSecret: '' })
      return
    }
    setCreateKind(null)
    // WeChat and Feishu are both bound by scanning: create the waiting channel
    // at once so its QR flow starts while the reader is looking at it.
    setBusy(true)
    try {
      const before = new Set(channels.map((channel) => channel.id))
      const next = await window.pi.imChannels.save(
        kind === 'wechat'
          ? {
              id: '',
              kind: 'wechat',
              enabled: true,
              binding: { workspaceId: '', sessionId: '' },
              wechat: { allowedChatIds: [] }
            }
          : {
              id: '',
              kind: 'feishu',
              enabled: true,
              binding: { workspaceId: '', sessionId: '' },
              feishu: { appId: '', appSecret: '', allowedChatIds: [] }
            }
      )
      setChannels(next)
      const created = next.find((channel) => channel.kind === kind && !before.has(channel.id))
      if (created) setSelectedId(created.id)
    } catch (cause) {
      setError(errorTextOr(cause, t('Could not save the channel')))
    } finally {
      setBusy(false)
    }
  }

  const submitCreate = async () => {
    if (createKind !== 'wecom') return
    setBusy(true)
    setError('')
    try {
      const before = new Set(channels.map((channel) => channel.id))
      const next = await window.pi.imChannels.save({
        id: '',
        kind: 'wecom',
        enabled: true,
        binding: { workspaceId: '', sessionId: '' },
        wecom: { botId: createForm.botId.trim(), botSecret: createForm.botSecret.trim(), allowedChatIds: [] }
      })
      setChannels(next)
      const created = next.find((channel) => channel.kind === 'wecom' && !before.has(channel.id))
      if (created) setSelectedId(created.id)
      setCreateKind(null)
    } catch (cause) {
      setError(errorTextOr(cause, t('Could not save the channel')))
    } finally {
      setBusy(false)
    }
  }

  const saveCredentials = async (
    status: ImChannelStatus,
    values: { appId?: string; appSecret?: string; botId?: string; botSecret?: string }
  ): Promise<boolean> => {
    if (busy) return false
    setBusy(true)
    setError('')
    try {
      const config = configOf(status)
      const next = await window.pi.imChannels.save(
        status.kind === 'feishu'
          ? { ...config, feishu: { ...config.feishu!, appId: values.appId?.trim() ?? config.feishu!.appId, appSecret: values.appSecret?.trim() ?? '' } }
          : { ...config, wecom: { ...config.wecom!, botId: values.botId?.trim() ?? config.wecom!.botId, botSecret: values.botSecret?.trim() ?? '' } }
      )
      setChannels(next)
      return true
    } catch (cause) {
      setError(errorTextOr(cause, t('Could not save the channel')))
      return false
    } finally {
      setBusy(false)
    }
  }

  const saveAllowedIds = async (status: ImChannelStatus) => {
    const raw = allowedIdsDraft[status.id] ?? allowedIdsOf(status).join('\n')
    await persist(status, {
      allowedChatIds: raw.split('\n').map((id) => id.trim()).filter(Boolean)
    })
  }

  const conversations = useMemo(() => {
    if (!selected) return []
    const path = workspacePath(selected.binding.workspaceId)
    const rows = path ? sessionsByWorkspace[path] ?? [] : []
    return rows
  }, [selected, sessionsByWorkspace, workspacePath])

  const projectOptions = useMemo(() => {
    const options = workspaces.map((workspace: Workspace) => ({ value: workspace.id, label: workspace.name }))
    if (selected?.binding.workspaceId && !workspaces.some((workspace) => workspace.id === selected.binding.workspaceId)) {
      options.unshift({ value: selected.binding.workspaceId, label: t('Project removed') })
    }
    return options
  }, [workspaces, selected, t])

  const conversationOptions = useMemo(() => {
    if (!selected) return []
    const options = conversations.map((session) => ({
      value: session.id,
      label: session.name || session.preview || session.id
    }))
    if (selected.binding.sessionId && !conversations.some((session) => session.id === selected.binding.sessionId)) {
      options.unshift({ value: selected.binding.sessionId, label: conversationName(selected) || selected.binding.sessionId })
    }
    return options
  }, [selected, conversations, conversationName])

  const createTitle = t('Add WeCom channel')

  const testLine = selected ? testResult[selected.id] : undefined

  return (
    <div className="settings-page settings-page--im remote-access-settings">
      <header className="settings-page-head">
        <p>{t('Scan a QR code or paste app credentials, then choose the project and conversation each bot works in.')}</p>
      </header>

      <div className="im-bots">
        <aside className="im-bots__list" aria-label={t('Bots')}>
          <div className="im-bots__rows">
            {channels.map((channel) => (
              <button
                key={channel.id}
                type="button"
                className="im-bot-row-button"
                data-state={stateOf(channel)}
                data-selected={selected?.id === channel.id || undefined}
                aria-current={selected?.id === channel.id ? 'true' : undefined}
                onClick={() => {
                  setCreateKind(null)
                  setSelectedId(channel.id)
                  setConfirmRemove('')
                  setConfirmRebind(false)
                  setVerifyCode('')
                  setError('')
                }}
              >
                <span className="im-bot-row-button__dot" data-state={stateOf(channel)} aria-hidden="true" />
                <span className="im-bot-row-button__glyph" data-kind={channel.kind} aria-hidden="true">
                  <ImChannelLogo kind={channel.kind} size={16} />
                </span>
                <span className="im-bot-row-button__text">
                  <strong>{kindName(channel.kind, t)}</strong>
                  <small>
                    {channel.binding.workspaceId
                      ? [workspaceName(channel.binding.workspaceId), conversationName(channel)].filter(Boolean).join(' · ')
                      : t('Not bound')}
                    {' · '}
                    {stateLabel(channel, t)}
                  </small>
                </span>
              </button>
            ))}
            {!channels.length && !loaded ? (
              <p className="im-bots__empty" role="status">{t('Loading…')}</p>
            ) : null}
            {!channels.length && loaded && !error ? (
              <p className="im-bots__empty">{t('No IM bots yet')}</p>
            ) : null}
          </div>

          <div className="im-bots__create">
            <Popover
              align="left"
              width={212}
              renderTrigger={({ open, toggle }) => (
                <button
                  type="button"
                  className="im-bots__create-trigger"
                  aria-expanded={open}
                  aria-haspopup="menu"
                  disabled={busy || channels.length >= 4}
                  onClick={() => { if (!busy && channels.length < 4) toggle() }}
                  onKeyDown={(event) => {
                    if (busy || channels.length >= 4) return
                    if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
                      handleListboxTriggerKeyDown(event, open, toggle)
                    }
                  }}
                >
                  <Plus size={14} /> {t('Create IM Bot')}
                </button>
              )}
            >
              {(close) => (
                <div role="menu" aria-label={t('Create IM Bot')}>
                  <button
                    type="button"
                    role="menuitem"
                    className="popover__item"
                    onClick={() => {
                      close()
                      void createBot('wechat')
                    }}
                  >
                    <span className="im-bots__menu-glyph" data-kind="wechat" aria-hidden="true">
                      <ImChannelLogo kind="wechat" size={12} />
                    </span>
                    <span className="popover__item-text">{t('Add WeChat channel')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="popover__item"
                    onClick={() => {
                      close()
                      void createBot('feishu')
                    }}
                  >
                    <span className="im-bots__menu-glyph" data-kind="feishu" aria-hidden="true">
                      <ImChannelLogo kind="feishu" size={12} />
                    </span>
                    <span className="popover__item-text">{t('Add Feishu channel')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="popover__item"
                    onClick={() => {
                      close()
                      void createBot('wecom')
                    }}
                  >
                    <span className="im-bots__menu-glyph" data-kind="wecom" aria-hidden="true">
                      <ImChannelLogo kind="wecom" size={12} />
                    </span>
                    <span className="popover__item-text">{t('Add WeCom channel')}</span>
                  </button>
                </div>
              )}
            </Popover>
            {channels.length >= 4 ? <small className="im-bots__limit">{t('Up to four bots.')}</small> : null}
          </div>
        </aside>

        <section className="im-bots__detail">
          {createKind ? (
            <div className="im-bot-card">
              <header className="im-bot-card__head">
                <div className="im-bot-card__identity">
                  <span className="im-bot-row-button__glyph" data-kind={createKind} aria-hidden="true">
                    <ImChannelLogo kind={createKind} size={18} />
                  </span>
                  <div>
                    <strong>{createTitle}</strong>
                    <small>{t('Paste the credentials, then bind the project it works in.')}</small>
                  </div>
                </div>
              </header>
              <div className="im-bot-section">
                <label className="im-bot-field">
                  <span className="im-bot-row__title">{t('Bot ID')}</span>
                  <input className="input" value={createForm.botId} onChange={(event) => setCreateForm({ ...createForm, botId: event.target.value })} />
                </label>
                <label className="im-bot-field">
                  <span className="im-bot-row__title">{t('Bot secret')}</span>
                  <input className="input" type="password" value={createForm.botSecret} onChange={(event) => setCreateForm({ ...createForm, botSecret: event.target.value })} />
                </label>
                <p className="im-bot-hint">
                  {t('Create an AI bot (智能机器人) with receive-and-reply mode on the WeCom admin console, choose long-connection mode, and paste its Bot ID and secret. The bot keeps the chat: one socket to WeCom, no public URL, and replies arrive as Markdown in the same bubble the question was asked in. Allowed chat IDs are the group chatid or the member userid.')}
                </p>
                <div className="im-bot-section__actions">
                  <button
                    type="button"
                    className="btn btn--primary btn--sm"
                    disabled={busy || !(createForm.botId.trim() && createForm.botSecret.trim())}
                    onClick={() => void submitCreate()}
                  >
                    {busy ? t('Saving…') : t('Save')}
                  </button>
                  <button type="button" className="btn btn--sm" disabled={busy} onClick={() => setCreateKind(null)}>
                    {t('Cancel')}
                  </button>
                </div>
              </div>
            </div>
          ) : selected ? (
            <div className="im-bot-card">
              <header className="im-bot-card__head">
                <div className="im-bot-card__identity">
                  <span className="im-bot-row-button__glyph" data-kind={selected.kind} aria-hidden="true">
                    <ImChannelLogo kind={selected.kind} size={18} />
                  </span>
                  <div>
                    <strong>{kindName(selected.kind, t)}</strong>
                    <small className="im-bot-card__status" data-state={stateOf(selected)}>
                      <span className="im-bot-row-button__dot" data-state={stateOf(selected)} aria-hidden="true" />
                      {t(KIND_SHORT[selected.kind])} · {stateLabel(selected, t)}
                    </small>
                  </div>
                </div>
                <div className="im-bot-card__actions">
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={
                      busy ||
                      testingId === selected.id ||
                      !selected.enabled ||
                      (selected.kind === 'feishu' && feishuLoginOf(selected) !== 'online')
                    }
                    onClick={() => void runTest(selected.id)}
                  >
                    {testingId === selected.id ? t('Testing…') : t('Test connection')}
                  </button>
                </div>
              </header>
              {selected.error ? (
                <p className="im-bot-test" data-tone="error" role="alert">{t(selected.error)}</p>
              ) : null}
              {testLine ? (
                <p className="im-bot-test" data-tone={testLine.ok ? 'ok' : 'error'} role={testLine.ok ? 'status' : 'alert'}>{testLine.text}</p>
              ) : null}

              <section className="im-bot-section im-bot-section--bind">
                <header className="im-bot-section__head">
                  <div>
                    <span className="im-bot-row__title">{t('Binding')}</span>
                    <span className="im-bot-row__desc">
                      {selected.kind === 'wecom' || (selected.kind === 'feishu' && feishuLoginOf(selected) === 'online')
                        ? t('The bot is connected with its app credentials')
                        : t('Scan the QR code to bind the bot')}
                    </span>
                  </div>
                  {selected.kind === 'wechat' ? (
                    (() => {
                      const login = selected.wechat?.login ?? 'offline'
                      if (login === 'online') {
                        return confirmRebind ? (
                          <span className="im-bot-section__actions">
                            <button type="button" className="btn btn--sm btn--danger" disabled={refreshingQr} onClick={() => void rebindWechat()}>
                              {refreshingQr ? t('Refreshing…') : t('Confirm rebind')}
                            </button>
                            <button type="button" className="btn btn--sm" disabled={refreshingQr} onClick={() => setConfirmRebind(false)}>
                              {t('Cancel')}
                            </button>
                          </span>
                        ) : (
                          <span className="im-bot-section__actions">
                            <button
                              type="button"
                              className="btn btn--sm"
                              disabled={loggingOut}
                              onClick={() => void logoutWechat()}
                            >
                              {loggingOut ? t('Logging out…') : t('Log out')}
                            </button>
                            <button
                              type="button"
                              className="btn btn--sm"
                              disabled={refreshingQr}
                              onClick={() => setConfirmRebind(true)}
                            >
                              {t('Rebind')}
                            </button>
                          </span>
                        )
                      }
                      return (
                        <button
                          type="button"
                          className="btn btn--sm"
                          disabled={refreshingQr || !selected.enabled}
                          onClick={() => void refreshQr()}
                        >
                          <RefreshCw size={13} className={refreshingQr ? 'spin' : undefined} /> {t('Refresh QR code')}
                        </button>
                      )
                    })()
                  ) : selected.kind === 'feishu' ? (
                    feishuLoginOf(selected) === 'online' ? (
                      <button
                        type="button"
                        className="btn btn--sm"
                        onClick={() => void openFeishuConsole(selected)}
                      >
                        {t('Open developer console')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn--sm"
                        disabled={refreshingQr || !selected.enabled}
                        onClick={() => void refreshQr()}
                      >
                        <RefreshCw size={13} className={refreshingQr ? 'spin' : undefined} /> {t('Refresh QR code')}
                      </button>
                    )
                  ) : (
                    <span className="im-bot-chip" data-set={String(Boolean(selected.wecom?.botSecretSet))}>
                      {t('Credentials saved')}
                    </span>
                  )}
                </header>

                {selected.kind === 'wechat' ? (
                  <WechatBinding
                    status={selected}
                    qrImage={qrImages[selected.id]}
                    verifyCode={verifyCode}
                    sendingCode={sendingCode}
                    onVerifyCode={setVerifyCode}
                    onSubmitVerify={() => void submitVerifyCode()}
                  />
                ) : selected.kind === 'feishu' ? (
                  <>
                    <FeishuBinding status={selected} qrImage={qrImages[selected.id]} />
                    {feishuLoginOf(selected) === 'online' ? (
                      <p className="im-bot-hint">
                        {t('If the bot does not answer in chats, publish a version for this app in the Feishu developer console.')}
                      </p>
                    ) : null}
                  </>
                ) : (
                  <ConnectionDetails key={selected.id} status={selected} busy={busy} onSave={saveCredentials} />
                )}
              </section>

              {selected.kind === 'feishu' ? (
                <details className="im-bot-details">
                  <summary>{t('Use an existing Feishu app')}</summary>
                  <div className="im-bot-section">
                    <ConnectionDetails key={selected.id} status={selected} busy={busy} onSave={saveCredentials} />
                  </div>
                </details>
              ) : null}

              <section className="im-bot-section">
                <div className="im-bot-row">
                  <div className="im-bot-row__info">
                    <span className="im-bot-row__title">{t('Working directory')}</span>
                    <span className="im-bot-row__desc">{t('Where this bot keeps its conversations')}</span>
                  </div>
                  <div className="im-bot-row__control">
                    <SettingsSelect
                      label={t('Working directory')}
                      value={selected.binding.workspaceId}
                      placeholder={t('Not selected')}
                      options={projectOptions}
                      disabled={busy}
                      busy={savingBindingId === selected.id}
                      onChange={(value) => void chooseProject(selected, value)}
                    />
                  </div>
                </div>
                <div className="im-bot-row">
                  <div className="im-bot-row__info">
                    <span className="im-bot-row__title">{t('Driving conversation')}</span>
                    <span className="im-bot-row__desc">{t('Messages are answered by the agent in this conversation')}</span>
                  </div>
                  <div className="im-bot-row__control">
                    <SettingsSelect
                      label={t('Driving conversation')}
                      value={selected.binding.sessionId}
                      placeholder={selected.binding.workspaceId ? t('Automatic — starts with the first message') : t('Pick a project first')}
                      options={conversationOptions}
                      disabled={busy || !selected.binding.workspaceId}
                      busy={savingBindingId === selected.id}
                      onChange={(value) => void chooseConversation(selected, value)}
                    />
                  </div>
                </div>
                <p className="im-bot-hint">
                  {selected.binding.workspaceId
                    ? t('A bot without a conversation starts one with its first message, then keeps answering there until you rebind it.')
                    : t('Choose a project to let this bot work; messages answer with a reminder until then.')}
                </p>
              </section>

              <section className="im-bot-section">
                <div className="im-bot-row">
                  <div className="im-bot-row__info">
                    <span className="im-bot-row__title">{t('Enable bot')}</span>
                    <span className="im-bot-row__desc">{t('Turn it off to stop receiving and answering messages')}</span>
                  </div>
                  <div className="im-bot-row__control">
                    <Switch
                      checked={selected.enabled}
                      disabled={busy}
                      busy={togglingId === selected.id}
                      label={togglingId === selected.id ? `${t('Enable bot')} · ${t('Updating…')}` : t('Enable bot')}
                      onChange={(value) => void setEnabled(selected, value)}
                    />
                  </div>
                </div>
              </section>

              <details className="im-bot-details">
                <summary>{t('Advanced')}</summary>
                <div className="im-bot-section">
                  <label className="im-bot-field">
                    <span className="im-bot-row__title">{t('Allowed chat IDs (optional, one per line)')}</span>
                    <textarea
                      className="input"
                      rows={2}
                      value={allowedIdsDraft[selected.id] ?? allowedIdsOf(selected).join('\n')}
                      onChange={(event) => setAllowedIdsDraft({ ...allowedIdsDraft, [selected.id]: event.target.value })}
                    />
                  </label>
                  <p className="im-bot-hint">{t('Only these chats are answered. Leave it empty to answer every chat the bot is in.')}</p>
                  <div className="im-bot-section__actions">
                    <button
                      type="button"
                      className="btn btn--sm"
                      disabled={busy}
                      onClick={() => void saveAllowedIds(selected)}
                    >
                      {t('Save')}
                    </button>
                  </div>
                </div>
              </details>

              <section className="im-bot-section im-bot-section--danger">
                <div className="im-bot-row">
                  <div className="im-bot-row__info">
                    <span className="im-bot-row__title">{t('Delete bot')}</span>
                    <span className="im-bot-row__desc">{t('Remove this bot from the list')}</span>
                  </div>
                  <div className="im-bot-row__control">
                    {confirmRemove === selected.id ? (
                      <>
                        <button
                          type="button"
                          className="im-bot-delete"
                          disabled={Boolean(removingId)}
                          aria-busy={removingId === selected.id || undefined}
                          onClick={() => void removeChannel(selected.id)}
                        >
                          {removingId === selected.id ? t('Removing…') : t('Confirm removal')}
                        </button>
                        <button type="button" className="btn btn--sm" onClick={() => setConfirmRemove('')} disabled={Boolean(removingId)}>{t('Cancel')}</button>
                      </>
                    ) : (
                      <button type="button" className="im-bot-delete" onClick={() => setConfirmRemove(selected.id)}>
                        {t('Delete')}
                      </button>
                    )}
                  </div>
                </div>
              </section>
            </div>
          ) : (
            <div className="im-bot-card im-bot-card--empty">
              <span className="im-bot-card__empty-glyph" aria-hidden="true"><MessageCircle size={22} /></span>
              <strong>{t('Create your first bot')}</strong>
              <p>{t('Create a bot, scan its QR code or paste its credentials, then choose the project it works in.')}</p>
            </div>
          )}
        </section>
      </div>

      {error ? <div className="remote-access-error" role="alert">{t(error)}</div> : null}
    </div>
  )
}

/** The WeChat scan: a code while unbound, the bound account once scanned. */
function WechatBinding({
  status,
  qrImage,
  verifyCode,
  sendingCode,
  onVerifyCode,
  onSubmitVerify
}: {
  status: ImChannelStatus
  qrImage?: string
  verifyCode: string
  sendingCode: boolean
  onVerifyCode: (value: string) => void
  onSubmitVerify: () => void
}) {
  const t = useT()
  const login = status.wechat?.login ?? 'offline'

  if (login === 'online') {
    return (
      <div className="im-bot-bind" data-login="online">
        <span className="im-bot-bind__check" aria-hidden="true"><Check size={16} /></span>
        <div className="im-bot-bind__copy">
          <strong>{t('Bound')}</strong>
          <span className="im-bot-row__desc">
            {status.wechat?.userId ?? t('Messages from this bot are delivered to its conversation.')}
          </span>
        </div>
      </div>
    )
  }

  if (login === 'verify') {
    return (
      <div className="im-bot-bind" data-login="verify">
        <p className="im-bot-bind__title">{t('Enter the verification code WeChat asked for on your phone.')}</p>
        <div className="im-bot-bind__verify">
          <input
            className="input"
            value={verifyCode}
            disabled={sendingCode}
            placeholder={t('Verification code')}
            aria-label={t('Verification code')}
            onChange={(event) => onVerifyCode(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter' && !sendingCode) onSubmitVerify() }}
          />
          <button
            type="button"
            className="btn btn--primary btn--sm"
            disabled={sendingCode || !verifyCode.trim()}
            aria-busy={sendingCode || undefined}
            onClick={onSubmitVerify}
          >
            {sendingCode ? t('Sending…') : t('Send code')}
          </button>
        </div>
      </div>
    )
  }

  if (!status.enabled) {
    return (
      <p className="im-bot-hint" role="status">
        {t('Enable the bot and the WeChat QR code appears here.')}
      </p>
    )
  }

  return (
    <div className="im-bot-bind">
      <div className="im-bot-bind__qr">
        {qrImage ? (
          <img src={qrImage} width={168} height={168} alt={t('WeChat login QR code')} />
        ) : (
          <span className="im-bot-bind__placeholder" role="status">{t('Getting the QR code…')}</span>
        )}
      </div>
      <div className="im-bot-bind__copy">
        <span className="im-bot-bind__mark" aria-hidden="true"><ImChannelLogo kind="wechat" size={16} /></span>
        <div className="im-bot-bind__text">
          <strong>{t('Scan with WeChat to bind this bot')}</strong>
          <span className="im-bot-row__desc">{t('The QR code refreshes itself when it expires.')}</span>
        </div>
      </div>
    </div>
  )
}

/** The Feishu scan: a code while unbound, the created app once scanned. */
function FeishuBinding({
  status,
  qrImage
}: {
  status: ImChannelStatus
  qrImage?: string
}) {
  const t = useT()
  const login = feishuLoginOf(status)

  if (login === 'online') {
    return (
      <div className="im-bot-bind" data-login="online">
        <span className="im-bot-bind__check" aria-hidden="true"><Check size={16} /></span>
        <div className="im-bot-bind__copy">
          <strong>{t('Bound')}</strong>
          <span className="im-bot-row__desc">
            {status.feishu?.appId
              ? t('App ID: {appId}').replace('{appId}', () => status.feishu?.appId ?? '')
              : t('Messages from this bot are delivered to its conversation.')}
          </span>
        </div>
      </div>
    )
  }

  if (!status.enabled) {
    return (
      <p className="im-bot-hint" role="status">
        {t('Enable the bot and the Feishu QR code appears here.')}
      </p>
    )
  }

  if (login === 'offline') {
    return (
      <p className="im-bot-hint" role="status">
        {t('The QR code is not ready. Refresh it, or bind an existing Feishu app below.')}
      </p>
    )
  }

  return (
    <div className="im-bot-bind">
      <div className="im-bot-bind__qr">
        {qrImage ? (
          <img src={qrImage} width={168} height={168} alt={t('Feishu registration QR code')} />
        ) : (
          <span className="im-bot-bind__placeholder" role="status">{t('Getting the QR code…')}</span>
        )}
      </div>
      <div className="im-bot-bind__copy">
        <span className="im-bot-bind__mark im-bot-bind__mark--feishu" aria-hidden="true"><ImChannelLogo kind="feishu" size={16} /></span>
        <div className="im-bot-bind__text">
          <strong>{t('Scan with Feishu to create and bind this bot')}</strong>
          <span className="im-bot-row__desc">{t('The scan creates the app, turns on the bot and long-connection events, then binds it here automatically.')}</span>
        </div>
      </div>
    </div>
  )
}

/** Feishu and WeCom keep talking with credentials; they are editable here. */
function ConnectionDetails({
  status,
  busy,
  onSave
}: {
  status: ImChannelStatus
  busy: boolean
  onSave: (status: ImChannelStatus, values: { appId?: string; appSecret?: string; botId?: string; botSecret?: string }) => Promise<boolean>
}) {
  const t = useT()
  const [appId, setAppId] = useState(status.feishu?.appId ?? '')
  const [appSecret, setAppSecret] = useState('')
  const [botId, setBotId] = useState(status.wecom?.botId ?? '')
  const [botSecret, setBotSecret] = useState('')

  useEffect(() => {
    setAppId(status.feishu?.appId ?? '')
    setBotId(status.wecom?.botId ?? '')
  }, [status.feishu?.appId, status.wecom?.botId])

  return (
    <div className="im-bot-credentials">
      {status.kind === 'feishu' ? (
        <>
          <label className="im-bot-field">
            <span className="im-bot-row__title">{t('App ID')}</span>
            <input className="input" value={appId} onChange={(event) => setAppId(event.target.value)} />
          </label>
          <label className="im-bot-field">
            <span className="im-bot-row__title">{t('App Secret')}</span>
            <input
              className="input"
              type="password"
              value={appSecret}
              placeholder={status.feishu?.appSecretSet ? t('Already set — leave empty to keep') : ''}
              onChange={(event) => setAppSecret(event.target.value)}
            />
          </label>
        </>
      ) : (
        <>
          <label className="im-bot-field">
            <span className="im-bot-row__title">{t('Bot ID')}</span>
            <input className="input" value={botId} onChange={(event) => setBotId(event.target.value)} />
          </label>
          <label className="im-bot-field">
            <span className="im-bot-row__title">{t('Bot secret')}</span>
            <input
              className="input"
              type="password"
              value={botSecret}
              placeholder={status.wecom?.botSecretSet ? t('Already set — leave empty to keep') : ''}
              onChange={(event) => setBotSecret(event.target.value)}
            />
          </label>
        </>
      )}
      <div className="im-bot-section__actions">
        <button
          type="button"
          className="btn btn--sm"
          disabled={busy}
          onClick={() => {
            void onSave(status, { appId, appSecret, botId, botSecret }).then((saved) => {
              if (saved) {
                setAppSecret('')
                setBotSecret('')
              }
            })
          }}
        >
          {t('Save')}
        </button>
      </div>
    </div>
  )
}
