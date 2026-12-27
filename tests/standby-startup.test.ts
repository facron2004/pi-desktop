import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { app, ipcMain } from 'electron'
import type {
  ExtensionUiResponse,
  PiEvent,
  RuntimeEnsureOptions,
  RuntimeStartOptions,
  RuntimeStatus
} from '@shared/types'
import {
  MAX_IDLE_RUNTIMES,
  REPLENISH_MIN_FREE_MEM_BYTES,
  SessionSupervisor,
  type ManagedSessionRuntime
} from '../src/main/pi/supervisor'
import {
  cleanupStaticExtensionCache,
  ensureStaticExtensionFiles,
  isActiveRuntimeScratchEntry
} from '../src/main/pi/runtime'
import {
  prebootStartupConversation,
  registerIpc,
  standbyConfigFingerprint,
  type IpcContext
} from '../src/main/ipc'
import { SettingsStore } from '../src/main/settings'

class StandbyFakeRuntime extends EventEmitter implements ManagedSessionRuntime {
  starts = 0
  stops = 0
  pid?: number
  running = false
  status: RuntimeStatus = { phase: 'stopped' }
  boundFile?: string
  lastStartOptions?: RuntimeStartOptions
  startGate?: PromiseWithResolvers<{ ok: boolean; error?: string }>
  onStartHook?: (runtime: StandbyFakeRuntime, options: RuntimeStartOptions) => void

  get isRunning(): boolean {
    return this.running
  }

  get currentStatus(): RuntimeStatus {
    return { ...this.status }
  }

  async start(options: RuntimeStartOptions): Promise<{ ok: boolean; error?: string }> {
    this.starts += 1
    this.lastStartOptions = options
    this.status = { phase: 'starting', cwd: options.cwd }
    this.emit('spawned')
    this.onStartHook?.(this, options)
    if (this.startGate) {
      const result = await this.startGate.promise
      if (!result.ok) {
        this.running = false
        this.status = { phase: 'error', cwd: options.cwd, error: result.error }
        return result
      }
    }
    this.running = true
    const sessionFile = options.sessionFile ?? this.boundFile
    this.status = { phase: 'ready', cwd: options.cwd, sessionFile, sessionId: 'standby-pi' }
    return { ok: true }
  }

  async request<T = unknown>(command: string): Promise<T> {
    if (command === 'get_state') {
      return { sessionFile: this.boundFile ?? this.status.sessionFile, sessionId: 'standby-pi' } as T
    }
    if (command === 'get_commands') {
      return {
        commands: [
          { name: 'skill:from-standby', source: 'skill', description: 'Standby skill' }
        ]
      } as T
    }
    return { ok: true } as T
  }

  respondUi(_id: string, _response: ExtensionUiResponse): void {}

  async stop(): Promise<void> {
    this.stops += 1
    this.running = false
    this.status = { phase: 'stopped', cwd: this.status.cwd }
  }
}

function makeSupervisor(runtimes: StandbyFakeRuntime[]): SessionSupervisor {
  const queue = [...runtimes]
  return new SessionSupervisor(() => {
    const next = queue.shift()
    if (!next) throw new Error('unexpected runtime allocation')
    return next
  })
}

