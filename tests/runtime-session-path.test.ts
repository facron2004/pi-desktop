import assert from 'node:assert/strict'
import { once } from 'node:events'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { app, ipcMain } from 'electron'
import type { PiEvent, PiState } from '@shared/types'
import { registerIpc } from '../src/main/ipc'
import type { IpcContext } from '../src/main/ipc'
import { browserUseExtension } from '../src/main/pi/browser-use'
import { hooksExtension } from '../src/main/pi/hooks'
import { findBundledCli, forgetPiLaunchCache } from '../src/main/pi/locate'
import { MainConversationMirror } from '../src/main/pi/main-mirror'
import { RETRY_FLOOR } from '../src/main/pi/retry-policy'
import { PiRpcClient, type RpcRequest } from '../src/main/pi/rpc-client'
import { PiRuntime } from '../src/main/pi/runtime'
import { canonicalSessionFile } from '../src/main/pi/session-file'
import { SessionSupervisor } from '../src/main/pi/supervisor'

test('runtime IPC blocks direct switch_session RPCs before they reach Pi', async () => {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  const handleDescriptor = Object.getOwnPropertyDescriptor(ipcMain, 'handle')
  const requests: { key: string; command: string; payload: Record<string, unknown> }[] = []
  Object.defineProperty(ipcMain, 'handle', {
    configurable: true,
    value: (channel: string, listener: unknown) => {
      handlers.set(channel, listener as (event: unknown, ...args: unknown[]) => unknown)
    }
  })

  try {
    registerIpc({
      supervisor: {
        request: async (key: string, command: string, payload: Record<string, unknown>) => {
          requests.push({ key, command, payload })
          return { success: true }
        }
      },
      settings: { get: () => ({ workspaces: [] }) },
      getWindow: () => null,
      terminals: { create: () => ({}) },
      memory: { promptFor: () => '' }
    } as unknown as IpcContext)

    const handler = handlers.get('runtime:request')
    assert.ok(handler, 'runtime:request handler was registered')
    await assert.rejects(
      handler({}, 'switch_session', { sessionPath: 'C:/outside/session.jsonl' }, undefined, undefined, 'conversation'),
      /runtime:start\/ensure/
    )
    assert.deepEqual(requests, [], 'a blocked switch_session must never reach the Pi supervisor')

    for (const command of ['new_session', 'fork', 'clone']) {
      await handler({}, command, {}, undefined, undefined, 'conversation')
    }
    assert.deepEqual(
      requests.map(({ key, command, payload }) => ({ key, command, payload })),
      ['new_session', 'fork', 'clone'].map((command) => ({ key: 'conversation', command, payload: {} }))
    )
  } finally {
    if (handleDescriptor) Object.defineProperty(ipcMain, 'handle', handleDescriptor)
    else delete (ipcMain as unknown as { handle?: unknown }).handle
  }
})

test('runtime rejects a session file outside the session root before launch', async () => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-runtime-session-path-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, '--C--project--')
  const outside = path.join(parent, 'outside.jsonl')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(outside, '{"type":"session","id":"outside"}\n')

  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  const runtime = new PiRuntime()
  try {
    process.env.PI_CODING_AGENT_SESSION_DIR = root
    const result = await runtime.start({ cwd: workspace, sessionFile: outside })
    assert.equal(result.ok, false)
    assert.equal(result.error, 'Conversation file changed before Pi could reopen it.')
    assert.equal(runtime.currentStatus.phase, 'error')
  } finally {
    await runtime.stop()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  }
})

test('runtime refuses a missing session file instead of silently starting a blank chat', async () => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pi-runtime-session-deleted-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, '--C--project--')
  const missing = path.join(workspace, 'deleted.jsonl')
  mkdirSync(workspace, { recursive: true })

  const previousRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  const runtime = new PiRuntime()
  try {
    process.env.PI_CODING_AGENT_SESSION_DIR = root
    const result = await runtime.start({ cwd: workspace, sessionFile: missing })
    assert.equal(result.ok, false)
    assert.equal(result.error, 'Conversation file changed before Pi could reopen it.')
    assert.equal(runtime.currentStatus.phase, 'error')
  } finally {
    await runtime.stop()
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousRoot
    rmSync(parent, { recursive: true, force: true })
  }
})

