import type { BrowserShortcutAction } from '@shared/types'

/** Where a mouse side button or a browser app-command should move the page. */
export type BrowserHistoryDirection = 'back' | 'forward'

/**
 * The DOM button for a mouse's side keys. Button 3 is back and button 4 is
 * forward — the same numbers a normal browser uses for those keys.
 */
export function browserMouseDirection(button: unknown): BrowserHistoryDirection | null {
  if (button === 3) return 'back'
  if (button === 4) return 'forward'
  return null
}

/**
 * Windows and Linux deliver the same keys as an app command (`WM_APPCOMMAND`
 * on Windows) instead of, or as well as, a DOM mouse button.
 */
export function browserHistoryCommand(command: unknown): BrowserHistoryDirection | null {
  if (command === 'browser-backward') return 'back'
  if (command === 'browser-forward') return 'forward'
  return null
}

/**
 * A side-button press often arrives twice: once as a mouse button inside the
 * page and once as an app command on the window. The second one must not walk
 * history again.
 */
export function claimBrowserHistoryNav(now: number, lastAt: number, gap = 300): boolean {
  return now - lastAt >= gap
}

export function isAllowedWebviewUrl(raw: string): boolean {
  // The Browser page mounts its guest at `about:blank` when a tool opens the
  // panel before it has a URL. It is an opaque page with no origin of its own
  // and cannot reach the app, so it is the one non-http document allowed.
  if (raw === 'about:blank') return true
  try {
    const protocol = new URL(raw).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Prevent untrusted pages from creating windows outside the webview policy,
 * while routing allowed `target="_blank"` / `window.open()` http(s) URLs into
 * the same guest webview so links do not silently die.
 */
export function denyWebviewPopups(
  contents: Pick<Electron.WebContents, 'setWindowOpenHandler'> &
    Partial<Pick<Electron.WebContents, 'loadURL' | 'isDestroyed'>>
): void {
  contents.setWindowOpenHandler((details) => {
    const targetUrl = typeof details?.url === 'string' ? details.url : ''
    if (isAllowedWebviewUrl(targetUrl) && !contents.isDestroyed?.()) {
      void contents.loadURL?.(targetUrl)?.catch(() => {})
    }
    return { action: 'deny' }
  })
}

export interface GuestInputLike {
  type: string
  key: string
  code?: string
  control: boolean
  meta: boolean
  shift: boolean
  alt: boolean
}

/**
 * Classify a `<webview>` guest `before-input-event` into a browser-chrome or
 * app-level shortcut so focusing a page never traps keyboard navigation.
 */
export function browserGuestShortcut(
  input: GuestInputLike,
  platform: string = process.platform
): BrowserShortcutAction | null {
  if (input.type !== 'keyDown' || input.alt) return null
  const isMac = platform === 'darwin'
  const mod = isMac ? input.meta && !input.control : input.control && !input.meta
  const key = input.key.toLowerCase()

  if (!input.control && !input.meta && !input.shift && input.key === 'F5') {
    return 'reload'
  }
  if (!mod) return null

  if (input.shift) {
    if (key === 'p') return 'command-palette'
    if (key === '+' || key === '=') return 'zoom-in'
    if (key === '_' || key === '-') return 'zoom-out'
    return null
  }

  if (key === 'l') return 'focus-address'
  if (key === 'r') return 'reload'
  if (key === '=' || key === '+' || input.code === 'NumpadAdd') return 'zoom-in'
  if (key === '-' || key === '_' || input.code === 'NumpadSubtract') return 'zoom-out'
  if (key === '0' || input.code === 'Numpad0') return 'zoom-reset'
  if (key === '`' || input.code === 'Backquote') return 'toggle-terminal'
  if (key === ',') return 'open-settings'
  if (key === 'b') return 'toggle-sidebar'
  return null
}

export function hardenWebviewPreferences(preferences: Electron.WebPreferences): void {
  delete preferences.preload
  preferences.nodeIntegration = false
  preferences.nodeIntegrationInWorker = false
  preferences.nodeIntegrationInSubFrames = false
  preferences.contextIsolation = true
  preferences.sandbox = true
  preferences.webviewTag = false
  preferences.webSecurity = true
  preferences.allowRunningInsecureContent = false
}

/**
 * Dedicated Chromium session partition for untrusted `<webview>` browser pages.
 * The session created from it denies every permission request, so a guest can
 * never inherit the app renderer's own grants.
 */
export const BROWSER_WEBVIEW_PARTITION = 'persist:browser'

/**
 * The permissions the app's own renderer may hold; everything else —
 * geolocation, camera, microphone, notifications, MIDI, USB — stays refused.
 *
 * `clipboard-sanitized-write` is how a copy reaches the OS clipboard, and
 * `clipboard-read` is how the terminal's paste reads it: `readText()` asks
 * Chromium for that permission, and without it the paste chord and the
 * right-click menu answered "The clipboard is not available" on the platforms
 * that ask. The browser partition still denies both, so a page in the Browser
 * panel can never see what the reader copied.
 */
export function mainPermissionAllowed(permission: string): boolean {
  return (
    permission === 'clipboard-read' ||
    permission === 'clipboard-sanitized-write' ||
    permission === 'fullscreen'
  )
}

/**
 * The policy for every `<webview>` attach: drop the preferences the tag asked
 * for that would make it privileged, and force the guest into the browser
 * partition. Both entries are rewritten because Chromium reads the tag's
 * `partition` attribute as well as the preferences, so a page that names its
 * own partition cannot keep the app session's permissions.
 */
export function applyWebviewAttachPolicy(
  webPreferences: Electron.WebPreferences,
  params: Record<string, string>
): void {
  hardenWebviewPreferences(webPreferences)
  webPreferences.partition = BROWSER_WEBVIEW_PARTITION
  params.partition = BROWSER_WEBVIEW_PARTITION
}
