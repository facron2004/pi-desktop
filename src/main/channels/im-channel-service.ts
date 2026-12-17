import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  isSideSessionKey,
  type FeishuAppCredentials,
  type FeishuChannelConfig,
  type FeishuLoginStatus,
  type ImChannelBinding,
  type ImChannelConfig,
  type ImChannelKind,
  type ImChannelStatus,
  type ImChannelTestResult,
  type PiEvent,
  type RuntimeRekey,
  type WechatBotSession,
  type WechatChannelConfig,
  type WechatLoginStatus,
  type WecomChannelConfig
} from '@shared/types'
import type { SessionSupervisor } from '../pi/supervisor'
import type { SettingsStore } from '../settings'
import { describeRunCompletion } from '../desktop-notification'
import { listSessions } from '../sessions'
import { properLockfile } from '../proper-lockfile'
import { isAllowedWechatBaseUrl } from './wechat-core'

const MAX_CHANNELS = 4
const MAX_CHANNEL_FILE_BYTES = 16 * 1024
/** Keep pushes and confirmations readable on a phone: same cap as a remote run preview. */
export const MAX_IM_MESSAGE_CHARS = 4_000
const MAX_INBOUND_CHARS = 8_000
/** Ids remembered per channel to drop a platform's re-pushed event. */
const MAX_INBOUND_DEDUPE = 256
/** Where those ids survive a restart; a re-push can outlive the process. */
const SEEN_FILE = 'im-inbound-seen.json'
/** A reply that names the project and conversation needs both to be readable on a phone. */
const NAME_LIMIT = 60
/** How long `/new` waits for Pi to write the JSONL of the draft it started. */
const REKEY_WAIT_MS = 15_000
/** One sentence for the one thing a bot needs before it can answer at all. */
const UNBOUND_WORKSPACE_REPLY = '还没有选择工作目录：请在桌面端「设置 → IM 频道」里给这个机器人选一个项目，之后发来的消息会自动开始新对话。'

/**
 * One running IM transport (Feishu long connection, WeCom WebSocket, the
 * WeChat iLink long-poll).
 *
 * `send` replies through the channel's own active target: the Feishu chat_id
 * `send` takes the chat the reply belongs to; without one the adapter falls
 * back to its configured default (the first allowed chat, the WeChat `sendTo`
 * config or the last sender) so a notification about a desktop-triggered run
 * has somewhere to go.
 */
export interface ChannelAdapter {
  start(): Promise<void>
  stop(): Promise<void>
  send(text: string, target?: string): Promise<void>
  /** Transport-level connectivity probe for the settings page's test button. */
  test(): Promise<{ ok: boolean; error?: string }>
  /** Update credentials in place after a save; returns false when restart is required. */
  reconfigure?(config: ImChannelConfig): boolean
  /** WeChat only: answer a waiting QR login's verification-code prompt. */
  submitLoginCode?(code: string): void
  state(): { state: 'connecting' | 'connected' | 'error' | 'disabled'; error?: string }
}

/**
 * Hand one inbound message to the router.
 *
 * `replyTo` is where this message came from (a Feishu chat id, a WeChat
 * contact token). Replies belong to the chat that asked, not to whichever chat
 * spoke last.
 */
export type ImChannelRouter = (channelId: string, text: string, replyTo?: string) => Promise<void>

/** The seams a transport adapter uses: inbound routing and state reporting. */
export interface ChannelAdapterContext {
  /** Hand one inbound IM message to the conversation router. */
  router: ImChannelRouter
  /** False for a platform event id already handled for this channel. */
  rememberInbound?: (messageId: string) => boolean
  /** Publish connection-state changes for the settings page. */
  onState: (state: ChannelRuntime['state'], error?: string) => void
  /** WeChat only: publish QR-login progress (code to scan, verify prompt, bound account). */
  onWechatLogin?: (info: WechatLoginStatus) => void
  /** WeChat only: persist or clear the adapter's bot session in the channel file. */
  persistWechatSession?: (session: WechatBotSession | undefined) => void
  /** Feishu only: publish QR app-creation progress (scanning, bound). */
  onFeishuLogin?: (info: FeishuLoginStatus) => void
  /**
   * Feishu only: store the credentials a QR scan created. Resolves false when
   * the channel was removed or bound by another path meanwhile, so the adapter
   * stops instead of connecting with credentials nobody kept.
   */
  persistFeishuCredentials?: (credentials: FeishuAppCredentials) => Promise<boolean> | boolean
}

interface ChannelRuntime {
  adapter: ChannelAdapter
  state: 'connecting' | 'connected' | 'error' | 'disabled'
  error?: string
  lastMessageAt?: number
  wechatLogin?: WechatLoginStatus
  feishuLogin?: FeishuLoginStatus
  startTask?: Promise<void>
}

interface PersistedChannelState {
  channels: StoredChannel[]
}

type StoredChannel = ImChannelConfig

/**
 * A stored channel whose entry failed validation. It is not loaded — nothing
 * may start from a config the app cannot read — but the entry is remembered
 * while it is on disk so the settings page shows the bot as broken instead of
 * letting it vanish without a word.
 */
interface InvalidChannel {
  id: string
  kind: ImChannelKind
  error: string
  binding: ImChannelBinding
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function boundedString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, max) : undefined
}

function stringArray(value: unknown, max: number, itemMax: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items: string[] = []
  for (const raw of value.slice(0, max)) {
    const item = boundedString(raw, itemMax)
    if (item === undefined) return undefined
    items.push(item)
  }
  return items
}

/**
 * An allowlist is either absent — the documented "every chat" — or a list of
 * chat ids. A list that is present but cannot be parsed must not fall back to
 * that same "every chat": it is the one reading a broken value must never
 * produce, because it turns a typo in the file into a bot that answers anyone.
 */
function parseAllowlist(value: unknown): string[] | undefined {
  if (value === undefined) return []
  return stringArray(value, 32, 120)
}

/** The status row for a stored entry `validateConfig` refused; absent when not even its id/kind survive. */
function invalidChannelOf(raw: unknown, error: string): InvalidChannel | undefined {
  if (!isPlainObject(raw)) return undefined
  const id = boundedString(raw.id, 120)
  const kind = raw.kind
  if (!id || (kind !== 'feishu' && kind !== 'wechat' && kind !== 'wecom')) return undefined
  const binding = isPlainObject(raw.binding) ? raw.binding : {}
  return {
    id,
    kind,
    error,
    binding: {
      workspaceId: boundedString(binding.workspaceId, 200) ?? '',
      sessionId: boundedString(binding.sessionId, 200) ?? ''
    }
  }
}

