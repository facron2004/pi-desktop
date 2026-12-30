import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { hostname as osHostname, networkInterfaces } from 'node:os'
import { performance } from 'node:perf_hooks'
import { gzipSync } from 'node:zlib'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  AgentMessage,
  ImageContent,
  ModelInfo,
  PiEvent,
  PiState,
  RemoteAccessAddress,
  RemoteAccessAddressKind,
  RemoteAccessDevice,
  RemoteAccessNetworkOptions,
  RemoteAccessStatus,
  RemoteActivity,
  RemoteActivityRun,
  RemoteDialogRequest,
  RemoteModelOption,
  RemoteModelsResponse,
  RemoteServerInfo,
  RemoteSession,
  RemoteWorkspace,
  RemoteWorkspaceActivity,
  SessionMeta,
  ThinkingLevel
} from '@shared/types'
import {
  isSideSessionKey,
  MAX_REMOTE_MESSAGE_CHARS,
  MAX_REMOTE_SESSION_NAME_CHARS,
  THINKING_LEVELS
} from '@shared/types'
import { getSessionRevision, listSessions, listSessionsForProjects, openSessionFile, readSessionConversation } from './sessions'
import type { SessionSupervisor } from './pi/supervisor'
import type { SettingsStore } from './settings'
import { properLockfile } from './proper-lockfile'
import { CloudflareTunnel } from './remote-tunnel'

const PAIRING_TTL_MS = 3 * 60 * 1000
const MAX_DEVICES = 12
const MAX_REMOTE_STATE_FILE_BYTES = 64 * 1024
const PAIR_ATTEMPT_WINDOW_MS = 60_000
const MAX_PAIR_ATTEMPTS_PER_WINDOW = 8
/**
 * All pairing attempts one minute, across every source.
 *
 * A tunnel makes the source address a header rather than a socket fact, so a
 * caller that rotates the header would otherwise get an unlimited number of
 * guesses. The secret is 192 bits and cannot be guessed either way; this
 * ceiling is what keeps one script from spending the whole desktop's pairing
 * budget or filling the source map.
 */
const MAX_GLOBAL_PAIR_ATTEMPTS_PER_WINDOW = 40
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
/** The first choice for a local port, so a home-screen icon keeps its origin. */
export const DEFAULT_REMOTE_PORT = 7317
export const MIN_REMOTE_PORT = 1024
export const MAX_REMOTE_PORT = 65535
const MAX_REMOTE_HTTP_CONNECTIONS = 64
const REMOTE_HEADERS_TIMEOUT_MS = 15_000
const REMOTE_REQUEST_TIMEOUT_MS = 120_000
const MAX_REMOTE_MESSAGES = 100
/**
 * One string's ceiling.
 *
 * It has to be larger than a normal answer: `text_end`/`message_end` replace
 * the streamed text with their copy, so a ceiling below an answer's length
 * made a finished reply shrink under the reader. 64 000 characters covers an
 * answer and a tool result's head; the whole-message budget below is what
 * keeps a snapshot a page.
 */
const MAX_REMOTE_STRING = 64_000
const MAX_REMOTE_VALUE_CHARS = 256_000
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
/** A tool approval's one-line summary (tool name plus command or file name). */
const MAX_DIALOG_SUMMARY_CHARS = 300
/** The tail of a running tool's output a phone is sent; the end event has it all. */
const MAX_REMOTE_TOOL_UPDATE_CHARS = 8_000
/** Questions one conversation may have open at once; Pi's own ceiling is far lower. */
const MAX_DIALOGS_PER_CONVERSATION = 8
/** More options than the phone's card can list are left to the desktop. */
const MAX_DIALOG_OPTIONS = 12
/** Total characters of option text the phone card will accept. */
const MAX_DIALOG_OPTIONS_CHARS = 4_000
/** A stream whose socket has been idle this long is considered dead. */
const REMOTE_STREAM_IDLE_MS = 60_000
/** TCP keep-alive probe interval for SSE sockets (independent of app-level writes). */
const REMOTE_STREAM_KEEPALIVE_MS = 15_000
/** Application-level SSE comment cadence to keep proxies from buffering or dropping idle streams. */
const REMOTE_STREAM_HEARTBEAT_MS = 20_000
const MAX_DIALOG_ANSWER_CHARS = 32_000
/** A phone may attach a few pictures to one prompt; the prompt API takes them inline. */
const MAX_REMOTE_IMAGE_COUNT = 4
const MAX_REMOTE_IMAGE_BYTES = 4 * 1024 * 1024
const MAX_REMOTE_IMAGE_TOTAL_BYTES = 8 * 1024 * 1024
const REMOTE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
/** The phone downscales before sending; this is the base64 spelling of the cap. */
const MAX_REMOTE_IMAGE_CHARS = Math.ceil(MAX_REMOTE_IMAGE_BYTES * 4 / 3) + 8
/** An image-bearing message's JSON body: base64 is what travels. */
const MAX_REMOTE_MESSAGE_WITH_IMAGES_BYTES =
  MAX_REMOTE_MESSAGE_BODY_BYTES + Math.ceil(MAX_REMOTE_IMAGE_TOTAL_BYTES * 4 / 3) + 16 * 1024
/** A phone-created conversation waits this long for Pi to write its JSONL. */
const REMOTE_REKEY_WAIT_MS = 15_000
/** Maximum length of a `provider/modelId` specification accepted from a phone. */
const MAX_REMOTE_MODEL_SPEC_CHARS = 200
/** Maximum display label length exposed in `/api/models`. */
const MAX_REMOTE_MODEL_NAME_CHARS = 120
/** Maximum model entries returned by `/api/models`. */
const MAX_REMOTE_MODELS = 500
/** Maximum cold-session model overrides kept in memory at once. */
const MAX_REMOTE_SESSION_MODEL_OVERRIDES = 128
const REMOTE_THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS)
const REMOTE_PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/
const REMOTE_FORBIDDEN_PROVIDER_IDS = new Set(['constructor', 'prototype', '__proto__'])

/** Closed allowlist check for mobile reasoning-effort parameters. */
export function isRemoteThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && REMOTE_THINKING_LEVEL_SET.has(value)
}

/**
 * Validate and split a `provider/modelId` specification from a mobile request.
 *
 * Refuses control characters, whitespace, leading dashes (CLI flag safety),
 * path traversal fragments and malformed provider ids.
 */
export function splitRemoteModelSpec(
  value: unknown
): { provider: string; modelId: string; key: string } | null {
  if (typeof value !== 'string') return null
  if (value.length === 0 || value.length > MAX_REMOTE_MODEL_SPEC_CHARS) return null
  if (/[\u0000-\u001f\u007f\s]/.test(value)) return null
  const slash = value.indexOf('/')
  if (slash <= 0 || slash >= value.length - 1) return null
  const provider = value.slice(0, slash)
  const modelId = value.slice(slash + 1)
  if (!REMOTE_PROVIDER_ID_PATTERN.test(provider) || REMOTE_FORBIDDEN_PROVIDER_IDS.has(provider)) {
    return null
  }
  if (!modelId || modelId.startsWith('-') || modelId.includes('..')) return null
  return { provider, modelId, key: `${provider}/${modelId}` }
}

export interface RemoteModelCandidate {
  provider: string
  id: string
  name?: string
  reasoning?: boolean
  thinkingLevels?: readonly string[]
}

/**
 * Closed-API projection of one model entry for the mobile companion.
 *
 * Builds a fresh object with ONLY the six safe `RemoteModelOption` fields so
 * API keys, baseUrls, custom headers or arbitrary provider metadata can never
 * cross the remote HTTP boundary.
 */
export function sanitizeRemoteModelOption(candidate: unknown): RemoteModelOption | null {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null
  const raw = candidate as Record<string, unknown>
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const parsed = splitRemoteModelSpec(`${provider}/${id}`)
  if (!parsed) return null
  const reasoning = raw.reasoning === true
  const levels: ThinkingLevel[] = []
  const seenLevels = new Set<ThinkingLevel>()
  if (Array.isArray(raw.thinkingLevels)) {
    for (const entry of raw.thinkingLevels) {
      const normalized = typeof entry === 'string' ? entry.trim().toLowerCase() : ''
      if (isRemoteThinkingLevel(normalized) && !seenLevels.has(normalized)) {
        seenLevels.add(normalized)
        levels.push(normalized)
      }
    }
  }
  const thinkingLevels: ThinkingLevel[] =
    levels.length > 0
      ? levels
      : reasoning
        ? ['off', 'minimal', 'low', 'medium', 'high']
        : ['off']
  const rawName = typeof raw.name === 'string'
    ? raw.name.replace(/[\r\n\u0000-\u001f\u007f]/g, ' ').trim()
    : ''
  return {
    provider: parsed.provider,
    id: parsed.modelId,
    key: parsed.key,
    name: (rawName || parsed.modelId).slice(0, MAX_REMOTE_MODEL_NAME_CHARS),
    reasoning,
    thinkingLevels
  }
}
/** Projects one `/api/activity` poll looks at; the home screen shows far fewer. */
const MAX_REMOTE_ACTIVITY_WORKSPACES = 24
/** Runs one `/api/activity` poll returns, newest first. */
const MAX_REMOTE_ACTIVITY_RUNS = 20
/**
 * Conversations one project contributes to `/api/home`.
 *
 * The home screen draws eight recent rows; the rest exist for its local
 * search. A phone should not download a 6 000-conversation library to show a
 * dozen rows, so the listing is bounded here and the project page (which the
 * reader opens deliberately) still has its own full list.
 */
const MAX_REMOTE_HOME_SESSIONS = 120
/**
 * How long one computed activity answer answers the polls that follow it.
 *
 * The phone polls every 4 s while a run exists and every 12 s when idle, and
 * the answer costs one listing per project (twenty-four of them at the cap).
 * The window must outlast the idle cadence, or every idle poll paid the whole
 * listing just to answer 304. A poll inside this window is answered from the
 * last answer — the whole body when the client is new, a bare `304` when it
 * already holds it. Cheap signature checks still catch any run start/stop,
 * project change, index revision or dialog.
 */
const ACTIVITY_ANSWER_TTL_MS = 20_000
/**
 * The body size from which an answer is compressed.
 *
 * A JSON answer is the one thing this server sends that is both large and
 * highly repetitive — the home screen's answer at its caps is half a megabyte
 * of conversation rows that share their every key — and nothing compressed it:
 * a phone on the same Wi-Fi paid for those bytes on the wire, and a phone over
 * the tunnel paid seconds. Below this size the framing costs more than it
 * saves, so small answers (a pairing code, `{ ok: true }`) stay as they are.
 */
const REMOTE_COMPRESS_MIN_BYTES = 1024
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
  /** Pictures a user message may keep; a reopened transcript shows them. */
  imagesLeft: number
  /** Base64 characters those pictures may spend together. */
  imageChars: number
}

/**
 * Pictures a transcript snapshot may carry.
 *
 * A phone screenshots an error and sends it with the question, so the answer
 * and its context must survive a reload. Three pictures under 900 KB of
 * base64 is the whole budget: the phone downscales before sending, and a
 * snapshot must stay a page, not an album.
 */
