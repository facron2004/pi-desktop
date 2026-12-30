import type {
  FeishuAppCredentials,
  FeishuAppDomain,
  FeishuChannelConfig,
  FeishuLoginStatus,
  ImChannelConfig
} from '@shared/types'
import { buildTextDelivery } from './feishu-static-card'
import { MAX_IM_MESSAGE_CHARS, type ChannelAdapter, type ChannelAdapterContext } from './im-channel-service'

/** Feishu re-pushes an event whose handler has not answered within 3 seconds. */
const DEDUPE_ENTRIES = 256
/** A channel that never reports ready is not connecting, it is broken. */
const CONNECT_TIMEOUT_MS = 20_000

/**
 * Permissions and events the scan-created app needs. They are additive on
 * top of the official PersonalAgent template: bot capability, long-connection
 * event delivery and the scopes for receiving and answering messages.
 */
export const FEISHU_APP_ADDONS: FeishuAppAddons = {
  scopes: {
    tenant: [
      'im:message:send_as_bot',
      'im:message:readonly',
      'im:message.p2p_msg:readonly',
      'im:message.group_at_msg:readonly'
    ]
  },
  events: {
    items: {
      tenant: ['im.message.receive_v1']
    }
  }
}

export interface FeishuAppAddons {
  scopes?: { tenant?: string[]; user?: string[] }
  events?: { items?: { tenant?: string[]; user?: string[] } }
  callbacks?: { items?: string[] }
}

export interface FeishuRegistrationOptions {
  signal?: AbortSignal
  source?: string
  createOnly?: boolean
  addons?: FeishuAppAddons
  onQRCodeReady: (info: { url: string; expireIn: number }) => void
}

export interface FeishuRegistrationResult {
  client_id: string
  client_secret: string
  user_info?: { open_id?: string; tenant_brand?: 'feishu' | 'lark' }
}

function logError(channelId: string, error: unknown): void {
  console.error(`[pi-desktop] feishu channel ${channelId}:`, feishuErrorText(error))
}

/** `registerApp` rejects with plain `{ code, description }` objects, not Errors. */
export function feishuErrorText(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as { description?: unknown; message?: unknown; code?: unknown }
    for (const key of ['description', 'message', 'code'] as const) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
  }
  if (error instanceof Error) return error.message
  return String(error)
}

function registrationErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return ''
}

export interface FeishuMessageClient {
  sendText(chatId: string, text: string): Promise<void>
  /** Interactive cards are how a Markdown reply keeps its structure. */
  sendCard(chatId: string, content: string): Promise<void>
}

export interface FeishuWsTransport {
  /**
   * `start` returns once the reconnect loop is scheduled, not once a socket
   * exists, so the transport reports the handshake through these callbacks.
   */
  start(onMessage: (data: unknown) => void, handlers?: {
    onReady: () => void
    onError: (error: Error) => void
  }): Promise<void>
  close(params?: { force?: boolean }): void
}

export interface FeishuSdkDeps {
  createClient: (config: FeishuAppCredentials) => FeishuMessageClient
  createWsClient: (config: FeishuAppCredentials) => FeishuWsTransport
  /** One-click app creation via the SDK's `registerApp`; only needed for an unbound channel. */
  registerApp?: (options: FeishuRegistrationOptions) => Promise<FeishuRegistrationResult>
}

function credentialsOf(config: FeishuChannelConfig): FeishuAppCredentials | null {
  if (!config.appId || !config.appSecret) return null
  return {
    appId: config.appId,
    appSecret: config.appSecret,
    ...(config.domain ? { domain: config.domain } : {})
  }
}

/**
 * SDK-agnostic Feishu channel adapter logic so unit tests can exercise
 * `stop()` teardown, handler guards, dedupe, mention replacement,
 * `allowedChatIds`, and the QR app-creation flow without bundling the CJS
 * Lark SDK into ESM test runs.
 *
 * A channel with stored app credentials connects the long-lived WebSocket
 * directly (manual 自建应用 or an app created by an earlier scan). A channel
 * with none runs the official scan-to-create flow: `registerApp` shows a QR
 * code that creates and binds the app in one click, the credentials it
 * returns are persisted, and the same adapter then connects.
 */