/**
 * A persisted WeChat QR session, read back from `im-channels.json`. The
 * renderer never supplies one, so the only source of a session through here
 * is rehydrating the file — an update keeps the stored binding instead, and
 * a malformed entry drops the binding rather than keeping a session the
 * adapter can never use.
 */
function parseStoredWechatSession(value: unknown): WechatBotSession | undefined {
  if (!isPlainObject(value)) return undefined
  const accountId = boundedString(value.accountId, 200)
  const botToken = boundedString(value.botToken, 2000)
  const baseUrl = boundedString(value.baseUrl, 500)
  const userId = boundedString(value.userId, 200)
  if (!accountId || !botToken || !baseUrl || !userId) return undefined
  if (!isAllowedWechatBaseUrl(baseUrl)) return undefined
  const savedAt = typeof value.savedAt === 'number' && Number.isFinite(value.savedAt) ? value.savedAt : 0
  return { accountId, botToken, baseUrl, userId, savedAt }
}

/**
 * The IM-channel registry: persistence, validation and connection lifecycle
 * for Feishu and WeChat channels. Transport specifics live in `feishu.ts` and
 * `wechat.ts`; the conversation routing lives in `routeInbound`.
 */
export class ImChannelService extends EventEmitter {
  private readonly stateFile: string
  private readonly seenFile: string
  private channels: StoredChannel[] = []
  /** Entries on disk that validation refused; they have a status row, never a runtime. */
  private invalidChannels: InvalidChannel[] = []
  private readonly runtimes = new Map<string, ChannelRuntime>()
  private readonly channelOps = new Map<string, Promise<void>>()
  private stateLockChain: Promise<void> = Promise.resolve()
  private readonly boundFileCache = new Map<string, { workspaceId: string; sessionId: string; fileKey: string }>()
  private readonly pendingNewConversation = new Set<string>()
  private readonly activeRekeys = new Set<() => void>()
  /** Where the channel's current inbound turn came from, per channel. */
  private readonly replyTargets = new Map<string, string>()
  /** One inbound turn at a time per channel, so order is the sender's order. */
  private readonly inboundChains = new Map<string, Promise<void>>()
  /** Platform event ids already handled, surviving an adapter rebuild. */
  private readonly seenInbound = new Map<string, Map<string, true>>()
  /** Ids already on disk when this instance started. */
  private seenLoaded = false
  private disposed = false

  constructor(
    private readonly options: {
      userData: string
      settings: SettingsStore
      supervisor: SessionSupervisor
      customInstructions: (cwd: string) => string | undefined
      /** Build the transport adapter for one channel. */
      createAdapter: (channel: ImChannelConfig, context: ChannelAdapterContext) => ChannelAdapter
    }
  ) {
    super()
    this.stateFile = path.join(options.userData, 'im-channels.json')
    this.seenFile = path.join(options.userData, SEEN_FILE)
  }

  async initialize(): Promise<void> {
    if (this.disposed) return
    this.loadState()
    this.options.supervisor.on('event', this.onRuntimeEvent)
    this.options.supervisor.on('rekey', this.onRuntimeRekey)
    for (const channel of this.channels) {
      if (channel.enabled) await this.reconcileChannel(channel.id)
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      await this.stopAll()
      return
    }
    this.disposed = true
    this.options.supervisor.off('event', this.onRuntimeEvent)
    this.options.supervisor.off('rekey', this.onRuntimeRekey)
    for (const cancel of [...this.activeRekeys]) cancel()
    this.activeRekeys.clear()
    this.pendingNewConversation.clear()
    this.boundFileCache.clear()
    this.runCompletions.clear()
    this.replyTargets.clear()
    this.inboundChains.clear()
    this.seenInbound.clear()
    this.seenLoaded = false
    await Promise.allSettled([...this.channelOps.values(), this.stateLockChain])
    await this.stopAll()
  }

  private async stopAll(): Promise<void> {
    for (const id of [...this.runtimes.keys()]) {
      const runtime = this.runtimes.get(id)
      this.runtimes.delete(id)
      if (runtime) await runtime.adapter.stop().catch(() => {})
    }
  }

  private enqueueChannelOp(id: string, task: () => Promise<void>): Promise<void> {
    const previous = this.channelOps.get(id) ?? Promise.resolve()
    const next = previous.then(task, task)
    const tracked = next.finally(() => {
      if (this.channelOps.get(id) === tracked) this.channelOps.delete(id)
    })
    this.channelOps.set(id, tracked)
    return next
  }

  status(): ImChannelStatus[] {
    const rows = this.channels.map((channel) => {
      const runtime = this.runtimes.get(channel.id)
      return this.maskChannel(channel, runtime)
    })
    // A broken entry is listed, disabled and in error, with what validation
    // said. It is not a channel — no adapter, no toggle — but a row that the
    // reader can select and remove beats a bot that silently disappeared.
    for (const invalid of this.invalidChannels) {
      if (this.channels.some((channel) => channel.id === invalid.id)) continue
      rows.push({
        id: invalid.id,
        kind: invalid.kind,
        enabled: false,
        state: 'error',
        error: invalid.error,
        binding: { ...invalid.binding }
      })
    }
    return rows
  }

  async save(config: unknown): Promise<ImChannelStatus[]> {
    let savedId = ''
    let evictedIds: string[] = []
    await this.withStateLock(() => {
      const stored = this.readPersistedState()
      const parsed = this.validateConfig(config, stored.channels, { requireRegisteredWorkspace: true })
      if (!parsed.ok) throw new Error(parsed.error)
      savedId = parsed.channel.id
      const next = this.mergeSecrets(parsed.channel, stored.channels)
      const keptIds = new Set(next.map((item) => item.id))
      evictedIds = [...new Set([
        ...stored.channels.map((item) => item.id),
        ...this.runtimes.keys()
      ])].filter((id) => !keptIds.has(id))
      this.channels = next
      this.writeState({ channels: next })
    })
    this.boundFileCache.delete(savedId)
    this.pendingNewConversation.delete(savedId)
    for (const evictedId of evictedIds) {
      this.boundFileCache.delete(evictedId)
      this.pendingNewConversation.delete(evictedId)
      await this.reconcileChannel(evictedId)
    }
    await this.reconcileChannel(savedId)
    this.emit('changed', this.status())
    return this.status()
  }

