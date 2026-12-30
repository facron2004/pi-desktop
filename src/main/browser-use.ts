import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { webContents, type WebContents } from 'electron'
import type {
  BrowserActivity,
  BrowserTargetBox,
  BrowserUseEngine,
  BrowserUseStatus,
  BrowserUseTab
} from '@shared/types'

/**
 * Browser Use: one Chrome or Edge window driven over the Chrome DevTools
 * Protocol.
 *
 * The app owns the browser process, not the Pi process, for the same reason it
 * owns the terminal: a conversation may restart, but a browser is expensive to
 * start and its profile is shared state. The tool extension reaches this
 * service over a token-guarded loopback bridge.
 *
 * Two rules keep the reader out of it. The browser always runs on an isolated
 * profile under the app's data folder, never the reader's own — a page the
 * agent signs into must not be the window the reader is using. And it runs
 * headless unless the reader asks to watch; a managed window that steals focus
 * mid-run is exactly the interference this capability exists to avoid.
 */

const CONNECT_TIMEOUT_MS = 10_000
const BROWSER_CLOSE_WAIT_MS = 3_000
const START_TIMEOUT_MS = 20_000
const ACTION_TIMEOUT_MS = 30_000
const NAV_TIMEOUT_MS = 15_000
const IDLE_STOP_MS = 15 * 60 * 1000
const MAX_TEXT = 16_000
const MAX_ELEMENTS = 400
const MAX_CONSOLE = 100
const MAX_EXPRESSION = 8_000
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024
const DEFAULT_VIEWPORT = { width: 1280, height: 900 }

export const BROWSER_ACTION_NAMES = [
  'open',
  'snapshot',
  'screenshot',
  'click',
  'type',
  'press',
  'scroll',
  'evaluate',
  'tabs',
  'switch',
  'close',
  'back',
  'forward',
  'reload',
  'wait',
  'console'
] as const

export type BrowserActionName = (typeof BROWSER_ACTION_NAMES)[number]

export interface BrowserActionResult {
  text: string
  details?: Record<string, unknown>
  image?: { data: string; mimeType: string }
}

/**
 * One step inside the page: what to tell the model, and where it landed.
 *
 * The box is measured while the step's own script is still holding the
 * element — after `scrollIntoView` and before the page can react — because
 * asking again afterwards would describe an element the page may have already
 * replaced. It is the panel's hint, not the model's: nothing in the tool result
 * carries it.
 */
interface BrowserStep {
  message: string
  target?: BrowserTargetBox
}

/** What one action produced: the model's result, and where it landed. */
interface BrowserActionOutcome {
  result: BrowserActionResult
  target?: BrowserTargetBox
}

export interface BrowserUseSettings {
  engine: BrowserUseEngine
  visible: boolean
}

export interface BrowserUseServiceOptions {
  /** Read at call time, so the Plugins page's picker reaches the next action. */
  getSettings: () => { engine?: string; visible?: boolean }
  /** The Plugins switch. A call that arrives after it was turned off is refused. */
  getEnabled: () => boolean
  userDataDir: string
  /**
   * The environment the browser is spawned with. A harness can point Pi at a
   * throwaway home; Chrome must still see the real one or it refuses to open
   * its debugging port.
   */
  environment?: () => NodeJS.ProcessEnv
  /**
   * Show the Browser page in the app's right-hand tool panel and load `url`
   * (`about:blank` when the caller has none). The harness and the reader then
   * look at the same page while the agent works.
   */
  openPanel?: (url?: string) => void
  /**
   * The in-app guest. Defaults to the app's only `<webview>`; a test can hand
   * in a guest it created itself.
   */
  findGuest?: () => WebContents | null
  /**
   * The browser binary to drive, resolved from the engine the settings name.
   * Defaults to the shipped-browser candidates this machine has; a test hands
   * in its own so the adoption path runs without a real browser installed.
   */
  findExecutable?: (engine: BrowserUseEngine) => BrowserCandidate | null
  /**
   * Every action, as it finishes, for the Browser panel's presence hint. The
   * panel drops anything that is not the in-app page: a Chrome or Edge window
   * is a window of its own.
   */
  onActivity?: (activity: BrowserActivity) => void
}

export interface BrowserCandidate {
  engine: 'chrome' | 'edge'
  executable: string
}

interface DevToolsEndpoint {
  port: number
  path: string
}

export interface BrowserElementSnapshot {
  ref: number
  tag: string
  role?: string
  name?: string
  type?: string
  value?: string
  href?: string
  disabled?: boolean
}

export interface BrowserSnapshot {
  url: string
  title: string
  readyState: string
  text: string
  elements: BrowserElementSnapshot[]
}

interface ConsoleEntry {
  level: string
  text: string
  url?: string
  line?: number
}

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface CdpMessage {
  id?: number
  method?: string
  params?: Record<string, unknown>
  result?: Record<string, unknown>
  error?: { message?: string }
  sessionId?: string
}

export interface WebSocketLike {
  send(data: string): void
  close(): void
  addEventListener(
    type: 'open' | 'error' | 'close' | 'message',
    listener: (event: { data?: unknown; code?: number; reason?: string }) => void
  ): void
}

/**
 * Wait for a WebSocket to open.
 *
 * A socket that refuses, or that never answers, is closed on its own way out:
 * leaving it open would keep a client on the browser (or open one later) that
 * nobody drains, and a failed attempt is not going to become the connection.
 */
export function waitForSocketOpen(
  socket: WebSocketLike,
  timeoutMs = CONNECT_TIMEOUT_MS
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const refuse = (message: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.close()
      } catch {
        /* an already-closed socket has nothing to undo */
      }
      reject(new Error(message))
    }
    // The timeout is the only handle that can settle this promise before the
    // socket answers. Unref'ing it let an idle event loop drain first, and the
    // await hung forever instead of taking its "did not answer" path.
    const timer = setTimeout(() => refuse('The browser did not answer its debugging port.'), timeoutMs)
    socket.addEventListener('open', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    })
    socket.addEventListener('error', () => refuse('The browser refused its debugging connection.'))
  })
}

function delay(ms: number): Promise<void> {
  // An awaited wait must keep the loop alive. Unref'ing this timer let an idle
  // event loop drain first, so the in-app guest poll never took its next step
  // nor reached its own deadline (the await simply hung).
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * Every place a shipped browser may live, in preference order. `auto` takes
 * Chrome first and falls back to Edge: both are Chromium, but a project that
 * asks for a Chrome DevTools Protocol browser usually means Chrome, and Edge is
 * the one Windows always has.
 */
export function browserExecutableCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): BrowserCandidate[] {
  const candidates: BrowserCandidate[] = []
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? ''
    const programFilesX86 = env['ProgramFiles(x86)'] ?? env['PROGRAMFILES(X86)'] ?? ''
    const localAppData = env.LOCALAPPDATA ?? ''
    const roots = [programFiles, programFilesX86, localAppData].filter(Boolean)
    for (const root of roots) {
      candidates.push({
        engine: 'chrome',
        executable: path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')
      })
    }
    for (const root of roots) {
      candidates.push({
        engine: 'edge',
        executable: path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
      })
    }
    return candidates
  }
  if (platform === 'darwin') {
    return [
      {
        engine: 'chrome',
        executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      },
      {
        engine: 'edge',
        executable: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
      }
    ]
  }
  return [
    { engine: 'chrome', executable: '/usr/bin/google-chrome' },
    { engine: 'chrome', executable: '/usr/bin/google-chrome-stable' },
    { engine: 'chrome', executable: '/usr/bin/chromium' },
    { engine: 'chrome', executable: '/usr/bin/chromium-browser' },
    { engine: 'edge', executable: '/usr/bin/microsoft-edge' },
    { engine: 'edge', executable: '/usr/bin/microsoft-edge-stable' }
  ]
}

export function resolveBrowserExecutable(
  engine: BrowserUseEngine,
  candidates: BrowserCandidate[],
  exists: (file: string) => boolean = existsSync
): BrowserCandidate | null {
  const wanted = engine === 'auto' ? candidates : candidates.filter((item) => item.engine === engine)
  return wanted.find((item) => exists(item.executable)) ?? null
}

/**
 * Chrome writes the port it actually bound to in `<user-data-dir>/DevToolsActivePort`:
 * the port on the first line and the browser WebSocket path on the second.
 * A half-written file is not an endpoint.
 */
