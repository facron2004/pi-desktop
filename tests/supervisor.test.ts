import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type {
  AppSettings,
  ExtensionUiResponse,
  PiEvent,
  RuntimePromptEvent,
  RuntimeQueueEvent,
  RuntimeStartOptions,
  RuntimeStatus
} from '@shared/types'
import { AutoTitleService } from '../src/main/auto-title'
import { SessionFileLockError, SessionSupervisor, MAX_IDLE_RUNTIMES, type ManagedSessionRuntime } from '../src/main/pi/supervisor'
import { PiRpcClient, PiRpcCommandError } from '../src/main/pi/rpc-client'
import { InterprocessCwdGate } from '../src/main/pi/cwd-gate'
import { properLockfile } from '../src/main/proper-lockfile'

interface RecordedCommand {
  command: string
  payload: Record<string, unknown>
}

class FakeRuntime extends EventEmitter implements ManagedSessionRuntime {
  readonly commands: RecordedCommand[] = []
  starts = 0
  stops = 0
  pid?: number
  approvals: { id: string; response: ExtensionUiResponse }[] = []
  running = false
  status: RuntimeStatus = { phase: 'stopped' }
  /** Reported by get_state so a draft can bind to the file Pi created. */
  boundFile?: string
  failStart = false
  settleOnAbort = false

  get isRunning(): boolean {
    return this.running
  }

  get currentStatus(): RuntimeStatus {
    return { ...this.status }
  }

  async start(options: RuntimeStartOptions): Promise<{ ok: boolean; error?: string }> {
    this.starts += 1
    if (this.failStart) {
      this.running = false
      this.status = { phase: 'error', cwd: options.cwd, error: 'boom' }
      return { ok: false, error: 'boom' }
    }
    this.running = true
    const sessionFile = options.sessionFile ?? this.boundFile
    this.status = { phase: 'ready', cwd: options.cwd, sessionFile, sessionId: 'pi' }
    return { ok: true }
  }

  async request<T = unknown>(command: string, payload: Record<string, unknown> = {}): Promise<T> {
    this.commands.push({ command, payload })
    if (command === 'get_state') {
      return { sessionFile: this.boundFile ?? this.status.sessionFile, sessionId: 'pi' } as T
    }
    if (command === 'prompt') return { disposition: 'started' } as T
    if (command === 'abort' && this.settleOnAbort) {
      this.emit('event', { type: 'agent_settled', aborted: true } as PiEvent)
    }
    return { ok: true } as T
  }

  respondUi(id: string, response: ExtensionUiResponse): void {
    this.approvals.push({ id, response })
  }

  async stop(): Promise<void> {
    this.stops += 1
    this.running = false
    this.status = { phase: 'stopped', cwd: this.status.cwd }
  }
}

function supervisorOf(runtimes: FakeRuntime[], cwdLockDirectory?: string): SessionSupervisor {
  const pending = [...runtimes]
  return new SessionSupervisor(() => {
    const next = pending.shift()
    if (!next) throw new Error('unexpected runtime')
    return next
  }, cwdLockDirectory)
}

function forbidden(runtime: FakeRuntime): string[] {
  return runtime.commands
    .map((entry) => entry.command)
    .filter((command) => command === 'abort' || command === 'abort_retry' || command === 'switch_session')
}

test('follow-up reaches Pi only for the same still-streaming run', async () => {
  const runtime = new FakeRuntime()
  const supervisor = supervisorOf([runtime])
  const key = 'main.jsonl'
  const message = { message: 'Review the result' }
  const cancelled = { disposition: 'handled', cancelled: true }
  const request = () => supervisor.request(key, 'follow_up', message)
  try {
    assert.deepEqual(await request(), cancelled)
    await supervisor.ensure({ sessionKey: key, cwd: 'C:/a', sessionFile: key })
    assert.deepEqual(await request(), cancelled)
    assert.deepEqual(runtime.commands, [])

    let snapshot = Promise.withResolvers<{ isStreaming: boolean }>()
    runtime.request = async <T>(command: string, payload: Record<string, unknown> = {}): Promise<T> => {
      runtime.commands.push({ command, payload })
      if (command === 'get_state') return await snapshot.promise as T
      return { disposition: 'queued' } as T
    }
    runtime.emit('event', { type: 'agent_start' } as PiEvent)
    const pending = request()
    runtime.emit('event', { type: 'agent_settled', aborted: false } as PiEvent)
    runtime.emit('event', { type: 'agent_start' } as PiEvent)
    snapshot.resolve({ isStreaming: true })
    assert.deepEqual(await pending, cancelled)

    snapshot = Promise.withResolvers()
    snapshot.resolve({ isStreaming: false })
    assert.deepEqual(await request(), cancelled)

    snapshot = Promise.withResolvers()
    snapshot.resolve({ isStreaming: true })
    assert.deepEqual(await request(), { disposition: 'queued' })
    assert.deepEqual(runtime.commands, [
      { command: 'get_state', payload: {} },
      { command: 'get_state', payload: {} },
      { command: 'get_state', payload: {} },
      { command: 'follow_up', payload: message }
    ])
  } finally {
    runtime.emit('event', { type: 'agent_settled', aborted: false } as PiEvent)
    await supervisor.stop()
  }
})

test('starting B does not abort A, and each session keeps its own runtime', async () => {
  const a = new FakeRuntime()
  const b = new FakeRuntime()
  const supervisor = supervisorOf([a, b])
  const seen: string[] = []
  supervisor.on('event', (payload: { ownerId: string; event: PiEvent }) => {
    seen.push(`${payload.ownerId}:${payload.event.type}`)
  })

  assert.deepEqual(await supervisor.ensure({ sessionKey: 'A.jsonl', cwd: 'C:/a', sessionFile: 'A.jsonl' }), { ok: true })
  assert.deepEqual(await supervisor.ensure({ sessionKey: 'B.jsonl', cwd: 'C:/b', sessionFile: 'B.jsonl' }), { ok: true })
  await supervisor.request('B.jsonl', 'get_state')

  assert.equal(a.starts, 1)
  assert.equal(b.starts, 1)
  assert.deepEqual(forbidden(a), [])
  assert.deepEqual(a.commands, [])
  assert.deepEqual(b.commands.map((entry) => entry.command), ['get_state'])
  assert.deepEqual(supervisor.runningKeys().sort(), ['A.jsonl', 'B.jsonl'])

  a.emit('event', { type: 'message_update' } as PiEvent)
  assert.deepEqual(seen, ['A.jsonl:message_update'])
})

test('two ensures of one session start a single runtime', async () => {
  const a = new FakeRuntime()
  let entered = 0
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const original = a.start.bind(a)
  a.start = async (options) => {
    entered += 1
    await gate
    return original(options)
  }
  const supervisor = supervisorOf([a])
  const first = supervisor.ensure({ sessionKey: 'A.jsonl', cwd: 'C:/a', sessionFile: 'A.jsonl' })
  const second = supervisor.ensure({ sessionKey: 'A.jsonl', cwd: 'C:/a', sessionFile: 'A.jsonl' })
  await Promise.resolve()
  assert.equal(entered, 1)
  release()
  assert.deepEqual(await first, { ok: true })
  assert.deepEqual(await second, { ok: true })
  assert.equal(a.starts, 1)
})

test('an existing draft runtime stays bound to its original workspace', async () => {
  const runtime = new FakeRuntime()
  runtime.pid = 4321
  const supervisor = supervisorOf([runtime])
  await supervisor.ensure({ sessionKey: 'draft:1', cwd: 'C:/a' })

  assert.deepEqual(await supervisor.ensure({ sessionKey: 'draft:1', cwd: 'C:/b' }), {
    ok: false,
    error: 'Conversation is already bound to another working folder.'
  })
  assert.equal(runtime.starts, 1)
  assert.equal(supervisor.sessionInfo('draft:1')?.cwd, 'C:/a')
  assert.equal(supervisor.sessionInfo('draft:1')?.pid, 4321)
})

test('an in-flight draft runtime cannot be joined from another workspace', async () => {
  const runtime = new FakeRuntime()
  let entered!: () => void
  let release!: () => void
  const startEntered = new Promise<void>((resolve) => { entered = resolve })
  const startGate = new Promise<void>((resolve) => { release = resolve })
  const originalStart = runtime.start.bind(runtime)
  runtime.start = async (options) => {
    entered()
    await startGate
    return originalStart(options)
  }
  const supervisor = supervisorOf([runtime])
  const first = supervisor.ensure({ sessionKey: 'draft:1', cwd: 'C:/a' })
  await startEntered
  const wrongWorkspace = supervisor.ensure({ sessionKey: 'draft:1', cwd: 'C:/b' })
  release()

  assert.deepEqual(await first, { ok: true })
  assert.deepEqual(await wrongWorkspace, {
    ok: false,
    error: 'Conversation is already bound to another working folder.'
  })
  assert.equal(runtime.starts, 1)
  assert.equal(supervisor.sessionInfo('draft:1')?.cwd, 'C:/a')
})

test('the same session file spelled two ways has one writer', async () => {
  const a = new FakeRuntime()
  const b = new FakeRuntime()
  const supervisor = supervisorOf([a, b])
  await supervisor.ensure({ sessionKey: 'draft:1', cwd: 'C:/proj', sessionFile: 'C:/proj/a.jsonl' })
  await supervisor.ensure({
    sessionKey: 'C:\\proj\\a.jsonl',
    cwd: 'C:/proj',
    sessionFile: 'C:\\proj\\a.jsonl'
  })
  assert.equal(a.starts, 1)
  assert.equal(b.starts, 0)
  assert.equal(supervisor.has('draft:1'), true)
  assert.equal(supervisor.has('C:\\proj\\a.jsonl'), true)
})

test('dot segments cannot start a second writer for the same JSONL', async () => {
  const a = new FakeRuntime()
  const b = new FakeRuntime()
  const supervisor = supervisorOf([a, b])
  await supervisor.ensure({ sessionKey: 'first', cwd: 'C:/proj', sessionFile: 'C:/proj/a.jsonl' })
  await supervisor.ensure({ sessionKey: 'second', cwd: 'C:/proj', sessionFile: 'C:/proj/nested/../a.jsonl' })
  assert.equal(a.starts, 1)
  assert.equal(b.starts, 0)
})

test('a draft binds to the session file its own process reports', async () => {
  const a = new FakeRuntime()
  a.boundFile = 'C:/proj/real.jsonl'
  const supervisor = supervisorOf([a])
  const rebound: { from: string; to: string }[] = []
  supervisor.on('rekey', (change: { from: string; to: string }) => rebound.push(change))
  await supervisor.ensure({ sessionKey: 'draft:1', cwd: 'C:/proj' })
  assert.deepEqual(rebound, [{ from: 'draft:1', to: 'C:/proj/real.jsonl' }])
  assert.equal(supervisor.has('draft:1'), true)
  await supervisor.request('draft:1', 'get_state')
  assert.deepEqual(forbidden(a), [])
  assert.equal(supervisor.runningKeys().length, 1)
})

test('a fresh conversation hands its first accepted prompt to the title service', async () => {
  const runtime = new FakeRuntime()
  runtime.boundFile = 'C:/proj/first.jsonl'
  const supervisor = supervisorOf([runtime])
  const prompts: RuntimePromptEvent[] = []
  supervisor.on('prompt', (payload: RuntimePromptEvent) => prompts.push(payload))
  try {
    await supervisor.ensure({ sessionKey: 'draft:first', cwd: 'C:/proj' })
    assert.deepEqual(await supervisor.request('draft:first', 'prompt', { message: 'Refactor the release pipeline' }), {
      disposition: 'started'
    })
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0]!.message, 'Refactor the release pipeline')
    // The draft has bound to its file by the time the prompt is accepted, so
    // the title can be written through the hot door.
    assert.equal(prompts[0]!.ownerId, 'C:/proj/first.jsonl')

    // Only the first prompt of a conversation names it.
    await supervisor.request('draft:first', 'prompt', { message: 'And the tests?' })
    assert.equal(prompts.length, 1)
  } finally {
    await supervisor.stop()
  }
})

test('a resumed conversation and app plumbing prompts are never titled', async () => {
  const prompts: RuntimePromptEvent[] = []
  const resumed = new FakeRuntime()
  const first = supervisorOf([resumed])
  first.on('prompt', (payload: RuntimePromptEvent) => prompts.push(payload))
  try {
    await first.ensure({ sessionKey: 'C:/proj/a.jsonl', cwd: 'C:/proj', sessionFile: 'C:/proj/a.jsonl' })
    await first.request('C:/proj/a.jsonl', 'prompt', { message: 'And now?' })
    assert.deepEqual(prompts, [])
  } finally {
    await first.stop()
  }

  const draft = new FakeRuntime()
  draft.boundFile = 'C:/proj/image.jsonl'
  const second = supervisorOf([draft])
  second.on('prompt', (payload: RuntimePromptEvent) => prompts.push(payload))
  try {
    await second.ensure({ sessionKey: 'draft:image', cwd: 'C:/proj' })
    await second.request('draft:image', 'prompt', { message: '/desktop-image {"prompt":"a cat"}' })
    assert.deepEqual(prompts, [])
  } finally {
    await second.stop()
  }
})

test('restarting an unpersisted session keeps pending commands on its replacement', async () => {
  const a = new FakeRuntime()
  const start = a.start.bind(a)
  a.boundFile = 'replacement.jsonl'
  a.start = async options => {
    const result = await start(options)
    a.status.sessionFile = a.boundFile
    return result
  }
  const supervisor = supervisorOf([a])
  const changes: unknown[] = []
  supervisor.on('rekey', change => changes.push(change))
  await supervisor.ensure({ sessionKey: 'unpersisted.jsonl', sessionFile: 'unpersisted.jsonl', cwd: 'C:/a' })
  await supervisor.request('unpersisted.jsonl', 'prompt')
  assert.deepEqual(changes, [{ from: 'unpersisted.jsonl', to: 'replacement.jsonl', replace: true }])
  assert.equal(a.commands[0]?.command, 'prompt')
})

test('renaming B does not switch or abort A', async () => {
  const a = new FakeRuntime()
  const b = new FakeRuntime()
  const supervisor = supervisorOf([a, b])
  const renamed: unknown[] = []
  supervisor.on('rename', change => renamed.push(change))
  await supervisor.ensure({ sessionKey: 'A.jsonl', cwd: 'C:/a', sessionFile: 'A.jsonl' })
  await supervisor.ensure({ sessionKey: 'B.jsonl', cwd: 'C:/b', sessionFile: 'B.jsonl' })
  assert.equal(await supervisor.rename('B.jsonl', 'Later name'), true)
  assert.deepEqual(forbidden(a), [])
  assert.deepEqual(a.commands, [])
  assert.equal(b.commands.at(-1)?.command, 'set_session_name')
  assert.equal(b.commands.at(-1)?.payload.name, 'Later name')
  // A hot rename publishes its name on the runtime stream; the session list
  // still needs one signal so the sidebar and title bar re-read it.
  assert.deepEqual(renamed, [{ file: 'B.jsonl', name: 'Later name' }])
  assert.equal(a.stops, 0)
  assert.equal(b.stops, 0)
})