  async remove(id: string): Promise<ImChannelStatus[]> {
    await this.withStateLock(() => {
      const stored = this.readPersistedState()
      const next = stored.channels.filter((channel) => channel.id !== id)
      this.channels = next
      this.writeState({ channels: next })
    })
    this.boundFileCache.delete(id)
    this.pendingNewConversation.delete(id)
    this.replyTargets.delete(id)
    this.seenInbound.delete(id)
    if (this.seenLoaded) this.persistSeenInbound()
    await this.reconcileChannel(id)
    this.emit('changed', this.status())
    return this.status()
  }

  async test(id: string): Promise<ImChannelTestResult> {
    const runtime = this.runtimes.get(id)
    if (!runtime) return { ok: false, error: 'This channel is not running.' }
    return runtime.adapter.test()
  }

  /** Hand the phone's verification code to a waiting WeChat QR login. */
  wechatLoginCode(id: string, code: string): ImChannelStatus[] {
    const runtime = this.runtimes.get(id)
    const trimmed = code.trim().slice(0, 12)
    if (runtime && trimmed) runtime.adapter.submitLoginCode?.(trimmed)
    return this.status()
  }

  /**
   * Drop the stored WeChat session, or mint a fresh QR code for a channel that
   * has not been scanned yet. Both are one adapter rebuild: the settings page's
   * 刷新二维码 button is this call on a channel whose QR is still on screen.
   */
  async wechatLogout(id: string): Promise<ImChannelStatus[]> {
    await this.enqueueChannelOp(id, async () => {
      let droppedSession = false
      await this.withStateLock(() => {
        const stored = this.readPersistedState()
        const target = stored.channels.find((item) => item.id === id)
        if (!target?.wechat?.session) return
        droppedSession = true
        // A plain reconfigure would keep the adapter logged in: the session is
        // part of its identity, so dropping it forces the rebuild into the QR
        // flow (the adapter reports `reconfigure` false when it changes).
        const next = stored.channels.map((item) =>
          item.id === id && item.wechat
            ? { ...item, wechat: { allowedChatIds: item.wechat.allowedChatIds } }
            : item
        )
        this.channels = next
        this.writeState({ channels: next })
      })
      if (droppedSession) return
      const channel = this.channels.find((item) => item.id === id)
      if (!channel?.wechat) return
      // No session to drop: the adapter would answer `reconfigure` true and keep
      // the stale QR it is holding, so stop it here and let reconcile build one.
      const runtime = this.runtimes.get(id)
      if (!runtime) return
      this.runtimes.delete(id)
      await runtime.adapter.stop().catch(() => {})
    })
    await this.reconcileChannel(id)
    this.emit('changed', this.status())
    return this.status()
  }

  /**
   * Restart a Feishu channel's QR binding: stop the live adapter so the channel
   * is rebuilt into a fresh `registerApp` link. A channel that already carries
   * app credentials is bound and left alone.
   */
  async feishuRefreshQr(id: string): Promise<ImChannelStatus[]> {
    await this.enqueueChannelOp(id, async () => {
      const channel = this.channels.find((item) => item.id === id)
      if (!channel?.feishu) return
      if (channel.feishu.appId && channel.feishu.appSecret) return
      if (!channel.enabled || this.disposed) return
      const runtime = this.runtimes.get(id)
      if (!runtime) return
      this.runtimes.delete(id)
      await runtime.adapter.stop().catch(() => {})
    })
    await this.reconcileChannel(id)
    this.emit('changed', this.status())
    return this.status()
  }

  /**
   * Store the app credentials a Feishu QR scan created. Only fills a channel
   * that is still unbound, so a manual save that landed first wins; false
   * means the channel is gone or already bound.
   */
  private async saveFeishuCredentials(id: string, credentials: FeishuAppCredentials): Promise<boolean> {
    let saved = false
    let found = false
    await this.withStateLock(() => {
      const stored = this.readPersistedState()
      const next = stored.channels.map((item) => {
        if (item.id !== id || !item.feishu) return item
        found = true
        if (item.feishu.appId || item.feishu.appSecret) return item
        saved = true
        const feishu: FeishuChannelConfig = {
          ...item.feishu,
          appId: credentials.appId,
          appSecret: credentials.appSecret
        }
        if (credentials.domain === 'lark') feishu.domain = 'lark'
        else delete feishu.domain
        return { ...item, feishu }
      })
      if (!saved) return
      this.channels = next
      this.writeState({ channels: next })
    })
    if (saved && !this.disposed) this.emit('changed', this.status())
    return found && saved
  }

  /** An empty secret on update means "keep the stored one". */
  private mergeSecrets(channel: ImChannelConfig, existing: StoredChannel[]): StoredChannel[] {
    const previous = existing.find((item) => item.id === channel.id)
    if (!previous && existing.length >= MAX_CHANNELS) {
      // Refuse the add rather than evicting the oldest binding: silently dropping
      // a channel deletes its tokens and takes its bot offline, and nothing in
      // the UI would say why the row vanished.
      throw new Error(`At most ${MAX_CHANNELS} channels can be bound. Remove one before adding another.`)
    }
    return previous
      ? existing.map((item) => (item.id === channel.id ? channel : item))
      : [...existing, channel]
  }