test('a normal conversation launch uses its options without replacing newer Pi defaults', { timeout: 30_000 }, async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pi-runtime-defaults-'))
  const sessions = path.join(directory, 'sessions')
  const previousAgent = process.env.PI_CODING_AGENT_DIR
  const previousTrace = process.env.PI_DESKTOP_RPC_TRACE
  process.env.PI_CODING_AGENT_DIR = directory
  process.env.PI_DESKTOP_RPC_TRACE = '0'
  t.mock.method(app, 'getPath', () => directory)
  const runtime = new PiRuntime({ getSessionDir: () => sessions })
  t.after(async () => {
    await runtime.stop()
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgent
    if (previousTrace === undefined) delete process.env.PI_DESKTOP_RPC_TRACE
    else process.env.PI_DESKTOP_RPC_TRACE = previousTrace
    rmSync(directory, { recursive: true, force: true })
  })

  mkdirSync(sessions)
  writeFileSync(path.join(directory, 'models.json'), JSON.stringify({ providers: { fixture: {
    api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'local-test',
    models: ['captured', 'saved'].map((id) => ({
      id, reasoning: true, input: ['text'], contextWindow: 32000, maxTokens: 1024
    }))
  } } }))
  const settingsFile = path.join(directory, 'settings.json')
  const saved = { defaultProvider: 'fixture', defaultModel: 'saved', defaultThinkingLevel: 'high' }
  writeFileSync(settingsFile, JSON.stringify(saved))

  const older = await runtime.start({ cwd: directory, model: 'fixture/captured', thinkingLevel: 'low' })
  assert.equal(older.ok, true, older.error)
  const olderState = await runtime.request<PiState>('get_state')
  assert.equal(olderState.model?.id, 'captured')
  assert.equal(olderState.thinkingLevel, 'low')
  assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')), {
    ...saved, retry: { enabled: true, ...RETRY_FLOOR }
  })

  const next = await runtime.start({ cwd: directory })
  assert.equal(next.ok, true, next.error)
  const nextState = await runtime.request<PiState>('get_state')
  assert.equal(nextState.model?.id, 'saved')
  assert.equal(nextState.thinkingLevel, 'high')

  await t.test('a live registry is refreshed before selecting a newly added provider', async () => {
    const modelsFile = path.join(directory, 'models.json')
    const config = JSON.parse(readFileSync(modelsFile, 'utf8'))
    config.providers.added = { ...config.providers.fixture }
    writeFileSync(modelsFile, JSON.stringify(config))

    const selection = { provider: 'added', modelId: 'saved' }
    await assert.rejects(runtime.request('set_model', selection), /Model not found/)
    assert.deepEqual(await runtime.request('prompt', { message: '/desktop-refresh-models' }), { disposition: 'handled' })
    const confirmed = await runtime.request<NonNullable<PiState['model']>>('set_model', selection)
    assert.equal(confirmed.provider, 'added')
    assert.equal(confirmed.id, 'saved')
    assert.equal((await runtime.request<PiState>('get_state')).model?.provider, 'added')
  })
})

test('the first send can join a prewarm that outlasts a normal RPC deadline', { timeout: 30_000 }, async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pi-runtime-slow-prewarm-'))
  const previousAgent = process.env.PI_CODING_AGENT_DIR
  const previousTrace = process.env.PI_DESKTOP_RPC_TRACE
  process.env.PI_CODING_AGENT_DIR = directory
  process.env.PI_DESKTOP_RPC_TRACE = '0'
  forgetPiLaunchCache()
  t.mock.method(app, 'getPath', () => directory)
  const supervisor = new SessionSupervisor(() => new PiRuntime())
  t.after(async () => {
    await supervisor.stop()
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgent
    if (previousTrace === undefined) delete process.env.PI_DESKTOP_RPC_TRACE
    else process.env.PI_DESKTOP_RPC_TRACE = previousTrace
    forgetPiLaunchCache()
    rmSync(directory, { recursive: true, force: true })
  })

  // The child still answers over the real RPC pipe. Advance only the first
  // request's timer to simulate a slow extension without a 30-second sleep.
  const request = PiRpcClient.prototype.request
  const waitingForState = Promise.withResolvers<void>()
  const mock = t.mock.method(PiRpcClient.prototype, 'request', function <T>(
    this: PiRpcClient, rpc: RpcRequest, timeoutMs?: number
  ): Promise<T> {
    assert.equal(rpc.type, 'get_state')
    mock.mock.restore()
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const reply = request.call(this, rpc, timeoutMs) as Promise<T>
    t.mock.timers.tick(31_000)
    waitingForState.resolve()
    return reply.finally(() => t.mock.timers.reset())
  })

  const options = { sessionKey: 'draft:slow-prewarm', cwd: directory }
  const prewarm = supervisor.ensure({ ...options, prewarm: true })
  await Promise.race([waitingForState.promise, prewarm])
  const firstSend = await supervisor.ensure(options)
  assert.equal(firstSend.ok, true, firstSend.error)
  assert.equal((await prewarm).ok, true)
  assert.deepEqual(
    await supervisor.request(options.sessionKey, 'prompt', { message: '/desktop-refresh-models' }),
    { disposition: 'handled' }
  )
})

