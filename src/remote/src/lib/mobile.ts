/**
 * What the browser will let a phone do, stated once.
 *
 * Two facts shape the app and both are ugly enough to hide behind helpers:
 * a LAN page served over plain HTTP is not a secure context (no service worker,
 * no Android install), while iOS installs any page to the home screen and runs
 * it in a standalone window regardless. The UI must not promise what the
 * platform refuses, so the platform questions live here.
 */

export function isIOS(): boolean {
  const agent = typeof navigator === 'undefined' ? '' : navigator.userAgent
  if (/iPad|iPhone|iPod/.test(agent)) return true
  // iPadOS reports a desktop Safari agent; the touch point is what gives it away.
  return /Macintosh/.test(agent) && (navigator.maxTouchPoints ?? 0) > 1
}

export function isAndroid(): boolean {
  return typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)
}

/** True when the page is already running from the home screen. */
export function isStandalone(): boolean {
  if (typeof window === 'undefined') return false
  if (window.matchMedia?.('(display-mode: standalone)').matches) return true
  return (navigator as Navigator & { standalone?: boolean }).standalone === true
}

/**
 * A secure context is what `navigator.serviceWorker` and Chrome's install
 * prompt actually require; `isSecureContext` already answers for localhost.
 */
export function canUseServiceWorker(): boolean {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator && window.isSecureContext
}

/** Which install story this phone gets. */
export type InstallKind = 'installed' | 'prompt' | 'ios-manual' | 'android-shortcut'

export function installKind(promptAvailable: boolean): InstallKind {
  if (isStandalone()) return 'installed'
  if (promptAvailable) return 'prompt'
  if (isIOS()) return 'ios-manual'
  return 'android-shortcut'
}

/** iOS Safari's own words for the share sheet, per locale. */
export function iosInstallSteps(): string[] {
  return ['点底部的「分享」按钮', '往下找到「添加到主屏幕」', '确认添加，之后从主屏幕图标打开']
}

export function androidShortcutSteps(secure: boolean): string[] {
  if (secure) return ['点浏览器菜单里的「安装应用」或「添加到主屏幕」', '之后从桌面图标独立打开']
  return [
    '点浏览器菜单里的「添加到主屏幕」，会得到一个桌面快捷方式',
    '局域网 HTTP 页面无法得到独立窗口；想完全安装需要 HTTPS',
    '也可以用 chrome://flags 把本站设为可信来源后再安装'
  ]
}

export interface DeferredInstallPrompt extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

let deferredPrompt: DeferredInstallPrompt | null = null

/**
 * Chrome fires `beforeinstallprompt` once, early, and the event is only usable
 * while it is held. Capturing it at module scope is what lets a button in a
 * sheet trigger the real install dialog minutes later.
 */
export function captureInstallPrompt(onChange: (available: boolean) => void): () => void {
  const onPrompt = (event: Event) => {
    event.preventDefault()
    deferredPrompt = event as DeferredInstallPrompt
    onChange(true)
  }
  const onInstalled = () => {
    deferredPrompt = null
    onChange(false)
  }
  window.addEventListener('beforeinstallprompt', onPrompt)
  window.addEventListener('appinstalled', onInstalled)
  return () => {
    window.removeEventListener('beforeinstallprompt', onPrompt)
    window.removeEventListener('appinstalled', onInstalled)
  }
}

export async function promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  if (!deferredPrompt) return 'unavailable'
  const prompt = deferredPrompt
  deferredPrompt = null
  try {
    await prompt.prompt()
    const choice = await prompt.userChoice
    return choice.outcome
  } catch {
    return 'unavailable'
  }
}

/** A tap should feel like a tap; iOS simply has no vibrate. */
export function haptic(pattern: number | number[] = 8): void {
  try {
    navigator.vibrate?.(pattern)
  } catch {
    /* unsupported: silence is the correct fallback */
  }
}

/** The name the desktop lists in "paired phones". */
export function deviceName(): string {
  const agent = navigator.userAgent
  const kind = isIOS() ? 'iPhone' : isAndroid() ? '安卓手机' : '移动设备'
  const browser = /MicroMessenger/i.test(agent)
    ? '微信'
    : /EdgiOS|Edg\//i.test(agent)
      ? 'Edge'
      : /Firefox|FxiOS/i.test(agent)
        ? 'Firefox'
        : /Chrome|CriOS/i.test(agent)
          ? 'Chrome'
          : /Safari/i.test(agent)
            ? 'Safari'
            : '浏览器'
  return `${kind} · ${browser}`
}

/** A copy affordance that works where the clipboard API is gated. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const area = document.createElement('textarea')
      area.value = text
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(area)
      return ok
    } catch {
      return false
    }
  }
}
