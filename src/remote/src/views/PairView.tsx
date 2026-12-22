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

  return (
    <main className="m-pair">
      <div className="m-pair__brand">
        <span className="m-pair__mark" aria-hidden="true">Pi</span>
        <span>Pi Desktop</span>
      </div>

      <h1>{pairing ? '正在连接…' : pairError ? '连接失败' : '连接到工作电脑'}</h1>
      <p
        className="m-pair__lead"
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
          <small>Pi Desktop · 局域网</small>
        </span>
        <span className={pairing ? 'm-dot m-dot--live' : 'm-dot'} aria-hidden="true" />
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
            <span className="m-pair__step-icon" aria-hidden="true"><Wifi size={16} /></span>
            手机与电脑连在同一个 Wi-Fi；不在同一网络时，两边都登录 Tailscale，或由电脑开启公共隧道
          </li>
          <li>
            <span className="m-pair__step-icon" aria-hidden="true"><Monitor size={16} /></span>
            电脑上打开 Pi Desktop → 设置 → 远程访问，并启用
          </li>
          <li>
            <span className="m-pair__step-icon" aria-hidden="true"><ScanLine size={16} /></span>
            用手机扫描「配对码」二维码，或打开电脑上显示的地址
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