test('a cold rename appends the sample and does not touch the hot runtime', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-supervisor-'))
  const cold = path.join(dir, 'cold.jsonl')
  const fixture = path.join(process.cwd(), 'tests', 'fixtures', 'sessions', 'branch.jsonl')
  try {
    const sample = readFileSync(fixture)
    copyFileSync(fixture, cold)
    const a = new FakeRuntime()
    const supervisor = supervisorOf([a])
    const renamed: unknown[] = []
    supervisor.on('rename', change => renamed.push(change))
    await supervisor.ensure({ sessionKey: 'A.jsonl', cwd: 'C:/a', sessionFile: 'A.jsonl' })
    assert.equal(await supervisor.rename(cold, 'From the list'), true)
    // A cold rename only appends to the JSONL, so without this push the UI
    // would never learn the new name.
    assert.deepEqual(renamed, [{ file: cold, name: 'From the list' }])
    const last = readFileSync(cold, 'utf8').trim().split('\n').at(-1)
    const entry = JSON.parse(last ?? '{}') as { type?: string; name?: string; parentId?: string }
    assert.equal(entry.type, 'session_info')
    assert.equal(entry.name, 'From the list')
    assert.equal(entry.parentId, 'm2')
    assert.deepEqual(a.commands, [])
    assert.equal(a.stops, 0)
    assert.deepEqual(readFileSync(fixture), sample)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const hot of [true, false]) {
  test(`auto-title preserves a manual rename after reading stale metadata (${hot ? 'hot' : 'cold'})`, async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pi-auto-title-manual-'))
    const file = path.join(dir, 'chat.jsonl')
    copyFileSync(path.join(process.cwd(), 'tests', 'fixtures', 'sessions', 'branch.jsonl'), file)
    const runtime = new FakeRuntime()
    const supervisor = supervisorOf([runtime])
    let sessionName: string | undefined
    const request = runtime.request.bind(runtime)
    runtime.request = async <T>(command: string, payload: Record<string, unknown> = {}) => {
      if (command === 'set_session_name') sessionName = String(payload.name)
      if (command === 'get_state') return { sessionFile: file, sessionName } as T
      return request<T>(command, payload)
    }
    const checkedTitle = Promise.withResolvers<void>()
    const returnStaleMeta = Promise.withResolvers<void>()
    const named = Promise.withResolvers<void>()
    const rename = supervisor.rename.bind(supervisor)
    t.mock.method(supervisor, 'rename', async (...args: Parameters<typeof rename>) => {
      try {
        return await rename(...args)
      } finally {
        if (args[1] === 'Automatic title') named.resolve()
      }
    })
    let reads = 0
    const now = Date.now()
    const service = new AutoTitleService(() => ({ autoTitle: true }) as AppSettings, {
      userDataDir: dir,
      settleDelayMs: 1,
      log: () => {},
      getMeta: async () => {
        if (++reads === 2) {
          checkedTitle.resolve()
          await returnStaleMeta.promise
        }
        return { id: 'chat', file, cwd: dir, preview: 'A question', updatedAt: now, messageCount: 2 }
      },
      readMessages: async () => [
        { role: 'user', content: 'How do I fix this build failure?', timestamp: now },
        { role: 'assistant', content: 'The lockfile needs to be refreshed.', timestamp: now + 1 }
      ],
      run: async () => ({ code: 0, stdout: 'Automatic title', stderr: '' })
    })
    t.after(async () => {
      service.dispose()
      await supervisor.stop()
      rmSync(dir, { recursive: true, force: true })
    })
    if (hot) assert.equal((await supervisor.ensure({ sessionKey: file, sessionFile: file, cwd: dir })).ok, true)
    service.attach(supervisor)
    supervisor.emit('event', { ownerId: file, event: { type: 'agent_settled' } })
    await checkedTitle.promise
    try {
      assert.equal(await supervisor.rename(file, 'My manual title'), true)
    } finally {
      returnStaleMeta.resolve()
    }
    await named.promise

    const savedName = hot
      ? sessionName
      : JSON.parse(readFileSync(file, 'utf8').trimEnd().split('\n').at(-1)!).name
    assert.equal(savedName, 'My manual title')
  })
}

test('auto-title ignores a live state reply that predates a manual name write', async (t) => {
  const file = 'rename-during-title-check.jsonl'
  const runtime = new FakeRuntime()
  const supervisor = supervisorOf([runtime])
  t.after(() => supervisor.stop())
  await supervisor.ensure({ sessionKey: file, sessionFile: file, cwd: 'C:/demo' })
  const stateRead = Promise.withResolvers<void>()
  const returnState = Promise.withResolvers<void>()
  const request = runtime.request.bind(runtime)
  runtime.request = async <T>(command: string, payload: Record<string, unknown> = {}) => {
    if (command === 'get_state') {
      stateRead.resolve()
      await returnState.promise
      return { sessionFile: file } as T
    }
    return request<T>(command, payload)
  }

  const automatic = supervisor.renameIfUnnamed(file, 'Automatic title')
  await stateRead.promise
  try {
    await supervisor.request(file, 'set_session_name', { name: 'Manual title' })
  } finally {
    returnState.resolve()
  }
  assert.equal(await automatic, false)
  assert.deepEqual(runtime.commands.filter(({ command }) => command === 'set_session_name'), [
    { command: 'set_session_name', payload: { name: 'Manual title' } }
  ])
})

test('a prompt-time title may rename while the answer streams, but never a named conversation', async (t) => {
  const file = 'rename-during-stream.jsonl'
  const runtime = new FakeRuntime()
  const supervisor = supervisorOf([runtime])
  t.after(() => supervisor.stop())
  await supervisor.ensure({ sessionKey: file, sessionFile: file, cwd: 'C:/demo' })
  let sessionName: string | undefined
  const request = runtime.request.bind(runtime)
  runtime.request = async <T>(command: string, payload: Record<string, unknown> = {}) => {
    if (command === 'get_state') {
      return { sessionFile: file, sessionName, isStreaming: true } as T
    }
    if (command === 'set_session_name') {
      sessionName = String(payload.name)
      return {} as T
    }
    return request<T>(command, payload)
  }

  // The settle-time door still refuses a streaming conversation.
  assert.equal(await supervisor.renameIfUnnamed(file, 'Early title'), false)
  // The prompt-time door allows the same hot write a manual rename uses.
  assert.equal(await supervisor.renameIfUnnamed(file, 'Early title', { allowRunning: true }), true)
  assert.equal(sessionName, 'Early title')
  // A name that is already there is never replaced.
  assert.equal(await supervisor.renameIfUnnamed(file, 'Second title', { allowRunning: true }), false)
  assert.equal(sessionName, 'Early title')
})

test('multiple sessions in the same and nested working directories run prompt and bash concurrently', async () => {
  const a = new FakeRuntime()
  const b = new FakeRuntime()
  const c = new FakeRuntime()
  let finishBash!: (value: unknown) => void
  const origCRequest = c.request.bind(c)
  c.request = async <T = unknown>(command: string, payload?: Record<string, unknown>) => {
    if (command === 'bash') {
      c.commands.push({ command, payload: payload ?? {} })
      return await new Promise<T>((resolve) => { finishBash = value => resolve(value as T) })
    }
    return origCRequest<T>(command, payload)
  }

  const supervisor = supervisorOf([a, b, c])
  const queueEvents: RuntimeQueueEvent[] = []
  supervisor.on('queued', (ev: RuntimeQueueEvent) => queueEvents.push(ev))

  await supervisor.ensure({ sessionKey: 'A.jsonl', cwd: 'C:/same', sessionFile: 'A.jsonl' })
  await supervisor.ensure({ sessionKey: 'B.jsonl', cwd: 'C:/same', sessionFile: 'B.jsonl' })
  await supervisor.ensure({ sessionKey: 'C.jsonl', cwd: 'C:/same/packages/app', sessionFile: 'C.jsonl' })

  await supervisor.request('A.jsonl', 'prompt', { message: 'first' })
  await supervisor.request('B.jsonl', 'prompt', { message: 'second' })
  const bashPending = supervisor.request('C.jsonl', 'bash', { command: 'echo concurrent' })
  await Promise.resolve()

  assert.equal(queueEvents.length, 0, 'concurrent shared sessions must not queue behind each other')
  assert.deepEqual(forbidden(a), [])
  assert.deepEqual(forbidden(b), [])
  assert.deepEqual(forbidden(c), [])
  assert.equal(a.commands[0]?.command, 'prompt')
  assert.equal(b.commands[0]?.command, 'prompt')
  assert.equal(c.commands[0]?.command, 'bash')
  assert.equal(a.stops, 0)
  assert.equal(b.stops, 0)
  assert.equal(c.stops, 0)

  // Exclusive Git lock rejects while any shared session (including nested bash) is active.
  await assert.rejects(supervisor.withCwdLock('C:/same', async () => 'git'), /conversation is working/)
  a.emit('event', { type: 'agent_settled' } as PiEvent)
  await assert.rejects(supervisor.withCwdLock('C:/same', async () => 'git'), /conversation is working/)
  b.emit('event', { type: 'agent_settled' } as PiEvent)
  await assert.rejects(supervisor.withCwdLock('C:/same', async () => 'git'), /conversation is working/)

  finishBash({ output: 'ok', exitCode: 0 })
  await bashPending
  assert.equal(await supervisor.withCwdLock('C:/same', async () => 'git ok'), 'git ok')
})

test('when exclusive withCwdLock releases, all queued same-cwd and nested prompts dispatch concurrently', async () => {
  const order: string[] = []
  const makeTracked = (label: string) => {
    const rt = new FakeRuntime()
    const orig = rt.request.bind(rt)
    rt.request = async <T = unknown>(command: string, payload?: Record<string, unknown>) => {
      if (command === 'prompt') order.push(label)
      return orig<T>(command, payload)
    }
    return rt
  }
  const a = makeTracked('A')
  const b = makeTracked('B')
  const c = makeTracked('C')
  const supervisor = supervisorOf([a, b, c])
  const queueEvents: RuntimeQueueEvent[] = []
  supervisor.on('queued', (ev: RuntimeQueueEvent) => queueEvents.push(ev))

  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/same' })
  await supervisor.ensure({ sessionKey: 'B', cwd: 'C:/same' })
  await supervisor.ensure({ sessionKey: 'C', cwd: 'C:/same/sub' })

  let releaseLock!: () => void
  const locking = supervisor.withCwdLock('C:/same', () => new Promise<void>((resolve) => {
    releaseLock = resolve
  }))

  let settledCount = 0
  const pA = supervisor.request('A', 'prompt', { message: 'one' }).then(() => { settledCount += 1 })
  const pB = supervisor.request('B', 'prompt', { message: 'two' }).then(() => { settledCount += 1 })
  const pC = supervisor.request('C', 'prompt', { message: 'three' }).then(() => { settledCount += 1 })
  await Promise.resolve()

  assert.equal(settledCount, 0)
  assert.deepEqual(order, [])
  assert.ok(queueEvents.some((e) => e.ownerId === 'A' && e.queued === true && e.position === 1 && e.holderOwnerId?.startsWith('operation:')))
  assert.ok(queueEvents.some((e) => e.ownerId === 'B' && e.queued === true && e.position === 2 && e.holderOwnerId?.startsWith('operation:')))
  assert.ok(queueEvents.some((e) => e.ownerId === 'C' && e.queued === true && e.position === 1 && e.holderOwnerId?.startsWith('operation:')))

  releaseLock()
  await locking
  await Promise.all([pA, pB, pC])

  assert.equal(settledCount, 3, 'all queued prompts must dispatch concurrently without waiting for each other to settle')
  assert.deepEqual(order, ['A', 'B', 'C'])
  assert.ok(queueEvents.some((e) => e.ownerId === 'A' && e.queued === false))
  assert.ok(queueEvents.some((e) => e.ownerId === 'B' && e.queued === false))
  assert.ok(queueEvents.some((e) => e.ownerId === 'C' && e.queued === false))

  a.emit('event', { type: 'agent_settled' } as PiEvent)
  b.emit('event', { type: 'agent_settled' } as PiEvent)
  c.emit('event', { type: 'agent_settled' } as PiEvent)
  assert.equal(await supervisor.withCwdLock('C:/same', async () => 'free'), 'free')
})

test('stopping A leaves B running', async () => {
  const a = new FakeRuntime()
  const b = new FakeRuntime()
  const supervisor = supervisorOf([a, b])
  await supervisor.ensure({ sessionKey: 'A.jsonl', cwd: 'C:/a', sessionFile: 'A.jsonl' })
  await supervisor.ensure({ sessionKey: 'B.jsonl', cwd: 'C:/b', sessionFile: 'B.jsonl' })
  await supervisor.stop('A.jsonl')
  assert.equal(a.stops, 1)
  assert.equal(b.stops, 0)
  assert.equal(supervisor.has('A.jsonl'), false)
  assert.equal(supervisor.has('B.jsonl'), true)
})

test('an approval response is delivered only to the session that asked', async () => {
  const a = new FakeRuntime()
  const b = new FakeRuntime()
  const supervisor = supervisorOf([a, b])
  await supervisor.ensure({ sessionKey: 'A.jsonl', cwd: 'C:/a', sessionFile: 'A.jsonl' })
  await supervisor.ensure({ sessionKey: 'B.jsonl', cwd: 'C:/b', sessionFile: 'B.jsonl' })
  supervisor.respondUi('A.jsonl', 'req-a', { confirmed: true })
  assert.deepEqual(a.approvals, [{ id: 'req-a', response: { confirmed: true } }])
  assert.deepEqual(b.approvals, [])
  assert.deepEqual(forbidden(b), [])
})

test('sessionInfo derives and clears pending UI input from approvals', async () => {
  const runtime = new FakeRuntime()
  const supervisor = supervisorOf([runtime])
  await supervisor.ensure({ sessionKey: 'A.jsonl', cwd: 'C:/a', sessionFile: 'A.jsonl' })

  assert.equal(supervisor.sessionInfo('A.jsonl')?.waitingForInput, false)
  runtime.emit('event', {
    type: 'extension_ui_request',
    method: 'confirm',
    id: 'dialog-1'
  } as PiEvent)
  assert.equal(supervisor.sessionInfo('A.jsonl')?.waitingForInput, true)

  supervisor.respondUi('A.jsonl', 'dialog-1', { confirmed: true })
  assert.equal(supervisor.sessionInfo('A.jsonl')?.waitingForInput, false)

  runtime.emit('event', {
    type: 'extension_ui_request',
    method: 'confirm',
    id: 'dialog-2'
  } as PiEvent)
  assert.equal(supervisor.sessionInfo('A.jsonl')?.waitingForInput, true)
  runtime.emit('event', { type: 'agent_settled' } as PiEvent)
  assert.equal(supervisor.sessionInfo('A.jsonl')?.waitingForInput, false)

  runtime.emit('event', {
    type: 'extension_ui_request',
    method: 'confirm',
    id: 'dialog-3'
  } as PiEvent)
  assert.equal(supervisor.sessionInfo('A.jsonl')?.waitingForInput, true)
  await supervisor.stop('A.jsonl')
  assert.equal(supervisor.sessionInfo('A.jsonl')?.waitingForInput ?? false, false)
})

