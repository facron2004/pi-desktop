import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  ImChannelService,
  type ChannelAdapter,
  type ChannelAdapterContext
} from '../src/main/channels/im-channel-service'
import { createFeishuAdapter, type FeishuRegistrationOptions, type FeishuRegistrationResult } from '../src/main/channels/feishu-core'
import { createChannelAdapter } from '../src/main/channels/adapters'
import { createWecomAdapter, parseWecomFrame } from '../src/main/channels/wecom-core'
import {
  createWechatAdapter,
  filterMarkdownForWechat,
  isAllowedWechatBaseUrl,
  parseWechatRedirectHost,
  parseWeixinApiJson,
  type WechatHttpCall
} from '../src/main/channels/wechat-core'
import type { ImChannelConfig, WechatBotSession, WechatLoginStatus } from '../src/shared/types'

const FEISHU: ImChannelConfig = {
  id: 'channel-1',
  kind: 'feishu',
  enabled: true,
  binding: { workspaceId: 'ws-1', sessionId: 'session-1' },
  feishu: { appId: 'cli_app', appSecret: 'very-secret', allowedChatIds: ['oc_chat'] }
}

const WECOM: ImChannelConfig = {
  id: 'wecom-1',
  kind: 'wecom',
  enabled: true,
  binding: { workspaceId: 'ws-1', sessionId: 'session-1' },
  wecom: { botId: 'wecom-bot', botSecret: 'wecom-secret', allowedChatIds: [] }
}

test('loading channel adapters defers the Feishu SDK until a Feishu adapter is built', async () => {
  const appRequire = createRequire(path.join(process.cwd(), 'package.json'))
  const sdk = appRequire.resolve('@larksuiteoapi/node-sdk')
  assert.equal(appRequire.cache[sdk], undefined)
  const adapter = createChannelAdapter(FEISHU, { router: async () => {}, onState: () => {} })
  assert.ok(appRequire.cache[sdk])
  await adapter.stop()
})

interface FakeAdapter extends ChannelAdapter {
  sent: string[]
  stopped: boolean
  started: boolean
  contexts: ChannelAdapterContext[]
}

function fakeAdapter(): FakeAdapter {
  const adapter: FakeAdapter = {
    sent: [],
    targets: [],
    stopped: false,
    started: false,
    contexts: [],
    async start() { this.started = true },
    async stop() { this.stopped = true },
    async send(text: string, target?: string) {
      this.sent.push(text)
      this.targets.push(target)
    },
    async test() { return { ok: true } },
    state: () => ({ state: 'connected' as const })
  }
  return adapter
}

function service(t: { after: (fn: () => void) => void }, adapter: FakeAdapter, existingUserData?: string) {
  const userData = existingUserData ?? mkdtempSync(path.join(tmpdir(), 'pi-im-channels-'))
  const supervisor = Object.assign(new EventEmitter(), {
    sessionInfo: () => ({ running: false, waitingForInput: false, cwd: 'C:/project', externalContext: false }),
    ensure: async (options: Record<string, unknown>) => { calls.ensures.push(options); return { ok: true } },
    request: async (...args: unknown[]) => { calls.requests.push(args); return {} },
    stop: async (key: string) => { calls.stops.push(key) },
    respondUi: () => {}
  }) as EventEmitter & Record<string, unknown>
  const calls = { ensures: [] as Record<string, unknown>[], requests: [] as unknown[][], stops: [] as string[] }
  const settings = {
    get: () => ({ workspaces: [{ id: 'ws-1', name: 'Project', path: 'C:/project' }] }),
    getRegisteredWorkspaces: () => [{ id: 'ws-1', name: 'Project', path: 'C:/project' }]
  }
  const instance = new ImChannelService({
    userData,
    settings: settings as never,
    supervisor: supervisor as never,
    customInstructions: () => undefined,
    createAdapter: (_channel, context) => {
      adapter.contexts.push(context)
      return adapter
    }
  })
  t.after(() => rmSync(userData, { recursive: true, force: true }))
  return { instance, supervisor, calls, settings }
}

test('channel save masks secrets, validates input and keeps an empty secret on update', async (t) => {
  const adapter = fakeAdapter()
  const { instance } = service(t, adapter)
  await assert.rejects(instance.save({ ...FEISHU, kind: 'other' }), /Only feishu, wechat and wecom/)
  await assert.rejects(instance.save({ ...FEISHU, feishu: { ...FEISHU.feishu!, appId: '' } }), /App ID/)
  const saved = await instance.save({ ...FEISHU, feishu: { ...FEISHU.feishu!, appSecret: 'very-secret' } }).catch((error: Error) => { throw new Error(`save failed: ${error.message}`) })
  assert.equal(saved.length, 1)
  assert.equal(saved[0].feishu?.appSecretSet, true)
  assert.equal(JSON.stringify(saved).includes('very-secret'), false)
  assert.ok(saved[0].wechat === undefined)

  const updated = await instance.save({
    ...FEISHU,
    feishu: { appId: 'cli_app', appSecret: '', allowedChatIds: ['oc_chat'] }
  })
  assert.equal(updated[0].feishu?.appSecretSet, true)
  const stored = instance.storedChannels()[0]
  assert.equal(stored.feishu?.appSecret, 'very-secret')
})

test('channel remove stops its adapter and clears the runtime', async (t) => {
  const adapter = fakeAdapter()
  const { instance } = service(t, adapter)
  await instance.save(FEISHU)
  await instance.initialize()
  assert.equal(adapter.started, true)
  await instance.remove('channel-1')
  assert.equal(adapter.stopped, true)
  assert.equal(instance.status().length, 0)
  await instance.dispose()
})

test('routeInbound commands and prompts use the bound conversation', async (t) => {
  const adapter = fakeAdapter()
  const { instance, calls, supervisor } = service(t, adapter)
  await instance.save(FEISHU)
  await instance.initialize()
  const router = adapter.contexts[0].router

  await router('channel-1', '/help')
  assert.match(adapter.sent.at(-1)!, /\/status/)

  await router('channel-1', '/stop')
  // No bound file resolves on this fake disk, so /stop reports the missing
  // conversation instead of stopping an arbitrary key.
  assert.match(adapter.sent.at(-1)!, /不存在/)
  assert.equal(calls.stops.length, 0, 'an unresolved binding never stops a runtime')

  await router('channel-1', 'hello pi')
  assert.equal(calls.ensures.length, 0, 'a missing bound session is reported, not started')
  assert.match(adapter.sent.at(-1)!, /不存在/)

  // Feed a real session row to the fake disk through the resolving seam.
  ;(instance as unknown as { resolveBoundFile: () => Promise<string | null> }).resolveBoundFile = async () => 'C:/project/session.jsonl'
  ;(instance as unknown as { boundWorkspace: () => Promise<{ id: string; path: string; name: string } | null> }).boundWorkspace = async () => ({ id: 'ws-1', path: 'C:/project', name: 'Project' })
  await router('channel-1', 'hello pi')
  assert.equal(calls.ensures.length, 1)
  assert.equal(calls.ensures[0].sessionFile, 'C:/project/session.jsonl')
  assert.equal(calls.requests[0][1], 'prompt')
  assert.deepEqual(calls.requests[0][2], { message: 'hello pi', streamingBehavior: 'steer' })
  assert.equal((calls.requests[0][4] as { sourceAction: string }).sourceAction, 'im-send')
  assert.equal(adapter.sent.length, 3, 'a successful prompt does not echo the user text')
  void supervisor
  await instance.dispose()
})

test('a settled run pushes its answer; an aborted or crashed one does not', async (t) => {
  const adapter = fakeAdapter()
  const { instance, supervisor } = service(t, adapter)
  await instance.save(FEISHU)
  await instance.initialize()
  ;(instance as unknown as { matchesBinding: () => Promise<boolean> }).matchesBinding = async () => true
  const emit = (event: Record<string, unknown>) => supervisor.emit('event', { ownerId: 'C:/project/session.jsonl', event })
  const lookup = t.mock.fn(() => undefined)
  supervisor.sessionInfo = lookup
  for (let i = 0; i < 1000; i++) emit({ type: 'bash_execution_update', delta: 'x' })
  assert.equal(lookup.mock.callCount(), 0)

  emit({ type: 'agent_end', messages: [{ role: 'assistant', content: 'the answer', timestamp: 1 }] })
  emit({ type: 'agent_settled', aborted: false })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.ok(adapter.sent.some((text) => text.includes('the answer')))

  adapter.sent.length = 0
  emit({ type: 'agent_end', messages: [{ role: 'assistant', content: 'aborted answer', timestamp: 2 }] })
  emit({ type: 'agent_settled', aborted: true })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(adapter.sent.length, 0)

  adapter.sent.length = 0
  emit({ type: 'extension_ui_request', method: 'confirm', title: 'Delete the file?' })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.match(adapter.sent.at(-1)!, /需要确认/)
  await instance.dispose()
})

