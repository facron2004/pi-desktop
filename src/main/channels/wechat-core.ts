/**
 * WeChat 微信智能机器人 channel core — the iLink bot protocol in long-poll
 * mode: a QR code login binds the bot, `getUpdates` pulls messages and
 * `sendMessage` answers them. No bridge process and no public URL, the same
 * shape as the Feishu and WeCom channels.
 *
 * Ported from `@tencent-weixin/openclaw-weixin` 2.4.10 (MIT, Tencent):
 * - `src/auth/login-qr.ts` — the QR login state machine (scan → verify →
 *   confirm, IDC redirect, expiry refresh).
 * - `src/monitor/monitor.ts` — the getUpdates long-poll loop, cursor and
 *   backoff, `-14` relogin semantics.
 * - `src/api/api.ts` — `parseWeixinApiJson` (uint64-safe ids) and the
 *   notifystart/notifystop doorbells.
 * - `src/messaging/markdown-filter.ts` — `StreamingMarkdownFilter`, ported
 *   verbatim: WeChat renders markdown poorly, so markers that would smear
 *   CJK prose are stripped while code, tables and rules pass through.
 *
 * The HTTP layer is injected (`WechatHttpTransport`) so tests drive the whole
 * state machine without a network, and `wechat.ts` supplies the fetch-based
 * transport with the iLink headers.
 */
import { randomUUID } from 'node:crypto'
import type { ImChannelConfig, WechatBotSession, WechatLoginStatus } from '@shared/types'
import type { ChannelAdapter, ChannelAdapterContext } from './im-channel-service'

/* ------------------------------------------------------------------ *
 * Constants (mirroring the upstream channel)
 * ------------------------------------------------------------------ */

/** Fixed base for every QR request; the account's own base comes from login. */
const FIXED_BASE_URL = 'https://ilinkai.weixin.qq.com'
/** `bot_type` of this channel build, as the iLink API expects. */
const DEFAULT_BOT_TYPE = '3'
/** One QR code lives about five minutes; expired codes refresh inside a login. */
const QR_POLL_TIMEOUT_MS = 35_000
const QR_POLL_GAP_MS = 1_000
/** Whole-login ceiling from the upstream CLI; after it the QR flow restarts. */
const LOGIN_TIMEOUT_MS = 480_000
const GET_QRCODE_TIMEOUT_MS = 20_000

const LONG_POLL_DEFAULT_MS = 35_000
/** The client must time out before the server holds the poll open. */
const LONG_POLL_BUFFER_MS = 5_000
const LONG_POLL_MIN_MS = 5_000
const LONG_POLL_MAX_MS = 120_000
const BACKOFF_FAST_MS = 2_000
const BACKOFF_SLOW_MS = 30_000
const BACKOFF_FAILURES_BEFORE_SLOW = 3

const SEND_TIMEOUT_MS = 20_000
const TEST_TIMEOUT_MS = 2_500
const NOTIFY_TIMEOUT_MS = 10_000

/** Outbound message constants from the upstream wire types. */
const ITEM_TYPE_TEXT = 1
const MESSAGE_TYPE_BOT = 2
const MESSAGE_STATE_FINISH = 2

const LOG_TAG = '[pi-desktop] wechat channel:'

/** Only official WeChat / Tencent iLink HTTPS hosts may receive bot tokens. */
function isAllowedWechatHostname(hostname: string): boolean {
  const host = hostname.toLowerCase()
  if (!host || !/^[a-z0-9.-]+$/.test(host) || host.endsWith('.')) return false
  return (
    host === 'weixin.qq.com' ||
    host.endsWith('.weixin.qq.com') ||
    host === 'wechat.com' ||
    host.endsWith('.wechat.com')
  )
}

/** Validate a WeChat iLink API base URL (`https:` + allowed WeChat hostname). */
export function isAllowedWechatBaseUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  if (parsed.username || parsed.password) return false
  if (parsed.port && parsed.port !== '443') return false
  if (parsed.search || parsed.hash) return false
  return isAllowedWechatHostname(parsed.hostname)
}