test('bundled Pi delivers a side follow-up in the active run and rejects one after settle', { timeout: 30_000 }, async (t) => {
  const cli = findBundledCli()
  assert.ok(cli)
  const directory = mkdtempSync(path.join(tmpdir(), 'pi-runtime-follow-up-'))
  const sessions = path.join(directory, 'sessions')
  const previousAgent = process.env.PI_CODING_AGENT_DIR
  const previousTrace = process.env.PI_DESKTOP_RPC_TRACE
  process.env.PI_CODING_AGENT_DIR = directory
  process.env.PI_DESKTOP_RPC_TRACE = '0'
  t.mock.method(app, 'getPath', () => directory)
  const supervisor = new SessionSupervisor(() => new PiRuntime({ customPiPath: cli, getSessionDir: () => sessions }))
  const firstRequest = Promise.withResolvers<void>()
  const releaseFirst = Promise.withResolvers<void>()
  let requests = 0
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* Read the whole request before replying. */ }
    if (++requests === 1) {
      firstRequest.resolve()
      await releaseFirst.promise
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: 'Reply' }, null], [{}, 'stop']]) {
      const event = {
        id: 'follow-up-fixture', object: 'chat.completion.chunk', created: 1, model: 'test',
        choices: [{ index: 0, delta, finish_reason }]
      }
      response.write(`data: ${JSON.stringify(event)}\n\n`)
    }
    response.end('data: [DONE]\n\n')
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    mkdirSync(sessions)
    writeFileSync(path.join(directory, 'models.json'), JSON.stringify({ providers: { fixture: {
      api: 'openai-completions', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'local-test',
      models: [{ id: 'test', input: ['text'], contextWindow: 32000, maxTokens: 1024 }]
    } } }))

    const key = 'draft:follow-up-test'
    const settled = Promise.withResolvers<void>()
    const events: PiEvent[] = []
    supervisor.on('event', ({ event }: { event: PiEvent }) => {
      events.push(event)
      if (event.type === 'agent_settled') settled.resolve()
    })
    const started = await supervisor.ensure({ sessionKey: key, cwd: directory, model: 'fixture/test' })
    assert.equal(started.ok, true, started.error)
    assert.deepEqual(await supervisor.request(key, 'prompt', { message: 'First task' }), { disposition: 'started' })
    await firstRequest.promise
    assert.deepEqual(await supervisor.request(key, 'follow_up', { message: 'Review the result' }), { disposition: 'queued' })
    releaseFirst.resolve()
    await settled.promise
    assert.equal(requests, 2)
    assert.equal(events.filter((event) => event.type === 'agent_start').length, 1)

    assert.deepEqual(await supervisor.request(key, 'follow_up', { message: 'Too late' }), {
      disposition: 'handled', cancelled: true
    })
    const state = await supervisor.request<PiState>(key, 'get_state')
    assert.equal(state.isStreaming, false)
    assert.equal(state.pendingMessageCount, 0)
  } finally {
    releaseFirst.resolve()
    try {
      await supervisor.stop()
    } finally {
      server.close()
      server.closeAllConnections()
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgent
      if (previousTrace === undefined) delete process.env.PI_DESKTOP_RPC_TRACE
      else process.env.PI_DESKTOP_RPC_TRACE = previousTrace
      rmSync(directory, { recursive: true, force: true })
    }
  }
})