test('a failed start releases the session file so the next start can own it', async () => {
  const first = new FakeRuntime()
  const second = new FakeRuntime()
  first.failStart = true
  const supervisor = supervisorOf([first, second])
  const failed = await supervisor.ensure({ sessionKey: 'A.jsonl', cwd: 'C:/a', sessionFile: 'A.jsonl' })
  assert.deepEqual(failed, { ok: false, error: 'boom' })
  const started = await supervisor.ensure({ sessionKey: 'A.jsonl', cwd: 'C:/a', sessionFile: 'A.jsonl' })
  assert.deepEqual(started, { ok: true })
  assert.equal(first.starts, 1)
  assert.equal(second.starts, 1)
  assert.equal(supervisor.has('A.jsonl'), true)
})

test('separate supervisors cannot open or mutate the same session file at once', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-supervisor-lock-'))
  const sessionFile = path.join(dir, 'session.jsonl')
  writeFileSync(sessionFile, '{"type":"session"}\n')
  const firstRuntime = new FakeRuntime()
  const secondRuntime = new FakeRuntime()
  const first = supervisorOf([firstRuntime])
  const second = supervisorOf([secondRuntime])
  let draft: SessionSupervisor | undefined
  let competing: SessionSupervisor | undefined
  try {
    assert.deepEqual(await first.ensure({ sessionKey: sessionFile, sessionFile, cwd: dir }), { ok: true })

    const blocked = await second.ensure({ sessionKey: sessionFile, sessionFile, cwd: dir })
    assert.equal(blocked.ok, false)
    assert.match(blocked.error ?? '', /already open/)
    assert.equal(secondRuntime.starts, 0)

    const lockfilePath = createRequire(path.join(process.cwd(), 'package.json')).resolve('proper-lockfile')
    const competingProcess = spawnSync(process.execPath, ['-e', `
      const lockfile = require(${JSON.stringify(lockfilePath)})
      try {
        const release = lockfile.lockSync(${JSON.stringify(sessionFile)}, { realpath: false, retries: 0 })
        release()
        process.exit(2)
      } catch (error) {
        if (error.code === 'ELOCKED') process.exit(0)
        throw error
      }
    `], { encoding: 'utf8' })
    assert.equal(competingProcess.status, 0, competingProcess.stderr)

    let mutated = false
    await assert.rejects(
      second.withSessionFileMutation(sessionFile, async () => { mutated = true }),
      /already open/
    )
    assert.equal(mutated, false)

    await first.stop(sessionFile)
    assert.deepEqual(await second.ensure({ sessionKey: sessionFile, sessionFile, cwd: dir }), { ok: true })
    assert.equal(secondRuntime.starts, 1)

    await second.stop(sessionFile)
    const futureFile = path.join(dir, 'future-session.jsonl')
    const draftRuntime = new FakeRuntime()
    draftRuntime.boundFile = futureFile
    draft = supervisorOf([draftRuntime])
    const competingRuntime = new FakeRuntime()
    competing = supervisorOf([competingRuntime])
    assert.deepEqual(await draft.ensure({ sessionKey: 'draft:future', cwd: dir }), { ok: true })
    const blockedDraft = await competing.ensure({ sessionKey: futureFile, sessionFile: futureFile, cwd: dir })
    assert.equal(blockedDraft.ok, false)
    assert.equal(competingRuntime.starts, 0)
    await draft.stop(futureFile)
  } finally {
    await first.stop()
    await second.stop()
    await draft?.stop()
    await competing?.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a Pi exit releases the saved conversation without restarting the desktop', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-supervisor-exit-'))
  const sessionFile = path.join(dir, 'session.jsonl')
  writeFileSync(sessionFile, '{"type":"session"}\n')
  const a = new FakeRuntime()
  const first = supervisorOf([a])
  const second = supervisorOf([new FakeRuntime()])
  const options = { sessionKey: sessionFile, sessionFile, cwd: dir }
  const events: PiEvent[] = []
  first.on('event', ({ event }) => events.push(event))
  try {
    assert.deepEqual(await first.ensure(options), { ok: true })
    await first.request(sessionFile, 'prompt')

    await assert.rejects(first.withCwdLock(dir, async () => {}), /conversation is working/)
    await assert.rejects(first.withSessionFileMutation(sessionFile, async () => {}), /already open/)

    a.running = false
    a.status = { phase: 'stopped', cwd: dir, error: 'Pi exited' }
    a.emit('status', a.status, true)
    assert.deepEqual(events, [{ type: 'agent_settled', aborted: false, crashed: true }])

    for (let attempt = 0; attempt < 100 && first.sessionInfo(sessionFile); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(await first.withSessionFileMutation(sessionFile, async () => 'unlocked'), 'unlocked')
    assert.equal(await first.withCwdLock(dir, async () => 'released'), 'released')
    assert.deepEqual(await second.ensure(options), { ok: true })
    assert.equal(a.stops, 1)
  } finally {
    await first.stop()
    await second.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('directory queue and exclusive write lock share canonical folder identity', async () => {
  const a = new FakeRuntime()
  const b = new FakeRuntime()
  const supervisor = supervisorOf([a, b])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/Same/' })
  await supervisor.ensure({ sessionKey: 'B', cwd: 'c:\\same' })

  await supervisor.request('A', 'prompt')
  await assert.rejects(supervisor.withCwdLock('c:\\same', async () => {}), /conversation is working/)
  a.emit('event', { type: 'agent_settled' })

  let releaseLock!: () => void
  const locking = supervisor.withCwdLock('C:/Same/', () => new Promise<void>((resolve) => {
    releaseLock = resolve
  }))
  const waiting = supervisor.request('B', 'prompt')
  await Promise.resolve()
  assert.equal(b.commands.length, 0)

  releaseLock()
  await locking
  await waiting
  assert.equal(b.commands[0]?.command, 'prompt')
})

test('stopping a writer releases the directory only after the process exits', async () => {
  const a = new FakeRuntime()
  const supervisor = supervisorOf([a])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/same' })
  await supervisor.request('A', 'prompt')
  let finishStop!: () => void
  let stopStarted!: () => void
  const stopInvoked = new Promise<void>((resolve) => { stopStarted = resolve })
  a.stop = () => new Promise<void>((resolve) => {
    finishStop = resolve
    stopStarted()
  })
  const stopped = supervisor.stop('A')
  await stopInvoked
  await assert.rejects(supervisor.withCwdLock('C:/same', async () => 'blocked'), /conversation is working/)
  a.running = false
  finishStop()
  await stopped
  assert.equal(await supervisor.withCwdLock('C:/same', async () => 'released'), 'released')
})

test('stopping an active process publishes its final cancellation after exit', async () => {
  const a = new FakeRuntime()
  const supervisor = supervisorOf([a])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/a' })
  await supervisor.request('A', 'prompt')
  const events: { ownerId: string; event: PiEvent }[] = []
  supervisor.on('event', (payload) => events.push(payload))
  await supervisor.stop('A')
  assert.equal(a.isRunning, false)
  assert.deepEqual(a.commands.slice(-2).map((entry) => entry.command), ['clear_queue', 'abort'])
  assert.deepEqual(events, [{ ownerId: 'A', event: { type: 'agent_settled', aborted: true, runtimeStopped: true } }])
})

test('stopping a run uses Pi settlement without publishing a duplicate', async () => {
  const a = new FakeRuntime()
  a.settleOnAbort = true
  const supervisor = supervisorOf([a])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/a' })
  await supervisor.request('A', 'prompt')
  const events: { ownerId: string; event: PiEvent }[] = []
  supervisor.on('event', (payload) => events.push(payload))

  await supervisor.stop('A')

  assert.deepEqual(events, [{ ownerId: 'A', event: { type: 'agent_settled', aborted: true } }])
})

test('stopping an idle process does not send abort commands', async () => {
  const a = new FakeRuntime()
  const supervisor = supervisorOf([a])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/a' })

  await supervisor.stop('A')

  assert.deepEqual(a.commands, [])
})

test('a process that dies during a run settles it instead of leaving it open', async () => {
  const a = new FakeRuntime()
  const supervisor = supervisorOf([a])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/a' })
  await supervisor.request('A', 'prompt')
  const events: { ownerId: string; event: PiEvent }[] = []
  supervisor.on('event', (payload) => events.push(payload))

  a.running = false
  a.status = { phase: 'error', cwd: 'C:/a', error: 'broken pipe' }
  a.emit('status', a.status)
  assert.deepEqual(events, [])
  await assert.rejects(supervisor.withCwdLock('C:/a', async () => {}), /conversation is working/)

  a.status = { phase: 'stopped', cwd: 'C:/a', error: 'the process died' }
  a.emit('status', a.status, true)
  assert.deepEqual(events, [
    { ownerId: 'A', event: { type: 'agent_settled', aborted: false, crashed: true } }
  ])
})

test('a process that dies before the first prompt response still settles the run', async () => {
  const a = new FakeRuntime()
  const supervisor = supervisorOf([a])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/a' })
  let rejectPrompt!: (error: Error) => void
  a.request = async <T>(command: string): Promise<T> => {
    if (command === 'prompt') return await new Promise<T>((_resolve, reject) => { rejectPrompt = reject })
    return { ok: true } as T
  }
  const events: { ownerId: string; event: PiEvent }[] = []
  supervisor.on('event', (payload) => events.push(payload))
  const prompt = supervisor.request('A', 'prompt')
  await Promise.resolve()

  a.running = false
  a.status = { phase: 'stopped', cwd: 'C:/a', error: 'the process died' }
  a.emit('status', a.status, true)
  rejectPrompt(new Error('pi exited'))
  await assert.rejects(prompt, /pi exited/)

  assert.deepEqual(events, [
    { ownerId: 'A', event: { type: 'agent_settled', aborted: false, crashed: true } }
  ])
})

test('an RPC error does not release a live writer or its directory gate', async () => {
  const a = new FakeRuntime()
  const b = new FakeRuntime()
  const supervisor = supervisorOf([a, b])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/same' })
  await supervisor.ensure({ sessionKey: 'B', cwd: 'C:/same' })
  await supervisor.request('A', 'prompt')

  a.status = { phase: 'error', cwd: 'C:/same', error: 'pipe failed' }
  a.emit('status', a.status)

  assert.equal(a.isRunning, true)
  assert.equal(supervisor.sessionInfo('A')?.running, true)
  await assert.rejects(
    supervisor.withCwdLock('C:/same', async () => {}),
    /conversation is working/
  )

  // Another shared session in the same folder can still run concurrently.
  await supervisor.request('B', 'prompt')
  assert.equal(b.commands.filter(({ command }) => command === 'prompt').length, 1)
  b.emit('event', { type: 'agent_settled', aborted: false } as PiEvent)

  await assert.rejects(
    supervisor.withCwdLock('C:/same', async () => {}),
    /conversation is working/
  )
  a.emit('event', { type: 'agent_settled', aborted: false } as PiEvent)
  assert.equal(await supervisor.withCwdLock('C:/same', async () => 'released'), 'released')
})

test('a failed prompt response keeps its directory reserved until Pi settles', async () => {
  const a = new FakeRuntime()
  const supervisor = supervisorOf([a])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/same' })
  a.request = async (command) => {
    if (command === 'prompt') throw new Error('Timed out waiting for prompt response')
    return { ok: true }
  }

  await assert.rejects(supervisor.request('A', 'prompt'), /Timed out/)
  assert.equal(supervisor.sessionInfo('A')?.running, true)
  await assert.rejects(
    supervisor.withCwdLock('C:/same', async () => {}),
    /conversation is working/
  )

  a.emit('event', { type: 'agent_settled', aborted: false } as PiEvent)
  assert.equal(await supervisor.withCwdLock('C:/same', async () => 'released'), 'released')
})

test('a run that already settled normally is not reported as crashed', async () => {
  const a = new FakeRuntime()
  const supervisor = supervisorOf([a])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/a' })
  await supervisor.request('A', 'prompt')
  a.emit('event', { type: 'agent_start' })
  a.emit('event', { type: 'agent_settled' })

  const events: { ownerId: string; event: PiEvent }[] = []
  supervisor.on('event', (payload) => events.push(payload))
  a.running = false
  a.status = { phase: 'stopped', cwd: 'C:/a' }
  a.emit('status', a.status, true)
  assert.deepEqual(events, [])
})

test('a non-holder settling cannot dispatch a queued writer or release an active holder', async () => {
  const a = new FakeRuntime()
  const b = new FakeRuntime()
  const c = new FakeRuntime()
  const supervisor = supervisorOf([a, b, c])
  for (const sessionKey of ['A', 'B', 'C']) await supervisor.ensure({ sessionKey, cwd: 'C:/same' })

  // 1. Non-holder C settling cannot clear A's shared hold.
  await supervisor.request('A', 'prompt')
  c.emit('event', { type: 'agent_settled' })
  await Promise.resolve()
  await assert.rejects(supervisor.withCwdLock('C:/same', async () => {}), /conversation is working/)
  a.emit('event', { type: 'agent_settled' })

  // 2. Non-holder C settling cannot dispatch B while an exclusive lock holds the folder.
  let releaseLock!: () => void
  const locking = supervisor.withCwdLock('C:/same', () => new Promise<void>((resolve) => {
    releaseLock = resolve
  }))
  const waiting = supervisor.request('B', 'prompt')
  c.emit('event', { type: 'agent_settled' })
  await Promise.resolve()
  assert.equal(b.commands.length, 0)
  releaseLock()
  await locking
  await waiting
  assert.equal(b.commands[0]?.command, 'prompt')
})

test('a completed bash releases its lock without an agent_settled event', async () => {
  const a = new FakeRuntime()
  let finishBash!: (value: unknown) => void
  const origRequest = a.request.bind(a)
  a.request = async <T = unknown>(command: string, payload?: Record<string, unknown>) => {
    if (command === 'bash') return await new Promise<T>((resolve) => { finishBash = value => resolve(value as T) })
    return origRequest<T>(command, payload)
  }
  const supervisor = supervisorOf([a])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/same' })
  const pendingBash = supervisor.request('A', 'bash', { command: 'echo hello' })
  await Promise.resolve()
  await assert.rejects(supervisor.withCwdLock('C:/same', async () => {}), /conversation is working/)
  finishBash({ output: 'hello', exitCode: 0 })
  await pendingBash
  assert.equal(await supervisor.withCwdLock('C:/same', async () => 'released'), 'released')
})

test('a handled command during an active run cannot release that run\'s lock', async () => {
  const a = new FakeRuntime()
  const supervisor = supervisorOf([a])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/same' })
  await supervisor.request('A', 'prompt')
  a.emit('event', { type: 'agent_start' })
  const request = a.request.bind(a)
  a.request = async <T>(command: string, payload?: Record<string, unknown>) => {
    if (command === 'prompt') return { disposition: 'handled' } as T
    return request<T>(command, payload)
  }
  await supervisor.request('A', 'prompt', { message: '/extension-command' })
  await assert.rejects(supervisor.withCwdLock('C:/same', async () => {}), /conversation is working/)
  a.emit('event', { type: 'agent_settled' })
  assert.equal(await supervisor.withCwdLock('C:/same', async () => 'released'), 'released')
})

test('a rejected steer cannot release the original run\'s directory', async () => {
  const a = new FakeRuntime()
  const supervisor = supervisorOf([a])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/same' })
  await supervisor.request('A', 'prompt')
  a.emit('event', { type: 'agent_start' })
  a.request = async () => { throw new Error('steer rejected') }
  await assert.rejects(supervisor.request('A', 'prompt'), /steer rejected/)
  await assert.rejects(supervisor.withCwdLock('C:/same', async () => {}), /conversation is working/)
  a.emit('event', { type: 'agent_settled' })
  assert.equal(await supervisor.withCwdLock('C:/same', async () => 'released'), 'released')
})

test('clear_queue cancels prompts still waiting at the directory gate', async () => {
  const b = new FakeRuntime()
  const supervisor = supervisorOf([b])
  await supervisor.ensure({ sessionKey: 'B', cwd: 'C:/same' })
  let releaseLock!: () => void
  const locking = supervisor.withCwdLock('C:/same', () => new Promise<void>((resolve) => {
    releaseLock = resolve
  }))
  const waiting = supervisor.request<{ cancelled?: boolean }>('B', 'prompt', { message: 'later' })
  const images = [{ data: 'AA==', mimeType: 'image/png' }]
  const attachment = supervisor.request<{ cancelled?: boolean }>('B', 'prompt', {
    message: 'see this', streamingBehavior: 'followUp', images
  })
  const imageSetup = supervisor.request<{ cancelled?: boolean }>('B', 'prompt',
    { message: '/desktop-image {"prompt":"a sketch"}' }, undefined, { sourceAction: 'image-params' })
  const undo = supervisor.request<{ cancelled?: boolean }>('B', 'prompt',
    { message: '/desktop-undo-rewind' }, undefined, { sourceAction: 'message-undo' })
  const cleared = await supervisor.request('B', 'clear_queue')
  releaseLock()
  await locking
  const result = await waiting
  assert.equal(result.cancelled, true)
  assert.equal((await attachment).cancelled, true)
  assert.equal((await imageSetup).cancelled, true)
  assert.equal((await undo).cancelled, true)
  assert.deepEqual(cleared, { steering: ['later'], followUp: [{ text: 'see this', images }] })
  assert.equal(b.commands.some(({ command }) => command === 'prompt'), false)
})

test('clearing the directory queue returns the full prompt even when Pi cannot clear its own queue', async () => {
  const runtime = new FakeRuntime()
  const supervisor = supervisorOf([runtime])
  const request = runtime.request.bind(runtime)
  runtime.request = async <T>(command: string, payload?: Record<string, unknown>): Promise<T> => {
    if (command === 'clear_queue') throw new PiRpcCommandError('Pi could not clear its queue', 'clear_queue')
    return request<T>(command, payload)
  }
  await supervisor.ensure({ sessionKey: 'chat', cwd: 'C:/same' })
  const lock = Promise.withResolvers<void>()
  const locking = supervisor.withCwdLock('C:/same', () => lock.promise)
  const images = [{ data: 'AA==', mimeType: 'image/png' }]
  const queued = supervisor.request('chat', 'prompt', { message: '', streamingBehavior: 'followUp', images })
  try {
    assert.deepEqual(await supervisor.request('chat', 'clear_queue'), {
      steering: [],
      followUp: [{ text: '', images }],
      queueError: 'Pi could not clear its queue'
    })
    assert.deepEqual(await queued, { disposition: 'handled', cancelled: true })
  } finally {
    lock.resolve()
    await locking
    await supervisor.stop()
  }
  assert.equal(runtime.commands.some(({ command }) => command === 'prompt'), false)
})

test('stopping cancels a prompt waiting for the cross-process directory registry lock', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-supervisor-cancel-registry-wait-'))
  const runtime = new FakeRuntime()
  const supervisor = supervisorOf([runtime], root)
  t.after(async () => {
    await supervisor.stop()
    rmSync(root, { recursive: true, force: true })
  })
  await supervisor.ensure({ sessionKey: 'chat', cwd: root })
  const release = properLockfile.lockSync(path.join(root, 'leases.json'), { realpath: false })
  let waiting: Promise<{ cancelled?: boolean }>
  let cleared: { steering: string[] }
  try {
    waiting = supervisor.request('chat', 'prompt', { message: 'cancel me' })
    cleared = await supervisor.request('chat', 'clear_queue')
    await supervisor.request('chat', 'abort')
  } finally {
    release()
  }

  assert.equal((await waiting).cancelled, true)
  assert.deepEqual(cleared.steering, ['cancel me'])
  assert.equal(runtime.commands.some(({ command }) => command === 'prompt'), false)
  assert.equal(await supervisor.withCwdLock(root, async () => 'released'), 'released')
})

test('a new write cannot overtake the directory queue when its registry lock is released', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-supervisor-registry-wait-order-'))
  const runtime = new FakeRuntime()
  const supervisor = supervisorOf([runtime], root)
  t.after(async () => {
    await supervisor.stop()
    rmSync(root, { recursive: true, force: true })
  })
  await supervisor.ensure({ sessionKey: 'chat', cwd: root })
  const release = properLockfile.lockSync(path.join(root, 'leases.json'), { realpath: false })
  const first = supervisor.request('chat', 'prompt', { message: 'first' })
  release()
  const second = supervisor.request('chat', 'prompt', { message: 'second' })

  await Promise.all([first, second])
  assert.deepEqual(
    runtime.commands.filter(({ command }) => command === 'prompt').map(({ payload }) => payload.message),
    ['first', 'second']
  )
})