test('prebootStandby claims a ready standby in memory without spawning a second process', async () => {
  const standbyRuntime = new StandbyFakeRuntime()
  standbyRuntime.boundFile = 'C:/sessions/first-chat.jsonl'
  standbyRuntime.onStartHook = (rt) => {
    rt.emit('event', {
      type: 'extension_ui_request',
      id: 'status-1',
      method: 'setStatus',
      statusKey: 'mode',
      statusText: 'default'
    } as PiEvent)
  }

  const supervisor = makeSupervisor([standbyRuntime])
  const events: { ownerId: string; event: PiEvent }[] = []
  const statuses: { ownerId: string; status: RuntimeStatus }[] = []
  const rekeys: { from: string; to: string }[] = []
  supervisor.on('event', (payload) => events.push(payload))
  supervisor.on('status', (payload) => statuses.push(payload))
  supervisor.on('rekey', (payload) => rekeys.push(payload))

  try {
    const started = supervisor.prebootStandby({
      cwd: 'C:/repo',
      model: 'openai/gpt-5',
      thinkingLevel: 'medium',
      defaultAgentMode: 'default',
      customInstructions: 'be concise',
      configFingerprint: 'fp-v1'
    })
    assert.equal(started, true)
    await supervisor.waitForStandby()

    // Nothing leaks to listeners or public runtime tables before claim.
    assert.equal(supervisor.isStandbyReady(), true)
    assert.deepEqual(supervisor.runningKeys(), [])
    assert.equal(events.length, 0)
    assert.equal(statuses.length, 0)

    const claimed = await supervisor.ensure(
      {
        sessionKey: 'draft:first',
        cwd: 'C:/repo',
        model: 'openai/gpt-5',
        thinkingLevel: 'medium',
        defaultAgentMode: 'default',
        customInstructions: 'be concise',
        prewarm: true
      },
      undefined,
      'fp-v1'
    )
    assert.deepEqual(claimed, { ok: true })
    assert.equal(standbyRuntime.starts, 1)
    assert.equal(supervisor.hasStandby(), false)
    assert.equal(supervisor.has('draft:first'), true)
    assert.equal(rekeys.length, 0)
    assert.equal(events.length, 1)
    assert.equal(events[0].ownerId, 'draft:first')
    assert.equal(statuses.length, 1)
    assert.equal(statuses[0].ownerId, 'draft:first')
    assert.equal(statuses[0].status.phase, 'ready')

    // First real (non-prewarm) ensure adopts the announced session file.
    const activated = await supervisor.ensure(
      {
        sessionKey: 'draft:first',
        cwd: 'C:/repo',
        model: 'openai/gpt-5',
        thinkingLevel: 'medium',
        defaultAgentMode: 'default',
        customInstructions: 'be concise',
        prewarm: false
      },
      undefined,
      'fp-v1'
    )
    assert.deepEqual(activated, { ok: true })
    assert.equal(standbyRuntime.starts, 1)
    assert.deepEqual(rekeys, [{ from: 'draft:first', to: 'C:/sessions/first-chat.jsonl' }])
  } finally {
    await supervisor.stop()
  }
})

test('ensure adopts an in-flight starting standby without spawning a duplicate process', async () => {
  const standbyRuntime = new StandbyFakeRuntime()
  standbyRuntime.boundFile = 'C:/sessions/in-flight.jsonl'
  standbyRuntime.startGate = Promise.withResolvers<{ ok: boolean; error?: string }>()
  const supervisor = makeSupervisor([standbyRuntime])
  const rekeys: { from: string; to: string }[] = []
  supervisor.on('rekey', (payload) => rekeys.push(payload))

  try {
    assert.equal(
      supervisor.prebootStandby({
        cwd: 'C:/repo',
        configFingerprint: 'fp-1'
      }),
      true
    )
    assert.equal(supervisor.hasStandby(), true)
    assert.equal(supervisor.isStandbyReady(), false)

    const ensurePromise = supervisor.ensure(
      {
        sessionKey: 'draft:adopted',
        cwd: 'C:/repo',
        prewarm: false
      },
      undefined,
      'fp-1'
    )
    assert.equal(supervisor.hasStandby(), false)
    standbyRuntime.startGate.resolve({ ok: true })

    assert.deepEqual(await ensurePromise, { ok: true })
    assert.equal(standbyRuntime.starts, 1)
    assert.deepEqual(rekeys, [{ from: 'draft:adopted', to: 'C:/sessions/in-flight.jsonl' }])
  } finally {
    await supervisor.stop()
  }
})

