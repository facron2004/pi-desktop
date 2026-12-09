import { Notification, type BrowserWindow } from 'electron'
import { lastRunAssistantMessage } from './pi/run-result'

/** Pi's agent_end contains the messages produced by this run. */
export function describeRunCompletion(messages: unknown): { body: string; failed: boolean } {
  const assistant = lastRunAssistantMessage(messages)
  const failed = assistant?.stopReason === 'error'
  const content = assistant?.content
  let text = ''
  if (failed) {
    text = assistant.errorMessage ?? ''
  } else if (typeof content === 'string' && assistant?.stopReason !== 'toolUse') {
    text = content
  } else if (Array.isArray(content)) {
    const lastTool = content.findLastIndex((block) => block.type === 'toolCall')
    text = content.slice(lastTool + 1)
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join(' ')
  }
  const preview = text.replace(/[\s\u0000-\u001f]+/g, ' ').trim()
  const body = preview.length > 480
    ? `${preview.slice(0, 479).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…`
    : preview
  return { body, failed }
}

/**
 * A system notification, with click-to-focus and inline reply.
 *
 * **The sender is the AppUserModelID, not the window.** Windows files a toast
 * under the process's Application User Model ID. Without one, Electron's
 * default (`electron.app.<name>`) is the sender — that is the
 * "electron.app.Pi Desktop" a reader saw in the notification centre.
 * `registerNotificationIdentity` claims the id the installer's Start-menu
 * shortcuts carry, which is what makes the centre show "Pi Desktop" with the
 * app mark; a dev run and a portable copy have no such shortcut and keep the
 * default sender (and their window taskbar icon workaround).
 *
 * The notification itself carries **no `icon`**: the big picture beside the text
 * was a second copy of the mark. The app mark at the top of the card already
 * names the sender, so the extra one only made a one-line toast read like a
 * card and pushed the body down.
 */
export interface QueuedWindowMessage {
  channel: string
  payload: unknown
}

/**
 * Buffer main->renderer navigation/action messages while a BrowserWindow is
 * booting, recreated (macOS), or reloading after a hidden tray crash, and
 * flush them in order once `app:startup-ready` reports React is mounted.
 */
export class WindowMessageQueue<W extends object> {
  private readonly ready = new WeakSet<W>()
  private pending: QueuedWindowMessage[] = []

  constructor(private readonly maxPending = 16) {}

  markLoading(window: W): void {
    this.ready.delete(window)
  }

  markClosed(window: W): void {
    this.ready.delete(window)
  }

  isReady(window: W | null | undefined): boolean {
    return Boolean(window && this.ready.has(window))
  }

  markReadyAndFlush(window: W, send: (window: W, channel: string, payload: unknown) => void): void {
    this.ready.add(window)
    if (this.pending.length === 0) return
    const queued = this.pending
    this.pending = []
    for (const message of queued) {
      send(window, message.channel, message.payload)
    }
  }

  deliverOrQueue(
    window: W | null | undefined,
    channel: string,
    payload: unknown,
    canDeliverNow: boolean,
    send: (window: W, channel: string, payload: unknown) => void
  ): boolean {
    if (window && canDeliverNow && this.ready.has(window)) {
      send(window, channel, payload)
      return true
    }
    if (this.pending.length >= this.maxPending) this.pending.shift()
    this.pending.push({ channel, payload })
    return false
  }

  clear(): void {
    this.pending = []
  }
}

export function showDesktopNotification(
  mainWindow: BrowserWindow | null,
  { title, body, onActivate, revealWindow, reply }: {
    title: string
    body: string
    onActivate: () => void
    /** Preferred window-reveal hook (reloads hidden-crash windows and recreates closed macOS windows). */
    revealWindow?: () => void
    reply?: { placeholder: string; submit: (message: string) => void }
  }
): void {
  if ((!revealWindow && (!mainWindow || mainWindow.isDestroyed())) || !Notification.isSupported()) return

  const inlineReply = process.platform === 'win32' || process.platform === 'darwin' ? reply : undefined
  const notification = new Notification({
    title,
    body,
    ...(inlineReply ? { hasReply: true, replyPlaceholder: inlineReply.placeholder } : {})
  })

  notification.on('click', () => {
    if (revealWindow) {
      revealWindow()
      onActivate()
      return
    }
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    if (!mainWindow.isVisible()) mainWindow.show()
    mainWindow.focus()
    onActivate()
  })
  if (inlineReply) {
    notification.once('reply', (event) => {
      const message = event.reply.trim()
      if (message && (revealWindow || (mainWindow && !mainWindow.isDestroyed()))) {
        inlineReply.submit(message)
      }
    })
  }
  notification.on('failed', (_event, error) => {
    console.error('[pi-desktop] could not show system notification:', error)
  })
  notification.show()
}