export function parseDevToolsActivePort(text: string): DevToolsEndpoint | null {
  const lines = text.split(/\r?\n/)
  const port = Number.parseInt(lines[0]?.trim() ?? '', 10)
  const wsPath = (lines[1] ?? '').trim()
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  if (!wsPath.startsWith('/')) return null
  return { port, path: wsPath }
}

/**
 * A bare host — including `localhost:3000` — gets https. Only a real scheme is
 * read as one: `screen:` or `localhost:` is a host and a port, not a protocol,
 * and treating it as a scheme is how a page address turned into `null`.
 */
export function normalizeBrowserUrl(raw: string): string | null {
  const value = String(raw ?? '').trim()
  if (!value) return null
  const hasScheme = /^(?:https?|file|javascript|data|about|ftp|ws|wss):/i.test(value)
  const candidate = hasScheme ? value : `https://${value}`
  try {
    const url = new URL(candidate)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.toString()
  } catch {
    return null
  }
}

/**
 * The expression `snapshot` evaluates in the page. Refs are attributes on the
 * real elements, so a later click is one lookup and no coordinate maths.
 */
export function browserSnapshotExpression(maxElements = MAX_ELEMENTS): string {
  return `(() => {
  const selector = 'a[href],button,input,textarea,select,summary,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="tab"],[role="switch"],[role="menuitem"],[role="option"],[contenteditable="true"],[tabindex]:not([tabindex="-1"])';
  const visible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    if (el.closest('[aria-hidden="true"]')) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
  };
  const label = (el) => {
    const raw = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('alt') || el.getAttribute('title') || el.innerText || (el.type !== 'password' && el.value) || '';
    return String(raw).trim().replace(/\\s+/g, ' ').slice(0, 120);
  };
  for (const old of document.querySelectorAll('[data-pi-ref]')) old.removeAttribute('data-pi-ref');
  const elements = [];
  let ref = 0;
  for (const el of document.querySelectorAll(selector)) {
    if (elements.length >= ${maxElements}) break;
    if (!visible(el)) continue;
    ref += 1;
    el.setAttribute('data-pi-ref', String(ref));
    const row = {
      ref,
      tag: el.tagName.toLowerCase(),
      name: label(el)
    };
    const role = el.getAttribute('role');
    if (role) row.role = role;
    const type = el.getAttribute('type');
    if (type) row.type = type;
    if (el.type !== 'password' && 'value' in el && typeof el.value === 'string' && el.value) row.value = el.value.slice(0, 120);
    if (el.tagName === 'A' && el.href) row.href = String(el.href).slice(0, 300);
    if (el.disabled) row.disabled = true;
    elements.push(row);
  }
  const body = document.body ? document.body.innerText : '';
  return {
    url: location.href,
    title: document.title || '',
    readyState: document.readyState,
    text: String(body || '').replace(/\\n{3,}/g, '\\n\\n').slice(0, 12000),
    elements
  };
})()`
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

/**
 * The box a step reported, or nothing when the page gave back something a ring
 * cannot be drawn on. An element that left the document measures `NaN` and a
 * hidden one measures 0×0; both mean "no target", not a point at the origin.
 */
function asTargetBox(value: unknown): BrowserTargetBox | null {
  const record = asRecord(value)
  const x = Number(record.x)
  const y = Number(record.y)
  const width = Number(record.width)
  const height = Number(record.height)
  if (![x, y, width, height].every((number) => Number.isFinite(number))) return null
  if (width <= 0 || height <= 0) return null
  return { x, y, width, height }
}

/**
 * The page-side box reader the element steps inline into their own scripts.
 *
 * It runs after `scrollIntoView` and before the page can react, inside the same
 * evaluation that performs the step, so the box describes the element that was
 * actually touched rather than whatever replaced it afterwards.
 */
const PAGE_BOX =
  '(node) => { const rect = node.getBoundingClientRect(); ' +
  'return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }; }'

function asBrowserSnapshot(value: unknown): BrowserSnapshot | null {
  const record = asRecord(value)
  if (!Array.isArray(record.elements)) return null
  const elements: BrowserElementSnapshot[] = []
  for (const raw of record.elements) {
    const item = asRecord(raw)
    const ref = typeof item.ref === 'number' ? item.ref : Number.parseInt(asString(item.ref), 10)
    if (!Number.isInteger(ref) || ref < 1) continue
    elements.push({
      ref,
      tag: asString(item.tag, 'element'),
      role: typeof item.role === 'string' ? item.role : undefined,
      name: typeof item.name === 'string' ? item.name : undefined,
      type: typeof item.type === 'string' ? item.type : undefined,
      value: typeof item.value === 'string' ? item.value : undefined,
      href: typeof item.href === 'string' ? item.href : undefined,
      disabled: item.disabled === true
    })
  }
  return {
    url: asString(record.url),
    title: asString(record.title),
    readyState: asString(record.readyState, 'unknown'),
    text: asString(record.text),
    elements
  }
}

/** Turn the page's snapshot into the model-facing reading, bounded. */
export function formatBrowserSnapshot(snapshot: BrowserSnapshot): string {
  const lines = [`URL: ${snapshot.url || '(unknown)'}`, `Title: ${snapshot.title || '(untitled)'}`, `Ready: ${snapshot.readyState}`]
  const text = snapshot.text.trim()
  if (text) lines.push('', 'Page text:', text)
  if (snapshot.elements.length === 0) {
    lines.push('', 'Interactive elements: none found. The page may still be loading or use a canvas.')
  } else {
    lines.push('', 'Interactive elements (refs are valid until the next snapshot):')
    for (const element of snapshot.elements) {
      let line = `[${element.ref}] ${element.tag}`
      if (element.role) line += ` role=${element.role}`
      if (element.type) line += ` type=${element.type}`
      if (element.name) line += ` "${element.name}"`
      if (element.value) line += ` value="${element.value}"`
      if (element.href) line += ` -> ${element.href}`
      if (element.disabled) line += ' (disabled)'
      lines.push(line)
    }
  }
  const combined = lines.join('\n')
  return combined.length > MAX_TEXT ? `${combined.slice(0, MAX_TEXT - 1)}…` : combined
}

export interface BrowserKeyInput {
  key: string
  code: string
  keyCode: number
  modifiers: number
  text?: string
}

const NAMED_KEYS: Record<string, Omit<BrowserKeyInput, 'modifiers'>> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 }
}

/** A key combo such as `enter` or `ctrl+shift+k` as CDP input fields. */
export function browserKeyInput(combo: string): BrowserKeyInput | null {
  const parts = String(combo ?? '')
    .toLowerCase()
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0) return null
  const keyName = parts.pop() as string
  let modifiers = 0
  for (const part of parts) {
    if (part === 'alt' || part === 'option') modifiers |= 1
    else if (part === 'ctrl' || part === 'control') modifiers |= 2
    else if (part === 'meta' || part === 'cmd' || part === 'command') modifiers |= 4
    else if (part === 'shift') modifiers |= 8
    else return null
  }
  const named = NAMED_KEYS[keyName]
  if (named) return { ...named, modifiers }
  if (/^[a-z]$/.test(keyName)) {
    return {
      key: keyName,
      code: `Key${keyName.toUpperCase()}`,
      keyCode: keyName.toUpperCase().charCodeAt(0),
      modifiers,
      text: modifiers === 0 || modifiers === 8 ? (modifiers === 8 ? keyName.toUpperCase() : keyName) : undefined
    }
  }
  if (/^[0-9]$/.test(keyName)) {
    return {
      key: keyName,
      code: `Digit${keyName}`,
      keyCode: 48 + Number(keyName),
      modifiers,
      text: modifiers === 0 ? keyName : undefined
    }
  }
  return null
}

/* ------------------------------------------------------------------ *
 * CDP transport
 * ------------------------------------------------------------------ */

interface BrowserTransport {
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string
  ): Promise<T>
  onMessage(listener: (message: CdpMessage) => void): () => void
  onClose(listener: () => void): () => void
  close(): void
}

export class CdpConnection implements BrowserTransport {
  private socket: WebSocketLike | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private readonly listeners = new Set<(message: CdpMessage) => void>()
  private readonly closeListeners = new Set<() => void>()
  closed = false