test('standby mismatches reject reuse and retire main standby while side chats leave it intact', async () => {
  const cases: { label: string; ensure: RuntimeEnsureOptions; fingerprint?: string }[] = [
    { label: 'different cwd', ensure: { sessionKey: 'draft:1', cwd: 'C:/other' }, fingerprint: 'fp-a' },
    { label: 'different model', ensure: { sessionKey: 'draft:1', cwd: 'C:/repo', model: 'other/model' }, fingerprint: 'fp-a' },
    { label: 'different thinkingLevel', ensure: { sessionKey: 'draft:1', cwd: 'C:/repo', thinkingLevel: 'high' }, fingerprint: 'fp-a' },
    { label: 'different defaultAgentMode', ensure: { sessionKey: 'draft:1', cwd: 'C:/repo', defaultAgentMode: 'plan' }, fingerprint: 'fp-a' },
    { label: 'different customInstructions', ensure: { sessionKey: 'draft:1', cwd: 'C:/repo', customInstructions: 'changed' }, fingerprint: 'fp-a' },
    { label: 'different configFingerprint', ensure: { sessionKey: 'draft:1', cwd: 'C:/repo' }, fingerprint: 'fp-b' },
    { label: 'resumed sessionFile', ensure: { sessionKey: 'C:/sessions/old.jsonl', cwd: 'C:/repo', sessionFile: 'C:/sessions/old.jsonl' }, fingerprint: 'fp-a' }
  ]

  for (const scenario of cases) {
    const standby = new StandbyFakeRuntime()
    const fresh = new StandbyFakeRuntime()
    const supervisor = makeSupervisor([standby, fresh])
    try {
      supervisor.prebootStandby({
        cwd: 'C:/repo',
        model: undefined,
        thinkingLevel: undefined,
        defaultAgentMode: 'default',
        customInstructions: undefined,
        configFingerprint: 'fp-a'
      })
      await supervisor.waitForStandby()
      const res = await supervisor.ensure(scenario.ensure, undefined, scenario.fingerprint)
      assert.deepEqual(res, { ok: true }, `expected fresh boot to succeed for ${scenario.label}`)
      assert.equal(fresh.starts, 1, `expected new runtime for ${scenario.label}`)
      assert.equal(supervisor.hasStandby(), false, `expected standby retired on ${scenario.label}`)
      await supervisor.stop()
      assert.equal(standby.stops >= 1, true, `expected discarded standby to be stopped for ${scenario.label}`)
    } finally {
      await supervisor.stop()
    }
  }

  // Side chat must never claim or discard the main conversation's standby.
  const mainStandby = new StandbyFakeRuntime()
  const sideRuntime = new StandbyFakeRuntime()
  const supervisor = makeSupervisor([mainStandby, sideRuntime])
  try {
    supervisor.prebootStandby({ cwd: 'C:/repo', configFingerprint: 'fp-side' })
    await supervisor.waitForStandby()
    assert.deepEqual(
      await supervisor.ensure(
        { sessionKey: 'draft:side:1', cwd: 'C:/repo', role: 'side', parentSessionKey: 'draft:main' },
        undefined,
        'fp-side'
      ),
      { ok: true }
    )
    assert.equal(sideRuntime.starts, 1)
    assert.equal(supervisor.isStandbyReady(), true)
    assert.equal(mainStandby.stops, 0)
  } finally {
    await supervisor.stop()
  }
})

test('blocking extension dialog or early exit discards standby without leaking events', async () => {
  const blocked = new StandbyFakeRuntime()
  blocked.startGate = Promise.withResolvers<{ ok: boolean; error?: string }>()
  const supervisor = makeSupervisor([blocked])
  const leakedEvents: unknown[] = []
  supervisor.on('event', (payload) => leakedEvents.push(payload))

  try {
    supervisor.prebootStandby({ cwd: 'C:/repo' })
    blocked.emit('event', {
      type: 'extension_ui_request',
      id: 'req-1',
      method: 'confirm',
      title: 'Unexpected dialog'
    } as PiEvent)
    blocked.startGate.resolve({ ok: true })
    await supervisor.waitForStandby()
    assert.equal(supervisor.hasStandby(), false)
    assert.equal(leakedEvents.length, 0)
    assert.equal(blocked.stops >= 1, true)
  } finally {
    await supervisor.stop()
  }

  const exited = new StandbyFakeRuntime()
  const supervisor2 = makeSupervisor([exited])
  try {
    supervisor2.prebootStandby({ cwd: 'C:/repo' })
    await supervisor2.waitForStandby()
    assert.equal(supervisor2.isStandbyReady(), true)
    exited.emit('status', { phase: 'stopped', cwd: 'C:/repo' }, true)
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(supervisor2.hasStandby(), false)
    assert.equal(exited.stops >= 1, true)
  } finally {
    await supervisor2.stop()
  }
})