test('fork cannot move a prompt waiting for the working folder onto its new branch', async () => {
  const runtime = new FakeRuntime()
  const supervisor = supervisorOf([runtime])
  const original = 'queued-original.jsonl'
  const cwd = 'C:/demo'
  await supervisor.ensure({ sessionKey: original, sessionFile: original, cwd })
  const unlock = Promise.withResolvers<void>()
  const lock = supervisor.withCwdLock(cwd, () => unlock.promise)
  const queued = supervisor.request(original, 'prompt', { message: 'for the original conversation' })
  try {
    runtime.boundFile = 'queued-fork.jsonl'
    await assert.rejects(
      supervisor.request(original, 'fork', { entryId: 'user-1' }),
      /wait for.*work to finish/i
    )
    runtime.boundFile = undefined
  } finally {
    unlock.resolve()
    await lock
    await queued
    await supervisor.stop()
  }
  assert.equal(runtime.commands.some(({ command }) => command === 'fork'), false)
  assert.deepEqual(runtime.commands.filter(({ command }) => command === 'prompt'), [
    { command: 'prompt', payload: { message: 'for the original conversation' } }
  ])
})

test('a prompt submitted during clone is rejected before it can reach the cloned session', async () => {
  const runtime = new FakeRuntime()
  const supervisor = supervisorOf([runtime])
  const original = 'clone-original.jsonl'
  const copy = 'clone-copy.jsonl'
  await supervisor.ensure({ sessionKey: original, sessionFile: original, cwd: 'C:/demo' })
  const cloneStarted = Promise.withResolvers<void>()
  const finishClone = Promise.withResolvers<void>()
  const request = runtime.request.bind(runtime)
  runtime.request = async <T>(command: string, payload: Record<string, unknown> = {}) => {
    if (command === 'clone') {
      runtime.boundFile = copy
      cloneStarted.resolve()
      await finishClone.promise
    }
    return request<T>(command, payload)
  }

  const cloning = supervisor.request<{ sessionFile: string }>(original, 'clone')
  await cloneStarted.promise
  try {
    await assert.rejects(
      supervisor.request(original, 'prompt', { message: 'for the original conversation' }),
      /conversation is changing sessions/i
    )
  } finally {
    finishClone.resolve()
    await cloning
    await supervisor.stop()
  }
  assert.equal((await cloning).sessionFile, copy)
  assert.equal(runtime.commands.some(({ command }) => command === 'prompt'), false)
})