  async connect(url: string): Promise<void> {
    const Ctor = (globalThis as unknown as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket
    if (!Ctor) throw new Error('This build has no WebSocket client for the Chrome DevTools Protocol.')
    const socket = new Ctor(url)
    this.socket = socket
    try {
      await waitForSocketOpen(socket)
    } catch (error) {
      // The wait closed the socket; this connection is unusable either way, so
      // a later `send` refuses instead of writing into a dead client.
      if (this.socket === socket) this.socket = null
      this.closed = true
      throw error
    }
    socket.addEventListener('message', (event) => {
      const raw = event.data
      if (typeof raw !== 'string') return
      let message: CdpMessage
      try {
        message = JSON.parse(raw) as CdpMessage
      } catch {
        return
      }
      if (typeof message.id === 'number') {
        const pending = this.pending.get(message.id)
        if (!pending) return
        this.pending.delete(message.id)
        clearTimeout(pending.timer)
        if (message.error?.message) pending.reject(new Error(message.error.message))
        else pending.resolve(message.result ?? {})
        return
      }
      for (const listener of this.listeners) listener(message)
    })
    socket.addEventListener('close', () => {
      this.closed = true
      this.socket = null
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(new Error('The browser connection closed.'))
      }
      this.pending.clear()
      for (const listener of this.closeListeners) listener()
    })
  }

  onMessage(listener: (message: CdpMessage) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string
  ): Promise<T> {
    if (!this.socket || this.closed) return Promise.reject(new Error('The browser connection is closed.'))
    const id = this.nextId++
    const message: Record<string, unknown> = { id, method, params }
    if (sessionId) message.sessionId = sessionId
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} timed out.`))
      }, ACTION_TIMEOUT_MS)
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer
      })
      try {
        this.socket?.send(JSON.stringify(message))
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  close(): void {
    this.closed = true
    try {
      this.socket?.close()
    } catch {
      /* an already-closed socket has nothing to undo */
    }
    this.socket = null
  }
}

/**
 * The in-app Browser page's `<webview>` guest, driven through Electron's own
 * `webContents.debugger`. No port is exposed and no process is spawned: the
 * page the harness is reading is the page on screen in the right toolbar,
 * which is the point of the in-app target.
 */
class GuestTransport implements BrowserTransport {
  private readonly guest: WebContents
  private readonly listeners = new Set<(message: CdpMessage) => void>()
  private readonly closeListeners = new Set<() => void>()
  private closed = false

  constructor(guest: WebContents) {
    this.guest = guest
  }

  async connect(): Promise<void> {
    if (this.guest.isDestroyed()) throw new Error('The in-app Browser page is closed.')
    if (this.guest.debugger.isAttached()) {
      throw new Error('The in-app Browser page is already being debugged. Close its DevTools and try again.')
    }
    try {
      this.guest.debugger.attach('1.3')
    } catch (error) {
      throw new Error(
        `Could not attach to the in-app Browser page: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      )
    }
    this.guest.debugger.on('message', this.handleMessage)
    this.guest.debugger.once('detach', this.handleDetach)
  }

  private readonly handleMessage = (
    _event: unknown,
    method: string,
    params: unknown
  ): void => {
    const message: CdpMessage = { method, params: asRecord(params) }
    for (const listener of this.listeners) listener(message)
  }

  private readonly handleDetach = (): void => {
    this.closed = true
    for (const listener of this.closeListeners) listener()
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    _sessionId?: string
  ): Promise<T> {
    if (this.closed || this.guest.isDestroyed()) {
      return Promise.reject(new Error('The in-app Browser page is closed.'))
    }
    // Electron's debugger has no deadline of its own. A command the in-app page
    // never answers (a `Page.captureScreenshot` on a busy or hidden webview, for
    // one) used to hold the bridge request open until the caller's fetch gave up
    // at undici's 300 s headers timeout, and every queued browser action behind
    // it waited too. Bound it like the CDP socket transport does.
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        reject(new Error(`${method} timed out.`))
      }, ACTION_TIMEOUT_MS)
      this.guest.debugger.sendCommand(method, params).then(
        (value) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(value as T)
        },
        (error: unknown) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      )
    })
  }

  onMessage(listener: (message: CdpMessage) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }

  close(): void {
    this.closed = true
    if (this.guest.isDestroyed()) return
    this.guest.debugger.removeListener('message', this.handleMessage)
    this.guest.debugger.removeListener('detach', this.handleDetach)
    if (this.guest.debugger.isAttached()) {
      try {
        this.guest.debugger.detach()
      } catch {
        /* the page may already be gone */
      }
    }
  }
}

function findInAppGuest(): WebContents | null {
  for (const contents of webContents.getAllWebContents()) {
    if (!contents.isDestroyed() && contents.getType() === 'webview') return contents
  }
  return null
}

/* ------------------------------------------------------------------ *
 * One managed browser session
 * ------------------------------------------------------------------ */

interface RawTargetInfo {
  targetId?: unknown
  type?: unknown
  title?: unknown
  url?: unknown
}

class BrowserSession {
  readonly browser: 'chrome' | 'edge' | 'in-app'
  readonly port?: number
  readonly headless: boolean
  readonly connection: BrowserTransport
  private readonly inApp: boolean
  private readonly guest?: WebContents
  private readonly attached = new Map<string, string>()
  private readonly consoleEntries: ConsoleEntry[] = []
  private targets: BrowserUseTab[] = []
  private activeTargetId = ''
  closed = false

  constructor(
    browser: 'chrome' | 'edge' | 'in-app',
    port: number | undefined,
    headless: boolean,
    connection: BrowserTransport,
    inApp = false,
    guest?: WebContents
  ) {
    this.browser = browser
    this.port = port
    this.headless = headless
    this.connection = connection
    this.inApp = inApp
    this.guest = guest
    if (inApp) this.activeTargetId = 'app'
    this.connection.onMessage((message) => this.handleEvent(message))
    this.connection.onClose(() => {
      this.closed = true
      this.attached.clear()
    })
  }