test('standby TTL auto-retires unclaimed process and stopCwd / prepareForCliUpgrade drain standbys', async () => {
  const ttlRuntime = new StandbyFakeRuntime()
  const supervisor = makeSupervisor([ttlRuntime])
  try {
    supervisor.prebootStandby({ cwd: 'C:/repo', ttlMs: 25 })
    await supervisor.waitForStandby()
    assert.equal(supervisor.isStandbyReady(), true)
    await new Promise((resolve) => setTimeout(resolve, 75))
    assert.equal(supervisor.hasStandby(), false)
    assert.equal(ttlRuntime.stops >= 1, true)
  } finally {
    await supervisor.stop()
  }

  const cwdRuntime = new StandbyFakeRuntime()
  const supervisor2 = makeSupervisor([cwdRuntime])
  try {
    supervisor2.prebootStandby({ cwd: 'C:/repo' })
    await supervisor2.waitForStandby()
    await supervisor2.stopCwd('C:/repo')
    assert.equal(supervisor2.hasStandby(), false)
    assert.equal(cwdRuntime.stops >= 1, true)
  } finally {
    await supervisor2.stop()
  }

  const upgradeRuntime = new StandbyFakeRuntime()
  const supervisor3 = makeSupervisor([upgradeRuntime])
  try {
    supervisor3.prebootStandby({ cwd: 'C:/repo' })
    await supervisor3.waitForStandby()
    assert.equal(await supervisor3.prepareForCliUpgrade(), true)
    assert.equal(supervisor3.hasStandby(), false)
    assert.equal(upgradeRuntime.stops >= 1, true)
    supervisor3.finishCliUpgrade()
  } finally {
    await supervisor3.stop()
  }
})

test('ensureStaticExtensionFiles reuses content-hashed cache across launches without rewriting', async (t) => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-static-ext-cache-'))
  t.after(() => rmSync(userData, { recursive: true, force: true }))

  await cleanupStaticExtensionCache()
  const first = await ensureStaticExtensionFiles(userData)
  assert.equal(isActiveRuntimeScratchEntry(path.basename(first.dir)), true)
  assert.equal(path.basename(first.dir).startsWith('pi-desktop-ext-cache-'), true)
  const firstMtime = statSync(first.hooks).mtimeMs

  // Simulate a new app launch clearing in-memory cache while disk cache persists.
  await cleanupStaticExtensionCache()
  await new Promise((resolve) => setTimeout(resolve, 25))
  const second = await ensureStaticExtensionFiles(userData)
  assert.equal(second.dir, first.dir)
  assert.equal(statSync(second.hooks).mtimeMs, firstMtime)
})

test('prebootStartupConversation and runtime:ensure honor workspace registration, opt-out, and fingerprint changes', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-ipc-standby-'))
  const workspace = path.join(dir, 'project')
  mkdirSync(workspace, { recursive: true })
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  t.mock.method(app, 'getPath', () => dir)

  const originalStandbyEnv = process.env.PI_DESKTOP_STANDBY
  t.after(() => {
    if (originalStandbyEnv === undefined) delete process.env.PI_DESKTOP_STANDBY
    else process.env.PI_DESKTOP_STANDBY = originalStandbyEnv
  })

  writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({
      workspaces: [{ id: 'ws-1', path: workspace, name: 'project', lastOpenedAt: 1 }],
      activeWorkspaceId: 'ws-1',
      model: 'openai/gpt-5',
      thinkingLevel: 'low'
    })
  )

  const settings = new SettingsStore()
  const standby = new StandbyFakeRuntime()
  const replacement = new StandbyFakeRuntime()
  const supervisor = makeSupervisor([standby, replacement])
  const memory = { promptFor: () => '' }

  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  t.mock.method(ipcMain, 'handle', (channel, handler) => handlers.set(channel, handler))

  registerIpc({
    settings,
    supervisor,
    getWindow: () => null,
    terminals: { create: () => ({}) },
    memory
  } as unknown as IpcContext)

  const ensureHandler = handlers.get('runtime:ensure')
  assert.ok(ensureHandler)

  try {
    // Opt-out via environment disables standby preboot cleanly.
    process.env.PI_DESKTOP_STANDBY = '0'
    assert.equal(
      await prebootStartupConversation({
        settings,
        supervisor,
        memory: memory as unknown as IpcContext['memory']
      }),
      false
    )
    delete process.env.PI_DESKTOP_STANDBY

    assert.equal(
      await prebootStartupConversation({
        settings,
        supervisor,
        memory: memory as unknown as IpcContext['memory']
      }),
      true
    )
    await supervisor.waitForStandby()
    assert.equal(supervisor.isStandbyReady(), true)

    // Path traversal against the pre-verified standby cwd is refused.
    const traversal = await ensureHandler({}, {
      sessionKey: 'draft:traversal',
      cwd: path.join(workspace, '..', 'escape'),
      prewarm: true
    })
    assert.deepEqual(traversal, { ok: false, error: 'Working folder is not an available workspace.' })
    assert.equal(supervisor.isStandbyReady(), true)

    // A matching first conversation claims the standby without starting another runtime.
    const claimed = await ensureHandler({}, {
      sessionKey: 'draft:first',
      cwd: workspace,
      model: 'openai/gpt-5',
      thinkingLevel: 'low',
      prewarm: true
    })
    assert.deepEqual(claimed, { ok: true })
    assert.equal(standby.starts, 1)
    assert.equal(replacement.starts, 0)

    // Changing a spawn-time setting changes the fingerprint and invalidates reuse.
    const fpBefore = standbyConfigFingerprint(settings.get(), workspace)
    settings.patch({ computerUse: true })
    const fpAfter = standbyConfigFingerprint(settings.get(), workspace)
    assert.notEqual(fpBefore, fpAfter)
  } finally {
    await supervisor.stop()
  }

  // Removing a workspace after preboot prevents claiming the stale standby.
  const removedStandby = new StandbyFakeRuntime()
  const supervisor2 = makeSupervisor([removedStandby])
  const handlers2 = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  t.mock.method(ipcMain, 'handle', (channel, handler) => handlers2.set(channel, handler))
  registerIpc({
    settings,
    supervisor: supervisor2,
    getWindow: () => null,
    terminals: { create: () => ({}) },
    memory
  } as unknown as IpcContext)
  const ensureHandler2 = handlers2.get('runtime:ensure')
  assert.ok(ensureHandler2)
  try {
    assert.equal(
      await prebootStartupConversation({
        settings,
        supervisor: supervisor2,
        memory: memory as unknown as IpcContext['memory']
      }),
      true
    )
    await supervisor2.waitForStandby()
    settings.removeWorkspace('ws-1')
    const denied = await ensureHandler2({}, {
      sessionKey: 'draft:after-remove',
      cwd: workspace,
      prewarm: true
    })
    assert.deepEqual(denied, { ok: false, error: 'Working folder is not an available workspace.' })
  } finally {
    await supervisor2.stop()
  }
})