test('Feishu stop() closes WSClient and blocks late inbound events from stale sockets', async () => {
  let closeCalls = 0
  let closedForce = false
  let registeredHandler: ((data: unknown) => void) | undefined
  const routed: string[] = []
  const adapter = createFeishuAdapter(
    FEISHU,
    {
      router: async (_id, text) => { routed.push(text) },
      onState: () => {}
    },
    {
      createClient: () => ({ sendText: async () => {}, sendCard: async () => {} }),
      createWsClient: () => ({
        async start(onMessage) {
          registeredHandler = onMessage
        },
        close(params) {
          closeCalls += 1
          closedForce = params?.force === true
        }
      })
    }
  )

  await adapter.start()
  registeredHandler?.({
    message: { message_id: 'm1', message_type: 'text', chat_id: 'oc_chat', content: JSON.stringify({ text: 'hello' }) }
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(routed, ['hello'])

  await adapter.stop()
  assert.equal(closeCalls, 1)
  assert.equal(closedForce, true)

  // A stale socket firing after stop() must not invoke the router.
  registeredHandler?.({
    message: { message_id: 'm2', message_type: 'text', chat_id: 'oc_chat', content: JSON.stringify({ text: 'stale' }) }
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(routed, ['hello'])
})


test('a Feishu channel is connected only once the handshake reports ready', async () => {
  let ready: (() => void) | undefined
  let failed: ((error: Error) => void) | undefined
  const states: string[] = []
  const adapter = createFeishuAdapter(
    FEISHU,
    { router: async () => {}, onState: (state) => states.push(state) },
    {
      createClient: () => ({ sendText: async () => {}, sendCard: async () => {} }),
      createWsClient: () => ({
        // The real transport resolves before a socket exists.
        async start(_onMessage, handlers) {
          ready = handlers?.onReady
          failed = handlers?.onError
        },
        close() {}
      })
    }
  )
  await adapter.start()
  // The reconnect loop is scheduled, not connected: claiming otherwise is what
  // made a wrong app secret read "Connected" forever.
  assert.equal(adapter.state().state, 'connecting')
  assert.equal((await adapter.test()).ok, false)

  ready?.()
  assert.equal(adapter.state().state, 'connected')
  assert.equal((await adapter.test()).ok, true)
  assert.deepEqual(states, ['connected'])

  failed?.(new Error('invalid app secret'))
  assert.equal(adapter.state().state, 'error')
  assert.match(adapter.state().error ?? '', /invalid app secret/)
  assert.equal((await adapter.test()).ok, false)
  assert.deepEqual(states, ['connected', 'error'])
  await adapter.stop()
})

test('a corrupt IM channel file is set aside and saving works again', async (t) => {
  const adapter = fakeAdapter()
  const { instance } = service(t, adapter)
  const stateFile = (instance as unknown as { stateFile: string }).stateFile
  mkdirSync(path.dirname(stateFile), { recursive: true })
  writeFileSync(stateFile, '{ "channels": [ broken', 'utf8')

  ;(instance as unknown as { loadState: () => void }).loadState()
  assert.deepEqual(instance.status(), [])
  const quarantined = readdirSync(path.dirname(stateFile)).filter((name) => name.includes('.corrupt-'))
  assert.equal(quarantined.length, 1, 'the unreadable file was not preserved')

  const saved = await instance.save(FEISHU)
  assert.equal(saved.length, 1, 'a save after the quarantine starts from an empty list')
  await instance.dispose()
})

test('an allowlist that cannot be parsed is refused instead of becoming allow-all', async (t) => {
  const adapter = fakeAdapter()
  const { instance } = service(t, adapter)
  const refusal = /This channel has no usable configuration/
  // A non-string entry, a non-array value and an empty id are all refused:
  // `?? []` used to turn every one of them into "answer every chat".
  await assert.rejects(
    instance.save({ ...FEISHU, feishu: { ...FEISHU.feishu!, allowedChatIds: ['oc_chat', 42] } }),
    refusal
  )
  await assert.rejects(
    instance.save({ ...WECOM, wecom: { ...WECOM.wecom!, allowedChatIds: 'wr_group' } }),
    refusal
  )
  await assert.rejects(
    instance.save({
      id: 'wx-allow',
      kind: 'wechat',
      enabled: true,
      binding: { workspaceId: 'ws-1', sessionId: 's-1' },
      wechat: { allowedChatIds: ['', 'user-7'] }
    }),
    refusal
  )
  assert.equal(instance.status().length, 0, 'a refused save writes no channel')

  // Absent and empty lists are the documented allow-all and still parse.
  const explicit = await instance.save({ ...FEISHU, feishu: { appId: 'cli_app', appSecret: 'very-secret', allowedChatIds: [] } })
  assert.deepEqual(explicit[0]?.feishu?.allowedChatIds, [])
  const implicit = await instance.save({
    id: 'channel-2',
    kind: 'feishu',
    enabled: true,
    binding: { workspaceId: 'ws-1', sessionId: 's-2' },
    feishu: { appId: 'cli_app', appSecret: 'very-secret' }
  })
  assert.deepEqual(implicit.find((item) => item.id === 'channel-2')?.feishu?.allowedChatIds, [])
  await instance.dispose()
})

test('a stored channel with an unreadable allowlist is dropped, reported and never started', async (t) => {
  const adapter = fakeAdapter()
  const { instance } = service(t, adapter)
  const stateFile = (instance as unknown as { stateFile: string }).stateFile
  mkdirSync(path.dirname(stateFile), { recursive: true })
  writeFileSync(stateFile, JSON.stringify({
    channels: [
      {
        id: 'bad-allow',
        kind: 'feishu',
        enabled: true,
        binding: { workspaceId: 'ws-1', sessionId: 's-1' },
        feishu: { appId: 'cli_app', appSecret: 'very-secret', allowedChatIds: ['oc_chat', 42] }
      },
      {
        id: 'good-allow',
        kind: 'wechat',
        enabled: false,
        binding: { workspaceId: 'ws-1', sessionId: 's-2' },
        wechat: { allowedChatIds: ['user-7'] }
      }
    ]
  }))

  await instance.initialize()
  assert.deepEqual(instance.storedChannels().map((channel) => channel.id), ['good-allow'])
  assert.equal(adapter.started, false, 'a channel that could not be validated never reaches an adapter')

  // The page still sees the entry — disabled and in error — so the reader can
  // select it and remove it instead of wondering where the bot went.
  const broken = instance.status().find((row) => row.id === 'bad-allow')
  assert.ok(broken)
  assert.equal(broken.enabled, false)
  assert.equal(broken.state, 'error')
  assert.match(broken.error ?? '', /This channel has no usable configuration/)
  assert.deepEqual(broken.binding, { workspaceId: 'ws-1', sessionId: 's-1' })

  // Any later save writes the validated list, so the broken entry leaves the
  // file (and with it the error row) in the same write.
  await instance.save({ ...FEISHU, id: 'channel-1', binding: { workspaceId: 'ws-1', sessionId: 's-3' } })
  assert.equal(instance.status().some((row) => row.id === 'bad-allow'), false)
  const persisted = JSON.parse(readFileSync(stateFile, 'utf8')) as { channels: Array<{ id: string }> }
  assert.deepEqual(persisted.channels.map((channel) => channel.id).sort(), ['channel-1', 'good-allow'])
  await instance.dispose()
})

test('/stop only claims a stop when the conversation is running', async (t) => {
  const adapter = fakeAdapter()
  const { instance, calls, supervisor } = service(t, adapter)
  await instance.save(FEISHU)
  await instance.initialize()
  const router = adapter.contexts[0].router
  ;(instance as unknown as { resolveBoundFile: () => Promise<string | null> }).resolveBoundFile = async () => 'C:/project/session.jsonl'

  await router('channel-1', '/stop')
  assert.match(adapter.sent.at(-1)!, /没有正在运行/)
  assert.equal(calls.stops.length, 0, 'an idle conversation is not stopped')

  supervisor.sessionInfo = () => ({ running: true, waitingForInput: false, cwd: 'C:/project', externalContext: false })
  await router('channel-1', '/stop')
  assert.match(adapter.sent.at(-1)!, /已停止/)
  assert.deepEqual(calls.stops, ['C:/project/session.jsonl'])
  await instance.dispose()
})

test('WeChat markdown filter strips what WeChat smears, and the JSON parser quotes uint64 ids', () => {
  // Images do not render at all; the filter drops the whole marker.
  assert.equal(filterMarkdownForWechat('看图 ![logo](https://x.test/a.png) 完'), '看图  完')
  // Blockquote markers pass through: WeChat renders '>' as text and the
  // upstream filter leaves them (verified against the openclaw-weixin
  // package verbatim).
  assert.equal(filterMarkdownForWechat('> 引用一段'), '> 引用一段')
  assert.equal(filterMarkdownForWechat('##### 标题'), '标题')
  // Italics around CJK read as literal asterisks in WeChat.
  assert.equal(filterMarkdownForWechat('看*这段*话'), '看这段话')
  // Code, fences and tables pass through untouched.
  const code = '代码：\n```js\nconst a = 1\n```'
  assert.equal(filterMarkdownForWechat(code), code)
  const table = '| a | b |\n| --- | --- |\n| 1 | 2 |'
  assert.equal(filterMarkdownForWechat(table), table)

  const parsed = parseWeixinApiJson<{ msgs: Array<{ msg_id: unknown; svr_id: unknown; text: string }>; ret: number }>(
    '{"ret":0,"msgs":[{"msg_id":12345678901234567890,"svr_id":98765432109876543210,"text":"msg_id: 1"}]}'
  )
  assert.equal(parsed.ret, 0)
  assert.equal(parsed.msgs[0].msg_id, '12345678901234567890')
  assert.equal(parsed.msgs[0].svr_id, '98765432109876543210')
  assert.equal(parsed.msgs[0].text, 'msg_id: 1')
})

/** Transport scripted per endpoint: queued answers first, then parked long polls. */
class ScriptedWechatTransport {
  readonly calls: Array<{ endpoint: string; body?: unknown; token?: string; label: string }> = []
  readonly bases: string[] = []
  private readonly queue: Array<{ endpoint: string; payload: unknown }> = []
  private readonly parked: Array<{ endpoint: string; resolve: (raw: string) => void; reject: (error: Error) => void }> = []

  respond(endpoint: string, payload: unknown): void {
    this.queue.push({ endpoint, payload })
  }

  /**
   * Answer the oldest parked long poll with a payload. The endpoint filter
   * matters: fire-and-forget notifications (notifystart) park here too and
   * must not swallow a reply meant for the monitor's getUpdates.
   */
  release(payload: unknown, endpoint = 'ilink/bot/getupdates'): void {
    const waiter = this.parked.find((entry) => entry.endpoint === endpoint)
    if (!waiter) throw new Error(`no parked call for ${endpoint}`)
    this.parked.splice(this.parked.indexOf(waiter), 1)
    waiter.resolve(JSON.stringify(payload))
  }

  parkedCount(): number {
    return this.parked.length
  }

  async call(request: WechatHttpCall): Promise<string> {
    this.calls.push({ endpoint: request.endpoint, body: request.body, token: request.token, label: request.label })
    const index = this.queue.findIndex((entry) => request.endpoint.startsWith(entry.endpoint))
    if (index >= 0) {
      const [entry] = this.queue.splice(index, 1)
      return JSON.stringify(entry.payload)
    }
    return new Promise<string>((resolve, reject) => {
      const rejectAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      if (request.abortSignal?.aborted) {
        rejectAbort()
        return
      }
      const waiter = { endpoint: request.endpoint, resolve, reject }
      request.abortSignal?.addEventListener('abort', () => {
        const at = this.parked.indexOf(waiter)
        if (at >= 0) this.parked.splice(at, 1)
        rejectAbort()
      }, { once: true })
      this.parked.push(waiter)
    })
  }
}

function wechatContext() {
  const seen = {
    states: [] as string[],
    logins: [] as WechatLoginStatus[],
    sessions: [] as (WechatBotSession | undefined)[],
    routed: [] as Array<{ channelId: string; text: string; from?: string }>,
    inbound: [] as string[]
  }
  const context: ChannelAdapterContext = {
    router: async (channelId, text, from) => { seen.routed.push({ channelId, text, from }) },
    rememberInbound: (id) => { seen.inbound.push(id); return true },
    onState: (state) => { seen.states.push(state) },
    onWechatLogin: (info) => { seen.logins.push(info) },
    persistWechatSession: (session) => { seen.sessions.push(session) }
  }
  return { context, seen }
}

async function untilWechat(condition: () => boolean, what: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('WeChat adapter logs in by QR, long-polls, routes messages, and replies in the asking chat', async () => {
  const transport = new ScriptedWechatTransport()
  const { context, seen } = wechatContext()
  const channel: ImChannelConfig = {
    id: 'wx-1',
    kind: 'wechat',
    enabled: true,
    binding: { workspaceId: 'ws-1', sessionId: 's-1' },
    wechat: { allowedChatIds: [] }
  }
  const adapter = createWechatAdapter(channel, context, {
    createTransport: (base) => { transport.bases.push(base); return transport },
    clientVersion: '9.9.9',
    sleep: async () => {}
  })
  transport.respond('ilink/bot/get_bot_qrcode', { qrcode: 'qr-1', qrcode_img_content: 'data:image/png;base64,AAA' })
  transport.respond('ilink/bot/get_qrcode_status', {
    status: 'confirmed',
    bot_token: 'tok-1',
    ilink_bot_id: 'bot-1',
    baseurl: 'https://sz.ilinkai.weixin.qq.com',
    ilink_user_id: 'user-9'
  })
  transport.respond('ilink/bot/getupdates', {
    ret: 0,
    get_updates_buf: 'buf-1',
    msgs: [{
      message_type: 1,
      from_user_id: 'user-7',
      msg_id: 'm-1',
      context_token: 'ctx-7',
      item_list: [{ type: 1, text_item: { text: '你好 Pi' } }]
    }]
  })
  await adapter.start()
  await untilWechat(() => seen.routed.length > 0, 'the first inbound message')
  assert.deepEqual(seen.logins.map((login) => login.login), ['scanning', 'online'])
  assert.equal(seen.logins[0].qrDataUrl, 'data:image/png;base64,AAA')
  assert.equal(seen.logins[1].userId, 'user-9')
  assert.equal(seen.sessions.at(-1)?.accountId, 'bot-1')
  assert.ok(seen.states.includes('connected'))
  assert.deepEqual(seen.routed, [{ channelId: 'wx-1', text: '你好 Pi', from: 'user-7' }])
  // One transport per phase: the fixed login host, then the account's own base.
  assert.deepEqual(transport.bases, ['https://ilinkai.weixin.qq.com', 'https://sz.ilinkai.weixin.qq.com'])

  // Replies keep the chat: filtered text, the sender's context token, the bot's session token.
  transport.respond('ilink/bot/sendmessage', { ret: 0 })
  await adapter.send('看图 ![x](https://x.test/a.png) 回复*完成*')
  const sent = transport.calls.filter((call) => call.endpoint === 'ilink/bot/sendmessage').at(-1)!
  assert.equal(sent.token, 'tok-1')
  const sentBody = sent.body as {
    msg: { to_user_id: string; context_token?: string; item_list: Array<{ text_item: { text: string } }> }
    base_info: { channel_version: string }
  }
  assert.equal(sentBody.msg.to_user_id, 'user-7')
  assert.equal(sentBody.msg.context_token, 'ctx-7')
  assert.equal(sentBody.msg.item_list[0].text_item.text, '看图  回复完成')
  assert.equal(sentBody.base_info.channel_version, '2.4.10')

  // A transport probe with the live session answers ok.
  transport.respond('ilink/bot/getupdates', { ret: 0 })
  assert.equal((await adapter.test()).ok, true)

  // The allowlist updates in place: a disallowed sender and the bot's own echo never route.
  const liveSession = seen.sessions.at(-1)!
  assert.equal(adapter.reconfigure({ ...channel, wechat: { session: liveSession, allowedChatIds: ['user-7'] } }), true)
  const getUpdatesCalls = () => transport.calls.filter((call) => call.endpoint === 'ilink/bot/getupdates').length
  const baseline = getUpdatesCalls()
  transport.release({
    ret: 0,
    get_updates_buf: 'buf-2',
    msgs: [
      { message_type: 2, from_user_id: 'user-7', item_list: [{ type: 1, text_item: { text: 'bot echo' } }] },
      { message_type: 1, from_user_id: 'user-8', msg_id: 'm-8', item_list: [{ type: 1, text_item: { text: 'not allowed' } }] }
    ]
  })
  await untilWechat(() => getUpdatesCalls() > baseline, 'the monitor to poll again after the release')
  assert.equal(seen.routed.length, 1, 'a bot echo and a disallowed sender must not route')

  // A revoked session (-14) drops the stored login and re-enters the QR flow.
  transport.release({ ret: -14 })
  await untilWechat(
    () => transport.calls.filter((call) => call.endpoint.startsWith('ilink/bot/get_bot_qrcode')).length >= 2,
    'a fresh QR after the session went stale'
  )
  assert.equal(seen.sessions.at(-1), undefined, 'the stale session is cleared through the service seam')
  await adapter.stop()
})

test('WeChat QR login waits for the phone verification code', async () => {
  const transport = new ScriptedWechatTransport()
  const { context, seen } = wechatContext()
  const channel: ImChannelConfig = {
    id: 'wx-2',
    kind: 'wechat',
    enabled: true,
    binding: { workspaceId: 'ws-1', sessionId: 's-1' },
    wechat: { allowedChatIds: [] }
  }
  const adapter = createWechatAdapter(channel, context, {
    createTransport: () => transport,
    clientVersion: '9.9.9',
    sleep: async () => {}
  })
  transport.respond('ilink/bot/get_bot_qrcode', { qrcode: 'qr-v' })
  transport.respond('ilink/bot/get_qrcode_status', { status: 'need_verifycode' })
  await adapter.start()
  await untilWechat(() => seen.logins.some((login) => login.login === 'verify'), 'the verify prompt')
  adapter.submitLoginCode('1234')
  transport.respond('ilink/bot/get_qrcode_status', { status: 'scaned' })
  transport.respond('ilink/bot/get_qrcode_status', {
    status: 'confirmed',
    bot_token: 'tok-2',
    ilink_bot_id: 'bot-2',
    baseurl: 'https://sz.ilinkai.weixin.qq.com',
    ilink_user_id: 'user-9'
  })
  await untilWechat(() => seen.logins.some((login) => login.login === 'online'), 'the confirmed login')
  const statusCalls = transport.calls.filter((call) => call.endpoint.startsWith('ilink/bot/get_qrcode_status'))
  assert.ok(statusCalls.some((call) => call.endpoint.includes('verify_code=1234')), 'the code rides the next status poll')
  await adapter.stop()
})

test('IM /new prompts real text (not "/new"), crash settles notify, a fifth channel is refused, and transient workspace loss preserves channels', async (t) => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-im-channels-reg-'))
  t.after(() => rmSync(userData, { recursive: true, force: true }))
  const adapters = new Map<string, FakeAdapter>()
  const calls = { ensures: [] as Record<string, unknown>[], requests: [] as unknown[][] }
  let workspaces = [
    { id: 'ws-1', name: 'Project 1', path: 'C:/project-1' },
    { id: 'ws-2', name: 'Project 2', path: 'C:/project-2' }
  ]
  const supervisor = Object.assign(new EventEmitter(), {
    sessionInfo: () => ({ running: false, waitingForInput: false, cwd: 'C:/project-1', externalContext: false }),
    ensure: async (options: Record<string, unknown>) => { calls.ensures.push(options); return { ok: true } },
    request: async (...args: unknown[]) => { calls.requests.push(args); return {} },
    stop: async () => {},
    respondUi: () => {}
  }) as EventEmitter & Record<string, unknown>
  const instance = new ImChannelService({
    userData,
    settings: { get: () => ({ workspaces }), getRegisteredWorkspaces: () => workspaces } as never,
    supervisor: supervisor as never,
    customInstructions: () => undefined,
    createAdapter: (channel, context) => {
      const a = fakeAdapter()
      a.contexts.push(context)
      adapters.set(channel.id, a)
      return a
    }
  })

  await instance.initialize()
  await instance.save(FEISHU)
  const adapter1 = adapters.get('channel-1')!
  const router = adapter1.contexts[0].router

  // Bare /new must not send "/new" to Pi; the next message starts the draft.
  await router('channel-1', '/new')
  assert.equal(calls.requests.length, 0)
  assert.match(adapter1.sent.at(-1)!, /新对话/)

  // Failed ensure must not leak rekey listeners.
  supervisor.ensure = async () => ({ ok: false, error: 'boot failed' })
  await router('channel-1', 'first real prompt')
  assert.equal(supervisor.listenerCount('rekey'), 1, 'only the service onRuntimeRekey listener should remain')

  // /new <prompt> sends only <prompt>, not "/new <prompt>".
  supervisor.ensure = async (options: Record<string, unknown>) => { calls.ensures.push(options); return { ok: true } }
  supervisor.request = async (...args: unknown[]) => {
    calls.requests.push(args)
    const draftKey = args[0] as string
    setImmediate(() => supervisor.emit('rekey', { from: draftKey, to: 'C:/project-1/new.jsonl' }))
    return {}
  }
  await router('channel-1', '/new refactor parser')
  assert.deepEqual(calls.requests.at(-1)?.[2], { message: 'refactor parser', streamingBehavior: 'steer' })

  // A mid-run crash without agent_end must still push a failure notice.
  adapter1.sent.length = 0
  ;(instance as unknown as { matchesBinding: () => Promise<boolean> }).matchesBinding = async () => true
  supervisor.emit('event', { ownerId: 'C:/project-1/session.jsonl', event: { type: 'agent_settled', aborted: false, crashed: true } })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.match(adapter1.sent.at(-1) ?? '', /任务失败/)

  // Transiently missing workspace for channel-1 must NOT wipe it when channel-2 is saved.
  workspaces = [{ id: 'ws-2', name: 'Project 2', path: 'C:/project-2' }]
  await instance.save({ ...FEISHU, id: 'channel-2', binding: { workspaceId: 'ws-2', sessionId: 's-2' } })
  assert.equal(instance.storedChannels().some((c) => c.id === 'channel-1'), true)

  // A fifth channel is refused rather than evicting channel-1: silently dropping
  // a binding deletes its credentials and takes its bot offline with no notice.
  await instance.save({ ...FEISHU, id: 'channel-3', binding: { workspaceId: 'ws-2', sessionId: 's-3' } })
  await instance.save({ ...FEISHU, id: 'channel-4', binding: { workspaceId: 'ws-2', sessionId: 's-4' } })
  await assert.rejects(
    () => instance.save({ ...FEISHU, id: 'channel-5', binding: { workspaceId: 'ws-2', sessionId: 's-5' } }),
    /At most 4 channels can be bound/
  )
  assert.equal(instance.storedChannels().some((c) => c.id === 'channel-1'), true)
  assert.equal(instance.hasRuntime('channel-1'), true)
  assert.equal(adapter1.stopped, false, 'a refused add must not stop another channel')
  await instance.dispose()
})

test('replies go to the chat that asked while another chat is talking', async (t) => {
  const adapter = fakeAdapter()
  const { instance } = service(t, adapter)
  await instance.save(FEISHU)
  await instance.initialize()
  ;(instance as unknown as { resolveBoundFile: () => Promise<string | null> }).resolveBoundFile = async () => 'C:/project/session.jsonl'
  const router = adapter.contexts[0].router
  await router('channel-1', '/status', 'chat-a')
  await router('channel-1', '/help', 'chat-b')
  // Each answer goes to the chat that asked, not to whichever spoke last.
  assert.deepEqual(adapter.targets, ['chat-a', 'chat-b'])
  await instance.dispose()
})

test('inbound turns are serialized per channel', async (t) => {
  const adapter = fakeAdapter()
  const { instance, supervisor } = service(t, adapter)
  await instance.save(FEISHU)
  await instance.initialize()
  ;(instance as unknown as { resolveBoundFile: () => Promise<string | null> }).resolveBoundFile = async () => 'C:/project/session.jsonl'
  const router = adapter.contexts[0].router
  let releaseFirst: () => void = () => {}
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve })
  const started: string[] = []
  supervisor.request = async (...args: unknown[]) => {
    started.push(String((args[2] as { message?: string } | undefined)?.message ?? ''))
    if (started.length === 1) await gate
    return {}
  }
  const first = router('channel-1', 'first')
  const second = router('channel-1', 'second')
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(started, ['first'], 'the second message overtook the first')
  releaseFirst()
  await Promise.all([first, second])
  assert.deepEqual(started, ['first', 'second'])
  await instance.dispose()
})

test('a re-pushed platform event is dropped even after the adapter is rebuilt', async () => {
  const seen = new Set<string>()
  const rememberInbound = (id: string): boolean => {
    if (seen.has(id)) return false
    seen.add(id)
    return true
  }
  const routed: string[] = []
  const build = () => {
    let handler: ((data: unknown) => void) | undefined
    const adapter = createFeishuAdapter(
      FEISHU,
      { router: async (_id, text) => { routed.push(text) }, onState: () => {}, rememberInbound },
      {
        createClient: () => ({ sendText: async () => {}, sendCard: async () => {} }),
        createWsClient: () => ({
          async start(onMessage, handlers) {
            handler = onMessage
            handlers?.onReady()
          },
          close() {}
        })
      }
    )
    return { adapter, fire: (event: unknown) => handler?.(event) }
  }
  const event = {
    message: { message_id: 'om_same', message_type: 'text', chat_id: 'oc_chat', content: JSON.stringify({ text: 'deploy' }) }
  }
  const first = build()
  await first.adapter.start()
  first.fire(event)
  first.fire(event)
  const second = build()
  await second.adapter.start()
  second.fire(event)
  assert.deepEqual(routed, ['deploy'], 'a re-pushed event ran the instruction again')
  await first.adapter.stop()
  await second.adapter.stop()
})

test('event ids survive a restart so a re-pushed instruction cannot run twice', async (t) => {
  const adapter = fakeAdapter()
  const first = service(t, adapter)
  await first.instance.save(FEISHU)
  await first.instance.initialize()
  assert.equal(adapter.contexts[0].rememberInbound?.('om_restart'), true)
  await first.instance.dispose()

  const userData = (first.instance as unknown as { options: { userData: string } }).options.userData
  const adapterAgain = fakeAdapter()
  const second = service(t, adapterAgain, userData)
  await second.instance.save(FEISHU)
  await second.instance.initialize()
  // The record on disk is what stops a platform re-push that arrives after a
  // restart from running a deploy or a delete a second time.
  assert.equal(adapterAgain.contexts[0].rememberInbound?.('om_restart'), false)
  assert.equal(adapterAgain.contexts[0].rememberInbound?.('om_new'), true)
  await second.instance.dispose()
})

test('ImChannelService preserves Feishu connecting/error state when start() resolves before handshake', async (t) => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-im-feishu-state-'))
  t.after(() => rmSync(userData, { recursive: true, force: true }))
  let ready: (() => void) | undefined
  let failBeforeResolve = false
  const supervisor = Object.assign(new EventEmitter(), {
    sessionInfo: () => ({ running: false, waitingForInput: false, cwd: 'C:/project', externalContext: false }),
    ensure: async () => ({ ok: true }),
    request: async () => ({}),
    stop: async () => {},
    respondUi: () => {}
  })
  const instance = new ImChannelService({
    userData,
    settings: {
      get: () => ({ workspaces: [{ id: 'ws-1', name: 'Project', path: 'C:/project' }] }),
      getRegisteredWorkspaces: () => [{ id: 'ws-1', name: 'Project', path: 'C:/project' }]
    } as never,
    supervisor: supervisor as never,
    customInstructions: () => undefined,
    createAdapter: (channel, context) => createFeishuAdapter(channel, context, {
      createClient: () => ({ sendText: async () => {}, sendCard: async () => {} }),
      createWsClient: () => ({
        async start(_onMessage, handlers) {
          ready = handlers?.onReady
          if (failBeforeResolve) handlers?.onError(new Error('invalid app credentials'))
        },
        close() {}
      })
    })
  })

  await instance.save(FEISHU)
  // Wait for startTask microtasks to settle.
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(instance.status()[0]?.state, 'connecting', 'must not force connected before onReady')
  assert.equal((await instance.test('channel-1')).ok, false)

  ready?.()
  assert.equal(instance.status()[0]?.state, 'connected')
  assert.equal((await instance.test('channel-1')).ok, true)

  // If onError fires before start() resolves, the service must keep 'error' and its reason.
  failBeforeResolve = true
  await instance.save({ ...FEISHU, feishu: { ...FEISHU.feishu!, appId: 'cli_bad' } })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(instance.status()[0]?.state, 'error')
  assert.match(instance.status()[0]?.error ?? '', /invalid app credentials/)
  await instance.dispose()
})

test('WeChat channel saves keep the bot session, and logout drops it', async (t) => {
  const adapter = fakeAdapter()
  const { instance } = service(t, adapter)
  const wechatBase: ImChannelConfig = {
    id: 'wx-1',
    kind: 'wechat',
    enabled: true,
    binding: { workspaceId: 'ws-1', sessionId: 's-1' },
    wechat: { allowedChatIds: ['user-7'] }
  }
  const saved = await instance.save(wechatBase)
  assert.equal(saved[0].wechat?.login, 'offline')
  assert.deepEqual(saved[0].wechat?.allowedChatIds, ['user-7'])
  assert.equal('session' in (saved[0].wechat ?? {}), false, 'the bot session never reaches the renderer')

  // The adapter's QR login persists through the seam the service wired.
  const runtime = adapter.contexts.at(-1)
  runtime?.persistWechatSession?.({ accountId: 'bot-1', botToken: 'tok-1', baseUrl: 'https://sz.ilinkai.weixin.qq.com', userId: 'user-9', savedAt: 1 })
  assert.equal(instance.status().find((item) => item.id === 'wx-1')?.wechat?.userId, 'user-9')

  // An allowlist-only save keeps the stored session, like the secret flows.
  const updated = await instance.save({ ...wechatBase, wechat: { allowedChatIds: ['user-7', 'user-8'] } })
  assert.equal(updated[0].wechat?.userId, 'user-9')
  assert.deepEqual(updated[0].wechat?.allowedChatIds, ['user-7', 'user-8'])
  assert.equal(instance.storedChannels()[0].wechat?.session?.botToken, 'tok-1')

  // Logout drops the stored session; the channel returns to its QR flow.
  const loggedOut = await instance.wechatLogout('wx-1')
  assert.equal(loggedOut[0].wechat?.login, 'offline')
  assert.equal(loggedOut[0].wechat?.userId, undefined)
  assert.equal(instance.storedChannels()[0].wechat?.session, undefined)

  // A verify code from the settings page reaches the waiting adapter, trimmed.
  const codes: string[] = []
  adapter.submitLoginCode = (code) => { codes.push(code) }
  instance.wechatLoginCode('wx-1', ' 9911 ')
  assert.deepEqual(codes, ['9911'])
  await instance.dispose()
})

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

interface FakeWecomTransport {
  sent: string[]
  closed: boolean
  open(): Promise<void>
  onMessage(handler: (raw: string) => void): void
  onClose(handler: () => void): void
  send(raw: string): void
  close(): void
  fire(raw: string): void
}

function fakeWecomTransport(): FakeWecomTransport {
  const sent: string[] = []
  let messageHandler: ((raw: string) => void) | undefined
  let closeHandler: (() => void) | undefined
  let closed = false
  const transport: FakeWecomTransport = {
    sent,
    closed,
    async open() {},
    onMessage(handler) { messageHandler = handler },
    onClose(handler) { closeHandler = handler },
    send(raw) { sent.push(raw) },
    close() {
      if (closed) return
      closed = true
      transport.closed = true
      closeHandler?.()
    },
    fire(raw) { messageHandler?.(raw) }
  }
  return transport
}

test('Feishu answers keep their Markdown structure as interactive cards', async () => {
  const cards: string[] = []
  const texts: string[] = []
  const adapter = createFeishuAdapter(
    FEISHU,
    { router: async () => {}, onState: () => {} },
    {
      createClient: () => ({
        sendText: async (_chatId, content) => { texts.push(content) },
        sendCard: async (_chatId, content) => { cards.push(content) }
      }),
      createWsClient: () => ({ async start() {}, close() {} })
    }
  )
  await adapter.start()

  await adapter.send('**bold** answer with `code`', 'oc_chat')
  assert.equal(texts.length, 0, 'a Markdown answer must not be flattened to plain text')
  const card = JSON.parse(cards[0]!)
  assert.equal(card.schema, '2.0')
  assert.equal(card.body.elements[0].tag, 'markdown')
  assert.equal(card.body.elements[0].content, '**bold** answer with `code`')

  await adapter.send('plain answer', 'oc_chat')
  assert.equal(cards.length, 1)
  assert.equal(JSON.parse(texts[0]!).text, 'plain answer')
  await adapter.stop()
})

test('WeCom adapter subscribes, answers callbacks in place, and dedupes re-pushes', async () => {
  const transports: FakeWecomTransport[] = []
  const states: string[] = []
  const routed: Array<{ text: string; replyTo?: string }> = []
  const adapter = createWecomAdapter(
    WECOM,
    {
      router: async (_id, text, replyTo) => { routed.push({ text, replyTo }) },
      onState: (state) => states.push(state)
    },
    { createTransport: () => { const t = fakeWecomTransport(); transports.push(t); return t } }
  )
  await adapter.start()
  await settle()

  const socket = transports[0]!
  const subscribe = JSON.parse(socket.sent[0]!)
  assert.equal(subscribe.cmd, 'aibot_subscribe')
  assert.equal(subscribe.body.bot_id, 'wecom-bot')
  assert.equal(subscribe.body.secret, 'wecom-secret')
  assert.equal(adapter.state().state, 'connecting')
  assert.equal((await adapter.test()).ok, false)

  socket.fire(JSON.stringify({ cmd: '', headers: { req_id: 'resp-1' }, errcode: 0, errmsg: 'ok' }))
  assert.equal(adapter.state().state, 'connected')
  assert.equal((await adapter.test()).ok, true)

  socket.fire(JSON.stringify({
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-abc' },
    body: { msgid: 'wxm-1', msgtype: 'text', chattype: 'single', from: { userid: 'zhangsan' }, text: { content: 'deploy it' } }
  }))
  await settle()
  assert.deepEqual(routed, [{ text: 'deploy it', replyTo: 'req-abc' }])

  // The same msgid re-pushed must not run the instruction twice.
  socket.fire(JSON.stringify({
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-late' },
    body: { msgid: 'wxm-1', msgtype: 'text', chattype: 'single', from: { userid: 'zhangsan' }, text: { content: 'deploy it' } }
  }))
  await settle()
  assert.equal(routed.length, 1)

  // A reply answers the callback that asked, on the same wire, as one
  // finished stream whose content is the Markdown answer.
  await adapter.send('# Done\n- shipped', 'req-abc')
  const respond = JSON.parse(socket.sent.at(-1)!)
  assert.equal(respond.cmd, 'aibot_respond_msg')
  assert.equal(respond.headers.req_id, 'req-abc')
  assert.equal(respond.body.msgtype, 'stream')
  assert.equal(respond.body.stream.finish, true)
  assert.equal(respond.body.stream.content, '# Done\n- shipped')

  // A push nobody asked for (a desktop run finishing) goes to the last chat.
  await adapter.send('run finished')
  const push = JSON.parse(socket.sent.at(-1)!)
  assert.equal(push.cmd, 'aibot_send_msg')
  assert.equal(push.body.chatid, 'zhangsan')
  assert.equal(push.body.chat_type, 1)
  assert.equal(push.body.msgtype, 'markdown')
  assert.equal(push.body.markdown.content, 'run finished')

  await adapter.stop()
  assert.equal(adapter.state().state, 'disabled')
  // Like the Feishu adapter, stop() is a teardown the service owns: it does
  // not broadcast a state change, it just answers `state()` afterwards.
  assert.deepEqual(states, ['connected'])
})

test('WeCom adapter gates allowed chats and knows a group from a single chat', async () => {
  const transports: FakeWecomTransport[] = []
  const routed: string[] = []
  const adapter = createWecomAdapter(
    { ...WECOM, wecom: { botId: 'wecom-bot', botSecret: 'wecom-secret', allowedChatIds: ['wr_group'] } },
    { router: async (_id, text) => { routed.push(text) }, onState: () => {} },
    { createTransport: () => { const t = fakeWecomTransport(); transports.push(t); return t } }
  )
  await adapter.start()
  await settle()
  const socket = transports[0]!

  socket.fire(JSON.stringify({
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-1' },
    body: { msgid: 'wxm-g', msgtype: 'text', chattype: 'group', chatid: 'wr_group', text: { content: 'hello team' } }
  }))
  socket.fire(JSON.stringify({
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-2' },
    body: { msgid: 'wxm-s', msgtype: 'text', chattype: 'single', from: { userid: 'lisi' }, text: { content: 'hello bot' } }
  }))
  await settle()
  assert.deepEqual(routed, ['hello team'], 'a single chat outside the allow list is not routed')

  // A group push answers to the group's chatid with chat_type 2.
  await adapter.send('group answer')
  const push = JSON.parse(socket.sent.at(-1)!)
  assert.equal(push.cmd, 'aibot_send_msg')
  assert.equal(push.body.chatid, 'wr_group')
  assert.equal(push.body.chat_type, 2)
  await adapter.stop()
})

test('WeCom subscribe failures surface their error and close the broken socket', async () => {
  const transports: FakeWecomTransport[] = []
  const errors: string[] = []
  const adapter = createWecomAdapter(
    WECOM,
    { router: async () => {}, onState: (_state, error) => { errors.push(error ?? '') } },
    { createTransport: () => { const t = fakeWecomTransport(); transports.push(t); return t } }
  )
  await adapter.start()
  await settle()
  const socket = transports[0]!

  socket.fire(JSON.stringify({ cmd: '', errcode: 40001, errmsg: 'invalid credential' }))
  assert.equal(adapter.state().state, 'error')
  assert.match(adapter.state().error ?? '', /errcode 40001.*invalid credential/)
  assert.equal(socket.closed, true, 'bad credentials must not sit on a dead socket')
  assert.equal((await adapter.test()).ok, false)
  await adapter.stop()
})

test('WeCom reconnects after a drop with doubling backoff', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const transports: FakeWecomTransport[] = []
  const adapter = createWecomAdapter(
    WECOM,
    { router: async () => {}, onState: () => {} },
    { createTransport: () => { const t = fakeWecomTransport(); transports.push(t); return t } }
  )
  await adapter.start()
  await settle()
  assert.equal(transports.length, 1)

  transports[0]!.fire(JSON.stringify({ cmd: '', errcode: 0, errmsg: 'ok' }))
  assert.equal(adapter.state().state, 'connected')

  // The socket drops: the loop waits the base 5 seconds, then resubscribes.
  transports[0]!.close()
  await settle()
  t.mock.timers.tick(5_000)
  await settle()
  assert.equal(transports.length, 2, 'the drop did not reconnect after the base backoff')
  assert.equal(JSON.parse(transports[1]!.sent[0]!).cmd, 'aibot_subscribe')
  assert.equal(adapter.state().state, 'connecting', 'a dropped healthy link is honest about retrying')

  transports[1]!.fire(JSON.stringify({ cmd: '', errcode: 0, errmsg: 'ok' }))
  assert.equal(adapter.state().state, 'connected')
  await adapter.stop()
  assert.equal(transports[1]!.closed, true)
})