/** Validate a `redirect_host` value and return its `https://<host>` origin, or null. */
export function parseWechatRedirectHost(rawHost: unknown): string | null {
  if (typeof rawHost !== 'string') return null
  const trimmed = rawHost.trim()
  if (!trimmed || /[/?#@\\\s]/.test(trimmed)) return null
  let parsed: URL
  try {
    parsed = new URL(`https://${trimmed}`)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  if (parsed.username || parsed.password) return null
  if (parsed.port && parsed.port !== '443') return null
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) return null
  if (!isAllowedWechatHostname(parsed.hostname)) return null
  return parsed.origin
}

/** Session revoked server-side; the QR flow has to run again. */
const STALE_SESSION_CODE = -14

/** The iLink app id this channel build identifies as (upstream package.json). */
export const ILINK_APP_ID = 'bot'
/**
 * The upstream channel protocol version this port speaks — reported as
 * `base_info.channel_version` so the server reads a build it knows.
 */
export const CHANNEL_PROTOCOL_VERSION = '2.4.10'

/* ------------------------------------------------------------------ *
 * Wire shapes (only what this core touches)
 * ------------------------------------------------------------------ */

interface WechatInboundItem {
  type?: number
  text_item?: { text?: unknown }
  voice_item?: { text?: unknown }
  image_item?: unknown
  video_item?: unknown
  file_item?: unknown
  ref_msg?: { title?: unknown }
}

interface WechatInboundMessage {
  from_user_id?: unknown
  message_type?: unknown
  client_id?: unknown
  message_id?: unknown
  msg_id?: unknown
  context_token?: unknown
  item_list?: WechatInboundItem[]
}

interface GetUpdatesResponse {
  get_updates_buf?: unknown
  longpolling_timeout_ms?: unknown
  msgs?: WechatInboundMessage[] | null
  ret?: number
  errcode?: number
  errmsg?: string
}

interface QrCodeResponse {
  qrcode?: string
  qrcode_img_content?: string
}

type QrLoginStatus =
  | 'wait'
  | 'scaned'
  | 'confirmed'
  | 'expired'
  | 'scaned_but_redirect'
  | 'need_verifycode'
  | 'verify_code_blocked'
  | 'binded_redirect'

interface QrStatusResponse {
  status?: QrLoginStatus
  bot_token?: string
  ilink_bot_id?: string
  baseurl?: string
  ilink_user_id?: string
  redirect_host?: string
}

/* ------------------------------------------------------------------ *
 * Transport seam
 * ------------------------------------------------------------------ */

export interface WechatHttpCall {
  /** Endpoint path (with query string) relative to the transport's base URL. */
  endpoint: string
  /** JSON body; a POST when present, a GET when absent. */
  body?: unknown
  /** Bearer token for authenticated calls. */
  token?: string
  timeoutMs?: number
  label: string
  /** The channel's lifetime abort; long polls listen to it. */
  abortSignal?: AbortSignal
}

export interface WechatHttpTransport {
  call(request: WechatHttpCall): Promise<string>
}

export interface WechatCoreDeps {
  /** Transport for one API base URL (the login host and later the account's). */
  createTransport: (baseUrl: string) => WechatHttpTransport
  /** Product version reported in base_info and the client header. */
  clientVersion: string
  /** Injectable for tests: resolves early when the signal aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  now?: () => number
}

/* ------------------------------------------------------------------ *
 * uint64-safe JSON parse (ported verbatim from api.ts)
 * ------------------------------------------------------------------ */

const LOSSLESS_ID_FIELDS = new Set(['message_id', 'msg_id', 'svr_id'])

/**
 * Quote uint64 message identifiers before JSON.parse sees them. This scanner
 * only rewrites actual object properties, never matching text inside JSON
 * strings.
 */
export function parseWeixinApiJson<T>(rawText: string): T {
  let output = ''
  let index = 0
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++]
      continue
    }

    const stringStart = index
    index++
    let escaped = false
    while (index < rawText.length) {
      const char = rawText[index++]
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === '"') {
        break
      }
    }
    const stringToken = rawText.slice(stringStart, index)
    output += stringToken

    let cursor = index
    while (/\s/.test(rawText[cursor] ?? '')) cursor++
    if (rawText[cursor] !== ':') continue

    let key: unknown
    try {
      key = JSON.parse(stringToken)
    } catch {
      continue
    }
    if (typeof key !== 'string' || !LOSSLESS_ID_FIELDS.has(key)) continue

    output += rawText.slice(index, cursor + 1)
    cursor++
    while (/\s/.test(rawText[cursor] ?? '')) {
      output += rawText[cursor++]
    }
    const numberStart = cursor
    if (rawText[cursor] === '-') cursor++
    while (/\d/.test(rawText[cursor] ?? '')) cursor++
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === '-')) {
      output += `"${rawText.slice(numberStart, cursor)}"`
      index = cursor
    } else {
      index = numberStart
    }
  }
  return JSON.parse(output) as T
}

/* ------------------------------------------------------------------ *
 * Markdown filter (ported verbatim from markdown-filter.ts)
 * ------------------------------------------------------------------ */

/**
 * Streaming markdown filter — character-level state machine that strips
 * unsupported markdown syntax on-the-fly.
 *
 * Outputs as much filtered text as possible on each `feed()` call, only
 * holding back the minimum characters needed for pattern disambiguation
 * (e.g. a trailing `*` that might become `***`).
 *
 * Constructs passed through (not filtered):
 * - Code fences (```)
 * - Inline code (`)
 * - Tables (|...|)
 * - Horizontal rules (---, ***, ___)
 * - Bold (**)
 * - Italic/bold-italic wrapping non-CJK content
 *
 * Constructs filtered (markers stripped, content kept):
 * - Italic/bold-italic wrapping CJK content
 * - Headings H5/H6 (#####, ######)
 * - Images (![alt](url)) — removed entirely
 *
 * States:
 * - **sol** (start-of-line): checks for line-start patterns (```, >, #####, indent)
 * - **body**: scans for inline patterns (![, ~~, ***) and outputs safe chars
 * - **fence**: inside a fenced code block, passes through until closing ```
 * - **inline**: accumulating content inside an inline marker pair
 */