  private delayWhileOpen(ms: number): Promise<void> {
    if (this.closed || ms <= 0) return Promise.resolve()
    return new Promise((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        offClose()
        resolve()
      }
      const timer = setTimeout(finish, ms)
      timer.unref?.()
      const offClose = this.connection.onClose(finish)
      if (this.closed) finish()
    })
  }

  async initialize(): Promise<void> {
    if (this.inApp) {
      // The guest is already the page target; there is nothing to discover or
      // attach. Enable the domains the shared actions use. No device-metrics
      // override here: the page must keep the panel's real size, or the reader
      // would be watching a 1280px layout squeezed into an 800px rail.
      await Promise.all([
        this.connection.send('Page.enable').catch(() => undefined),
        this.connection.send('Runtime.enable').catch(() => undefined),
        this.connection.send('Log.enable').catch(() => undefined)
      ])
      return
    }
    await this.connection.send('Target.setDiscoverTargets', { discover: true })
    await this.ensureTarget()
  }

  private handleEvent(message: CdpMessage): void {
    const params = message.params ?? {}
    // Target lifecycle detach/destroy events arrive at the browser level (with
    // no top-level `sessionId`); prune `this.attached` before the session guard.
    if (!this.inApp && message.method === 'Target.detachedFromTarget') {
      const detachedTargetId = asString(params.targetId)
      const detachedSessionId = asString(params.sessionId)
      if (detachedTargetId) this.attached.delete(detachedTargetId)
      if (detachedSessionId) {
        for (const [targetId, sessionId] of this.attached) {
          if (sessionId === detachedSessionId) this.attached.delete(targetId)
        }
      }
      return
    }
    if (!this.inApp && message.method === 'Target.targetDestroyed') {
      const destroyedTargetId = asString(params.targetId)
      if (destroyedTargetId) {
        this.attached.delete(destroyedTargetId)
        if (this.activeTargetId === destroyedTargetId) this.activeTargetId = ''
      }
      return
    }
    if (!this.inApp && !message.sessionId) return
    if (message.method === 'Runtime.consoleAPICalled') {
      const args = Array.isArray(params.args) ? params.args : []
      const text = args
        .map((arg) => {
          const record = asRecord(arg)
          if (typeof record.value === 'string') return record.value
          if (typeof record.value === 'number' || typeof record.value === 'boolean') return String(record.value)
          if (typeof record.description === 'string') return record.description
          return ''
        })
        .filter(Boolean)
        .join(' ')
      this.pushConsole({
        level: asString(params.type, 'log'),
        text: text.slice(0, 2_000)
      })
      return
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const details = asRecord(params.exceptionDetails)
      const exception = asRecord(details.exception)
      this.pushConsole({
        level: 'error',
        text: (asString(exception.description) || asString(details.text, 'Uncaught exception')).slice(0, 2_000),
        url: asString(details.url) || undefined,
        line: typeof details.lineNumber === 'number' ? details.lineNumber + 1 : undefined
      })
      return
    }
    if (message.method === 'Log.entryAdded') {
      const entry = asRecord(params.entry)
      this.pushConsole({
        level: asString(entry.level, 'info'),
        text: asString(entry.text).slice(0, 2_000),
        url: asString(entry.url) || undefined,
        line: typeof entry.lineNumber === 'number' ? entry.lineNumber : undefined
      })
    }
  }

  private pushConsole(entry: ConsoleEntry): void {
    this.consoleEntries.push(entry)
    if (this.consoleEntries.length > MAX_CONSOLE) {
      this.consoleEntries.splice(0, this.consoleEntries.length - MAX_CONSOLE)
    }
  }

  async refreshTargets(): Promise<BrowserUseTab[]> {
    if (this.inApp) {
      const alive = this.guest && !this.guest.isDestroyed()
      this.targets = [
        {
          id: 'app',
          title: (alive ? this.guest?.getTitle() : '') || '(in-app browser)',
          url: (alive ? this.guest?.getURL() : '') || '',
          active: true
        }
      ]
      return this.targets
    }
    const result = await this.connection.send<{ targetInfos?: RawTargetInfo[] }>('Target.getTargets')
    const targets: BrowserUseTab[] = []
    for (const raw of Array.isArray(result.targetInfos) ? result.targetInfos : []) {
      if (raw.type !== 'page') continue
      const id = asString(raw.targetId)
      if (!id) continue
      targets.push({
        id,
        title: asString(raw.title, '(untitled)'),
        url: asString(raw.url),
        active: id === this.activeTargetId
      })
    }
    this.targets = targets
    return targets
  }

  private async createTarget(): Promise<string> {
    const result = await this.connection.send<{ targetId?: unknown }>('Target.createTarget', {
      url: 'about:blank'
    })
    const targetId = asString(result.targetId)
    if (!targetId) throw new Error('The browser refused to open a tab.')
    return targetId
  }

  private async attach(targetId: string): Promise<{ targetId: string; sessionId: string }> {
    const known = this.attached.get(targetId)
    if (known) return { targetId, sessionId: known }
    const result = await this.connection.send<{ sessionId?: unknown }>('Target.attachToTarget', {
      targetId,
      flatten: true
    })
    const sessionId = asString(result.sessionId)
    if (!sessionId) throw new Error('The browser refused to attach to its tab.')
    this.attached.set(targetId, sessionId)
    await Promise.all([
      this.connection.send('Page.enable', {}, sessionId).catch(() => undefined),
      this.connection.send('Runtime.enable', {}, sessionId).catch(() => undefined),
      this.connection.send('Log.enable', {}, sessionId).catch(() => undefined),
      this.connection
        .send(
          'Emulation.setDeviceMetricsOverride',
          {
            width: DEFAULT_VIEWPORT.width,
            height: DEFAULT_VIEWPORT.height,
            deviceScaleFactor: 1,
            mobile: false
          },
          sessionId
        )
        .catch(() => undefined)
    ])
    return { targetId, sessionId }
  }

  async ensureTarget(): Promise<{ targetId: string; sessionId: string }> {
    if (this.inApp) return { targetId: 'app', sessionId: '' }
    if (this.activeTargetId) {
      const targets = await this.refreshTargets()
      if (targets.some((target) => target.id === this.activeTargetId)) {
        return this.attach(this.activeTargetId)
      }
      this.activeTargetId = ''
    }
    let targets = await this.refreshTargets()
    if (targets.length === 0) {
      const created = await this.createTarget()
      await this.refreshTargets()
      targets = this.targets
      if (!targets.some((target) => target.id === created)) {
        this.activeTargetId = created
        return this.attach(created)
      }
    }
    const target = targets[0]
    this.activeTargetId = target.id
    return this.attach(target.id)
  }

  private async pageSend<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<T> {
    const session = await this.ensureTarget()
    return this.connection.send<T>(method, params, this.inApp ? undefined : session.sessionId)
  }

  async evaluate<T = unknown>(expression: string, sessionId?: string): Promise<T> {
    if (expression.length > MAX_EXPRESSION) throw new Error('That script is too long.')
    const target = sessionId ?? (await this.ensureTarget()).sessionId
    const result = await this.connection.send<{
      result?: { value?: T; description?: string }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
      timeout: 10_000
    }, this.inApp ? undefined : target)
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ||
          result.exceptionDetails.text ||
          'The page script failed.'
      )
    }
    return result.result?.value as T
  }

  async snapshot(afterGesture = false): Promise<BrowserSnapshot> {
    // If a click closed its own tab, don't silently select and read another.
    const target = afterGesture && !this.inApp ? this.attached.get(this.activeTargetId) : undefined
    if (afterGesture && !this.inApp && !target) throw new Error('The tab is no longer attached.')
    const raw = await this.evaluate<unknown>(browserSnapshotExpression(), target)
    const snapshot = asBrowserSnapshot(raw)
    if (!snapshot) throw new Error('The page did not answer a snapshot.')
    return snapshot
  }

  async navigate(rawUrl: string): Promise<BrowserSnapshot> {
    const url = normalizeBrowserUrl(rawUrl)
    if (!url) throw new Error('Open needs an http or https URL.')
    const session = await this.ensureTarget()
    const loaded = this.waitForLoad(session.sessionId)
    await this.connection.send('Page.navigate', { url }, session.sessionId)
    await loaded.catch(() => undefined)
    await delay(150)
    return this.snapshot()
  }

  private waitForLoad(sessionId: string): Promise<void> {
    if (this.closed) return Promise.resolve()
    return new Promise((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        offMessage()
        offClose()
        resolve()
      }
      const timer = setTimeout(finish, NAV_TIMEOUT_MS)
      timer.unref?.()
      const offMessage = this.connection.onMessage((message) => {
        if (!this.inApp && message.sessionId !== sessionId) return
        if (message.method !== 'Page.loadEventFired' && message.method !== 'Page.frameStoppedLoading') return
        finish()
      })
      const offClose = this.connection.onClose(finish)
      if (this.closed) finish()
    })
  }

  async click(params: Record<string, unknown>): Promise<BrowserStep> {
    const selector = this.clickSelector(params)
    const message = selector.includes('[data-pi-ref=')
      ? `No element with that ref. Take a new snapshot.`
      : 'No element matches that selector.'
    const box = await this.evaluate<unknown>(`(() => {
      const box = ${PAGE_BOX};
      const el = ${selector};
      if (!el) throw new Error(${JSON.stringify(message)});
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const target = box(el);
      el.click();
      return target;
    })()`)
    const target = asTargetBox(box)
    return {
      message: `Clicked ${selector}.${params.snapshotAfter === true ? '' : ' Take a new snapshot to see the result.'}`,
      ...(target ? { target } : {})
    }
  }

  private clickSelector(params: Record<string, unknown>): string {
    const selector = typeof params.selector === 'string' ? params.selector.trim() : ''
    if (selector) {
      if (selector.length > 300) throw new Error('That selector is too long.')
      return `document.querySelector(${JSON.stringify(selector)})`
    }
    const ref = Number(params.ref)
    if (!Number.isInteger(ref) || ref < 1 || ref > MAX_ELEMENTS) {
      throw new Error('Click needs a ref from the latest snapshot or a CSS selector.')
    }
    return `document.querySelector('[data-pi-ref="${ref}"]')`
  }

  async typeText(params: Record<string, unknown>): Promise<BrowserStep> {
    const text = typeof params.text === 'string' ? params.text : ''
    if (!text) throw new Error('Type needs some text.')
    if (text.length > 8_000) throw new Error('That text is too long.')
    const selector = this.clickSelector(params)
    const clear = params.clear === true
    // The value is written in the page, never typed through `Input.insertText`
    // or `document.execCommand`: Electron's guest debugger crashes a hidden
    // webview's renderer when an input there is focused, and a minimised app
    // is a normal state for a background run. The native value setter plus the
    // input/change events is what a React field listens for; `clear` replaces
    // instead of appending.
    const typed = asRecord(await this.evaluate<unknown>(`(() => {
      const box = ${PAGE_BOX};
      const el = ${selector};
      if (!el) throw new Error('That field is not on the page any more. Take a new snapshot.');
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const value = ${JSON.stringify(text)};
      const replacing = ${clear ? 'true' : 'false'};
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
        const next = (replacing ? '' : el.value) + value;
        if (descriptor && descriptor.set) descriptor.set.call(el, next);
        else el.value = next;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { typed: true, target: box(el) };
      }
      if (el instanceof HTMLSelectElement) {
        el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { typed: true, target: box(el) };
      }
      if (el.isContentEditable) {
        el.textContent = (replacing ? '' : el.textContent || '') + value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return { typed: true, target: box(el) };
      }
      return { typed: false };
    })()`))
    if (typed.typed !== true) throw new Error('That element is not a text field.')
    if (params.submit === true) {
      // A form's own submit is what Enter would do, without a synthetic key
      // event the page might not see as trusted.
      const submitted = await this.evaluate<boolean>(`(() => {
        const el = ${selector};
        if (el && el.form && typeof el.form.requestSubmit === 'function') { el.form.requestSubmit(); return true; }
        return false;
      })()`)
      if (!submitted) await this.press('enter')
    }
    const target = asTargetBox(typed.target)
    return {
      message: `${clear ? 'Replaced the field with' : 'Typed'} ${text.length} characters${
        params.submit === true ? ' and submitted' : ''
      }.`,
      ...(target ? { target } : {})
    }
  }

  async press(combo: string): Promise<BrowserStep> {
    const input = browserKeyInput(combo)
    if (!input) throw new Error('That key combo is not supported. Use a key such as enter, tab, escape or ctrl+a.')
    // Where the key lands is the field the page has focused; a key sent to a
    // page with nothing focused has no target, and the pane only lights.
    const target = asTargetBox(
      await this.evaluate<unknown>(`(() => {
        const box = ${PAGE_BOX};
        const el = document.activeElement;
        if (!el || el === document.body) return null;
        return box(el);
      })()`).catch(() => null)
    )
    const base = {
      key: input.key,
      code: input.code,
      windowsVirtualKeyCode: input.keyCode,
      nativeVirtualKeyCode: input.keyCode,
      modifiers: input.modifiers
    }
    await this.pageSend('Input.dispatchKeyEvent', {
      ...base,
      type: 'keyDown',
      ...(input.text ? { text: input.text } : {})
    })
    await this.pageSend('Input.dispatchKeyEvent', { ...base, type: 'keyUp' })
    return { message: `Pressed ${combo}.`, ...(target ? { target } : {}) }
  }

  async scroll(direction: string, amount: number): Promise<string> {
    const step = Math.max(1, Math.min(20, Math.trunc(amount) || 3)) * 240
    const dx = direction === 'left' ? -step : direction === 'right' ? step : 0
    const dy = direction === 'up' ? -step : direction === 'down' ? step : 0
    if (dx === 0 && dy === 0) throw new Error('Scroll needs a direction: up, down, left or right.')
    const position = await this.evaluate<unknown>(
      `(() => { window.scrollBy(${dx}, ${dy}); return { x: Math.round(window.scrollX), y: Math.round(window.scrollY), height: document.documentElement.scrollHeight }; })()`
    )
    return `Scrolled ${direction}. ${JSON.stringify(asRecord(position))}`
  }

  async screenshot(): Promise<{ image: { data: string; mimeType: string }; text: string }> {
    const result = await this.pageSend<{ data?: unknown }>('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 80,
      fromSurface: true
    })
    const data = asString(result.data)
    if (!data) throw new Error('The browser did not return a screenshot.')
    if (Buffer.byteLength(data, 'base64') > MAX_SCREENSHOT_BYTES) {
      throw new Error('The screenshot is too large.')
    }
    const info = asRecord(
      await this.evaluate<unknown>(`({ title: document.title || '', url: location.href })`).catch(() => ({}))
    )
    return {
      image: { data, mimeType: 'image/jpeg' },
      text: `Screenshot of ${asString(info.title, '(untitled)')} at ${asString(info.url)}.`
    }
  }

  async consoleText(limit: number): Promise<string> {
    const entries = this.consoleEntries.slice(-Math.max(1, Math.min(MAX_CONSOLE, limit)))
    if (entries.length === 0) return 'No console messages captured since the browser attached.'
    return entries
      .map((entry) => {
        const where = entry.url ? ` (${entry.url}${entry.line ? `:${entry.line}` : ''})` : ''
        return `[${entry.level}] ${entry.text}${where}`
      })
      .join('\n')
      .slice(0, MAX_TEXT)
  }

  async switchTo(targetId: string): Promise<BrowserSnapshot> {
    if (this.inApp) throw new Error('The in-app Browser panel has one page. Use open to navigate it.')
    const targets = await this.refreshTargets()
    if (!targets.some((target) => target.id === targetId)) {
      throw new Error('That tab is not open any more.')
    }
    this.activeTargetId = targetId
    await this.attach(targetId)
    return this.snapshot()
  }

  async closeTarget(targetId: string): Promise<void> {
    if (this.inApp) throw new Error('The in-app Browser panel has one page. Use open to navigate it.')
    await this.connection.send('Target.closeTarget', { targetId })
    this.attached.delete(targetId)
    if (this.activeTargetId === targetId) this.activeTargetId = ''
    await this.refreshTargets()
  }

  async history(direction: 'back' | 'forward'): Promise<BrowserSnapshot> {
    const history = await this.pageSend<{
      currentIndex?: number
      entries?: { id?: unknown; url?: unknown; title?: unknown }[]
    }>('Page.getNavigationHistory')
    const entries = Array.isArray(history.entries) ? history.entries : []
    const index = typeof history.currentIndex === 'number' ? history.currentIndex : -1
    const next = direction === 'back' ? index - 1 : index + 1
    const entry = entries[next]
    const entryId = typeof entry?.id === 'number' ? entry.id : NaN
    if (!Number.isInteger(entryId)) return this.snapshot()
    const session = await this.ensureTarget()
    const loaded = this.waitForLoad(session.sessionId)
    await this.connection.send('Page.navigateToHistoryEntry', { entryId }, session.sessionId)
    await loaded.catch(() => undefined)
    await delay(150)
    return this.snapshot()
  }

  async reload(): Promise<BrowserSnapshot> {
    const session = await this.ensureTarget()
    const loaded = this.waitForLoad(session.sessionId)
    await this.connection.send('Page.reload', { ignoreCache: false }, session.sessionId)
    await loaded.catch(() => undefined)
    await delay(150)
    return this.snapshot()
  }

  async waitFor(params: Record<string, unknown>): Promise<BrowserSnapshot> {
    if (this.closed) throw new Error('The browser connection is closed.')
    const ms = Math.max(0, Math.min(10_000, Number(params.ms) || 0))
    const selector = typeof params.selector === 'string' ? params.selector.trim() : ''
    const text = typeof params.text === 'string' ? params.text.trim() : ''
    const timeout = Math.max(250, Math.min(30_000, Number(params.timeoutMs) || 10_000))
    const started = Date.now()
    if (selector || text) {
      while (!this.closed && Date.now() - started < timeout) {
        let found = false
        try {
          found = await this.evaluate<boolean>(
            `(() => {
              ${selector ? `if (document.querySelector(${JSON.stringify(selector)})) return true;` : ''}
              ${text ? `if ((document.body ? document.body.innerText : '').includes(${JSON.stringify(text)})) return true;` : ''}
              return false;
            })()`
          )
        } catch (error) {
          if (
            this.closed ||
            (error instanceof Error && /connection (?:is )?closed|page is closed/i.test(error.message))
          ) {
            throw error
          }
        }
        if (found) break
        if (this.closed) throw new Error('The browser connection is closed.')
        await this.delayWhileOpen(250)
      }
      if (this.closed) throw new Error('The browser connection is closed.')
    } else if (ms > 0) {
      await this.delayWhileOpen(ms)
      if (this.closed) throw new Error('The browser connection is closed.')
    }
    return this.snapshot()
  }

  tabs(): BrowserUseTab[] {
    return this.targets.map((target) => ({ ...target, active: target.id === this.activeTargetId }))
  }

  /**
   * Ask the browser to exit over CDP.
   *
   * A browser this app spawned is killed as a process tree instead. One adopted
   * from a stale DevToolsActivePort has no child process here, and closing only
   * the socket would leave Chromium running and owning the profile. The in-app
   * target is the app's own `<webview>`: `Browser.close` through its debugger
   * would close the app, so it is never asked.
   */
  async requestBrowserClose(): Promise<void> {
    if (this.inApp || this.closed) return
    // A browser that answers `Browser.close` normally drops the socket before
    // it replies; the ceiling keeps a wedged one from holding a stop for the
    // action timeout. The socket is closed afterwards either way.
    await Promise.race([
      this.connection.send('Browser.close').catch(() => undefined),
      delay(BROWSER_CLOSE_WAIT_MS)
    ])
  }

  async close(): Promise<void> {
    this.closed = true
    this.connection.close()
  }
}