test('parseWecomFrame survives unescaped control characters and refuses garbage', () => {
  const lenient = parseWecomFrame('{"cmd":"aibot_msg_callback","body":{"text":{"content":"line\u0000one"}}}')
  assert.equal(lenient?.cmd, 'aibot_msg_callback')
  assert.equal((lenient?.body as { text?: { content?: string } })?.text?.content, 'line\u0000one')
  assert.equal(parseWecomFrame('not json at all'), null)
  assert.equal(parseWecomFrame('[]'), null)
})

test('WeCom channel save validates credentials and masks the secret', async (t) => {
  const adapter = fakeAdapter()
  const { instance } = service(t, adapter)
  await assert.rejects(
    instance.save({ ...WECOM, wecom: { botId: '', botSecret: 's', allowedChatIds: [] } }),
    /WeCom Bot ID/
  )
  await assert.rejects(
    instance.save({ ...WECOM, wecom: { botId: 'b', botSecret: '', allowedChatIds: [] } }),
    /WeCom bot secret/
  )
  const saved = await instance.save(WECOM)
  assert.equal(saved[0].wecom?.botId, 'wecom-bot')
  assert.equal(saved[0].wecom?.botSecretSet, true)
  assert.equal(JSON.stringify(saved).includes('wecom-secret'), false)

  // An empty secret on update keeps the stored one, like the Feishu flow.
  const updated = await instance.save({ ...WECOM, wecom: { botId: 'wecom-bot', botSecret: '', allowedChatIds: ['wr_group'] } })
  assert.equal(updated[0].wecom?.botSecretSet, true)
  assert.deepEqual(updated[0].wecom?.allowedChatIds, ['wr_group'])
  assert.equal(instance.storedChannels()[0].wecom?.botSecret, 'wecom-secret')
  await instance.dispose()
})

