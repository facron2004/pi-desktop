import { useEffect, useRef } from 'react'
import { Monitor, RefreshCw, ScanLine, ShieldAlert, Wifi } from 'lucide-react'
import { useAppStore } from '../lib/store'
import { deviceName } from '../lib/mobile'

/**
 * The first screen, and the only one that can be shown without a token.
 *
 * A scan should feel like one step: the QR carries the pairing secret in the
 * fragment, so arriving here is already the intent to connect. The button is
 * therefore a retry, not a confirmation, and the empty state explains the two
 * things a phone cannot guess — which door on the desktop, and which network.
 */
export function PairView() {
  const secret = useAppStore((state) => (state.route.view === 'pair' ? state.route.secret : ''))
  const pairing = useAppStore((state) => state.pairing)
  const pairError = useAppStore((state) => state.pairError)
  const connectPairing = useAppStore((state) => state.connectPairing)
  const attempted = useRef('')

  useEffect(() => {
    if (!secret || attempted.current === secret) return
    attempted.current = secret
    void connectPairing(secret)
  }, [secret, connectPairing])

  const isHttps = typeof window !== 'undefined' && window.location.protocol === 'https:'
  const host = typeof window !== 'undefined' ? window.location.host : ''
  const targetMeta = `Pi Desktop · ${isHttps ? 'HTTPS' : '局域网'}${host ? ` · ${host}` : ''}`

  return (
    <main className="m-pair">
      <div className="m-pair__brand">
        <span className="m-pair__mark" aria-hidden="true">Pi</span>
        <span>Pi Desktop</span>
      </div>

      <h1>{pairing ? '正在连接…' : pairError ? '连接失败' : '连接到工作电脑'}</h1>
      <p
        className="m-pair__lead"
        data-error={pairError ? 'true' : undefined}
        role={pairing ? 'status' : pairError ? 'alert' : undefined}
      >
        {pairing
          ? '正在验证一次性配对码'
          : pairError
            ? pairError
            : '在同一 Wi-Fi 下扫码，或通过 Tailscale、公共隧道从任何网络继续工作。'}
      </p>

      <div className="m-pair__device">
        <span className="m-pair__device-icon" aria-hidden="true"><Monitor size={20} /></span>
        <span className="m-pair__device-body">
          <strong>工作电脑</strong>
          <small>{targetMeta}</small>
        </span>
        {pairing ? (
          <span className="m-spinner" aria-hidden="true" />
        ) : (
          <span className={pairError ? 'm-dot m-dot--danger' : 'm-dot'} aria-hidden="true" />
        )}
      </div>

      {secret && (pairError || !pairing) ? (
        <button type="button" className="m-button m-button--primary" onClick={() => void connectPairing(secret)}>
          <RefreshCw size={16} aria-hidden="true" />
          {pairError ? '重新连接' : '连接'}
        </button>
      ) : null}

      {!secret ? (
        <ol className="m-pair__steps">
          <li>
            <span className="m-pair__step-icon" aria-hidden="true"><Wifi size={15} /></span>
            <span className="m-pair__step-text">
              <span className="m-pair__step-num">步骤 1</span>
              <span>手机与电脑连在同一 Wi-Fi；跨网络时双方登录 Tailscale，或在电脑开启公共隧道</span>
            </span>
          </li>
          <li>
            <span className="m-pair__step-icon" aria-hidden="true"><Monitor size={15} /></span>
            <span className="m-pair__step-text">
              <span className="m-pair__step-num">步骤 2</span>
              <span>在电脑打开 Pi Desktop → 设置 → 远程访问，并启用服务</span>
            </span>
          </li>
          <li>
            <span className="m-pair__step-icon" aria-hidden="true"><ScanLine size={15} /></span>
            <span className="m-pair__step-text">
              <span className="m-pair__step-num">步骤 3</span>
              <span>扫描电脑上的「配对码」二维码，或直接打开显示的访问地址</span>
            </span>
          </li>
        </ol>
      ) : null}

      <div className="m-pair__note">
        <ShieldAlert size={14} aria-hidden="true" />
        <span>
          局域网 HTTP 不加密，请只在可信网络使用；公网访问请走 HTTPS 隧道。这台设备会被记为「{deviceName()}」。
        </span>
      </div>
    </main>
  )
}
