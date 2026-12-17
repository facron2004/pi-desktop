import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { networkInterfaces } from 'node:os'
import { performance } from 'node:perf_hooks'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  AgentMessage,
  PiEvent,
  RemoteAccessDevice,
  RemoteAccessStatus,
  RemoteActivity,
  RemoteActivityRun,
  RemoteDialogRequest,
  RemoteServerInfo,
  RemoteSession,
  RemoteWorkspace,
  RemoteWorkspaceActivity,
  SessionMeta
} from '@shared/types'
import { isSideSessionKey, MAX_REMOTE_MESSAGE_CHARS, MAX_REMOTE_SESSION_NAME_CHARS } from '@shared/types'
import { getSessionRevision, listSessions, listSessionsForProjects, openSessionFile, readSessionConversation } from './sessions'
import type { SessionSupervisor } from './pi/supervisor'
import type { SettingsStore } from './settings'
import { properLockfile } from './proper-lockfile'

const PAIRING_TTL_MS = 3 * 60 * 1000
const MAX_DEVICES = 12
const MAX_REMOTE_STATE_FILE_BYTES = 64 * 1024
const PAIR_ATTEMPT_WINDOW_MS = 60_000
const MAX_PAIR_ATTEMPTS_PER_WINDOW = 8
const REMOTE_STATE_SYNC_MS = 1_000
const REMOTE_EVENT_STATE_CHECK_MS = 250
const REMOTE_STREAM_BATCH_MS = 16
const MAX_REMOTE_PENDING_EVENTS = 64
export const MAX_PAIR_ATTEMPT_SOURCES = 256
export const MAX_REMOTE_EVENT_STREAMS = 24
/** Max buffered bytes on one SSE response before the peer is treated as wedged. */
export const MAX_REMOTE_STREAM_BUFFER_BYTES = 1024 * 1024
/** Grace after a timed-out extension dialog deadline before pruning it locally. */
export const DIALOG_EXPIRY_GRACE_MS = 300
const MAX_PAIR_BODY_BYTES = 64 * 1024
export const MAX_REMOTE_MESSAGE_BODY_BYTES = 1024 * 1024
const MAX_REMOTE_HTTP_CONNECTIONS = 64
const REMOTE_HEADERS_TIMEOUT_MS = 15_000
const REMOTE_REQUEST_TIMEOUT_MS = 120_000
const MAX_REMOTE_MESSAGES = 100
const MAX_REMOTE_STRING = 16_000
const MAX_REMOTE_VALUE_CHARS = 64_000
const MAX_REMOTE_VALUE_NODES = 2_000
const REMOTE_CONTENT_OMITTED = '[Content omitted on mobile]'
/**
 * Keys that never reach the phone, at any depth.
 *
 * Paths and session identity are main-process facts the phone API never
 * exposes. `details`, `desktopUndo` and `patch` are the heavy half of a tool
 * result: undo evidence holds a file's before/after text (bounded at 128 KB
 * per file), and `details` carries edit patches and a subagent's child
 * transcripts — while the phone renders only `args` and `result`. They used
 * to spend the snapshot's 64K/2,000-node budget and the phone's localStorage
 * transcript cache, shortening the messages the reader does see.
 */
const REMOTE_OMITTED_KEYS = new Set([
  'ownerId',
  'sessionKey',
  'sessionFile',
  'cwd',
  'path',
  'filePath',
  'absolutePath',
  'details',
  'desktopUndo',
  'patch'
])
const MAX_DIALOG_TEXT = 2_000
/** More options than the phone's card can list are left to the desktop. */
const MAX_DIALOG_OPTIONS = 12
/** Total characters of option text the phone card will accept. */
const MAX_DIALOG_OPTIONS_CHARS = 4_000
/** A stream whose socket has been idle this long is considered dead. */
const REMOTE_STREAM_IDLE_MS = 60_000
const MAX_DIALOG_ANSWER_CHARS = 32_000
/** A phone-created conversation waits this long for Pi to write its JSONL. */
const REMOTE_REKEY_WAIT_MS = 15_000
/** Projects one `/api/activity` poll looks at; the home screen shows far fewer. */
const MAX_REMOTE_ACTIVITY_WORKSPACES = 24
/** Runs one `/api/activity` poll returns, newest first. */
const MAX_REMOTE_ACTIVITY_RUNS = 20
/**
 * How long one computed activity answer answers the polls that follow it.
 *
 * The phone polls every eight seconds, and the answer costs one `listSessions` per
 * project (twenty-four of them at the cap). A poll inside this window is answered
 * from the last answer — the whole body when the client is new, a bare `304` when
 * it already holds it, which is what an unchanged idle poll is.
 */
const ACTIVITY_ANSWER_TTL_MS = 10_000
/** Cache-Control per file group of the built phone shell (doc §5.1). */
const REMOTE_UI_NO_STORE = 'no-store'
const REMOTE_UI_IMMUTABLE_CACHE = 'public, max-age=31536000, immutable'
const REMOTE_UI_DAILY_CACHE = 'public, max-age=86400'
/**
 * MIME by extension. `X-Content-Type-Options: nosniff` makes a wrong entry
 * load-block instead of being sniffed, so this table is load-bearing.
 */
const REMOTE_UI_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon'
}
const REMOTE_UI_DEFAULT_MIME = 'application/octet-stream'

function remoteStateFingerprint(file: string): string {
  try {
    const stats = statSync(file, { bigint: true })
    return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw error
  }
}

interface RemoteValueBudget {
  chars: number
  nodes: number
  exhausted: boolean
}

export function hasRemoteEventStreamCapacity(activeStreams: number): boolean {
  return activeStreams < MAX_REMOTE_EVENT_STREAMS
}

export function configureRemoteHttpServer(server: Server): void {
  server.maxConnections = MAX_REMOTE_HTTP_CONNECTIONS
  server.headersTimeout = REMOTE_HEADERS_TIMEOUT_MS
  server.requestTimeout = REMOTE_REQUEST_TIMEOUT_MS
}

export function recordPairAttempt(
  attempts: Map<string, { count: number; resetsAt: number }>,
  address: string,
  now = Date.now()
): boolean {
  for (const [source, record] of attempts) {
    if (record.resetsAt <= now) attempts.delete(source)
  }

  const current = attempts.get(address)
  if (current) {
    if (current.count >= MAX_PAIR_ATTEMPTS_PER_WINDOW) return false
    current.count += 1
    return true
  }

  while (attempts.size >= MAX_PAIR_ATTEMPT_SOURCES) {
    const oldest = attempts.keys().next().value
    if (oldest === undefined) break
    attempts.delete(oldest)
  }
  attempts.set(address, { count: 1, resetsAt: now + PAIR_ATTEMPT_WINDOW_MS })
  return true
}

interface StoredDevice extends RemoteAccessDevice {
  tokenHash: string
}

interface PersistedRemoteState {
  enabled: boolean
  devices: StoredDevice[]
}

interface SessionRef {
  workspaceId: string
  sessionId: string
  cwd: string
  file: string
}

interface EventStream {
  deviceId: string
  workspaceId: string
  sessionId: string
  fileKey: string
  response: ServerResponse
  heartbeat: ReturnType<typeof setInterval>
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

export async function awaitRemoteDeviceAuthorization<T>(
  isAuthorized: () => boolean,
  action: () => Promise<T>
): Promise<T> {
  if (!isAuthorized()) throw new HttpError(401, 'This phone is no longer paired with Pi Desktop.')
  const result = await action()
  if (!isAuthorized()) throw new HttpError(401, 'This phone is no longer paired with Pi Desktop.')
  return result
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function pathKey(file: string): string {
  const resolved = path.resolve(file)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false
  }
  const [a, b] = parts
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/**
 * How likely a private address is the one a phone on the same Wi-Fi can reach.
 *
 * 172.16/12 is where WSL2, Hyper-V and Docker put their virtual switches, and
 * they usually enumerate first — a QR built from one of those is unroutable
 * from the phone even though it is technically private.
 */
function addressReachRank(address: string): number {
  const [first, second] = address.split('.').map(Number)
  if (first === 192 && second === 168) return 0
  if (first === 10) return 1
  if (first === 172 && second >= 16 && second <= 31) return 2
  return 3
}

function localIpv4Addresses(): string[] {
  const addresses = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === 'IPv4' && !entry.internal && isPrivateIpv4(entry.address))
    .map((entry) => entry.address)
  return [...new Set(addresses)].sort((left, right) => addressReachRank(left) - addressReachRank(right))
}

export function isPrivateClient(address?: string): boolean {
  if (!address) return false
  const normalized = address.toLowerCase()
  if (normalized === '::1') return true
  if (normalized.startsWith('::ffff:')) return isPrivateIpv4(normalized.slice('::ffff:'.length))
  if (/^(?:f[cd][0-9a-f]{2}|fe80):/.test(normalized)) return true
  return isPrivateIpv4(normalized)
}

export function safeRemoteValue(value: unknown, depth = 0): unknown {
  return sanitizeRemoteValue(value, depth, {
    chars: MAX_REMOTE_VALUE_CHARS,
    nodes: MAX_REMOTE_VALUE_NODES,
    exhausted: false
  })
}

/** Build the phone-safe copy of a blocking extension dialog, or null. */
function sanitizeDialogRequest(event: PiEvent): RemoteDialogRequest | null {
  const id = typeof event.id === 'string' ? event.id : ''
  if (!id) return null
  const method = String(event.method)
  if (method !== 'select' && method !== 'confirm' && method !== 'input' && method !== 'editor') return null
  const clip = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    return trimmed ? trimmed.slice(0, MAX_DIALOG_TEXT) : undefined
  }
  // A select is answered by echoing the option string the reader tapped — Pi
  // resolves the dialog with exactly that value — so options are forwarded
  // unmodified. A dialog the phone cannot show faithfully is left to the
  // desktop instead of being quietly trimmed into a different question.
  const optionText = Array.isArray(event.options)
    ? event.options.filter((option): option is string => typeof option === 'string' && option.trim().length > 0)
    : []
  const optionBudget = optionText.reduce((total, option) => total + option.length, 0)
  if (optionText.length > MAX_DIALOG_OPTIONS || optionBudget > MAX_DIALOG_OPTIONS_CHARS) return null
  const options = optionText.length > 0 ? optionText : undefined
  const timeout = typeof event.timeout === 'number' && Number.isFinite(event.timeout) && event.timeout > 0
    ? Math.round(event.timeout)
    : undefined
  return {
    type: 'remote_dialog_request',
    id,
    method,
    title: clip(event.title),
    message: clip(event.message),
    options,
    placeholder: clip(event.placeholder),
    prefill: clip(event.prefill),
    ...(timeout === undefined ? {} : { timeout })
  }
}