test('WeChat rejects untrusted or non-HTTPS redirect_host and baseurl values', async (t) => {
  assert.equal(isAllowedWechatBaseUrl('https://ilinkai.weixin.qq.com'), true)
  assert.equal(isAllowedWechatBaseUrl('https://sz.ilinkai.weixin.qq.com'), true)
  assert.equal(isAllowedWechatBaseUrl('https://api.wechat.com'), true)
  assert.equal(isAllowedWechatBaseUrl('http://ilinkai.weixin.qq.com'), false)
  assert.equal(isAllowedWechatBaseUrl('https://evil.example'), false)
  assert.equal(isAllowedWechatBaseUrl('https://weixin.qq.com.evil.example'), false)
  assert.equal(isAllowedWechatBaseUrl('https://user:pass@ilinkai.weixin.qq.com'), false)
  assert.equal(isAllowedWechatBaseUrl('https://ilinkai.weixin.qq.com:8443'), false)

  assert.equal(parseWechatRedirectHost('sz.ilinkai.weixin.qq.com'), 'https://sz.ilinkai.weixin.qq.com')
  assert.equal(parseWechatRedirectHost('evil.example'), null)
  assert.equal(parseWechatRedirectHost('sz.ilinkai.weixin.qq.com/evil'), null)
  assert.equal(parseWechatRedirectHost('user@sz.ilinkai.weixin.qq.com'), null)

  // Live QR flow ignores an untrusted redirect_host and refuses an untrusted baseurl,
  // then succeeds when a valid WeChat host is returned.
  const transport = new ScriptedWechatTransport()
  const { context, seen } = wechatContext()
  const channel: ImChannelConfig = {
    id: 'wx-sec',
    kind: 'wechat',
    enabled: true,
    binding: { workspaceId: 'ws-1', sessionId: 's-1' },
    wechat: { allowedChatIds: [] }
  }
  const adapter = createWechatAdapter(channel, context, {
    createTransport: (base) => { transport.bases.push(base); return transport },
    clientVersion: '9.9.9',
    sleep: async () => {}
  })
  transport.respond('ilink/bot/get_bot_qrcode', { qrcode: 'qr-bad' })
  transport.respond('ilink/bot/get_qrcode_status', { status: 'scaned_but_redirect', redirect_host: 'evil.example' })
  transport.respond('ilink/bot/get_qrcode_status', {
    status: 'confirmed',
    bot_token: 'tok-bad',
    ilink_bot_id: 'bot-bad',
    baseurl: 'https://evil.example',
    ilink_user_id: 'user-bad'
  })
  transport.respond('ilink/bot/get_bot_qrcode', { qrcode: 'qr-good' })
  transport.respond('ilink/bot/get_qrcode_status', { status: 'scaned_but_redirect', redirect_host: 'hk.ilinkai.weixin.qq.com' })
  transport.respond('ilink/bot/get_qrcode_status', {
    status: 'confirmed',
    bot_token: 'tok-good',
    ilink_bot_id: 'bot-good',
    baseurl: 'https://hk.ilinkai.weixin.qq.com',
    ilink_user_id: 'user-good'
  })
  transport.respond('ilink/bot/getupdates', { ret: 0, get_updates_buf: 'buf-1', msgs: [] })
  await adapter.start()
  await untilWechat(() => seen.states.includes('connected'), 'login after rejecting untrusted URLs')
  assert.equal(transport.bases.some((base) => base.includes('evil.example')), false)
  assert.ok(transport.bases.includes('https://hk.ilinkai.weixin.qq.com'))
  await adapter.stop()

  // Tampered im-channels.json on disk drops the untrusted session on load.
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-im-wechat-tamper-'))
  t.after(() => rmSync(userData, { recursive: true, force: true }))
  writeFileSync(path.join(userData, 'im-channels.json'), JSON.stringify({
    channels: [{
      id: 'wx-tampered',
      kind: 'wechat',
      enabled: false,
      binding: { workspaceId: 'ws-1', sessionId: 's-1' },
      wechat: {
        allowedChatIds: [],
        session: { accountId: 'b', botToken: 't', baseUrl: 'http://127.0.0.1:9999', userId: 'u', savedAt: 1 }
      }
    }]
  }))
  const tamperedService = new ImChannelService({
    userData,
    settings: { get: () => ({ workspaces: [{ id: 'ws-1', name: 'Project', path: 'C:/p' }] }) } as never,
    supervisor: Object.assign(new EventEmitter(), {
      sessionInfo: () => undefined,
      ensure: async () => ({ ok: true }),
      request: async () => ({}),
      stop: async () => {}
    }) as never,
    customInstructions: () => undefined,
    createAdapter: () => fakeAdapter()
  })
  await tamperedService.initialize()
  assert.equal(tamperedService.storedChannels()[0]?.wechat?.session, undefined)
  await tamperedService.dispose()
})