export class StreamingMarkdownFilter {
  private buf = ''
  private fence = false
  private sol = true
  private inl: { type: 'image' | 'bold3' | 'italic' | 'ubold3' | 'uitalic'; acc: string } | null = null

  feed(delta: string): string {
    this.buf += delta
    return this.pump(false)
  }

  flush(): string {
    return this.pump(true)
  }

  private pump(eof: boolean): string {
    let out = ''
    while (this.buf) {
      const sLen = this.buf.length
      const sSol = this.sol
      const sFence = this.fence
      const sInl = this.inl

      if (this.fence) out += this.pumpFence(eof)
      else if (this.inl) out += this.pumpInline(eof)
      else if (this.sol) out += this.pumpSOL(eof)
      else out += this.pumpBody(eof)

      if (this.buf.length === sLen && this.sol === sSol && this.fence === sFence && this.inl === sInl) break
    }

    if (eof && this.inl) {
      const markers: Record<string, string> = {
        image: '![',
        bold3: '***',
        italic: '*',
        ubold3: '___',
        uitalic: '_'
      }
      out += (markers[this.inl.type] ?? '') + this.inl.acc
      this.inl = null
    }
    return out
  }

  /** Inside a code fence: pass content and markers through verbatim. */
  private pumpFence(eof: boolean): string {
    if (this.sol) {
      if (this.buf.length < 3 && !eof) return ''
      if (this.buf.startsWith('```')) {
        const nl = this.buf.indexOf('\n', 3)
        if (nl !== -1) {
          this.fence = false
          const line = this.buf.slice(0, nl + 1)
          this.buf = this.buf.slice(nl + 1)
          this.sol = true
          return line
        }
        if (eof) {
          this.fence = false
          const line = this.buf
          this.buf = ''
          return line
        }
        return ''
      }
      this.sol = false
    }
    const nl = this.buf.indexOf('\n')
    if (nl !== -1) {
      const chunk = this.buf.slice(0, nl + 1)
      this.buf = this.buf.slice(nl + 1)
      this.sol = true
      return chunk
    }
    const chunk = this.buf
    this.buf = ''
    return chunk
  }

  /** At start of line: detect and consume line-start patterns, then transition to body. */
  private pumpSOL(eof: boolean): string {
    const b = this.buf

    if (b[0] === '\n') {
      this.buf = b.slice(1)
      return '\n'
    }

    if (b[0] === '`') {
      if (b.length < 3 && !eof) return ''
      if (b.startsWith('```')) {
        const nl = b.indexOf('\n', 3)
        if (nl !== -1) {
          this.fence = true
          const line = b.slice(0, nl + 1)
          this.buf = b.slice(nl + 1)
          this.sol = true
          return line
        }
        if (eof) {
          this.buf = ''
          return b
        }
        return ''
      }
      this.sol = false
      return ''
    }

    if (b[0] === '>') {
      this.sol = false
      return ''
    }

    if (b[0] === '#') {
      let n = 0
      while (n < b.length && b[n] === '#') n++
      if (n === b.length && !eof) return ''
      if (n >= 5 && n <= 6 && n < b.length && b[n] === ' ') {
        this.buf = b.slice(n + 1)
        this.sol = false
        return ''
      }
      this.sol = false
      return ''
    }

    if (b[0] === ' ' || b[0] === '\t') {
      if (b.search(/[^ \t]/) === -1 && !eof) return ''
      this.sol = false
      return ''
    }

    if (b[0] === '-' || b[0] === '*' || b[0] === '_') {
      const ch = b[0]
      let j = 0
      while (j < b.length && (b[j] === ch || b[j] === ' ')) j++
      if (j === b.length && !eof) return ''
      if (j === b.length || b[j] === '\n') {
        let count = 0
        for (let k = 0; k < j; k++) if (b[k] === ch) count++
        if (count >= 3) {
          if (j < b.length) {
            this.buf = b.slice(j + 1)
            this.sol = true
            return b.slice(0, j + 1)
          }
          this.buf = ''
          return b
        }
      }
      this.sol = false
      return ''
    }

    this.sol = false
    return ''
  }