  private validateConfig(
    config: unknown,
    existing: StoredChannel[],
    options: { requireRegisteredWorkspace?: boolean } = {}
  ): { ok: true; channel: StoredChannel } | { ok: false; error: string } {
    if (!isPlainObject(config)) return { ok: false, error: 'A channel config object is required.' }
    const kind = config.kind
    if (kind !== 'feishu' && kind !== 'wechat' && kind !== 'wecom') return { ok: false, error: 'Only feishu, wechat and wecom channels are supported.' }
    // A caller may supply a stable id (settings form round-trips one); only
    // mint a new id for a create with no usable id at all.
    const supplied = isPlainObject(config) && typeof config.id === 'string' && config.id.trim()
      ? config.id.trim().slice(0, 120)
      : undefined
    const previous = (supplied ?? (typeof config.id === 'string' ? config.id : undefined))
      ? existing.find((item) => item.id === (supplied ?? config.id))
      : undefined
    const id = previous?.id ?? supplied ?? randomUUID()

    const bindingRaw = config.binding
    if (!isPlainObject(bindingRaw)) return { ok: false, error: 'Choose the project this channel drives.' }
    const workspaceId = boundedString(bindingRaw.workspaceId, 200)
    const sessionId = boundedString(bindingRaw.sessionId, 200)
    // A channel is created before it knows where it works: the settings page
    // binds a bot first (a WeChat scan, or the Feishu app credentials) and only
    // then picks its project. An empty binding is a bot waiting to be placed —
    // its first inbound message either answers with what is missing or starts
    // the conversation once a project is chosen.
    if (sessionId && !workspaceId) return { ok: false, error: 'Choose the project this conversation belongs to.' }
    if (workspaceId && options.requireRegisteredWorkspace !== false) {
      const workspace = this.registeredWorkspaces().find((item) => item.id === workspaceId)
      if (!workspace) return { ok: false, error: 'That project is no longer registered.' }
    }

    const enabled = config.enabled === true
    const base = { id, kind, enabled, binding: { workspaceId, sessionId } } as StoredChannel

    if (kind === 'feishu') {
      const raw = config.feishu
      if (!isPlainObject(raw)) return { ok: false, error: 'Feishu app credentials are required.' }
      const appId = boundedString(raw.appId, 120) ?? ''
      const secret = boundedString(raw.appSecret, 400)
      const storedAppId = previous?.feishu?.appId ?? ''
      const storedSecret = previous?.feishu?.appSecret ?? ''
      // A channel created for the QR flow has no credentials until the scan
      // confirms, so both fields empty is a valid waiting state. Sending one
      // half still names a manual app and is an error, not a request to scan.
      if (!appId && (secret || storedAppId || storedSecret)) {
        return { ok: false, error: 'Fill in the Feishu App ID.' }
      }
      if (appId && !secret && !storedSecret) {
        return { ok: false, error: 'Fill in the Feishu App Secret.' }
      }
      // The app's own reading for a stored entry that cannot be used: a
      // field-specific sentence would need a translation key, and this one
      // already has a Chinese reading.
      const allowedChatIds = parseAllowlist(raw.allowedChatIds)
      if (!allowedChatIds) return { ok: false, error: 'This channel has no usable configuration.' }
      const rawDomain = raw.domain === 'lark' || raw.domain === 'feishu' ? raw.domain : undefined
      const domain = rawDomain ?? previous?.feishu?.domain
      const feishu: FeishuChannelConfig = {
        appId,
        appSecret: secret ?? storedSecret,
        ...(domain === 'lark' ? { domain } : {}),
        allowedChatIds
      }
      return { ok: true, channel: { ...base, feishu } }
    }

    if (kind === 'wecom') {
      const raw = config.wecom
      if (!isPlainObject(raw)) return { ok: false, error: 'WeCom bot credentials are required.' }
      const botId = boundedString(raw.botId, 120)
      if (!botId) return { ok: false, error: 'Fill in the WeCom Bot ID.' }
      const secret = boundedString(raw.botSecret, 400)
      if (!secret && !(previous?.wecom?.botSecret)) return { ok: false, error: 'Fill in the WeCom bot secret.' }
      const allowedChatIds = parseAllowlist(raw.allowedChatIds)
      if (!allowedChatIds) return { ok: false, error: 'This channel has no usable configuration.' }
      const wecom: WecomChannelConfig = {
        botId,
        botSecret: secret ?? previous?.wecom?.botSecret ?? '',
        allowedChatIds
      }
      return { ok: true, channel: { ...base, wecom } }
    }

    const raw = config.wechat
    if (!isPlainObject(raw)) return { ok: false, error: 'WeChat channel settings are required.' }
    const allowedChatIds = parseAllowlist(raw.allowedChatIds)
    if (!allowedChatIds) return { ok: false, error: 'This channel has no usable configuration.' }
    // The session belongs to the adapter's QR login; the renderer never
    // sends one. An update keeps the stored binding, and rehydrating the
    // file accepts the session it carries (the read-back channel is the
    // only place a stored session can come from, so the login survives
    // restarts).
    const session = previous?.wechat?.session ?? parseStoredWechatSession(raw.session)
    const wechat: WechatChannelConfig = {
      ...(session ? { session } : {}),
      allowedChatIds
    }
    return { ok: true, channel: { ...base, wechat } }
  }

  private registeredWorkspaces(): ReturnType<SettingsStore['get']>['workspaces'] {
    const settings = this.options.settings as SettingsStore & {
      getRegisteredWorkspaces?: () => ReturnType<SettingsStore['get']>['workspaces']
    }
    return settings.getRegisteredWorkspaces?.() ?? settings.get().workspaces
  }