test('WeCom consumes each req_id once and falls back to proactive aibot_send_msg', async () => {
  const transports: FakeWecomTransport[] = []
  const adapter = createWecomAdapter(
    WECOM,
    { router: async () => {}, onState: () => {} },
    { createTransport: () => { const t = fakeWecomTransport(); transports.push(t); return t } }
  )
  await adapter.start()
  await settle()
  const socket = transports[0]!
  socket.fire(JSON.stringify({ cmd: '', errcode: 0, errmsg: 'ok' }))
  socket.fire(JSON.stringify({
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-once' },
    body: { msgid: 'wxm-once', msgtype: 'text', chattype: 'single', from: { userid: 'alice' }, text: { content: 'hi' } }
  }))
  await settle()

  await adapter.send('first reply', 'req-once')
  const first = JSON.parse(socket.sent.at(-1)!)
  assert.equal(first.cmd, 'aibot_respond_msg')
  assert.equal(first.headers.req_id, 'req-once')

  // Reusing the same req_id must not resend aibot_respond_msg; it uses proactive aibot_send_msg.
  await adapter.send('second reply', 'req-once')
  const second = JSON.parse(socket.sent.at(-1)!)
  assert.equal(second.cmd, 'aibot_send_msg')
  assert.equal(second.body.chatid, 'alice')
  assert.equal(second.body.markdown.content, 'second reply')

  await adapter.stop()
})