  /** Scan line body for inline pattern triggers; output safe chars eagerly. */
  private pumpBody(eof: boolean): string {
    let out = ''
    let i = 0
    while (i < this.buf.length) {
      const c = this.buf[i]
      if (c === '\n') {
        out += this.buf.slice(0, i + 1)
        this.buf = this.buf.slice(i + 1)
        this.sol = true
        return out
      }
      if (c === '!' && i + 1 < this.buf.length && this.buf[i + 1] === '[') {
        out += this.buf.slice(0, i)
        this.buf = this.buf.slice(i + 2)
        this.inl = { type: 'image', acc: '' }
        return out
      }
      if (c === '~') {
        i++
        continue
      }
      if (c === '*') {
        if (i + 2 < this.buf.length && this.buf[i + 1] === '*' && this.buf[i + 2] === '*') {
          out += this.buf.slice(0, i)
          this.buf = this.buf.slice(i + 3)
          this.inl = { type: 'bold3', acc: '' }
          return out
        }
        if (i + 1 < this.buf.length && this.buf[i + 1] === '*') {
          i += 2
          continue
        }
        if (i + 1 < this.buf.length && this.buf[i + 1] !== ' ' && this.buf[i + 1] !== '\n') {
          out += this.buf.slice(0, i)
          this.buf = this.buf.slice(i + 1)
          this.inl = { type: 'italic', acc: '' }
          return out
        }
        i++
        continue
      }
      if (c === '_') {
        if (i + 2 < this.buf.length && this.buf[i + 1] === '_' && this.buf[i + 2] === '_') {
          out += this.buf.slice(0, i)
          this.buf = this.buf.slice(i + 3)
          this.inl = { type: 'ubold3', acc: '' }
          return out
        }
        if (i + 1 < this.buf.length && this.buf[i + 1] === '_') {
          i += 2
          continue
        }
        if (i + 1 < this.buf.length && this.buf[i + 1] !== ' ' && this.buf[i + 1] !== '\n') {
          out += this.buf.slice(0, i)
          this.buf = this.buf.slice(i + 1)
          this.inl = { type: 'uitalic', acc: '' }
          return out
        }
        i++
        continue
      }
      i++
    }

    let hold = 0
    if (!eof) {
      if (this.buf.endsWith('**')) hold = 2
      else if (this.buf.endsWith('__')) hold = 2
      else if (this.buf.endsWith('*')) hold = 1
      else if (this.buf.endsWith('_')) hold = 1
      else if (this.buf.endsWith('!')) hold = 1
    }
    out += this.buf.slice(0, this.buf.length - hold)
    this.buf = hold > 0 ? this.buf.slice(-hold) : ''
    return out
  }

  /** Accumulate inline content until closing marker is found. */
  private pumpInline(_eof: boolean): string {
    if (!this.inl) return ''
    this.inl.acc += this.buf
    this.buf = ''

    switch (this.inl.type) {
      case 'bold3': {
        const idx = this.inl.acc.indexOf('***')
        if (idx !== -1) {
          const content = this.inl.acc.slice(0, idx)
          this.buf = this.inl.acc.slice(idx + 3)
          this.inl = null
          if (StreamingMarkdownFilter.containsCJK(content)) return content
          return `***${content}***`
        }
        return ''
      }
      case 'ubold3': {
        const idx = this.inl.acc.indexOf('___')
        if (idx !== -1) {
          const content = this.inl.acc.slice(0, idx)
          this.buf = this.inl.acc.slice(idx + 3)
          this.inl = null
          if (StreamingMarkdownFilter.containsCJK(content)) return content
          return `___${content}___`
        }
        return ''
      }
      case 'italic': {
        for (let j = 0; j < this.inl.acc.length; j++) {
          if (this.inl.acc[j] === '\n') {
            const r = '*' + this.inl.acc.slice(0, j + 1)
            this.buf = this.inl.acc.slice(j + 1)
            this.inl = null
            this.sol = true
            return r
          }
          if (this.inl.acc[j] === '*') {
            if (j + 1 < this.inl.acc.length && this.inl.acc[j + 1] === '*') {
              j++
              continue
            }
            const content = this.inl.acc.slice(0, j)
            this.buf = this.inl.acc.slice(j + 1)
            this.inl = null
            if (StreamingMarkdownFilter.containsCJK(content)) return content
            return `*${content}*`
          }
        }
        return ''
      }
      case 'uitalic': {
        for (let j = 0; j < this.inl.acc.length; j++) {
          if (this.inl.acc[j] === '\n') {
            const r = '_' + this.inl.acc.slice(0, j + 1)
            this.buf = this.inl.acc.slice(j + 1)
            this.inl = null
            this.sol = true
            return r
          }
          if (this.inl.acc[j] === '_') {
            if (j + 1 < this.inl.acc.length && this.inl.acc[j + 1] === '_') {
              j++
              continue
            }
            const content = this.inl.acc.slice(0, j)
            this.buf = this.inl.acc.slice(j + 1)
            this.inl = null
            if (StreamingMarkdownFilter.containsCJK(content)) return `_${content}_`
            return content
          }
        }
        return ''
      }
      case 'image': {
        const cb = this.inl.acc.indexOf(']')
        if (cb === -1) return ''
        if (cb + 1 >= this.inl.acc.length) return ''
        if (this.inl.acc[cb + 1] !== '(') {
          const r = '![' + this.inl.acc.slice(0, cb + 1)
          this.buf = this.inl.acc.slice(cb + 1)
          this.inl = null
          return r
        }
        const cp = this.inl.acc.indexOf(')', cb + 2)
        if (cp !== -1) {
          this.buf = this.inl.acc.slice(cp + 1)
          this.inl = null
          return ''
        }
        return ''
      }
    }
    return ''
  }

