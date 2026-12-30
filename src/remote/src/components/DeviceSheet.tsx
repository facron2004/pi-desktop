import { useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { Check, Copy, RefreshCw, ShieldAlert, Smartphone } from 'lucide-react'
import { Sheet } from './Sheet'
import { CONNECTION_LABEL, connectionTone, networkLabel } from '../lib/connection-info'
import { formatRowTime } from '../lib/format'
import { copyText, deviceName } from '../lib/mobile'
import { useAppStore } from '../lib/store'

/**
 * What this phone is connected to, and the three things it can do about it.
 *
 * Unpairing is a two-step because it is the one action here that cannot be
 * undone from the phone: the first tap only reveals the question, and the
 * second one — the only one that calls `unpair()` — is the confirmation. A
 * native `confirm()` would block the page and look like a desktop warning on a
 * phone; the question stays inside the sheet where the thumb already is.
 */
export function DeviceSheet(): React.JSX.Element {
  const sheet = useAppStore((state) => state.sheet)
  const openSheet = useAppStore((state) => state.openSheet)
  const connection = useAppStore((state) => state.connection)
  const serverInfo = useAppStore((state) => state.serverInfo)
  const refreshHome = useAppStore((state) => state.refreshHome)
  const loadStatus = useAppStore((state) => state.loadStatus)
  const loadModels = useAppStore((state) => state.loadModels)
  const showToast = useAppStore((state) => state.showToast)
  const unpair = useAppStore((state) => state.unpair)
  const [confirming, setConfirming] = useState(false)
  const [reconnecting, setReconnecting] = useState(false)
  const [reconnectNote, setReconnectNote] = useState('')
  const [copiedHost, setCopiedHost] = useState(false)
  const mountedRef = useRef(true)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  if (sheet !== 'device') return <></>

  const tone = connectionTone(connection)
  const dotClass = tone === 'warn' ? 'm-dot m-dot--warn-live' : `m-dot m-dot--${tone}`
  const paired = serverInfo ? serverInfo.pairedDevices : 0
  const others = paired - 1
  const host = typeof window !== 'undefined' ? window.location.host : ''

  const handleReconnect = async (): Promise<void> => {
    if (reconnecting) return
    setReconnecting(true)
    setReconnectNote('正在重新连接…')
    try {
      const state = useAppStore.getState()
      await Promise.all([
        refreshHome(),
        loadStatus(),
        ...(!state.modelsLoaded && !state.modelsLoading ? [loadModels()] : [])
      ])
      if (!mountedRef.current) return
      const next = useAppStore.getState().connection
      setReconnectNote(next === 'online' ? '已刷新连接' : '暂时无法连接到工作电脑')
    } finally {
      if (mountedRef.current) setReconnecting(false)
    }
  }

  const handleCopyHost = async (): Promise<void> => {
    if (!host) return
    const ok = await copyText(host)
    if (!mountedRef.current) return
    if (ok) {
      setCopiedHost(true)
      showToast('已复制连接地址')
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedHost(false)
      }, 1800)
    }
  }

  return (
    <Sheet kind="device" title="设备与连接" onClose={() => openSheet(null)}>
      <div className="m-sheet__stat">
        <span className={dotClass} aria-hidden="true" />
        <span className="m-sheet__stat-body">
          <span className="m-sheet__stat-title">{CONNECTION_LABEL[connection]}</span>
          <span className="m-sheet__stat-sub">
            {serverInfo
              ? `${serverInfo.name} ${serverInfo.version} · ${networkLabel(serverInfo.network) || '局域网'}`
              : 'Pi Desktop · 局域网'}
          </span>
        </span>
      </div>

      <dl className="m-sheet__list">
        <div className="m-sheet__row">
          <dt>这台设备</dt>
          <dd>
            <span className="m-sheet__row-value">{serverInfo?.device.name || deviceName()}</span>
          </dd>
        </div>
        {host ? (
          <div className="m-sheet__row">
            <dt>连接地址</dt>
            <dd>
              <button
                type="button"
                className="m-sheet__copy-inline"
                data-copied={copiedHost ? 'true' : undefined}
                aria-label={`复制连接地址 ${host}`}
                onClick={() => void handleCopyHost()}
              >
                <span className="m-sheet__row-value">{host}</span>
                {copiedHost ? <Check size={14} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              </button>
            </dd>
          </div>
        ) : null}
        {serverInfo?.device.pairedAt ? (
          <div className="m-sheet__row">
            <dt>配对时间</dt>
            <dd>
              <span className="m-sheet__row-value">{formatRowTime(serverInfo.device.pairedAt)}</span>
            </dd>
          </div>
        ) : null}
        {others > 0 ? (
          <div className="m-sheet__row">
            <dt>其它设备</dt>
            <dd>
              <span className="m-sheet__row-value">另有 {others} 台设备已配对</span>
            </dd>
          </div>
        ) : null}
      </dl>

      <div className="m-sheet__actions">
        <div className="m-sheet__actions-grid">
          <button
            type="button"
            className="m-sheet__action"
            disabled={reconnecting}
            aria-busy={reconnecting || undefined}
            onClick={() => void handleReconnect()}
          >
            <RefreshCw size={15} className={reconnecting ? 'm-icon-spin' : undefined} aria-hidden="true" />
            {reconnecting ? '连接中…' : '重新连接'}
          </button>
          <button type="button" className="m-sheet__action" onClick={() => openSheet('install')}>
            <Smartphone size={15} aria-hidden="true" />
            安装到主屏幕
          </button>
        </div>
        <button
          type="button"
          className="m-sheet__action m-sheet__action--danger"
          aria-expanded={confirming}
          onClick={() => setConfirming(true)}
        >
          断开配对
        </button>
      </div>

      {confirming ? (
        <div className="m-sheet__confirm" role="group" aria-label="确认断开配对">
          <p>断开后这台手机需要重新扫码配对，确定断开？</p>
          <div className="m-sheet__confirm-actions">
            <button type="button" className="m-sheet__action" onClick={() => setConfirming(false)}>
              取消
            </button>
            <button
              type="button"
              className="m-sheet__action m-sheet__confirm-danger"
              onClick={() => {
                setConfirming(false)
                unpair()
              }}
            >
              确定断开
            </button>
          </div>
        </div>
      ) : null}

      {reconnectNote ? (
        <p className="m-sheet__note" role="status">
          {reconnectNote}
        </p>
      ) : null}

      <p className="m-sheet__warn">
        <ShieldAlert size={14} aria-hidden="true" />
        <span>局域网 HTTP 不加密；公网地址请使用 HTTPS 隧道。</span>
      </p>
    </Sheet>
  )
}