test('ImChannelService pushToBound passes target undefined and catches matchesBinding rejections', async (t) => {
  const adapter = fakeAdapter()
  const { instance, supervisor } = service(t, adapter)
  await instance.save(WECOM)
  await instance.initialize()
  ;(instance as unknown as { matchesBinding: () => Promise<boolean> }).matchesBinding = async () => true
  const sessionFile = 'C:/project/s-push.jsonl'

  // Inbound message supplies a one-time req_id; synchronous command reply uses it.
  await adapter.contexts.at(-1)!.router(WECOM.id, '/help', 'req-123')
  assert.equal(adapter.targets[0], 'req-123')

  // Later async run settlement pushes with target === undefined so WeCom uses aibot_send_msg.
  supervisor.emit('event', {
    ownerId: sessionFile,
    event: { type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Done!' }] }] }
  })
  supervisor.emit('event', { ownerId: sessionFile, event: { type: 'agent_settled', aborted: false } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(adapter.sent.at(-1), 'Done!')
  assert.equal(adapter.targets.at(-1), undefined)

  // A rejection in matchesBinding is caught and logged instead of becoming an unhandledRejection.
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))
  ;(instance as unknown as { matchesBinding: () => Promise<boolean> }).matchesBinding = async () => {
    throw new Error('simulated listing failure')
  }
  supervisor.emit('event', {
    ownerId: sessionFile,
    event: { type: 'extension_ui_request', id: 'u1', method: 'confirm', title: 'Proceed?' }
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(unhandled.length, 0)
  await instance.dispose()
})

test('persistWechatSession and wechatLogout serialize with concurrent saves without clobbering channels', async (t) => {
  const adapters = new Map<string, FakeAdapter>()
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-im-lock-'))
  t.after(() => rmSync(userData, { recursive: true, force: true }))
  const instance = new ImChannelService({
    userData,
    settings: { get: () => ({ workspaces: [{ id: 'ws-1', name: 'Project', path: 'C:/p' }] }) } as never,
    supervisor: Object.assign(new EventEmitter(), {
      sessionInfo: () => undefined,
      ensure: async () => ({ ok: true }),
      request: async () => ({}),
      stop: async () => {}
    }) as never,
    customInstructions: () => undefined,
    createAdapter: (channel, context) => {
      const adapter = fakeAdapter()
      adapter.contexts.push(context)
      adapters.set(channel.id, adapter)
      return adapter
    }
  })

  await instance.save({
    id: 'wx-lock',
    kind: 'wechat',
    enabled: true,
    binding: { workspaceId: 'ws-1', sessionId: 's-1' },
    wechat: { allowedChatIds: [] }
  })

  // Fire persistWechatSession concurrently with saving a second channel.
  const wxContext = adapters.get('wx-lock')!.contexts[0]!
  wxContext.persistWechatSession?.({
    accountId: 'bot-lock',
    botToken: 'tok-lock',
    baseUrl: 'https://ilinkai.weixin.qq.com',
    userId: 'user-lock',
    savedAt: 10
  })
  await instance.save(FEISHU)

  // Both the WeChat session and the concurrently saved Feishu channel survive.
  const idsAfterPersist = instance.storedChannels().map((channel) => channel.id).sort()
  assert.deepEqual(idsAfterPersist, ['channel-1', 'wx-lock'])
  assert.equal(instance.storedChannels().find((c) => c.id === 'wx-lock')?.wechat?.session?.botToken, 'tok-lock')

  // Fire wechatLogout concurrently with updating the Feishu channel; neither clobbers the other.
  await Promise.all([
    instance.wechatLogout('wx-lock'),
    instance.save({ ...FEISHU, feishu: { ...FEISHU.feishu!, allowedChatIds: ['oc_chat', 'oc_other'] } })
  ])
  assert.equal(instance.storedChannels().find((c) => c.id === 'wx-lock')?.wechat?.session, undefined)
  assert.deepEqual(
    instance.storedChannels().find((c) => c.id === 'channel-1')?.feishu?.allowedChatIds,
    ['oc_chat', 'oc_other']
  )
  await instance.dispose()
})

test('WeCom reconnect backoff removes settled waiters instead of leaking stopWaiters', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const transports: FakeWecomTransport[] = []
  const adapter = createWecomAdapter(
    WECOM,
    { router: async () => {}, onState: () => {} },
    { createTransport: () => { const tr = fakeWecomTransport(); transports.push(tr); return tr } }
  )
  await adapter.start()
  await settle()

  // Simulate multiple consecutive drop/reconnect cycles so waitInterruptible timers settle naturally.
  for (let i = 0; i < 4; i += 1) {
    transports[i]!.close()
    await settle()
    t.mock.timers.tick(60_000)
    await settle()
  }
  assert.equal(transports.length, 5)
  await adapter.stop()
  // Also pin the Set-based waiter cleanup directly so a regression cannot reintroduce array growth.
  const wecomSource = readFileSync(path.resolve('src/main/channels/wecom-core.ts'), 'utf8')
  assert.match(wecomSource, /stopWaiters\.delete\(wake\)/)
})
test('Feishu QR scan creates an app, persists its credentials, and connects with the returned domain', async (t) => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-im-feishu-qr-'))
  t.after(() => rmSync(userData, { recursive: true, force: true }))
  const supervisor = Object.assign(new EventEmitter(), {
    sessionInfo: () => ({ running: false, waitingForInput: false, cwd: 'C:/project', externalContext: false }),
    ensure: async () => ({ ok: true }),
    request: async () => ({}),
    stop: async () => {},
    respondUi: () => {}
  })
  const workspaces = [{ id: 'ws-1', name: 'Project', path: 'C:/project' }]
  let releaseRegistration!: (value: FeishuRegistrationResult) => void
  let registrationOptions: FeishuRegistrationOptions | undefined
  const wsConfigs: Array<{ appId: string; appSecret: string; domain?: string }> = []
  const instance = new ImChannelService({
    userData,
    settings: { get: () => ({ workspaces }), getRegisteredWorkspaces: () => workspaces } as never,
    supervisor: supervisor as never,
    customInstructions: () => undefined,
    createAdapter: (channel, context) => createFeishuAdapter(channel, context, {
      registerApp: (options) => {
        registrationOptions = options
        options.onQRCodeReady({ url: 'https://accounts.feishu.cn/oauth/v1/app/registration?qr=1', expireIn: 300 })
        return new Promise((resolve) => { releaseRegistration = resolve })
      },
      createClient: () => ({ sendText: async () => {}, sendCard: async () => {} }),
      createWsClient: (config) => {
        wsConfigs.push(config)
        return {
          async start(_onMessage, handlers) { handlers?.onReady() },
          close() {}
        }
      }
    })
  })

  const pending = await instance.save({
    id: '',
    kind: 'feishu',
    enabled: true,
    binding: { workspaceId: 'ws-1', sessionId: '' },
    feishu: { appId: '', appSecret: '', allowedChatIds: [] }
  })
  const id = pending[0]!.id
  await untilWechat(
    () => instance.status()[0]?.feishu?.qrDataUrl === 'https://accounts.feishu.cn/oauth/v1/app/registration?qr=1',
    'the Feishu QR code'
  )
  let status = instance.status()[0]!
  assert.equal(status.state, 'connecting')
  assert.equal(status.feishu?.login, 'scanning')
  assert.equal(status.feishu?.appId, '')
  assert.equal(status.feishu?.appSecretSet, false)
  assert.equal(registrationOptions?.createOnly, true)
  assert.deepEqual(registrationOptions?.addons?.events?.items?.tenant, ['im.message.receive_v1'])
  assert.ok(registrationOptions?.addons?.scopes?.tenant?.includes('im:message:send_as_bot'))
  assert.equal(JSON.stringify(status).includes('scan-secret'), false)

  releaseRegistration({
    client_id: 'cli_scan',
    client_secret: 'scan-secret',
    user_info: { tenant_brand: 'lark' }
  })
  await untilWechat(() => instance.status()[0]?.state === 'connected', 'the Feishu connection after the scan')
  status = instance.status()[0]!
  assert.equal(status.feishu?.login, 'online')
  assert.equal(status.feishu?.appId, 'cli_scan')
  assert.equal(status.feishu?.appSecretSet, true)
  assert.equal(status.feishu?.domain, 'lark')
  assert.equal(status.feishu?.qrDataUrl, undefined)
  assert.equal(JSON.stringify(instance.status()).includes('scan-secret'), false)
  const stored = instance.storedChannels()[0]!
  assert.equal(stored.feishu?.appSecret, 'scan-secret')
  assert.equal(stored.feishu?.domain, 'lark')
  assert.deepEqual(wsConfigs, [{ appId: 'cli_scan', appSecret: 'scan-secret', domain: 'lark' }])
  assert.equal((await instance.test(id)).ok, true)
  await instance.dispose()
})

test('Feishu QR creation replaces an expired code, reports a declined scan, and aborts on stop', async () => {
  const scanChannel: ImChannelConfig = {
    id: 'feishu-scan',
    kind: 'feishu',
    enabled: true,
    binding: { workspaceId: '', sessionId: '' },
    feishu: { appId: '', appSecret: '', allowedChatIds: [] }
  }
  const pending: Array<{
    resolve: (value: FeishuRegistrationResult) => void
    reject: (error: unknown) => void
  }> = []
  const logins: Array<{ login: string; qrDataUrl?: string }> = []
  const persisted: Array<{ appId: string; appSecret: string; domain?: string }> = []
  const adapter = createFeishuAdapter(
    scanChannel,
    {
      router: async () => {},
      onState: () => {},
      onFeishuLogin: (info) => logins.push(info),
      persistFeishuCredentials: (credentials) => { persisted.push(credentials); return true }
    },
    {
      createClient: () => ({ sendText: async () => {}, sendCard: async () => {} }),
      registerApp: (options) => new Promise((resolve, reject) => {
        pending.push({ resolve, reject })
        options.onQRCodeReady({ url: `qr-${pending.length}`, expireIn: 300 })
      }),
      createWsClient: () => ({
        async start(_onMessage, handlers) { handlers?.onReady() },
        close() {}
      })
    }
  )
  const running = adapter.start()
  await settle()
  assert.equal(pending.length, 1)
  pending[0]!.reject({ code: 'expired_token', description: 'Polling timed out' })
  await settle()
  assert.equal(pending.length, 2, 'an expired QR must mint a fresh code')
  assert.deepEqual(
    logins.flatMap((entry) => (entry.qrDataUrl ? [entry.qrDataUrl] : [])),
    ['qr-1', 'qr-2']
  )
  pending[1]!.resolve({ client_id: 'cli_two', client_secret: 'sec_two' })
  await running
  assert.equal(adapter.state().state, 'connected')
  assert.deepEqual(persisted, [{ appId: 'cli_two', appSecret: 'sec_two' }])
  assert.equal(logins.at(-1)?.login, 'online')
  assert.equal((await adapter.test()).ok, true)

  const declinedLogins: string[] = []
  const declined = createFeishuAdapter(
    scanChannel,
    {
      router: async () => {},
      onState: () => {},
      onFeishuLogin: (info) => declinedLogins.push(info.login)
    },
    {
      createClient: () => ({ sendText: async () => {}, sendCard: async () => {} }),
      createWsClient: () => ({ async start() {}, close() {} }),
      registerApp: () => Promise.reject({ code: 'access_denied', description: 'denied' })
    }
  )
  await assert.rejects(declined.start(), /cancelled on the phone/)
  assert.equal(declined.state().state, 'error')
  assert.equal(declinedLogins.at(-1), 'offline')
  assert.equal((await declined.test()).ok, false)

  let abortSignal: AbortSignal | undefined
  const stopped = createFeishuAdapter(
    scanChannel,
    { router: async () => {}, onState: () => {} },
    {
      createClient: () => ({ sendText: async () => {}, sendCard: async () => {} }),
      createWsClient: () => ({ async start() {}, close() {} }),
      registerApp: (options) => {
        abortSignal = options.signal
        options.onQRCodeReady({ url: 'qr-stop', expireIn: 300 })
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject({ code: 'abort', description: 'aborted' }))
        })
      }
    }
  )
  const waiting = stopped.start()
  await settle()
  await stopped.stop()
  await waiting
  assert.equal(abortSignal?.aborted, true)
  assert.equal(stopped.state().state, 'disabled')
})