  /** Stop or (re)start one channel's adapter so it matches the saved config. */
  private async reconcileChannel(id: string): Promise<void> {
    await this.enqueueChannelOp(id, async () => {
      const channel = this.channels.find((item) => item.id === id)
      const runtime = this.runtimes.get(id)
      if (this.disposed || !channel || !channel.enabled) {
        if (!runtime) return
        this.runtimes.delete(id)
        await runtime.adapter.stop().catch(() => {})
        return
      }
      if (runtime?.adapter.reconfigure?.(channel)) {
        this.emit('changed', this.status())
        return
      }
      if (runtime) {
        this.runtimes.delete(id)
        await runtime.adapter.stop().catch(() => {})
        if (this.disposed) return
      }
      const next: ChannelRuntime = { adapter: null as never, state: 'connecting' }
      try {
        next.adapter = this.options.createAdapter(channel, {
          router: (targetId, text, replyTo) => this.routeInbound(targetId, text, replyTo),
          rememberInbound: (messageId) => this.rememberInbound(id, messageId),
          onState: (state, error) => {
            const entry = this.runtimes.get(id)
            if (!entry || entry !== next || this.disposed) return
            entry.state = state
            entry.error = error
            if (!this.disposed) this.emit('changed', this.status())
          },
          onWechatLogin: (info) => {
            const entry = this.runtimes.get(id)
            if (!entry || entry !== next || this.disposed) return
            entry.wechatLogin = info
            if (!this.disposed) this.emit('changed', this.status())
          },
          onFeishuLogin: (info) => {
            const entry = this.runtimes.get(id)
            if (!entry || entry !== next || this.disposed) return
            entry.feishuLogin = info
            if (!this.disposed) this.emit('changed', this.status())
          },
          persistFeishuCredentials: (credentials) => this.saveFeishuCredentials(id, credentials),
          persistWechatSession: (session) => {
            if (session && !isAllowedWechatBaseUrl(session.baseUrl)) {
              console.error('[pi-desktop] ignored wechat session with untrusted baseUrl')
              return
            }
            const channel = this.channels.find((item) => item.id === id)
            if (!channel?.wechat) return
            if (session) channel.wechat = { ...channel.wechat, session }
            else {
              const { session: _drop, ...rest } = channel.wechat
              channel.wechat = rest
            }
            if (!this.disposed) this.emit('changed', this.status())
            void this.withStateLock(() => {
              const stored = this.readPersistedState()
              const target = stored.channels.find((item) => item.id === id)
              if (!target?.wechat) return
              const next = stored.channels.map((item) => {
                if (item.id !== id || !item.wechat) return item
                if (session) return { ...item, wechat: { ...item.wechat, session } }
                const { session: _drop, ...rest } = item.wechat
                return { ...item, wechat: rest }
              })
              this.channels = next
              this.writeState({ channels: next })
            }).catch((error: unknown) => {
              console.error('[pi-desktop] im channel wechat session persist failed:', error)
            })
          }
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.runtimes.set(id, { adapter: { async stop() {}, async send() {}, async test() { return { ok: false, error: message } }, async start() {}, state: () => ({ state: 'error' }) }, state: 'error', error: message })
        this.emit('changed', this.status())
        return
      }
      this.runtimes.set(id, next)
      // A failed start is a state, not an exception: the settings page reads it.
      next.startTask = next.adapter.start()
        .then(() => {
          if (this.runtimes.get(id) !== next) return
          const reported = next.adapter.state()
          next.state = reported.state
          next.error = reported.error
        })
        .catch((error: unknown) => {
          if (this.runtimes.get(id) !== next) return
          next.state = 'error'
          next.error = error instanceof Error ? error.message : String(error)
          void next.adapter.stop().catch(() => {})
        })
        .finally(() => {
          if (!this.disposed && this.runtimes.get(id) === next) this.emit('changed', this.status())
        })
      this.emit('changed', this.status())
    })
  }

  private maskChannel(channel: StoredChannel, runtime?: ChannelRuntime): ImChannelStatus {
    const binding = { ...channel.binding }
    const state = runtime?.state ?? (channel.enabled ? 'connecting' : 'disabled')
    const status: ImChannelStatus = {
      id: channel.id,
      kind: channel.kind,
      enabled: channel.enabled,
      state,
      error: runtime?.error,
      binding,
      lastMessageAt: runtime?.lastMessageAt
    }
    if (channel.feishu) {
      const bound = Boolean(channel.feishu.appId && channel.feishu.appSecret)
      const login = runtime?.feishuLogin?.login ?? (
        bound ? 'online' : channel.enabled && runtime?.state !== 'error' ? 'scanning' : 'offline'
      )
      status.feishu = {
        appId: channel.feishu.appId,
        appSecretSet: channel.feishu.appSecret.length > 0,
        ...(channel.feishu.domain ? { domain: channel.feishu.domain } : {}),
        login,
        ...(runtime?.feishuLogin?.qrDataUrl ? { qrDataUrl: runtime.feishuLogin.qrDataUrl } : {}),
        allowedChatIds: channel.feishu.allowedChatIds
      }
    }
    if (channel.wechat) {
      status.wechat = {
        login: runtime?.wechatLogin?.login ?? (channel.wechat.session ? 'online' : 'offline'),
        ...(runtime?.wechatLogin?.qrDataUrl ? { qrDataUrl: runtime.wechatLogin.qrDataUrl } : {}),
        userId: runtime?.wechatLogin?.userId ?? channel.wechat.session?.userId,
        allowedChatIds: channel.wechat.allowedChatIds
      }
    }
    if (channel.wecom) {
      status.wecom = {
        botId: channel.wecom.botId,
        botSecretSet: channel.wecom.botSecret.length > 0,
        allowedChatIds: channel.wecom.allowedChatIds
      }
    }
    return status
  }

  private loadState(): void {
    try {
      this.channels = this.readPersistedState().channels
    } catch (error) {
      // A file that cannot be read must not stay where it is: every later save
      // starts from it and fails with a raw JSON error, so the saved channel
      // tokens become unreachable from the UI. Set it aside (the scheduled-tasks
      // store does the same) and continue from an empty list.
      try {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const quarantine = `${this.stateFile}.corrupt-${stamp}`
        renameSync(this.stateFile, quarantine)
        console.error(`[pi-desktop] im channel settings were unreadable and moved to ${path.basename(quarantine)}:`, error)
      } catch (renameError) {
        console.error('[pi-desktop] im channel settings could not be read or set aside:', renameError)
      }
      this.channels = []
      this.invalidChannels = []
    }
  }

  private readPersistedState(): PersistedChannelState {
    if (!existsSync(this.stateFile)) {
      this.invalidChannels = []
      return { channels: [] }
    }
    const stats = statSync(this.stateFile)
    if (!stats.isFile()) throw new Error('IM channel settings are not a file.')
    if (stats.size > MAX_CHANNEL_FILE_BYTES) throw new Error('IM channel settings exceed the size limit.')
    const parsed = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<PersistedChannelState>
    const channels = Array.isArray(parsed.channels) ? parsed.channels : []
    const validated: StoredChannel[] = []
    const invalid: InvalidChannel[] = []
    for (const raw of channels.slice(0, MAX_CHANNELS)) {
      const result = this.validateConfig(raw, validated, { requireRegisteredWorkspace: false })
      if (result.ok) {
        validated.push(result.channel)
        continue
      }
      const dropped = invalidChannelOf(raw, result.error)
      if (!dropped) continue
      console.error(`[pi-desktop] im channel ${dropped.id} was dropped: ${result.error}`)
      if (!invalid.some((entry) => entry.id === dropped.id)) invalid.push(dropped)
    }
    this.invalidChannels = invalid
    return { channels: validated }
  }

  private writeState(state: PersistedChannelState): void {
    mkdirSync(path.dirname(this.stateFile), { recursive: true })
    const tempFile = `${this.stateFile}.${randomUUID()}.tmp`
    try {
      writeFileSync(tempFile, JSON.stringify(state), { mode: 0o600 })
      renameSync(tempFile, this.stateFile)
      // Every writer builds the file from validated channels, so the entries a
      // read could not use are gone from disk once this lands.
      this.invalidChannels = []
    } catch (error) {
      try {
        unlinkSync(tempFile)
      } catch {
        /* the temporary file may not have been created */
      }
      throw error
    }
  }

  private withStateLock<T>(action: () => T | Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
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
    const result = this.stateLockChain.then(run, run)
    this.stateLockChain = result.then(() => undefined, () => undefined)
    return result
  }

  /* ---------------------------------------------------------------- *
   * Routing
   * ---------------------------------------------------------------- */

  /** Normalized session-file identity, matching remote-access keying. */
  private pathKey(file: string): string {
    const resolved = path.resolve(file)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }

  private channelById(id: string): StoredChannel | undefined {
    return this.channels.find((item) => item.id === id)
  }

  private async reply(channelId: string, text: string, options?: { push?: boolean }): Promise<void> {
    const runtime = this.runtimes.get(channelId)
    if (!runtime) return
    const target = options?.push ? undefined : this.replyTargets.get(channelId)
    await runtime.adapter.send(text.slice(0, MAX_IM_MESSAGE_CHARS), target)
  }

  /**
   * A platform event id handled once per channel.
   *
   * The set lives here rather than in the adapter because every settings save
   * rebuilds the adapter — exactly when a re-pushed event is likeliest — and a
   * re-run instruction can apply a deploy or a delete twice.
   */
  private rememberInbound(channelId: string, messageId: string): boolean {
    this.loadSeenInbound()
    let seen = this.seenInbound.get(channelId)
    if (!seen) {
      seen = new Map()
      this.seenInbound.set(channelId, seen)
    }
    if (seen.has(messageId)) return false
    if (seen.size >= MAX_INBOUND_DEDUPE) {
      const oldest = seen.keys().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    seen.set(messageId, true)
    this.persistSeenInbound()
    return true
  }

  /**
   * Load the ids a previous process handled.
   *
   * An unreadable file is set aside rather than left in place: it holds only
   * ids, so losing it costs a possible duplicate once, while leaving it there
   * would fail every later write. The read happens on the first inbound event,
   * not in the constructor, so a channel nobody writes to pays nothing.
   */
  private loadSeenInbound(): void {
    if (this.seenLoaded) return
    this.seenLoaded = true
    try {
      if (!existsSync(this.seenFile)) return
      const parsed = JSON.parse(readFileSync(this.seenFile, 'utf8')) as { channels?: Record<string, unknown> }
      const channels = parsed?.channels
      if (!channels || typeof channels !== 'object') return
      for (const [channelId, ids] of Object.entries(channels)) {
        if (!Array.isArray(ids)) continue
        const seen = new Map<string, true>()
        for (const id of ids.slice(-MAX_INBOUND_DEDUPE)) {
          if (typeof id === 'string' && id) seen.set(id, true)
        }
        if (seen.size > 0) this.seenInbound.set(channelId, seen)
      }
    } catch (error) {
      try {
        const quarantine = `${this.seenFile}.corrupt-${Date.now()}`
        renameSync(this.seenFile, quarantine)
        console.error(`[pi-desktop] im channel event ids were unreadable and moved to ${path.basename(quarantine)}:`, error)
      } catch {
        console.error('[pi-desktop] im channel event ids could not be read:', error)
      }
    }
  }

  private persistSeenInbound(): void {
    try {
      const channels: Record<string, string[]> = {}
      for (const [channelId, seen] of this.seenInbound) channels[channelId] = [...seen.keys()]
      mkdirSync(path.dirname(this.seenFile), { recursive: true })
      const tmp = `${this.seenFile}.${randomUUID()}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 1, channels }, null, 2), 'utf8')
      renameSync(tmp, this.seenFile)
    } catch (error) {
      // Losing the record only means a re-push may run twice after a restart.
      console.error('[pi-desktop] im channel event ids could not be saved:', error)
    }
  }

  /**
   * One inbound IM message: a command, or a prompt for the bound
   * conversation. Every failure path answers through the channel instead of
   * throwing — the sender must learn what happened to their message.
   */
  private routeInbound(channelId: string, text: string, replyTo?: string): Promise<void> {
    if (this.disposed) return Promise.resolve()
    // One turn at a time per channel: two messages a second apart have to reach
    // Pi in the order they were sent ("yes, do it" must not overtake the
    // question it answers), and the reply target below must not be replaced by
    // the next turn while this one is still answering.
    const previous = this.inboundChains.get(channelId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(() => this.handleInbound(channelId, text, replyTo))
    const tracked = next.finally(() => {
      if (this.inboundChains.get(channelId) === tracked) this.inboundChains.delete(channelId)
    })
    this.inboundChains.set(channelId, tracked)
    return next
  }

  private async handleInbound(channelId: string, text: string, replyTo?: string): Promise<void> {
    if (this.disposed) return
    if (replyTo) this.replyTargets.set(channelId, replyTo)
    else this.replyTargets.delete(channelId)
    try {
      const channel = this.channelById(channelId)
      if (!channel || !channel.enabled) return
      const runtime = this.runtimes.get(channelId)
      if (runtime) runtime.lastMessageAt = Date.now()

      const message = text.trim()
      if (!message) return
      if (message.length > MAX_INBOUND_CHARS) {
        await this.reply(channelId, `消息过长（上限 ${MAX_INBOUND_CHARS.toLocaleString()} 字），请拆开发送。`)
        return
      }

      const command = /^\/(help|status|stop)$/i.exec(message)
      if (command) {
        const verb = command[1].toLowerCase()
        if (verb === 'help') {
          await this.reply(channelId, '可用命令：/status 查看绑定对话、/stop 停止当前运行、/new [消息] 开始新对话。其他文字会作为指令发送给 Pi。')
          return
        }
        if (verb === 'status') {
          await this.replyStatus(channelId, channel)
          return
        }
        const file = await this.resolveBoundFile(channel)
        if (!file) return // resolveBoundFile already explained the failure
        const info = this.options.supervisor.sessionInfo(file)
        // stop() aborts whatever is running, but a conversation with nothing
        // running must not be told that something was stopped.
        if (!info?.running && !info?.waitingForInput) {
          await this.reply(channelId, '当前对话没有正在运行的任务。')
          return
        }
        await this.options.supervisor.stop(file)
        await this.reply(channelId, '已停止当前运行。')
        return
      }

      const newMatch = /^\/new(?:\s+([\s\S]+))?$/i.exec(message)
      if (newMatch) {
        const promptText = (newMatch[1] ?? '').trim()
        if (!promptText) {
          this.pendingNewConversation.add(channelId)
          await this.reply(channelId, '已准备新对话，请发送第一条消息（或直接用 /new 消息内容）。')
          return
        }
        this.pendingNewConversation.delete(channelId)
        await this.startNewConversation(channelId, channel, promptText)
        return
      }

      if (this.pendingNewConversation.delete(channelId)) {
        await this.startNewConversation(channelId, channel, message)
        return
      }

      // A bot that has a project but no conversation yet starts one with the
      // message that arrived, the same way `/new` would. That is what makes the
      // settings page's bind-by-scanning flow work: the reader scans the QR,
      // picks a project, and the first WeChat message begins the conversation.
      if (!channel.binding.workspaceId) {
        await this.reply(channelId, UNBOUND_WORKSPACE_REPLY)
        return
      }
      if (!channel.binding.sessionId) {
        await this.startNewConversation(channelId, channel, message, { quiet: true })
        return
      }

      await this.dispatchPrompt(channelId, channel, message)
    } finally {
      this.replyTargets.delete(channelId)
    }
  }

  private async boundWorkspace(channel: StoredChannel): Promise<{ id: string; path: string; name: string } | null> {
    const workspace = this.registeredWorkspaces().find((item) => item.id === channel.binding.workspaceId)
    return workspace ?? null
  }

  /** The JSONL of the bound conversation, or null (the channel replied why). */
  private async resolveBoundFile(channel: StoredChannel): Promise<string | null> {
    if (!channel.binding.workspaceId) {
      await this.reply(channel.id, UNBOUND_WORKSPACE_REPLY)
      return null
    }
    if (!channel.binding.sessionId) {
      await this.reply(channel.id, '这个机器人还没有绑定对话：发送任意消息，会在所选项目里自动开始一个新对话。')
      return null
    }
    const workspace = await this.boundWorkspace(channel)
    if (!workspace) {
      await this.reply(channel.id, '绑定的项目已不在应用中，请在设置里重新选择。')
      return null
    }
    const sessions = await listSessions(workspace.path)
    const session = sessions.find((item) => item.id === channel.binding.sessionId)
    if (!session) {
      await this.reply(channel.id, '绑定的对话已不存在，可用 /new 开始新对话。')
      return null
    }
    this.boundFileCache.set(channel.id, {
      workspaceId: workspace.id,
      sessionId: session.id,
      fileKey: this.pathKey(session.file)
    })
    return session.file
  }

  private async replyStatus(channelId: string, channel: StoredChannel): Promise<void> {
    if (!channel.binding.workspaceId) {
      await this.reply(channelId, UNBOUND_WORKSPACE_REPLY)
      return
    }
    const workspace = await this.boundWorkspace(channel)
    if (!workspace) {
      await this.reply(channelId, '绑定的项目已不在应用中，请在设置里重新选择。')
      return
    }
    if (!channel.binding.sessionId) {
      await this.reply(channelId, `项目「${clipName(workspace.name)}」· 还没有绑定对话，发送任意消息就会开始一个新对话。`)
      return
    }
    const sessions = await listSessions(workspace.path)
    const session = sessions.find((item) => item.id === channel.binding.sessionId)
    if (!session) {
      await this.reply(channelId, `项目「${clipName(workspace.name)}」· 绑定的对话已不存在，可用 /new 开始新对话。`)
      return
    }
    const info = this.options.supervisor.sessionInfo(session.file)
    const state = info?.waitingForInput ? '等待确认' : info?.running ? '正在运行' : '空闲'
    await this.reply(channelId, `项目「${clipName(workspace.name)}」· ${clipName(session.name || session.preview || '未命名对话')}：${state}。`)
  }

  /** One ordinary message: ensure Pi, then hand it over as a steering prompt. */
  private async dispatchPrompt(channelId: string, channel: StoredChannel, message: string): Promise<void> {
    const file = await this.resolveBoundFile(channel)
    if (!file) return
    const workspace = await this.boundWorkspace(channel)
    if (!workspace) return
    const started = await this.options.supervisor.ensure({
      sessionKey: file,
      cwd: workspace.path,
      sessionFile: file,
      customInstructions: this.options.customInstructions(workspace.path)
    }).catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }))
    if (!started.ok) {
      await this.reply(channelId, `Pi 未能启动：${clipText(started.error ?? '', 200)}`)
      return
    }
    try {
      await this.options.supervisor.request(
        file,
        'prompt',
        { message, streamingBehavior: 'steer' },
        900_000,
        { sourceAction: 'im-send', uiSessionId: file }
      )
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      await this.reply(channelId, `消息未能送达：${clipText(detail, 200)}`)
    }
  }

  /**
   * `/new`: run the message in a draft conversation, then re-bind the channel.
   *
   * The same path serves a bot whose binding has no conversation yet; `quiet`
   * is that case, because the reader did not ask for a switch — they sent the
   * bot's first message, and an extra "已切换到新对话" would arrive between
   * their question and the answer it starts.
   */
  private async startNewConversation(
    channelId: string,
    channel: StoredChannel,
    message: string,
    options: { quiet?: boolean } = {}
  ): Promise<void> {
    const workspace = await this.boundWorkspace(channel)
    if (!workspace) {
      await this.reply(channelId, '绑定的项目已不在应用中，请在设置里重新选择。')
      return
    }
    const draftKey = `draft:${randomUUID()}`
    const rekey = this.awaitRekey(draftKey)
    try {
      const started = await this.options.supervisor.ensure({
        sessionKey: draftKey,
        cwd: workspace.path,
        customInstructions: this.options.customInstructions(workspace.path)
      }).catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }))
      if (!started.ok) {
        await this.reply(channelId, `Pi 未能启动：${clipText(started.error ?? '', 200)}`)
        return
      }
      try {
        await this.options.supervisor.request(
          draftKey,
          'prompt',
          { message, streamingBehavior: 'steer' },
          900_000,
          { sourceAction: 'im-send', uiSessionId: draftKey }
        )
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        await this.reply(channelId, `消息未能送达：${clipText(detail, 200)}`)
        return
      }
      const rekeyed = await rekey.promise
      // The rebind resolves the new JSONL through the session list; when that
      // list does not name it yet the binding is unchanged, and saying the switch
      // happened would leave every later message driving the old conversation.
      if (rekeyed && await this.rebind(channel, rekeyed)) {
        if (!options.quiet) await this.reply(channelId, '已切换到新对话。')
      } else {
        // The conversation exists and is running; only the binding update is
        // missing. Say so rather than pretending the switch happened.
        await this.reply(channelId, '新对话已开始，但暂时无法更新频道绑定，请稍后用 /status 查看。')
      }
    } finally {
      rekey.cancel()
    }
  }

  /** One bounded wait for the JSONL a draft is about to become. */
  private awaitRekey(draftKey: string): { promise: Promise<string | null>; cancel: () => void } {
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
      const listener = (change: RuntimeRekey): void => {
        if (change.from === draftKey) finish(change.to)
      }
      const timer = setTimeout(() => finish(null), REKEY_WAIT_MS)
      timer.unref?.()
      this.options.supervisor.on('rekey', listener)
    })
    const cancel = () => finish(null)
    this.activeRekeys.add(cancel)
    return { promise, cancel }
  }

  /** Persist the new binding for a channel; false when it could not be applied. */
  private async rebind(channel: StoredChannel, file: string): Promise<boolean> {
    const workspace = await this.boundWorkspace(channel)
    if (!workspace) return false
    const sessions = await listSessions(workspace.path)
    const session = sessions.find((item) => this.pathKey(item.file) === this.pathKey(file))
    if (!session) return false
    await this.withStateLock(() => {
      const stored = this.readPersistedState()
      const next = stored.channels.map((item) =>
        item.id === channel.id ? { ...item, binding: { workspaceId: workspace.id, sessionId: session.id } } : item
      )
      this.channels = next
      this.writeState({ channels: next })
    })
    this.boundFileCache.set(channel.id, {
      workspaceId: workspace.id,
      sessionId: session.id,
      fileKey: this.pathKey(session.file)
    })
    if (!this.disposed) this.emit('changed', this.status())
    return true
  }

  /* ---------------------------------------------------------------- *
   * Supervisor pushes
   * ---------------------------------------------------------------- */

  private readonly onRuntimeRekey = (change: RuntimeRekey): void => {
    if (isSideSessionKey(change.from) || isSideSessionKey(change.to)) return
    const fromKey = this.pathKey(change.from)
    const toKey = this.pathKey(change.to)
    if (fromKey === toKey) return
    const pending = this.runCompletions.get(fromKey)
    if (pending) {
      this.runCompletions.delete(fromKey)
      this.runCompletions.set(toKey, pending)
    }
  }

  /** Final answers and needs-confirmation notices, per bound session file. */
  private readonly onRuntimeEvent = (payload: { ownerId: string; event: PiEvent }): void => {
    if (this.disposed) return
    const event = payload.event
    if (
      event.type !== 'agent_start' && event.type !== 'agent_settled' &&
      event.type !== 'agent_end' && event.type !== 'extension_ui_request'
    ) return
    if (isSideSessionKey(payload.ownerId) || this.options.supervisor.sessionInfo?.(payload.ownerId)?.role === 'side') {
      return
    }
    const ownerKey = this.pathKey(payload.ownerId)
    if (event.type === 'agent_start') {
      this.runCompletions.delete(ownerKey)
      return
    }
    if (event.type === 'agent_settled') {
      const completion = this.runCompletions.get(ownerKey)
      this.runCompletions.delete(ownerKey)
      if (this.runtimes.size === 0) return
      if (event.aborted || event.runtimeStopped) return
      if (event.crashed) {
        this.pushToBound(ownerKey, `任务失败：${clipText(completion?.body || 'Pi 在任务完成前退出', 300)}`)
        return
      }
      if (!completion) return
      if (completion.failed) {
        this.pushToBound(ownerKey, `任务失败：${clipText(completion.body || 'Pi 在任务完成前退出', 300)}`)
        return
      }
      if (!completion.body) return
      this.pushToBound(ownerKey, completion.body)
      return
    }
    if (this.runtimes.size === 0) return
    if (event.type === 'agent_end') {
      if (this.runCompletions.size >= 256 && !this.runCompletions.has(ownerKey)) {
        const oldest = this.runCompletions.keys().next().value
        if (oldest !== undefined) this.runCompletions.delete(oldest)
      }
      this.runCompletions.set(ownerKey, describeRunCompletion(event.messages))
      return
    }
    if (event.type === 'extension_ui_request') {
      const method = String(event.method ?? '')
      if (!['select', 'confirm', 'input', 'editor'].includes(method)) return
      const ask = clipText(String(event.title ?? event.message ?? ''), 200).replace(/\s+/g, ' ').trim()
      this.pushToBound(ownerKey, ask ? `Pi 需要确认：${ask}` : 'Pi 需要在桌面端确认后才能继续。')
      return
    }
  }

  /** Push one text to the channel whose binding currently owns that file. */
  private pushToBound(ownerKey: string, text: string): void {
    for (const channel of this.channels) {
      if (!channel.enabled) continue
      const workspace = this.registeredWorkspaces().find((item) => item.id === channel.binding.workspaceId)
      // A synchronous lookup cannot resolve the session file without IO, so
      // bindings carry the file identity only through the id → resolve lazily
      // but never block the event: the check below runs on the next tick.
      if (!workspace) continue
      void this.matchesBinding(channel, ownerKey)
        .then((matches) => {
          if (matches) return this.reply(channel.id, text, { push: true })
          return undefined
        })
        .catch((error: unknown) => {
          console.error('[pi-desktop] im channel push failed:', error)
        })
    }
  }

  private async matchesBinding(channel: StoredChannel, ownerKey: string): Promise<boolean> {
    const cached = this.boundFileCache.get(channel.id)
    if (
      cached &&
      cached.workspaceId === channel.binding.workspaceId &&
      cached.sessionId === channel.binding.sessionId
    ) {
      return cached.fileKey === ownerKey
    }
    const workspace = await this.boundWorkspace(channel)
    if (!workspace) return false
    try {
      const sessions = await listSessions(workspace.path)
      const session = sessions.find((item) => item.id === channel.binding.sessionId)
      if (!session) return false
      const fileKey = this.pathKey(session.file)
      this.boundFileCache.set(channel.id, {
        workspaceId: workspace.id,
        sessionId: session.id,
        fileKey
      })
      return fileKey === ownerKey
    } catch {
      return false
    }
  }

  private readonly runCompletions = new Map<string, ReturnType<typeof describeRunCompletion>>()

  /** True while this service owns a live adapter for that channel id. */
  hasRuntime(id: string): boolean {
    return this.runtimes.has(id)
  }

  storedChannels(): readonly StoredChannel[] {
    return this.channels
  }
}

function clipName(name: string): string {
  return name.replace(/\s+/g, ' ').trim().slice(0, NAME_LIMIT)
}

function clipText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}