/** How long a stop waits for a spawned browser to leave its process tree. */
const BROWSER_EXIT_WAIT_MS = 5_000

/**
 * Resolve when the child is gone, or when the wait ceiling passes. A browser
 * that will not die must not hold the app's shutdown open forever, and the
 * next launch has `clearPreviousBrowser` as its second guard.
 */
function waitForProcessExit(child: ChildProcess, timeoutMs = BROWSER_EXIT_WAIT_MS): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer)
      child.removeListener('exit', finish)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    if (timer.unref) timer.unref()
    child.once('exit', finish)
  })
}

/** The part of a session the service shuts down, named so a test can fake it. */
export interface BrowserShutdownTarget {
  requestBrowserClose(): Promise<void>
  close(): Promise<void>
}

/** The part of an adopted session the failed-adoption path needs to end it. */
export interface AdoptedBrowserTarget extends BrowserShutdownTarget {
  /**
   * Set when the debugging socket dropped. `Browser.close` normally drops the
   * socket before it replies, so a socket that closed during the request is
   * how a browser that answered is told apart from one that ignored it.
   */
  readonly closed: boolean
}

/**
 * Shut one browser down.
 *
 * A spawned browser is killed as a process tree. An adopted one has no child
 * here — it was found through a stale `DevToolsActivePort` — so its own
 * `Browser.close` is the only way to stop it; a socket close alone would leave
 * it alive and owning the profile, and Chromium's ProcessSingleton would then
 * hand every later launch to that process, which exits without a fresh port.
 */