test('replenishable standby warms next chat after claim, respects memory & idle guards, and answers skill commands', async () => {
  const firstStandby = new StandbyFakeRuntime()
  const secondStandby = new StandbyFakeRuntime()
  const thirdStandby = new StandbyFakeRuntime()
  const supervisor = makeSupervisor([firstStandby, secondStandby, thirdStandby])

  try {
    let freeMem = REPLENISH_MIN_FREE_MEM_BYTES * 2
    supervisor.configureStandbyReplenisher({
      delayMs: 15,
      ttlMs: 5000,
      getFreeMemoryBytes: () => freeMem,
      buildOptions: () => ({
        cwd: 'C:/repo',
        model: 'openai/gpt-5',
        thinkingLevel: 'low',
        defaultAgentMode: 'default',
        configFingerprint: 'fp-rep'
      })
    })

    supervisor.prebootStandby({
      cwd: 'C:/repo',
      model: 'openai/gpt-5',
      thinkingLevel: 'low',
      defaultAgentMode: 'default',
      configFingerprint: 'fp-rep'
    })
    await supervisor.waitForStandby()

    // Ready standby answers queryReadyRuntimeCommands with zero spawns.
    const standbyCmds = await supervisor.queryReadyRuntimeCommands('C:/repo')
    assert.equal(standbyCmds?.[0]?.name, 'skill:from-standby')

    // First new chat claims firstStandby; replenisher warms secondStandby after debounce.
    assert.deepEqual(
      await supervisor.ensure(
        { sessionKey: 'draft:chat-1', cwd: 'C:/repo', model: 'openai/gpt-5', thinkingLevel: 'low', prewarm: true },
        undefined,
        'fp-rep'
      ),
      { ok: true }
    )
    assert.equal(firstStandby.starts, 1)

    await new Promise((resolve) => setTimeout(resolve, 60))
    await supervisor.waitForStandby()
    assert.equal(supervisor.isStandbyReady(), true)
    assert.equal(secondStandby.starts, 1)

    // Second new chat claims the replenished standby immediately without spawning a 3rd process inline.
    assert.deepEqual(
      await supervisor.ensure(
        { sessionKey: 'draft:chat-2', cwd: 'C:/repo', model: 'openai/gpt-5', thinkingLevel: 'low', prewarm: true },
        undefined,
        'fp-rep'
      ),
      { ok: true }
    )
    assert.equal(secondStandby.starts, 1)

    // Low free memory prevents spawning a 3rd standby.
    freeMem = Math.floor(REPLENISH_MIN_FREE_MEM_BYTES / 2)
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(supervisor.hasStandby(), false)
    assert.equal(thirdStandby.starts, 0)
  } finally {
    await supervisor.stop()
  }

  // Idle runtime cap (MAX_IDLE_RUNTIMES) prevents replenishing above the cap.
  const runtimes = Array.from({ length: MAX_IDLE_RUNTIMES + 2 }, () => new StandbyFakeRuntime())
  const capped = makeSupervisor(runtimes)
  try {
    capped.configureStandbyReplenisher({
      delayMs: 10,
      getFreeMemoryBytes: () => REPLENISH_MIN_FREE_MEM_BYTES * 2,
      buildOptions: () => ({ cwd: 'C:/repo', configFingerprint: 'fp-cap' })
    })
    for (let i = 0; i < MAX_IDLE_RUNTIMES; i += 1) {
      assert.deepEqual(
        await capped.ensure({ sessionKey: `draft:idle-${i}`, cwd: 'C:/repo', prewarm: true }, undefined, 'fp-cap'),
        { ok: true }
      )
    }
    capped.scheduleStandbyReplenish(10)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(capped.hasStandby(), false)
  } finally {
    await capped.stop()
  }

  // stopCwd cancels any scheduled replenish so a closed workspace is never respawned.
  const stoppedStandby = new StandbyFakeRuntime()
  const supervisorStop = makeSupervisor([stoppedStandby])
  try {
    supervisorStop.configureStandbyReplenisher({
      delayMs: 30,
      getFreeMemoryBytes: () => REPLENISH_MIN_FREE_MEM_BYTES * 2,
      buildOptions: () => ({ cwd: 'C:/repo', configFingerprint: 'fp-stop' })
    })
    supervisorStop.scheduleStandbyReplenish(30)
    await supervisorStop.stopCwd('C:/repo')
    await new Promise((resolve) => setTimeout(resolve, 70))
    assert.equal(supervisorStop.hasStandby(), false)
    assert.equal(stoppedStandby.starts, 0)
  } finally {
    await supervisorStop.stop()
  }
})

