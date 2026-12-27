import { useState } from 'react'
import type * as React from 'react'
import { CircleCheck, Info, Smartphone } from 'lucide-react'
import { Sheet } from './Sheet'
import {
  androidShortcutSteps,
  canUseServiceWorker,
  installKind,
  iosInstallSteps,
  isIOS,
  promptInstall
} from '../lib/mobile'
import { useAppStore } from '../lib/store'

/**
 * How this phone gets Pi onto its home screen, which is not one story.
 *
 * iOS installs any page to the home screen and runs it standalone; Android only
 * does that over HTTPS, so on the usual LAN address it gets a shortcut and an
 * honest note instead of a promise. When Chrome offered its own prompt the sheet
 * asks it — and if the event is stale by the time the button is pressed, the
 * manual steps take over rather than leaving a dead button.
 */
export function InstallSheet(): React.JSX.Element {
  const sheet = useAppStore((state) => state.sheet)
  const openSheet = useAppStore((state) => state.openSheet)
  const canPromptInstall = useAppStore((state) => state.canPromptInstall)
  const dismissInstallHint = useAppStore((state) => state.dismissInstallHint)
  const showToast = useAppStore((state) => state.showToast)
  const [busy, setBusy] = useState(false)
  const [manual, setManual] = useState(false)

  if (sheet !== 'install') return <></>

  const kind = manual ? (isIOS() ? 'ios-manual' : 'android-shortcut') : installKind(canPromptInstall)
  const steps =
    kind === 'ios-manual'
      ? iosInstallSteps()
      : kind === 'android-shortcut'
        ? androidShortcutSteps(canUseServiceWorker())
        : []

  const install = async (): Promise<void> => {
    setBusy(true)
    try {
      const outcome = await promptInstall()
      if (outcome === 'accepted') {
        dismissInstallHint()
        showToast('正在添加到主屏幕…')
        openSheet(null)
      } else if (outcome === 'unavailable') {
        // The captured event is only usable once; the steps are the fallback.
        setManual(true)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet kind="install" title="安装到主屏幕" onClose={() => openSheet(null)}>
      <div className="m-sheet__install">
        {kind === 'installed' ? (
          <>
            <span className="m-sheet__badge" aria-hidden="true">
              <CircleCheck size={22} />
            </span>
            <p className="m-sheet__note m-sheet__note--center">已经安装到主屏幕，从图标打开就是全屏的 Pi。</p>
          </>
        ) : null}

        {kind === 'prompt' ? (
          <>
            <p className="m-sheet__note">
              安装后从主屏幕图标直接打开，和浏览器里比没有地址栏，也不会被当成网页标签关掉。
            </p>
            <button
              type="button"
              className="m-sheet__action m-sheet__action--primary"
              disabled={busy}
              onClick={() => void install()}
            >
              <Smartphone size={16} aria-hidden="true" />
              {busy ? '正在打开…' : '安装'}
            </button>
          </>
        ) : null}

        {steps.length > 0 ? (
          <ol className="m-sheet__steps">
            {steps.map((step) => (
              <li key={step} className="m-sheet__step">
                {step}
              </li>
            ))}
          </ol>
        ) : null}

        {kind === 'android-shortcut' ? (
          <p className="m-sheet__warn">
            <Info size={14} aria-hidden="true" />
            <span>局域网 HTTP 页面无法得到独立窗口；在电脑的远程访问设置里开启公共隧道（HTTPS）后即可完整安装。</span>
          </p>
        ) : null}
      </div>
    </Sheet>
  )
}