export async function shutdownBrowser(
  session: BrowserShutdownTarget | null,
  child: ChildProcess | null,
  waitForExit: (child: ChildProcess) => Promise<void> = waitForProcessExit
): Promise<void> {
  if (session) {
    if (!child) await session.requestBrowserClose().catch(() => undefined)
    await session.close().catch(() => undefined)
  }
  if (child) {
    terminateBrowser(child)
    await waitForExit(child)
  }
}

/**
 * Give up on a browser adopted from a stale `DevToolsActivePort`.
 *
 * The session never became the service's, so a stop cannot reach it: asking it
 * to exit has to happen here, and before its socket is closed —
 * `requestBrowserClose` refuses once the session is closed. The answer is
 * whether the browser is known to be gone. A socket that was already down says
 * nothing about Chromium, and a browser that ignored the request may still own
 * the profile: its endpoint must then survive, or the next start cannot adopt
 * the survivor and a fresh launch is handed to it instead.
 */
export async function abandonAdoptedBrowser(session: AdoptedBrowserTarget): Promise<boolean> {
  if (session.closed) {
    await session.close().catch(() => undefined)
    return false
  }
  await session.requestBrowserClose().catch(() => undefined)
  const gone = session.closed
  await session.close().catch(() => undefined)
  return gone
}

function terminateBrowser(child: ChildProcess): void {
  const pid = child.pid
  if (!pid || child.exitCode !== null) return
  if (process.platform === 'win32') {
    // A Chromium browser is a process tree; killing the launcher alone leaves
    // renderers behind. `taskkill /T` is the async door to the whole tree.
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore'
    })
    killer.on('error', () => {
      try {
        child.kill()
      } catch {
        /* already gone */
      }
    })
    return
  }
  try {
    child.kill('SIGTERM')
  } catch {
    /* already gone */
  }
  const force = setTimeout(() => {
    try {
      child.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  }, 2_000)
  if (force.unref) force.unref()
}

async function waitForDevToolsPort(
  portFile: string,
  hasExited: () => boolean,
  stderrTail: () => string
): Promise<DevToolsEndpoint> {
  const deadline = Date.now() + START_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (hasExited()) {
      throw new Error(`The browser exited before it was ready.${stderrTail() ? `\n${stderrTail()}` : ''}`)
    }
    const text = await readFile(portFile, 'utf8').catch(() => '')
    const endpoint = parseDevToolsActivePort(text)
    if (endpoint) return endpoint
    await delay(100)
  }
  throw new Error(
    `The browser did not report a debugging port within ${Math.round(START_TIMEOUT_MS / 1000)} seconds.${stderrTail() ? `\n${stderrTail()}` : ''}`
  )
}

/* ------------------------------------------------------------------ *
 * Service
 * ------------------------------------------------------------------ */

function normalizeEngine(value: unknown): BrowserUseEngine {
  if (value === 'app' || value === 'chrome' || value === 'edge') return value
  return 'auto'
}

export class BrowserUseService {
  private readonly options: BrowserUseServiceOptions
  private session: BrowserSession | null = null
  private starting: Promise<BrowserSession> | null = null
  /**
   * The stop that is in flight. `ensure()` awaits it before starting, because
   * a browser that is still shutting down still owns the profile.
   */
  private stopping: Promise<void> | null = null
  private child: ChildProcess | null = null
  private lastError: string | undefined
  private idleTimer: NodeJS.Timeout | undefined
  private generation = 0
  private disposed = false

  constructor(options: BrowserUseServiceOptions) {
    this.options = options
  }

  private settings(): BrowserUseSettings {
    const raw = this.options.getSettings()
    return {
      engine: normalizeEngine(raw.engine),
      visible: raw.visible === true
    }
  }

  async status(): Promise<BrowserUseStatus> {
    const engine = this.settings().engine
    if (this.session && !this.session.closed) {
      await this.session.refreshTargets().catch(() => undefined)
      return {
        state: 'running',
        engine,
        browser: this.session.browser,
        headless: this.session.headless,
        port: this.session.port,
        tabs: this.session.tabs()
      }
    }
    if (this.starting) return { state: 'starting', engine }
    if (this.lastError) return { state: 'error', engine, error: this.lastError }
    return { state: 'stopped', engine }
  }

  async ensure(requestedUrl?: string): Promise<BrowserSession> {
    if (this.disposed) throw new Error('Browser Use is not available.')
    if (!this.options.getEnabled()) {
      throw new Error('Browser Use is turned off in Settings → Plugins.')
    }
    // A stop that is still closing the old browser owns the profile. Starting
    // beside it would be handed to the dying process by Chromium's
    // ProcessSingleton, which then exits without publishing a port. The loop
    // covers a second stop replacing the promise while this one waits.
    while (this.stopping) await this.stopping
    if (this.disposed) throw new Error('Browser Use is not available.')
    if (this.session && !this.session.closed) {
      this.armIdle()
      return this.session
    }
    if (this.starting) return this.starting
    const generation = this.generation
    this.starting = this.startInternal(generation, requestedUrl)
      .catch((error: unknown) => {
        // A failed start is a reading the Plugins page can show, including an
        // in-app panel that never appeared.
        if (generation === this.generation) {
          this.lastError = error instanceof Error ? error.message : String(error)
        }
        throw error
      })
      .finally(() => {
        this.starting = null
      })
    return this.starting
  }

  /**
   * The in-app target: reveal the Browser page in the right-hand tool panel,
   * wait for its `<webview>` guest, then drive that guest through Electron's
   * own debugger. The reader and the harness are looking at the same page.
   */
  private async startInApp(generation: number, requestedUrl?: string): Promise<BrowserSession> {
    const findGuest = () => this.options.findGuest?.() ?? findInAppGuest()
    let guest = findGuest()
    if (!guest) {
      this.options.openPanel?.(requestedUrl)
      const deadline = Date.now() + 10_000
      while (!guest && Date.now() < deadline) {
        if (generation !== this.generation) throw new Error('Browser Use was stopped.')
        await delay(150)
        guest = findGuest()
      }
    }
    if (!guest) {
      throw new Error(
        'The in-app Browser panel did not open. Open the Browser page from the toolbar and try again.'
      )
    }
    const transport = new GuestTransport(guest)
    await transport.connect()
    const session = new BrowserSession('in-app', undefined, false, transport, true, guest)
    try {
      await session.initialize()
    } catch (error) {
      await session.close()
      throw error
    }
    if (generation !== this.generation) {
      await session.close()
      throw new Error('Browser Use was stopped.')
    }
    this.session = session
    this.lastError = undefined
    this.armIdle()
    return session
  }