test('renaming the original during clone cannot rename the copy', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-supervisor-rename-during-clone-'))
  const original = path.join(dir, 'original.jsonl')
  const copy = path.join(dir, 'copy.jsonl')
  const fixture = path.join(process.cwd(), 'tests', 'fixtures', 'sessions', 'branch.jsonl')
  copyFileSync(fixture, original)
  copyFileSync(fixture, copy)
  const runtime = new FakeRuntime()
  const supervisor = supervisorOf([runtime])
  t.after(async () => {
    await supervisor.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const renamed: unknown[] = []
  supervisor.on('rename', change => renamed.push(change))
  await supervisor.ensure({ sessionKey: original, sessionFile: original, cwd: dir })
  const cloneStarted = Promise.withResolvers<void>()
  const finishClone = Promise.withResolvers<void>()
  const request = runtime.request.bind(runtime)
  runtime.request = async <T>(command: string, payload: Record<string, unknown> = {}) => {
    if (command === 'clone') {
      runtime.boundFile = copy
      cloneStarted.resolve()
      await finishClone.promise
    }
    return request<T>(command, payload)
  }

  const cloning = supervisor.request<{ sessionFile: string }>(original, 'clone')
  await cloneStarted.promise
  try {
    await assert.rejects(supervisor.rename(original, 'Original title'), /conversation is changing sessions/i)
    await assert.rejects(
      supervisor.request(original, 'set_session_name', { name: 'Original title' }),
      /conversation is changing sessions/i
    )
    assert.deepEqual(renamed, [])
    assert.equal(runtime.commands.some(({ command }) => command === 'set_session_name'), false)
  } finally {
    finishClone.resolve()
    await cloning
  }

  assert.equal((await cloning).sessionFile, copy)
  assert.equal(await supervisor.rename(original, 'Original title'), true)
  const title = JSON.parse(readFileSync(original, 'utf8').trimEnd().split('\n').at(-1)!)
  assert.equal(title.name, 'Original title')
  assert.deepEqual(readFileSync(copy), readFileSync(fixture))
  assert.deepEqual(renamed, [{ file: original, name: 'Original title' }])
})

for (const draft of [true, false]) {
  test(`a queued prompt ${draft ? 'follows its draft onto disk' : 'stays off a different session reported by Pi'}`, async (t) => {
    const runtime = new FakeRuntime()
    const supervisor = supervisorOf([runtime])
    t.after(() => supervisor.stop())
    const original = draft ? 'draft:queued' : 'queued-before-rebind.jsonl'
    const rebound = 'queued-after-rebind.jsonl'
    const cwd = 'C:/demo'
    await supervisor.ensure({ sessionKey: original, sessionFile: draft ? undefined : original, cwd })
    const unlock = Promise.withResolvers<void>()
    const lock = supervisor.withCwdLock(cwd, () => unlock.promise)
    const queued = supervisor.request(original, 'prompt', { message: 'waiting' })
    try {
      runtime.boundFile = rebound
      await supervisor.request(original, 'get_state')
    } finally {
      unlock.resolve()
      await lock
    }
    assert.deepEqual(await queued, draft ? { disposition: 'started' } : { disposition: 'handled', cancelled: true })
    assert.equal(runtime.commands.some(({ command }) => command === 'prompt'), draft)
  })
}

test('forking leaves the original file available to an independent runtime', async () => {
  const a = new FakeRuntime()
  const b = new FakeRuntime()
  const supervisor = supervisorOf([a, b])
  await supervisor.ensure({ sessionKey: 'A.jsonl', sessionFile: 'A.jsonl', cwd: 'C:/same' })
  a.boundFile = 'fork.jsonl'
  await supervisor.request('A.jsonl', 'fork', { entryId: 'user-1' })
  await supervisor.ensure({ sessionKey: 'A.jsonl', sessionFile: 'A.jsonl', cwd: 'C:/same' })
  assert.equal(b.starts, 1)
  assert.deepEqual(supervisor.runningKeys().sort(), ['A.jsonl', 'fork.jsonl'])
})

test('a session identity learned from get_state also keeps one writer', async () => {
  const a = new FakeRuntime()
  const b = new FakeRuntime()
  const supervisor = supervisorOf([a, b])
  await supervisor.ensure({ sessionKey: 'A.jsonl', sessionFile: 'A.jsonl', cwd: 'C:/same' })
  a.boundFile = 'changed-by-extension.jsonl'
  await supervisor.request('A.jsonl', 'get_state')
  await supervisor.ensure({ sessionKey: a.boundFile, sessionFile: a.boundFile, cwd: 'C:/same' })
  assert.equal(b.starts, 0)
  assert.deepEqual(supervisor.runningKeys(), [a.boundFile])
})

test('late traffic from a stopped runtime cannot affect its replacement', async () => {
  const a = new FakeRuntime()
  const b = new FakeRuntime()
  const supervisor = supervisorOf([a, b])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/a' })
  await supervisor.stop('A')
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/a' })
  const seen: unknown[] = []
  supervisor.on('event', (event: unknown) => seen.push(event))
  a.emit('event', { type: 'agent_settled' })
  assert.deepEqual(seen, [])
})

test('closing a workspace cancels all its waiters without starting their commands', async () => {
  const a = new FakeRuntime()
  const b = new FakeRuntime()
  const c = new FakeRuntime()
  const supervisor = supervisorOf([a, b, c])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/same' })
  await supervisor.ensure({ sessionKey: 'B', cwd: 'C:/same' })
  await supervisor.ensure({ sessionKey: 'C', cwd: 'C:/elsewhere' })
  let releaseLock!: () => void
  const locking = supervisor.withCwdLock('C:/same', () => new Promise<void>((resolve) => {
    releaseLock = resolve
  }))
  const waitingA = supervisor.request<{ cancelled?: boolean }>('A', 'prompt')
  const waitingB = supervisor.request<{ cancelled?: boolean }>('B', 'prompt')
  await supervisor.stopCwd('c:\\same\\')
  assert.equal((await waitingA).cancelled, true)
  assert.equal((await waitingB).cancelled, true)
  assert.equal(a.commands.length, 0)
  assert.equal(b.commands.length, 0)
  assert.equal(c.isRunning, true)
  releaseLock()
  await locking
})

test('closing a workspace stops sessions running in its nested folders', async () => {
  const nested = new FakeRuntime()
  const sibling = new FakeRuntime()
  const supervisor = supervisorOf([nested, sibling])
  await supervisor.ensure({ sessionKey: 'nested', cwd: 'C:/tree/packages/app' })
  await supervisor.ensure({ sessionKey: 'sibling', cwd: 'C:/elsewhere' })
  await supervisor.stopCwd('C:/tree')
  assert.equal(nested.isRunning, false)
  assert.equal(sibling.isRunning, true)
})

test('a closing workspace cannot start a new runtime before its current runtimes stop', async () => {
  const existing = new FakeRuntime()
  const next = new FakeRuntime()
  const originalStop = existing.stop.bind(existing)
  let entered!: () => void
  let release!: () => void
  const stopEntered = new Promise<void>((resolve) => { entered = resolve })
  const stopGate = new Promise<void>((resolve) => { release = resolve })
  existing.stop = async () => {
    entered()
    await stopGate
    await originalStop()
  }
  const supervisor = supervisorOf([existing, next])
  await supervisor.ensure({ sessionKey: 'existing', cwd: 'C:/tree/project' })

  const closing = supervisor.stopCwd('C:/tree')
  await stopEntered
  try {
    assert.deepEqual(await supervisor.ensure({ sessionKey: 'new', cwd: 'C:/tree/other' }), {
      ok: false,
      error: 'Working folder is being closed.'
    })
  } finally {
    release()
    await closing
  }

  assert.deepEqual(await supervisor.ensure({ sessionKey: 'new', cwd: 'C:/tree/other' }), { ok: true })
  assert.equal(next.starts, 1)
})

test('a workspace stays closed while one of its runtimes is still stopping after another stop fails', async () => {
  const failed = new FakeRuntime()
  const draining = new FakeRuntime()
  const reopened = new FakeRuntime()
  const supervisor = supervisorOf([failed, draining, reopened])
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const failedStop = failed.stop.bind(failed)
  const drainingStop = draining.stop.bind(draining)
  failed.stop = async () => {
    await failedStop()
    throw new Error('Could not finish cleanup')
  }
  draining.stop = async () => {
    entered.resolve()
    await release.promise
    await drainingStop()
  }

  await supervisor.ensure({ sessionKey: 'failed', cwd: 'C:/tree' })
  await supervisor.ensure({ sessionKey: 'draining', cwd: 'C:/tree/nested' })
  const closing = assert.rejects(supervisor.stopCwd('C:/tree'), /Could not finish cleanup/)
  try {
    await entered.promise
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(await supervisor.ensure({ sessionKey: 'reopen', cwd: 'C:/tree' }), {
      ok: false, error: 'Working folder is being closed.'
    })
    assert.equal(reopened.starts, 0)
  } finally {
    release.resolve()
    await closing
    await supervisor.stop('reopen')
  }

  assert.equal(draining.isRunning, false)
  assert.deepEqual(await supervisor.ensure({ sessionKey: 'reopen', cwd: 'C:/tree' }), { ok: true })
  await supervisor.stop()
})

test('a start completing after a stop cannot resurrect its runtime', async () => {
  const a = new FakeRuntime()
  let finish!: () => void
  const start = a.start.bind(a)
  a.start = async (options) => {
    await new Promise<void>((resolve) => { finish = resolve })
    return start(options)
  }
  const supervisor = supervisorOf([a])
  const starting = supervisor.ensure({ sessionKey: 'A', cwd: 'C:/a' })
  const stopping = supervisor.stop('A')
  finish()
  assert.equal((await starting).ok, false)
  await stopping
  assert.equal(a.isRunning, false)
  assert.equal(supervisor.has('A'), false)
})

test('shutdown waits for a session lock request and prevents its runtime from starting', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-supervisor-start-stop-'))
  const sessionFile = path.join(root, 'session.jsonl')
  writeFileSync(sessionFile, '{}\n')
  const runtime = new FakeRuntime()
  const supervisor = supervisorOf([runtime])
  const originalLock = properLockfile.lock
  let signalLockRequest!: () => void
  let releaseLockRequest!: () => void
  const lockRequested = new Promise<void>((resolve) => { signalLockRequest = resolve })
  const lockGate = new Promise<void>((resolve) => { releaseLockRequest = resolve })
  properLockfile.lock = async () => {
    signalLockRequest()
    await lockGate
    return async () => {}
  }

  try {
    const starting = supervisor.ensure({
      sessionKey: sessionFile,
      sessionFile,
      cwd: root
    })
    await lockRequested

    let stopResolved = false
    const stopping = supervisor.stop().then(() => { stopResolved = true })
    await Promise.resolve()
    assert.equal(stopResolved, false)

    releaseLockRequest()
    assert.equal((await starting).ok, false)
    await stopping
    assert.equal(runtime.starts, 0)
    assert.equal(supervisor.has(sessionFile), false)
  } finally {
    releaseLockRequest()
    properLockfile.lock = originalLock
    await supervisor.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('app shutdown continues to reject new sessions after the existing sessions have stopped', async () => {
  const first = new FakeRuntime()
  const reopened = new FakeRuntime()
  const late = new FakeRuntime()
  const supervisor = supervisorOf([first, reopened, late])
  const session = { sessionKey: 'A', cwd: 'C:/shutdown-test' }
  try {
    assert.deepEqual(await supervisor.ensure(session), { ok: true })
    await supervisor.stop('A')
    assert.deepEqual(await supervisor.ensure(session), { ok: true })
    assert.equal(reopened.starts, 1)

    await supervisor.stop()
    assert.equal(reopened.stops, 1)
    assert.deepEqual(await supervisor.ensure({ ...session, sessionKey: 'late' }), {
      ok: false, error: 'Pi is shutting down.'
    })
    assert.equal(late.starts, 0)
  } finally {
    await supervisor.stop()
  }
})

test('closing a workspace cancels a runtime that is still waiting for its session-file lock', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-supervisor-workspace-stop-'))
  const sessionFile = path.join(root, 'session.jsonl')
  writeFileSync(sessionFile, '{}\n')
  const runtime = new FakeRuntime()
  const supervisor = supervisorOf([runtime])
  const originalLock = properLockfile.lock
  let signalLockRequest!: () => void
  let releaseLockRequest!: () => void
  const lockRequested = new Promise<void>((resolve) => { signalLockRequest = resolve })
  const lockGate = new Promise<void>((resolve) => { releaseLockRequest = resolve })
  properLockfile.lock = async () => {
    signalLockRequest()
    await lockGate
    return async () => {}
  }

  try {
    const starting = supervisor.ensure({ sessionKey: sessionFile, sessionFile, cwd: root })
    await lockRequested

    const closing = supervisor.stopCwd(root)
    releaseLockRequest()
    await closing

    assert.equal((await starting).ok, false)
    assert.equal(runtime.starts, 0)
    assert.equal(supervisor.has(sessionFile), false)
  } finally {
    releaseLockRequest()
    properLockfile.lock = originalLock
    await supervisor.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Git writes cannot change a directory owned by a background run', async () => {
  const a = new FakeRuntime()
  const supervisor = supervisorOf([a])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/same' })
  await supervisor.request('A', 'prompt')
  let writes = 0
  await assert.rejects(supervisor.withCwdLock('C:/same', async () => { writes += 1 }), /conversation is working/)
  assert.equal(writes, 0)
  a.emit('event', { type: 'agent_settled' })
  await supervisor.withCwdLock('C:/same', async () => { writes += 1 })
  assert.equal(writes, 1)
})

test('separate supervisors share overlapping shared runs and serialize exclusive locks', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-supervisor-cwd-'))
  const lockDirectory = path.join(root, 'cwd-gate')
  const firstRuntime = new FakeRuntime()
  const secondRuntime = new FakeRuntime()
  const first = supervisorOf([firstRuntime], lockDirectory)
  const second = supervisorOf([secondRuntime], lockDirectory)
  t.after(async () => {
    await Promise.all([first.stop(), second.stop()])
    rmSync(root, { recursive: true, force: true })
  })

  await first.ensure({ sessionKey: 'first', cwd: 'C:/shared' })
  await second.ensure({ sessionKey: 'second', cwd: 'C:/shared/nested' })

  // Shared conversation prompts across supervisors run concurrently without blocking.
  await first.request('first', 'prompt')
  await second.request('second', 'prompt')
  assert.equal(firstRuntime.commands.filter(({ command }) => command === 'prompt').length, 1)
  assert.equal(secondRuntime.commands.filter(({ command }) => command === 'prompt').length, 1)

  // Exclusive lock across supervisors waits until both shared runs settle.
  await assert.rejects(first.withCwdLock('C:/shared', async () => {}), /conversation is working/)
  // A settle reaches the gate asynchronously, so the lock is polled instead of
  // slept for: a fixed delay is what made this test fail on a busy machine,
  // where the event had not been folded in yet and the exclusive lock below
  // rejected instead of waiting.
  const waitUntilExclusive = async (): Promise<void> => {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        await first.withCwdLock('C:/shared', async () => {})
        return
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    }
    assert.fail('both shared runs did not settle')
  }
  firstRuntime.emit('event', { type: 'agent_settled' } as PiEvent)
  await new Promise((resolve) => setTimeout(resolve, 25))
  // Only the first conversation settled: the other one still holds the folder.
  await assert.rejects(first.withCwdLock('C:/shared', async () => {}), /conversation is working/)
  secondRuntime.emit('event', { type: 'agent_settled' } as PiEvent)
  await waitUntilExclusive()

  let releaseExclusive!: () => void
  const exclusive = first.withCwdLock('C:/shared', () => new Promise<void>((resolve) => {
    releaseExclusive = resolve
  }))
  const queued = second.request('second', 'prompt')
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(secondRuntime.commands.filter(({ command }) => command === 'prompt').length, 1)

  releaseExclusive()
  await exclusive
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      queued,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('queued prompt did not resume')), 5000)
      })
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
  assert.equal(secondRuntime.commands.filter(({ command }) => command === 'prompt').length, 2)

  await second.stop('second')
  assert.equal(secondRuntime.isRunning, false)
  const probe = new InterprocessCwdGate(lockDirectory)
  let acquired = false
  // A released cross-process lease is visible to another gate a moment later;
  // the budget is generous so a busy machine cannot decide this assertion.
  for (let attempt = 0; attempt < 80 && !acquired; attempt += 1) {
    acquired = await probe.acquire('C:/shared', 'probe', 'exclusive')
    if (!acquired) await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.equal(acquired, true, 'stopping a writer releases its cross-process lease')
  await probe.release('C:/shared')
})

test('a prompt waits for an in-flight desktop write and starts after it finishes', async () => {
  const a = new FakeRuntime()
  const supervisor = supervisorOf([a])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/same' })
  let finish!: () => void
  const writing = supervisor.withCwdLock('C:/same', () => new Promise<void>(resolve => { finish = resolve }))
  const prompt = supervisor.request('A', 'prompt')
  assert.equal(a.commands.length, 0)
  finish()
  await writing
  await prompt
  assert.equal(a.commands[0]?.command, 'prompt')
})

test('a nested prompt waits for a desktop write in its parent directory', async () => {
  const a = new FakeRuntime()
  const supervisor = supervisorOf([a])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/same/nested' })
  let finish!: () => void
  const writing = supervisor.withCwdLock('C:/same', () => new Promise<void>(resolve => { finish = resolve }))
  const prompt = supervisor.request('A', 'prompt')
  assert.equal(a.commands.length, 0)
  finish()
  await writing
  await prompt
  assert.equal(a.commands[0]?.command, 'prompt')
})

test('a queued prompt is rejected when its dispatch preflight no longer passes', async () => {
  const b = new FakeRuntime()
  const supervisor = supervisorOf([b])
  await supervisor.ensure({ sessionKey: 'B', cwd: 'C:/same' })
  let releaseLock!: () => void
  const locking = supervisor.withCwdLock('C:/same', () => new Promise<void>((resolve) => {
    releaseLock = resolve
  }))

  let authorized = true
  const queued = supervisor.request('B', 'prompt', {}, 30_000, undefined, () => {
    if (!authorized) throw new Error('remote device was revoked')
  })
  authorized = false
  releaseLock()
  await locking

  await assert.rejects(queued, /remote device was revoked/)
  assert.equal(b.commands.some((command) => command.command === 'prompt'), false)
  assert.equal(await supervisor.withCwdLock('C:/same', async () => 'released'), 'released')
})

test('an early settlement is not undone by a late prompt acknowledgement', async () => {
  const a = new FakeRuntime()
  const supervisor = supervisorOf([a])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/same' })
  let finish!: (value: unknown) => void
  const request = a.request.bind(a)
  a.request = async <T>(command: string, payload?: Record<string, unknown>) => {
    if (command === 'prompt') return new Promise<T>((resolve) => { finish = value => resolve(value as T) })
    return request<T>(command, payload)
  }
  const starting = supervisor.request('A', 'prompt')
  a.emit('event', { type: 'agent_start' })
  a.emit('event', { type: 'agent_settled' })
  await assert.rejects(
    supervisor.withCwdLock('C:/same', async () => {}),
    /conversation is working/,
    'the pending command still owns its gate'
  )
  finish({ disposition: 'started' })
  await starting
  assert.equal(await supervisor.withCwdLock('C:/same', async () => 'released'), 'released')
})

test('a fork idle timer cannot retire the original session reopened later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const a = new FakeRuntime()
  const b = new FakeRuntime()
  const supervisor = supervisorOf([a, b])
  await supervisor.ensure({ sessionKey: 'A.jsonl', sessionFile: 'A.jsonl', cwd: 'C:/same' })
  a.boundFile = 'fork.jsonl'
  await supervisor.request('A.jsonl', 'fork', { entryId: 'user-1' })
  t.mock.timers.tick(1000)
  await supervisor.ensure({ sessionKey: 'A.jsonl', sessionFile: 'A.jsonl', cwd: 'C:/same' })
  t.mock.timers.tick(599000)
  assert.equal(a.stops, 1, 'the fork has been idle for ten minutes')
  assert.equal(b.stops, 0, 'the reopened original has not reached its deadline')
  await supervisor.stop()
})