function sanitizeRemoteValue(value: unknown, depth: number, budget: RemoteValueBudget): unknown {
  if (budget.exhausted) return REMOTE_CONTENT_OMITTED
  if (budget.nodes <= 0) {
    budget.exhausted = true
    return REMOTE_CONTENT_OMITTED
  }
  budget.nodes -= 1
  if (typeof value === 'string') {
    const maximum = Math.min(MAX_REMOTE_STRING, budget.chars)
    if (maximum <= 0) {
      budget.exhausted = true
      return REMOTE_CONTENT_OMITTED
    }
    const truncated = value.length > maximum
    const result = truncated
      ? `${value.slice(0, Math.max(0, maximum - 1))}…`
      : value
    budget.chars -= result.length
    if (budget.chars === 0) budget.exhausted = true
    return result
  }
  if (!value || typeof value !== 'object') return value
  if (depth > 12) return '[Nested content omitted on mobile]'
  if (budget.chars <= 0) {
    budget.exhausted = true
    return REMOTE_CONTENT_OMITTED
  }
  if (!Array.isArray(value)) {
    const media = value as { type?: unknown; data?: unknown; mimeType?: unknown }
    const isImage = media.type === 'image' || (
      typeof media.data === 'string' &&
      typeof media.mimeType === 'string' &&
      /^image\//i.test(media.mimeType)
    )
    if (isImage) return { type: 'text', text: '[Image omitted on mobile]' }
  }
  if (Array.isArray(value)) {
    const result: unknown[] = []
    const length = Math.min(value.length, 100)
    for (let index = 0; index < length; index += 1) {
      const item = sanitizeRemoteValue(value[index], depth + 1, budget)
      result.push(item)
      if (budget.exhausted) {
        if (item !== REMOTE_CONTENT_OMITTED) result.push(REMOTE_CONTENT_OMITTED)
        break
      }
    }
    return result
  }

  const result: Record<string, unknown> = {}
  const type = (value as { type?: unknown }).type
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue
    if (budget.exhausted || budget.nodes <= 0 || key.length > budget.chars) {
      budget.exhausted = true
      Object.defineProperty(result, REMOTE_CONTENT_OMITTED, {
        value: true,
        enumerable: true,
        configurable: true,
        writable: true
      })
      break
    }
    if (
      (type === 'thinking' && (key === 'thinking' || key === 'thinkingSignature')) ||
      (type === 'thinking_delta' && key === 'delta') ||
      (type === 'thinking_end' && key === 'content')
    ) continue
    if (REMOTE_OMITTED_KEYS.has(key)) continue
    budget.chars -= key.length
    Object.defineProperty(result, key, {
      value: sanitizeRemoteValue((value as Record<string, unknown>)[key], depth + 1, budget),
      enumerable: true,
      configurable: true,
      writable: true
    })
    if (budget.exhausted) {
      Object.defineProperty(result, REMOTE_CONTENT_OMITTED, {
        value: true,
        enumerable: true,
        configurable: true,
        writable: true
      })
      break
    }
  }
  return result
}

export function formatRemoteBindError(error: unknown): Error {
  const err = error instanceof Error ? error : new Error(String(error))
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  const port = (error as { port?: number } | undefined)?.port
  const portLabel = typeof port === 'number' && port > 0 ? ` (port ${port})` : ''
  if (code === 'EADDRINUSE') {
    return new Error(`Remote access could not bind its local port${portLabel} because it is already in use.`)
  }
  if (code === 'EACCES') {
    return new Error(`Permission denied while starting the remote access server${portLabel}. Check firewall or port permissions.`)
  }
  if (code === 'EADDRNOTAVAIL') {
    return new Error('Remote access could not bind to a local network address. Check your network connection and try again.')
  }
  return err
}

/**
 * The only files the phone shell is served from `uiDirectory`, as a path
 * relative to it, or `null` for anything else.
 *
 * This is an allowlist, not a traversal filter: a probe for the source tree, a
 * build artefact that happens to sit in `uiDirectory`, or an encoded `../` is
 * not the app, and letting it fall through makes 401/404 the answer.
 */
function remoteUiFile(pathname: string): string | null {
  if (pathname === '/' || pathname === '/index.html') return 'index.html'
  if (pathname === '/manifest.webmanifest') return 'manifest.webmanifest'
  if (pathname === '/sw.js') return 'sw.js'
  if (pathname === '/favicon.svg') return 'favicon.svg'
  if (pathname === '/boot.css') return 'boot.css'
  if (pathname === '/apple-touch-icon.png') return 'apple-touch-icon.png'
  const asset = /^\/assets\/([\w.-]+)$/.exec(pathname)
  if (asset) return `assets/${asset[1]}`
  const icon = /^\/icons\/([\w.-]+)$/.exec(pathname)
  if (icon) return `icons/${icon[1]}`
  return null
}

/**
 * How long each part of the shell may be cached.
 *
 * `index.html`, the manifest and the worker carry no hash, so they must be
 * revalidated or a phone keeps launching the previous build. Hashed assets are
 * immutable forever; the icons keep a day so a changed mark still lands.
 */
function remoteUiCacheControl(relative: string): string {
  if (relative === 'index.html' || relative === 'manifest.webmanifest' || relative === 'sw.js') {
    return REMOTE_UI_NO_STORE
  }
  if (relative.startsWith('assets/')) return REMOTE_UI_IMMUTABLE_CACHE
  return REMOTE_UI_DAILY_CACHE
}

