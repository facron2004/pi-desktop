import { randomUUID } from 'node:crypto'
import type { ImChannelConfig } from '@shared/types'
import { MAX_IM_MESSAGE_CHARS, type ChannelAdapter, type ChannelAdapterContext } from './im-channel-service'

/** WeCom re-pushes an event whose handler has not answered in time; keep the id set small. */
const DEDUPE_ENTRIES = 256
/** A subscribe that never answers is not connecting, it is broken. */
const CONNECT_TIMEOUT_MS = 20_000
/** The server expects a ping on this cadence to hold the socket open. */
const HEARTBEAT_INTERVAL_MS = 30_000
/** Reconnect backoff: double from 5s, capped at 3 minutes. */
const RECONNECT_BASE_MS = 5_000
const RECONNECT_MAX_MS = 180_000
/** A connection that held this long was healthy; the next drop starts at the base delay again. */
const RECONNECT_STABLE_MS = 60_000

function logError(channelId: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`[pi-desktop] wecom channel ${channelId}:`, message)
}

/** One socket the adapter owns; every (re)connect gets a fresh instance. */
export interface WecomSocketTransport {
  /** Resolve once the socket is open; reject when it fails before that. */
  open(): Promise<void>
  /** The handlers for this socket's lifetime, installed before `open` is called. */
  onMessage(handler: (raw: string) => void): void
  onClose(handler: () => void): void
  send(raw: string): void
  close(): void
}

export interface WecomTransportDeps {
  createTransport: () => WecomSocketTransport
}

interface WecomChatTarget {
  /** chatid of a group chat, or userid of a single chat. */
  id: string
  isGroup: boolean
}

/**
 * WeCom AI Bot frames are `{cmd, headers: {req_id}, body}`; `req_id` is a
 * fresh hex string per frame we send.
 */
function newFrameId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 16)
}

/** A frame is a JSON object; an array or a bare value is not one. */
function isFrameObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * WeCom occasionally emits unescaped control characters (U+0000–U+001F)
 * inside JSON string values; escape them and re-parse before giving up.
 */
export function parseWecomFrame(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown
    return isFrameObject(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    try {
      const escaped = raw.replace(
        /[\u0000-\u001f]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
      )
      const parsed = JSON.parse(escaped) as unknown
      return isFrameObject(parsed) ? (parsed as Record<string, unknown>) : null
    } catch {
      return null
    }
  }
}

/**
 * SDK-agnostic WeCom AI Bot (智能机器人) channel adapter, so unit tests can
 * exercise subscribe, heartbeat teardown, dedupe, replies and reconnect
 * handling without a live WebSocket. The protocol is the open WebSocket
 * long-connection mode: no public URL, exactly like the Feishu channel.
 */