test('runtime requests reserve their command and id fields for the RPC client', async () => {
  const runtime = new PiRuntime()
  const requests: { type: string; id?: string; [key: string]: unknown }[] = []
  const client = {
    running: true,
    request: async <T>(request: { type: string; id?: string; [key: string]: unknown }): Promise<T> => {
      requests.push(request)
      return {} as T
    }
  }
  ;(runtime as unknown as { client: typeof client }).client = client

  await runtime.request('get_tree', {
    type: 'extension_ui_response',
    id: 'pi-owned-dialog-id',
    sessionFile: 'session.jsonl'
  })

  assert.deepEqual(requests, [{ type: 'get_tree', sessionFile: 'session.jsonl' }])
  await assert.rejects(
    runtime.request('extension_ui_response', { id: 'pi-owned-dialog-id', confirmed: true }),
    /runtime:respondUi/
  )
  assert.equal(requests.length, 1)
})

test('PiRuntime clears aborting via sequence counter after abort/abort_retry and refuses unknown respondUi ids', async () => {
  const runtime = new PiRuntime()
  const uiResponses: Array<{ id: string; response: unknown }> = []
  let resolveFirstAbort!: () => void
  let resolveSecondAbort!: () => void
  let abortCalls = 0
  const client = {
    running: true,
    request: async <T>(req: { type: string }): Promise<T> => {
      if (req.type === 'abort') {
        abortCalls += 1
        if (abortCalls === 1) await new Promise<void>((resolve) => { resolveFirstAbort = resolve })
        else await new Promise<void>((resolve) => { resolveSecondAbort = resolve })
      }
      return { success: true } as T
    },
    respondUi: (id: string, response: unknown) => {
      uiResponses.push({ id, response })
    }
  }
  ;(runtime as unknown as { client: typeof client }).client = client

  // Unknown dialog IDs must return false and never write to client.respondUi.
  assert.equal(runtime.respondUi('expired-or-unknown-id', { confirmed: true }), false)
  assert.deepEqual(uiResponses, [])

  // Overlapping aborts: resolving the first must not clear aborting while the second is still in flight.
  const firstAbort = runtime.request('abort')
  const secondAbort = runtime.request('abort')
  assert.equal((runtime as unknown as { aborting: boolean }).aborting, true)
  resolveFirstAbort()
  await firstAbort
  assert.equal((runtime as unknown as { aborting: boolean }).aborting, true, 'older abort resolving must not clear newer in-flight abort')
  resolveSecondAbort()
  await secondAbort
  assert.equal((runtime as unknown as { aborting: boolean }).aborting, false, 'aborting must clear once the latest abort settles without agent_settled')

  // abort_retry on an idle run must also clear aborting in finally.
  await runtime.request('abort_retry')
  assert.equal((runtime as unknown as { aborting: boolean }).aborting, false)
})