test('queryReadyRuntimeCommands refuses runtimes whose spawn-time trustProject or piPath differs', async () => {
  const trustedRt = new StandbyFakeRuntime()
  const standbyRt = new StandbyFakeRuntime()
  const supervisor = makeSupervisor([trustedRt, standbyRt])

  try {
    assert.deepEqual(
      await supervisor.ensure(
        { sessionKey: 'draft:trusted', cwd: 'C:/repo', prewarm: true },
        undefined,
        'fp-trust',
        { trustProject: true, piPath: '/opt/pi-a' }
      ),
      { ok: true }
    )
    assert.equal(supervisor.sessionInfo('draft:trusted')?.trustProject, true)
    assert.equal(supervisor.sessionInfo('draft:trusted')?.piPath, '/opt/pi-a')

    // Exact scope match succeeds.
    const matched = await supervisor.queryReadyRuntimeCommands('C:/repo', {
      trustProject: true,
      piPath: '/opt/pi-a'
    })
    assert.equal(matched?.[0]?.name, 'skill:from-standby')

    // Toggling trustProject to false or changing piPath refuses reusing the old runtime.
    assert.equal(
      await supervisor.queryReadyRuntimeCommands('C:/repo', {
        trustProject: false,
        piPath: '/opt/pi-a'
      }),
      undefined
    )
    assert.equal(
      await supervisor.queryReadyRuntimeCommands('C:/repo', {
        trustProject: true,
        piPath: '/opt/pi-b'
      }),
      undefined
    )

    // Standby slot with matching untrusted scope is reused when main runtime scope differs.
    supervisor.prebootStandby({
      cwd: 'C:/repo',
      trustProject: false,
      piPath: '/opt/pi-a',
      configFingerprint: 'fp-untrusted'
    })
    await supervisor.waitForStandby()
    const fromStandby = await supervisor.queryReadyRuntimeCommands('C:/repo', {
      trustProject: false,
      piPath: '/opt/pi-a'
    })
    assert.equal(fromStandby?.[0]?.name, 'skill:from-standby')
  } finally {
    await supervisor.stop()
  }
})