export function createWecomAdapter(
  channel: ImChannelConfig,
  context: ChannelAdapterContext,
  deps: WecomTransportDeps
): ChannelAdapter {
  const config = channel.wecom
  if (!config) throw new Error('WeCom bot credentials are missing.')
  const channelId = channel.id
  const seen = new Map<string, true>()
  const consumedReqIds = new Map<string, true>()
  let stopped = false
  let current: { state: 'connecting' | 'connected' | 'error' | 'disabled'; error?: string } = { state: 'connecting' }
  let socket: WecomSocketTransport | null = null
  let lastTarget: WecomChatTarget | undefined
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  let failures = 0
  const stopWaiters = new Set<() => void>()

  const clearSettleTimer = (): void => {
    if (settleTimer) clearTimeout(settleTimer)
    settleTimer = undefined
  }

  const clearHeartbeat = (): void => {
    if (heartbeatTimer) clearInterval(heartbeatTimer)
    heartbeatTimer = undefined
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

  const consumeReqId = (reqId: string): boolean => {
    if (consumedReqIds.has(reqId)) return false
    if (consumedReqIds.size >= DEDUPE_ENTRIES) {
      const oldest = consumedReqIds.keys().next().value
      if (oldest !== undefined) consumedReqIds.delete(oldest)
    }
    consumedReqIds.set(reqId, true)
    return true
  }

  /** A backoff sleep that `stop()` can interrupt, so teardown never waits minutes. */
  const waitInterruptible = (ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer)
        stopWaiters.delete(wake)
        resolve(false)
      }
      const timer = setTimeout(() => {
        stopWaiters.delete(wake)
        resolve(true)
      }, ms)
      timer.unref?.()
      stopWaiters.add(wake)
    })

  const markConnected = (): void => {
    clearSettleTimer()
    if (current.state !== 'connected') {
      current = { state: 'connected' }
      context.onState('connected')
    }
    if (!heartbeatTimer) {
      heartbeatTimer = setInterval(() => {
        // The socket this heartbeat belongs to is the only one worth pinging.
        if (stopped || !socket) {
          clearHeartbeat()
          return
        }
        try {
          socket.send(JSON.stringify({ cmd: 'ping', headers: { req_id: newFrameId() } }))
        } catch (error) {
          logError(channelId, error)
        }
      }, HEARTBEAT_INTERVAL_MS)
      heartbeatTimer.unref?.()
    }
  }

  const handleFrame = (raw: string): void => {
    if (stopped) return
    const data = parseWecomFrame(raw)
    if (!data) return
    const cmd = typeof data.cmd === 'string' ? data.cmd : ''
    if (cmd === 'aibot_msg_callback') {
      handleInbound(data)
      return
    }
    if (cmd === 'aibot_event_callback') {
      const event = data.body as { event?: { eventtype?: unknown } } | undefined
      if (event?.event?.eventtype === 'disconnected_event') {
        logError(channelId, new Error('Another WeCom connection took over this bot; this one will keep retrying.'))
      }
      return
    }
    // Subscribe (and ping) answers arrive with an empty cmd and an errcode.
    if (cmd === '' && typeof data.errcode === 'number') {
      if (data.errcode === 0) {
        markConnected()
        return
      }
      const errmsg = typeof data.errmsg === 'string' ? data.errmsg : ''
      const message = `WeCom subscribe failed: errcode ${data.errcode}${errmsg ? `, ${errmsg}` : ''}`
      current = { state: 'error', error: message }
      context.onState('error', message)
      // Bad credentials never heal on this socket: close it so the reconnect
      // loop picks the config up again after the reader fixes the secret.
      try {
        socket?.close()
      } catch (error) {
        logError(channelId, error)
      }
    }
  }

  const handleInbound = (data: Record<string, unknown>): void => {
    if (stopped) return
    const body = data.body
    if (!body || typeof body !== 'object') return
    const record = body as Record<string, unknown>
    // Return fast: WeCom re-pushes events the handler did not answer in time.
    const msgid = typeof record.msgid === 'string' ? record.msgid : ''
    if (!msgid || !remember(msgid)) return
    if (record.msgtype !== 'text') return
    const content = (record.text as { content?: unknown } | undefined)?.content
    const text = typeof content === 'string' ? content.trim() : ''
    if (!text) return
    const isGroup = record.chattype === 'group'
    const from = record.from as { userid?: unknown } | undefined
    const chatId = isGroup
      ? (typeof record.chatid === 'string' ? record.chatid : '')
      : (typeof from?.userid === 'string' ? from.userid : '')
    if (!chatId) return
    if (config.allowedChatIds.length > 0 && !config.allowedChatIds.includes(chatId)) return
    if (context.rememberInbound?.(msgid) === false) return
    lastTarget = { id: chatId, isGroup }
    const reqId = (data.headers as { req_id?: unknown } | undefined)?.req_id
    const replyTo = typeof reqId === 'string' ? reqId : undefined
    void context.router(channelId, text, replyTo).catch((error: unknown) => logError(channelId, error))
  }

  /**
   * Open sockets until stopped. A connection that dropped is retried with
   * doubling backoff; one that had been stable for a minute starts the
   * ladder again at the base delay — a working link that blipped is not a
   * failing one.
   */
  const runLoop = async (): Promise<void> => {
    while (!stopped) {
      const transport = deps.createTransport()
      socket = transport
      let openedAt = 0
      let closed!: () => void
      const closedPromise = new Promise<void>((resolve) => {
        closed = resolve
      })
      transport.onMessage(handleFrame)
      transport.onClose(() => {
        clearSettleTimer()
        clearHeartbeat()
        closed()
      })
      try {
        await transport.open()
        if (stopped) {
          try {
            transport.close()
          } catch {
            /* already gone */
          }
          return
        }
        openedAt = Date.now()
        clearSettleTimer()
        settleTimer = setTimeout(() => {
          settleTimer = undefined
          if (stopped || socket !== transport || current.state !== 'connecting') return
          const message = 'The WeCom connection did not complete its handshake.'
          current = { state: 'error', error: message }
          context.onState('error', message)
          // Close the stalled socket and unwind `closedPromise` so the
          // reconnect backoff loop runs instead of wedging permanently.
          try {
            transport.close()
          } catch (error) {
            logError(channelId, error)
          }
          closed()
        }, CONNECT_TIMEOUT_MS)
        settleTimer.unref?.()
        transport.send(JSON.stringify({
          cmd: 'aibot_subscribe',
          headers: { req_id: newFrameId() },
          body: { bot_id: config.botId, secret: config.botSecret }
        }))
        await closedPromise
      } catch (error) {
        logError(channelId, error)
        try {
          transport.close()
        } catch {
          /* already gone */
        }
      } finally {
        clearSettleTimer()
      }
      if (stopped) return
      const wasStable = openedAt > 0 && Date.now() - openedAt >= RECONNECT_STABLE_MS
      failures = wasStable ? 1 : failures + 1
      const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** (failures - 1))
      if (current.state === 'connected') {
        // The drop is a blip while the retry ladder restarts; keep the
        // state honest instead of showing a stale "Connected".
        current = { state: 'connecting' }
        context.onState('connecting')
      }
      if (!(await waitInterruptible(delay))) return
      if (current.state !== 'connecting') {
        // Reset before the next attempt so a retry after an error state runs
        // with `current.state === 'connecting'` and its handshake timeout stays active.
        current = { state: 'connecting' }
        context.onState('connecting')
      }
    }
  }

  const adapter: ChannelAdapter = {
    async start(): Promise<void> {
      if (stopped) return
      // The reconnect loop owns the connection; start() has started it.
      void runLoop().catch((error: unknown) => logError(channelId, error))
    },

    async stop(): Promise<void> {
      stopped = true
      clearSettleTimer()
      clearHeartbeat()
      for (const wake of [...stopWaiters]) wake()
      stopWaiters.clear()
      const active = socket
      socket = null
      current = { state: 'disabled' }
      try {
        active?.close()
      } catch (error) {
        logError(channelId, error)
      }
    },

    async send(text: string, target?: string): Promise<void> {
      if (stopped || !socket) throw new Error('The WeCom channel is not running.')
      const content = text.slice(0, MAX_IM_MESSAGE_CHARS)
      if (target && consumeReqId(target)) {
        // `target` is the one-time req_id of the callback that asked: answer it
        // once on the same wire as one finished stream. Any later reply with the
        // same req_id falls through to proactive `aibot_send_msg` below.
        socket.send(JSON.stringify({
          cmd: 'aibot_respond_msg',
          headers: { req_id: target },
          body: {
            msgtype: 'stream',
            stream: { id: newFrameId(), finish: true, content }
          }
        }))
        return
      }
      // A push nobody asked for (a desktop run finishing) goes to the last
      // chat as a Markdown message; there is no callback to answer.
      const chat = lastTarget
      if (!chat) {
        logError(channelId, new Error('No WeCom chat to reply to yet.'))
        return
      }
      socket.send(JSON.stringify({
        cmd: 'aibot_send_msg',
        headers: { req_id: newFrameId() },
        body: {
          chatid: chat.id,
          chat_type: chat.isGroup ? 2 : 1,
          msgtype: 'markdown',
          markdown: { content }
        }
      }))
    },

    async test(): Promise<{ ok: boolean; error?: string }> {
      if (current.state === 'connected') return { ok: true }
      return { ok: false, error: current.error ?? 'The WeCom connection is not established yet.' }
    },

    state: () => current
  }
  return adapter
}