test('MAX_IDLE_RUNTIMES cap evicts least-recently-used idle process when exceeded', async () => {
  assert.equal(MAX_IDLE_RUNTIMES, 4)
  const r1 = new FakeRuntime()
  const r2 = new FakeRuntime()
  const r3 = new FakeRuntime()
  const r4 = new FakeRuntime()
  const r5 = new FakeRuntime()

  const supervisor = supervisorOf([r1, r2, r3, r4, r5])

  // Ensure 4 idle runtimes sequentially
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/a' })
  await supervisor.ensure({ sessionKey: 'B', cwd: 'C:/b' })
  await supervisor.ensure({ sessionKey: 'C', cwd: 'C:/c' })
  await supervisor.ensure({ sessionKey: 'D', cwd: 'C:/d' })

  assert.equal(r1.stops, 0)
  assert.equal(r2.stops, 0)
  assert.equal(r3.stops, 0)
  assert.equal(r4.stops, 0)

  // Ensuring 5th idle runtime exceeds MAX_IDLE_RUNTIMES (4)
  await supervisor.ensure({ sessionKey: 'E', cwd: 'C:/e' })

  // r1 was least recently used, so r1 must be evicted
  assert.equal(r1.stops, 1, 'r1 should be evicted as least recently used')
  assert.equal(r2.stops, 0)
  assert.equal(r3.stops, 0)
  assert.equal(r4.stops, 0)
  assert.equal(r5.stops, 0)
  await supervisor.stop()
})

test('LRU eviction does not evict active/running processes', async () => {
  const r1 = new FakeRuntime()
  const r2 = new FakeRuntime()
  const r3 = new FakeRuntime()
  const r4 = new FakeRuntime()
  const r5 = new FakeRuntime()
  const r6 = new FakeRuntime()

  const supervisor = supervisorOf([r1, r2, r3, r4, r5, r6])

  // r1 is started and active
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/a' })
  await supervisor.request('A', 'prompt')
  r1.emit('event', { type: 'agent_start' })
  assert.equal(supervisor.sessionInfo('A')?.running, true)

  // Ensure r2, r3, r4, r5 (now 4 idle runtimes + 1 active running runtime r1)
  await supervisor.ensure({ sessionKey: 'B', cwd: 'C:/b' })
  await supervisor.ensure({ sessionKey: 'C', cwd: 'C:/c' })
  await supervisor.ensure({ sessionKey: 'D', cwd: 'C:/d' })
  await supervisor.ensure({ sessionKey: 'E', cwd: 'C:/e' })

  assert.equal(r1.stops, 0)
  assert.equal(r2.stops, 0)
  assert.equal(r3.stops, 0)
  assert.equal(r4.stops, 0)
  assert.equal(r5.stops, 0)

  // Ensure r6 (would make 5 idle runtimes, exceeding MAX_IDLE_RUNTIMES=4)
  await supervisor.ensure({ sessionKey: 'F', cwd: 'C:/f' })

  // r1 is the oldest accessed runtime, BUT it is running, so it must NOT be evicted!
  assert.equal(r1.stops, 0, 'active running runtime must not be evicted')
  // r2 is the oldest idle runtime, so r2 must be evicted
  assert.equal(r2.stops, 1, 'oldest idle runtime should be evicted')
  assert.equal(r3.stops, 0)
  assert.equal(r4.stops, 0)
  assert.equal(r5.stops, 0)
  assert.equal(r6.stops, 0)

  // Settle r1
  r1.emit('event', { type: 'agent_settled' })
  await supervisor.stop()
})

test('LRU eviction does not evict processes with pending UI approvals', async () => {
  const r1 = new FakeRuntime()
  const r2 = new FakeRuntime()
  const r3 = new FakeRuntime()
  const r4 = new FakeRuntime()
  const r5 = new FakeRuntime()
  const r6 = new FakeRuntime()

  const supervisor = supervisorOf([r1, r2, r3, r4, r5, r6])

  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/a' })
  // r1 has a pending extension UI dialog
  r1.emit('event', { type: 'extension_ui_request', method: 'confirm', id: 'dlg-1' } as PiEvent)

  await supervisor.ensure({ sessionKey: 'B', cwd: 'C:/b' })
  await supervisor.ensure({ sessionKey: 'C', cwd: 'C:/c' })
  await supervisor.ensure({ sessionKey: 'D', cwd: 'C:/d' })
  await supervisor.ensure({ sessionKey: 'E', cwd: 'C:/e' })
  await supervisor.ensure({ sessionKey: 'F', cwd: 'C:/f' })

  // r1 has pending approval, must NOT be evicted even though it is oldest
  assert.equal(r1.stops, 0, 'dialog-holding runtime must not be evicted')
  // r2 was oldest idle, so r2 is evicted
  assert.equal(r2.stops, 1, 'oldest idle runtime without approvals should be evicted')
  await supervisor.stop()
})

test('LRU eviction does not evict processes with queued jobs or holding CWD gate', async () => {
  const r1 = new FakeRuntime()
  const r2 = new FakeRuntime()
  const r3 = new FakeRuntime()
  const r4 = new FakeRuntime()
  const r5 = new FakeRuntime()
  const r6 = new FakeRuntime()
  const r7 = new FakeRuntime()

  const supervisor = supervisorOf([r1, r2, r3, r4, r5, r6, r7])

  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/shared' })
  await supervisor.ensure({ sessionKey: 'B', cwd: 'C:/locked' })
  await supervisor.ensure({ sessionKey: 'C', cwd: 'C:/c' })
  await supervisor.ensure({ sessionKey: 'D', cwd: 'C:/d' })

  // r1 starts writing, holding shared C:/shared gate
  const promptA = supervisor.request('A', 'prompt')
  // r2 queues behind exclusive lock on C:/locked
  let releaseLock!: () => void
  const locking = supervisor.withCwdLock('C:/locked', () => new Promise<void>((resolve) => {
    releaseLock = resolve
  }))
  const promptB = supervisor.request('B', 'prompt')

  // Ensure E and F (at this point, idle runtimes are C, D, E, F = 4 idle runtimes)
  await supervisor.ensure({ sessionKey: 'E', cwd: 'C:/e' })
  await supervisor.ensure({ sessionKey: 'F', cwd: 'C:/f' })

  assert.equal(r3.stops, 0)

  // Ensure G (now 5 idle runtimes: C, D, E, F, G, exceeding MAX_IDLE_RUNTIMES=4)
  await supervisor.ensure({ sessionKey: 'G', cwd: 'C:/g' })

  // Neither r1 (holding gate) nor r2 (queued) should be evicted
  assert.equal(r1.stops, 0, 'gate-holding runtime must not be evicted')
  assert.equal(r2.stops, 0, 'queued runtime must not be evicted')
  // r3 is oldest idle, so r3 is evicted
  assert.equal(r3.stops, 1, 'oldest idle runtime without lease/queue should be evicted')

  // Clean up
  r1.emit('event', { type: 'agent_settled' })
  releaseLock()
  await locking
  await promptB
  r2.emit('event', { type: 'agent_settled' })
  await promptA
  await supervisor.stop()
})

test('LRU eviction never evicts 5+ concurrently running conversations in the same project', async () => {
  const activeCount = MAX_IDLE_RUNTIMES + 2
  const active = Array.from({ length: activeCount }, () => new FakeRuntime())
  const idle = [new FakeRuntime(), new FakeRuntime(), new FakeRuntime(), new FakeRuntime(), new FakeRuntime()]
  const supervisor = supervisorOf([...active, ...idle])

  for (let i = 0; i < activeCount; i += 1) {
    await supervisor.ensure({ sessionKey: `same-${i}`, cwd: 'C:/same-project' })
    await supervisor.request(`same-${i}`, 'prompt', { message: `work-${i}` })
    active[i].emit('event', { type: 'agent_start' })
  }

  for (let i = 0; i < idle.length; i += 1) {
    await supervisor.ensure({ sessionKey: `idle-${i}`, cwd: `C:/idle-${i}` })
  }

  assert.equal(active.every((r) => r.stops === 0), true, 'none of the concurrent same-cwd active runtimes may be evicted')
  assert.equal(idle[0].stops, 1, 'oldest idle runtime should still be evicted')

  for (const r of active) r.emit('event', { type: 'agent_settled' })
  await supervisor.stop()
})

test('accessing an older idle runtime refreshes its LRU position', async () => {
  const r1 = new FakeRuntime()
  const r2 = new FakeRuntime()
  const r3 = new FakeRuntime()
  const r4 = new FakeRuntime()
  const r5 = new FakeRuntime()

  const supervisor = supervisorOf([r1, r2, r3, r4, r5])

  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/a' })
  await supervisor.ensure({ sessionKey: 'B', cwd: 'C:/b' })
  await supervisor.ensure({ sessionKey: 'C', cwd: 'C:/c' })
  await supervisor.ensure({ sessionKey: 'D', cwd: 'C:/d' })

  // Touch A again via ensure so its lastAccessed is refreshed to be the newest
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/a' })

  // Now ensure E (5th idle runtime)
  await supervisor.ensure({ sessionKey: 'E', cwd: 'C:/e' })

  // A was refreshed, so B is now the least recently used idle runtime!
  assert.equal(r1.stops, 0, 'touched runtime A must not be evicted')
  assert.equal(r2.stops, 1, 'unrefreshed runtime B should be evicted as least recently used')
  assert.equal(r3.stops, 0)
  assert.equal(r4.stops, 0)
  assert.equal(r5.stops, 0)
  await supervisor.stop()
})

test('supervisor emits attributed stderr with ownerId and line', async () => {
  const r1 = new FakeRuntime()
  const supervisor = supervisorOf([r1])
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/a' })

  const received: { ownerId: string; line: string }[] = []
  supervisor.on('stderr', (payload) => {
    received.push(payload)
  })

  r1.emit('stderr', 'test diagnostic message')
  assert.equal(received.length, 1)
  assert.deepEqual(received[0], { ownerId: 'A', line: 'test diagnostic message' })
  await supervisor.stop()
})

test('respondUi refreshes LRU timestamp to protect active dialog responder from eviction', async () => {
  const r1 = new FakeRuntime()
  const r2 = new FakeRuntime()
  const r3 = new FakeRuntime()
  const r4 = new FakeRuntime()
  const r5 = new FakeRuntime()

  const supervisor = supervisorOf([r1, r2, r3, r4, r5])

  // Boot 4 idle runtimes: A, B, C, D in order (initial LRU order: A oldest, D newest)
  await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/a' })
  await supervisor.ensure({ sessionKey: 'B', cwd: 'C:/b' })
  await supervisor.ensure({ sessionKey: 'C', cwd: 'C:/c' })
  await supervisor.ensure({ sessionKey: 'D', cwd: 'C:/d' })

  // Session A emits an extension dialog request
  r1.emit('event', {
    type: 'extension_ui_request',
    method: 'confirm',
    id: 'dlg-1'
  } as PiEvent)

  // User responds to the dialog on session A
  supervisor.respondUi('A', 'dlg-1', { confirmed: true })

  // Session A was just interacted with, so its lastAccessed must now be NEWER than B, C, D.
  // Now ensure session E (5th idle runtime, exceeds MAX_IDLE_RUNTIMES = 4)
  await supervisor.ensure({ sessionKey: 'E', cwd: 'C:/e' })
  const deadlineE = Date.now() + 500
  while (Date.now() < deadlineE && r2.stops === 0) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }

  // In correct LRU order: B (oldest untouched) is evicted. A must NOT be evicted!
  assert.equal(r1.stops, 0, 'touched runtime A via respondUi must NOT be evicted')
  assert.equal(r2.stops, 1, 'unrefreshed runtime B must be evicted as least recently used')
  assert.equal(r3.stops, 0)
  assert.equal(r4.stops, 0)
  assert.equal(r5.stops, 0)

  await supervisor.stop()
})

test('concurrent in-flight ensure() calls are protected from LRU pruning during boot', async () => {
  const count = 10
  const runtimes: FakeRuntime[] = Array.from({ length: count }, () => new FakeRuntime())
  const supervisor = supervisorOf(runtimes)

  // Launch 10 concurrent ensure calls across distinct sessions
  const promises = runtimes.map((_, i) =>
    supervisor.ensure({ sessionKey: `session-${i}`, cwd: `C:/cwd-${i}` })
  )

  const results = await Promise.all(promises)
  const failures = results.map((res, i) => ({ i, res })).filter((x) => !x.res.ok)

  assert.equal(
    failures.length,
    0,
    `Concurrent ensure() failed for ${failures.length} sessions! Failures: ${JSON.stringify(failures)}`
  )

  // Verify all 10 runtimes started
  for (let i = 0; i < count; i++) {
    assert.equal(runtimes[i].starts, 1, `session-${i} must have started exactly once`)
  }

  // After all boots have finished, verify idle cap is enforced
  const deadline = Date.now() + 1000
  while (Date.now() < deadline && runtimes.filter((r) => r.isRunning).length > MAX_IDLE_RUNTIMES) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const runningCount = runtimes.filter((r) => r.isRunning).length
  assert.ok(
    runningCount <= MAX_IDLE_RUNTIMES,
    `Running idle runtimes (${runningCount}) must be <= MAX_IDLE_RUNTIMES (${MAX_IDLE_RUNTIMES})`
  )

  await supervisor.stop()
})

test('settled runtimes enforce the idle cap after releasing cross-process project locks', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-lru-release-'))
  const runtimes = Array.from({ length: MAX_IDLE_RUNTIMES + 1 }, () => new FakeRuntime())
  const supervisor = supervisorOf(runtimes, path.join(root, 'locks'))
  t.after(async () => {
    await supervisor.stop()
    rmSync(root, { recursive: true, force: true })
  })

  for (let index = 0; index < runtimes.length; index += 1) {
    const key = `active-${index}`
    await supervisor.ensure({ sessionKey: key, cwd: path.join(root, `project-${index}`) })
    await supervisor.request(key, 'prompt', { message: 'Work' })
  }
  assert.equal(runtimes.filter(runtime => runtime.isRunning).length, runtimes.length)
  for (const runtime of runtimes) runtime.emit('event', { type: 'agent_settled', aborted: false } as PiEvent)

  const deadline = Date.now() + 2000
  while (runtimes.filter(runtime => runtime.isRunning).length > MAX_IDLE_RUNTIMES && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(runtimes.filter(runtime => runtime.isRunning).length, MAX_IDLE_RUNTIMES)
})