  private async startInternal(generation: number, requestedUrl?: string): Promise<BrowserSession> {
    const settings = this.settings()
    if (settings.engine === 'app') return this.startInApp(generation, requestedUrl)
    const candidate = this.options.findExecutable
      ? this.options.findExecutable(settings.engine)
      : resolveBrowserExecutable(settings.engine, browserExecutableCandidates())
    if (!candidate) {
      const wanted = settings.engine === 'auto' ? 'Chrome or Edge' : settings.engine === 'chrome' ? 'Chrome' : 'Edge'
      throw new Error(`Could not find ${wanted}. Install it or choose the other browser in Settings → Plugins.`)
    }
    const profileDir = path.join(this.options.userDataDir, 'browser-use', `${candidate.engine}-profile`)
    mkdirSync(profileDir, { recursive: true })
    const portFile = path.join(profileDir, 'DevToolsActivePort')

    // A browser this service no longer tracks may still be alive — a stop that
    // timed out, or an adopted browser from an earlier app process. Chromium's
    // ProcessSingleton hands a launch on the same profile to that process,
    // which then exits without writing a fresh port, so it is closed first.
    await this.clearPreviousBrowser()
    if (generation !== this.generation) throw new Error('Browser Use was stopped.')

    // A browser left running by a crashed app still owns this profile. Chrome
    // would hand the new launch to it and exit without writing a new port, so
    // the endpoint it already published is reused when it answers; a stale
    // file is deleted and a fresh browser starts.
    const existingText = await readFile(portFile, 'utf8').catch(() => '')
    const existingEndpoint = parseDevToolsActivePort(existingText)
    if (existingEndpoint) {
      const connection = new CdpConnection()
      // Until the generation check passes, the adopted browser is not this
      // service's session, so no stop can ever reach it. The catch below is
      // its only owner.
      let session: BrowserSession | null = null
      try {
        await connection.connect(`ws://127.0.0.1:${existingEndpoint.port}${existingEndpoint.path}`)
        session = new BrowserSession(candidate.engine, existingEndpoint.port, !settings.visible, connection)
        await session.initialize()
        if (generation !== this.generation) throw new Error('Browser Use was stopped.')
        this.session = session
        this.lastError = undefined
        this.armIdle()
        return session
      } catch (error) {
        // A half-built adoption leaves its socket open when `initialize` is
        // what failed, and closing only the socket would leave the adopted
        // browser running and owning the profile. Ask it to exit first — its
        // own `Browser.close`, not a child kill, because there is no child
        // here — and do it before `connection.close()`, since a closed
        // session refuses the request.
        const gone = session ? await abandonAdoptedBrowser(session) : true
        connection.close()
        if (!gone) {
          // It did not answer the close by dropping its socket, so it may
          // still own the profile. Deleting its endpoint would leave every
          // later launch handed to the survivor with no port to read; keep
          // the file so the next start can adopt it instead of spawning a
          // second instance beside it.
          throw error
        }
        // A stop keeps the endpoint too: a browser that looked closed may
        // still be on its way out, and the next start adopts a survivor
        // rather than being handed to one with nothing to read.
        if (generation !== this.generation) throw error
        await rm(portFile, { force: true }).catch(() => undefined)
      }
    }
    await rm(portFile, { force: true }).catch(() => undefined)

    const args = [
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-features=Translate,MediaRouter,OptimizationHints',
      '--mute-audio',
      `--window-size=${DEFAULT_VIEWPORT.width},${DEFAULT_VIEWPORT.height}`,
      ...(settings.visible ? [] : ['--headless=new']),
      'about:blank'
    ]
    // A stop may have landed after this start began; spawning now would put a
    // browser on the profile behind the stop's back.
    if (generation !== this.generation) throw new Error('Browser Use was stopped.')
    const child = spawn(candidate.executable, args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      // Chromium inherits proxy settings from the environment on some
      // machines; a managed browser should reach the same network the app
      // does, so only the caller's environment is used.
      env: this.options.environment?.() ?? { ...process.env }
    })
    this.child = child
    let exited = false
    let stderr = ''
    child.once('exit', () => {
      exited = true
    })
    child.once('error', (error) => {
      exited = true
      stderr = `${stderr}${error.message}`.slice(-4_000)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4_000)
    })

    try {
      const endpoint = await waitForDevToolsPort(portFile, () => exited, () => stderr.trim())
      if (generation !== this.generation) throw new Error('Browser Use was stopped.')
      const connection = new CdpConnection()
      await connection.connect(`ws://127.0.0.1:${endpoint.port}${endpoint.path}`)
      if (generation !== this.generation) {
        connection.close()
        throw new Error('Browser Use was stopped.')
      }
      const session = new BrowserSession(candidate.engine, endpoint.port, !settings.visible, connection)
      await session.initialize()
      if (generation !== this.generation) {
        await session.close()
        throw new Error('Browser Use was stopped.')
      }
      this.session = session
      this.lastError = undefined
      this.armIdle()
      return session
    } catch (error) {
      // A stop that interrupted this start is not a browser failure; the
      // service's next start should not read it as one.
      if (generation === this.generation) {
        this.lastError = error instanceof Error ? error.message : String(error)
      }
      if (this.child === child) this.child = null
      // A half-started browser that still owns the profile would swallow the
      // next launch as a second instance, so this failure is not reported
      // until its process tree is gone.
      terminateBrowser(child)
      await waitForProcessExit(child)
      throw error
    }
  }

  /**
   * Close whatever browser this service was still holding before a launch on
   * the same profile. Normally empty — `stop()` is awaited first — but a stale
   * child or an adopted session that outlived its generation must not be left
   * to answer for the new one.
   */
  private async clearPreviousBrowser(): Promise<void> {
    const child = this.child
    this.child = null
    const session = this.session
    this.session = null
    await shutdownBrowser(session, child)
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      void this.stop()
    }, IDLE_STOP_MS)
    if (this.idleTimer.unref) this.idleTimer.unref()
  }

  stop(): Promise<void> {
    this.generation += 1
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    const session = this.session
    this.session = null
    const child = this.child
    this.child = null
    const starting = this.starting
    // The promise is assigned synchronously, so an `ensure()` dispatched right
    // after the press waits for this stop rather than racing it.
    const run = (this.stopping ?? Promise.resolve())
      .then(() => this.stopResources(session, child, starting))
      .finally(() => {
        if (this.stopping === run) this.stopping = null
      })
    this.stopping = run
    return run
  }

  /**
   * Finish one stop. A start that was already in flight may spawn (or adopt)
   * after `stop()` took its snapshot, so it is awaited first and whatever it
   * left behind is closed too.
   */
  private async stopResources(
    session: BrowserSession | null,
    child: ChildProcess | null,
    starting: Promise<BrowserSession> | null
  ): Promise<void> {
    // Close what this stop already knows about first: a start that is waiting
    // for its browser then sees the process gone and fails at once, instead of
    // holding the stop for the rest of its start timeout.
    const closing = shutdownBrowser(session, child)
    if (starting) await starting.catch(() => undefined)
    const lateSession = this.session
    this.session = null
    const lateChild = this.child
    this.child = null
    await closing
    await shutdownBrowser(lateSession, lateChild)
  }

  dispose(): void {
    this.disposed = true
    void this.stop()
  }

  /**
   * One browser is shared by every conversation, so its actions run one at a
   * time. Two agents snapshotting and clicking at once would answer each other's
   * refs; the queue is what keeps an action atomic from the caller's side.
   */
  execute(
    action: string,
    params: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<BrowserActionResult> {
    const run = this.actionTail.then(() => this.executeNow(action, params, signal))
    this.actionTail = run.catch(() => undefined)
    return run
  }

  private actionTail: Promise<unknown> = Promise.resolve()

  private async executeNow(
    action: string,
    params: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<BrowserActionResult> {
    if (!BROWSER_ACTION_NAMES.includes(action as BrowserActionName)) {
      throw new Error(`Unknown browser action: ${action}`)
    }
    if (signal?.aborted) throw new Error('Browser Use was aborted.')
    const name = action as BrowserActionName
    // `open` starts the in-app panel at the requested page, so the webview has
    // somewhere to mount instead of opening blank and navigating again.
    const openUrl = name === 'open' ? normalizeBrowserUrl(String(params.url ?? '')) : null
    if (name === 'open' && !openUrl) throw new Error('Open needs an http or https URL.')
    const session = await this.ensure(openUrl ?? undefined)
    this.armIdle()
    let outcome: BrowserActionOutcome | null = null
    try {
      outcome = await this.runAction(session, name, params, openUrl)
      // Stay in the same queue entry so another caller cannot act between
      // the gesture and the requested reading. Never replay a successful
      // gesture if navigation destroys the evaluation context.
      if (params.snapshotAfter === true && (name === 'click' || name === 'type' || name === 'press')) {
        await delay(150)
        try {
          if (signal?.aborted || session.closed || this.session !== session || !this.options.getEnabled()) {
            return outcome.result
          }
          const snapshot = await session.snapshot(true)
          const text = outcome.result.text + '\n\nSnapshot after ' + name + ':\n' + formatBrowserSnapshot(snapshot)
          outcome.result.text = text.length > MAX_TEXT ? text.slice(0, MAX_TEXT - 1) + '…' : text
          outcome.result.details = { ...outcome.result.details, snapshotAfter: true }
        } catch {
          outcome.result.text += ' The page could not be read. Take a snapshot without repeating the action.'
        }
      }
      return outcome.result
    } finally {
      // A failed action announces too: an attempt the page refused is still the
      // agent working in the browser, and the pane says so even when there is no
      // element to draw a ring around.
      this.announce(name, session.browser, outcome?.target)
    }
  }

  /**
   * Tell the window one action finished. The panel is the only listener: it
   * keeps the in-app page's hint and drops the rest, because a Chrome or Edge
   * window is a window of its own and drawing over the panel would describe a
   * page the agent never touched.
   */
  private announce(
    action: BrowserActionName,
    browser: BrowserSession['browser'],
    target?: BrowserTargetBox
  ): void {
    this.options.onActivity?.({
      action,
      browser,
      at: Date.now(),
      ...(target ? { target } : {})
    })
  }

  private async runAction(
    session: BrowserSession,
    name: BrowserActionName,
    params: Record<string, unknown>,
    openUrl: string | null
  ): Promise<BrowserActionOutcome> {
    switch (name) {
      case 'open': {
        const snapshot = await session.navigate(openUrl as string)
        return { result: { text: formatBrowserSnapshot(snapshot), details: { action: name, url: snapshot.url } } }
      }
      case 'snapshot': {
        const snapshot = await session.snapshot()
        return { result: { text: formatBrowserSnapshot(snapshot), details: { action: name, url: snapshot.url } } }
      }
      case 'screenshot': {
        const shot = await session.screenshot()
        return { result: { text: shot.text, image: shot.image, details: { action: name } } }
      }
      case 'click': {
        const step = await session.click(params)
        return { result: { text: step.message, details: { action: name } }, ...(step.target ? { target: step.target } : {}) }
      }
      case 'type': {
        const step = await session.typeText(params)
        return { result: { text: step.message, details: { action: name } }, ...(step.target ? { target: step.target } : {}) }
      }
      case 'press': {
        const step = await session.press(String(params.key ?? ''))
        return { result: { text: step.message, details: { action: name } }, ...(step.target ? { target: step.target } : {}) }
      }
      case 'scroll': {
        const message = await session.scroll(String(params.direction ?? 'down'), Number(params.amount) || 3)
        return { result: { text: message, details: { action: name } } }
      }
      case 'evaluate': {
        const expression = typeof params.expression === 'string' ? params.expression : ''
        if (!expression.trim()) throw new Error('Evaluate needs an expression.')
        const value = await session.evaluate<unknown>(expression)
        const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? 'undefined'
        return {
          result: {
            text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text,
            details: { action: name }
          }
        }
      }
      case 'tabs': {
        const tabs = await session.refreshTargets()
        const lines = tabs.map((tab) => `${tab.active ? '*' : ' '} ${tab.id}  ${tab.title}  ${tab.url}`)
        return {
          result: {
            text: lines.length ? lines.join('\n') : 'No tabs are open.',
            details: { action: name, tabs }
          }
        }
      }
      case 'switch': {
        const targetId = typeof params.targetId === 'string' ? params.targetId : ''
        if (!targetId) throw new Error('Switch needs a tab id from the tabs action.')
        const snapshot = await session.switchTo(targetId)
        return { result: { text: formatBrowserSnapshot(snapshot), details: { action: name, targetId } } }
      }
      case 'close': {
        const targetId = typeof params.targetId === 'string' ? params.targetId : ''
        if (!targetId) throw new Error('Close needs a tab id from the tabs action.')
        await session.closeTarget(targetId)
        return { result: { text: `Closed ${targetId}.`, details: { action: name, targetId } } }
      }
      case 'back':
      case 'forward': {
        const snapshot = await session.history(name)
        return { result: { text: formatBrowserSnapshot(snapshot), details: { action: name } } }
      }
      case 'reload': {
        const snapshot = await session.reload()
        return { result: { text: formatBrowserSnapshot(snapshot), details: { action: name } } }
      }
      case 'wait': {
        const snapshot = await session.waitFor(params)
        return { result: { text: formatBrowserSnapshot(snapshot), details: { action: name } } }
      }
      case 'console': {
        const limit = Number(params.limit) || 50
        return { result: { text: await session.consoleText(limit), details: { action: name } } }
      }
    }
    throw new Error(`Unknown browser action: ${name}`)
  }
}

/* ------------------------------------------------------------------ *
 * Loopback bridge for the Pi tool extension
 * ------------------------------------------------------------------ */

const MAX_BRIDGE_BODY = 128 * 1024

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    'Cache-Control': 'no-store'
  })
  res.end(payload)
}

