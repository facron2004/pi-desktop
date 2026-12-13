import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  ImChannelService,
  type ChannelAdapter,
  type ChannelAdapterContext
} from '../src/main/channels/im-channel-service'
import { createFeishuAdapter } from '../src/main/channels/feishu-core'
import { createChannelAdapter } from '../src/main/channels/adapters'
import { buildWechatAdapter, formatListenError, WECHAT_HTTP_LIMITS } from '../src/main/channels/wechat'
import { parseMultipartTextFields } from '../src/main/channels/multipart'
import type { ImChannelConfig } from '../src/shared/types'

const FEISHU: ImChannelConfig = {
  id: 'channel-1',
  kind: 'feishu',
  enabled: true,
  binding: { workspaceId: 'ws-1', sessionId: 'session-1' },
  feishu: { appId: 'cli_app', appSecret: 'very-secret', allowedChatIds: ['oc_chat'] }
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
  await assert.rejects(instance.save({ ...FEISHU, kind: 'other' }), /Only feishu and wechat/)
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
      createClient: () => ({ sendText: async () => {} }),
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
      createClient: () => ({ sendText: async () => {} }),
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

test('multipart parser enforces MAX_FIELDS, skips files, and uses a null-prototype map', () => {
  const boundary = '----piBoundary'
  const part = (name: string, value: string, filename?: string) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${filename ? `; filename="${filename}"` : ''}\r\n\r\n${value}\r\n`
  const okBody = Buffer.from(`${part('type', 'text')}${part('file', 'binary', 'a.png')}--${boundary}--\r\n`)
  const parsed = parseMultipartTextFields(`multipart/form-data; boundary=${boundary}`, okBody)
  assert.equal(Object.getPrototypeOf(parsed), null)
  assert.equal(parsed.type, 'text')
  assert.equal(parsed.file, undefined)

  let tooMany = ''
  for (let i = 0; i < 21; i += 1) tooMany += part(`f${i}`, 'v')
  tooMany += `--${boundary}--\r\n`
  assert.throws(
    () => parseMultipartTextFields(`multipart/form-data; boundary=${boundary}`, Buffer.from(tooMany)),
    /field limit/
  )
})

test('WeChat adapter uses redirect:error, timeout signal, bounded reads, and scrubs bridge tokens from errors', async () => {
  assert.equal(WECHAT_HTTP_LIMITS.maxConnections, 64)
  assert.ok(WECHAT_HTTP_LIMITS.headersTimeoutMs > 0 && WECHAT_HTTP_LIMITS.requestTimeoutMs > 0)
  const seenInit: RequestInit[] = []
  const token = 'secret-bridge-token-999'
  const channel: ImChannelConfig = {
    id: 'wx-1',
    kind: 'wechat',
    enabled: true,
    binding: { workspaceId: 'ws-1', sessionId: 's-1' },
    wechat: {
      bridgeUrl: 'http://127.0.0.1:3001',
      bridgeToken: token,
      listenPort: 19876,
      receiveToken: 'recv-token',
      sendTo: 'Alice',
      sendToIsRoom: false
    }
  }
  const adapter = buildWechatAdapter(
    channel,
    { router: async () => {}, onState: () => {}, onBridgeHealth: () => {} },
    {
      fetcher: async (url, init) => {
        seenInit.push(init ?? {})
        throw new Error(`connect ECONNREFUSED ${String(url)}`)
      }
    }
  )
  const probed = await adapter.test()
  assert.equal(probed.ok, false)
  assert.equal(probed.error?.includes(token), false, 'bridgeToken must never leak into test errors')
  assert.equal(seenInit[0]?.redirect, 'error')
  assert.ok(seenInit[0]?.signal)

  await assert.rejects(
    () => adapter.send('hi'),
    (error: Error) => !error.message.includes(token)
  )
  assert.equal(seenInit[1]?.redirect, 'error')
  assert.ok(seenInit[1]?.signal)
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
        createClient: () => ({ sendText: async () => {} }),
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
      createClient: () => ({ sendText: async () => {} }),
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

test('WeChat channels reject duplicate enabled listen ports and translate raw bind errnos', async (t) => {
  const adapter = fakeAdapter()
  const { instance } = service(t, adapter)
  const wechatBase: ImChannelConfig = {
    id: 'wx-1',
    kind: 'wechat',
    enabled: true,
    binding: { workspaceId: 'ws-1', sessionId: 's-1' },
    wechat: {
      bridgeUrl: 'http://127.0.0.1:3001',
      bridgeToken: 'bridge-secret',
      listenPort: 8740,
      receiveToken: 'recv-1',
      sendTo: '',
      sendToIsRoom: false
    }
  }
  await instance.save(wechatBase)

  await assert.rejects(
    () => instance.save({
      ...wechatBase,
      id: 'wx-2',
      wechat: { ...wechatBase.wechat!, listenPort: 8740, receiveToken: 'recv-2' }
    }),
    /Listen port 8740 is already used by another enabled WeChat channel/
  )

  // Updating the same channel on its own port succeeds, and a disabled channel may keep the default port.
  await instance.save({ ...wechatBase, wechat: { ...wechatBase.wechat!, sendTo: 'Alice' } })
  await instance.save({
    ...wechatBase,
    id: 'wx-disabled',
    enabled: false,
    wechat: { ...wechatBase.wechat!, listenPort: 8740, receiveToken: 'recv-3' }
  })
  // Enabling a second channel on a distinct port succeeds.
  await instance.save({
    ...wechatBase,
    id: 'wx-2',
    enabled: true,
    wechat: { ...wechatBase.wechat!, listenPort: 8741, receiveToken: 'recv-2' }
  })

  const makeErrno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`listen ${code}`), { code })
  assert.match(formatListenError(makeErrno('EADDRINUSE'), 8740).message, /8740.*already in use/i)
  assert.match(formatListenError(makeErrno('EACCES'), 80).message, /Permission denied.*80.*1024/i)
  assert.match(formatListenError(makeErrno('EADDRNOTAVAIL'), 8740).message, /8740.*could not bind/i)
  await instance.dispose()
})