const MAX_REMOTE_SNAPSHOT_IMAGES = 3
const MAX_REMOTE_SNAPSHOT_IMAGE_CHARS = 900_000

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
  now = Date.now(),
  limit = MAX_PAIR_ATTEMPTS_PER_WINDOW
): boolean {
  for (const [source, record] of attempts) {
    if (record.resetsAt <= now) attempts.delete(source)
  }

  const current = attempts.get(address)
  if (current) {
    if (current.count >= limit) return false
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
  /**
   * A fixed local port (1024–65535), or absent/0 for the service's own choice.
   * A home-screen icon points at one origin, so the port is part of the
   * address the reader keeps.
   */
  port?: number
  /** A public origin the reader runs themselves, e.g. `https://pi.example.com`. */
  publicUrl?: string
  /** Run the app-managed Cloudflare quick tunnel while remote access is on. */
  tunnel?: boolean
}

interface SessionRef {
  workspaceId: string
  sessionId: string
  cwd: string
  file: string
  model?: string
  updatedAt?: number
}

interface SessionModelOverride {
  model?: string | null
  thinkingLevel?: ThinkingLevel | null
  updatedAt: number
}

interface EventStream {
  deviceId: string
  workspaceId: string
  sessionId: string
  fileKey: string
  response: ServerResponse
  heartbeat: ReturnType<typeof setInterval>
  drainTimer?: ReturnType<typeof setTimeout>
  cleanup?: () => void
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra?: Record<string, unknown>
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

/**
 * Whether a request will take a gzip'd answer.
 *
 * A header that is absent says identity — compressing for a client that did not
 * ask is how a response becomes unreadable — and `gzip;q=0` refuses it even
 * though the token is there. `*` stands for the encodings nobody named.
 */
function acceptsGzip(request: IncomingMessage | undefined): boolean {
  const header = request?.headers['accept-encoding']
  const value = Array.isArray(header) ? header.join(',') : (header ?? '')
  const qualities = new Map<string, number>()
  for (const part of value.split(',')) {
    const [name, ...parameters] = part.trim().toLowerCase().split(';')
    if (!name) continue
    let quality = 1
    for (const parameter of parameters) {
      const weight = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(parameter)
      if (weight) quality = Number(weight[1])
    }
    if (Number.isFinite(quality)) qualities.set(name, quality)
  }
  return (qualities.get('gzip') ?? qualities.get('*') ?? 0) > 0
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

/**
 * The machine's own addresses, probed once per short window.
 *
 * `networkInterfaces()` is a synchronous native call (11–15 ms warm on
 * Windows), and the Host allowlist is rebuilt on every request the phone
 * makes — including the 12-second activity poll and every asset read. Probing
 * twice per request held the main process, the one also running Pi's bridge,
 * for ~25–30 ms each time. Adapters change on the scale of a Wi-Fi switch, and
 * a request that lands mid-change is retried by the phone, so a two-second
 * snapshot is enough; the public origin and tunnel hostnames are still read
 * live by `allowedHostnames`.
 */
const ADDRESS_SNAPSHOT_TTL_MS = 2_000
let addressSnapshot: { at: number; ipv4: string[]; tailscale: string[] } | null = null

function localAddressSnapshot(): { ipv4: string[]; tailscale: string[] } {
  const now = Date.now()
  if (addressSnapshot && now - addressSnapshot.at < ADDRESS_SNAPSHOT_TTL_MS) {
    return addressSnapshot
  }
  let ipv4: string[] = []
  let tailscale: string[] = []
  try {
    const entries = Object.values(networkInterfaces()).flatMap((list) => list ?? [])
    const external = entries.filter((entry) => entry.family === 'IPv4' && !entry.internal)
    ipv4 = [...new Set(
      external
        .filter((entry) => isPrivateIpv4(entry.address) && !isTailscaleAddress(entry.address))
        .map((entry) => entry.address)
    )].sort((left, right) => addressReachRank(left) - addressReachRank(right))
    tailscale = [...new Set(
      external.filter((entry) => isTailscaleAddress(entry.address)).map((entry) => entry.address)
    )].sort()
  } catch {
    // A broken adapter table is an empty list, not a failed request.
  }
  addressSnapshot = { at: now, ipv4, tailscale }
  return addressSnapshot
}

/** Test door: the next call probes the OS again. */
export function resetAddressSnapshotForTests(): void {
  addressSnapshot = null
}

function localIpv4Addresses(): string[] {
  return [...localAddressSnapshot().ipv4]
}

/**
 * Tailscale hands a device an address from 100.64.0.0/10 and authenticates
 * both ends with WireGuard, so a phone on the same tailnet reaches this
 * desktop from any network without a tunnel: the address is as private as a
 * LAN one even though it is not RFC 1918. A machine without Tailscale has no
 * interface in that range, so the list is empty and nothing changes.
 */
export function isTailscaleAddress(address: string): boolean {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false
  }
  const [first, second] = parts
  return first === 100 && second !== undefined && second >= 64 && second <= 127
}

function localTailscaleAddresses(): string[] {
  return [...localAddressSnapshot().tailscale]
}

/** The hostname of an origin, lower-cased, or undefined for a bad URL. */
function hostnameOf(origin: string): string | undefined {
  try {
    return new URL(origin).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

function isLoopbackAddress(address?: string): boolean {
  if (!address) return false
  const normalized = address.toLowerCase()
  return normalized === '::1' || normalized === '127.0.0.1' || normalized.startsWith('::ffff:127.')
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  if (host === 'localhost' || host === '::1') return true
  // A literal 127.0.0.0/8 address, not a domain that happens to start with it.
  return /^127(?:\.\d{1,3}){3}$/.test(host)
}

export function isPrivateClient(address?: string): boolean {
  if (!address) return false
  const normalized = address.toLowerCase()
  if (normalized === '::1') return true
  if (normalized.startsWith('::ffff:')) {
    const ipv4 = normalized.slice('::ffff:'.length)
    return isPrivateIpv4(ipv4) || isTailscaleAddress(ipv4)
  }
  if (/^(?:f[cd][0-9a-f]{2}|fe80):/.test(normalized)) return true
  return isPrivateIpv4(normalized) || isTailscaleAddress(normalized)
}

/** A stored fixed port, or undefined when it is absent or out of range. */
function normalizePort(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const port = typeof value === 'number' ? value : Number.parseInt(String(value), 10)
  if (!Number.isInteger(port) || port < MIN_REMOTE_PORT || port > MAX_REMOTE_PORT) return undefined
  return port
}

/**
 * A public origin, normalised to `scheme://host[:port]`.
 *
 * The settings page accepts what a tunnel prints (Cloudflare's trycloudflare
 * URL, an ngrok URL, a reverse proxy). A path, a query or credentials are not
 * part of an origin and are refused rather than silently dropped, because the
 * reader would otherwise see a pairing URL that is not what they pasted.
 */
export function normalizePublicOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Enter a full address, for example https://pi.example.com.')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('A public address must start with https://.')
  }
  if (parsed.protocol === 'http:') {
    // A public origin carries the bearer token and every prompt. Plain HTTP is
    // only acceptable where the traffic never leaves the reader's own network.
    const host = parsed.hostname.toLowerCase()
    const ipv4 = host.startsWith('::ffff:') ? host.slice('::ffff:'.length) : host
    if (!isLoopbackHost(host) && !isPrivateIpv4(ipv4) && !isTailscaleAddress(ipv4)) {
      throw new Error('A public address must use https://; http:// is only allowed on your own network.')
    }
  }
  if (parsed.username || parsed.password) {
    throw new Error('A public address cannot carry a username or password.')
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error('Enter only the address, with no path, query or fragment.')
  }
  return parsed.origin
}

/** A stored public origin, or undefined when the file's copy cannot be used. */
function storedPublicOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  try {
    return normalizePublicOrigin(value)
  } catch {
    return undefined
  }
}

/** What a byte string actually is, by its signature. */
function imageKind(bytes: Buffer): 'png' | 'jpeg' | 'webp' | 'gif' | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  if (bytes.length >= 12) {
    const head = bytes.subarray(0, 12).toString('ascii')
    if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'gif'
    if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp'
  }
  return null
}

/**
 * The pictures a phone attached to one prompt, checked before Pi sees them.
 *
 * The prompt API takes images inline as base64, so the phone's upload is the
 * same shape the desktop's composer produces. It is still untrusted input:
 * only four pictures, only four formats, only a signature that matches the
 * declared type, and only a bounded number of bytes — a phone on a tunnel is
 * authenticated but is not trusted to name arbitrary content.
 */
export function readRemoteMessageImages(value: unknown): ImageContent[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new HttpError(400, 'Images must be a list.')
  if (value.length > MAX_REMOTE_IMAGE_COUNT) {
    throw new HttpError(400, `Attach at most ${MAX_REMOTE_IMAGE_COUNT} images.`)
  }
  const images: ImageContent[] = []
  let total = 0
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new HttpError(400, 'Each image must be an object.')
    }
    const source = entry as { data?: unknown; mimeType?: unknown }
    const mimeType = typeof source.mimeType === 'string' ? source.mimeType.toLowerCase() : ''
    const raw = typeof source.data === 'string' ? source.data : ''
    const data = raw.startsWith('data:') ? raw.slice(raw.indexOf(',') + 1) : raw
    if (!REMOTE_IMAGE_TYPES.has(mimeType)) {
      throw new HttpError(400, 'Only PNG, JPEG, WebP and GIF images can be attached.')
    }
    if (!data || data.length > MAX_REMOTE_IMAGE_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      throw new HttpError(400, 'That image is not valid image data.')
    }
    const bytes = Buffer.from(data, 'base64')
    const kind = imageKind(bytes)
    if (kind !== mimeType.slice('image/'.length)) {
      throw new HttpError(400, 'That image is not valid image data.')
    }
    if (bytes.length > MAX_REMOTE_IMAGE_BYTES) {
      throw new HttpError(413, 'That image is too large.')
    }
    total += bytes.length
    if (total > MAX_REMOTE_IMAGE_TOTAL_BYTES) {
      throw new HttpError(413, 'Those images are too large for one message.')
    }
    images.push({ type: 'image', data, mimeType })
  }
  return images
}

export function safeRemoteValue(value: unknown, depth = 0): unknown {
  return sanitizeRemoteValue(value, depth, {
    chars: MAX_REMOTE_VALUE_CHARS,
    nodes: MAX_REMOTE_VALUE_NODES,
    exhausted: false,
    imagesLeft: MAX_REMOTE_SNAPSHOT_IMAGES,
    imageChars: MAX_REMOTE_SNAPSHOT_IMAGE_CHARS
  })
}

/**
 * What a pending tool approval is about, in one bounded sentence.
 *
 * The desktop's approval preview reads `approval` (tool name, input, cwd); on
 * the phone the payload itself stays in main. Without this the card was a
 * content-free "approve?" and its default button confirmed work the reader
 * could not see. The name of a file is not its location, and a shell command
 * is what the reader is approving — neither is a path field.
 */