  private static containsCJK(text: string): boolean {
    return /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/.test(text)
  }
}

/** Filter one complete reply for WeChat: markers CJK prose cannot use go, code stays. */
export function filterMarkdownForWechat(text: string): string {
  const filter = new StreamingMarkdownFilter()
  return filter.feed(text) + filter.flush()
}

/* ------------------------------------------------------------------ *
 * Adapter
 * ------------------------------------------------------------------ */

export interface WechatAdapter extends ChannelAdapter {
  /** Hand the phone's verification code to a QR login waiting on it. */
  submitLoginCode(code: string): void
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

export function createWechatAdapter(
  channel: ImChannelConfig,
  context: ChannelAdapterContext,
  deps: WechatCoreDeps
): WechatAdapter {
  let config = channel
  let session: WechatBotSession | undefined = channel.wechat?.session
  let allowed = new Set(channel.wechat?.allowedChatIds ?? [])
  let stopped = false
  const abort = new AbortController()
  /** The login's verify-code exchange, when the phone is asking for one. */
  let verifyWaiter: ((code: string) => void) | null = null
  /** A code submitted before the login asked for it (kept for when it does). */
  let pendingVerifyCode: string | undefined
  /** The last message sender, when no reply target is named. */
  let lastFrom: string | undefined
  /** context_token per user, so replies land in the right conversation. */
  const contextTokens = new Map<string, string>()
  let accountTransport: WechatHttpTransport | undefined
  let cursor = ''
  let currentState: 'connecting' | 'connected' | 'error' | 'disabled' = 'connecting'
  let currentError: string | undefined
  let loopDone: Promise<void> | null = null

  const now = (): number => deps.now?.() ?? Date.now()

  async function sleep(ms: number): Promise<void> {
    if (deps.sleep) {
      await deps.sleep(ms, abort.signal)
      return
    }
    if (abort.signal.aborted) return
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        abort.signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      abort.signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  function reportState(state: typeof currentState, error?: string): void {
    currentState = state
    currentError = error
    context.onState(state, error)
  }

  function reportLogin(info: WechatLoginStatus): void {
    context.onWechatLogin?.(info)
  }

  function persistSession(next: WechatBotSession | undefined): void {
    context.persistWechatSession?.(next)
  }

  /** iLink asks every bot to name its channel build; the version is the product's own. */
  function baseInfo(): { base_info: { channel_version: string; bot_agent: string } } {
    return { base_info: { channel_version: CHANNEL_PROTOCOL_VERSION, bot_agent: `Pi-Desktop/${deps.clientVersion}` } }
  }

  /** Fire-and-forget doorbells; the server shows the bot online/offline from them. */
  function notify(transport: WechatHttpTransport, token: string, endpoint: 'notifystart' | 'notifystop'): void {
    // Deliberately not on the channel abort signal: notifystop must still go
    // out after the long-poll was aborted (as upstream notes).
    void transport
      .call({ endpoint: `ilink/bot/msg/${endpoint}`, body: baseInfo(), token, timeoutMs: NOTIFY_TIMEOUT_MS, label: endpoint })
      .catch(() => {})
  }

  function messageIdOf(message: WechatInboundMessage): string {
    const id = message.msg_id ?? message.message_id ?? message.client_id
    if (typeof id === 'string' && id) return id
    if (typeof id === 'number' && Number.isFinite(id)) return String(id)
    return ''
  }

  /** Build the prompt text from one inbound message; media becomes a label. */
  function inboundBody(items: WechatInboundItem[] | undefined): string {
    if (!Array.isArray(items)) return ''
    let body = ''
    for (const item of items) {
      const text = typeof item.text_item?.text === 'string' ? item.text_item.text : ''
      if (text) {
        body = text
        break
      }
    }
    if (!body) {
      for (const item of items) {
        const text = typeof item.voice_item?.text === 'string' ? item.voice_item.text : ''
        if (text) {
          body = text
          break
        }
      }
    }
    if (!body) {
      for (const item of items) {
        if (item.image_item) {
          body = '[图片]'
          break
        }
        if (item.video_item) {
          body = '[视频]'
          break
        }
        if (item.file_item) {
          body = '[文件]'
          break
        }
        if (item.voice_item) {
          body = '[语音]'
          break
        }
      }
    }
    const quote = items.find((item) => typeof item.ref_msg?.title === 'string' && item.ref_msg.title)
    const quoted = typeof quote?.ref_msg?.title === 'string' ? quote.ref_msg.title : ''
    if (!body) return quoted
    return quoted ? `${quoted}\n${body}` : body
  }

  async function processMessage(message: WechatInboundMessage): Promise<void> {
    // Our own sends come back through the same poll; message_type 2 is the bot.
    if (message.message_type === MESSAGE_TYPE_BOT) return
    const from = typeof message.from_user_id === 'string' ? message.from_user_id.trim() : ''
    if (!from) return
    if (allowed.size > 0 && !allowed.has(from)) return
    const messageId = messageIdOf(message)
    if (messageId && context.rememberInbound && !context.rememberInbound(messageId)) return
    const body = inboundBody(message.item_list)
    if (!body) return
    if (typeof message.context_token === 'string' && message.context_token) contextTokens.set(from, message.context_token)
    lastFrom = from
    await context.router(channel.id, body, from)
  }

  async function backoff(failures: number): Promise<number> {
    const next = failures + 1
    if (next >= BACKOFF_FAILURES_BEFORE_SLOW) {
      await sleep(BACKOFF_SLOW_MS)
      return 0
    }
    await sleep(BACKOFF_FAST_MS)
    return next
  }

  /**
   * One QR lifecycle: fetch a code, poll its status, return the confirmed
   * session. `null` means this QR ran out (expiry/timeout/blocked) — the
   * caller restarts with a fresh one. Throws on outcomes a new QR cannot fix.
   */
  async function attemptLogin(): Promise<WechatBotSession | null> {
    const loginTransport = deps.createTransport(FIXED_BASE_URL)
    const rawQr = await loginTransport.call({
      endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(DEFAULT_BOT_TYPE)}`,
      body: { local_token_list: session ? [session.botToken] : [] },
      timeoutMs: GET_QRCODE_TIMEOUT_MS,
      label: 'get_bot_qrcode',
      abortSignal: abort.signal
    })
    const qr = parseWeixinApiJson<QrCodeResponse>(rawQr)
    if (!qr.qrcode) throw new Error('The WeChat login server did not return a QR code.')
    const qrDataUrl = typeof qr.qrcode_img_content === 'string' ? qr.qrcode_img_content : ''
    reportLogin(qrDataUrl ? { login: 'scanning', qrDataUrl } : { login: 'scanning' })

    const deadline = now() + LOGIN_TIMEOUT_MS
    // A scan may be routed to a closer host; polling follows it, reusing
    // one transport per host rather than minting one per poll.
    let pollBase = FIXED_BASE_URL
    let pollTransport = loginTransport
    while (!stopped) {
      if (now() >= deadline) return null
      let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qr.qrcode)}`
      if (pendingVerifyCode) endpoint += `&verify_code=${encodeURIComponent(pendingVerifyCode)}`

      let status: QrStatusResponse
      try {
        const rawStatus = await pollTransport.call({
          endpoint,
          timeoutMs: QR_POLL_TIMEOUT_MS,
          label: 'pollQRStatus',
          abortSignal: abort.signal
        })
        status = parseWeixinApiJson<QrStatusResponse>(rawStatus)
      } catch (error) {
        // A held long poll times out client-side, and network hiccups retry:
        // both are "wait", exactly as upstream treats them.
        if (stopped) return null
        if (!isAbortError(error)) console.error(`${LOG_TAG} polling QR status failed, retrying:`, error)
        await sleep(QR_POLL_GAP_MS)
        continue
      }

      switch (status.status) {
        case 'wait':
          break
        case 'scaned':
          // With a verify code carried, scaned means the code was accepted.
          pendingVerifyCode = undefined
          break
        case 'scaned_but_redirect': {
          const redirectOrigin = parseWechatRedirectHost(status.redirect_host)
          if (status.redirect_host && !redirectOrigin) {
            console.error(`${LOG_TAG} ignored untrusted redirect_host: ${String(status.redirect_host)}`)
            break
          }
          if (redirectOrigin && pollBase !== redirectOrigin) {
            pollBase = redirectOrigin
            pollTransport = deps.createTransport(pollBase)
          }
          break
        }
        case 'need_verifycode': {
          reportLogin({ login: 'verify' })
          pendingVerifyCode = undefined
          const code = await waitVerifyCode()
          if (stopped || code === undefined) return null
          pendingVerifyCode = code
          continue // re-poll immediately with the code, no 1s gap
        }
        case 'expired':
        case 'verify_code_blocked':
          // This QR is done: a fresh one is a new attempt, like upstream's refresh.
          pendingVerifyCode = undefined
          return null
        case 'binded_redirect':
          // The bot is already bound to this very token — the stored session
          // stays valid. Without a usable session there is nothing to fall
          // back on, and a new QR cannot fix that.
          if (session) return session
          throw new Error('这个微信已经绑定到其他客户端，请先在那边解绑后再试。')
        case 'confirmed': {
          if (!status.ilink_bot_id) throw new Error('The WeChat login server did not return a bot id.')
          if (!status.bot_token || !status.baseurl) throw new Error('The WeChat login server did not return a usable session.')
          if (!isAllowedWechatBaseUrl(status.baseurl)) {
            throw new Error('The WeChat login server returned an untrusted base URL.')
          }
          pendingVerifyCode = undefined
          return {
            accountId: status.ilink_bot_id,
            botToken: status.bot_token,
            baseUrl: status.baseurl.trim(),
            userId: typeof status.ilink_user_id === 'string' ? status.ilink_user_id : '',
            savedAt: now()
          }
        }
        default:
          console.error(`${LOG_TAG} unknown QR status: ${String(status.status ?? '(none)')}`)
          break
      }
      await sleep(QR_POLL_GAP_MS)
    }
    return null
  }

  async function waitVerifyCode(): Promise<string | undefined> {
    if (pendingVerifyCode) {
      const code = pendingVerifyCode
      pendingVerifyCode = undefined
      return code
    }
    return new Promise<string | undefined>((resolve) => {
      const onAbort = () => resolve(undefined)
      if (abort.signal.aborted) {
        resolve(undefined)
        return
      }
      abort.signal.addEventListener('abort', onAbort, { once: true })
      verifyWaiter = (code) => {
        abort.signal.removeEventListener('abort', onAbort)
        resolve(code)
      }
    })
  }

  /**
   * Run QR logins until one confirms. A channel that is enabled but not yet
   * scanned keeps showing a live QR (each one refreshed on expiry), because
   * that is what an enabled channel promises.
   */
  async function runLogin(): Promise<WechatBotSession | undefined> {
    reportState('connecting')
    while (!stopped) {
      try {
        const next = await attemptLogin()
        if (stopped) return undefined
        if (next) return next
        await sleep(QR_POLL_GAP_MS * 2)
      } catch (error) {
        if (stopped) return undefined
        const message = error instanceof Error ? error.message : String(error)
        // A bound-elsewhere login cannot be fixed by another QR; the settings
        // page shows the error instead of a QR that can never succeed.
        if (message.includes('解绑')) {
          reportState('error', message)
          return undefined
        }
        console.error(`${LOG_TAG} login attempt failed, retrying:`, message)
        reportLogin({ login: 'offline' })
        await sleep(10_000)
      }
    }
    return undefined
  }

  /**
   * The message loop. Returns true when the session went stale (`-14`), so
   * the outer loop clears it and runs the QR login again.
   */
  async function runMonitor(active: WechatBotSession): Promise<boolean> {
    if (!isAllowedWechatBaseUrl(active.baseUrl)) {
      console.error(`${LOG_TAG} rejected untrusted stored baseUrl, clearing session`)
      return true
    }
    const transport = deps.createTransport(active.baseUrl)
    accountTransport = transport
    cursor = ''
    let pollTimeoutMs = LONG_POLL_DEFAULT_MS
    let failures = 0
    let settled = false
    while (!stopped) {
      try {
        const raw = await transport.call({
          endpoint: 'ilink/bot/getupdates',
          body: { get_updates_buf: cursor, ...baseInfo() },
          token: active.botToken,
          timeoutMs: pollTimeoutMs + LONG_POLL_BUFFER_MS,
          label: 'getUpdates',
          abortSignal: abort.signal
        })
        const resp = parseWeixinApiJson<GetUpdatesResponse>(raw)
        if ((resp.ret !== undefined && resp.ret !== 0) || (resp.errcode !== undefined && resp.errcode !== 0)) {
          if (resp.ret === STALE_SESSION_CODE || resp.errcode === STALE_SESSION_CODE) return true
          console.error(`${LOG_TAG} getUpdates error ${resp.errmsg ?? ''} (ret=${resp.ret ?? resp.errcode})`)
          failures = await backoff(failures)
          continue
        }
        if (!settled) {
          settled = true
          reportState('connected')
          // The first good poll is when the bot goes online for WeChat.
          notify(transport, active.botToken, 'notifystart')
        }
        failures = 0
        if (typeof resp.get_updates_buf === 'string' && resp.get_updates_buf) cursor = resp.get_updates_buf
        const serverTimeout = resp.longpolling_timeout_ms
        if (typeof serverTimeout === 'number' && serverTimeout > 0) {
          pollTimeoutMs = Math.min(Math.max(serverTimeout, LONG_POLL_MIN_MS), LONG_POLL_MAX_MS)
        }
        for (const message of resp.msgs ?? []) {
          if (stopped) return false
          try {
            await processMessage(message)
          } catch (error) {
            console.error(`${LOG_TAG} routing one message failed:`, error)
          }
        }
      } catch (error) {
        if (stopped || isAbortError(error)) return false
        console.error(`${LOG_TAG} getUpdates failed, retrying:`, error)
        failures = await backoff(failures)
      }
    }
    return false
  }

  async function run(): Promise<void> {
    while (!stopped) {
      if (session) {
        const stale = await runMonitor(session)
        if (stopped) return
        if (!stale) return
        // The stored session was revoked server-side: drop it and scan again.
        session = undefined
        accountTransport = undefined
        cursor = ''
        persistSession(undefined)
        reportLogin({ login: 'offline' })
        console.error(`${LOG_TAG} session expired, showing the QR login again`)
      }
      const next = await runLogin()
      if (stopped || !next) return
      session = next
      persistSession(next)
      reportLogin({ login: 'online', userId: next.userId })
    }
  }

  return {
    async start(): Promise<void> {
      if (loopDone) return
      reportState('connecting')
      // A cold start says nothing yet: the QR login flow speaks first
      // ('scanning'), and the settings row derives 'offline' from the
      // stored session anyway. 'offline' is only reported when a live
      // session is revoked — the transition the settings page must see.
      if (session) reportLogin({ login: 'online', userId: session.userId })
      // The loop runs in the background: the first long poll may hold for
      // half a minute, and the settings save must not wait for it.
      loopDone = run().catch((error: unknown) => {
        console.error(`${LOG_TAG} loop crashed:`, error)
        reportState('error', error instanceof Error ? error.message : String(error))
      })
    },

    async stop(): Promise<void> {
      stopped = true
      abort.abort()
      await loopDone?.catch(() => {})
      const active = session
      const transport = accountTransport
      accountTransport = undefined
      if (active && transport) notify(transport, active.botToken, 'notifystop')
    },

    async send(text: string, target?: string): Promise<void> {
      const active = session
      const transport = accountTransport
      if (!active || !transport) throw new Error('WeChat is not logged in yet — scan the QR code in settings first.')
      const fallback = lastFrom && (allowed.size === 0 || allowed.has(lastFrom)) ? lastFrom : ''
      const to = (target ?? fallback).trim()
      if (!to) throw new Error('No WeChat chat to reply to yet.')
      if (allowed.size > 0 && !allowed.has(to)) {
        throw new Error('WeChat chat is not in the allowed list.')
      }
      const contextToken = contextTokens.get(to)
      // WeChat smears markdown over CJK prose; the filter keeps what renders.
      const filtered = filterMarkdownForWechat(text)
      const body = filtered.trim() ? filtered : text
      const raw = await transport.call({
        endpoint: 'ilink/bot/sendmessage',
        body: {
          msg: {
            from_user_id: '',
            to_user_id: to,
            client_id: randomUUID(),
            message_type: MESSAGE_TYPE_BOT,
            message_state: MESSAGE_STATE_FINISH,
            item_list: [{ type: ITEM_TYPE_TEXT, text_item: { text: body } }],
            ...(contextToken ? { context_token: contextToken } : {})
          },
          ...baseInfo()
        },
        token: active.botToken,
        timeoutMs: SEND_TIMEOUT_MS,
        label: 'sendMessage'
      })
      const resp = parseWeixinApiJson<{ ret?: number; errcode?: number; errmsg?: string }>(raw)
      if ((resp.ret !== undefined && resp.ret !== 0) || (resp.errcode !== undefined && resp.errcode !== 0)) {
        throw new Error(`sendMessage failed: ${resp.errmsg ?? `ret ${resp.ret ?? resp.errcode ?? 'unknown'}`}`)
      }
    },

    async test(): Promise<{ ok: boolean; error?: string }> {
      const active = session
      const transport = accountTransport
      if (!active || !transport) {
        return { ok: false, error: 'WeChat is not logged in yet — scan the QR code in settings first.' }
      }
      try {
        // The same poll the monitor runs, but with a short client timeout:
        // the server holding it means the session is accepted.
        await transport.call({
          endpoint: 'ilink/bot/getupdates',
          body: { get_updates_buf: cursor, ...baseInfo() },
          token: active.botToken,
          timeoutMs: TEST_TIMEOUT_MS,
          label: 'test'
        })
        return { ok: true }
      } catch (error) {
        if (isAbortError(error)) return { ok: true }
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },

    reconfigure(next: ImChannelConfig): boolean {
      if (next.kind !== 'wechat' || !next.wechat) return false
      // A session change (logout, login on another instance) restarts the
      // adapter; an allowlist change alone is live.
      const nextToken = next.wechat.session?.botToken ?? ''
      const currentToken = session?.botToken ?? config.wechat?.session?.botToken ?? ''
      if (nextToken !== currentToken) return false
      config = next
      allowed = new Set(next.wechat.allowedChatIds)
      if (allowed.size > 0) {
        if (lastFrom && !allowed.has(lastFrom)) lastFrom = undefined
        for (const userId of [...contextTokens.keys()]) {
          if (!allowed.has(userId)) contextTokens.delete(userId)
        }
      }
      return true
    },

    submitLoginCode(code: string): void {
      const trimmed = code.trim()
      if (!trimmed) return
      const waiter = verifyWaiter
      if (waiter) {
        verifyWaiter = null
        waiter(trimmed)
        return
      }
      pendingVerifyCode = trimmed
    },

    state(): { state: 'connecting' | 'connected' | 'error' | 'disabled'; error?: string } {
      return currentError ? { state: currentState, error: currentError } : { state: currentState }
    }
  }
}