export function createFeishuAdapter(
  channel: ImChannelConfig,
  context: ChannelAdapterContext,
  deps: FeishuSdkDeps
): ChannelAdapter {
  const initial = channel.feishu
  if (!initial) throw new Error('Feishu credentials are missing.')
  const channelId = channel.id
  let config: FeishuChannelConfig = initial
  const seen = new Map<string, true>()
  let client: FeishuMessageClient | null = null
  let wsClient: FeishuWsTransport | null = null
  let stopped = false
  let lastChatId: string | undefined
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  let current: { state: 'connecting' | 'connected' | 'error' | 'disabled'; error?: string } = { state: 'connecting' }
  const abort = new AbortController()

  const clearSettleTimer = (): void => {
    if (settleTimer) clearTimeout(settleTimer)
    settleTimer = undefined
  }

  const reportLogin = (info: FeishuLoginStatus): void => {
    if (stopped) return
    context.onFeishuLogin?.(info)
  }

  const fail = (message: string): void => {
    current = { state: 'error', error: message }
    context.onState('error', message)
  }

  const remember = (id: string): boolean => {
    if (seen.has(id)) return false
    if (seen.size >= DEDUPE_ENTRIES) {
      const oldest = seen.keys().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    seen.set(id, true)
    return true
  }

  const handleInbound = (data: unknown): void => {
    if (stopped) return
    // Return fast: Feishu re-pushes events answered after three
    // seconds, and the routing below is fire-and-forget on purpose.
    try {
      const message = (data as { message?: Record<string, unknown> }).message
      if (!message) return
      const messageId = typeof message.message_id === 'string' ? message.message_id : ''
      if (!messageId || !remember(messageId)) return
      if (message.message_type !== 'text') return
      const chatId = typeof message.chat_id === 'string' ? message.chat_id : ''
      if (!chatId) return
      if (config.allowedChatIds.length > 0 && !config.allowedChatIds.includes(chatId)) return
      let text = ''
      try {
        const content = typeof message.content === 'string' ? JSON.parse(message.content) : {}
        text = typeof content.text === 'string' ? content.text : ''
      } catch {
        return
      }
      const mentions = Array.isArray(message.mentions) ? (message.mentions as { key?: string; name?: string }[]) : []
      for (const mention of mentions) {
        if (!mention.key || !mention.name) continue
        text = text.split(mention.key).join(`${mention.name} `)
      }
      text = text.replace(/@_user_\d+/g, '').trim()
      if (!text) return
      // A re-push of an event whose handler was slow is the same instruction.
      if (context.rememberInbound?.(messageId) === false) return
      lastChatId = chatId
      void context.router(channelId, text, chatId).catch((error: unknown) => logError(channelId, error))
    } catch (error) {
      logError(channelId, error)
    }
  }

  /** Open the long-lived WebSocket for one set of app credentials. */
  const connect = async (credentials: FeishuAppCredentials): Promise<void> => {
    const nextClient = deps.createClient(credentials)
    const nextWsClient = deps.createWsClient(credentials)
    client = nextClient
    wsClient = nextWsClient
    const isCurrent = (): boolean => !stopped && wsClient === nextWsClient
    // The SDK's start() resolves as soon as its reconnect loop is scheduled and
    // logs-and-returns for an app id it refuses, so "connected" may only come
    // from onReady. A handshake that never reports leaves the channel honestly
    // in "connecting" for a bounded time instead of lying forever.
    clearSettleTimer()
    settleTimer = setTimeout(() => {
      settleTimer = undefined
      if (!isCurrent() || current.state !== 'connecting') return
      fail('The Feishu connection did not complete its handshake.')
    }, CONNECT_TIMEOUT_MS)
    settleTimer.unref?.()
    try {
      await nextWsClient.start(handleInbound, {
        onReady: () => {
          if (!isCurrent()) return
          clearSettleTimer()
          current = { state: 'connected' }
          context.onState('connected')
        },
        onError: (error) => {
          if (!isCurrent()) return
          clearSettleTimer()
          const message = feishuErrorText(error)
          fail(message)
          logError(channelId, error)
        }
      })
    } catch (error) {
      if (!isCurrent()) throw error
      clearSettleTimer()
      const message = feishuErrorText(error)
      fail(message)
      throw error
    }
    if (!isCurrent()) {
      try {
        nextWsClient.close({ force: true })
      } catch (error) {
        logError(channelId, error)
      }
    }
  }

  /**
   * Show the QR code that creates and binds an app in one click, then connect
   * it. An expired QR is replaced by a fresh one automatically (the SDK raises
   * `expired_token`); a decline ends this attempt and leaves the error on the
   * channel, where Refresh QR starts another.
   */
  const register = async (): Promise<void> => {
    const registerApp = deps.registerApp
    if (!registerApp) {
      const message = 'Feishu app creation is not available in this build.'
      reportLogin({ login: 'offline' })
      fail(message)
      throw new Error(message)
    }
    while (!stopped) {
      reportLogin({ login: 'scanning' })
      let result: FeishuRegistrationResult
      try {
        result = await registerApp({
          signal: abort.signal,
          createOnly: true,
          source: 'pi-desktop',
          addons: FEISHU_APP_ADDONS,
          onQRCodeReady: (info) => {
            if (stopped) return
            reportLogin({ login: 'scanning', qrDataUrl: info.url })
          }
        })
      } catch (error) {
        const code = registrationErrorCode(error)
        if (stopped || code === 'abort') return
        if (code === 'expired_token') continue
        const message = code === 'access_denied'
          ? 'Feishu app creation was cancelled on the phone.'
          : feishuErrorText(error)
        reportLogin({ login: 'offline' })
        fail(message)
        logError(channelId, error)
        throw new Error(message, { cause: error })
      }
      if (stopped) return
      const appId = typeof result?.client_id === 'string' ? result.client_id.trim().slice(0, 120) : ''
      const appSecret = typeof result?.client_secret === 'string' ? result.client_secret.trim().slice(0, 400) : ''
      if (!appId || !appSecret) {
        const message = 'The Feishu scan did not return app credentials.'
        reportLogin({ login: 'offline' })
        fail(message)
        throw new Error(message)
      }
      const domain: FeishuAppDomain | undefined = result.user_info?.tenant_brand === 'lark' ? 'lark' : undefined
      const credentials: FeishuAppCredentials = {
        appId,
        appSecret,
        ...(domain ? { domain } : {})
      }
      let saved: boolean | void
      try {
        saved = await context.persistFeishuCredentials?.(credentials)
      } catch (error) {
        const message = feishuErrorText(error)
        reportLogin({ login: 'offline' })
        fail(message)
        throw new Error(message, { cause: error })
      }
      if (stopped) return
      // false means the channel was removed or bound by another path while the
      // scan was in flight; connecting with discarded credentials would lie.
      if (saved === false) return
      const next: FeishuChannelConfig = { ...config, appId, appSecret }
      if (domain) next.domain = domain
      else delete next.domain
      config = next
      reportLogin({ login: 'online' })
      await connect(credentials)
      return
    }
  }

  const adapter: ChannelAdapter = {
    async start(): Promise<void> {
      if (stopped) return
      const credentials = credentialsOf(config)
      if (credentials) {
        reportLogin({ login: 'online' })
        await connect(credentials)
        return
      }
      await register()
    },

    async stop(): Promise<void> {
      stopped = true
      clearSettleTimer()
      abort.abort()
      const activeWs = wsClient
      wsClient = null
      client = null
      current = { state: 'disabled' }
      try {
        activeWs?.close({ force: true })
      } catch (error) {
        logError(channelId, error)
      }
    },

    async send(text: string, target?: string): Promise<void> {
      if (stopped || !client) throw new Error('The Feishu channel is not running.')
      // The chat that asked comes first; a push nobody asked for (a desktop run
      // finishing) falls back to the last chat (if still allowed), then the first allowed one.
      const fallbackChatId =
        lastChatId && (config.allowedChatIds.length === 0 || config.allowedChatIds.includes(lastChatId))
          ? lastChatId
          : config.allowedChatIds[0]
      const chatId = target ?? fallbackChatId
      if (!chatId) {
        logError(channelId, new Error('No Feishu chat to reply to yet.'))
        return
      }
      if (config.allowedChatIds.length > 0 && !config.allowedChatIds.includes(chatId)) {
        logError(channelId, new Error('Feishu chat is not in the allowed list.'))
        return
      }
      const delivery = buildTextDelivery(text.slice(0, MAX_IM_MESSAGE_CHARS))
      if (delivery.msgType === 'interactive') {
        await client.sendCard(chatId, delivery.content)
      } else {
        await client.sendText(chatId, delivery.content)
      }
    },

    async test(): Promise<{ ok: boolean; error?: string }> {
      if (current.state === 'connected') return { ok: true }
      if (!credentialsOf(config)) {
        return { ok: false, error: current.error ?? 'The Feishu bot is not bound yet. Scan the QR code in settings.' }
      }
      return { ok: false, error: current.error ?? 'The Feishu connection is not established yet.' }
    },

    reconfigure(next: ImChannelConfig): boolean {
      if (next.kind !== 'feishu' || !next.feishu) return false
      if (next.feishu.appId !== config.appId || next.feishu.appSecret !== config.appSecret) return false
      if ((next.feishu.domain ?? 'feishu') !== (config.domain ?? 'feishu')) return false
      const allowedChatIds = [...next.feishu.allowedChatIds]
      config = { ...config, allowedChatIds }
      if (allowedChatIds.length > 0 && lastChatId && !allowedChatIds.includes(lastChatId)) {
        lastChatId = undefined
      }
      return true
    },

    state: () => current
  }
  return adapter
}