export class RemoteAccessService {
  private readonly stateFile: string
  private stateFingerprint: string | undefined
  private enabled = false
  private devices: StoredDevice[] = []
  private server: Server | null = null
  private port: number | undefined
  private lifecycle: Promise<void> = Promise.resolve()
  private error: string | undefined
  private pairing: { secret: string; expiresAt: number } | undefined
  private readonly pairAttempts = new Map<string, { count: number; resetsAt: number }>()
  // Keep only references needed to authorize active streams, not every session a phone browses.
  private readonly sessionRefs = new Map<string, SessionRef>()
  private readonly streams = new Set<EventStream>()
  private readonly pendingEvents = new Map<string, PiEvent[]>()
  /**
   * The blocking dialog a phone can still answer, keyed by the same
   * `pathKey(file)` the streams use. Written when an `extension_ui_request`
   * flows to a streamed session, cleared when any side answers it or the
   * run settles.
   */
  private readonly pendingDialogs = new Map<string, RemoteDialogRequest>()
  private readonly pendingDialogTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; keyRef: { key: string } }
  >()
  /** The last activity answer, for the polls inside `ACTIVITY_ANSWER_TTL_MS`. */
  private activityCache: { at: number; signature: string; body: string; etag: string } | null = null
  private readonly activeRekeys = new Set<() => void>()
  private streamBatchTimer: ReturnType<typeof setTimeout> | undefined
  private stateSyncTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private lastEventStateCheckAt = Number.NEGATIVE_INFINITY

  constructor(
    private readonly options: {
      userData: string
      uiDirectory: string
      settings: SettingsStore
      supervisor: SessionSupervisor
      customInstructions: (cwd: string) => string | undefined
      /** App version `/api/status` reports. Optional so tests may omit it. */
      version?: string
    }
  ) {
    this.stateFile = path.join(options.userData, 'remote-access.json')
  }

  async initialize(): Promise<RemoteAccessStatus> {
    this.readState()
    if (this.enabled) {
      let started = false
      try {
        await this.startServer()
        started = true
        const persisted = await this.persistState((current) => current)
        if (!persisted || !this.enabled) await this.stopServer()
        else this.newPairing()
      } catch (error) {
        this.enabled = false
        this.pairing = undefined
        this.error = error instanceof Error ? error.message : String(error)
        await this.stopServer()
        // Keep the user's on-disk opt-in preference when launch fails transiently
        // (e.g. offline before Wi-Fi associates or temporary bind failure).
        if (started) {
          await this.persistState((current) => ({ ...current, enabled: false }))
        }
      }
    }
    return this.status()
  }

  status(): RemoteAccessStatus {
    this.refreshStateFromDisk()
    const addresses = this.enabled && this.port
      ? localIpv4Addresses().map((address) => `http://${address}:${this.port}/`)
      : []
    const pairing = this.enabled ? this.currentPairing() : undefined
    const pairingUrl = pairing && addresses[0]
      ? `${addresses[0]}#pair=${encodeURIComponent(pairing.secret)}`
      : undefined
    return {
      enabled: this.enabled,
      urls: addresses,
      pairingUrl,
      pairingExpiresAt: pairingUrl ? pairing?.expiresAt : undefined,
      devices: this.devices.map(({ id, name, pairedAt }) => ({ id, name, pairedAt })),
      error: this.error ?? (this.enabled && !addresses.length ? 'No private IPv4 network address is available.' : undefined)
    }
  }

  async setEnabled(enabled: boolean): Promise<RemoteAccessStatus> {
    return this.enqueueLifecycle(async () => {
      this.error = undefined
      if (!enabled) {
        this.enabled = false
        this.pairing = undefined
        await this.stopServer()
        await this.persistState((current) => ({ ...current, enabled: false }))
        return this.status()
      }
      if (this.enabled && this.server) return this.status()

      try {
        await this.startServer()
        this.enabled = true
        this.pairing = undefined
        if (!await this.persistState((current) => ({ ...current, enabled: true }))) await this.stopServer()
        else this.newPairing()
      } catch (error) {
        this.enabled = false
        this.error = error instanceof Error ? error.message : String(error)
        await this.stopServer()
        await this.persistState((current) => ({ ...current, enabled: false }))
      }
      return this.status()
    })
  }

  newPairing(): RemoteAccessStatus {
    if (!this.enabled || !this.server) {
      this.error = 'Start remote access before creating a pairing code.'
      return this.status()
    }
    this.error = undefined
    this.pairing = {
      secret: randomBytes(24).toString('base64url'),
      expiresAt: Date.now() + PAIRING_TTL_MS
    }
    return this.status()
  }

  async revokeDevice(id: string): Promise<RemoteAccessStatus> {
    if (!await this.persistState((current) => ({
      ...current,
      devices: current.devices.filter((device) => device.id !== id)
    }))) await this.stopServer()
    return this.status()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.stateSyncTimer) clearTimeout(this.stateSyncTimer)
    this.stateSyncTimer = undefined
    this.clearPendingStreamEvents()
    this.clearAllPendingDialogs()
    await this.enqueueLifecycle(async () => {
      this.enabled = false
      await this.stopServer()
    })
  }

  private enqueueLifecycle<T>(action: () => Promise<T>): Promise<T> {
    const result = this.lifecycle.then(action)
    this.lifecycle = result.then(() => undefined, () => undefined)
    return result
  }

  private readState(): void {
    try {
      const fingerprint = remoteStateFingerprint(this.stateFile)
      const state = this.readPersistedState()
      this.stateFingerprint = fingerprint
      this.enabled = state.enabled
      this.devices = state.devices
    } catch {
      this.enabled = false
      this.devices = []
      this.error = 'Saved remote access settings could not be read.'
    }
  }

  private readPersistedState(): PersistedRemoteState {
    if (!existsSync(this.stateFile)) return { enabled: false, devices: [] }
    const stats = statSync(this.stateFile)
    if (!stats.isFile()) throw new Error('Saved remote access settings are not a file.')
    if (stats.size > MAX_REMOTE_STATE_FILE_BYTES) {
      throw new Error('Saved remote access settings exceed the size limit.')
    }
    const parsed = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<PersistedRemoteState>
    return {
      enabled: parsed.enabled === true,
      devices: Array.isArray(parsed.devices)
        ? parsed.devices.filter((device): device is StoredDevice =>
            typeof device?.id === 'string' &&
            typeof device.name === 'string' &&
            typeof device.pairedAt === 'number' &&
            typeof device.tokenHash === 'string'
          ).slice(0, MAX_DEVICES)
        : []
    }
  }

  private writeState(state: PersistedRemoteState): void {
    mkdirSync(path.dirname(this.stateFile), { recursive: true })
    const tempFile = `${this.stateFile}.${randomUUID()}.tmp`
    try {
      writeFileSync(tempFile, JSON.stringify(state), { mode: 0o600 })
      renameSync(tempFile, this.stateFile)
    } catch (error) {
      try {
        unlinkSync(tempFile)
      } catch {
        /* the temporary file may not have been created */
      }
      throw error
    }
  }

  private async withStateLock<T>(action: () => T | Promise<T>): Promise<T> {
    mkdirSync(path.dirname(this.stateFile), { recursive: true })
    const release = await properLockfile.lock(this.stateFile, {
      realpath: false,
      retries: { retries: 5, minTimeout: 10, maxTimeout: 40, factor: 2 }
    })
    try {
      return await action()
    } finally {
      await release()
    }
  }

  private async persistState(
    update: (current: PersistedRemoteState) => PersistedRemoteState
  ): Promise<boolean> {
    try {
      await this.withStateLock(() => {
        const next = update(this.readPersistedState())
        this.writeState(next)
        this.stateFingerprint = remoteStateFingerprint(this.stateFile)
        this.enabled = next.enabled
        this.devices = next.devices
        if (!next.enabled) this.pairing = undefined
        this.closeUnauthorizedStreams(next)
      })
      return true
    } catch (error) {
      if (error instanceof HttpError) {
        this.refreshStateFromDisk()
        throw error
      }
      console.error('[pi-desktop] remote access state update failed:', error)
      this.enabled = false
      this.pairing = undefined
      this.devices = []
      this.error = 'Remote access settings could not be saved. Remote access was stopped.'
      for (const stream of [...this.streams]) this.closeStream(stream)

      try {
        await this.withStateLock(() => {
          mkdirSync(path.dirname(this.stateFile), { recursive: true })
          try {
            writeFileSync(this.stateFile, JSON.stringify({ enabled: false, devices: [] }), { mode: 0o600 })
          } catch (writeError) {
            try {
              unlinkSync(this.stateFile)
            } catch {
              if (existsSync(this.stateFile)) throw writeError
            }
          }
        })
      } catch {
        this.error = 'Remote access is stopped for this session, but saved settings may restore access after restart.'
      }
      return false
    }
  }

  private closeUnauthorizedStreams(state: PersistedRemoteState): void {
    const deviceIds = new Set(state.devices.map((device) => device.id))
    for (const stream of [...this.streams]) {
      if (!state.enabled || !deviceIds.has(stream.deviceId)) this.closeStream(stream)
    }
  }

  private closeUnregisteredWorkspaceStreams(): void {
    for (const stream of [...this.streams]) {
      const ref = this.sessionRefs.get(stream.fileKey)
      if (
        !ref ||
        ref.workspaceId !== stream.workspaceId ||
        ref.sessionId !== stream.sessionId ||
        !this.isWorkspaceRegistered(ref.workspaceId, ref.cwd)
      ) this.closeStream(stream)
    }
  }

  private refreshStateFromDisk(): void {
    let state: PersistedRemoteState
    try {
      const fingerprint = remoteStateFingerprint(this.stateFile)
      if (fingerprint === this.stateFingerprint) return
      state = this.readPersistedState()
      this.stateFingerprint = fingerprint
    } catch {
      state = { enabled: false, devices: [] }
      this.error = 'Saved remote access settings could not be read.'
    }

    this.devices = state.devices
    this.closeUnauthorizedStreams(state)
    if (!state.enabled) {
      this.enabled = false
      this.pairing = undefined
      if (this.server) void this.stopServer().catch(() => {})
      return
    }

    this.enabled = this.server !== null
    if (this.enabled) this.error = undefined
  }

  private scheduleStateSync(): void {
    if (this.disposed || !this.server) return
    if (this.stateSyncTimer) clearTimeout(this.stateSyncTimer)
    this.stateSyncTimer = setTimeout(() => {
      this.stateSyncTimer = undefined
      if (this.disposed || !this.server) return
      this.refreshStateFromDisk()
      this.closeUnregisteredWorkspaceStreams()
      this.scheduleStateSync()
    }, REMOTE_STATE_SYNC_MS)
    this.stateSyncTimer.unref?.()
  }

  private currentPairing(): { secret: string; expiresAt: number } | undefined {
    if (this.pairing && this.pairing.expiresAt <= Date.now()) this.pairing = undefined
    return this.pairing
  }

  private async startServer(): Promise<void> {
    const addresses = localIpv4Addresses()
    if (!addresses.length) throw new Error('No private IPv4 network address is available.')

    const server = createServer((request, response) => {
      void this.handleRequest(request, response).catch((error: unknown) => {
        if (response.headersSent) {
          response.end()
          return
        }
        const status = error instanceof HttpError ? error.status : 500
        const message = error instanceof HttpError ? error.message : 'Remote request failed.'
        // An unexpected failure left no trace anywhere before; the phone only
        // saw the generic sentence and the desktop log said nothing.
        if (status === 500) console.error('[pi-desktop] remote access request failed:', error)
        this.sendJson(response, status, { error: message })
      })
    })
    configureRemoteHttpServer(server)
    const listening = new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening)
        reject(formatRemoteBindError(error))
      }
      const onListening = () => {
        server.off('error', onError)
        server.on('error', (error: Error) => {
          console.error('[pi-desktop] remote access server error:', error)
        })
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(0, '0.0.0.0')
    })
    await listening
    const address = server.address()
    if (!address || typeof address === 'string') {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      throw new Error('The remote access listener did not return a TCP port.')
    }

    this.server = server
    this.port = address.port
    this.enabled = true
    this.error = undefined
    this.options.supervisor.on('event', this.onRuntimeEvent)
    this.options.supervisor.on('rekey', this.onRuntimeRekey)
    // Any side may answer a forwarded dialog — the desktop included — so the
    // phone's copy must close on every answer, not only its own.
    this.options.supervisor.on('ui-responded', this.onUiResponded)
    this.scheduleStateSync()
  }

  private clearPendingDialogTimer(fileKey: string): void {
    const entry = this.pendingDialogTimers.get(fileKey)
    if (!entry) return
    clearTimeout(entry.timer)
    this.pendingDialogTimers.delete(fileKey)
  }

  private deletePendingDialog(fileKey: string): void {
    this.clearPendingDialogTimer(fileKey)
    this.pendingDialogs.delete(fileKey)
  }

  private clearAllPendingDialogs(): void {
    for (const entry of this.pendingDialogTimers.values()) clearTimeout(entry.timer)
    this.pendingDialogTimers.clear()
    this.pendingDialogs.clear()
  }

  private broadcastDialogClosed(fileKey: string, id: string): void {
    const data = JSON.stringify({ type: 'remote_dialog_closed', id })
    for (const stream of [...this.streams]) {
      if (stream.fileKey !== fileKey) continue
      this.writeStream(stream, `event: pi\ndata: ${data}\n\n`)
    }
  }

  private setPendingDialog(fileKey: string, dialog: RemoteDialogRequest): void {
    if (this.pendingDialogs.get(fileKey)?.id === dialog.id) return
    if (this.pendingDialogs.size >= 64 && !this.pendingDialogs.has(fileKey)) {
      const oldest = this.pendingDialogs.keys().next().value
      if (oldest !== undefined) this.deletePendingDialog(oldest)
    }
    this.clearPendingDialogTimer(fileKey)
    this.pendingDialogs.set(fileKey, dialog)
    if (typeof dialog.timeout === 'number' && Number.isFinite(dialog.timeout) && dialog.timeout > 0) {
      const keyRef = { key: fileKey }
      const timer = setTimeout(() => {
        const currentKey = keyRef.key
        this.pendingDialogTimers.delete(currentKey)
        if (this.pendingDialogs.get(currentKey)?.id !== dialog.id) return
        this.pendingDialogs.delete(currentKey)
        // Pi resolves timed-out dialogs on its own without a cancel record;
        // prune locally and tell phones to close the card without ever sending
        // a late respondUi.
        this.broadcastDialogClosed(currentKey, dialog.id)
      }, dialog.timeout + DIALOG_EXPIRY_GRACE_MS)
      timer.unref?.()
      this.pendingDialogTimers.set(fileKey, { timer, keyRef })
    }
  }

  private readonly onRuntimeRekey = (change: { from: string; to: string }): void => {
    const fromKey = pathKey(change.from)
    const toKey = pathKey(change.to)
    if (fromKey === toKey) return
    const dialog = this.pendingDialogs.get(fromKey)
    if (dialog) {
      this.pendingDialogs.delete(fromKey)
      this.pendingDialogs.set(toKey, dialog)
      const entry = this.pendingDialogTimers.get(fromKey)
      if (entry) {
        this.pendingDialogTimers.delete(fromKey)
        this.clearPendingDialogTimer(toKey)
        entry.keyRef.key = toKey
        this.pendingDialogTimers.set(toKey, entry)
      }
    }
  }

  private readonly onUiResponded = (payload: { ownerId: string; id: string }): void => {
    const fileKey = pathKey(payload.ownerId)
    const dialog = this.pendingDialogs.get(fileKey)
    if (!dialog || dialog.id !== payload.id) return
    this.deletePendingDialog(fileKey)
    this.broadcastDialogClosed(fileKey, payload.id)
  }

  private async stopServer(): Promise<void> {
    if (this.stateSyncTimer) clearTimeout(this.stateSyncTimer)
    this.stateSyncTimer = undefined
    this.options.supervisor.off('event', this.onRuntimeEvent)
    this.options.supervisor.off('rekey', this.onRuntimeRekey)
    this.options.supervisor.off('ui-responded', this.onUiResponded)
    for (const cancel of [...this.activeRekeys]) cancel()
    this.activeRekeys.clear()
    this.clearPendingStreamEvents()
    this.clearAllPendingDialogs()
    for (const stream of [...this.streams]) this.closeStream(stream)
    const server = this.server
    this.server = null
    this.port = undefined
    this.sessionRefs.clear()
    if (!server) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }

  private clearPendingStreamEvents(): void {
    if (this.streamBatchTimer) {
      clearTimeout(this.streamBatchTimer)
      this.streamBatchTimer = undefined
    }
    this.pendingEvents.clear()
  }

  private scheduleStreamFlush(): void {
    if (this.streamBatchTimer) return
    this.streamBatchTimer = setTimeout(() => {
      this.streamBatchTimer = undefined
      const keys = [...this.pendingEvents.keys()]
      for (const fileKey of keys) {
        this.flushPendingStreamEvents(fileKey)
      }
    }, REMOTE_STREAM_BATCH_MS)
    this.streamBatchTimer.unref?.()
  }

  private cloneRemoteEvent(event: PiEvent): PiEvent {
    if (
      event.type === 'message_update' &&
      event.assistantMessageEvent &&
      typeof event.assistantMessageEvent === 'object'
    ) {
      return {
        ...event,
        assistantMessageEvent: { ...(event.assistantMessageEvent as Record<string, unknown>) }
      }
    }
    return { ...event }
  }

  private isCoalescableRemoteEvent(event: PiEvent): boolean {
    if (event.type === 'message_delta' || event.type === 'tool_execution_update') return true
    if (event.type === 'message_update') {
      const sub = (event as { assistantMessageEvent?: { type?: string } }).assistantMessageEvent?.type
      return sub === 'text_delta' || sub === 'thinking_delta' || sub === 'toolcall_delta'
    }
    return false
  }

  private tryCoalesceRemoteEvent(last: PiEvent, next: PiEvent): boolean {
    if (last.type === 'message_delta' && next.type === 'message_delta') {
      if (typeof last.delta === 'string' && typeof next.delta === 'string') {
        ;(last as Record<string, unknown>).delta = last.delta + next.delta
        return true
      }
      return false
    }
    if (last.type === 'message_update' && next.type === 'message_update') {
      const lastSub = last.assistantMessageEvent as Record<string, unknown> | undefined
      const nextSub = next.assistantMessageEvent as Record<string, unknown> | undefined
      if (
        lastSub &&
        nextSub &&
        lastSub.type === nextSub.type &&
        lastSub.contentIndex === nextSub.contentIndex &&
        (lastSub.type === 'text_delta' || lastSub.type === 'thinking_delta' || lastSub.type === 'toolcall_delta') &&
        typeof lastSub.delta === 'string' &&
        typeof nextSub.delta === 'string'
      ) {
        lastSub.delta = (lastSub.delta as string) + (nextSub.delta as string)
        return true
      }
    }
    return false
  }

  private flushPendingStreamEvents(fileKey: string): void {
    const queue = this.pendingEvents.get(fileKey)
    if (!queue || queue.length === 0) return
    this.pendingEvents.delete(fileKey)
    if (this.pendingEvents.size === 0 && this.streamBatchTimer) {
      clearTimeout(this.streamBatchTimer)
      this.streamBatchTimer = undefined
    }
    for (const event of queue) {
      this.dispatchRuntimeEventToStreams(fileKey, event)
    }
  }

  private dispatchRuntimeEventToStreams(fileKey: string, rawEvent: PiEvent): void {
    const matchingStreams = [...this.streams].filter((stream) => stream.fileKey === fileKey)
    if (!matchingStreams.length) return

    // A different app instance may revoke a phone or remove its workspace.
    // Keep checks frequent while streaming without putting a synchronous stat
    // on every token; the state-sync timer remains the fallback when idle.
    const now = performance.now()
    if (now - this.lastEventStateCheckAt >= REMOTE_EVENT_STATE_CHECK_MS) {
      this.lastEventStateCheckAt = now
      this.refreshStateFromDisk()
    }
    const ref = this.sessionRefs.get(fileKey)
    const activeStreams = matchingStreams.filter((stream) => this.streams.has(stream))
    if (!activeStreams.length || !this.enabled || !this.server) return

    if (!ref || !this.isWorkspaceRegistered(ref.workspaceId, ref.cwd)) {
      for (const stream of activeStreams) this.closeStream(stream)
      return
    }

    const authorizedStreams = activeStreams.filter((stream) => {
      if (stream.workspaceId === ref.workspaceId && stream.sessionId === ref.sessionId) return true
      this.closeStream(stream)
      return false
    })
    if (!authorizedStreams.length) return

    let event = rawEvent
    if (event.type === 'extension_ui_request') {
      const method = String(event.method)
      if (!['select', 'confirm', 'input', 'editor'].includes(method)) return
      // A dialog is forwardable, but the phone must only ever see the dialog
      // itself: the approval payload, session keys and path fields stay in
      // the main process. `pendingDialogs` also rides on /api/session so a
      // reconnecting phone re-renders it.
      const dialog = sanitizeDialogRequest(event)
      if (!dialog) return
      this.setPendingDialog(fileKey, dialog)
      event = dialog as unknown as PiEvent
    } else if (event.type === 'agent_settled') {
      this.deletePendingDialog(fileKey)
    }
    const data = JSON.stringify(safeRemoteValue(event))
    for (const stream of authorizedStreams) {
      if (!this.streams.has(stream)) continue
      this.writeStream(stream, `event: pi\ndata: ${data}\n\n`)
    }
  }

  private readonly onRuntimeEvent = (payload: { ownerId: string; event: PiEvent }): void => {
    // With no stream, only dialog creation and cleanup survive until reconnect.
    if (this.streams.size === 0 && payload.event.type !== 'extension_ui_request' &&
        payload.event.type !== 'agent_settled') return
    if (isSideSessionKey(payload.ownerId) || this.options.supervisor.sessionInfo?.(payload.ownerId)?.role === 'side') {
      return
    }
    const fileKey = pathKey(payload.ownerId)
    // Track blocking dialogs even when no phone stream is currently open, so a
    // phone opening or reconnecting to `/api/session` can still render & answer it.
    if (payload.event.type === 'extension_ui_request') {
      const dialog = sanitizeDialogRequest(payload.event)
      if (dialog) this.setPendingDialog(fileKey, dialog)
    } else if (payload.event.type === 'agent_settled') {
      this.deletePendingDialog(fileKey)
    }

    if (this.streams.size === 0) return
    let hasTargetStream = false
    for (const stream of this.streams) {
      if (stream.fileKey === fileKey) {
        hasTargetStream = true
        break
      }
    }
    if (!hasTargetStream) return

    if (!this.isCoalescableRemoteEvent(payload.event)) {
      this.flushPendingStreamEvents(fileKey)
      this.dispatchRuntimeEventToStreams(fileKey, payload.event)
      return
    }

    let queue = this.pendingEvents.get(fileKey)
    if (!queue) {
      queue = []
      this.pendingEvents.set(fileKey, queue)
    }
    if (payload.event.type === 'tool_execution_update' && payload.event.toolCallId) {
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        const item = queue[i]
        if (item.type === 'tool_execution_update' && item.toolCallId === payload.event.toolCallId) {
          queue[i] = this.cloneRemoteEvent(payload.event)
          this.scheduleStreamFlush()
          return
        }
      }
    }
    const last = queue[queue.length - 1]
    if (last && this.tryCoalesceRemoteEvent(last, payload.event)) {
      this.scheduleStreamFlush()
      return
    }
    if (queue.length >= MAX_REMOTE_PENDING_EVENTS) {
      this.flushPendingStreamEvents(fileKey)
      queue = []
      this.pendingEvents.set(fileKey, queue)
    }
    queue.push(this.cloneRemoteEvent(payload.event))
    this.scheduleStreamFlush()
  }

  /**
   * Write one SSE frame.
   *
   * `write() === false` means the socket buffer passed its high-water mark: a
   * brief burst should drain rather than drop the stream. A peer that stops
   * draining altogether, however, would grow the main-process buffer without
   * bound, so close the stream once queued bytes exceed the cap.
   */
  private writeStream(stream: EventStream, chunk: string): void {
    if (stream.response.writableEnded || stream.response.destroyed) {
      this.closeStream(stream)
      return
    }
    const queued = typeof stream.response.writableLength === 'number' ? stream.response.writableLength : 0
    if (queued + Buffer.byteLength(chunk, 'utf8') > MAX_REMOTE_STREAM_BUFFER_BYTES) {
      this.closeStream(stream, true)
      return
    }
    stream.response.write(chunk)
    if (
      typeof stream.response.writableLength === 'number' &&
      stream.response.writableLength > MAX_REMOTE_STREAM_BUFFER_BYTES
    ) {
      this.closeStream(stream, true)
    }
  }

  private closeStream(stream: EventStream, force = false): void {
    if (!this.streams.delete(stream)) return
    clearInterval(stream.heartbeat)
    if (![...this.streams].some((active) => active.fileKey === stream.fileKey)) {
      this.sessionRefs.delete(stream.fileKey)
      this.pendingEvents.delete(stream.fileKey)
    }
    stream.response.end()
    if (force && typeof stream.response.destroy === 'function') {
      stream.response.destroy()
    }
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.setSecurityHeaders(response)
    this.refreshStateFromDisk()
    if (!this.enabled || !this.server) throw new HttpError(503, 'Remote access is turned off.')
    if (!isPrivateClient(request.socket.remoteAddress)) throw new HttpError(403, 'Local network access only.')

    const hostHeader = request.headers.host ?? ''
    let hostname: string
    try {
      hostname = new URL(`http://${hostHeader}`).hostname
    } catch {
      throw new HttpError(400, 'Invalid host header.')
    }
    const hosts = new Set(localIpv4Addresses())
    if (hostname !== 'localhost' && hostname !== '127.0.0.1' && !hosts.has(hostname)) {
      throw new HttpError(421, 'This address is not served by Pi Desktop.')
    }

    const url = new URL(request.url ?? '/', `http://${hostHeader}`)
    if (request.method === 'GET' && await this.serveUi(url.pathname, response)) return

    if (request.method === 'POST' && url.pathname === '/api/pair') {
      this.requireSameOrigin(request)
      await this.pairDevice(request, response)
      return
    }

    const device = this.authenticate(request)
    if (request.method === 'GET' && url.pathname === '/api/status') {
      // Deliberately answers from the device row the token resolved to, never
      // `this.status()`: that carries the pairing URL and its one-time secret.
      const info: RemoteServerInfo = {
        name: 'Pi Desktop',
        version: this.options.version ?? 'unknown',
        device,
        pairedDevices: this.devices.length,
        capabilities: { activity: true, rename: true }
      }
      this.sendJson(response, 200, info)
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/activity') {
      await this.sendActivity(request, response, device.id)
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/home') {
      // The phone's home screen needs the projects, their conversations and what is
      // moving. It used to ask three endpoints and list every project twice (once
      // per conversation list, once for the activity): one answer, one listing a
      // project, one round trip.
      const registered = this.registeredWorkspaces()
      const workspaces: RemoteWorkspace[] = registered.map(({ id, name, icon, iconColor }) => ({
        id,
        name,
        icon,
        iconColor
      }))
      const sessions: Record<string, RemoteSession[]> = {}
      const runs: RemoteActivityRun[] = []
      const counts: RemoteWorkspaceActivity[] = []
      const limited = registered.slice(0, MAX_REMOTE_ACTIVITY_WORKSPACES)
      // One listing answers every project; the per-project listing it replaces
      // was one call each, which is what the home screen's wait used to be.
      const listedByWorkspace = await this.listWorkspaceSessions(device.id, limited)
      for (const workspace of limited) {
        this.requireActiveWorkspace(workspace.id, workspace.path)
        const listed = listedByWorkspace.get(workspace.id) ?? []
        sessions[workspace.id] = listed.map((session) => this.projectSession(session))
        const projection = this.projectActivity(workspace, listed)
        runs.push(...projection.runs)
        counts.push(projection.counts)
      }
      runs.sort((left, right) => right.updatedAt - left.updatedAt)
      const activity: RemoteActivity = {
        checkedAt: Date.now(),
        runs: runs.slice(0, MAX_REMOTE_ACTIVITY_RUNS),
        workspaces: counts
      }
      this.requireActiveDevice(device.id)
      this.sendJson(response, 200, { workspaces, sessions, activity })
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/workspaces') {
      const workspaces: RemoteWorkspace[] = this.registeredWorkspaces().map(
        ({ id, name, icon, iconColor }) => ({ id, name, icon, iconColor })
      )
      this.requireActiveDevice(device.id)
      this.sendJson(response, 200, { workspaces })
      return
    }

    const workspaceSessions = /^\/api\/workspaces\/([^/]+)\/sessions$/.exec(url.pathname)
    if (request.method === 'GET' && workspaceSessions) {
      let workspaceId: string
      try {
        workspaceId = decodeURIComponent(workspaceSessions[1])
      } catch {
        throw new HttpError(400, 'Invalid workspace id.')
      }
      const workspace = this.getWorkspace(workspaceId)
      const listed = await this.awaitWorkspaceAction(device.id, workspace, () =>
        listSessions(workspace.path, undefined, { reuse: true })
      )
      const sessions = listed.map((session) => this.projectSession(session))
      this.requireActiveDevice(device.id)
      this.requireActiveWorkspace(workspace.id, workspace.path)
      this.sendJson(response, 200, { sessions })
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/session') {
      const workspaceId = url.searchParams.get('workspaceId') ?? ''
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const workspace = this.getWorkspace(workspaceId)
      const ref = await this.awaitWorkspaceAction(device.id, workspace, () => this.resolveSession(workspaceId, sessionId))
      const opened = await openSessionFile(ref.file)
      if (!opened) throw new HttpError(404, 'Conversation not found in this project.')
      let messages: AgentMessage[]
      let historyTruncated: boolean
      try {
        this.requireActiveSession(device.id, ref)
        const conversation = await this.awaitSessionAction(device.id, ref, () =>
          readSessionConversation(opened.target, opened.handle)
        )
        messages = conversation.messages
        historyTruncated = conversation.historyTruncated
      } finally {
        await opened.handle.close().catch(() => {})
      }
      this.requireActiveSession(device.id, ref)
      const recentMessages = messages.slice(-MAX_REMOTE_MESSAGES)
      const sanitizedNewestFirst = safeRemoteValue([...recentMessages].reverse()) as unknown[]
      const safeMessages = sanitizedNewestFirst
        .filter((message): message is AgentMessage =>
          Boolean(message && typeof message === 'object' && !Array.isArray(message))
        )
        .reverse()
      const truncated =
        historyTruncated ||
        messages.length > MAX_REMOTE_MESSAGES ||
        safeMessages.length < recentMessages.length
      this.requireActiveSession(device.id, ref)
      const sessionInfo = this.options.supervisor.sessionInfo(ref.file)
      const pendingDialog = this.pendingDialogs.get(pathKey(ref.file)) ?? null
      this.sendJson(response, 200, {
        messages: safeMessages,
        truncated,
        isRunning: sessionInfo?.running ?? false,
        waitingForDesktop: Boolean(pendingDialog),
        pendingDialog
      })
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/events') {
      const workspaceId = url.searchParams.get('workspaceId') ?? ''
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const workspace = this.getWorkspace(workspaceId)
      const ref = await this.awaitWorkspaceAction(device.id, workspace, () => this.resolveSession(workspaceId, sessionId))
      this.requireActiveSession(device.id, ref)
      this.openEventStream(device.id, ref, response)
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/message') {
      this.requireSameOrigin(request)
      await this.sendMessage(request, response, device.id)
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/stop') {
      this.requireSameOrigin(request)
      await this.stopSession(request, response, device.id)
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/dialog') {
      this.requireSameOrigin(request)
      await this.answerDialog(request, response, device.id)
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/session/name') {
      this.requireSameOrigin(request)
      await this.renameSession(request, response, device.id)
      return
    }

    throw new HttpError(404, 'Remote endpoint not found.')
  }

  private async serveUi(pathname: string, response: ServerResponse): Promise<boolean> {
    const relative = remoteUiFile(pathname)
    if (!relative) return false
    const root = path.resolve(this.options.uiDirectory)
    const file = path.resolve(root, relative)
    if (!file.startsWith(`${root}${path.sep}`)) return false

    try {
      const content = await readFile(file)
      const extension = path.extname(file).toLowerCase()
      response.writeHead(200, {
        'Content-Type': REMOTE_UI_MIME[extension] ?? REMOTE_UI_DEFAULT_MIME,
        'Cache-Control': remoteUiCacheControl(relative)
      })
      response.end(content)
      return true
    } catch {
      throw new HttpError(404, 'The mobile interface is not built yet.')
    }
  }

  private setSecurityHeaders(response: ServerResponse): void {
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('X-Frame-Options', 'DENY')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
    )
  }

  private sendJson(response: ServerResponse, status: number, value: unknown): void {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify(value))
  }

  /** An answer body written as it was cached, with the tag that names it. */
  private sendJsonBody(response: ServerResponse, status: number, body: string, etag?: string): void {
    response.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      ...(etag ? { ETag: etag } : {})
    })
    response.end(body)
  }

  private requireSameOrigin(request: IncomingMessage): void {
    const origin = request.headers.origin
    const host = request.headers.host
    if (!origin || !host) throw new HttpError(403, 'A same-origin request is required.')
    try {
      const parsed = new URL(origin)
      if (parsed.protocol !== 'http:' || parsed.host.toLowerCase() !== host.toLowerCase()) {
        throw new HttpError(403, 'A same-origin request is required.')
      }
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(403, 'A same-origin request is required.')
    }
  }

  private authenticate(request: IncomingMessage): RemoteAccessDevice {
    const header = request.headers.authorization ?? ''
    const match = /^Bearer ([A-Za-z0-9_-]{32,})$/.exec(header)
    if (!match) throw new HttpError(401, 'This phone is not paired with Pi Desktop.')
    const digest = Buffer.from(sha256(match[1]), 'hex')
    const device = this.devices.find((candidate) => {
      const expected = Buffer.from(candidate.tokenHash, 'hex')
      return expected.length === digest.length && timingSafeEqual(expected, digest)
    })
    if (!device) throw new HttpError(401, 'This phone is no longer paired with Pi Desktop.')
    return { id: device.id, name: device.name, pairedAt: device.pairedAt }
  }

  private requireActiveDevice(deviceId: string): void {
    if (!this.isDeviceAuthorized(deviceId)) {
      throw new HttpError(401, 'This phone is no longer paired with Pi Desktop.')
    }
  }

  private requireActiveWorkspace(workspaceId: string, cwd: string): void {
    if (!this.isWorkspaceRegistered(workspaceId, cwd)) {
      throw new HttpError(404, 'This project is no longer registered.')
    }
  }

  private isWorkspaceRegistered(workspaceId: string, cwd: string): boolean {
    return this.registeredWorkspaces().some(
      (workspace) => workspace.id === workspaceId && pathKey(workspace.path) === pathKey(cwd)
    )
  }

  private registeredWorkspaces(): ReturnType<SettingsStore['get']>['workspaces'] {
    const settings = this.options.settings as SettingsStore & {
      getRegisteredWorkspaces?: () => ReturnType<SettingsStore['get']>['workspaces']
    }
    return settings.getRegisteredWorkspaces?.() ?? settings.get().workspaces
  }

  private requireActiveSession(deviceId: string, ref: SessionRef): void {
    this.requireActiveDevice(deviceId)
    this.requireActiveWorkspace(ref.workspaceId, ref.cwd)
  }

  private async awaitWorkspaceAction<T>(
    deviceId: string,
    workspace: { id: string; path: string },
    action: () => Promise<T>
  ): Promise<T> {
    this.requireActiveDevice(deviceId)
    this.requireActiveWorkspace(workspace.id, workspace.path)
    const result = await action()
    this.requireActiveDevice(deviceId)
    this.requireActiveWorkspace(workspace.id, workspace.path)
    return result
  }

  private awaitSessionAction<T>(
    deviceId: string,
    ref: SessionRef,
    action: () => Promise<T>
  ): Promise<T> {
    return this.awaitWorkspaceAction(deviceId, { id: ref.workspaceId, path: ref.cwd }, action)
  }

  private isDeviceAuthorized(deviceId: string): boolean {
    this.refreshStateFromDisk()
    return this.enabled && this.server !== null && this.devices.some((device) => device.id === deviceId)
  }

  private awaitDeviceAction<T>(deviceId: string, action: () => Promise<T>): Promise<T> {
    return awaitRemoteDeviceAuthorization(
      () => this.isDeviceAuthorized(deviceId),
      action
    )
  }

  private async pairDevice(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const address = request.socket.remoteAddress ?? 'unknown'
    const now = Date.now()
    if (!recordPairAttempt(this.pairAttempts, address, now)) {
      throw new HttpError(429, 'Too many pairing attempts. Try again in a minute.')
    }

    const body = await this.readJson(request)
    this.refreshStateFromDisk()
    if (!this.enabled || !this.server) throw new HttpError(503, 'Remote access is turned off.')
    const candidate = typeof body.secret === 'string' ? body.secret : ''
    const pairing = this.currentPairing()
    if (!pairing || !candidate || candidate.length !== pairing.secret.length) {
      throw new HttpError(401, 'This pairing code has expired or was already used.')
    }
    const candidateBytes = Buffer.from(candidate)
    const secretBytes = Buffer.from(pairing.secret)
    if (candidateBytes.length !== secretBytes.length || !timingSafeEqual(candidateBytes, secretBytes)) {
      throw new HttpError(401, 'This pairing code has expired or was already used.')
    }
    // Consume the in-memory one-time code before the first await so concurrent
    // requests cannot both validate it while the device registry is written.
    this.pairing = undefined
    const accessToken = randomBytes(32).toString('base64url')
    const id = randomUUID()
    const rawName = typeof body.deviceName === 'string' ? body.deviceName : ''
    const name = rawName.replace(/[\r\n\u0000-\u001f]/g, ' ').trim().slice(0, 40) || 'Mobile device'
    const device: StoredDevice = { id, name, pairedAt: now, tokenHash: sha256(accessToken) }
    if (!await this.persistState((current) => {
      if (!current.enabled) throw new HttpError(503, 'Remote access is turned off.')
      if (current.devices.length >= MAX_DEVICES) {
        throw new HttpError(409, 'Remove a paired phone before adding another.')
      }
      return { ...current, devices: [...current.devices, device] }
    })) {
      void this.stopServer().catch(() => {})
      throw new HttpError(503, 'Remote access settings could not be saved.')
    }
    this.pairAttempts.delete(address)
    this.sendJson(response, 200, {
      accessToken,
      device: { id: device.id, name: device.name, pairedAt: device.pairedAt }
    })
  }

  private async readJson(
    request: IncomingMessage,
    maxBytes = MAX_PAIR_BODY_BYTES
  ): Promise<Record<string, unknown>> {
    const declaredLength = Number(request.headers['content-length'] ?? 0)
    if (declaredLength > maxBytes) throw new HttpError(413, 'Request body is too large.')
    const chunks: Buffer[] = []
    let length = 0
    for await (const chunk of request) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      length += bytes.length
      if (length > maxBytes) throw new HttpError(413, 'Request body is too large.')
      chunks.push(bytes)
    }
    try {
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid')
      return value as Record<string, unknown>
    } catch {
      throw new HttpError(400, 'Invalid JSON request.')
    }
  }

  /** One conversation as the phone's list shows it. */
  private projectSession(session: SessionMeta): RemoteSession {
    return {
      id: session.id,
      name: session.name,
      preview: session.preview,
      updatedAt: session.updatedAt,
      messageCount: session.messageCount,
      model: session.model,
      isRunning: this.isSessionRunning(session.file)
    }
  }

  /** What one project contributes to the activity answer. */
  private projectActivity(
    workspace: { id: string; path: string },
    listed: readonly SessionMeta[]
  ): { runs: RemoteActivityRun[]; counts: RemoteWorkspaceActivity } {
    const runs: RemoteActivityRun[] = []
    let running = 0
    let updatedAt: number | null = null
    for (const session of listed) {
      const isRunning = this.isSessionRunning(session.file)
      const waitingForDesktop = this.pendingDialogs.has(pathKey(session.file))
      if (isRunning) running += 1
      if (updatedAt === null || session.updatedAt > updatedAt) updatedAt = session.updatedAt
      if (!isRunning && !waitingForDesktop) continue
      runs.push({
        workspaceId: workspace.id,
        sessionId: session.id,
        name: session.name,
        preview: session.preview,
        isRunning,
        waitingForDesktop,
        updatedAt: session.updatedAt
      })
    }
    return { runs, counts: { id: workspace.id, sessions: listed.length, running, updatedAt } }
  }

  private getWorkspace(id: string) {
    const workspace = this.registeredWorkspaces().find((item) => item.id === id)
    if (!workspace) throw new HttpError(404, 'Project not found.')
    return workspace
  }

  private async resolveSession(workspaceId: string, sessionId: string): Promise<SessionRef> {
    if (!sessionId) throw new HttpError(400, 'Conversation id is required.')
    const workspace = this.getWorkspace(workspaceId)
    // The phone asks this after every settle and every reconnect, so it answers
    // from the kept listing: the file it names is still read below, from its
    // verified handle, so the conversation's content is never stale — only the
    // row that finds it is reused.
    const session = (await listSessions(workspace.path, undefined, { reuse: true })).find(
      (item) => item.id === sessionId
    )
    if (!session) throw new HttpError(404, 'Conversation not found in this project.')
    return { workspaceId: workspace.id, sessionId: session.id, cwd: workspace.path, file: session.file }
  }

  private isSessionRunning(file: string): boolean {
    return this.options.supervisor.sessionInfo(file)?.running ?? false
  }

  /**
   * Every given workspace's conversations, from one listing.
   *
   * `/api/home` and `/api/activity` answer every registered project at once —
   * twenty-four at the cap. Listing one project at a time paid the listing's
   * fixed cost (the sessions root's own `stat`, `realpath` and `readdir`, the
   * folder resolution, the folder's `realpath`) once per project, one after
   * another: measured 508–545 ms for 24 projects of 60 conversations on the
   * gate's fixture, against 151–183 ms for the one call. A project whose folder
   * cannot be read contributes no rows, the same rule the per-project route
   * gave it, and the projects are still validated around the listing so a
   * workspace unregistered while it runs ends the answer.
   */
  private async listWorkspaceSessions(
    deviceId: string,
    workspaces: readonly { id: string; path: string }[]
  ): Promise<Map<string, SessionMeta[]>> {
    const groups = new Map<string, SessionMeta[]>()
    const idsByPath = new Map<string, string[]>()
    for (const workspace of workspaces) {
      groups.set(workspace.id, [])
      const key = pathKey(workspace.path)
      const ids = idsByPath.get(key)
      if (ids) ids.push(workspace.id)
      else idsByPath.set(key, [workspace.id])
    }
    this.requireActiveDevice(deviceId)
    let listed: SessionMeta[]
    try {
      listed = await listSessionsForProjects(
        workspaces.map((workspace) => workspace.path),
        undefined,
        { reuse: true }
      )
    } catch {
      listed = []
    }
    this.requireActiveDevice(deviceId)
    for (const meta of listed) {
      const ids = idsByPath.get(pathKey(meta.cwd))
      if (!ids) continue
      for (const id of ids) groups.get(id)!.push(meta)
    }
    return groups
  }

  /**
   * GET /api/activity: what is moving, for the phone's home screen.
   *
   * A read-only projection over the session index and the supervisor's own
   * state. It never calls `ensure`, because glancing at the home screen must not
   * start Pi for a conversation whose JSONL merely exists. A project whose
   * sessions cannot be listed is reported empty instead of failing the poll:
   * one unreadable folder is not a reason to hide every other project.
   */
  private async sendActivity(
    request: IncomingMessage,
    response: ServerResponse,
    deviceId: string
  ): Promise<void> {
    // What the answer depends on, read without listing a project: the session
    // index's revision, the projects on offer, the runs in flight and the dialogs
    // waiting. An unchanged signature answers the last answer (or a 304). The tag
    // kept below is the signature *after* the listing, because the listing is what
    // fills the index: the poll after it sees that revision and matches.
    const lookupSignature = this.activitySignature()
    const now = Date.now()
    const cached =
      this.activityCache &&
      this.activityCache.signature === lookupSignature &&
      now - this.activityCache.at < ACTIVITY_ANSWER_TTL_MS
        ? this.activityCache
        : null
    if (cached) {
      this.requireActiveDevice(deviceId)
      const incoming = typeof request.headers['if-none-match'] === 'string' ? request.headers['if-none-match'] : ''
      if (incoming && incoming === cached.etag) {
        response.writeHead(304, { ETag: cached.etag })
        response.end()
        return
      }
      this.sendJsonBody(response, 200, cached.body, cached.etag)
      return
    }
    const checkedAt = now
    const runs: RemoteActivityRun[] = []
    const workspaces: RemoteWorkspaceActivity[] = []
    const registered = this.registeredWorkspaces().slice(0, MAX_REMOTE_ACTIVITY_WORKSPACES)
    const listedByWorkspace = await this.listWorkspaceSessions(deviceId, registered)
    for (const workspace of registered) {
      const sessions = listedByWorkspace.get(workspace.id) ?? []
      const projection = this.projectActivity(workspace, sessions)
      runs.push(...projection.runs)
      workspaces.push(projection.counts)
    }
    // The phone lists what is moving right now; the rest is the project page's job.
    runs.sort((left, right) => right.updatedAt - left.updatedAt)
    const activity: RemoteActivity = {
      checkedAt,
      runs: runs.slice(0, MAX_REMOTE_ACTIVITY_RUNS),
      workspaces
    }
    const signature = this.activitySignature()
    const body = JSON.stringify(activity)
    const etag = `"${createHash('sha1').update(signature).update(body).digest('hex').slice(0, 20)}"`
    this.activityCache = { at: now, signature, body, etag }
    this.requireActiveDevice(deviceId)
    this.sendJsonBody(response, 200, body, etag)
  }

  /** What an activity answer depends on, read without listing a project. */
  private activitySignature(): string {
    const workspaces = this.registeredWorkspaces().slice(0, MAX_REMOTE_ACTIVITY_WORKSPACES)
    const sessionInfo = this.options.supervisor.sessionInfo?.bind(this.options.supervisor)
    const activeRuns = (this.options.supervisor.runningKeys?.() ?? []).filter((key) =>
      sessionInfo ? sessionInfo(key)?.running === true : true
    )
    const dialogs = [...this.pendingDialogs.entries()]
      .map(([fileKey, dialog]) => `${fileKey}:${dialog.id}`)
      .sort()
      .join(',')
    return [
      getSessionRevision(),
      workspaces.map((workspace) => workspace.id).join(','),
      activeRuns.sort().join(','),
      dialogs
    ].join('|')
  }

  private openEventStream(
    deviceId: string,
    ref: SessionRef,
    response: ServerResponse
  ): void {
    if (!hasRemoteEventStreamCapacity(this.streams.size)) {
      throw new HttpError(429, 'Too many live conversation connections.')
    }
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Connection': 'keep-alive',
      'Cache-Control': 'no-cache, no-transform'
    })
    response.write('retry: 2000\n\n')
    // eslint-disable-next-line prefer-const -- its single assignment is below; the heartbeat above reads it first.
    let stream: EventStream | undefined
    const heartbeat = setInterval(() => {
      if (stream) this.writeStream(stream, ': keep-alive\n\n')
    }, 20_000)
    stream = {
      deviceId,
      workspaceId: ref.workspaceId,
      sessionId: ref.sessionId,
      fileKey: pathKey(ref.file),
      response,
      heartbeat
    }
    stream.heartbeat.unref?.()
    this.streams.add(stream)
    this.sessionRefs.set(stream.fileKey, ref)
    response.on('close', () => this.closeStream(stream))
    // A phone that leaves the network without a FIN keeps a socket the server
    // still believes in, and each one holds one of the 24 stream slots. An
    // idle socket is closed so a dead peer cannot lock the live stream out for
    // the rest of the session.
    response.socket?.setTimeout(REMOTE_STREAM_IDLE_MS, () => this.closeStream(stream))
  }

  /**
   * The supervisor's own refusal is the one a reader can act on ("This
   * conversation is already open in another Pi Desktop process."), so it is
   * kept instead of being flattened into a generic 500.
   */
  private sessionActionError(error: unknown, fallback: string): HttpError {
    if (error instanceof HttpError) return error
    return new HttpError(503, error instanceof Error && error.message ? error.message : fallback)
  }

  private async sendMessage(
    request: IncomingMessage,
    response: ServerResponse,
    deviceId: string
  ): Promise<void> {
    const body = await this.awaitDeviceAction(deviceId, () =>
      this.readJson(request, MAX_REMOTE_MESSAGE_BODY_BYTES)
    )
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
    const message = typeof body.message === 'string' ? body.message.trim() : ''
    if (!message || message.length > MAX_REMOTE_MESSAGE_CHARS) {
      throw new HttpError(400, `Enter a message up to ${MAX_REMOTE_MESSAGE_CHARS.toLocaleString()} characters.`)
    }

    const workspace = this.getWorkspace(workspaceId)
    if (!sessionId) {
      // An empty session id starts a new conversation in the workspace: the
      // scheduled-task draft pattern, with the rekey hand-back so the phone
      // can open the conversation it just created instead of refreshing.
      await this.sendToNewConversation(response, deviceId, workspace, message)
      return
    }
    const ref = await this.awaitWorkspaceAction(deviceId, workspace, () => this.resolveSession(workspaceId, sessionId))
    const started = await this.awaitSessionAction(
      deviceId,
      ref,
      () => this.options.supervisor.ensure({
        sessionKey: ref.file,
        cwd: ref.cwd,
        sessionFile: ref.file,
        customInstructions: this.options.customInstructions(ref.cwd)
      })
    )
    if (!started.ok) throw new HttpError(503, started.error ?? 'Pi could not start for this conversation.')

    try {
      await this.awaitSessionAction(
        deviceId,
        ref,
        () => this.options.supervisor.request(
          ref.file,
          'prompt',
          { message, streamingBehavior: 'steer' },
          900_000,
          { sourceAction: 'remote-send', uiSessionId: ref.file },
          () => this.requireActiveSession(deviceId, ref)
        )
      )
    } catch (error) {
      throw this.sessionActionError(error, 'Pi could not take the message.')
    }
    this.sendJson(response, 200, { ok: true })
  }

  /** POST /api/stop: the same deliberate stop the desktop's session bar performs. */
  private async stopSession(
    request: IncomingMessage,
    response: ServerResponse,
    deviceId: string
  ): Promise<void> {
    const body = await this.awaitDeviceAction(deviceId, () =>
      this.readJson(request, MAX_PAIR_BODY_BYTES)
    )
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const workspace = this.getWorkspace(workspaceId)
    const ref = await this.awaitWorkspaceAction(deviceId, workspace, () => this.resolveSession(workspaceId, sessionId))
    try {
      await this.awaitSessionAction(deviceId, ref, () => this.options.supervisor.stop(ref.file))
    } catch (error) {
      throw this.sessionActionError(error, 'Pi could not stop this conversation.')
    }
    this.sendJson(response, 200, { ok: true })
  }

  /**
   * POST /api/session/name: the same rename the sidebar performs.
   *
   * Most of the work is Pi's: a hot conversation is renamed over its own
   * process, a cold one gets one `session_info` line appended. The body checks
   * here are what keeps a phone from turning a rename into a path operation.
   */
  private async renameSession(
    request: IncomingMessage,
    response: ServerResponse,
    deviceId: string
  ): Promise<void> {
    const body = await this.awaitDeviceAction(deviceId, () =>
      this.readJson(request, MAX_PAIR_BODY_BYTES)
    )
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const raw = typeof body.name === 'string' ? body.name : ''
    const name = raw.trim()
    if (!name) throw new HttpError(400, 'Enter a name for this conversation.')
    if (name.length > MAX_REMOTE_SESSION_NAME_CHARS) {
      throw new HttpError(400, 'That name is too long.')
    }

    const workspace = this.getWorkspace(workspaceId)
    const ref = await this.awaitWorkspaceAction(deviceId, workspace, () => this.resolveSession(workspaceId, sessionId))
    let renamed: boolean
    try {
      renamed = await this.awaitSessionAction(deviceId, ref, () => this.renameOnDisk(ref, name))
    } catch (error) {
      throw this.sessionActionError(error, 'Pi could not rename this conversation.')
    }
    if (!renamed) throw new HttpError(503, 'Pi could not rename this conversation.')
    this.requireActiveSession(deviceId, ref)
    this.sendJson(response, 200, { ok: true, name })
  }

  /**
   * Rename through the verified handle, exactly as `sessions:rename` does, so
   * the phone cannot reach a file the desktop would refuse to open. A
   * conversation Pi has not written yet is not on disk to open; it is renamed
   * over its live runtime instead, and a run that is not hot still fails.
   */
  private async renameOnDisk(ref: SessionRef, name: string): Promise<boolean> {
    const opened = await openSessionFile(ref.file, undefined, true)
    if (!opened) {
      return this.options.supervisor.rename(ref.file, name, undefined, false, { hotOnly: true })
    }
    try {
      return await this.options.supervisor.rename(opened.target, name, opened.handle)
    } finally {
      await opened.handle.close().catch(() => {})
    }
  }

  /** POST /api/dialog: answer one forwarded blocking dialog from a paired phone. */
  private async answerDialog(
    request: IncomingMessage,
    response: ServerResponse,
    deviceId: string
  ): Promise<void> {
    const body = await this.awaitDeviceAction(deviceId, () =>
      this.readJson(request, MAX_REMOTE_MESSAGE_BODY_BYTES)
    )
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const dialogId = typeof body.id === 'string' ? body.id : ''
    const raw = body.response
    if (!dialogId) throw new HttpError(400, 'A dialog id is required.')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new HttpError(400, 'A dialog response object is required.')
    }
    const answer = raw as { value?: unknown; confirmed?: unknown; cancelled?: unknown }
    const dialogResponse: { value?: string; confirmed?: boolean; cancelled?: boolean } = {}
    if (answer.value !== undefined) {
      if (typeof answer.value !== 'string') throw new HttpError(400, 'The dialog value must be a string.')
      dialogResponse.value = answer.value.slice(0, MAX_DIALOG_ANSWER_CHARS)
    }
    if (typeof answer.confirmed === 'boolean') dialogResponse.confirmed = answer.confirmed
    if (typeof answer.cancelled === 'boolean') dialogResponse.cancelled = answer.cancelled

    const workspace = this.getWorkspace(workspaceId)
    const ref = await this.awaitWorkspaceAction(deviceId, workspace, () => this.resolveSession(workspaceId, sessionId))
    // Only an open dialog can be answered: a late answer must not unblock an
    // agent that already moved on (Pi answers stale responses itself, but the
    // 409 tells the phone to drop its card).
    const fileKey = pathKey(ref.file)
    if (this.pendingDialogs.get(fileKey)?.id !== dialogId) {
      throw new HttpError(409, 'The dialog is no longer open.')
    }
    const answered = await this.awaitSessionAction(deviceId, ref, () =>
      Promise.resolve(this.options.supervisor.respondUi(ref.file, dialogId, dialogResponse))
    )
    // Pi may have settled the dialog itself (its own timeout) between the card
    // and the tap. Saying `ok` would drop the card while the agent carried on
    // with Pi's default answer, so report the truth instead.
    if (!answered) {
      this.deletePendingDialog(fileKey)
      throw new HttpError(409, 'The dialog is no longer open.')
    }
    this.sendJson(response, 200, { ok: true })
  }

  /**
   * Send the first message of a new conversation: ensure a draft runtime,
   * dispatch the prompt, then follow the supervisor's rekey to find the
   * JSONL Pi wrote so the response names the new session.
   */
  private async sendToNewConversation(
    response: ServerResponse,
    deviceId: string,
    workspace: ReturnType<RemoteAccessService['getWorkspace']>,
    message: string
  ): Promise<void> {
    this.requireActiveDevice(deviceId)
    this.requireActiveWorkspace(workspace.id, workspace.path)
    const draftKey = `draft:${randomUUID()}`
    const rekey = this.awaitDraftRekey(draftKey)
    try {
      const started = await this.options.supervisor.ensure({
        sessionKey: draftKey,
        cwd: workspace.path,
        customInstructions: this.options.customInstructions(workspace.path)
      })
      if (!started.ok) throw new HttpError(503, started.error ?? 'Pi could not start for this conversation.')
      this.requireActiveDevice(deviceId)
      this.requireActiveWorkspace(workspace.id, workspace.path)
      try {
        await this.options.supervisor.request(
          draftKey,
          'prompt',
          { message, streamingBehavior: 'steer' },
          900_000,
          { sourceAction: 'remote-send', uiSessionId: draftKey },
          () => {
            this.requireActiveDevice(deviceId)
            this.requireActiveWorkspace(workspace.id, workspace.path)
          }
        )
      } catch (error) {
        if (error instanceof HttpError) throw error
        // The prompt may still have landed; a send failure here is reported,
        // and the phone refreshes its list either way.
        const detail = error instanceof Error ? error.message : 'The message could not be sent.'
        throw new HttpError(503, detail)
      }
      this.requireActiveDevice(deviceId)
      this.requireActiveWorkspace(workspace.id, workspace.path)
      const file = await rekey.promise
      let newSessionId: string | null = null
      if (file) {
        const listed = await this.awaitWorkspaceAction(deviceId, workspace, () =>
          listSessions(workspace.path, undefined, { reuse: true })
        )
        newSessionId = listed.find((session) => pathKey(session.file) === pathKey(file))?.id ?? null
      }
      this.requireActiveDevice(deviceId)
      this.requireActiveWorkspace(workspace.id, workspace.path)
      this.sendJson(response, 200, { ok: true, sessionId: newSessionId })
    } finally {
      rekey.cancel()
    }
  }

  /** One bounded wait for the JSONL a draft is about to become. */
  private awaitDraftRekey(draftKey: string): { promise: Promise<string | null>; cancel: () => void } {
    let finish!: (value: string | null) => void
    const promise = new Promise<string | null>((resolve) => {
      let done = false
      finish = (value: string | null): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        this.options.supervisor.off('rekey', listener)
        this.activeRekeys.delete(cancel)
        resolve(value)
      }
      const listener = (change: { from: string; to: string }): void => {
        if (change.from === draftKey) finish(change.to)
      }
      const timer = setTimeout(() => finish(null), REMOTE_REKEY_WAIT_MS)
      timer.unref?.()
      this.options.supervisor.on('rekey', listener)
    })
    const cancel = () => finish(null)
    this.activeRekeys.add(cancel)
    return { promise, cancel }
  }
}