function approvalSummary(approval: unknown): string | undefined {
  if (!approval || typeof approval !== 'object') return undefined
  const record = approval as { toolName?: unknown; input?: unknown }
  const tool = typeof record.toolName === 'string' ? record.toolName.trim() : ''
  if (!tool) return undefined
  const input =
    record.input && typeof record.input === 'object' && !Array.isArray(record.input)
      ? record.input as Record<string, unknown>
      : {}
  const text = (key: string): string =>
    typeof input[key] === 'string' ? (input[key] as string).trim() : ''
  const clip = (value: string): string =>
    value.length > MAX_DIALOG_SUMMARY_CHARS ? `${value.slice(0, MAX_DIALOG_SUMMARY_CHARS - 1)}…` : value
  if (tool === 'bash' || tool === 'powershell') {
    const command = text('command')
    return clip(command ? `${tool}: ${command}` : tool)
  }
  if (tool === 'write' || tool === 'edit') {
    const target = text('path') || text('file_path') || text('filePath')
    const name = target ? target.split(/[\\/]/).pop() ?? '' : ''
    return clip(name ? `${tool}: ${name}` : tool)
  }
  return clip(tool)
}

/** Build the phone-safe copy of a blocking extension dialog, or null. */
function sanitizeDialogRequest(event: PiEvent): RemoteDialogRequest | null {
  const id = typeof event.id === 'string' ? event.id : ''
  if (!id) return null
  const method = String(event.method)
  if (method !== 'select' && method !== 'confirm' && method !== 'input' && method !== 'editor') return null
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
  const title = text(event.title)
  const message = text(event.message)
  const placeholder = text(event.placeholder)
  const prefill = text(event.prefill)
  // A dialog the phone cannot show faithfully is left to the desktop instead
  // of being quietly trimmed into a different question. Plan Mode's review is
  // one long confirm, and slicing it let the phone approve a tail it never
  // showed; a sliced editor prefill would replace a document with its head.
  if ([title, message, placeholder, prefill].some((part) => part.length > MAX_DIALOG_TEXT)) return null
  // A select is answered by echoing the option string the reader tapped — Pi
  // resolves the dialog with exactly that value — so options are forwarded
  // unmodified.
  const optionText = Array.isArray(event.options)
    ? event.options.filter((option): option is string => typeof option === 'string' && option.trim().length > 0)
    : []
  const optionBudget = optionText.reduce((total, option) => total + option.length, 0)
  if (optionText.length > MAX_DIALOG_OPTIONS || optionBudget > MAX_DIALOG_OPTIONS_CHARS) return null
  const options = optionText.length > 0 ? optionText : undefined
  const timeout = typeof event.timeout === 'number' && Number.isFinite(event.timeout) && event.timeout > 0
    ? Math.round(event.timeout)
    : undefined
  const summary = approvalSummary(event.approval)
  return {
    type: 'remote_dialog_request',
    id,
    method,
    title: title || undefined,
    message: message || undefined,
    options,
    placeholder: placeholder || undefined,
    prefill: prefill || undefined,
    summary,
    ...(timeout === undefined ? {} : { timeout })
  }
}