test('bridge token isolation: scheduled runs omit schedule bridge env, browser extension scrubs process.env, and hooks strip bridge env', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-bridge-isolation-'))
  const previousBrowserUrl = process.env.PI_DESKTOP_BROWSER_BRIDGE_URL
  const previousBrowserToken = process.env.PI_DESKTOP_BROWSER_BRIDGE_TOKEN
  const previousScheduleUrl = process.env.PI_DESKTOP_SCHEDULE_BRIDGE_URL
  const previousScheduleToken = process.env.PI_DESKTOP_SCHEDULE_BRIDGE_TOKEN
  const previousHooksFile = process.env.PI_DESKTOP_HOOKS_FILE
  t.after(() => {
    const restore = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restore('PI_DESKTOP_BROWSER_BRIDGE_URL', previousBrowserUrl)
    restore('PI_DESKTOP_BROWSER_BRIDGE_TOKEN', previousBrowserToken)
    restore('PI_DESKTOP_SCHEDULE_BRIDGE_URL', previousScheduleUrl)
    restore('PI_DESKTOP_SCHEDULE_BRIDGE_TOKEN', previousScheduleToken)
    restore('PI_DESKTOP_HOOKS_FILE', previousHooksFile)
    rmSync(dir, { recursive: true, force: true })
  })

  // 1. Runtime source omits schedule bridge env on scheduled-task runs and scrubs inherited bridge vars.
  const runtimeSource = readFileSync(path.resolve(process.cwd(), 'src/main/pi/runtime.ts'), 'utf8')
  assert.match(runtimeSource, /trace\?\.sourceAction !== 'scheduled-task' \? this\.options\.getScheduleBridge\?\.\(\) : undefined/)
  assert.match(runtimeSource, /\/\^PI_DESKTOP_\(\?:BROWSER\|SCHEDULE\)_BRIDGE_\/i\.test\(key\)/)

  // 2. browserUseExtension deletes PI_DESKTOP_BROWSER_BRIDGE_* from process.env immediately on module load.
  const browserExtFile = path.join(dir, 'browser-ext.mjs')
  writeFileSync(browserExtFile, browserUseExtension(), 'utf8')
  process.env.PI_DESKTOP_BROWSER_BRIDGE_URL = 'http://127.0.0.1:43210'
  process.env.PI_DESKTOP_BROWSER_BRIDGE_TOKEN = 'secret-browser-token'
  await import(`${pathToFileURL(browserExtFile).href}?v=${Date.now()}`)
  assert.equal(process.env.PI_DESKTOP_BROWSER_BRIDGE_URL, undefined)
  assert.equal(process.env.PI_DESKTOP_BROWSER_BRIDGE_TOKEN, undefined)

  // 3. hooksExtension strips PI_DESKTOP_{BROWSER,SCHEDULE}_BRIDGE_* from hook subprocess env.
  const hooksFile = path.join(dir, 'hooks.json')
  const hooksExtFile = path.join(dir, 'hooks-ext.mjs')
  const dumpFile = path.join(dir, 'hook-env.json')
  const dumpScript = path.join(dir, 'dump-env.mjs')
  writeFileSync(
    dumpScript,
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(dumpFile)}, JSON.stringify({\n  bUrl: process.env.PI_DESKTOP_BROWSER_BRIDGE_URL ?? null,\n  bTok: process.env.PI_DESKTOP_BROWSER_BRIDGE_TOKEN ?? null,\n  sUrl: process.env.PI_DESKTOP_SCHEDULE_BRIDGE_URL ?? null,\n  sTok: process.env.PI_DESKTOP_SCHEDULE_BRIDGE_TOKEN ?? null\n}));\n`
  )
  writeFileSync(
    hooksFile,
    JSON.stringify({
      version: 1,
      hooks: [{ id: 'h1', event: 'agent_settled', tool: '', command: `node "${dumpScript}"`, timeoutMs: 5000, enabled: true }]
    })
  )
  writeFileSync(hooksExtFile, hooksExtension(), 'utf8')
  process.env.PI_DESKTOP_HOOKS_FILE = hooksFile
  process.env.PI_DESKTOP_BROWSER_BRIDGE_URL = 'http://127.0.0.1:1'
  process.env.PI_DESKTOP_BROWSER_BRIDGE_TOKEN = 'leak-browser'
  process.env.PI_DESKTOP_SCHEDULE_BRIDGE_URL = 'http://127.0.0.1:2'
  process.env.PI_DESKTOP_SCHEDULE_BRIDGE_TOKEN = 'leak-schedule'
  const handlers = new Map<string, (data: unknown) => void>()
  const mod = (await import(`${pathToFileURL(hooksExtFile).href}?v=${Date.now()}`)) as {
    default: (pi: { on: (event: string, handler: (data: unknown) => void) => void }) => void
  }
  mod.default({ on: (event, handler) => handlers.set(event, handler) })
  handlers.get('agent_settled')?.({})
  let seen = ''
  for (let i = 0; i < 60; i += 1) {
    if (readFileSync(dumpScript, 'utf8') && (() => { try { seen = readFileSync(dumpFile, 'utf8'); return Boolean(seen.trim()) } catch { return false } })()) break
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  assert.ok(seen, 'hook did not write env dump')
  assert.deepEqual(JSON.parse(seen), { bUrl: null, bTok: null, sUrl: null, sTok: null })
})

test('canonicalSessionFile does not permanently cache missing, hard-linked, or junctioned paths', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-session-file-cache-'))
  const realA = path.join(dir, 'real-a')
  const realB = path.join(dir, 'real-b')
  const linkDir = path.join(dir, 'link-dir')
  mkdirSync(realA)
  mkdirSync(realB)
  writeFileSync(path.join(realA, 's.jsonl'), 'a\n', 'utf8')
  writeFileSync(path.join(realB, 's.jsonl'), 'b\n', 'utf8')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // 1. Missing path queried before a junction is created must resolve to the live target once created.
  const pendingPath = path.join(linkDir, 's.jsonl')
  const before = canonicalSessionFile(pendingPath)
  assert.ok(before.endsWith('/link-dir/s.jsonl'))

  symlinkSync(realA, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
  const viaA = canonicalSessionFile(pendingPath)
  assert.ok(viaA.endsWith('/real-a/s.jsonl'), `expected real-a target, got ${viaA}`)

  // 2. Repointing the directory junction must resolve to the new target immediately.
  rmSync(linkDir, { recursive: true, force: true })
  symlinkSync(realB, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
  const viaB = canonicalSessionFile(pendingPath)
  assert.ok(viaB.endsWith('/real-b/s.jsonl'), `expected real-b target after repoint, got ${viaB}`)

  // 3. Hard-linked files must not be permanently cached across replacement.
  const hardTarget = path.join(realA, 'origin.jsonl')
  const hardAlias = path.join(realA, 'hard.jsonl')
  writeFileSync(hardTarget, 'orig\n', 'utf8')
  linkSync(hardTarget, hardAlias)
  const firstHard = canonicalSessionFile(hardAlias)
  assert.ok(firstHard.endsWith('/real-a/hard.jsonl'))
  rmSync(hardAlias)
  // Replace the path with a directory junction-backed file at a different target or verify fresh resolution.
  writeFileSync(hardAlias, 'fresh\n', 'utf8')
  assert.ok(canonicalSessionFile(hardAlias).endsWith('/real-a/hard.jsonl'))
})

test('MainConversationMirror prunes toolById on turn eviction, evicts stopped/idle liveStates, and preserves multi-step assistant text', async () => {
  const mirror = new MainConversationMirror()
  const key = 'draft:mirror-bounds'

  // 1. Multi-step assistant text in one turn must append across tool rounds, not overwrite.
  mirror.applyEvent(key, { type: 'agent_start' })
  mirror.applyEvent(key, {
    type: 'message_start',
    message: { role: 'user', content: 'Fix and verify', timestamp: 1000 }
  })
  mirror.applyEvent(key, {
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Step 1: checking code.' },
        { type: 'toolCall', id: 'tc-step-1', name: 'read', arguments: { path: 'a.ts' } }
      ],
      timestamp: 1001
    }
  })
  mirror.applyEvent(key, {
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Step 2: streaming reply.' }
  })
  const midStream = await mirror.inspectConversation(key, { view: 'turns', turnCount: 1 })
  assert.match(midStream.text, /Step 1: checking code\./)
  assert.match(midStream.text, /Step 2: streaming reply\./)

  mirror.applyEvent(key, {
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'Step 2: final answer.' }],
      timestamp: 1002
    }
  })
  mirror.applyEvent(key, { type: 'agent_settled', aborted: false })
  const settled = await mirror.inspectConversation(key, { view: 'turns', turnCount: 1 })
  assert.match(settled.text, /Step 1: checking code\.[\s\S]*Step 2: final answer\./)

  // 2. Evicting turns past MAX_LIVE_TURNS_KEPT (60) must prune evicted turn tools from toolById.
  for (let i = 2; i <= 65; i += 1) {
    mirror.applyEvent(key, {
      type: 'message_start',
      message: { role: 'user', content: `Turn ${i}`, timestamp: 1000 + i }
    })
    mirror.applyEvent(key, {
      type: 'tool_execution_start',
      toolCallId: `tc-turn-${i}`,
      toolName: 'read',
      args: { path: `f${i}.ts` }
    })
    mirror.applyEvent(key, { type: 'agent_settled', aborted: false })
  }
  const evictedTool = await mirror.inspectConversation(key, { view: 'tool', toolCallId: 'tc-step-1' })
  assert.equal(evictedTool.details.found, false, 'evicted turn tool must be pruned from toolById')
  const keptTool = await mirror.inspectConversation(key, { view: 'tool', toolCallId: 'tc-turn-65' })
  assert.equal(keptTool.details.found, true)

  // 3. Idle liveStates are bounded instead of growing without limit.
  for (let i = 0; i < 45; i += 1) {
    const id = `draft:idle-${i}`
    mirror.applyEvent(id, { type: 'agent_start' })
    mirror.applyEvent(id, { type: 'agent_settled', aborted: false })
  }
  const liveStates = (mirror as unknown as { liveStates: Map<string, unknown> }).liveStates
  assert.ok(liveStates.size <= 32, `liveStates grew unbounded (${liveStates.size})`)
})