test('prewarm-only idle runtimes are evicted before user-activated idle runtimes', async () => {
  const active1 = new FakeRuntime()
  const active2 = new FakeRuntime()
  const active3 = new FakeRuntime()
  const prewarm1 = new FakeRuntime()
  const prewarm2 = new FakeRuntime()
  const active4 = new FakeRuntime()
  const supervisor = supervisorOf([active1, active2, active3, prewarm1, prewarm2, active4])

  // Start 3 user-activated idle runtimes (oldest timestamps) + 1 prewarm-only runtime (= MAX_IDLE_RUNTIMES = 4)
  await supervisor.ensure({ sessionKey: 'u1', cwd: 'C:/u1' })
  await supervisor.ensure({ sessionKey: 'u2', cwd: 'C:/u2' })
  await supervisor.ensure({ sessionKey: 'u3', cwd: 'C:/u3' })
  await supervisor.ensure({ sessionKey: 'p1', cwd: 'C:/p1', prewarm: true })
  await new Promise((resolve) => setTimeout(resolve, 5))

  // Adding p2 (5th idle) must evict newer prewarm-only p1 rather than older user-activated u1
  await supervisor.ensure({ sessionKey: 'p2', cwd: 'C:/p2', prewarm: true })
  const deadline1 = Date.now() + 1000
  while (prewarm1.stops === 0 && Date.now() < deadline1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(prewarm1.stops, 1, 'prewarm-only runtime p1 must be evicted before older user-activated u1')
  assert.equal(active1.stops, 0)

  // Promote p2 to user-activated, then add u4 -> now oldest active u1 is evicted and p2 survives
  await supervisor.ensure({ sessionKey: 'p2', cwd: 'C:/p2', prewarm: false })
  await new Promise((resolve) => setTimeout(resolve, 5))
  await supervisor.ensure({ sessionKey: 'u4', cwd: 'C:/u4' })

  const deadline2 = Date.now() + 1000
  while (
    [active1, active2, active3, prewarm2, active4].filter((r) => r.isRunning).length > MAX_IDLE_RUNTIMES &&
    Date.now() < deadline2
  ) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }

  assert.equal(active1.stops, 1, 'oldest active runtime u1 should be evicted once p2 was promoted')
  assert.equal(prewarm2.stops, 0, 'promoted runtime must not be evicted before LRU active')
  assert.equal(active4.stops, 0)
  await supervisor.stop()
})

test('a prompt that expires in the RPC write queue releases the directory before Pi reads stdin', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-rpc-queue-timeout-'))
  const releaseInput = path.join(dir, 'read-stdin')
  const fixture = String.raw`
    const fs = require('node:fs');
    const received = [];
    const timer = setInterval(() => {
      if (!fs.existsSync('read-stdin')) return;
      clearInterval(timer);
      let buffer = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => {
        buffer += chunk;
        let newline;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const request = JSON.parse(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          received.push(request.type);
          if (request.type === 'probe') {
            process.stdout.write(JSON.stringify({ type: 'response', id: request.id, success: true, data: received }) + '\n');
          }
        }
      });
    }, 10);`
  const client = new PiRpcClient({ command: process.execPath, args: ['-e', fixture], cwd: dir })
  const runtime = new FakeRuntime()
  runtime.settleOnAbort = true
  const originalRequest = runtime.request.bind(runtime)
  runtime.request = <T = unknown>(command: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<T> =>
    command === 'prompt' ? client.request<T>({ ...payload, type: command }, timeoutMs) : originalRequest<T>(command, payload)
  const supervisor = supervisorOf([runtime], path.join(dir, 'locks'))
  const sessionKey = 'draft:queue-timeout'
  try {
    client.start()
    assert.deepEqual(await supervisor.ensure({ sessionKey, cwd: dir }), { ok: true })
    client.notify({ type: 'pressure', value: 'x'.repeat(4 * 1024 * 1024) })
    await assert.rejects(() => supervisor.request(sessionKey, 'prompt', { message: 'expire' }, 100), /Timed out/)
    assert.equal(await supervisor.withCwdLock(dir, async () => 'released'), 'released')
    assert.equal(supervisor.sessionInfo(sessionKey)?.running, false)

    writeFileSync(releaseInput, '')
    assert.deepEqual(await client.request({ type: 'probe' }, 5000), ['pressure', 'probe'])
  } finally {
    writeFileSync(releaseInput, '')
    await client.stop()
    await supervisor.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('queued runtime requests wait cleanly past 300ms external contention, emit queue metadata, and dispatch concurrently in FIFO order', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-supervisor-fifo-'))
  const lockDir = path.join(root, 'locks')
  const projectDir = path.join(root, 'project')
  const externalGate = new InterprocessCwdGate(lockDir)
  assert.equal(externalGate.acquire(projectDir, 'other-process', 'exclusive'), true)

  const order: string[] = []
  const makePromptRuntime = (label: string) => {
    const rt = new FakeRuntime()
    const orig = rt.request.bind(rt)
    rt.request = async <T = unknown>(command: string, payload?: Record<string, unknown>): Promise<T> => {
      if (command === 'prompt') order.push(label)
      return orig<T>(command, payload)
    }
    return rt
  }
  const r1 = makePromptRuntime('first')
  const r2 = makePromptRuntime('second')
  const supervisor = supervisorOf([r1, r2], lockDir)
  t.after(async () => {
    await externalGate.release(projectDir)
    await supervisor.stop()
    rmSync(root, { recursive: true, force: true })
  })

  const queueEvents: RuntimeQueueEvent[] = []
  supervisor.on('queued', (ev: RuntimeQueueEvent) => queueEvents.push(ev))

  await supervisor.ensure({ sessionKey: 's1', cwd: projectDir })
  await supervisor.ensure({ sessionKey: 's2', cwd: projectDir })

  const p1 = supervisor.request('s1', 'prompt', { message: '1' })
  const p2 = supervisor.request('s2', 'prompt', { message: '2' })

  // Exceed the previous 300ms timeout while external exclusive holder owns lock
  await new Promise((resolve) => setTimeout(resolve, 350))
  assert.deepEqual(order, [], 'neither queued prompt may execute while external exclusive holder owns cwd')
  assert.ok(
    queueEvents.some((e) => e.ownerId === 's1' && e.queued === true && e.externalHolder === true && e.position === 1)
  )
  assert.ok(
    queueEvents.some((e) => e.ownerId === 's2' && e.queued === true && e.externalHolder === true && e.position === 2)
  )

  await externalGate.release(projectDir)
  await Promise.all([p1, p2])
  assert.deepEqual(order, ['first', 'second'], 'both queued shared prompts dispatch concurrently in FIFO order')
  assert.ok(queueEvents.some((e) => e.ownerId === 's1' && e.queued === false))
  assert.ok(queueEvents.some((e) => e.ownerId === 's2' && e.queued === false))
  r1.emit('event', { type: 'agent_settled', aborted: false } as PiEvent)
  r2.emit('event', { type: 'agent_settled', aborted: false } as PiEvent)
})

test('rename waits for an in-flight start before calling set_session_name', async () => {
  const runtime = new FakeRuntime()
  let releaseStart!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseStart = resolve
  })
  const origStart = runtime.start.bind(runtime)
  runtime.start = async (options) => {
    await gate
    return origStart(options)
  }

  const supervisor = supervisorOf([runtime])
  const sessionFile = 'C:/sessions/booting.jsonl'
  const startPromise = supervisor.ensure({ sessionKey: sessionFile, cwd: 'C:/boot', sessionFile })
  const renamePromise = supervisor.rename(sessionFile, 'Renamed During Boot')

  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(runtime.commands.length, 0)

  releaseStart()
  await startPromise
  const ok = await renamePromise
  assert.equal(ok, true)
  assert.equal(
    runtime.commands.some((c) => c.command === 'set_session_name' && c.payload.name === 'Renamed During Boot'),
    true
  )
  await supervisor.stop()
})

test('explicit PiRpcCommandError on prompt and failed bash commands do not wedge activity.running or CwdGate', async () => {
  const runtime = new FakeRuntime()
  const originalRequest = runtime.request.bind(runtime)
  runtime.request = async <T = unknown>(command: string, payload?: Record<string, unknown>): Promise<T> => {
    if (command === 'prompt') {
      throw new PiRpcCommandError('No model configured', 'prompt')
    }
    if (command === 'bash') {
      throw new Error('Command timed out')
    }
    return originalRequest<T>(command, payload)
  }
  const supervisor = supervisorOf([runtime])
  await supervisor.ensure({ sessionKey: 'rpc-err', cwd: 'C:/rpc-err' })

  await assert.rejects(() => supervisor.request('rpc-err', 'prompt', { message: 'hi' }), /No model configured/)
  assert.equal(supervisor.sessionInfo('rpc-err')?.running, false)
  assert.equal(await supervisor.withCwdLock('C:/rpc-err', async () => 'git-ok-after-prompt-error'), 'git-ok-after-prompt-error')

  await assert.rejects(() => supervisor.request('rpc-err', 'bash', { command: 'echo hi' }), /Command timed out/)
  assert.equal(supervisor.sessionInfo('rpc-err')?.running, false)
  assert.equal(await supervisor.withCwdLock('C:/rpc-err', async () => 'git-ok-after-bash-error'), 'git-ok-after-bash-error')

  await supervisor.stop()
})

test('Git waits for cwd lock release when the settling draft binds to its file', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-supervisor-retarget-release-'))
  const lockDir = path.join(root, 'locks')
  const projectDir = path.join(root, 'project')
  const sessionFile = path.join(root, 'rebound.jsonl')
  const runtime = new FakeRuntime()
  const supervisor = supervisorOf([runtime], lockDir)
  t.after(async () => {
    await supervisor.stop()
    rmSync(root, { recursive: true, force: true })
  })

  await supervisor.ensure({ sessionKey: 'draft:1', cwd: projectDir })
  await supervisor.request('draft:1', 'prompt', { message: 'start' })

  // Hold interprocess releaseOwner so we can trigger bindFile mid-release.
  const gate = (supervisor as unknown as { interprocessGate: InterprocessCwdGate }).interprocessGate
  const origReleaseOwner = gate.releaseOwner.bind(gate)
  const releaseEntered = Promise.withResolvers<void>()
  const resumeRelease = Promise.withResolvers<void>()
  gate.releaseOwner = async (ownerId: string) => {
    gate.releaseOwner = origReleaseOwner
    releaseEntered.resolve()
    await resumeRelease.promise
    return origReleaseOwner(ownerId)
  }

  let writing: Promise<string>
  try {
    runtime.emit('event', { type: 'agent_settled', aborted: false } as PiEvent)
    await releaseEntered.promise

    runtime.boundFile = sessionFile
    await supervisor.request('draft:1', 'get_state')

    let wrote = false
    writing = supervisor.withCwdLock(projectDir, async () => {
      wrote = true
      return 'unlocked-after-rebind'
    })
    await Promise.resolve()
    assert.equal(wrote, false, 'Git must wait while the shared lease is still held')
  } finally {
    resumeRelease.resolve()
  }

  assert.equal(await writing, 'unlocked-after-rebind')
})

for (const ending of ['settled', 'stopped'] as const) {
  test(`a ${ending} conversation retries its directory release after the runtime forks`, { timeout: 8000 }, async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'pi-supervisor-settled-release-retry-'))
    const runtime = new FakeRuntime()
    const replacement = new FakeRuntime()
    const supervisor = supervisorOf([runtime, replacement], root)
    t.after(async () => {
      await supervisor.stop()
      rmSync(root, { recursive: true, force: true })
    })
    await supervisor.ensure({ sessionKey: 'original.jsonl', sessionFile: 'original.jsonl', cwd: root })
    await supervisor.request('original.jsonl', 'prompt', { message: 'start' })

    const gate = (supervisor as unknown as { interprocessGate: InterprocessCwdGate }).interprocessGate
    const releaseOwner = gate.releaseOwner.bind(gate)
    const releaseFailed = Promise.withResolvers<void>()
    let unavailable = true
    t.mock.method(gate, 'releaseOwner', async (ownerId: string) => {
      if (unavailable) {
        releaseFailed.resolve()
        throw Object.assign(new Error('Registry temporarily unavailable'), { code: 'EBUSY' })
      }
      await releaseOwner(ownerId)
    })

    try {
      if (ending === 'settled') {
        runtime.emit('event', { type: 'agent_settled', aborted: false } as PiEvent)
        await releaseFailed.promise
        runtime.boundFile = 'forked.jsonl'
      } else {
        await supervisor.stop('original.jsonl')
        assert.equal(supervisor.has('original.jsonl'), false)
        await supervisor.ensure({ sessionKey: 'original.jsonl', sessionFile: 'original.jsonl', cwd: root })
        replacement.boundFile = 'forked.jsonl'
      }
      await supervisor.request('original.jsonl', 'fork', { entryId: 'user-1' })
      assert.equal(supervisor.has('original.jsonl'), false)
      assert.equal(supervisor.has('forked.jsonl'), true)
      await assert.rejects(supervisor.withCwdLock(root, async () => 'locked'), /conversation is working/)
    } finally {
      unavailable = false
    }

    const probe = new InterprocessCwdGate(root)
    const deadline = Date.now() + 2500
    let acquired = false
    while (!acquired && Date.now() < deadline) {
      acquired = probe.acquire(root, 'git-probe', 'exclusive')
      if (!acquired) await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.equal(acquired, true, 'the completed conversation should release its cross-process lease after recovery')
    await probe.releaseOwner('git-probe')
    assert.equal(await supervisor.withCwdLock(root, async () => 'unlocked'), 'unlocked')
  })
}

for (const outcome of ['succeeds', 'fails'] as const) {
  test(`a Git write that ${outcome} keeps its result and retries releasing an unreadable directory registry`, { timeout: 8000 }, async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'pi-supervisor-git-release-retry-'))
    const runtime = new FakeRuntime()
    const supervisor = supervisorOf([runtime], root)
    t.after(async () => {
      await supervisor.stop()
      rmSync(root, { recursive: true, force: true })
    })
    await supervisor.ensure({ sessionKey: 'chat', cwd: root })
    const gate = (supervisor as unknown as { interprocessGate: InterprocessCwdGate }).interprocessGate
    const externalGate = new InterprocessCwdGate(root)
    const releaseOwner = gate.releaseOwner.bind(gate)
    const unreadable = Object.assign(new Error('Registry temporarily unavailable'), { code: 'EBUSY' })
    let failedReleases = 0
    let unavailable = true
    const retryFailed = Promise.withResolvers<void>()
    t.mock.method(gate, 'releaseOwner', async (ownerId: string) => {
      if (unavailable) {
        failedReleases += 1
        if (failedReleases === 2) retryFailed.resolve()
        throw unreadable
      }
      await releaseOwner(ownerId)
    })
    let queued: Promise<unknown> | undefined
    let writes = 0
    const gitError = new Error('Git operation failed')
    try {
      const operation = supervisor.withCwdLock(root, async () => {
        writes += 1
        queued = supervisor.request('chat', 'prompt', { message: 'waiting for Git' })
        void queued.catch(() => {})
        if (outcome === 'fails') throw gitError
        return 'git-result'
      })
      if (outcome === 'fails') await assert.rejects(operation, (error) => error === gitError)
      else assert.equal(await operation, 'git-result')
      await retryFailed.promise
      assert.equal(externalGate.acquire(root, 'other-git', 'exclusive'), false)
      assert.equal(runtime.commands.some(({ command }) => command === 'prompt'), false)
    } finally {
      unavailable = false
    }

    assert.deepEqual(await queued, { disposition: 'started' })
    assert.equal(writes, 1)
    await supervisor.stop('chat')
    assert.equal(await supervisor.withCwdLock(root, async () => 'unlocked'), 'unlocked')
  })
}

const rekeysOf = (supervisor: SessionSupervisor) => {
  const events: { from: string; to: string }[] = []
  supervisor.on('rekey', (payload: { from: string; to: string }) => events.push({ from: payload.from, to: payload.to }))
  return events
}