function safeTokenCompare(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_BRIDGE_BODY) throw new Error('Request payload exceeds maximum size.')
    chunks.push(buf)
  }
  if (total === 0) return {}
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  return asRecord(parsed)
}

/**
 * The token-guarded loopback door the generated Pi extension calls. It is one
 * server for the app, not one per process: every conversation shares the same
 * managed browser, so a second token would only be a second name for it.
 */
export class BrowserBridgeServer {
  private readonly service: BrowserUseService
  private readonly token = randomBytes(32).toString('base64url')
  private server: http.Server | null = null
  private listening: Promise<{ url: string; token: string }> | null = null
  private endpoint: { url: string; token: string } | null = null

  constructor(service: BrowserUseService) {
    this.service = service
  }

  async start(): Promise<{ url: string; token: string }> {
    if (this.endpoint) return this.endpoint
    if (this.listening) return this.listening
    this.listening = new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res).catch((error: unknown) => {
          if (!res.headersSent) {
            sendJson(res, 500, { error: error instanceof Error ? error.message : 'Internal browser bridge error' })
          }
        })
      })
      server.on('error', (error) => {
        if (!this.endpoint) {
          this.listening = null
          reject(error)
        }
      })
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (!address || typeof address === 'string') {
          server.close()
          this.listening = null
          reject(new Error('Could not bind the browser bridge to 127.0.0.1'))
          return
        }
        server.unref()
        this.server = server
        this.endpoint = { url: `http://127.0.0.1:${address.port}`, token: this.token }
        resolve(this.endpoint)
      })
    })
    return this.listening
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url?.split('?')[0] ?? ''
    if (req.method !== 'POST' || url !== '/v1/browser') {
      sendJson(res, 404, { error: 'Not found' })
      return
    }
    const auth = req.headers.authorization
    const provided = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    if (!provided || !safeTokenCompare(provided, this.token)) {
      sendJson(res, 401, { error: 'Unauthorized' })
      return
    }
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid JSON body' })
      return
    }
    const action = typeof body.action === 'string' ? body.action : ''
    try {
      // The service bounds every CDP command itself; a request signal here
      // would only leave a timer behind when a tool fails fast.
      const result = await this.service.execute(action, body)
      sendJson(res, 200, result)
    } catch (error) {
      sendJson(res, 200, { error: error instanceof Error ? error.message : String(error) })
    }
  }

  async dispose(): Promise<void> {
    const server = this.server
    this.server = null
    this.endpoint = null
    this.listening = null
    if (!server) return
    // A client that used keep-alive can hold the close callback open; these
    // two calls end those sockets first. Without them a test process exits
    // while libuv is still tearing the server down.
    server.closeIdleConnections?.()
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
  }
}