function sanitizeRemoteValue(
  value: unknown,
  depth: number,
  budget: RemoteValueBudget,
  keepImages = false
): unknown {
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
    if (isImage) {
      const mimeType = typeof media.mimeType === 'string' ? media.mimeType.toLowerCase() : ''
      const data = typeof media.data === 'string' ? media.data : ''
      if (
        keepImages &&
        budget.imagesLeft > 0 &&
        data.length > 0 &&
        data.length <= budget.imageChars &&
        REMOTE_IMAGE_TYPES.has(mimeType)
      ) {
        budget.imagesLeft -= 1
        budget.imageChars -= data.length
        return { type: 'image', data, mimeType }
      }
      // Inside a user message the reader already knows a picture was attached;
      // spelling an English placeholder into their bubble would be noise. A
      // picture elsewhere (a model's drawing) still needs its mark.
      return keepImages
        ? { type: 'text', text: '' }
        : { type: 'text', text: '[Image omitted on mobile]' }
    }
  }
  if (Array.isArray(value)) {
    const result: unknown[] = []
    const length = Math.min(value.length, 100)
    for (let index = 0; index < length; index += 1) {
      const item = sanitizeRemoteValue(value[index], depth + 1, budget, keepImages)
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
  // Pictures belong to a conversation message: the reader's own, and a picture
  // a model handed back. Tool results keep their placeholders, because their
  // budget belongs to the text the row actually draws. A record's content
  // array inherits this flag; a sibling record re-evaluates it.
  const role = (value as { role?: unknown }).role
  const keepImagesHere = keepImages || role === 'user' || role === 'assistant'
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
      value: sanitizeRemoteValue((value as Record<string, unknown>)[key], depth + 1, budget, keepImagesHere),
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
  if (
    relative === 'index.html' ||
    relative === 'manifest.webmanifest' ||
    relative === 'sw.js' ||
    // The first-frame stylesheet is part of the shell's identity: an old copy
    // paints the previous palette before React mounts.
    relative === 'boot.css'
  ) {
    return REMOTE_UI_NO_STORE
  }
  if (relative.startsWith('assets/')) return REMOTE_UI_IMMUTABLE_CACHE
  return REMOTE_UI_DAILY_CACHE
}

/** One timer per open question: two dialogs of one conversation must not share a deadline. */
function pendingDialogTimerKey(fileKey: string, id: string): string {
  return `${fileKey}\u0000${id}`
}

export class RemoteAccessService {
  private readonly stateFile: string
  private stateFingerprint: string | undefined
  private enabled = false
  private devices: StoredDevice[] = []
  /** A fixed port from the reader, or undefined for the service's own choice. */
  private requestedPort: number | undefined
  /** A public origin the reader runs themselves. */
  private publicUrl: string | undefined
  /** Whether the app-managed quick tunnel should be up while enabled. */
  private tunnelEnabled = false
  private readonly cloudflareTunnel: CloudflareTunnel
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
  private readonly pendingDialogs = new Map<string, RemoteDialogRequest[]>()
  private readonly pendingDialogTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; keyRef: { key: string } }
  >()
  /**
   * Per-session model & thinking overrides set from a paired phone while a
   * conversation is cold (or recorded alongside a live change), keyed by
   * `pathKey(file)`. Applied when the next message starts or reaches Pi.
   */
  private readonly sessionModelOverrides = new Map<string, SessionModelOverride>()
  /**
   * The last gzipped answer, for a route that repeats the same body.
   *
   * One entry: the bodies that repeat are per conversation, and the phone asks
   * for one conversation at a time.
   */
  private lastCompressed: { body: string; compressed: Buffer } | null = null
  /**
   * The projection of one conversation: the messages it was read from and the
   * window of them the phone is sent.
   *
   * `safeRemoteValue` deep-clones a hundred messages — on a real conversation
   * that is 258 KB of work — and a reconnecting phone asks for the same
   * conversation again and again. The file's identity is what the projection
   * depends on, so it is kept under that; the raw list is a reference to the one
   * `readSessionConversation` already holds, not a copy.
   */
  private readonly sessionSnapshots = new Map<
    string,
    { identity: string; messages: AgentMessage[]; safe: AgentMessage[]; truncated: boolean }
  >()
  /** The last snapshot body, and what it was built from. */
  private sessionSnapshotBody: { signature: string; body: string } | null = null
  /**
   * The last activity answer, for the polls inside `ACTIVITY_ANSWER_TTL_MS`.
   *
   * `core` is the projection without `checkedAt`. After the TTL forces a
   * re-listing, an unchanged projection reuses the same body and tag — the
   * clock is not a change, and a phone watching a long run should not parse a
   * new body (or miss its 304) every ten seconds just because time passed.
   */
  private activityCache: {
    at: number
    signature: string
    core: string
    body: string
    etag: string
  } | null = null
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
      /** Desktop hostname `/api/status` reports. Optional; defaults to `os.hostname()`. */
      machineName?: () => string
      /**
       * Available models `/api/models` reports. Every entry is projected
       * through `sanitizeRemoteModelOption` so secrets never leave main.
       */
      listModels?: () =>
        | Promise<readonly (RemoteModelCandidate | Record<string, unknown>)[]>
        | readonly (RemoteModelCandidate | Record<string, unknown>)[]
      /** The public tunnel; tests pass a fake one. */
      tunnel?: CloudflareTunnel
    }
  ) {
    this.stateFile = path.join(options.userData, 'remote-access.json')
    this.cloudflareTunnel = options.tunnel ?? new CloudflareTunnel()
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
    const addresses = this.enabled ? this.listenAddresses() : []
    const pairing = this.enabled ? this.currentPairing() : undefined
    const fragment = pairing ? `#pair=${encodeURIComponent(pairing.secret)}` : undefined
    const pairingUrls: RemoteAccessAddress[] = fragment
      ? addresses.map((address) => ({ url: `${address.url}${fragment}`, kind: address.kind }))
      : []
    return {
      enabled: this.enabled,
      urls: addresses.filter((address) => address.kind !== 'tunnel').map((address) => address.url),
      addresses,
      pairingUrls,
      pairingUrl: pairingUrls[0]?.url,
      // The code exists even while no address can show it (a quick tunnel
      // still starting); its deadline is what the page needs to say so.
      pairingExpiresAt: pairing?.expiresAt,
      devices: this.devices.map(({ id, name, pairedAt }) => ({ id, name, pairedAt })),
      port: this.port,
      requestedPort: this.requestedPort,
      publicUrl: this.publicUrl,
      tunnelEnabled: this.tunnelEnabled,
      tunnel: this.cloudflareTunnel.status(),
      error: this.error ?? (
        this.enabled && !addresses.length
          ? 'No network address is available. Join a Wi-Fi network, start Tailscale, or turn on the public tunnel.'
          : undefined
      )
    }
  }

  /**
   * Every address a phone can open, most broadly reachable first.
   *
   * A public origin leads because it works from anywhere; Wi-Fi follows
   * because it is the fastest; Tailscale last because it needs the reader to
   * have installed it. A configured public origin is listed even before the
   * tunnel reports itself, since the reader's own tunnel may already forward
   * to this port.
   */
  private listenAddresses(): RemoteAccessAddress[] {
    if (!this.port) return []
    const addresses: RemoteAccessAddress[] = []
    const add = (origin: string | undefined, kind: RemoteAccessAddressKind): void => {
      if (!origin) return
      const url = origin.endsWith('/') ? origin : `${origin}/`
      if (addresses.some((address) => address.url === url)) return
      addresses.push({ url, kind })
    }
    add(this.publicUrl, 'tunnel')
    const tunnel = this.cloudflareTunnel.status()
    if (tunnel.state === 'running') add(tunnel.url, 'tunnel')
    for (const address of localIpv4Addresses()) add(`http://${address}:${this.port}/`, 'lan')
    for (const address of localTailscaleAddresses()) add(`http://${address}:${this.port}/`, 'tailscale')
    return addresses
  }

  /**
   * Hostnames this server answers to.
   *
   * The list is the DNS-rebinding guard: a page on `evil.example` that
   * resolves to this machine sends `Host: evil.example`, which is refused.
   * A tunnel sends the public hostname it was given, so exactly that hostname
   * is added — never a wildcard.
   */
  private allowedHostnames(): Set<string> {
    const hosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
    for (const address of localIpv4Addresses()) hosts.add(address)
    for (const address of localTailscaleAddresses()) hosts.add(address)
    // The public origins are added directly rather than through
    // `listenAddresses`, which needs a bound port: the Host check must answer
    // even while the listener is down and a request is being refused.
    const publicOrigins = [this.publicUrl]
    const tunnel = this.cloudflareTunnel.status()
    if (tunnel.state === 'running') publicOrigins.push(tunnel.url)
    for (const origin of publicOrigins) {
      const hostname = origin ? hostnameOf(origin) : undefined
      if (hostname) hosts.add(hostname)
    }
    return hosts
  }

  /** Is this hostname one of the public origins this service was given? */
  private isPublicHostname(hostname: string): boolean {
    const origins = [this.publicUrl]
    const tunnel = this.cloudflareTunnel.status()
    if (tunnel.state === 'running') origins.push(tunnel.url)
    return origins.some((origin) => origin !== undefined && hostnameOf(origin) === hostname)
  }

  /**
   * The address a request is rate-limited under.
   *
   * Through a tunnel every connection arrives from loopback, which would put
   * the whole internet in one pairing bucket. Cloudflare and the usual tunnel
   * clients name the real peer in `CF-Connecting-IP` / `X-Forwarded-For`, so
   * those headers are read — but only when the request's Host is one of this
   * service's public origins. A LAN client cannot use them to escape its own
   * bucket.
   */
  private clientAddress(request: IncomingMessage): string {
    const socket = request.socket.remoteAddress ?? 'unknown'
    if (!isLoopbackAddress(socket)) return socket
    let hostname: string
    try {
      hostname = new URL(`http://${request.headers.host ?? ''}`).hostname.toLowerCase()
    } catch {
      return socket
    }
    if (!this.isPublicHostname(hostname)) return socket
    const raw = request.headers['cf-connecting-ip'] ?? request.headers['x-forwarded-for']
    const value = Array.isArray(raw) ? raw[0] : raw
    const first = value?.split(',')[0]?.trim()
    if (!first) return socket
    // A forwarded value is a claim, not a fact. Only a valid address is a
    // bucket; anything else (a hostname, a comma list, junk) falls back to the
    // socket, so one caller cannot mint a fresh bucket per request.
    const candidate = first.startsWith('[') && first.endsWith(']') ? first.slice(1, -1) : first
    return isIP(candidate) ? candidate : socket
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

  /**
   * Change where remote access is reachable: a fixed port, the reader's own
   * public origin, and the app-managed quick tunnel.
   *
   * The three travel as one write because they describe one address. A port
   * change rebinds the listener (and therefore drops live streams, the same
   * way turning the feature off does); the other two only change what the
   * server answers to. A tunnel is started only while the server is up, so the
   * switch cannot leave a public process pointing at nothing.
   */
  async configure(options: RemoteAccessNetworkOptions): Promise<RemoteAccessStatus> {
    return this.enqueueLifecycle(async () => {
      this.error = undefined
      const nextPort = 'port' in options ? normalizePort(options.port === 0 ? undefined : options.port) : this.requestedPort
      if ('port' in options && options.port !== 0 && nextPort === undefined) {
        throw new Error(`Choose a port between ${MIN_REMOTE_PORT} and ${MAX_REMOTE_PORT}, or 0 for automatic.`)
      }
      let nextPublicUrl = this.publicUrl
      if ('publicUrl' in options) {
        const value = typeof options.publicUrl === 'string' ? options.publicUrl.trim() : ''
        nextPublicUrl = value ? normalizePublicOrigin(value) : undefined
      }
      const nextTunnel = 'tunnel' in options ? options.tunnel === true : this.tunnelEnabled
      const portChanged = nextPort !== this.requestedPort
      const previousPort = this.requestedPort

      const persisted = await this.persistState((current) => ({
        ...current,
        port: nextPort,
        publicUrl: nextPublicUrl,
        tunnel: nextTunnel
      }))
      if (!persisted) {
        // The settings file refused the change, so the listener and the public
        // tunnel must go with it: the page says remote access stopped, and a
        // still-bound server would answer 503s (or come back to life on a
        // later state sync) while the reader believes it is off.
        await this.stopServer()
        return this.status()
      }
      this.requestedPort = nextPort
      this.publicUrl = nextPublicUrl
      this.tunnelEnabled = nextTunnel

      if (this.enabled && this.server) {
        if (portChanged) {
          await this.stopServer()
          try {
            await this.startServer()
          } catch (error) {
            const reason = error instanceof Error && error.message ? error.message : String(error)
            // A port the reader cannot use must not take remote access down
            // with it: put the previous listener back and say what happened.
            this.requestedPort = previousPort
            try {
              await this.startServer()
              this.error = `${reason} Remote access is still listening on port ${this.port}.`
            } catch {
              this.enabled = false
              this.error = `${reason} Remote access is off until a port is available.`
            }
            await this.persistState((current) => ({
              ...current,
              port: previousPort,
              ...(this.enabled ? {} : { enabled: false })
            }))
            return this.status()
          }
        } else if (nextTunnel) {
          if (this.port) await this.cloudflareTunnel.start(this.port)
        } else {
          await this.cloudflareTunnel.stop()
        }
      } else {
        await this.cloudflareTunnel.stop()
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

  private clearResponseCaches(): void {
    this.sessionSnapshots.clear()
    this.sessionSnapshotBody = null
    this.lastCompressed = null
    this.activityCache = null
  }

  private evictDeviceCaches(deviceId: string): void {
    const prefix = `${deviceId}|`
    for (const key of [...this.sessionSnapshots.keys()]) {
      if (key.startsWith(prefix)) this.sessionSnapshots.delete(key)
    }
    this.sessionSnapshotBody = null
    this.lastCompressed = null
    this.activityCache = null
  }

  async revokeDevice(id: string): Promise<RemoteAccessStatus> {
    this.evictDeviceCaches(id)
    if (!await this.persistState((current) => ({
      ...current,
      devices: current.devices.filter((device) => device.id !== id)
    }))) await this.stopServer()
    else this.evictDeviceCaches(id)
    return this.status()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.stateSyncTimer) clearTimeout(this.stateSyncTimer)
    this.stateSyncTimer = undefined
    this.clearPendingStreamEvents()
    this.clearAllPendingDialogs()
    this.clearResponseCaches()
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
      this.requestedPort = state.port
      this.publicUrl = state.publicUrl
      this.tunnelEnabled = state.tunnel === true
    } catch {
      this.enabled = false
      this.devices = []
      this.requestedPort = undefined
      this.publicUrl = undefined
      this.tunnelEnabled = false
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
        : [],
      port: normalizePort(parsed.port),
      publicUrl: storedPublicOrigin(parsed.publicUrl),
      tunnel: parsed.tunnel === true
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
        this.requestedPort = next.port
        this.publicUrl = next.publicUrl
        this.tunnelEnabled = next.tunnel === true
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
    this.requestedPort = state.port
    this.publicUrl = state.publicUrl
    this.tunnelEnabled = state.tunnel === true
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
    // One service owns one listener. Binding a second one left an untracked
    // server (an ephemeral port) that `stopServer` could never close.
    if (this.server) await this.stopServer()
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
        this.sendJson(response, status, {
          error: message,
          ...(error instanceof HttpError && error.extra ? error.extra : {})
        })
      })
    })
    configureRemoteHttpServer(server)
    await this.listen(server)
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
    this.options.supervisor.on('model-change', this.onRuntimeModelChange)
    this.scheduleStateSync()
    this.syncTunnel()
  }

  /**
   * Bind the listener.
   *
   * A fixed port is the reader's own choice and a busy one is an error worth
   * reading. With no choice, the first attempt is `DEFAULT_REMOTE_PORT` so an
   * installed home-screen icon keeps its origin across restarts; only a port
   * already taken falls back to an ephemeral one. A machine with no private
   * address at all still binds: a public tunnel points at loopback, and the
   * phone server is not the thing that should refuse to start without Wi-Fi.
   */
  private async listen(server: Server): Promise<void> {
    const preferred = this.requestedPort
    try {
      await this.listenOnce(server, preferred ?? DEFAULT_REMOTE_PORT)
    } catch (error) {
      if (preferred !== undefined || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
        throw formatRemoteBindError(error)
      }
      try {
        await this.listenOnce(server, 0)
      } catch (fallbackError) {
        throw formatRemoteBindError(fallbackError)
      }
    }
  }

  private listenOnce(server: Server, port: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening)
        reject(error)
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
      server.listen(port, '0.0.0.0')
    })
  }

  /** Start the public tunnel when it is wanted and the server is up. */
  private syncTunnel(): void {
    if (!this.enabled || !this.tunnelEnabled || !this.port) {
      void this.cloudflareTunnel.stop()
      return
    }
    void this.cloudflareTunnel.start(this.port)
  }

  private clearPendingDialogTimer(fileKey: string, id: string): void {
    const timerKey = pendingDialogTimerKey(fileKey, id)
    const entry = this.pendingDialogTimers.get(timerKey)
    if (!entry) return
    clearTimeout(entry.timer)
    this.pendingDialogTimers.delete(timerKey)
  }

  /** Remove one question (`id`) or every question of a conversation. */
  private deletePendingDialog(fileKey: string, id?: string): void {
    const queue = this.pendingDialogs.get(fileKey)
    if (!queue) return
    if (id === undefined) {
      for (const dialog of queue) this.clearPendingDialogTimer(fileKey, dialog.id)
      this.pendingDialogs.delete(fileKey)
      return
    }
    this.clearPendingDialogTimer(fileKey, id)
    const next = queue.filter((dialog) => dialog.id !== id)
    if (next.length > 0) this.pendingDialogs.set(fileKey, next)
    else this.pendingDialogs.delete(fileKey)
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

  private broadcastSessionModel(
    fileKey: string,
    model: string | null,
    thinkingLevel: ThinkingLevel | null
  ): void {
    const data = JSON.stringify({ type: 'remote_session_model', model, thinkingLevel })
    for (const stream of [...this.streams]) {
      if (stream.fileKey !== fileKey) continue
      this.writeStream(stream, `event: pi\ndata: ${data}\n\n`)
    }
  }

  private readonly onRuntimeModelChange = (payload: { ownerId: string }): void => {
    if (!payload?.ownerId) return
    if (isSideSessionKey(payload.ownerId) || this.options.supervisor.sessionInfo?.(payload.ownerId)?.role === 'side') {
      return
    }
    const fileKey = pathKey(payload.ownerId)
    this.sessionModelOverrides.delete(fileKey)
    let hasTargetStream = false
    for (const stream of this.streams) {
      if (stream.fileKey === fileKey) {
        hasTargetStream = true
        break
      }
    }
    if (!hasTargetStream || typeof this.options.supervisor.request !== 'function') return
    void this.options.supervisor
      .request<PiState>(
        payload.ownerId,
        'get_state',
        {},
        2_500,
        { sourceAction: 'remote-model-sync', uiSessionId: payload.ownerId }
      )
      .then((liveState) => {
        const liveModel = liveState?.model?.provider && liveState.model.id
          ? splitRemoteModelSpec(`${liveState.model.provider}/${liveState.model.id}`)?.key ?? null
          : null
        const liveThinking: ThinkingLevel | null = isRemoteThinkingLevel(liveState?.thinkingLevel)
          ? liveState.thinkingLevel
          : null
        this.broadcastSessionModel(fileKey, liveModel, liveThinking)
      })
      .catch(() => {})
  }

  private setPendingDialog(fileKey: string, dialog: RemoteDialogRequest): void {
    const queue = this.pendingDialogs.get(fileKey) ?? []
    // Pi can have several blocking questions open for one conversation —
    // parallel tool calls each await their own approval — so this is a FIFO,
    // the same shape the desktop renderer keeps. Replacing the entry dropped
    // the first question from the phone with no way to answer it.
    if (queue.some((item) => item.id === dialog.id)) return
    if (this.pendingDialogs.size >= 64 && !this.pendingDialogs.has(fileKey)) {
      const oldest = this.pendingDialogs.keys().next().value
      if (oldest !== undefined) {
        const evicted = this.pendingDialogs.get(oldest) ?? []
        this.deletePendingDialog(oldest)
        // A card already on a phone must close: nothing else will ever answer
        // that id, and leaving it painted would 409 on every tap.
        for (const item of evicted) this.broadcastDialogClosed(oldest, item.id)
      }
    }
    let next = queue
    if (next.length >= MAX_DIALOGS_PER_CONVERSATION) {
      const dropped = next[0]
      next = next.slice(1)
      this.clearPendingDialogTimer(fileKey, dropped.id)
      this.broadcastDialogClosed(fileKey, dropped.id)
    }
    next = [...next, dialog]
    this.pendingDialogs.set(fileKey, next)
    if (typeof dialog.timeout === 'number' && Number.isFinite(dialog.timeout) && dialog.timeout > 0) {
      const keyRef = { key: fileKey }
      const timer = setTimeout(() => {
        const currentKey = keyRef.key
        const timerKey = pendingDialogTimerKey(currentKey, dialog.id)
        this.pendingDialogTimers.delete(timerKey)
        const current = this.pendingDialogs.get(currentKey)
        if (!current?.some((item) => item.id === dialog.id)) return
        // Pi resolves timed-out dialogs on its own without a cancel record;
        // prune locally and tell phones to close that card without ever
        // sending a late respondUi.
        this.deletePendingDialog(currentKey, dialog.id)
        this.broadcastDialogClosed(currentKey, dialog.id)
      }, dialog.timeout + DIALOG_EXPIRY_GRACE_MS)
      timer.unref?.()
      this.pendingDialogTimers.set(pendingDialogTimerKey(fileKey, dialog.id), { timer, keyRef })
    }
  }

  private setSessionModelOverride(fileKey: string, override: SessionModelOverride): void {
    this.sessionModelOverrides.delete(fileKey)
    while (this.sessionModelOverrides.size >= MAX_REMOTE_SESSION_MODEL_OVERRIDES) {
      const oldest = this.sessionModelOverrides.keys().next().value
      if (oldest === undefined) break
      this.sessionModelOverrides.delete(oldest)
    }
    this.sessionModelOverrides.set(fileKey, override)
  }

  private readonly onRuntimeRekey = (change: { from: string; to: string }): void => {
    const fromKey = pathKey(change.from)
    const toKey = pathKey(change.to)
    if (fromKey === toKey) return
    const override = this.sessionModelOverrides.get(fromKey)
    if (override) {
      this.sessionModelOverrides.delete(fromKey)
      this.setSessionModelOverride(toKey, override)
    }
    const queue = this.pendingDialogs.get(fromKey)
    if (!queue) return
    this.pendingDialogs.delete(fromKey)
    this.pendingDialogs.set(toKey, queue)
    for (const dialog of queue) {
      const timerKey = pendingDialogTimerKey(fromKey, dialog.id)
      const entry = this.pendingDialogTimers.get(timerKey)
      if (!entry) continue
      this.pendingDialogTimers.delete(timerKey)
      entry.keyRef.key = toKey
      this.pendingDialogTimers.set(pendingDialogTimerKey(toKey, dialog.id), entry)
    }
  }

  private readonly onUiResponded = (payload: { ownerId: string; id: string }): void => {
    const fileKey = pathKey(payload.ownerId)
    const queue = this.pendingDialogs.get(fileKey)
    if (!queue?.some((dialog) => dialog.id === payload.id)) return
    this.deletePendingDialog(fileKey, payload.id)
    this.broadcastDialogClosed(fileKey, payload.id)
  }

  private async stopServer(): Promise<void> {
    if (this.stateSyncTimer) clearTimeout(this.stateSyncTimer)
    this.stateSyncTimer = undefined
    this.options.supervisor.off('event', this.onRuntimeEvent)
    this.options.supervisor.off('rekey', this.onRuntimeRekey)
    this.options.supervisor.off('ui-responded', this.onUiResponded)
    this.options.supervisor.off('model-change', this.onRuntimeModelChange)
    for (const cancel of [...this.activeRekeys]) cancel()
    this.activeRekeys.clear()
    this.clearPendingStreamEvents()
    this.clearAllPendingDialogs()
    this.clearResponseCaches()
    this.sessionModelOverrides.clear()
    for (const stream of [...this.streams]) this.closeStream(stream)
    const server = this.server
    this.server = null
    this.port = undefined
    this.sessionRefs.clear()
    // The public tunnel forwards to this port; with the port gone it must not
    // stay up pointing at nothing.
    await this.cloudflareTunnel.stop()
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

  /**
   * The newest output snapshot a phone is sent for a running tool.
   *
   * `tool_execution_update.partialResult` is the whole output so far — Pi's
   * bash tool caps a snapshot at 50 KB and sends one every 100 ms — and the
   * phone draws only a progress tail while the authoritative result arrives
   * with `tool_execution_end`. Forwarding every full snapshot spent the
   * phone's bandwidth and its parse budget on text it never renders.
   */
  private compactToolUpdate(event: PiEvent): PiEvent {
    const partial = event.partialResult as { content?: unknown } | undefined
    if (!partial || !Array.isArray(partial.content)) return event
    let changed = false
    const content = partial.content.map((block) => {
      const item = block as { type?: unknown; text?: unknown }
      if (item?.type !== 'text' || typeof item.text !== 'string' || item.text.length <= MAX_REMOTE_TOOL_UPDATE_CHARS) {
        return block
      }
      changed = true
      return {
        ...item,
        text: `… earlier output omitted on mobile\n${item.text.slice(-MAX_REMOTE_TOOL_UPDATE_CHARS)}`
      }
    })
    if (!changed) return event
    return { ...event, partialResult: { ...partial, content } }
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

    const event = payload.event.type === 'tool_execution_update'
      ? this.compactToolUpdate(payload.event)
      : payload.event
    if (!this.isCoalescableRemoteEvent(event)) {
      this.flushPendingStreamEvents(fileKey)
      this.dispatchRuntimeEventToStreams(fileKey, event)
      return
    }

    let queue = this.pendingEvents.get(fileKey)
    if (!queue) {
      queue = []
      this.pendingEvents.set(fileKey, queue)
    }
    if (event.type === 'tool_execution_update' && event.toolCallId) {
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        const item = queue[i]
        if (item.type === 'tool_execution_update' && item.toolCallId === event.toolCallId) {
          queue[i] = this.cloneRemoteEvent(event)
          this.scheduleStreamFlush()
          return
        }
      }
    }
    const last = queue[queue.length - 1]
    if (last && this.tryCoalesceRemoteEvent(last, event)) {
      this.scheduleStreamFlush()
      return
    }
    if (queue.length >= MAX_REMOTE_PENDING_EVENTS) {
      this.flushPendingStreamEvents(fileKey)
      queue = []
      this.pendingEvents.set(fileKey, queue)
    }
    queue.push(this.cloneRemoteEvent(event))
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
    const ok = stream.response.write(chunk)
    if (
      typeof stream.response.writableLength === 'number' &&
      stream.response.writableLength > MAX_REMOTE_STREAM_BUFFER_BYTES
    ) {
      this.closeStream(stream, true)
      return
    }
    // If the write hit backpressure (`ok === false`), enforce a hard drain
    // deadline that is NOT reset by later writes: a wedged peer receiving 14 B
    // heartbeats every 20 s would otherwise hold its SSE slot for days.
    if (ok === false && !stream.drainTimer) {
      stream.drainTimer = setTimeout(() => {
        stream.drainTimer = undefined
        this.closeStream(stream, true)
      }, REMOTE_STREAM_IDLE_MS)
      stream.drainTimer.unref?.()
    }
  }

  private closeStream(stream: EventStream, force = false): void {
    if (!this.streams.delete(stream)) return
    clearInterval(stream.heartbeat)
    if (stream.drainTimer) {
      clearTimeout(stream.drainTimer)
      stream.drainTimer = undefined
    }
    stream.cleanup?.()
    stream.cleanup = undefined
    if (![...this.streams].some((active) => active.fileKey === stream.fileKey)) {
      this.sessionRefs.delete(stream.fileKey)
      this.pendingEvents.delete(stream.fileKey)
    }
    stream.response.end()
    if (force) {
      if (typeof stream.response.destroy === 'function') {
        stream.response.destroy()
      }
      const socket = stream.response.socket
      if (socket && !socket.destroyed && typeof socket.destroy === 'function') {
        socket.destroy()
      }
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
      hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase()
    } catch {
      throw new HttpError(400, 'Invalid host header.')
    }
    if (!this.allowedHostnames().has(hostname)) {
      throw new HttpError(421, 'This address is not served by Pi Desktop.')
    }
    // A tunnel terminates TLS at its edge; a browser that reached the public
    // origin should keep using it. The header is ignored over plain HTTP, so
    // sending it on the LAN costs nothing.
    if (this.isPublicHostname(hostname)) {
      response.setHeader('Strict-Transport-Security', 'max-age=31536000')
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
      const rawMachineName = (this.options.machineName?.() ?? osHostname())
        .replace(/[\r\n\u0000-\u001f\u007f]/g, ' ')
        .trim()
      const info: RemoteServerInfo = {
        name: 'Pi Desktop',
        version: this.options.version ?? 'unknown',
        ...(rawMachineName ? { machineName: rawMachineName.slice(0, MAX_REMOTE_MODEL_NAME_CHARS) } : {}),
        device,
        pairedDevices: this.devices.length,
        network: this.isPublicHostname(hostname)
          ? 'tunnel'
          : isTailscaleAddress(hostname)
            ? 'tailscale'
            : 'lan',
        capabilities: { activity: true, rename: true }
      }
      this.sendJson(response, 200, info)
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/models') {
      await this.sendModels(response, device.id)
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
      // Which projects were cut at the cap, so the phone loads the full list
      // from `/api/workspaces/:id/sessions` instead of trusting a page as the
      // library: a count and a search over 120 of 400 rows is a wrong answer.
      const sessionsTruncated: Record<string, boolean> = {}
      const runs: RemoteActivityRun[] = []
      const counts: RemoteWorkspaceActivity[] = []
      const limited = registered.slice(0, MAX_REMOTE_ACTIVITY_WORKSPACES)
      // One listing answers every project; the per-project listing it replaces
      // was one call each, which is what the home screen's wait used to be.
      const listedByWorkspace = await this.listWorkspaceSessions(device.id, limited)
      // One answer covers every row on this screen.
      const anyRunning = this.anySessionRunning()
      for (const workspace of limited) {
        this.requireActiveWorkspace(workspace.id, workspace.path)
        const listed = listedByWorkspace.get(workspace.id) ?? []
        const page = listed.slice(0, MAX_REMOTE_HOME_SESSIONS)
        sessions[workspace.id] = page.map((session) => this.projectSession(session, anyRunning))
        if (page.length < listed.length) sessionsTruncated[workspace.id] = true
        const projection = this.projectActivity(workspace, listed, anyRunning)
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
      this.sendJson(response, 200, { workspaces, sessions, sessionsTruncated, activity })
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
      const anyRunning = this.anySessionRunning()
      const sessions = listed.map((session) => this.projectSession(session, anyRunning))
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
      // The phone asks for this conversation again on every reconnect, and the
      // projection it wants — the last hundred messages, deep-cloned and
      // filtered — is a few hundred kilobytes of work. The file's identity is
      // what the projection depends on, so an unchanged file answers from what
      // the last request built; the live fields around it (a run, a dialog, the
      // model) are read fresh every time.
      const fileKey = pathKey(ref.file)
      const snapshotKey = `${device.id}|${fileKey}`
      const identity = await lstat(ref.file, { bigint: true }).then(
        (stats) =>
          stats.isFile() && !stats.isSymbolicLink() && stats.nlink === 1n
            ? `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`
            : '',
        () => ''
      )
      const kept = identity ? this.sessionSnapshots.get(snapshotKey) : undefined
      let messages: AgentMessage[]
      let truncated: boolean
      let safeMessages: AgentMessage[]
      if (kept && kept.identity === identity) {
        // The same regular, unlinked file the last request read (the `lstat`
        // above is the proof), so the projection it produced is still valid —
        // and the gate that let it through is the one it was read under.
        this.requireActiveSession(device.id, ref)
        messages = kept.messages
        safeMessages = kept.safe
        truncated = kept.truncated
      } else {
        const opened = await openSessionFile(ref.file)
        if (!opened) throw new HttpError(404, 'Conversation not found in this project.')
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
        safeMessages = sanitizedNewestFirst
          .filter((message): message is AgentMessage =>
            Boolean(message && typeof message === 'object' && !Array.isArray(message))
          )
          .reverse()
        truncated =
          historyTruncated ||
          messages.length > MAX_REMOTE_MESSAGES ||
          safeMessages.length < recentMessages.length
        if (identity) {
          this.sessionSnapshots.clear()
          this.sessionSnapshots.set(snapshotKey, { identity, messages, safe: safeMessages, truncated })
        }
      }
      this.requireActiveSession(device.id, ref)
      const sessionModel = await this.resolveSessionModelInfo(device.id, ref, messages)
      this.requireActiveSession(device.id, ref)
      const sessionInfo = this.options.supervisor.sessionInfo(ref.file)
      const pendingDialogs = this.pendingDialogs.get(fileKey) ?? []
      // Everything the body is made of, in one string: an unchanged reconnect
      // gets the bytes that were serialised last time instead of serialising a
      // few hundred kilobytes again (and `compress` keeps the gzip of them).
      const signature = identity
        ? [
            fileKey,
            identity,
            sessionInfo?.running === true ? 'run' : 'idle',
            pendingDialogs.map((dialog) => dialog.id).join(','),
            sessionModel.model ?? '',
            sessionModel.thinkingLevel ?? ''
          ].join('|')
        : ''
      if (identity && this.sessionSnapshotBody?.signature === signature) {
        this.sendJsonBody(response, 200, this.sessionSnapshotBody.body)
        return
      }
      const body = JSON.stringify({
        messages: safeMessages,
        truncated,
        isRunning: sessionInfo?.running ?? false,
        waitingForDesktop: pendingDialogs.length > 0,
        // The head keeps an older phone working; the list lets a reconnecting
        // phone show every open question, not just the newest.
        pendingDialog: pendingDialogs[0] ?? null,
        pendingDialogs,
        model: sessionModel.model,
        thinkingLevel: sessionModel.thinkingLevel
      })
      if (identity) {
        this.sessionSnapshotBody = { signature, body }
      }
      this.sendJsonBody(response, 200, body)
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

    if (request.method === 'POST' && url.pathname === '/api/session/model') {
      this.requireSameOrigin(request)
      await this.updateSessionModel(request, response, device.id)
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
    response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
    )
  }

  private sendJson(response: ServerResponse, status: number, value: unknown): void {
    this.sendJsonBody(response, status, JSON.stringify(value))
  }

  /**
   * An answer body through the wire, compressed when the request will take it.
   *
   * The tag names the answer's *content*, so one tag covers both encodings: a
   * phone that revalidates with it gets the `304` it holds either way, and
   * every answer here is `no-store`, so no shared cache can hand a gzip'd body
   * to a client that asked for identity. `Vary` is still sent above the
   * threshold, because the bytes of that answer do depend on the header.
   */
  private sendJsonBody(response: ServerResponse, status: number, body: string, etag?: string): void {
    const bytes = Buffer.byteLength(body)
    const headers: Record<string, string | number> = {
      'Content-Type': 'application/json; charset=utf-8'
    }
    if (etag) headers.ETag = etag
    if (bytes >= REMOTE_COMPRESS_MIN_BYTES) headers.Vary = 'Accept-Encoding'
    if (bytes >= REMOTE_COMPRESS_MIN_BYTES && acceptsGzip(response.req)) {
      const compressed = this.compress(body)
      headers['Content-Encoding'] = 'gzip'
      headers['Content-Length'] = compressed.byteLength
      response.writeHead(status, headers)
      response.end(compressed)
      return
    }
    headers['Content-Length'] = bytes
    response.writeHead(status, headers)
    response.end(body)
  }

  /**
   * The gzip of one body, remembered for the answer that repeats it.
   *
   * The phone's conversation snapshot is the same body on every reconnect that
   * found nothing new, and a snapshot of a real conversation is a few hundred
   * kilobytes — about a millisecond of codec. Keeping the last one turns that
   * into a string comparison. One entry is enough: the routes that repeat are
   * per conversation, and a second conversation replaces it.
   */
  private compress(body: string): Buffer {
    if (this.lastCompressed?.body === body) return this.lastCompressed.compressed
    const compressed = gzipSync(body)
    this.lastCompressed = { body, compressed }
    return compressed
  }

  private requireSameOrigin(request: IncomingMessage): void {
    const origin = request.headers.origin
    const host = request.headers.host
    if (!origin || !host) throw new HttpError(403, 'A same-origin request is required.')
    try {
      const parsed = new URL(origin)
      // A tunnel serves this page over HTTPS; the origin check is about which
      // site the request came from, not about the scheme the phone uses.
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        parsed.host.toLowerCase() !== host.toLowerCase()
      ) {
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
    // Through a tunnel the socket is loopback for everyone; the forwarded
    // header is the real peer, so one stranger cannot spend every phone's
    // pairing attempts.
    const address = this.clientAddress(request)
    const now = Date.now()
    const allowed =
      recordPairAttempt(this.pairAttempts, 'global', now, MAX_GLOBAL_PAIR_ATTEMPTS_PER_WINDOW) &&
      recordPairAttempt(this.pairAttempts, address, now)
    if (!allowed) {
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

  /**
   * Whether any conversation in the app has a runtime doing something.
   *
   * Every row the phone lists used to ask this question about itself — a path
   * canonicalisation and two map lookups per conversation, three thousand of
   * them for a home answer at its caps — when one answer covers the whole
   * screen: with no runtime running, no row is running. A running conversation
   * necessarily has a runtime, so `runningKeys()` is the exact precondition.
   */
  private anySessionRunning(): boolean {
    const keys = this.options.supervisor.runningKeys?.()
    // A supervisor that cannot say is not a supervisor with nothing running:
    // the per-row check is the fallback, and it is the safe one.
    return keys === undefined ? true : keys.length > 0
  }

  /** One conversation as the phone's list shows it. */
  private projectSession(session: SessionMeta, anyRunning: boolean): RemoteSession {
    return {
      id: session.id,
      name: session.name,
      preview: session.preview,
      updatedAt: session.updatedAt,
      messageCount: session.messageCount,
      model: session.model,
      isRunning: anyRunning ? this.isSessionRunning(session.file) : false
    }
  }

  /** What one project contributes to the activity answer. */
  private projectActivity(
    workspace: { id: string; path: string },
    listed: readonly SessionMeta[],
    anyRunning: boolean
  ): { runs: RemoteActivityRun[]; counts: RemoteWorkspaceActivity } {
    const runs: RemoteActivityRun[] = []
    // The dialog check is a path canonicalisation per row; with nothing waiting
    // for the reader there is nothing to find, and the common state is nothing.
    const dialogsPending = this.pendingDialogs.size > 0
    let running = 0
    let updatedAt: number | null = null
    for (const session of listed) {
      const isRunning = anyRunning ? this.isSessionRunning(session.file) : false
      const waitingForDesktop = dialogsPending &&
        (this.pendingDialogs.get(pathKey(session.file))?.length ?? 0) > 0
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
    return {
      workspaceId: workspace.id,
      sessionId: session.id,
      cwd: workspace.path,
      file: session.file,
      model: session.model,
      updatedAt: session.updatedAt
    }
  }

  private isSessionRunning(file: string): boolean {
    return this.options.supervisor.sessionInfo(file)?.running ?? false
  }

  private hasRunningRuntime(file: string): boolean {
    return typeof this.options.supervisor.has === 'function' && this.options.supervisor.has(file)
  }

  private resolveDefaultModel(): string | null {
    const current = this.options.settings.get()
    const rawModel = typeof current.model === 'string' ? current.model.trim() : ''
    const rawProvider = typeof current.provider === 'string' ? current.provider.trim() : ''
    const spec = rawModel
      ? (rawModel.includes('/') ? rawModel : rawProvider ? `${rawProvider}/${rawModel}` : '')
      : ''
    const parsed = splitRemoteModelSpec(spec)
    return parsed ? parsed.key : null
  }

  private resolveDefaultThinkingLevel(): ThinkingLevel | 'default' {
    const raw = typeof this.options.settings.get().thinkingLevel === 'string'
      ? this.options.settings.get().thinkingLevel!.trim().toLowerCase()
      : ''
    return isRemoteThinkingLevel(raw) ? raw : 'default'
  }

  private defaultThinkingOrNull(): ThinkingLevel | null {
    const level = this.resolveDefaultThinkingLevel()
    return level === 'default' ? null : level
  }

  /** Collect raw model candidates from the host adapter or an already-live runtime. */
  private async collectRemoteModelCandidates(): Promise<
    readonly (RemoteModelCandidate | Record<string, unknown>)[]
  > {
    if (this.options.listModels) return await this.options.listModels()
    const supervisor = this.options.supervisor
    if (typeof supervisor.runningKeys !== 'function' || typeof supervisor.request !== 'function') {
      return []
    }
    const keys = supervisor.runningKeys()
    for (const key of keys) {
      if (isSideSessionKey(key) || supervisor.sessionInfo?.(key)?.role === 'side') continue
      try {
        const data = await supervisor.request<{ models?: ModelInfo[] }>(
          key,
          'get_available_models',
          {},
          2_500,
          { sourceAction: 'remote-models', uiSessionId: key }
        )
        if (Array.isArray(data?.models) && data.models.length > 0) return data.models
      } catch {
        // Try next running runtime or fall through to an empty list.
      }
    }
    return []
  }

  private async listAvailableRemoteModels(deviceId: string): Promise<RemoteModelOption[]> {
    const rawModels = await this.awaitDeviceAction(deviceId, () => this.collectRemoteModelCandidates())
    const models: RemoteModelOption[] = []
    const seen = new Set<string>()
    for (const candidate of rawModels) {
      const option = sanitizeRemoteModelOption(candidate)
      if (!option || seen.has(option.key)) continue
      seen.add(option.key)
      models.push(option)
      if (models.length >= MAX_REMOTE_MODELS) break
    }
    return models
  }

  private async assertRemoteModelAvailable(deviceId: string, modelKey: string): Promise<void> {
    const hasCatalogSource =
      typeof this.options.listModels === 'function' ||
      (typeof this.options.supervisor.runningKeys === 'function' &&
        this.options.supervisor.runningKeys().some(
          (key) => !isSideSessionKey(key) && this.options.supervisor.sessionInfo?.(key)?.role !== 'side'
        ))
    if (!hasCatalogSource) return
    const models = await this.listAvailableRemoteModels(deviceId)
    if (models.length === 0 && !this.options.listModels) return
    if (!models.some((item) => item.key === modelKey)) {
      throw new HttpError(400, `Model "${modelKey}" is not available.`)
    }
  }

  /** GET /api/models: safe available model catalog plus desktop defaults. */
  private async sendModels(response: ServerResponse, deviceId: string): Promise<void> {
    const models = await this.listAvailableRemoteModels(deviceId)
    this.requireActiveDevice(deviceId)
    const payload: RemoteModelsResponse = {
      models,
      defaultModel: this.resolveDefaultModel(),
      defaultThinkingLevel: this.resolveDefaultThinkingLevel()
    }
    this.sendJson(response, 200, payload)
  }

  private async readLiveRuntimeState(deviceId: string, ref: SessionRef): Promise<PiState | undefined> {
    if (!this.hasRunningRuntime(ref.file) || typeof this.options.supervisor.request !== 'function') {
      return undefined
    }
    try {
      return await this.awaitSessionAction(deviceId, ref, () =>
        this.options.supervisor.request<PiState>(
          ref.file,
          'get_state',
          {},
          2_500,
          { sourceAction: 'remote-session-state', uiSessionId: ref.file }
        )
      )
    } catch (error) {
      if (error instanceof HttpError) throw error
      return undefined
    }
  }

  private getActiveSessionModelOverride(
    fileKey: string,
    ref: SessionRef,
    messages: readonly AgentMessage[] = []
  ): SessionModelOverride | undefined {
    const override = this.sessionModelOverrides.get(fileKey)
    if (!override) return undefined
    let latestPersistedAt = typeof ref.updatedAt === 'number' && Number.isFinite(ref.updatedAt) ? ref.updatedAt : 0
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const ts = messages[index]?.timestamp
      if (typeof ts === 'number' && Number.isFinite(ts)) {
        if (ts > latestPersistedAt) latestPersistedAt = ts
        break
      }
    }
    if (latestPersistedAt > override.updatedAt) {
      this.sessionModelOverrides.delete(fileKey)
      return undefined
    }
    return override
  }

  private async resolveSessionModelInfo(
    deviceId: string,
    ref: SessionRef,
    messages: readonly AgentMessage[] = []
  ): Promise<{ model: string | null; thinkingLevel: ThinkingLevel | null }> {
    const liveState = await this.readLiveRuntimeState(deviceId, ref)
    const liveModel = liveState?.model?.provider && liveState.model.id
      ? splitRemoteModelSpec(`${liveState.model.provider}/${liveState.model.id}`)?.key ?? null
      : null
    const liveThinking: ThinkingLevel | null = isRemoteThinkingLevel(liveState?.thinkingLevel)
      ? liveState.thinkingLevel
      : null

    const override = this.getActiveSessionModelOverride(pathKey(ref.file), ref, messages)
    let historyModel: string | null = null
    let historyThinking: ThinkingLevel | null = null
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (!historyModel && message.role === 'assistant' && typeof message.model === 'string' && message.model.trim()) {
        const spec = typeof message.provider === 'string' && message.provider.trim()
          ? `${message.provider.trim()}/${message.model.trim()}`
          : message.model.trim()
        historyModel = splitRemoteModelSpec(spec)?.key ?? null
      }
      if (!historyThinking && isRemoteThinkingLevel(message.thinkingLevel)) {
        historyThinking = message.thinkingLevel
      }
      if (historyModel && historyThinking) break
    }
    const defaultModel = this.resolveDefaultModel()
    let metaModel: string | null = null
    if (typeof ref.model === 'string' && ref.model.trim()) {
      const raw = ref.model.trim()
      const parsed = splitRemoteModelSpec(raw)
      if (parsed) metaModel = parsed.key
      else if (defaultModel && defaultModel.endsWith(`/${raw}`)) metaModel = defaultModel
      else metaModel = null
    }

    const model =
      liveModel ??
      (override && 'model' in override
        ? (override.model === null ? defaultModel : override.model ?? null)
        : historyModel ?? metaModel ?? defaultModel)
    const thinkingLevel =
      liveThinking ??
      (override && 'thinkingLevel' in override
        ? (override.thinkingLevel === null ? this.defaultThinkingOrNull() : override.thinkingLevel ?? null)
        : historyThinking ?? this.defaultThinkingOrNull())
    return { model, thinkingLevel }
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
    const anyRunning = this.anySessionRunning()
    for (const workspace of registered) {
      const sessions = listedByWorkspace.get(workspace.id) ?? []
      const projection = this.projectActivity(workspace, sessions, anyRunning)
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
    const core = JSON.stringify({ runs: activity.runs, workspaces: activity.workspaces })
    if (this.activityCache?.core === core) {
      const previous = this.activityCache
      previous.at = now
      previous.signature = signature
      this.requireActiveDevice(deviceId)
      const incoming = typeof request.headers['if-none-match'] === 'string' ? request.headers['if-none-match'] : ''
      if (incoming && incoming === previous.etag) {
        response.writeHead(304, { ETag: previous.etag })
        response.end()
        return
      }
      this.sendJsonBody(response, 200, previous.body, previous.etag)
      return
    }
    const body = JSON.stringify(activity)
    const etag = `"${createHash('sha1').update(signature).update(body).digest('hex').slice(0, 20)}"`
    this.activityCache = { at: now, signature, core, body, etag }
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
      .flatMap(([fileKey, queue]) => queue.map((dialog) => `${fileKey}:${dialog.id}`))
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
      'Cache-Control': 'no-cache, no-transform',
      // A reader-run nginx/ngrok/tunnel in front of this port buffers a
      // response unless it is told not to, and a buffered stream delivers the
      // transcript once the run ends instead of while it is written.
      'X-Accel-Buffering': 'no'
    })
    const socket = response.socket
    // Enable OS-level TCP keep-alive probes so a peer that vanishes without a
    // TCP FIN is detected even while 20 s SSE comments still fit in the kernel
    // send buffer (Node's socket.setTimeout resets on every write).
    if (socket && typeof socket.setKeepAlive === 'function') {
      socket.setKeepAlive(true, REMOTE_STREAM_KEEPALIVE_MS)
    }
    // eslint-disable-next-line prefer-const -- its single assignment is below; the callbacks above read it first.
    let stream: EventStream | undefined
    const onClose = (): void => {
      if (stream) this.closeStream(stream)
    }
    const onDrain = (): void => {
      if (!stream?.drainTimer) return
      clearTimeout(stream.drainTimer)
      stream.drainTimer = undefined
    }
    const onTimeout = (): void => {
      if (stream) this.closeStream(stream, true)
    }
    const heartbeat = setInterval(() => {
      if (!stream) return
      // Never pile keep-alive frames behind an already-backpressured socket
      // (doing so also avoids resetting the socket timeout on a wedged peer).
      if (stream.drainTimer || stream.response.writableNeedDrain) return
      this.writeStream(stream, ': keep-alive\n\n')
    }, REMOTE_STREAM_HEARTBEAT_MS)
    stream = {
      deviceId,
      workspaceId: ref.workspaceId,
      sessionId: ref.sessionId,
      fileKey: pathKey(ref.file),
      response,
      heartbeat,
      cleanup: () => {
        if (typeof response.removeListener === 'function') {
          response.removeListener('close', onClose)
          response.removeListener('drain', onDrain)
        }
        if (socket) {
          if (typeof socket.removeListener === 'function') {
            socket.removeListener('timeout', onTimeout)
          }
          if (!socket.destroyed && typeof socket.setTimeout === 'function') {
            socket.setTimeout(0)
          }
        }
      }
    }
    stream.heartbeat.unref?.()
    this.streams.add(stream)
    this.sessionRefs.set(stream.fileKey, ref)
    response.on('close', onClose)
    if (typeof response.on === 'function') response.on('drain', onDrain)
    // Force-destroy on socket timeout so half-open sockets are actually reaped
    // instead of hanging in response.end().
    socket?.setTimeout?.(REMOTE_STREAM_IDLE_MS, onTimeout)
    this.writeStream(stream, 'retry: 2000\n\n')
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

  /**
   * Whether the phone hung up before its request finished.
   *
   * A prompt waits for a cold Pi boot and then for the folder gate; the phone
   * gives every request a 20-second deadline and lets the reader press send
   * again. Without observing the request's `close`, the abandoned prompt was
   * still delivered when Pi came up — so the phone reported a failure while
   * the turn ran, and a retry duplicated it (or started a second
   * conversation). The supervisor's preflight runs immediately before the
   * prompt is invoked, including after a queued job is dequeued, so that is
   * where the check belongs.
   */
  private trackClientGone(response: ServerResponse): () => boolean {
    let gone = false
    const listen = (response as { once?: (event: string, listener: () => void) => void }).once
    if (typeof listen === 'function') {
      listen.call(response, 'close', () => {
        if (!response.writableEnded) gone = true
      })
    }
    return () => gone
  }

  private async sendMessage(
    request: IncomingMessage,
    response: ServerResponse,
    deviceId: string
  ): Promise<void> {
    // Text is bounded by `MAX_REMOTE_MESSAGE_CHARS`; pictures travel inline as
    // base64, so the body needs room for the encoded form plus the JSON.
    const body = await this.awaitDeviceAction(deviceId, () =>
      this.readJson(request, MAX_REMOTE_MESSAGE_WITH_IMAGES_BYTES)
    )
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
    const message = typeof body.message === 'string' ? body.message.trim() : ''
    if (!message || message.length > MAX_REMOTE_MESSAGE_CHARS) {
      throw new HttpError(400, `Enter a message up to ${MAX_REMOTE_MESSAGE_CHARS.toLocaleString()} characters.`)
    }
    const images = readRemoteMessageImages(body.images)
    let parsedModel: { provider: string; modelId: string; key: string } | undefined
    if (Object.prototype.hasOwnProperty.call(body, 'model') && body.model !== undefined) {
      const parsed = splitRemoteModelSpec(body.model)
      if (!parsed) throw new HttpError(400, 'Invalid model specification.')
      await this.assertRemoteModelAvailable(deviceId, parsed.key)
      parsedModel = parsed
    }
    let parsedThinking: ThinkingLevel | undefined
    if (Object.prototype.hasOwnProperty.call(body, 'thinkingLevel') && body.thinkingLevel !== undefined) {
      if (!isRemoteThinkingLevel(body.thinkingLevel)) {
        throw new HttpError(400, 'Invalid thinking level.')
      }
      parsedThinking = body.thinkingLevel
    }
    const clientGone = this.trackClientGone(response)

    const workspace = this.getWorkspace(workspaceId)
    if (!sessionId) {
      // An empty session id starts a new conversation in the workspace: the
      // scheduled-task draft pattern, with the rekey hand-back so the phone
      // can open the conversation it just created instead of refreshing.
      await this.sendToNewConversation(
        response,
        deviceId,
        workspace,
        message,
        images,
        parsedModel?.key,
        parsedThinking
      )
      return
    }
    const ref = await this.awaitWorkspaceAction(deviceId, workspace, () => this.resolveSession(workspaceId, sessionId))
    const fileKey = pathKey(ref.file)
    const storedOverride = this.getActiveSessionModelOverride(fileKey, ref)
    const effectiveModelKey =
      parsedModel?.key ??
      (storedOverride && 'model' in storedOverride
        ? (storedOverride.model === null ? this.resolveDefaultModel() : storedOverride.model)
        : undefined)
    const targetModel = effectiveModelKey ? splitRemoteModelSpec(effectiveModelKey) : null
    const targetThinking =
      parsedThinking ??
      (storedOverride && 'thinkingLevel' in storedOverride
        ? (storedOverride.thinkingLevel === null ? this.defaultThinkingOrNull() : storedOverride.thinkingLevel)
        : undefined)

    const started = await this.awaitSessionAction(
      deviceId,
      ref,
      () => this.options.supervisor.ensure({
        sessionKey: ref.file,
        cwd: ref.cwd,
        sessionFile: ref.file,
        customInstructions: this.options.customInstructions(ref.cwd),
        ...(targetModel ? { model: targetModel.key } : {}),
        ...(targetThinking ? { thinkingLevel: targetThinking } : {})
      })
    )
    if (!started.ok) throw new HttpError(503, started.error ?? 'Pi could not start for this conversation.')
    if (clientGone()) throw new HttpError(499, 'The phone disconnected before the message was sent.')

    if (targetModel || targetThinking) {
      let liveState: PiState | undefined
      try {
        liveState = await this.awaitSessionAction(deviceId, ref, () =>
          this.options.supervisor.request<PiState>(
            ref.file,
            'get_state',
            {},
            5_000,
            { sourceAction: 'remote-get-state', uiSessionId: ref.file }
          )
        )
      } catch (error) {
        if (error instanceof HttpError) throw error
        liveState = undefined
      }
      const liveModelKey = liveState?.model?.provider && liveState.model.id
        ? `${liveState.model.provider}/${liveState.model.id}`
        : undefined
      if (targetModel && liveModelKey !== targetModel.key) {
        if (clientGone()) throw new HttpError(499, 'The phone disconnected before the message was sent.')
        try {
          await this.awaitSessionAction(deviceId, ref, () =>
            this.options.supervisor.request(
              ref.file,
              'set_model',
              { provider: targetModel.provider, modelId: targetModel.modelId },
              10_000,
              { sourceAction: 'remote-set-model', uiSessionId: ref.file }
            )
          )
        } catch (error) {
          throw this.sessionActionError(error, 'Pi could not switch the model for this conversation.')
        }
      }
      if (targetThinking && liveState?.thinkingLevel !== targetThinking) {
        if (clientGone()) throw new HttpError(499, 'The phone disconnected before the message was sent.')
        try {
          await this.awaitSessionAction(deviceId, ref, () =>
            this.options.supervisor.request(
              ref.file,
              'set_thinking_level',
              { level: targetThinking },
              10_000,
              { sourceAction: 'remote-set-thinking', uiSessionId: ref.file }
            )
          )
        } catch (error) {
          throw this.sessionActionError(error, 'Pi could not switch the thinking level for this conversation.')
        }
      }
      // Once the runtime is running and has applied any pending cold override
      // or explicit message override, the live runtime is the source of truth.
      this.sessionModelOverrides.delete(fileKey)
    }

    try {
      await this.awaitSessionAction(
        deviceId,
        ref,
        () => this.options.supervisor.request(
          ref.file,
          'prompt',
          { message, streamingBehavior: 'steer', ...(images.length ? { images } : {}) },
          900_000,
          { sourceAction: 'remote-send', uiSessionId: ref.file },
          () => {
            if (clientGone()) throw new Error('The phone disconnected before the message was sent.')
            this.requireActiveSession(deviceId, ref)
          }
        )
      )
    } catch (error) {
      throw this.sessionActionError(error, 'Pi could not take the message.')
    }
    this.sendJson(response, 200, { ok: true })
  }

  /**
   * POST /api/session/model: update the model and/or thinking intensity for one
   * conversation. Applies immediately to a running runtime; otherwise stores
   * the validated override to apply when the next message runs.
   */
  private async updateSessionModel(
    request: IncomingMessage,
    response: ServerResponse,
    deviceId: string
  ): Promise<void> {
    const body = await this.awaitDeviceAction(deviceId, () =>
      this.readJson(request, MAX_PAIR_BODY_BYTES)
    )
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
    const hasModel = Object.prototype.hasOwnProperty.call(body, 'model') && body.model !== undefined
    const hasThinking =
      Object.prototype.hasOwnProperty.call(body, 'thinkingLevel') && body.thinkingLevel !== undefined
    if (!hasModel && !hasThinking) {
      throw new HttpError(400, 'Specify a model or thinking level.')
    }

    let requestedModel: { provider: string; modelId: string; key: string } | null | undefined
    if (hasModel) {
      if (body.model === null) {
        requestedModel = null
      } else {
        const parsed = splitRemoteModelSpec(body.model)
        if (!parsed) throw new HttpError(400, 'Invalid model specification.')
        await this.assertRemoteModelAvailable(deviceId, parsed.key)
        requestedModel = parsed
      }
    }

    let requestedThinking: ThinkingLevel | null | undefined
    if (hasThinking) {
      if (body.thinkingLevel === null) {
        requestedThinking = null
      } else if (isRemoteThinkingLevel(body.thinkingLevel)) {
        requestedThinking = body.thinkingLevel
      } else {
        throw new HttpError(400, 'Invalid thinking level.')
      }
    }

    const workspace = this.getWorkspace(workspaceId)
    const ref = await this.awaitWorkspaceAction(deviceId, workspace, () =>
      this.resolveSession(workspaceId, sessionId)
    )

    const fileKey = pathKey(ref.file)
    const running = this.hasRunningRuntime(ref.file)
    const applyModel = hasModel
      ? (requestedModel ?? splitRemoteModelSpec(this.resolveDefaultModel() ?? ''))
      : null
    const applyThinking = hasThinking
      ? (requestedThinking ?? this.defaultThinkingOrNull())
      : null

    let modelUpdated = false
    if (running && hasModel && applyModel) {
      try {
        await this.awaitSessionAction(deviceId, ref, () =>
          this.options.supervisor.request(
            ref.file,
            'set_model',
            { provider: applyModel.provider, modelId: applyModel.modelId },
            10_000,
            { sourceAction: 'remote-set-model', uiSessionId: ref.file }
          )
        )
        modelUpdated = true
      } catch (error) {
        const err = this.sessionActionError(error, 'Pi could not switch the model for this conversation.')
        const actual = await this.resolveSessionModelInfo(deviceId, ref).catch(() => undefined)
        if (actual) {
          this.broadcastSessionModel(fileKey, actual.model, actual.thinkingLevel)
          throw new HttpError(err.status, err.message, {
            model: actual.model,
            thinkingLevel: actual.thinkingLevel
          })
        }
        throw err
      }
    }
    if (running && hasThinking && applyThinking) {
      try {
        await this.awaitSessionAction(deviceId, ref, () =>
          this.options.supervisor.request(
            ref.file,
            'set_thinking_level',
            { level: applyThinking },
            10_000,
            { sourceAction: 'remote-set-thinking', uiSessionId: ref.file }
          )
        )
      } catch (error) {
        const err = this.sessionActionError(
          error,
          'Pi could not switch the thinking level for this conversation.'
        )
        if (modelUpdated) this.sessionModelOverrides.delete(fileKey)
        const actual = await this.resolveSessionModelInfo(deviceId, ref).catch(() => undefined)
        if (actual) {
          this.broadcastSessionModel(fileKey, actual.model, actual.thinkingLevel)
          throw new HttpError(err.status, err.message, {
            model: actual.model,
            thinkingLevel: actual.thinkingLevel
          })
        }
        throw err
      }
    }

    if (running) {
      this.sessionModelOverrides.delete(fileKey)
    } else {
      const existing = this.getActiveSessionModelOverride(fileKey, ref)
      const nextOverride: SessionModelOverride = {
        ...(existing ?? {}),
        updatedAt: Date.now()
      }
      if (hasModel) nextOverride.model = requestedModel ? requestedModel.key : null
      if (hasThinking) nextOverride.thinkingLevel = requestedThinking ?? null
      this.setSessionModelOverride(fileKey, nextOverride)
    }

    const resolved = await this.resolveSessionModelInfo(deviceId, ref)
    this.requireActiveSession(deviceId, ref)
    this.broadcastSessionModel(fileKey, resolved.model, resolved.thinkingLevel)
    this.sendJson(response, 200, {
      ok: true,
      model: resolved.model,
      thinkingLevel: resolved.thinkingLevel
    })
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
    if (!this.pendingDialogs.get(fileKey)?.some((dialog) => dialog.id === dialogId)) {
      throw new HttpError(409, 'The dialog is no longer open.')
    }
    const answered = await this.awaitSessionAction(deviceId, ref, () =>
      Promise.resolve(this.options.supervisor.respondUi(ref.file, dialogId, dialogResponse))
    )
    // Pi may have settled the dialog itself (its own timeout) between the card
    // and the tap. Saying `ok` would drop the card while the agent carried on
    // with Pi's default answer, so report the truth instead.
    if (!answered) {
      this.deletePendingDialog(fileKey, dialogId)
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
    message: string,
    images: ImageContent[],
    model?: string,
    thinkingLevel?: ThinkingLevel
  ): Promise<void> {
    this.requireActiveDevice(deviceId)
    this.requireActiveWorkspace(workspace.id, workspace.path)
    const clientGone = this.trackClientGone(response)
    const draftKey = `draft:${randomUUID()}`
    const rekey = this.awaitDraftRekey(draftKey)
    try {
      const started = await this.options.supervisor.ensure({
        sessionKey: draftKey,
        cwd: workspace.path,
        customInstructions: this.options.customInstructions(workspace.path),
        ...(model ? { model } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {})
      })
      if (!started.ok) throw new HttpError(503, started.error ?? 'Pi could not start for this conversation.')
      if (clientGone()) throw new HttpError(499, 'The phone disconnected before the message was sent.')
      this.requireActiveDevice(deviceId)
      this.requireActiveWorkspace(workspace.id, workspace.path)
      try {
        await this.options.supervisor.request(
          draftKey,
          'prompt',
          { message, streamingBehavior: 'steer', ...(images.length ? { images } : {}) },
          900_000,
          { sourceAction: 'remote-send', uiSessionId: draftKey },
          () => {
            if (clientGone()) throw new Error('The phone disconnected before the message was sent.')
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
        if ((model || thinkingLevel) && !this.hasRunningRuntime(file)) {
          this.setSessionModelOverride(pathKey(file), {
            ...(model ? { model } : {}),
            ...(thinkingLevel ? { thinkingLevel } : {}),
            updatedAt: Date.now()
          })
        }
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