test('Feishu channels without an app accept the scan-pending state and refresh by rebuilding the adapter', async (t) => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-im-feishu-refresh-'))
  t.after(() => rmSync(userData, { recursive: true, force: true }))
  const adapters: FakeAdapter[] = []
  const supervisor = Object.assign(new EventEmitter(), {
    sessionInfo: () => ({ running: false, waitingForInput: false, cwd: 'C:/project', externalContext: false }),
    ensure: async () => ({ ok: true }),
    request: async () => ({}),
    stop: async () => {},
    respondUi: () => {}
  })
  const workspaces = [{ id: 'ws-1', name: 'Project', path: 'C:/project' }]
  const instance = new ImChannelService({
    userData,
    settings: { get: () => ({ workspaces }), getRegisteredWorkspaces: () => workspaces } as never,
    supervisor: supervisor as never,
    customInstructions: () => undefined,
    createAdapter: (channel, context) => {
      const adapter = fakeAdapter()
      adapter.contexts.push(context)
      adapter.reconfigure = (next) => Boolean(next.feishu)
      adapters.push(adapter)
      return adapter
    }
  })
  const scanBase: ImChannelConfig = {
    id: '',
    kind: 'feishu',
    enabled: true,
    binding: { workspaceId: 'ws-1', sessionId: '' },
    feishu: { appId: '', appSecret: '', allowedChatIds: [] }
  }
  await assert.rejects(
    instance.save({ ...scanBase, feishu: { appId: 'cli_only', appSecret: '', allowedChatIds: [] } }),
    /App Secret/
  )
  await assert.rejects(
    instance.save({ ...scanBase, feishu: { appId: '', appSecret: 'secret_only', allowedChatIds: [] } }),
    /App ID/
  )
  const saved = await instance.save(scanBase)
  const id = saved[0]!.id
  assert.equal(saved[0]!.feishu?.login, 'scanning')
  assert.equal(saved[0]!.feishu?.appId, '')
  assert.equal(saved[0]!.feishu?.appSecretSet, false)
  await settle()
  assert.equal(adapters.length, 1)
  assert.equal(adapters[0]!.started, true)

  const refreshed = await instance.feishuRefreshQr(id)
  assert.equal(adapters[0]!.stopped, true)
  assert.equal(adapters.length, 2)
  assert.equal(adapters[1]!.started, true)
  assert.equal(refreshed[0]!.feishu?.login, 'scanning')

  const persist = adapters[1]!.contexts[0]!.persistFeishuCredentials!
  assert.equal(await persist({ appId: 'cli_scanned', appSecret: 'scan-secret', domain: 'lark' }), true)
  let status = instance.status()[0]!
  assert.equal(status.feishu?.login, 'online')
  assert.equal(status.feishu?.appId, 'cli_scanned')
  assert.equal(status.feishu?.domain, 'lark')
  assert.equal(await persist({ appId: 'cli_other', appSecret: 'other' }), false, 'a bound channel is not overwritten')
  assert.equal(instance.storedChannels()[0]!.feishu?.appId, 'cli_scanned')

  const stored = instance.storedChannels()[0]!
  const updated = await instance.save({
    id,
    kind: 'feishu',
    enabled: true,
    binding: stored.binding,
    feishu: { appId: 'cli_scanned', appSecret: '', allowedChatIds: ['oc_1'] }
  })
  assert.equal(updated[0]!.feishu?.domain, 'lark', 'an allowlist save keeps the platform brand')
  assert.equal(instance.storedChannels()[0]!.feishu?.appSecret, 'scan-secret')

  await instance.feishuRefreshQr(id)
  assert.equal(adapters[1]!.stopped, false, 'a bound channel is not restarted by refresh')
  assert.equal(adapters.length, 2)
  status = instance.status()[0]!
  assert.equal(status.feishu?.login, 'online')
  await instance.dispose()
})