test('a warm draft validates its workspace, binds once and sends exactly one prompt', async () => {
  const runtime = new FakeRuntime()
  runtime.boundFile = 'C:/sessions/warm-prompt.jsonl'
  const supervisor = supervisorOf([runtime])
  const rekeys = rekeysOf(supervisor)
  const key = 'draft:warm-prompt'
  const send = (cwd = 'C:/a') => supervisor.promptPrewarmed(key, 'hello', 'steer', async () => cwd)
  try {
    assert.equal(await send(), null)
    await supervisor.ensure({ sessionKey: key, cwd: 'C:/a', prewarm: true })
    assert.equal(await send('C:/b'), null)
    await assert.rejects(supervisor.promptPrewarmed(key, 'hello', 'steer', async () => {
      throw new Error('workspace removed')
    }), /workspace removed/)
    assert.deepEqual(runtime.commands, [])
    assert.deepEqual(rekeys, [])
    assert.deepEqual(await send(), { disposition: 'started' })
    assert.deepEqual(rekeys, [{ from: key, to: runtime.boundFile }])
    assert.equal(await send(), null)
    assert.deepEqual(runtime.commands.filter(c => c.command === 'prompt'), [
      { command: 'prompt', payload: { message: 'hello', streamingBehavior: 'steer' } }
    ])
  } finally {
    runtime.emit('event', { type: 'agent_settled' })
    await supervisor.stop()
  }
})

test('a warm saved chat only submits to the same idle process and its reserved file', async () => {
  const runtime = new FakeRuntime()
  const replacement = new FakeRuntime()
  const supervisor = supervisorOf([runtime, replacement])
  const key = 'C:/sessions/existing.jsonl'
  const options = { sessionKey: key, sessionFile: key, cwd: 'C:/a' }
  const send = (check = async () => options.cwd) =>
    supervisor.promptPrewarmed(key, 'next', 'followUp', check)
  try {
    assert.equal(await send(), null)
    assert.equal(runtime.starts, 0)
    await supervisor.ensure(options)
    assert.equal(await send(async () => 'C:/other'), null)
    runtime.status.sessionFile = 'C:/sessions/different.jsonl'
    assert.equal(await send(), null)
    runtime.status.sessionFile = key
    assert.deepEqual(runtime.commands, [])
    assert.deepEqual(await send(), { disposition: 'started' })
    assert.equal(await send(), null, 'a busy run keeps the interjection path')
    assert.deepEqual(runtime.commands.filter(c => c.command === 'prompt'), [
      { command: 'prompt', payload: { message: 'next', streamingBehavior: 'followUp' } }
    ])
    runtime.emit('event', { type: 'agent_settled', aborted: false })
    const check = Promise.withResolvers<string>()
    const waiting = send(() => check.promise)
    await supervisor.stop(key)
    await supervisor.ensure(options)
    check.resolve(options.cwd)
    assert.equal(await waiting, null)
    assert.deepEqual(replacement.commands, [])
  } finally {
    await supervisor.stop()
  }
})

test('recall or abort during warm draft validation prevents submission', async () => {
  for (const command of ['clear_queue', 'abort']) {
    const runtime = new FakeRuntime()
    const supervisor = supervisorOf([runtime])
    const key = 'draft:cancel-before-prompt'
    try {
      await supervisor.ensure({ sessionKey: key, cwd: 'C:/a', prewarm: true })
      const check = Promise.withResolvers<string>()
      const send = supervisor.promptPrewarmed(key, 'hello', 'followUp', () => check.promise)
      await supervisor.request(key, command)
      check.resolve('C:/a')
      assert.deepEqual(await send, { disposition: 'handled', cancelled: true })
      assert.ok(!runtime.commands.some(c => c.command === 'prompt'))
    } finally {
      await supervisor.stop()
    }
  }
})

test('a speculative start does not bind a new chat to the file Pi only announced', async () => {
  const runtime = new FakeRuntime()
  runtime.boundFile = 'C:/sessions/announced.jsonl'
  const supervisor = supervisorOf([runtime])
  const rekeys = rekeysOf(supervisor)

  assert.deepEqual(await supervisor.ensure({ sessionKey: 'draft:1', cwd: 'C:/a', prewarm: true }), { ok: true })
  assert.deepEqual(rekeys, [], 'a speculative start renamed the draft to a file nobody wrote')
  assert.equal(supervisor.has('draft:1'), true)
  assert.equal(supervisor.has('C:/sessions/announced.jsonl'), false)

  // Reading the state back is a read, not the reader taking the chat over.
  await supervisor.request('draft:1', 'get_state')
  assert.deepEqual(rekeys, [], 'a state read bound the speculative draft')

  // The first real use binds it, before the prompt can be written.
  assert.deepEqual(await supervisor.ensure({ sessionKey: 'draft:1', cwd: 'C:/a' }), { ok: true })
  assert.deepEqual(rekeys, [{ from: 'draft:1', to: 'C:/sessions/announced.jsonl' }])
  assert.equal(supervisor.has('C:/sessions/announced.jsonl'), true)
})

test('a send that joins a warming new chat binds it once, after that start settles', async () => {
  const runtime = new FakeRuntime()
  runtime.boundFile = 'C:/sessions/joined.jsonl'
  const supervisor = supervisorOf([runtime])
  const rekeys = rekeysOf(supervisor)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const start = runtime.start.bind(runtime)
  runtime.start = async (options: RuntimeStartOptions) => {
    entered.resolve()
    await release.promise
    return start(options)
  }

  const warm = supervisor.ensure({ sessionKey: 'draft:9', cwd: 'C:/a', prewarm: true })
  await entered.promise
  const send = supervisor.ensure({ sessionKey: 'draft:9', cwd: 'C:/a' })
  release.resolve()

  assert.deepEqual(await warm, { ok: true })
  assert.deepEqual(await send, { ok: true })
  assert.equal(runtime.starts, 1, 'the send started a second process next to the warming one')
  assert.deepEqual(rekeys, [{ from: 'draft:9', to: 'C:/sessions/joined.jsonl' }],
    'the joined start did not bind the chat exactly once')
})

test('acquireSessionFileLock coalesces same-owner calls, rejects different owners, and releases if stopped mid-lock', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-supervisor-lock-race-'))
  const fileA = path.join(dir, 'session-a.jsonl')
  const fileB = path.join(dir, 'session-b.jsonl')
  writeFileSync(fileA, '{"type":"session"}\n', 'utf8')
  writeFileSync(fileB, '{"type":"session"}\n', 'utf8')

  const runtimeA = new FakeRuntime()
  runtimeA.boundFile = fileA
  const runtimeB = new FakeRuntime()
  runtimeB.boundFile = fileB
  const supervisor = supervisorOf([runtimeA, runtimeB])
  t.after(async () => {
    await supervisor.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  // Prewarm draft A so fileA is announced (not yet locked).
  assert.deepEqual(await supervisor.ensure({ sessionKey: 'draft:a', cwd: dir, prewarm: true }), { ok: true })
  const originalLock = properLockfile.lock.bind(properLockfile)
  const firstEntered = Promise.withResolvers<void>()
  const releaseFirst = Promise.withResolvers<void>()
  let lockCallsForA = 0
  let releasedForB = 0
  const bEntered = Promise.withResolvers<void>()
  const releaseB = Promise.withResolvers<void>()

  t.mock.method(properLockfile, 'lock', async (target: string, options?: Parameters<typeof originalLock>[1]) => {
    if (target.toLowerCase() === fileA.replace(/\\/g, '/').toLowerCase()) {
      lockCallsForA += 1
      firstEntered.resolve()
      await releaseFirst.promise
      return originalLock(target, options)
    }
    if (target.toLowerCase() === fileB.replace(/\\/g, '/').toLowerCase()) {
      bEntered.resolve()
      await releaseB.promise
      const release = await originalLock(target, options)
      return async () => {
        releasedForB += 1
        return release()
      }
    }
    return originalLock(target, options)
  })

  // Concurrent same-owner prompt + ensure on prewarmed draft A coalesce onto one properLockfile.lock call.
  const promptA = supervisor.request('draft:a', 'prompt', { message: 'hi' })
  await firstEntered.promise
  const ensureA = supervisor.ensure({ sessionKey: 'draft:a', cwd: dir })
  // A different owner trying to mutate fileA while the lock is in flight is immediately rejected.
  await assert.rejects(
    supervisor.withSessionFileMutation(fileA, async () => 'nope'),
    SessionFileLockError
  )
  releaseFirst.resolve()
  await Promise.all([promptA, ensureA])
  assert.equal(lockCallsForA, 1, 'same-owner concurrent lock acquisitions must coalesce')
  assert.equal(supervisor.has(fileA), true, 'live session must not be killed by same-owner ELOCKED')

  // Stopping while dispatchRequest awaits properLockfile.lock must immediately release the lock on completion.
  assert.deepEqual(await supervisor.ensure({ sessionKey: 'draft:b', cwd: dir, prewarm: true }), { ok: true })
  const promptB = supervisor.request('draft:b', 'prompt', { message: 'race stop' })
  await bEntered.promise
  const stoppingB = supervisor.stop('draft:b')
  releaseB.resolve()
  await assert.rejects(promptB, /not running|shutting down/i)
  await stoppingB
  assert.equal(releasedForB, 1, 'lock acquired during stop must be released immediately')
  // Confirm the file is no longer locked on disk.
  const probe = await supervisor.withSessionFileMutation(fileB, async () => 'unlocked')
  assert.equal(probe, 'unlocked')
})

test('claimReadyStandby registers in starting so concurrent ensure waits and mid-bind stop aborts cleanly', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-standby-claim-race-'))
  const file1 = path.join(dir, 'standby-1.jsonl')
  const file2 = path.join(dir, 'standby-2.jsonl')
  writeFileSync(file1, '{"type":"session"}\n', 'utf8')
  writeFileSync(file2, '{"type":"session"}\n', 'utf8')

  const r1 = new FakeRuntime()
  r1.boundFile = file1
  const r2 = new FakeRuntime()
  r2.boundFile = file2
  const supervisor = supervisorOf([r1, r2])
  t.after(async () => {
    await supervisor.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  const originalLock = properLockfile.lock.bind(properLockfile)
  const gate1Entered = Promise.withResolvers<void>()
  const gate1Release = Promise.withResolvers<void>()
  const gate2Entered = Promise.withResolvers<void>()
  const gate2Release = Promise.withResolvers<void>()
  t.mock.method(properLockfile, 'lock', async (target: string, options?: Parameters<typeof originalLock>[1]) => {
    if (target.toLowerCase() === file1.replace(/\\/g, '/').toLowerCase()) {
      gate1Entered.resolve()
      await gate1Release.promise
    } else if (target.toLowerCase() === file2.replace(/\\/g, '/').toLowerCase()) {
      gate2Entered.resolve()
      await gate2Release.promise
    }
    return originalLock(target, options)
  })

  // Case 1: Concurrent ensure() must wait until claimReadyStandby finishes bindFile.
  assert.equal(supervisor.prebootStandby({ cwd: dir }), true)
  assert.equal(await supervisor.waitForStandby(), true)
  const firstClaim = supervisor.ensure({ sessionKey: 'draft:claim-1', cwd: dir })
  await gate1Entered.promise
  assert.equal(supervisor.isReadyMatch({ sessionKey: 'draft:claim-1', cwd: dir }), false)
  let secondSettled = false
  const secondClaim = supervisor.ensure({ sessionKey: 'draft:claim-1', cwd: dir }).then((res) => {
    secondSettled = true
    return res
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(secondSettled, false, 'concurrent ensure must wait for in-flight claimReadyStandby bindFile')
  gate1Release.resolve()
  assert.deepEqual(await firstClaim, { ok: true })
  assert.deepEqual(await secondClaim, { ok: true })
  assert.equal(supervisor.has(file1), true)

  // Case 2: stop(id) during claimReadyStandby bindFile suppresses status/events and returns { ok: false }.
  assert.equal(supervisor.prebootStandby({ cwd: dir }), true)
  assert.equal(await supervisor.waitForStandby(), true)
  r2.emit('event', { type: 'extension_ui_request', method: 'setStatus', statusKey: 'pi-desktop-mode', statusText: 'default' } as PiEvent)
  const statuses: RuntimeStatus[] = []
  const events: PiEvent[] = []
  supervisor.on('status', (payload: { ownerId: string; status: RuntimeStatus }) => {
    if (payload.ownerId === 'draft:claim-2' || payload.ownerId === file2) statuses.push(payload.status)
  })
  supervisor.on('event', (payload: { ownerId: string; event: PiEvent }) => {
    if (payload.ownerId === 'draft:claim-2' || payload.ownerId === file2) events.push(payload.event)
  })

  const claiming2 = supervisor.ensure({ sessionKey: 'draft:claim-2', cwd: dir })
  await gate2Entered.promise
  const stopping2 = supervisor.stop('draft:claim-2')
  gate2Release.resolve()
  assert.deepEqual(await claiming2, { ok: false })
  await stopping2
  assert.deepEqual(statuses, [], 'stopped standby claim must not emit ready status')
  assert.deepEqual(events, [], 'stopped standby claim must not replay buffered events')
  assert.equal(supervisor.has('draft:claim-2'), false)
  assert.equal(supervisor.has(file2), false)
})

test('boot retires an errored non-running runtime before spawning a replacement so running and CwdGate do not strand', async () => {
  const first = new FakeRuntime()
  const replacement = new FakeRuntime()
  const supervisor = supervisorOf([first, replacement])
  try {
    assert.deepEqual(await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/crash-restart' }), { ok: true })
    await supervisor.request('A', 'prompt', { message: 'start work' })
    assert.equal(supervisor.sessionInfo('A')?.running, true)

    const settled: PiEvent[] = []
    supervisor.on('event', (payload: { ownerId: string; event: PiEvent }) => {
      if (payload.ownerId === 'A' && payload.event.type === 'agent_settled') settled.push(payload.event)
    })

    // Simulate transport error where isRunning flips false before child `close` fires processExited.
    first.running = false
    first.status = { phase: 'error', cwd: 'C:/crash-restart', error: 'broken pipe' }
    first.emit('status', first.status, false)
    assert.deepEqual(settled, [])

    // Rebooting via ensure() before `close` must retire the errored runtime cleanly.
    assert.deepEqual(await supervisor.ensure({ sessionKey: 'A', cwd: 'C:/crash-restart' }), { ok: true })
    assert.equal(first.stops >= 1, true)
    assert.equal(replacement.starts, 1)
    assert.deepEqual(settled, [{ type: 'agent_settled', aborted: false, crashed: true }])
    assert.equal(supervisor.sessionInfo('A')?.running, false, 'replacement runtime must not inherit stranded running=true')
    assert.equal(
      await supervisor.withCwdLock('C:/crash-restart', async () => 'free'),
      'free',
      'CwdGate must be released when the errored runtime is retired'
    )
  } finally {
    await supervisor.stop()
  }
})