test('Feishu reconfigure clears disallowed lastChatId and send enforces allowedChatIds', async () => {
  let handler: ((data: unknown) => void) | undefined
  const sent: Array<{ chatId: string; text: string }> = []
  const adapter = createFeishuAdapter(
    { ...FEISHU, feishu: { ...FEISHU.feishu!, allowedChatIds: ['oc_a', 'oc_b'] } },
    { router: async () => {}, onState: () => {} },
    {
      createClient: () => ({
        sendText: async (chatId, text) => { sent.push({ chatId, text }) },
        sendCard: async (chatId, text) => { sent.push({ chatId, text }) }
      }),
      createWsClient: () => ({
        async start(onMessage, handlers) {
          handler = onMessage
          handlers?.onReady()
        },
        close() {}
      })
    }
  )
  await adapter.start()
  // oc_a speaks last, setting lastChatId = 'oc_a'.
  handler?.({
    message: { message_id: 'm_a', message_type: 'text', chat_id: 'oc_a', content: JSON.stringify({ text: 'hi' }) }
  })
  await settle()

  // Revoke oc_a live via reconfigure -> only oc_b remains allowed.
  assert.equal(
    adapter.reconfigure!({ ...FEISHU, feishu: { ...FEISHU.feishu!, allowedChatIds: ['oc_b'] } }),
    true
  )

  // Proactive push (target = undefined) must NOT go to revoked oc_a; it falls back to allowed oc_b.
  await adapter.send('proactive update')
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.chatId, 'oc_b')

  // Explicit target to revoked oc_a must also be refused.
  await adapter.send('blocked reply', 'oc_a')
  assert.equal(sent.length, 1, 'revoked explicit target must not receive outbound messages')
  await adapter.stop()
})

test('WeChat reconfigure clears disallowed lastFrom and contextTokens and send enforces allowedChatIds', async () => {
  const transport = new ScriptedWechatTransport()
  const { context, seen } = wechatContext()
  const liveSession: WechatBotSession = {
    accountId: 'bot-allow',
    botToken: 'tok-allow',
    baseUrl: 'https://ilinkai.weixin.qq.com',
    userId: 'u-bot',
    savedAt: 1
  }
  const channel: ImChannelConfig = {
    id: 'wx-allow-live',
    kind: 'wechat',
    enabled: true,
    binding: { workspaceId: 'ws-1', sessionId: 's-1' },
    wechat: { allowedChatIds: ['user-a', 'user-b'], session: liveSession }
  }
  const adapter = createWechatAdapter(channel, context, {
    createTransport: () => transport,
    clientVersion: '9.9.9',
    sleep: async () => {}
  })
  transport.respond('ilink/bot/getupdates', {
    ret: 0,
    get_updates_buf: 'buf-1',
    msgs: [{
      message_type: 1,
      from_user_id: 'user-a',
      msg_id: 'msg-a',
      context_token: 'ctx-a',
      item_list: [{ type: 1, text_item: { text: 'hello' } }]
    }]
  })
  await adapter.start()
  await untilWechat(() => seen.routed.length === 1, 'user-a message routed')

  // Live-revoke user-a; only user-b remains allowed.
  assert.equal(
    adapter.reconfigure!({ ...channel, wechat: { allowedChatIds: ['user-b'], session: liveSession } }),
    true
  )

  // Proactive push (target = undefined) must NOT deliver to revoked user-a.
  await assert.rejects(() => adapter.send('private update'), /No WeChat chat/)
  // Explicit send to revoked user-a must also be blocked.
  await assert.rejects(() => adapter.send('blocked', 'user-a'), /not in the allowed list/)
  assert.equal(transport.calls.filter((c) => c.endpoint === 'ilink/bot/sendmessage').length, 0)

  // If user-a is re-allowed later, its pruned context_token must NOT be replayed.
  assert.equal(
    adapter.reconfigure!({ ...channel, wechat: { allowedChatIds: ['user-a', 'user-b'], session: liveSession } }),
    true
  )
  transport.respond('ilink/bot/sendmessage', { ret: 0 })
  await adapter.send('re-allowed', 'user-a')
  const sent = transport.calls.filter((c) => c.endpoint === 'ilink/bot/sendmessage').at(-1)!
  assert.equal((sent.body as { msg: { context_token?: string } }).msg.context_token, undefined)
  await adapter.stop()
})

test('WeCom handshake timeout closes stalled socket, unwinds into retry, and resets state to connecting', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const transports: FakeWecomTransport[] = []
  const states: string[] = []
  const adapter = createWecomAdapter(
    WECOM,
    { router: async () => {}, onState: (state) => states.push(state) },
    { createTransport: () => { const tr = fakeWecomTransport(); transports.push(tr); return tr } }
  )
  await adapter.start()
  await settle()
  assert.equal(transports.length, 1)

  // 1st attempt stalls with no subscribe reply -> 20s settleTimer fires, closes transport, enters error.
  t.mock.timers.tick(20_000)
  await settle()
  assert.equal(transports[0]!.closed, true, 'settleTimer must close stalled transport')
  assert.equal(adapter.state().state, 'error')

  // After 5s backoff, retry opens 2nd socket and resets state to connecting.
  t.mock.timers.tick(5_000)
  await settle()
  assert.equal(transports.length, 2, 'adapter must reconnect after handshake timeout')
  assert.equal(adapter.state().state, 'connecting', 'retry must reset state to connecting')

  // 2nd attempt ALSO stalls -> settleTimer must fire again (not be skipped by stale error state).
  t.mock.timers.tick(20_000)
  await settle()
  assert.equal(transports[1]!.closed, true, 'second stalled handshake must also time out and close')
  assert.equal(adapter.state().state, 'error')

  // After 10s backoff, 3rd attempt succeeds.
  t.mock.timers.tick(10_000)
  await settle()
  assert.equal(transports.length, 3)
  assert.equal(adapter.state().state, 'connecting')
  transports[2]!.fire(JSON.stringify({ cmd: '', errcode: 0, errmsg: 'ok' }))
  assert.equal(adapter.state().state, 'connected')
  await adapter.stop()
})
