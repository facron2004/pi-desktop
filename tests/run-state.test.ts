import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { AgentMessage, AppSettings, ModelInfo, PiEvent, PiState, RuntimeRekey, RuntimeStartOptions, RuntimeStatus, SessionHydrationResult, SessionStats } from '@shared/types'
import { forgetSessionTiming, readSessionTiming } from '../src/renderer/src/lib/session-timing'
import { readScrollMemory, rememberScrollPosition } from '../src/renderer/src/lib/scroll-memory'
import { sessionMetrics } from '../src/renderer/src/lib/session-metrics'
import { COMPOSER_DRAFTS_STORAGE_KEY, loadComposerDrafts } from '../src/renderer/src/lib/composer-drafts'
import { buildTurns, runWorksInTurn } from '../src/renderer/src/lib/turns'
import { CONTEXT_BREAKDOWN_STATUS_KEY, GENERATION_TIMING_STATUS_KEY, MAX_TTFT_MS } from '../src/shared/types'

/* ------------------------------------------------------------------ *
 * A stand-in for the preload bridge.
 *
 * The store is the only place the run phase is decided, so the phase rules
 * can only be tested against real events arriving through the real
 * subscription. Everything the bridge exposes here answers with the smallest
 * plausible value; nothing in this file fabricates an event.
 * ------------------------------------------------------------------ */

/**
 * The two browser globals `bootstrap` touches on its way to subscribing.
 *
 * The store writes the appearance onto `document.documentElement` and paints
 * transcript updates on an animation frame. Neither is what these tests are
 * about, so they are the smallest stand-ins that let the real code path run.
 */
const style = new Map<string, string>()
const localValues = new Map<string, string>()
;(globalThis as unknown as { document: unknown }).document = {
  documentElement: {
    dataset: {} as Record<string, string>,
    style: {
      setProperty: (name: string, value: string) => void style.set(name, value),
      removeProperty: (name: string) => void style.delete(name)
    }
  },
  addEventListener: () => {}
}
;(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (
  callback: () => void
) => {
  callback()
  return 1
}
;(globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = () => {}

type Handler = (event: PiEvent) => void

let emit: Handler = () => {}
let emitStatus: (status: RuntimeStatus) => void = () => {}
let emitRekey: (change: RuntimeRekey) => void = () => {}

function emitTtft(ttftMs: number): void {
  emit({ type: 'extension_ui_request', id: 'timing-sample', method: 'setStatus',
    statusKey: GENERATION_TIMING_STATUS_KEY, statusText: JSON.stringify({ ttftMs }) })
}

const ok = <T,>(value: T) => Promise.resolve(value)

/** What the next `prompt` request answers, so the `handled` path is reachable. */
let promptResult: Record<string, unknown> = {}

const bridge = {
  app: {
    info: () => ok({ forcedTheme: undefined }),
    setTheme: () => ok(undefined),
    getSystemFonts: () => ok([])
  },
  settings: { get: () => ok({ workspaces: [] }), patch: (p: unknown) => ok(p) },
  runtime: {
    start: (_options: RuntimeStartOptions) => ok({ ok: true }),
    onEvent: (handler: Handler) => {
      emit = handler
      return () => {}
    },
    onStatus: (handler: (status: RuntimeStatus) => void) => {
      emitStatus = handler
      return () => {}
    },
    onRekey: (handler: (change: RuntimeRekey) => void) => {
      emitRekey = handler
      return () => {}
    },
    request: (command: string) => ok(command === 'prompt' ? promptResult : {}),
    respondUi: () => ok(undefined)
  },
  sessions: { list: () => ok([]) },
  workspaces: { pick: () => ok(undefined), add: () => ok({}) },
  git: { status: () => ok({ isRepo: false }) },
  fs: { search: () => ok([]) }
}

;(globalThis as unknown as { window: unknown }).window = {
  pi: bridge,
  location: { search: '' },
  localStorage: {
    getItem: (key: string) => localValues.get(key) ?? null,
    setItem: (key: string, value: string) => localValues.set(key, value),
    removeItem: (key: string) => localValues.delete(key)
  },
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  addEventListener: () => {},
  removeEventListener: () => {},
  setInterval: () => 1,
  clearInterval: () => {}
}

const { useAppStore, editableComposerDraft } = await import('../src/renderer/src/store/useAppStore')

await useAppStore.getState().bootstrap()

/** Put the store in a settled state with one prompt in flight. */
function startRun(): void {
  const state = useAppStore.getState()
  const key = state.activeSessionFile || state.draftId
  const run = { phase: 'idle' as const, turns: 0, settled: true }
  const threads = { ...state.threads }
  if (key && threads[key]) {
    threads[key] = { ...threads[key], run, isStreaming: false, uiRequest: undefined, retry: undefined }
  }
  useAppStore.setState({
    isStreaming: false,
    uiRequest: undefined,
    run,
    threads,
    retry: undefined
  })
}

const phase = () => useAppStore.getState().run.phase

test('a selected disk conversation retries hydration when its cache has no items', async () => {
  const previous = useAppStore.getState()
  const sessions = bridge.sessions as unknown as {
    hydrate?: (file: string) => Promise<SessionHydrationResult>
  }
  const originalHydrate = sessions.hydrate
  const file = 'C:/tmp/retry-empty-history.jsonl'
  const session = {
    id: 'retry-empty-history',
    file,
    cwd: '',
    preview: 'Existing prompt',
    updatedAt: 1,
    messageCount: 2
  }
  let hydrateCalls = 0

  try {
    await previous.newChat()
    const state = useAppStore.getState()
    const draftKey = state.draftId!
    const cached = { ...state.threads[draftKey], items: [], version: 1 }
    useAppStore.setState({
      threads: { ...state.threads, [file]: cached },
      activeSessionFile: file,
      draftId: undefined,
      hydratingSessionFile: undefined,
      items: [],
      isStreaming: false,
      run: { phase: 'idle', turns: 0, settled: true }
    })
    sessions.hydrate = async () => {
      hydrateCalls += 1
      return {
        messages: [{ role: 'user', content: 'Existing prompt', timestamp: 1 } as AgentMessage],
        historyTruncated: false
      }
    }

    await useAppStore.getState().selectSession(session)

    assert.equal(hydrateCalls, 1)
    assert.equal(useAppStore.getState().items[0]?.kind, 'user')
  } finally {
    if (originalHydrate) sessions.hydrate = originalHydrate
    else delete sessions.hydrate
    useAppStore.setState(previous)
  }
})

test('model cycling includes a newly saved provider while Pi still reports its old list', async () => {
  const previous = useAppStore.getState()
  const model: ModelInfo = { id: 'shared-model', name: 'Existing model', provider: 'existing', api: 'openai-completions',
    reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 4096 }
  const added = { ...model, name: 'New provider model', provider: 'new-provider' }
  let selected: ModelInfo | undefined
  useAppStore.setState({
    models: [model], catalogModels: [model, added],
    piState: { ...previous.piState, model } as PiState,
    setModel: async value => { selected = value; return true }
  })
  try {
    await useAppStore.getState().cycleModel(1)
    assert.equal(selected?.provider, added.provider)
    assert.equal(selected?.id, added.id, 'identical model ids from different providers stay distinct')
  } finally {
    useAppStore.setState(previous)
  }
})

test('selecting a newly saved provider refreshes an idle Pi registry before set_model', async () => {
  const previous = useAppStore.getState()
  const originalRequest = bridge.runtime.request
  await previous.newChat()
  const active = useAppStore.getState()
  const key = active.draftId!
  const oldModel: ModelInfo = { id: 'shared-model', provider: 'existing', api: 'openai-completions',
    reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 4096 }
  const added = { ...oldModel, provider: 'added' }
  const calls: string[] = []
  const snapshot = Promise.withResolvers<PiState>()
  let refreshed: Promise<void> | undefined
  let selected = oldModel
  bridge.runtime.request = async command => {
    calls.push(command)
    if (command === 'prompt') return { disposition: 'handled' }
    if (command === 'set_model') {
      assert.ok(calls.includes('prompt'), 'the stale registry must be refreshed first')
      selected = added
      return added
    }
    if (command === 'get_state') return snapshot.promise
    if (command === 'get_available_models') return { models: [oldModel, added] }
    return {}
  }
  const thread = { ...active.threads[key], models: [oldModel], isStreaming: false,
    run: { phase: 'idle' as const, turns: 0, settled: true } }
  useAppStore.setState({ models: [oldModel], threads: { ...active.threads, [key]: thread },
    run: thread.run, isStreaming: false, catalogModels: [added], disabledModelSpecs: [],
    refreshState: (...args) => (refreshed = active.refreshState(...args)) })
  try {
    const applied = await useAppStore.getState().setModel(added)
    assert.equal(applied, true, useAppStore.getState().error)
    assert.deepEqual(calls.slice(0, 2), ['prompt', 'set_model'])
    assert.equal(useAppStore.getState().piState?.model?.provider, 'added')
    assert.equal(useAppStore.getState().settings.model, 'added/shared-model')
  } finally {
    snapshot.resolve({ isStreaming: false, isCompacting: false, model: selected })
    await refreshed
    bridge.runtime.request = originalRequest
    useAppStore.setState(previous)
  }
})

test('a rejected live model choice does not change the draft default', async () => {
  const previous = useAppStore.getState()
  const originalRequest = bridge.runtime.request
  await previous.newChat()
  const active = useAppStore.getState()
  const key = active.draftId!
  const oldModel: ModelInfo = { id: 'working', provider: 'existing', api: 'openai-completions',
    reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 4096 }
  const added = { ...oldModel, id: 'unusable', provider: 'added' }
  const piState: PiState = { isStreaming: false, isCompacting: false, model: oldModel }
  const thread = { ...active.threads[key], models: [oldModel, added], piState }
  useAppStore.setState({
    piState,
    settings: { ...active.settings, model: 'existing/working', provider: 'existing' },
    threads: { ...active.threads, [key]: thread }
  })
  bridge.runtime.request = async (command) => {
    assert.equal(command, 'set_model')
    throw new Error('Provider credentials are missing')
  }
  try {
    assert.equal(await useAppStore.getState().setModel(added), false)
    const state = useAppStore.getState()
    assert.equal(state.settings.model, 'existing/working')
    assert.equal(state.piState?.model, oldModel)
    assert.equal(state.error, 'Provider credentials are missing')
  } finally {
    bridge.runtime.request = originalRequest
    useAppStore.setState(previous)
  }
})

const paintedModelOf = (key: string): string | undefined => {
  const state = useAppStore.getState()
  return state.threads[key]?.piState?.model?.id ?? state.piState?.model?.id
}

test('the chip answers a pick before Pi does', async () => {
  const previous = useAppStore.getState()
  const originalRequest = bridge.runtime.request
  const runtime = bridge.runtime as typeof bridge.runtime & { has?: (key: string) => Promise<boolean> }
  const originalHas = runtime.has
  await previous.newChat()
  const active = useAppStore.getState()
  const key = active.draftId!
  const oldModel: ModelInfo = { id: 'old', provider: 'existing', api: 'openai-completions',
    reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 4096 }
  const target: ModelInfo = { ...oldModel, id: 'slow', provider: 'added' }
  const piState: PiState = { isStreaming: false, isCompacting: false, model: oldModel }
  const thread = { ...active.threads[key], models: [oldModel, target], piState }
  const answer = Promise.withResolvers<ModelInfo>()
  const sent = Promise.withResolvers<void>()
  runtime.has = async () => true
  bridge.runtime.request = async (command) => {
    if (command === 'set_model') {
      sent.resolve()
      return answer.promise
    }
    // The snapshot that follows the pick reports the model that is now running.
    if (command === 'get_state') {
      return { isStreaming: false, isCompacting: false, model: target, thinkingLevel: 'off' }
    }
    if (command === 'get_available_models') return { models: [oldModel, target] }
    if (command === 'get_available_thinking_levels') return { levels: ['off'] }
    if (command === 'get_session_stats') return {}
    return {}
  }
  useAppStore.setState({ piState, threads: { ...active.threads, [key]: thread } })
  try {
    const pick = useAppStore.getState().setModel(target)
    await sent.promise
    assert.equal(paintedModelOf(key), 'slow',
      'the chip waited for Pi instead of showing the model the reader picked')
    answer.resolve(target)
    assert.equal(await pick, true)
    assert.equal(paintedModelOf(key), 'slow')
  } finally {
    bridge.runtime.request = originalRequest
    if (originalHas) runtime.has = originalHas
    else delete (runtime as { has?: unknown }).has
    useAppStore.setState(previous)
  }
})

test('a model the session catalogue already names needs no registry refresh', async () => {
  const previous = useAppStore.getState()
  const originalRequest = bridge.runtime.request
  await previous.newChat()
  const active = useAppStore.getState()
  const key = active.draftId!
  const model: ModelInfo = { id: 'shared', provider: 'existing', api: 'openai-completions',
    reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 4096 }
  const target: ModelInfo = { ...model, id: 'other' }
  const calls: string[] = []
  bridge.runtime.request = async (command) => {
    calls.push(command)
    if (command === 'prompt') return { disposition: 'handled' }
    if (command === 'set_model') return target
    return {}
  }
  // The conversation's own snapshot has no models yet — the state every switch
  // used to pay a `/desktop-refresh-models` prompt for.
  const thread = { ...active.threads[key], models: [],
    piState: { isStreaming: false, isCompacting: false, model } as PiState }
  useAppStore.setState({
    models: [model, target],
    threads: { ...active.threads, [key]: thread }
  })
  try {
    assert.equal(await useAppStore.getState().setModel(target), true, useAppStore.getState().error)
    assert.equal(calls.includes('prompt'), false,
      'a known model was still sent through a registry refresh')
    assert.equal(calls.includes('set_model'), true)
  } finally {
    bridge.runtime.request = originalRequest
    useAppStore.setState(previous)
  }
})

test('the reasoning chip answers a pick before Pi does', async () => {
  const previous = useAppStore.getState()
  const originalRequest = bridge.runtime.request
  const originalEnsure = previous.ensureRuntime
  const runtime = bridge.runtime as typeof bridge.runtime & { has?: (key: string) => Promise<boolean> }
  const originalHas = runtime.has
  await previous.newChat()
  const active = useAppStore.getState()
  const key = active.draftId!
  const model: ModelInfo = { id: 'thinking', provider: 'existing', api: 'openai-completions',
    reasoning: true, input: ['text'], contextWindow: 32000, maxTokens: 4096 }
  const piState: PiState = { isStreaming: false, isCompacting: false, model, thinkingLevel: 'low' }
  const thread = { ...active.threads[key], models: [model], piState, thinkingLevels: ['low', 'high'] }
  const answer = Promise.withResolvers<void>()
  const sent = Promise.withResolvers<void>()
  runtime.has = async () => true
  bridge.runtime.request = async (command) => {
    if (command !== 'set_thinking_level') return {}
    sent.resolve()
    await answer.promise
    return {}
  }
  useAppStore.setState({
    piState,
    thinkingLevels: ['low', 'high'],
    threads: { ...active.threads, [key]: thread },
    ensureRuntime: async () => key
  })
  try {
    const change = useAppStore.getState().setThinkingLevel('high')
    await sent.promise
    const painted = useAppStore.getState().piState?.thinkingLevel
    assert.equal(painted, 'high',
      'the effort chip waited for Pi instead of showing the level the reader picked')
    answer.resolve()
    await change
  } finally {
    bridge.runtime.request = originalRequest
    if (originalHas) runtime.has = originalHas
    else delete (runtime as { has?: unknown }).has
    useAppStore.setState({ ...previous, ensureRuntime: originalEnsure })
    await useAppStore.getState().newChat().catch(() => undefined)
  }
})
test('idle saved conversations submit ordinary text directly but preserve setup for commands', async () => {
  const previous = useAppStore.getState()
  const runtime = bridge.runtime as typeof bridge.runtime & {
    promptPrewarmed?: (key: string, cwd: string, text: string, kind: string) => Promise<{ disposition: string }>
  }
  const { promptPrewarmed, request } = runtime
  const file = 'C:/sessions/warm-saved.jsonl'
  const calls: string[] = []
  try {
    await previous.newChat()
    const state = useAppStore.getState()
    useAppStore.setState({
      activeSessionFile: file,
      draftId: undefined,
      threads: { ...state.threads, [file]: { ...state.threads[state.draftId!], clientKey: file } }
    })
    emitStatus({ phase: 'ready', cwd: 'C:/a', sessionFile: file })
    runtime.promptPrewarmed = async (key, cwd, text, kind) => {
      calls.push([key, cwd, text, kind].join('|'))
      return { disposition: 'started' }
    }
    runtime.request = async command => {
      if (command === 'prompt') calls.push('normal')
      return command === 'prompt' ? { disposition: 'handled' } : {}
    }
    useAppStore.setState({ ensureRuntime: async () => { calls.push('ensure'); return file } })
    assert.equal(await useAppStore.getState().sendPrompt(file, 'next', [], 'steer'), true)
    assert.deepEqual(calls, [file + '|C:/a|next|steer'])
    emit({ type: 'agent_settled', aborted: false })
    await useAppStore.getState().sendPrompt(file, '/help', [], 'steer')
    assert.deepEqual(calls.slice(1), ['ensure', 'normal'])
  } finally {
    runtime.promptPrewarmed = promptPrewarmed
    runtime.request = request
    useAppStore.setState(previous)
  }
})

test('only an explicit prewarm miss retries through normal startup', async () => {
  const previous = useAppStore.getState()
  const originalRequest = bridge.runtime.request
  const runtime = bridge.runtime as typeof bridge.runtime & {
    ensure?: () => Promise<{ ok: boolean }>
    promptPrewarmed?: (key: string, cwd: string, text: string, kind: string) => Promise<{ disposition: string } | null>
  }
  const { ensure, promptPrewarmed } = runtime
  try {
    for (const result of ['started', 'miss', 'unconfirmed']) {
      const calls: string[] = []
      await useAppStore.getState().newChat()
      const state = useAppStore.getState()
      const key = state.draftId!
      runtime.ensure = async () => {
        calls.push('ensure')
        return { ok: true }
      }
      bridge.runtime.request = async command => {
        if (command === 'prompt') calls.push(command)
        return command === 'prompt' ? { disposition: 'started' } : {}
      }
      runtime.promptPrewarmed = async (owner, _cwd, text, kind) => {
        calls.push([owner, text, kind].join('/'))
        if (result === 'unconfirmed') throw new Error('lost acknowledgement')
        return result === 'miss' ? null : { disposition: 'started' }
      }
      state.prewarmRuntime(key)
      emitStatus({ phase: 'ready', cwd: 'C:/a' })
      await new Promise(resolve => setImmediate(resolve))
      const sent = await state.sendPrompt(key, 'hello', [], 'followUp')
      assert.deepEqual(calls, ['ensure', key + '/hello/followUp', ...(result === 'miss' ? ['ensure', 'prompt'] : [])])
      assert.equal(sent, result !== 'unconfirmed')
      if (sent) emit({ type: 'agent_settled', aborted: false })
    }
  } finally {
    runtime.ensure = ensure
    runtime.promptPrewarmed = promptPrewarmed
    bridge.runtime.request = originalRequest
    useAppStore.setState(previous)
  }
})

for (const rejected of [false, true]) {
  test(`a model selected during prewarm ${rejected ? 'preserves the draft after rejection' : 'applies once before the first prompt'}`, { timeout: 5000 }, async (t) => {
    const previous = useAppStore.getState()
    const originalRequest = bridge.runtime.request
    const runtime = bridge.runtime as typeof bridge.runtime & {
      ensure?: (options: RuntimeStartOptions) => Promise<{ ok: boolean }>
      has?: (key: string) => Promise<boolean>
    }
    const { ensure: originalEnsure, has: originalHas } = runtime
    await previous.newChat()
    const active = useAppStore.getState()
    const key = active.draftId!
    const target: ModelInfo = { id: 'new', provider: 'added', api: 'openai-completions',
      reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 4096 }
    const ready = Promise.withResolvers<{ ok: boolean }>()
    const commandSent = Promise.withResolvers<void>()
    const confirmation = Promise.withResolvers<ModelInfo>()
    const calls: string[] = []
    let ensures = 0
    let refreshed: Promise<void> | undefined
    runtime.ensure = () => { ensures += 1; return ready.promise }
    runtime.has = async () => false
    bridge.runtime.request = async (command) => {
      calls.push(command)
      if (command === 'prompt') return { disposition: 'started' }
      if (command === 'set_model') {
        commandSent.resolve()
        return confirmation.promise
      }
      if (command === 'get_state') return { isStreaming: false, isCompacting: false, model: target }
      return {}
    }
    useAppStore.setState({ refreshState: (...args) => (refreshed = active.refreshState(...args)) })
    const boot = active.ensureRuntime(key, 'composer-focus').catch((error) => error)
    // Declared before the cleanup hook so an early failure can still run it: a
    // `const` assigned below would be in its temporal dead zone there, and the
    // ReferenceError would replace the assertion that actually failed.
    // eslint-disable-next-line prefer-const
    let send: Promise<boolean> | undefined
    t.after(async () => {
      ready.resolve({ ok: true })
      confirmation.resolve(target)
      await boot
      await send
      await refreshed
      runtime.ensure = originalEnsure
      runtime.has = originalHas
      bridge.runtime.request = originalRequest
      useAppStore.setState(previous)
    })
    assert.equal(await useAppStore.getState().setModel(target), true)
    assert.equal(ensures, 1, 'the pick reuses the existing prewarm')
    assert.deepEqual(calls, [])
    assert.equal(useAppStore.getState().settings.model, active.settings.model)

    const draft = { text: 'First prompt', images: [] }
    useAppStore.getState().updateDraft(key, () => draft)
    send = useAppStore.getState().submitComposerDraft(key, { draft, text: draft.text, kind: 'steer' })
    ready.resolve({ ok: true })
    await Promise.race([commandSent.promise, boot])
    assert.deepEqual(calls, ['set_model'])
    assert.equal(useAppStore.getState().settings.model, active.settings.model)

    if (rejected) {
      confirmation.reject(new Error('Provider credentials are missing'))
      assert.equal(await send, false)
      assert.deepEqual(calls, ['set_model'])
      assert.equal(useAppStore.getState().drafts[key]?.text, draft.text)
      assert.equal(loadComposerDrafts().drafts[key]?.text, draft.text)
      assert.equal(useAppStore.getState().settings.model, active.settings.model)
      assert.equal(useAppStore.getState().error, 'Provider credentials are missing')
    } else {
      confirmation.resolve(target)
      assert.equal(await send, true)
      assert.deepEqual(calls.filter((command) => command === 'set_model' || command === 'prompt'), ['set_model', 'prompt'])
      assert.equal(useAppStore.getState().settings.model, 'added/new')
      assert.equal(useAppStore.getState().drafts[key]?.text ?? '', '')
    }
  })
}

test('a new run keeps the last good usage snapshot instead of falling back to the transcript', async () => {
  const previous = useAppStore.getState()
  try {
    await previous.newChat()
    startRun()
    const kept: SessionStats = {
      userMessages: 4,
      assistantMessages: 6,
      toolCalls: 549,
      toolResults: 0,
      totalMessages: 10,
      tokens: { input: 10, output: 20, cacheRead: 30, cacheWrite: 0, total: 42_900_000 },
      cost: 0
    }
    useAppStore.setState({ stats: kept })
    // `get_session_stats` totals only grow for one session file. Dropping the
    // snapshot at a run start let the line fall back to the visible transcript
    // for the first seconds of every prompt, which is how a 40M-token
    // conversation read 30M the moment its next prompt began.
    emit({ type: 'agent_start' })
    assert.equal(useAppStore.getState().stats, kept, 'agent_start dropped the cumulative total')
    emit({ type: 'message_start', message: { role: 'user', content: 'the next prompt', timestamp: Date.now() } })
    assert.equal(useAppStore.getState().stats, kept, 'the prompt echo dropped the cumulative total')
  } finally {
    useAppStore.setState(previous)
  }
})

test('a busy conversation keeps running when a new provider cannot be loaded yet', async () => {
  const previous = useAppStore.getState()
  await previous.newChat()
  startRun()
  emit({ type: 'agent_start' })
  const originalRequest = bridge.runtime.request
  const calls: string[] = []
  bridge.runtime.request = command => { calls.push(command); return ok({}) }
  try {
    const added: ModelInfo = { id: 'not-loaded', provider: 'new-provider', api: 'openai-completions',
      reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 4096 }
    assert.equal(await useAppStore.getState().setModel(added), false)
    assert.deepEqual(calls, [], 'loading must not queue a prompt, change the model or abort the run')
    assert.equal(useAppStore.getState().run.settled, false)
    assert.equal(useAppStore.getState().toast?.level, 'warning')
  } finally {
    bridge.runtime.request = originalRequest
    useAppStore.setState(previous)
  }
})

test('switching the model in a cold draft stores it without starting Pi', async () => {
  const previous = useAppStore.getState()
  await previous.newChat()
  const originalRequest = bridge.runtime.request
  const originalPatch = bridge.settings.patch
  const originalHas = (bridge.runtime as unknown as Record<string, unknown>).has
  const calls: string[] = []
  const patches: unknown[] = []
  ;(bridge.runtime as unknown as Record<string, unknown>).has = async () => false
  bridge.runtime.request = command => { calls.push(command); return ok({}) }
  bridge.settings.patch = (patch: unknown) => {
    patches.push(patch)
    return ok({ ...useAppStore.getState().settings, ...(patch as object) })
  }
  try {
    const target: ModelInfo = { id: 'codex/gpt-6.1-terra', provider: 'magpie', api: 'openai-responses',
      reasoning: true, input: ['text'], contextWindow: 500000, maxTokens: 128000 }
    assert.equal(await useAppStore.getState().setModel(target), true)
    assert.deepEqual(calls, [], 'a cold draft has no process to tell')
    assert.deepEqual(patches, [{ provider: 'magpie', model: 'magpie/codex/gpt-6.1-terra' }])
    assert.equal(useAppStore.getState().settings.model, 'magpie/codex/gpt-6.1-terra')
  } finally {
    bridge.runtime.request = originalRequest
    bridge.settings.patch = originalPatch
    ;(bridge.runtime as unknown as Record<string, unknown>).has = originalHas
    useAppStore.setState(previous)
  }
})

test('a model chosen while a resumed session is cold is applied when it starts', async () => {
  const previous = useAppStore.getState()
  await previous.newChat()
  const started = useAppStore.getState()
  const source = started.threads[started.draftId!]
  const session = 'C:/tmp/pi-desktop-cold-model.jsonl'
  useAppStore.setState({
    activeSessionFile: session,
    draftId: undefined,
    threads: { ...started.threads, [session]: source }
  })
  const originalRequest = bridge.runtime.request
  const originalPatch = bridge.settings.patch
  const originalHas = (bridge.runtime as unknown as Record<string, unknown>).has
  const originalEnsure = (bridge.runtime as unknown as Record<string, unknown>).ensure
  const calls: Array<{ command: string; payload?: Record<string, unknown> }> = []
  ;(bridge.runtime as unknown as Record<string, unknown>).has = async () => false
  ;(bridge.runtime as unknown as Record<string, unknown>).ensure = async () => ({ ok: true })
  bridge.runtime.request = (command: string, payload?: Record<string, unknown>) => {
    calls.push({ command, payload })
    if (command === 'set_model') return ok(payload)
    return ok({})
  }
  bridge.settings.patch = (patch: unknown) =>
    ok({ ...useAppStore.getState().settings, ...(patch as object) })
  try {
    const target: ModelInfo = { id: 'model-b', provider: 'p', api: 'openai-completions',
      reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 4096 }
    assert.equal(await useAppStore.getState().setModel(target), true)
    assert.deepEqual(calls, [], 'the selection waits for the process')
    await useAppStore.getState().ensureRuntime(session, 'test')
    assert.deepEqual(calls, [{ command: 'set_model', payload: { provider: 'p', modelId: 'model-b' } }])
  } finally {
    bridge.runtime.request = originalRequest
    bridge.settings.patch = originalPatch
    ;(bridge.runtime as unknown as Record<string, unknown>).has = originalHas
    ;(bridge.runtime as unknown as Record<string, unknown>).ensure = originalEnsure
    useAppStore.setState(previous)
  }
})

test('P01 — the queued phase follows what Pi says it did with the prompt', async () => {
  startRun()
  // Pi reports `started`: the prompt is opening a run, so the optimistic
  // "queued" is already stale by the time the response arrives.
  promptResult = { disposition: 'started' }
  const started = useAppStore.getState().send('hello', [], 'steer')
  assert.equal(phase(), 'queued', 'a prompt in flight is queued')
  await started
  assert.equal(phase(), 'working', 'a started prompt is working, not queued')

  startRun()
  // Pi reports `handled`: an extension or input handler consumed the prompt
  // and no model turn follows, so no run may be left open.
  promptResult = { disposition: 'handled' }
  await useAppStore.getState().send('/some-extension-command', [], 'steer')
  assert.equal(phase(), 'idle', 'a handled prompt leaves no run open')

  startRun()
  // Pi reports `queued`: it is holding the message for a run that is going.
  promptResult = { disposition: 'queued' }
  await useAppStore.getState().send('one more thing', [], 'steer')
  assert.equal(phase(), 'queued', 'a queued prompt stays queued')
})

test('P01b — a prompt Pi refuses does not leave a phantom queued run', async () => {
  startRun()
  promptResult = {}
  const original = useAppStore.getState().send
  // The bridge answers `{}` for a non-prompt command, which is the same shape
  // as a response with no disposition at all.
  await useAppStore.getState().send('hello', [], 'steer')
  assert.equal(phase(), 'idle', 'no disposition reported means no run opened')
  assert.equal(useAppStore.getState().run.settled, true)
  assert.equal(original, useAppStore.getState().send)
})

test('P02 — text deltas are the only thing that makes the run "generating"', () => {
  startRun()
  emit({ type: 'agent_start' })
  assert.equal(phase(), 'working')

  // A thinking delta is not the model writing the answer.
  emit({ type: 'message_start', message: { role: 'assistant', content: [] } })
  emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'hmm' } })
  assert.equal(phase(), 'working', 'thinking is not generating')

  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hi' } })
  assert.equal(phase(), 'generating', 'a text delta is generating')

  emit({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read' })
  assert.equal(phase(), 'tool_running', 'a tool outranks generating')
})

test('completed events persist model time and run TTFT for the conversation', () => {
  startRun()
  const sessionKey = useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId
  const now = Date.now
  const performanceDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let monotonic = 100
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { now: () => monotonic }
  })
  try {
    Date.now = () => 1_000
    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    monotonic = 350
    Date.now = () => 125_000
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hi' } })
    emitTtft(250)
    monotonic = 900
    Date.now = () => 180_000
    emit({ type: 'message_end', message: { role: 'assistant', content: [] } })
    emit({ type: 'agent_settled', aborted: false })
  } finally {
    Date.now = now
    if (performanceDescriptor) Object.defineProperty(globalThis, 'performance', performanceDescriptor)
  }

  const timing = readSessionTiming(sessionKey)
  assert.deepEqual(Object.values(timing.modelDurationsMs), [800])
  assert.deepEqual(Object.values(timing.ttftDurationsMs), [250])
})

test('a prompt event before agent_start keeps its identity and elapsed metrics', async () => {
  // A held interjection from an earlier test can outlive a settle (Pi keeps
  // its steering queue), so the identity check starts from a clean transcript.
  await useAppStore.getState().newChat()
  startRun()
  const sessionKey = useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId
  const now = Date.now
  const performanceDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let monotonic = 100
  let turnId: string | undefined
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { now: () => monotonic }
  })
  try {
    Date.now = () => 1_000
    emit({ type: 'message_start', message: { role: 'user', content: 'Prompt', timestamp: 900 } })
    const runId = useAppStore.getState().run.runId
    const user = useAppStore.getState().items.find((item) => item.kind === 'user')
    assert.ok(runId)
    assert.equal(user?.kind === 'user' ? user.runId : undefined, runId)

    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    turnId = useAppStore.getState().run.turnId
    emit({ type: 'message_start', message: { role: 'assistant', content: [] } })
    monotonic = 350
    Date.now = () => 125_000
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hi' } })
    monotonic = 900
    Date.now = () => 180_000
    emit({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: 'Hi',
        usage: { input: 10, output: 120, cacheRead: 0, cacheWrite: 0, totalTokens: 130 }
      }
    })
    emit({ type: 'agent_settled', aborted: false })
  } finally {
    Date.now = now
    if (performanceDescriptor) Object.defineProperty(globalThis, 'performance', performanceDescriptor)
  }

  const timing = readSessionTiming(sessionKey)
  assert.equal(timing.runDurationsMs['user:0:900'], 800)
  // The window is keyed by the turn *and* the run that measured it, so a goal
  // keeps one entry per round instead of only the first one.
  const windows = Object.entries(timing.generationWindowMs)
    .filter(([key]) => key.startsWith('user:0:900:'))
  assert.deepEqual(windows.map(([, ms]) => ms), [550])
  assert.equal(timing.modelDurationsMs[turnId!], 800)
})

test('an incomplete model response is not counted when the run settles', () => {
  startRun()
  const sessionKey = useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId
  const performanceDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let monotonic = 100
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { now: () => monotonic }
  })
  try {
    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    const turnId = useAppStore.getState().run.turnId!
    monotonic += 19_882_000
    emit({ type: 'agent_settled', aborted: true })

    assert.equal(readSessionTiming(sessionKey).modelDurationsMs[turnId], undefined)
    assert.equal(useAppStore.getState().run.modelTurnStartedAt, undefined)
  } finally {
    if (performanceDescriptor) Object.defineProperty(globalThis, 'performance', performanceDescriptor)
  }
})

test('a provider retry freezes model time during its backoff', () => {
  startRun()
  const performanceDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let monotonic = 100
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { now: () => monotonic }
  })
  try {
    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    monotonic += 5_000
    emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 60_000 })
    assert.equal(useAppStore.getState().run.modelTurnStartedAt, undefined)

    monotonic += 60_000
    emit({ type: 'auto_retry_end' })
    emit({ type: 'turn_start' })
    assert.equal(useAppStore.getState().run.modelTurnStartedAt, monotonic)
    emit({ type: 'agent_settled', aborted: true })
  } finally {
    if (performanceDescriptor) Object.defineProperty(globalThis, 'performance', performanceDescriptor)
  }
})

test('tool events persist a measured duration when Pi omits it', () => {
  startRun()
  const sessionKey = useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId
  const now = Date.now
  const performanceDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let monotonic = 1_000
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { now: () => monotonic }
  })
  try {
    Date.now = () => 2_000
    emit({ type: 'agent_start' })
    emit({ type: 'tool_execution_start', toolCallId: 'timed-call', toolName: 'read' })
    monotonic = 1_375
    Date.now = () => 999_999
    emit({ type: 'tool_execution_end', toolCallId: 'timed-call', toolName: 'read', isError: false })
  } finally {
    Date.now = now
    if (performanceDescriptor) Object.defineProperty(globalThis, 'performance', performanceDescriptor)
  }

  assert.equal(readSessionTiming(sessionKey).toolDurationsMs['timed-call'], 375)
  const tool = useAppStore.getState().items.find((item) => item.kind === 'tool' && item.toolCallId === 'timed-call')
  assert.equal(tool?.kind === 'tool' ? tool.durationMs : undefined, 375)
})

test('a tool timing sample follows its conversation when Pi rekeys a draft', () => {
  startRun()
  const from = useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId
  assert.ok(from)
  const to = 'C:/tmp/rekeyed-tool.jsonl'
  const performanceDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let monotonic = 1_000
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { now: () => monotonic }
  })
  try {
    emit({ type: 'agent_start' })
    emit({ type: 'tool_execution_start', toolCallId: 'rekeyed-call', toolName: 'read' })
    emitRekey({ from, to })
    monotonic = 1_375
    emit({ type: 'tool_execution_end', toolCallId: 'rekeyed-call', toolName: 'read', isError: false })
    assert.equal(readSessionTiming(to).toolDurationsMs['rekeyed-call'], 375)
  } finally {
    if (performanceDescriptor) Object.defineProperty(globalThis, 'performance', performanceDescriptor)
  }
})

test('P03 — an extension dialog is the one real "waiting for the user" state', () => {
  startRun()
  emit({ type: 'agent_start' })
  emit({
    type: 'extension_ui_request',
    id: 'ui-1',
    method: 'confirm',
    title: 'Proceed?',
    message: 'Write the file?'
  })
  assert.equal(phase(), 'waiting_approval')

  // A sibling tool finishing must not hide the block: the agent still cannot
  // move until the dialog is answered.
  emit({ type: 'tool_execution_end', toolCallId: 'c1', isError: false })
  assert.equal(phase(), 'waiting_approval', 'a tool ending does not clear the block')

  return useAppStore.getState().respondUi({ confirmed: true }).then(() => {
    assert.equal(phase(), 'working', 'answering unblocks the run')
  })
})

test('P04 — aborting outranks everything until the runtime settles', () => {
  startRun()
  emit({ type: 'agent_start' })
  emit({ type: 'agent_end' })
  assert.equal(phase(), 'working', 'agent_end is not the end of the work')
  assert.equal(useAppStore.getState().run.settled, false)

  emit({ type: 'agent_settled', aborted: true })
  assert.equal(phase(), 'idle')
  assert.equal(useAppStore.getState().run.outcome, 'aborted')
  assert.equal(useAppStore.getState().run.settled, true)
})

test('P04a — an error answer settles as failed, not completed', () => {
  startRun()
  emit({ type: 'agent_start' })
  emit({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 1 } })
  emit({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [],
      stopReason: 'error',
      errorMessage: 'provider failed',
      timestamp: 2
    }
  })
  emit({ type: 'agent_settled', aborted: false })
  assert.equal(useAppStore.getState().run.outcome, 'failed')
  assert.equal(useAppStore.getState().run.settled, true)
})

test('P04b — a process that died mid-run settles the run as failed', () => {
  startRun()
  emit({ type: 'agent_start' })
  emit({
    type: 'tool_execution_start',
    toolCallId: 'crashed-tool',
    toolName: 'bash',
    args: { command: 'sleep 10' }
  })
  emit({ type: 'agent_settled', aborted: false, crashed: true })

  const state = useAppStore.getState()
  assert.equal(state.run.phase, 'idle')
  assert.equal(state.run.settled, true)
  assert.equal(state.run.outcome, 'failed')
  assert.equal(state.isStreaming, false)
  const tool = state.items.find((item) => item.kind === 'tool' && item.toolCallId === 'crashed-tool')
  assert.equal(tool?.kind === 'tool' ? tool.status : undefined, 'aborted')
  assert.ok(
    state.items.some((item) => item.kind === 'notice' && item.level === 'error'),
    'the transcript says why the run ended'
  )
})

test('P04c — stopping an already settled run leaves the phase idle', async () => {
  startRun()
  emit({ type: 'agent_start' })
  emit({ type: 'agent_settled', aborted: false })
  assert.equal(phase(), 'idle')
  await useAppStore.getState().stop()
  assert.equal(phase(), 'idle', 'an idle Pi emits no settle, so stop must not wait for one')
  assert.equal(useAppStore.getState().run.settled, true)
})

test('a prompt stopped before Pi opens its run cannot strand the conversation on aborting', async () => {
  const previous = useAppStore.getState()
  const originalRequest = bridge.runtime.request
  const calls: string[] = []
  try {
    await useAppStore.getState().newChat()
    const key = useAppStore.getState().draftId!
    // What `send` leaves behind while Pi is still booting: an optimistic run
    // with no `runId`, then a stop that Pi answers without an `agent_settled`
    // because no run was ever open.
    const queued = { phase: 'queued' as const, turns: 0, settled: false }
    useAppStore.setState((state) => ({
      isStreaming: true,
      run: queued,
      threads: { ...state.threads, [key]: { ...state.threads[key], run: queued, isStreaming: true } }
    }))
    bridge.runtime.request = (command: string) => {
      calls.push(command)
      return ok({})
    }
    await useAppStore.getState().stopSession(key)
    assert.equal(useAppStore.getState().run.phase, 'aborting', 'the stop is in flight')
    assert.equal(calls.includes('abort'), true)

    await useAppStore.getState().send('hello', [], 'steer')
    const after = useAppStore.getState()
    assert.equal(calls.includes('prompt'), false, 'the stopped prompt is not sent')
    assert.equal(after.run.phase, 'idle', 'no settle can follow, so the phase must clear here')
    assert.equal(after.run.settled, true)
    assert.equal(after.run.outcome, 'aborted')
    assert.equal(after.isStreaming, false, 'the stop button must not become a permanent refusal')
  } finally {
    bridge.runtime.request = originalRequest
    useAppStore.setState(previous)
  }
})

test('P04d — generation time is summed per answer, not across a tool gap', () => {
  const originalNow = Date.now
  const performanceDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let now = 1_000
  let monotonic = 10_000
  Date.now = () => now
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { now: () => monotonic }
  })
  try {
    startRun()
    const sessionKey = useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId
    emit({ type: 'agent_start' })

    emit({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: now } })
    now = 1_050
    monotonic = 10_050
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } })
    assert.equal(useAppStore.getState().run.firstTokenAt, undefined)
    assert.equal(phase(), 'working', 'a text block start has not produced readable text yet')
    now = 1_100
    monotonic = 10_100
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'first' } })
    assert.equal(useAppStore.getState().run.firstTokenAt, 1_100)
    now = 1_400
    monotonic = 10_400
    emit({ type: 'message_end', message: { role: 'assistant', content: [], timestamp: now } })

    // A tool runs for ten seconds between the two answers.
    now = 11_400
    monotonic = 10_400
    emit({ type: 'tool_execution_start', toolCallId: 'gap-tool', toolName: 'bash', args: {} })
    now = 111_400
    monotonic = 20_400
    emit({ type: 'tool_execution_end', toolCallId: 'gap-tool', isError: false })
    now = 11_500
    monotonic = 20_500
    emit({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: now } })
    now = 11_600
    monotonic = 20_600
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'second' } })
    now = 11_900
    monotonic = 20_900
    emit({ type: 'message_end', message: { role: 'assistant', content: [], timestamp: now } })

    // 350ms in the first answer and 300ms in the second. The old first-to-last
    // span would have counted the tool call and produced 10.8s.
    assert.equal(useAppStore.getState().run.generationMs, 650)
    const tool = useAppStore.getState().items.find((item) => item.kind === 'tool' && item.toolCallId === 'gap-tool')
    assert.equal(tool?.kind === 'tool' ? tool.durationMs : undefined, 10_000)
    assert.equal(readSessionTiming(sessionKey).toolDurationsMs['gap-tool'], 10_000)
  } finally {
    Date.now = originalNow
    if (performanceDescriptor) Object.defineProperty(globalThis, 'performance', performanceDescriptor)
  }
})

test('a run-scoped TTFT sample survives user-message and turn events', () => {
  const originalNow = Date.now
  const performanceDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let now = 1_000
  let monotonic = 10_000
  Date.now = () => now
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { now: () => monotonic }
  })
  startRun()
  const sessionKey = useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId
  forgetSessionTiming(sessionKey)
  const queuedRun = {
    phase: 'queued' as const,
    runId: 'queued-ttft-run',
    turns: 0,
    startedAt: now,
    startedMonotonicAt: monotonic,
    settled: false
  }
  useAppStore.setState((state) => ({
    isStreaming: true,
    run: queuedRun,
    threads: {
      ...state.threads,
      [sessionKey]: { ...state.threads[sessionKey], run: queuedRun }
    }
  }))

  try {
    now = 2_000
    monotonic = 11_000
    emit({ type: 'agent_start' })
    monotonic = 12_000
    emit({ type: 'turn_start' })
    const runId = useAppStore.getState().run.runId!
    emit({ type: 'message_start', message: { role: 'user', content: 'Queued prompt', timestamp: now } })
    emitTtft(300)
    assert.equal(useAppStore.getState().run.ttftMs, 300,
      'the run sample survives the user-message event')
    now = 2_300
    monotonic = 12_300
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'first' } })
    now = 2_500
    monotonic = 12_500
    emit({ type: 'agent_settled', aborted: false })

    assert.equal(readSessionTiming(sessionKey).ttftDurationsMs[runId], 300)
  } finally {
    forgetSessionTiming(sessionKey)
    Date.now = originalNow
    if (performanceDescriptor) Object.defineProperty(globalThis, 'performance', performanceDescriptor)
    startRun()
  }
})

test('TTFT remains run-scoped across thinking, tool calls and later model turns', async () => {
  const previous = useAppStore.getState()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let monotonic = 1_000
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => monotonic } })
  let sessionKey: string | undefined
  try {
    await useAppStore.getState().newChat()
    startRun()
    sessionKey = useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId
    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    const runId = useAppStore.getState().run.runId!
    emit({ type: 'message_start', message: { role: 'assistant', content: [] } })
    monotonic = 1_100
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: '' } })
    assert.equal(useAppStore.getState().run.firstTokenAt, undefined)
    monotonic = 1_250
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Thinking' } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 1, delta: '{' } })
    assert.equal(useAppStore.getState().run.ttftMs, undefined,
      'renderer thinking and tool-call deltas do not mint a TTFT sample')
    assert.deepEqual(readSessionTiming(sessionKey).ttftDurationsMs, {})

    monotonic = 527_000
    emitTtft(526_000)
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Final text' } })
    emit({ type: 'message_end', message: { role: 'assistant', content: 'Final text' } })
    assert.equal(readSessionTiming(sessionKey).ttftDurationsMs[runId], 526_000)
    emit({ type: 'tool_execution_start', toolCallId: 'ttft-gap', toolName: 'read', args: {} })
    monotonic = 727_000
    emit({ type: 'tool_execution_end', toolCallId: 'ttft-gap', isError: false })

    emit({ type: 'turn_start' })
    emit({ type: 'message_start', message: { role: 'assistant', content: [] } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 'next-tool', toolName: 'read' } })
    assert.equal(useAppStore.getState().run.firstTokenAt, undefined)
    monotonic = 727_400
    emit({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, delta: '{"path":' } })
    const state = useAppStore.getState()
    const timing = readSessionTiming(sessionKey)
    assert.deepEqual(timing.ttftDurationsMs, { [runId]: 526_000 })
    assert.equal(state.run.ttftMs, 526_000, 'a later model turn does not replace the run sample')
    assert.equal(sessionMetrics(state.items, state.stats, state.run, timing).averageTtftMs, 526_000)
    emit({ type: 'agent_settled', aborted: true })
    assert.equal(Object.keys(readSessionTiming(sessionKey).ttftDurationsMs).length, 1)
  } finally {
    forgetSessionTiming(sessionKey)
    if (descriptor) Object.defineProperty(globalThis, 'performance', descriptor)
    useAppStore.setState(previous)
  }
})

test('TTFT stays prompt-scoped through retry backoff', async () => {
  const previous = useAppStore.getState()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let monotonic = 1_000
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => monotonic } })
  let sessionKey: string | undefined
  try {
    await useAppStore.getState().newChat()
    startRun()
    sessionKey = useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId
    emit({ type: 'agent_start' })
    const runId = useAppStore.getState().run.runId!
    emit({ type: 'turn_start' })
    monotonic = 2_000
    emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 60_000 })
    monotonic = 62_000
    emit({ type: 'turn_start' })
    const turnId = useAppStore.getState().run.turnId!
    monotonic = 62_300
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Retried' } })
    emitTtft(61_300)
    assert.deepEqual(readSessionTiming(sessionKey).ttftDurationsMs, { [runId]: 61_300 })
    assert.notEqual(runId, turnId)
  } finally {
    forgetSessionTiming(sessionKey)
    if (descriptor) Object.defineProperty(globalThis, 'performance', descriptor)
    useAppStore.setState(previous)
  }
})

test('run timing samples are validated, deduplicated and never replaced by renderer deltas', async () => {
  const previous = useAppStore.getState()
  let sessionKey: string | undefined
  try {
    await useAppStore.getState().newChat()
    startRun()
    sessionKey = useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId
    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'Thinking' } })
    assert.equal(useAppStore.getState().run.ttftMs, undefined, 'no source sample means unmeasured')
    for (const statusText of ['invalid', 'null', '{}', '{"ttftMs":-1}', '{"ttftMs":"250"}']) {
      emit({ type: 'extension_ui_request', id: 'invalid-timing', method: 'setStatus',
        statusKey: GENERATION_TIMING_STATUS_KEY, statusText })
      assert.equal(useAppStore.getState().run.ttftMs, undefined)
    }
    emitTtft(250)
    emitTtft(99_999)
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Answer' } })
    assert.equal(useAppStore.getState().run.ttftMs, 250)
    assert.deepEqual(Object.values(readSessionTiming(sessionKey).ttftDurationsMs), [250])
    assert.equal(useAppStore.getState().uiStatuses.some(status => status.key === GENERATION_TIMING_STATUS_KEY), false)

    emit({ type: 'turn_start' })
    emitTtft(26_500)
    assert.equal(useAppStore.getState().run.ttftMs, 250, 'a later turn cannot replace the prompt sample')
    const state = useAppStore.getState()
    assert.equal(sessionMetrics(state.items, state.stats, state.run, readSessionTiming(sessionKey)).averageTtftMs, 250)
  } finally {
    forgetSessionTiming(sessionKey)
    useAppStore.setState(previous)
  }
})

test('a run with no source sample falls back to the client reading, kept at settle', async () => {
  const previous = useAppStore.getState()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let monotonic = 1_000
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => monotonic } })
  let sessionKey: string | undefined
  try {
    await useAppStore.getState().newChat()
    startRun()
    sessionKey = useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId
    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    const runId = useAppStore.getState().run.runId!
    monotonic = 1_450
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'First' } })
    assert.equal(useAppStore.getState().run.ttftMs, 450, 'the client reading fills the empty slot')
    assert.equal(useAppStore.getState().run.ttftSource, 'renderer')
    assert.deepEqual(readSessionTiming(sessionKey).ttftDurationsMs, {},
      'a fallback waits for settle: the source sample comes after the first text')
    emit({ type: 'message_end', message: { role: 'assistant', content: 'First' } })
    monotonic = 2_000
    emit({ type: 'agent_settled', aborted: false })
    assert.deepEqual(readSessionTiming(sessionKey).ttftDurationsMs, { [runId]: 450 })
  } finally {
    forgetSessionTiming(sessionKey)
    if (descriptor) Object.defineProperty(globalThis, 'performance', descriptor)
    useAppStore.setState(previous)
  }
})

test('the source sample replaces the client fallback instead of being dropped', async () => {
  const previous = useAppStore.getState()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let monotonic = 1_000
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => monotonic } })
  let sessionKey: string | undefined
  try {
    await useAppStore.getState().newChat()
    startRun()
    sessionKey = useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId
    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    const runId = useAppStore.getState().run.runId!
    monotonic = 1_300
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'First' } })
    assert.equal(useAppStore.getState().run.ttftSource, 'renderer')
    emitTtft(280)
    assert.equal(useAppStore.getState().run.ttftMs, 280, 'the wire-side reading wins')
    assert.equal(useAppStore.getState().run.ttftSource, 'extension')
    assert.deepEqual(readSessionTiming(sessionKey).ttftDurationsMs, { [runId]: 280 })
    monotonic = 1_900
    emit({ type: 'agent_settled', aborted: false })
    assert.deepEqual(readSessionTiming(sessionKey).ttftDurationsMs, { [runId]: 280 },
      'settle does not write the replaced fallback over the source sample')
  } finally {
    forgetSessionTiming(sessionKey)
    if (descriptor) Object.defineProperty(globalThis, 'performance', descriptor)
    useAppStore.setState(previous)
  }
})

test('a stalled request is not kept as a client TTFT reading', async () => {
  const previous = useAppStore.getState()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let monotonic = 1_000
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => monotonic } })
  let sessionKey: string | undefined
  try {
    await useAppStore.getState().newChat()
    startRun()
    sessionKey = useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId
    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    monotonic = 1_000 + MAX_TTFT_MS + 1
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Very late' } })
    assert.equal(useAppStore.getState().run.ttftMs, undefined)
    monotonic += 500
    emit({ type: 'agent_settled', aborted: false })
    assert.deepEqual(readSessionTiming(sessionKey).ttftDurationsMs, {},
      'a stalled boundary leaves the run unmeasured')
    assert.equal(useAppStore.getState().run.ttftMs, undefined)
  } finally {
    forgetSessionTiming(sessionKey)
    if (descriptor) Object.defineProperty(globalThis, 'performance', descriptor)
    useAppStore.setState(previous)
  }
})

test('P04e — a steer keeps accumulating its round, and the settle records it on the round prompt', async () => {
  const previous = useAppStore.getState()
  const originalNow = Date.now
  const performanceDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let now = 1_000
  let monotonic = 10_000
  let sessionKey: string | undefined
  Date.now = () => now
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { now: () => monotonic }
  })
  try {
    await useAppStore.getState().newChat()
    startRun()
    sessionKey = useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId

    emit({ type: 'message_start', message: { role: 'user', content: 'First prompt', timestamp: 1_000 } })
    const runId = useAppStore.getState().run.runId
    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    emit({ type: 'message_start', message: { role: 'assistant', content: [] } })
    monotonic = 10_100
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'first answer' } })
    monotonic = 10_400
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] } })
    assert.equal(useAppStore.getState().run.generationMs, 300)

    now = 2_000
    emit({ type: 'message_start', message: { role: 'user', content: 'Steer prompt', timestamp: 2_000 } })
    assert.equal(useAppStore.getState().run.runId, runId, 'the steer remains in the same run')
    // The interjection continues the round: its window keeps the answer that
    // came before it, so the reopened turn's TPS covers what it actually spent.
    assert.equal(useAppStore.getState().run.generationMs, 300)

    emit({ type: 'turn_start' })
    emit({ type: 'message_start', message: { role: 'assistant', content: [] } })
    monotonic = 10_500
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'steered answer' } })
    monotonic = 10_800
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'steered answer' }] } })
    assert.equal(useAppStore.getState().run.generationMs, 600)

    emit({ type: 'agent_settled', aborted: false })
    const timings = readSessionTiming(sessionKey)
    // The round's own prompt is the anchor `Thread` and `sessionMetrics` look up
    // when the conversation is reopened; a key on the interjection is never read.
    // The run is part of the key, so a second round on the prompt adds its own.
    const windows = Object.keys(timings.generationWindowMs)
    assert.equal(windows.filter((key) => key.startsWith('user:0:1000:')).length, 1)
    assert.equal(timings.generationWindowMs[windows.find((key) => key.startsWith('user:0:1000:'))!], 600)
    assert.equal(windows.some((key) => key.startsWith('user:1:2000')), false)
  } finally {
    if (sessionKey) forgetSessionTiming(sessionKey)
    Date.now = originalNow
    if (performanceDescriptor) Object.defineProperty(globalThis, 'performance', performanceDescriptor)
    useAppStore.setState(previous)
  }
})

test('TPS pairs completed message usage with its generation time across streamed blocks', async () => {
  const previous = useAppStore.getState()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  const frameDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame')
  Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: undefined })
  let monotonic = 1_000
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { now: () => monotonic }
  })
  const speed = () => {
    const state = useAppStore.getState()
    return sessionMetrics(state.items, state.stats, state.run).tps
  }
  const usage = (output: number) => ({ input: 10, output, cacheRead: 0, cacheWrite: 0, totalTokens: 10 + output })
  try {
    await useAppStore.getState().newChat()
    startRun()
    emit({ type: 'message_start', message: { role: 'user', content: 'First prompt', timestamp: 1_000 } })
    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    emit({ type: 'message_start', message: { role: 'assistant', content: [] } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'First answer' } })
    assert.equal(speed(), null, 'there is no completed sample yet')
    monotonic = 2_000
    emit({ type: 'message_end', message: { role: 'assistant', content: 'First answer', usage: usage(60) } })
    assert.equal(speed(), 60)

    emit({ type: 'tool_execution_start', toolCallId: 'tps-gap', toolName: 'read', args: {} })
    monotonic = 12_000
    emit({ type: 'tool_execution_end', toolCallId: 'tps-gap', isError: false })
    emit({ type: 'turn_start' })
    emit({ type: 'message_start', message: { role: 'assistant', content: [] } })
    assert.equal(useAppStore.getState().run.messageGenerationBaseMs, 1_000)
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } })
    monotonic = 12_500
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0, content: 'Thinking' } })
    assert.equal(speed(), 60, 'a finished block still has no final message usage')
    monotonic = 12_600
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 1 } })
    for (monotonic of [12_700, 12_800, 13_000]) {
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'more' } })
      assert.equal(speed(), 60, 'text deltas keep the completed reading')
    }
    monotonic = 13_100
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 1, content: 'Second answer' } })
    assert.equal(speed(), 60)
    emit({ type: 'message_end', message: { role: 'assistant', content: 'Second answer', usage: usage(120) } })
    assert.equal(speed(), 90, '180 tokens over 2s of generation; the tool gap is excluded')

    // A steer continues the round rather than starting one: the window keeps the
    // generation it already measured, so the reopened turn's TPS covers the whole
    // round (the interjection's own answer adds to it). The next assistant
    // message takes a fresh base, so its reading is still its own.
    emit({ type: 'message_start', message: { role: 'user', content: 'Steer prompt', timestamp: 2_000 } })
    assert.equal(useAppStore.getState().run.messageGenerationBaseMs, 1_000)
    assert.equal(speed(), 90, 'a held interjection is not a new prompt to measure')
  } finally {
    forgetSessionTiming(useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId)
    if (descriptor) Object.defineProperty(globalThis, 'performance', descriptor)
    if (frameDescriptor) Object.defineProperty(globalThis, 'requestAnimationFrame', frameDescriptor)
    useAppStore.setState(previous)
  }
})

test('a settle records the run\'s output tokens beside its generation window', async () => {
  const previous = useAppStore.getState()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let monotonic = 1_000
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => monotonic } })
  let sessionKey: string | undefined
  const usage = (output: number) => ({
    input: 10, output, cacheRead: 0, cacheWrite: 0, totalTokens: 10 + output
  })
  try {
    await useAppStore.getState().newChat()
    startRun()
    sessionKey = useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId
    emit({ type: 'message_start', message: { role: 'user', content: 'Prompt', timestamp: 1_000 } })
    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    emit({ type: 'message_start', message: { role: 'assistant', content: [] } })
    monotonic = 1_100
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'answer' } })
    monotonic = 1_600
    emit({ type: 'message_end', message: { role: 'assistant', content: 'answer', usage: usage(120) } })
    emit({ type: 'agent_settled', aborted: false })
    const timing = readSessionTiming(sessionKey)
    const key = Object.keys(timing.generationWindowMs).find((id) => id.startsWith('user:0:1000:'))
    assert.ok(key, 'the window is keyed by its run')
    assert.equal(timing.generationWindowMs[key], 500)
    // The tokens live beside the window that timed them: a turn can also hold
    // answers from a run that never settled, and those must not be divided by
    // another run's clock.
    assert.equal(timing.generationOutputTokens[key], 120)
  } finally {
    if (sessionKey) forgetSessionTiming(sessionKey)
    if (descriptor) Object.defineProperty(globalThis, 'performance', descriptor)
    useAppStore.setState(previous)
  }
})

test('P05 — a retry is reported as retrying, not as a finished run', () => {
  startRun()
  emit({ type: 'agent_start' })
  emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 100 })
  assert.equal(phase(), 'retrying')
  assert.equal(useAppStore.getState().retry?.attempt, 1)

  emit({ type: 'auto_retry_end' })
  assert.equal(phase(), 'working')
  assert.equal(useAppStore.getState().retry, undefined)
})

test('P05a — a retry deadline survives view reads and clears when Pi starts the next attempt', () => {
  for (const next of ['agent_start', 'turn_start']) {
    startRun()
    emit({ type: 'agent_start' })
    const runId = useAppStore.getState().run.runId
    const before = Date.now()
    emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 8, delayMs: 60_000, errorMessage: '429 RPM' })
    const retry = useAppStore.getState().retry
    assert.ok(retry)
    assert.ok(retry.retryAt >= before + 60_000)
    assert.ok(retry.retryAt <= Date.now() + 60_000)
    assert.equal(useAppStore.getState().isStreaming, true)
    assert.equal(useAppStore.getState().run.settled, false)

    emit({ type: next })
    assert.equal(useAppStore.getState().retry, undefined, next)
    assert.equal(phase(), 'working', next)
    assert.equal(useAppStore.getState().run.runId, runId, 'a retry continues the same run')
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Recovered' } })
    assert.equal(phase(), 'generating')
  }
})

test('P05b — retry events cannot hide a stop or an approval request', async () => {
  for (const priority of ['aborting', 'waiting_approval'] as const) {
    startRun()
    emit({ type: 'agent_start' })
    if (priority === 'aborting') {
      await useAppStore.getState().stop()
    } else {
      emit({ type: 'extension_ui_request', id: 'retry-approval', method: 'confirm', title: 'Proceed?' })
    }
    emit({ type: 'auto_retry_start', attempt: 1, delayMs: 100 })
    assert.equal(phase(), priority)
    emit({ type: 'auto_retry_end', success: false, finalError: 'Retry cancelled' })
    assert.equal(phase(), priority)
    emit({ type: 'agent_settled', aborted: true })
    assert.equal(phase(), 'idle')
    assert.equal(useAppStore.getState().retry, undefined)
  }
})

test('P06 — a search hit switches the view and does not stop the running conversation', async () => {
  const previous = useAppStore.getState()
  let stops = 0
  let switches = 0
  useAppStore.setState({
    isStreaming: true,
    activeSessionFile: 'active.jsonl',
    pendingJump: undefined,
    stop: async () => { stops += 1 },
    selectSession: async () => { switches += 1 },
    showToast: () => {}
  })
  try {
    await useAppStore.getState().openSearchHit({
      sessionId: 'other', file: 'other.jsonl', cwd: 'C:/project',
      preview: 'Another conversation', updatedAt: 0,
      role: 'assistant', snippet: 'search result', matchStart: 0, matchLength: 6, messageIndex: 0
    }, 'search')
    assert.equal(stops, 0)
    assert.equal(switches, 1)
  } finally {
    useAppStore.setState(previous)
  }
})

test('an explicit runtime start cancels the pending speculative prewarm', async () => {
  const previous = useAppStore.getState()
  const runtimeBridge = bridge.runtime as typeof bridge.runtime & {
    ensure: (options: unknown) => Promise<{ ok: boolean }>
    stop: (key?: string) => Promise<void>
  }
  const dynamicRuntime = bridge.runtime as unknown as Record<string, unknown>
  const originalEnsure = dynamicRuntime.ensure
  const originalStop = dynamicRuntime.stop
  const file = 'C:/tmp/prewarm-explicit-start.jsonl'
  let ensures = 0
  let stops = 0

  runtimeBridge.ensure = async () => {
    ensures += 1
    return { ok: true }
  }
  runtimeBridge.stop = async () => {
    stops += 1
  }
  useAppStore.setState({
    workspace: undefined,
    settings: { ...previous.settings, workspaces: [], activeWorkspaceId: null },
    activeSessionFile: undefined,
    draftId: undefined,
    threads: {}
  })

  try {
    await useAppStore.getState().selectSession({
      id: 'prewarm-explicit-start', file, cwd: '', preview: 'Existing chat', updatedAt: 1, messageCount: 1
    })
    await useAppStore.getState().ensureRuntime(file, 'explicit-action')
    // Wait for twice the prewarm delay: the assertion is "the timer did not fire",
    // so a margin that is only barely longer than the delay would let a slow
    // machine pass while the bug is present (the late timer lands after the check).
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    assert.equal(ensures, 1, 'the timer must not start the same runtime a second time')

    await useAppStore.getState().newChat()
    assert.equal(stops, 0, 'leaving the chat must not stop its explicitly started runtime')
  } finally {
    await useAppStore.getState().newChat()
    useAppStore.setState(previous)
    if (originalEnsure === undefined) delete dynamicRuntime.ensure
    else dynamicRuntime.ensure = originalEnsure
    if (originalStop === undefined) delete dynamicRuntime.stop
    else dynamicRuntime.stop = originalStop
  }
})

test('project selection supports starting, restoring and reopening chats without a project', async () => {
  const previous = useAppStore.getState()
  const originalBridge = { get: bridge.settings.get, patch: bridge.settings.patch, start: bridge.runtime.start }
  const workspace = { id: 'project', path: 'C:/project', name: 'Project', lastOpenedAt: 1 }
  let saved: AppSettings = { ...previous.settings, workspaces: [workspace], activeWorkspaceId: workspace.id }
  const starts: RuntimeStartOptions[] = []
  bridge.settings.get = () => ok(saved)
  bridge.settings.patch = (patch: unknown) => {
    saved = { ...saved, ...patch as Partial<AppSettings> }
    return ok(saved)
  }
  bridge.runtime.start = (options) => {
    starts.push(options)
    return ok({ ok: true })
  }
  useAppStore.setState({ workspace, settings: saved, isStreaming: false })
  try {
    await useAppStore.getState().switchProject(null, { allowWhileRunning: true })
    assert.equal(useAppStore.getState().workspace, undefined)
    assert.equal(saved.activeWorkspaceId, null, 'the no-project choice must survive serialization')
    assert.deepEqual(saved.workspaces, [workspace], 'existing projects must remain registered')
    assert.equal(starts.length, 0, 'opening a project view must not start Pi')

    useAppStore.setState({ workspace, settings: previous.settings })
    await useAppStore.getState().bootstrap()
    assert.equal(useAppStore.getState().workspace, undefined, 'startup must respect the no-project choice')
    assert.equal(starts.length, 0)

    useAppStore.setState({ workspace, settings: { ...saved, activeWorkspaceId: workspace.id } })
    await useAppStore.getState().selectSession({
      id: 'chat', file: 'chat.jsonl', cwd: '', preview: 'General chat', updatedAt: 1, messageCount: 1
    })
    assert.equal(useAppStore.getState().workspace, undefined)
    assert.equal(useAppStore.getState().activeSessionFile, 'chat.jsonl')
    assert.equal(starts.length, 0, 'viewing a conversation must not start Pi')
    assert.equal(saved.activeWorkspaceId, null)

    await useAppStore.getState().selectSession({
      id: 'project-chat', file: 'project.jsonl', cwd: workspace.path,
      preview: 'Project chat', updatedAt: 1, messageCount: 1
    })
    assert.equal(useAppStore.getState().workspace?.id, workspace.id)
    assert.equal(saved.activeWorkspaceId, workspace.id, 'returning to a project restores its selection')
    assert.equal(starts.length, 0)
  } finally {
    bridge.settings.get = originalBridge.get
    bridge.settings.patch = originalBridge.patch
    bridge.runtime.start = originalBridge.start
    useAppStore.setState(previous)
  }
})

test('renaming a projectless conversation never switches an active project runtime', async () => {
  const previous = useAppStore.getState()
  const originalRequest = bridge.runtime.request
  const sessions = bridge.sessions as { list: () => Promise<unknown>; rename?: (file: string, name: string) => Promise<boolean> }
  const originalRename = sessions.rename
  const workspace = { id: 'project', path: 'C:/project', name: 'Project', lastOpenedAt: 1 }
  const requests: string[] = []
  const renames: { file: string; name: string }[] = []
  bridge.runtime.request = (command: string) => {
    requests.push(command)
    return ok({})
  }
  sessions.rename = (file, name) => {
    renames.push({ file, name })
    return ok(true)
  }
  useAppStore.setState({
    workspace,
    activeSessionFile: undefined,
    status: { phase: 'ready', cwd: workspace.path },
    sessions: [{
      id: 'chat',
      file: 'chat.jsonl',
      cwd: '',
      preview: 'General chat',
      updatedAt: 1,
      messageCount: 1
    }]
  })
  try {
    await useAppStore.getState().renameSessionFile('chat.jsonl', 'Renamed chat')
    assert.deepEqual(requests, [], 'a cross-workspace rename must not switch Pi sessions')
    assert.deepEqual(renames, [{ file: 'chat.jsonl', name: 'Renamed chat' }])
    assert.equal(useAppStore.getState().activeSessionFile, undefined)
    assert.equal(useAppStore.getState().workspace?.path, workspace.path)
  } finally {
    bridge.runtime.request = originalRequest
    sessions.rename = originalRename
    useAppStore.setState(previous)
  }
})

test('a project view changes immediately while a conversation is still running', async () => {
  const previous = useAppStore.getState()
  const originalPatch = bridge.settings.patch
  const workspace = { id: 'project', path: 'C:/project', name: 'Project', lastOpenedAt: 1 }
  bridge.settings.patch = (patch: unknown) => ok({ ...previous.settings, workspaces: [workspace], ...patch as object })
  useAppStore.setState({
    workspace,
    isStreaming: true,
    settings: { ...previous.settings, workspaces: [workspace], activeWorkspaceId: workspace.id },
    showToast: () => {}
  })
  try {
    await useAppStore.getState().switchProject(null)
    assert.equal(useAppStore.getState().workspace, undefined)
    assert.equal(useAppStore.getState().pendingProject, undefined)
  } finally {
    bridge.settings.patch = originalPatch
    useAppStore.setState(previous)
  }
})

test('opening another workspace does not stop or blank a running conversation', async () => {
  const previous = useAppStore.getState()
  const kept = {
    id: 'keep',
    kind: 'notice' as const,
    level: 'info' as const,
    text: 'stay',
    timestamp: 1,
    order: 1
  }
  useAppStore.setState({
    items: [kept],
    threads: {
      'C:/old/a.jsonl': {
        items: [kept],
        run: { phase: 'working', turns: 1, settled: false },
        isStreaming: true,
        transport: 'connected',
        uiStatuses: [],
        uiWidgets: [],
        queue: { steering: [], followUp: [] },
        status: { phase: 'ready', cwd: 'C:/old' },
        forkTargets: [],
        version: 2
      }
    },
    activeSessionFile: 'C:/old/a.jsonl',
    isStreaming: true,
    status: { phase: 'ready', cwd: 'C:/old' },
    transport: 'connected',
    workspace: { id: 'old', path: 'C:/old', name: 'Old', lastOpenedAt: 1 }
  })
  try {
    await useAppStore.getState().openWorkspace({
      id: 'new',
      path: 'C:/new',
      name: 'New',
      lastOpenedAt: 2
    })
    const next = useAppStore.getState()
    assert.equal(next.workspace?.name, 'New')
    assert.equal(next.threads['C:/old/a.jsonl']?.isStreaming, true)
    assert.equal(next.threads['C:/old/a.jsonl']?.items[0]?.id, 'keep')
    assert.notEqual(next.activeSessionFile, 'C:/old/a.jsonl')
  } finally {
    useAppStore.setState(previous)
  }
})

test('context stats skip the transcript fetch when a request breakdown is known', async () => {
  const previous = useAppStore.getState()
  const originalRequest = bridge.runtime.request
  const commands: string[] = []
  bridge.runtime.request = (command: string) => {
    commands.push(command)
    return ok({})
  }
  const sessionKey = 'C:/sessions/context.jsonl'
  const requestBreakdown = {
    systemPrompt: 10,
    toolDefinitions: 20,
    conversationMessages: 30,
    source: 'request' as const
  }
  try {
    useAppStore.setState({
      activeSessionFile: sessionKey,
      draftId: undefined,
      contextBreakdown: requestBreakdown,
      stats: undefined
    })
    await useAppStore.getState().readSessionStats(sessionKey)
    assert.ok(commands.includes('get_session_stats'), 'the live statistics are still read')
    assert.equal(commands.includes('get_messages'), false, 'the transcript is not copied again')

    commands.length = 0
    useAppStore.setState({
      activeSessionFile: sessionKey,
      draftId: undefined,
      contextBreakdown: { ...requestBreakdown, source: 'session' },
      stats: undefined
    })
    await useAppStore.getState().readSessionStats(sessionKey)
    assert.ok(commands.includes('get_messages'), 'an estimate can still be refreshed')
  } finally {
    bridge.runtime.request = originalRequest
    useAppStore.setState(previous)
  }
})

test('extension status and widget text lose their terminal colour codes', async () => {
  const previous = useAppStore.getState()
  try {
    await useAppStore.getState().newChat()
    emit({
      type: 'extension_ui_request',
      method: 'setStatus',
      statusKey: 'mcp',
      statusText: '\u001b[38;2;167;152;215mMCP: 3 servers enabled\u001b[39m'
    })
    const status = useAppStore.getState().uiStatuses.find((entry) => entry.key === 'mcp')
    assert.equal(status?.text, 'MCP: 3 servers enabled')

    emit({
      type: 'extension_ui_request',
      method: 'setWidget',
      widgetKey: 'ponytail',
      widgetLines: ['\u001b[31mponytail: FULL\u001b[39m'],
      widgetPlacement: 'aboveEditor'
    })
    const widget = useAppStore.getState().uiWidgets.find((entry) => entry.key === 'ponytail')
    assert.deepEqual(widget?.lines, ['ponytail: FULL'])
  } finally {
    useAppStore.setState(previous)
  }
})

test('an informational extension notification does not interrupt the composer', async () => {
  const previous = useAppStore.getState()
  try {
    await useAppStore.getState().newChat()
    useAppStore.setState({ toast: undefined })
    emit({
      type: 'extension_ui_request',
      method: 'notify',
      notifyType: 'info',
      message: 'Ponytail loaded: full'
    })
    assert.equal(useAppStore.getState().toast, undefined)
  } finally {
    useAppStore.setState(previous)
  }
})

test('submitting a prompt or receiving a user message pins scroll memory to bottom and flushes immediately', async () => {
  const previous = useAppStore.getState()
  const originalRaf = (globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame
  try {
    await useAppStore.getState().newChat()
    const key = useAppStore.getState().draftId!
    const beforeSeq = useAppStore.getState().submitSeq ?? 0

    rememberScrollPosition(key, { top: 120, atBottom: false })
    assert.equal(readScrollMemory(key)?.atBottom, false)

    await useAppStore.getState().send('Jump to latest', [])
    const afterSendSeq = useAppStore.getState().submitSeq ?? 0
    assert.ok(afterSendSeq > beforeSeq, 'send increments submitSeq')
    assert.equal(readScrollMemory(key)?.atBottom, true, 'send resets scroll memory to follow bottom')

    // Defer animation frames so we can verify user message_start flushes synchronously
    const queuedFrames: (() => void)[] = []
    ;(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (cb: () => void) => {
      queuedFrames.push(cb)
      return queuedFrames.length
    }
    rememberScrollPosition(key, { top: 80, atBottom: false })
    emit({
      type: 'message_start',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'Jump to latest' }],
        timestamp: Date.now()
      }
    })
    assert.equal(readScrollMemory(key)?.atBottom, true, 'user message_start pins scroll memory to bottom')
    assert.ok((useAppStore.getState().submitSeq ?? 0) > afterSendSeq, 'user message_start increments submitSeq')
    assert.equal(useAppStore.getState().items.at(-1)?.kind, 'user', 'user message_start flushes synchronously')
  } finally {
    ;(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = originalRaf
    useAppStore.setState(previous)
  }
})

test('the first words accompany the generating phase while the rest wait for a frame', async () => {
  const previous = useAppStore.getState()
  const originalRaf = globalThis.requestAnimationFrame
  try {
    await previous.newChat()
    globalThis.requestAnimationFrame = () => 1
    emit({ type: 'agent_start' })
    emit({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 1 } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } })
    const text = () => {
      const block = useAppStore.getState().items.find(item => item.kind === 'assistant')?.blocks[0]
      return block?.type === 'text' ? block.text : undefined
    }
    const send = (delta: string) => emit({
      type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta }
    })
    send('first')
    assert.equal(phase(), 'generating')
    assert.equal(text(), 'first')
    send(' second')
    assert.equal(text(), 'first')
    emit({ type: 'agent_settled', aborted: false })
    assert.equal(text(), 'first second')
  } finally {
    globalThis.requestAnimationFrame = originalRaf
    useAppStore.setState(previous)
  }
})

test('redaction survives coalescing thinking deltas in the same animation frame', async () => {
  const previous = useAppStore.getState()
  const originalRaf = globalThis.requestAnimationFrame
  try {
    await useAppStore.getState().newChat()
    globalThis.requestAnimationFrame = () => 1
    emit({ type: 'agent_start' })
    emit({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 1 } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } })
    for (const redacted of [false, true]) {
      const delta = redacted ? 'Redacted' : 'Before'
      const partial = { role: 'assistant', content: [{ type: 'thinking', thinking: delta, redacted }] }
      emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta, partial } })
    }
    emit({ type: 'agent_settled', aborted: false })
    const assistant = useAppStore.getState().items.find((item) => item.kind === 'assistant')
    assert.deepEqual(assistant?.blocks, [{ type: 'thinking', text: '', redacted: true }])
  } finally {
    globalThis.requestAnimationFrame = originalRaf
    useAppStore.setState(previous)
  }
})

test('threadsMetaVersion and activeToolsRevision ignore text deltas and increment on meta/tool/switch transitions', async () => {
  const previous = useAppStore.getState()
  const originalHydrate = (bridge.sessions as unknown as { hydrate?: unknown }).hydrate
  try {
    await useAppStore.getState().newChat()
    const key = useAppStore.getState().draftId!
    const vStartMeta = useAppStore.getState().threadsMetaVersion
    const vStartTools = useAppStore.getState().activeToolsRevision

    emit({ type: 'agent_start' })
    const afterStartMeta = useAppStore.getState().threadsMetaVersion
    assert.ok(afterStartMeta > vStartMeta, 'agent_start flips isStreaming and bumps threadsMetaVersion')
    assert.equal(useAppStore.getState().activeToolsRevision, vStartTools, 'agent_start alone does not bump activeToolsRevision')

    emit({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'First prompt' }], timestamp: 1 } })
    const afterUserMeta = useAppStore.getState().threadsMetaVersion
    assert.ok(afterUserMeta > afterStartMeta, 'first user prompt changes firstPrompt and bumps threadsMetaVersion')
    assert.equal(useAppStore.getState().activeToolsRevision, vStartTools)

    emit({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 2 } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } })
    const preStreamMeta = useAppStore.getState().threadsMetaVersion
    const preStreamTools = useAppStore.getState().activeToolsRevision

    for (let i = 0; i < 10; i += 1) {
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: `chunk-${i} ` } })
      emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 1, delta: `thought-${i}` } })
    }
    assert.equal(useAppStore.getState().threadsMetaVersion, preStreamMeta, 'text/thinking deltas never bump threadsMetaVersion')
    assert.equal(useAppStore.getState().activeToolsRevision, preStreamTools, 'text/thinking deltas never bump activeToolsRevision')

    emit({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 2,
        toolCall: { type: 'toolCall', id: 'tool-rev-1', name: 'read', arguments: { path: 'a.ts' } }
      }
    })
    assert.ok(useAppStore.getState().activeToolsRevision > preStreamTools, 'adding a tool bumps activeToolsRevision')
    const afterToolAdd = useAppStore.getState().activeToolsRevision
    emit({ type: 'tool_execution_end', toolCallId: 'tool-rev-1', toolName: 'read', isError: false, result: 'ok' })
    assert.ok(useAppStore.getState().activeToolsRevision > afterToolAdd, 'completing a tool bumps activeToolsRevision')

    emit({ type: 'agent_settled', aborted: false })
    assert.ok(useAppStore.getState().threadsMetaVersion > preStreamMeta, 'agent_settled clears isStreaming and bumps threadsMetaVersion')

    const beforeSwitchTools = useAppStore.getState().activeToolsRevision
    ;(bridge.sessions as unknown as { hydrate?: (file: string) => Promise<SessionHydrationResult> }).hydrate = async () => ({
      messages: [],
      historyTruncated: false
    })
    await useAppStore.getState().selectSession({
      id: 'rev-session',
      file: `C:/tmp/rev-${Date.now()}.jsonl`,
      cwd: '',
      preview: 'empty',
      updatedAt: 1,
      messageCount: 0
    })
    assert.ok(useAppStore.getState().activeToolsRevision > beforeSwitchTools, 'selecting another session bumps activeToolsRevision')
    assert.equal(typeof key, 'string')
  } finally {
    if (originalHydrate === undefined) delete (bridge.sessions as unknown as { hydrate?: unknown }).hydrate
    else (bridge.sessions as unknown as { hydrate?: unknown }).hydrate = originalHydrate
    useAppStore.setState(previous)
  }
})

test('a rejected launch preserves the original conversation draft on disk', async () => {
  const previous = useAppStore.getState()
  const saved = localValues.get(COMPOSER_DRAFTS_STORAGE_KEY)
  const startup = Promise.withResolvers<string>()
  try {
    await previous.newChat()
    const key = useAppStore.getState().draftId!
    useAppStore.setState({ ensureRuntime: () => startup.promise })
    useAppStore.getState().updateDraft(key, {
      text: 'Keep this unsent message',
      images: [{ id: 'image', name: 'capture.png', type: 'image', data: 'YQ==', mimeType: 'image/png', bytes: 1 }],
      files: [{ id: 'reference', name: 'notes.md', path: 'notes.md' }]
    })
    const draft = useAppStore.getState().drafts[key]
    const submission = useAppStore.getState().submitComposerDraft(key, { draft, text: draft.text, kind: 'steer' })
    assert.deepEqual(loadComposerDrafts().drafts[key], draft, 'the draft remains recoverable before the response')

    await useAppStore.getState().newChat()
    const other = useAppStore.getState().draftId!
    useAppStore.getState().updateDraft(other, { text: 'Draft in another conversation' })
    startup.reject(new Error('Pi failed to start'))
    assert.equal(await submission, false)
    assert.equal(useAppStore.getState().draftId, other)
    assert.deepEqual(useAppStore.getState().drafts[key], draft)
    assert.deepEqual(loadComposerDrafts().drafts[key], draft)
    assert.equal(useAppStore.getState().drafts[other]?.text, 'Draft in another conversation')
    useAppStore.getState().clearDraft(other)
    useAppStore.getState().clearDraft(key)
  } finally {
    if (saved === undefined) localValues.delete(COMPOSER_DRAFTS_STORAGE_KEY)
    else localValues.set(COMPOSER_DRAFTS_STORAGE_KEY, saved)
    useAppStore.setState(previous)
  }
})

test('updateDraft debounces localStorage writes on typing and flushes on clear/switch, and refreshGit/refreshSessions dedupe in-flight calls', async () => {
  const previous = useAppStore.getState()
  const originalSetItem = window.localStorage.setItem
  const originalGitStatus = bridge.git.status
  const originalSessionsList = bridge.sessions.list
  let draftWrites = 0
  let gitCalls = 0
  let sessionCalls = 0

  try {
    window.localStorage.setItem = (key: string, value: string) => {
      if (key === 'pi-desktop.composer-drafts.v1') draftWrites += 1
      localValues.set(key, value)
    }
    await useAppStore.getState().newChat()
    const key = useAppStore.getState().draftId!
    draftWrites = 0

    for (let i = 0; i < 20; i += 1) {
      useAppStore.getState().updateDraft(key, { text: `typing-${i}` })
    }
    assert.equal(useAppStore.getState().drafts[key]?.text, 'typing-19')
    assert.equal(draftWrites, 0, 'keystrokes debounce localStorage serialization')

    await useAppStore.getState().newChat()
    assert.ok(draftWrites >= 1, 'newChat flushes the pending draft snapshot immediately')

    let resolveGit!: (value: { isRepo: boolean }) => void
    let resolveSessions!: (value: []) => void
    bridge.git.status = () => {
      gitCalls += 1
      return new Promise((resolve) => { resolveGit = resolve })
    }
    bridge.sessions.list = () => {
      sessionCalls += 1
      return new Promise((resolve) => { resolveSessions = resolve })
    }

    const g1 = useAppStore.getState().refreshGit()
    const g2 = useAppStore.getState().refreshGit()
    const s1 = useAppStore.getState().refreshSessions()
    const s2 = useAppStore.getState().refreshSessions()
    assert.equal(gitCalls, 1, 'concurrent refreshGit calls reuse the in-flight request')
    assert.equal(sessionCalls, 1, 'concurrent refreshSessions calls reuse the in-flight request')

    resolveGit({ isRepo: false })
    resolveSessions([])
    await Promise.all([g1, g2, s1, s2])
  } finally {
    window.localStorage.setItem = originalSetItem
    bridge.git.status = originalGitStatus
    bridge.sessions.list = originalSessionsList
    useAppStore.setState(previous)
  }
})

test('Thread keys the live summary to the turn that owns the run, not to the last one', () => {
  const threadSource = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/Thread.tsx'),
    'utf8'
  )
  const summarySource = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/conversation/RunSummary.tsx'),
    'utf8'
  )
  assert.match(summarySource, /export function isLiveRunSummary\(/)
  // A cold-start send mints the run id before Pi echoes the prompt; the
  // previous answer must not wear the live summary for that whole gap.
  assert.match(
    threadSource,
    /const liveRunSummaryInTurn =\s*isLiveRunSummary\(run\) && visibleTurns\.length > 0 && runWorksInTurn\(run, visibleTurns\[visibleTurns\.length - 1\]\)/
  )
  // A manual compaction on a settled conversation keeps `run.settled` true
  // while `run.compaction` is set: the turn-owned status row renders, so the
  // standalone row below the transcript must stand down or the same
  // "Compacting context…" label is drawn twice.
  assert.match(
    threadSource,
    /const liveStatusInTurn =\s*visibleTurns\.length > 0 && runWorksInTurn\(run, visibleTurns\[visibleTurns\.length - 1\]\)/
  )
  assert.match(threadSource, /runOpen && !liveStatusInTurn \? \(\s*<RunStatusRow/)
  assert.equal(threadSource.includes('!liveRunSummaryInTurn && runOpen'), false)
  assert.match(threadSource, /const runIsThisTurns = runWorksInTurn\(run, turn\)/)
  assert.match(threadSource, /const liveOutcome = isLastTurn && runIsThisTurns && isLiveRunSummary\(run\)/)
  assert.match(threadSource, /const liveTail = isLastTurn && runIsThisTurns && !run\.settled/)
  // The footer belongs to a settled answer, not to "the last turn while any
  // run is open": the previous answer keeps it through the cold-start gap.
  assert.match(threadSource, /const replySettled = lastAssistant && !lastAssistant\.streaming && \(!isLastTurn \|\| !liveTail\)/)
  assert.match(threadSource, /isLastTurn && runIsThisTurns &&\s*\(run\.outcome === 'aborted'/)
  assert.equal(threadSource.includes('sessionTurns.length > 0'), false)
})

test('Goal Mode entry_appended records separate per-round timings, resets roundTurns, and keeps total turns/generationMs', async () => {
  const previous = useAppStore.getState()
  const originalNow = Date.now
  const performanceDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let now = 1_000
  let monotonic = 100
  Date.now = () => now
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => monotonic } })
  let sessionKey: string | undefined

  try {
    await previous.newChat()
    startRun()
    sessionKey = useAppStore.getState().activeSessionFile ?? useAppStore.getState().draftId
    assert.ok(sessionKey)

    emit({
      type: 'message_start',
      message: { role: 'user', content: [{ type: 'text', text: 'Goal prompt' }], timestamp: 1000 },
    })
    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    monotonic = 300
    emit({
      type: 'message_start',
      message: { role: 'assistant', content: [], timestamp: 1100 },
    })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Round 1' } })
    monotonic = 1_500
    now = 2_000
    emit({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Round 1 answer' }],
        timestamp: 1500,
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      },
    })
    emit({ type: 'turn_end' })
    emit({ type: 'agent_end', messages: [] })

    const beforeContinue = useAppStore.getState().run
    assert.equal(beforeContinue.turns, 1)
    assert.equal(beforeContinue.roundTurns, 1)

    emit({
      type: 'entry_appended',
      entry: {
        id: 'goal-rb-1',
        type: 'custom_message',
        customType: 'desktop-goal-continue',
        display: false,
        content: 'Continue',
        timestamp: '1970-01-01T00:00:02.000Z',
      },
    })

    const afterRb1 = useAppStore.getState()
    assert.equal(afterRb1.run.turns, 1)
    assert.equal(afterRb1.run.roundTurns, 0)
    assert.equal(afterRb1.items.some((i) => i.kind === 'roundBreak' && i.entryId === 'goal-rb-1'), true)

    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    monotonic = 3_200
    now = 3_000
    emit({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Round 2 answer' }], timestamp: 2500 },
    })
    emit({ type: 'turn_end' })
    emit({ type: 'agent_end', messages: [] })
    emit({
      type: 'entry_appended',
      entry: {
        id: 'goal-rb-2',
        type: 'custom_message',
        customType: 'desktop-goal-continue',
        display: false,
        content: 'Continue again',
        timestamp: '1970-01-01T00:00:03.000Z',
      },
    })
    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    monotonic = 5_100
    now = 5_000
    emit({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Round 3 answer' }], timestamp: 3500 },
    })
    emit({ type: 'turn_end' })
    emit({ type: 'agent_end', messages: [] })
    emit({ type: 'agent_settled', aborted: false })

    const timing = readSessionTiming(sessionKey)
    assert.equal(timing.runDurationsMs['user:0:1000'], 1_400)
    assert.equal(timing.runDurationsMs['round:0:2000'], 1_700)
    assert.equal(timing.runDurationsMs['round:1:3000'], 1_900)
    // Every goal round records its own window under the prompt, so the
    // reopened turn's average covers all of them rather than only round one.
    const windows = Object.values(timing.generationWindowMs)
    assert.ok(windows.length >= 1)
    assert.ok(windows.every((ms) => typeof ms === 'number'))
  } finally {
    if (sessionKey) forgetSessionTiming(sessionKey)
    Date.now = originalNow
    if (performanceDescriptor) Object.defineProperty(globalThis, 'performance', performanceDescriptor)
    useAppStore.setState(previous)
  }
})

test('a stopped process retracts its live status readings but keeps the persisted task mode', () => {
  const previous = useAppStore.getState()
  const status = (key: string, text: string) =>
    emit({ type: 'extension_ui_request', id: `status-${key}`, method: 'setStatus', statusKey: key, statusText: text })
  const find = (key: string) => useAppStore.getState().uiStatuses.find((entry) => entry.key === key)
  try {
    startRun()
    status('pi-desktop-mode', 'goal')
    status('pi-desktop-goal', JSON.stringify({ text: 'Ship the fix', status: 'active' }))
    status('pi-desktop-swarm', JSON.stringify([
      { name: 'coder', status: 'working', task: 'Edit the reducer', startedAt: Date.now() },
      { name: 'reviewer', status: 'idle' }
    ]))
    assert.equal(find('pi-desktop-swarm') !== undefined, true)

    emitStatus({ phase: 'stopped' })

    // The roster is evidence of worker processes, so it dies with the process
    // that hosted them; a stale "working" card would tick forever.
    assert.equal(find('pi-desktop-swarm'), undefined)
    // The mode and its goal are persisted in the session and are restored from
    // disk, so an idle-stop must not flip the conversation back to Default.
    assert.equal(useAppStore.getState().agentMode, 'goal')
    assert.equal(find('pi-desktop-goal')?.text?.includes('Ship the fix'), true)

    // A crash takes the same readings with it, and reports the failure.
    startRun()
    status('pi-desktop-swarm', JSON.stringify([{ name: 'coder', status: 'working' }]))
    emitStatus({ phase: 'error', error: 'Pi exited unexpectedly' })
    assert.equal(find('pi-desktop-swarm'), undefined)
  } finally {
    useAppStore.setState(previous)
  }
})

test('stopping while a prompt is still queued settles cleanly when prompt rejects, returns empty, or is handled', async () => {
  const previous = useAppStore.getState()
  const originalRequest = bridge.runtime.request
  try {
    for (const outcome of ['reject', 'unknown', 'handled'] as const) {
      await useAppStore.getState().newChat()
      const key = useAppStore.getState().draftId!
      const promptDeferred = Promise.withResolvers<unknown>()
      useAppStore.setState({
        status: { phase: 'ready' },
        ensureRuntime: async () => key
      })
      bridge.runtime.request = (command: string) => {
        if (command === 'prompt') return promptDeferred.promise
        if (command === 'clear_queue') return ok({ steering: [], followUp: [] })
        return ok({})
      }

      const sendPromise = useAppStore.getState().send('Queued prompt', [])
      // Yield until sendPrompt has entered `phase: 'queued'` and invoked `prompt`.
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.equal(useAppStore.getState().run.phase, 'queued')
      assert.equal(useAppStore.getState().run.runId, undefined)

      await useAppStore.getState().stopSession(key)
      assert.equal(useAppStore.getState().run.phase, 'aborting')

      if (outcome === 'reject') promptDeferred.reject(new Error('cancelled while queued'))
      else if (outcome === 'unknown') promptDeferred.resolve({})
      else promptDeferred.resolve({ disposition: 'handled', cancelled: false })

      await sendPromise
      assert.equal(useAppStore.getState().isStreaming, false, `${outcome} must clear isStreaming`)
      assert.equal(useAppStore.getState().run.phase, 'idle', `${outcome} must not wedge in aborting`)
      assert.equal(useAppStore.getState().run.settled, true, `${outcome} must settle the run`)
      assert.equal(useAppStore.getState().run.outcome, 'aborted', `${outcome} must record aborted outcome`)
    }
  } finally {
    bridge.runtime.request = originalRequest
    useAppStore.setState(previous)
  }
})

test('tool_execution_start respects waiting_approval and aborting via phaseFor', async () => {
  const previous = useAppStore.getState()
  try {
    await useAppStore.getState().newChat()
    startRun()
    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    emit({
      type: 'extension_ui_request',
      id: 'req-approve-1',
      method: 'confirm',
      title: 'Approve',
      message: 'Allow tool A?'
    })
    assert.equal(phase(), 'waiting_approval')

    emit({ type: 'tool_execution_start', toolCallId: 'tool-b', toolName: 'read', args: { path: 'a.ts' } })
    assert.equal(phase(), 'waiting_approval', 'parallel tool start must not clobber waiting_approval')

    const key = useAppStore.getState().draftId!
    useAppStore.setState((state) => ({
      uiRequest: undefined,
      uiRequests: [],
      run: { ...state.run, phase: 'aborting' },
      threads: {
        ...state.threads,
        [key]: { ...state.threads[key], uiRequest: undefined, uiRequests: [], run: { ...state.run, phase: 'aborting' } }
      }
    }))
    emit({ type: 'tool_execution_start', toolCallId: 'tool-c', toolName: 'read', args: { path: 'b.ts' } })
    assert.equal(phase(), 'aborting', 'late tool start must not clobber aborting')
  } finally {
    useAppStore.setState(previous)
  }
})

test('CONTEXT_BREAKDOWN_STATUS_KEY avoids double bindSet, drainPending avoids stamping active cwd, and threadsToolsRevision ignores text deltas', async () => {
  const previous = useAppStore.getState()
  try {
    await useAppStore.getState().newChat()
    const activeKey = useAppStore.getState().draftId!
    const bgKey = 'C:/other-project/bg-session.jsonl'
    useAppStore.setState({
      workspace: { id: 'ws-active', path: 'C:/active-project', name: 'active', lastOpenedAt: 1 }
    })

    // Background thread event routed via ownerId without an existing thread entry:
    // drainPending must not stamp the active view's workspace.path onto it.
    emit({
      ownerId: bgKey,
      event: {
        type: 'message_start',
        message: { role: 'assistant', content: [], timestamp: 100 }
      }
    } as unknown as PiEvent)
    assert.equal(useAppStore.getState().threads[bgKey]?.cwd, undefined)

    // Background text deltas must not bump threadsToolsRevision.
    const revBeforeText = useAppStore.getState().threadsToolsRevision
    emit({
      ownerId: bgKey,
      event: {
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Streaming prose' }
      }
    } as unknown as PiEvent)
    assert.equal(useAppStore.getState().threadsToolsRevision, revBeforeText)

    // A background tool update MUST bump threadsToolsRevision while leaving activeToolsRevision alone.
    const activeToolsBefore = useAppStore.getState().activeToolsRevision
    emit({
      ownerId: bgKey,
      event: {
        type: 'tool_execution_start',
        toolCallId: 'bg-subagent-1',
        toolName: 'subagent',
        args: { task: 'Check logs' }
      }
    } as unknown as PiEvent)
    assert.equal(useAppStore.getState().threadsToolsRevision, revBeforeText + 1)
    assert.equal(useAppStore.getState().activeToolsRevision, activeToolsBefore)

    // CONTEXT_BREAKDOWN_STATUS_KEY should update the owning thread once without double-bumping version.
    const versionBefore = useAppStore.getState().threads[activeKey]?.version ?? 0
    emit({
      ownerId: activeKey,
      event: {
        type: 'extension_ui_request',
        id: 'ctx-1',
        method: 'setStatus',
        statusKey: CONTEXT_BREAKDOWN_STATUS_KEY,
        statusText: JSON.stringify({
          systemPrompt: 100,
          toolDefinitions: 50,
          conversationMessages: 200,
          total: 350
        })
      }
    } as unknown as PiEvent)
    const afterThread = useAppStore.getState().threads[activeKey]
    assert.equal(afterThread?.contextBreakdown?.total, 350)
    assert.equal(afterThread?.version, versionBefore + 1, 'must update once without double bindSet bump')

    // Routing a context breakdown whose sessionKey differs from ownerId writes only to target sessionKey.
    const bgVersionBefore = useAppStore.getState().threads[bgKey]?.version ?? 0
    emit({
      ownerId: activeKey,
      event: {
        type: 'extension_ui_request',
        id: 'ctx-2',
        method: 'setStatus',
        sessionKey: bgKey,
        statusKey: CONTEXT_BREAKDOWN_STATUS_KEY,
        statusText: JSON.stringify({
          systemPrompt: 10,
          toolDefinitions: 20,
          conversationMessages: 30,
          total: 60
        })
      }
    } as unknown as PiEvent)
    assert.equal(useAppStore.getState().threads[bgKey]?.contextBreakdown?.total, 60)
    assert.equal(useAppStore.getState().threads[bgKey]?.version, bgVersionBefore + 1)
    assert.equal(useAppStore.getState().threads[activeKey]?.contextBreakdown?.total, 350)
  } finally {
    useAppStore.setState(previous)
  }
})

test('stopSession during prewarmed startup records aborted instead of reverting to working and blocks cancelled prompt', async () => {
  const previous = useAppStore.getState()
  const originalRequest = bridge.runtime.request
  const runtime = bridge.runtime as typeof bridge.runtime & {
    ensure?: (options: RuntimeStartOptions) => Promise<{ ok: boolean }>
    stop?: (key: string) => Promise<void>
  }
  const { ensure: originalEnsure, stop: originalStop } = runtime
  const ready = Promise.withResolvers<{ ok: boolean }>()
  const rpcCalls: string[] = []
  const stoppedKeys: string[] = []
  try {
    await useAppStore.getState().newChat()
    const key = useAppStore.getState().draftId!
    runtime.ensure = () => ready.promise
    runtime.stop = async (target) => {
      stoppedKeys.push(target)
    }
    bridge.runtime.request = (command: string) => {
      rpcCalls.push(command)
      if (command === 'clear_queue') return Promise.reject(new Error('Pi is not running for this conversation.'))
      return ok({})
    }

    // Prewarm hides status.phase='starting', keeping status.phase='ready' while ensureRuntime is in flight.
    const sendPromise = useAppStore.getState().send('Do not run me after Stop', [])
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(useAppStore.getState().status.phase, 'ready')
    assert.equal(useAppStore.getState().run.phase, 'queued')

    await useAppStore.getState().stopSession(key)
    assert.deepEqual(stoppedKeys, [key])
    assert.equal(useAppStore.getState().run.phase, 'idle')
    assert.equal(useAppStore.getState().run.outcome, 'aborted')
    assert.equal(useAppStore.getState().error, undefined, 'stop during startup must not flash an error banner')

    // Even when ensureRuntime resolves moments later, sendPrompt honors Stop and never calls prompt.
    ready.resolve({ ok: true })
    const sent = await sendPromise
    assert.equal(sent, false)
    assert.equal(rpcCalls.includes('prompt'), false, 'cancelled prompt must never be sent after Stop')
    assert.equal(useAppStore.getState().isStreaming, false)
    assert.equal(useAppStore.getState().run.phase, 'idle')
    assert.equal(useAppStore.getState().run.outcome, 'aborted')

    // Even if runtime.stop rejects while ensureRuntime is in flight, catch records aborted instead of working.
    const ready2 = Promise.withResolvers<{ ok: boolean }>()
    rpcCalls.length = 0
    await useAppStore.getState().newChat()
    const key2 = useAppStore.getState().draftId!
    runtime.ensure = () => ready2.promise
    runtime.stop = async () => {
      throw new Error('Pi is not running for this conversation.')
    }
    const sendPromise2 = useAppStore.getState().send('Also do not run after Stop', [])
    await new Promise((resolve) => setTimeout(resolve, 0))
    await useAppStore.getState().stopSession(key2)
    assert.equal(useAppStore.getState().run.phase, 'idle')
    assert.equal(useAppStore.getState().run.outcome, 'aborted')
    ready2.resolve({ ok: true })
    assert.equal(await sendPromise2, false)
    assert.equal(rpcCalls.includes('prompt'), false)
  } finally {
    ready.resolve({ ok: true })
    bridge.runtime.request = originalRequest
    if (originalEnsure) runtime.ensure = originalEnsure
    else delete runtime.ensure
    if (originalStop) runtime.stop = originalStop
    else delete runtime.stop
    useAppStore.setState(previous)
    await useAppStore.getState().newChat().catch(() => undefined)
  }
})

test('setThinkingLevel queues on cold/prewarming Main sessions, rolls back unset piState, and gates cycleThinkingLevel toast', async () => {
  const previous = useAppStore.getState()
  const originalRequest = bridge.runtime.request
  const originalSettingsPatch = bridge.settings.patch
  const runtime = bridge.runtime as typeof bridge.runtime & {
    ensure?: (options: RuntimeStartOptions) => Promise<{ ok: boolean }>
    has?: (key: string) => Promise<boolean>
  }
  const { ensure: originalEnsure, has: originalHas } = runtime
  const rpcCalls: { command: string; payload: Record<string, unknown> | undefined }[] = []
  try {
    // 1. Cold resumed Main session queues pendingThinkingSelections and applies via RPC on ensureRuntime.
    const resumedFile = 'C:/tmp/resumed-main-thinking.jsonl'
    await useAppStore.getState().newChat()
    const baseThread = useAppStore.getState().threads[useAppStore.getState().draftId!]
    useAppStore.setState((state) => ({
      activeSessionFile: resumedFile,
      draftId: undefined,
      piState: undefined,
      thinkingLevels: ['low', 'high'],
      threads: {
        ...state.threads,
        [resumedFile]: { ...baseThread, piState: undefined, thinkingLevels: ['low', 'high'] }
      }
    }))
    runtime.has = async () => false
    runtime.ensure = async () => ({ ok: true })
    bridge.runtime.request = (command: string, payload?: Record<string, unknown>) => {
      rpcCalls.push({ command, payload })
      return ok({})
    }

    const okCold = await useAppStore.getState().setThinkingLevel('high', { sessionKey: resumedFile })
    assert.equal(okCold, true)
    assert.equal(rpcCalls.length, 0, 'cold selection must not boot Pi immediately')

    await useAppStore.getState().ensureRuntime(resumedFile, 'prompt-send')
    assert.ok(
      rpcCalls.some((call) => call.command === 'set_thinking_level' && call.payload?.level === 'high'),
      'ensureRuntime must apply queued Main thinking level on boot'
    )

    // 2. Prewarming Main draft (hasRuntimeEnsure true, status.phase='ready') also queues and applies on boot.
    rpcCalls.length = 0
    await useAppStore.getState().newChat()
    const prewarmDraft = useAppStore.getState().draftId!
    const prewarmReady = Promise.withResolvers<{ ok: boolean }>()
    runtime.ensure = () => prewarmReady.promise
    runtime.has = async () => false
    const bootPromise = useAppStore.getState().ensureRuntime(prewarmDraft, 'composer-focus')
    await new Promise((resolve) => setTimeout(resolve, 0))
    const okPrewarm = await useAppStore.getState().setThinkingLevel('low', { sessionKey: prewarmDraft })
    assert.equal(okPrewarm, true)
    prewarmReady.resolve({ ok: true })
    await bootPromise
    assert.ok(
      rpcCalls.some((call) => call.command === 'set_thinking_level' && call.payload?.level === 'low'),
      'in-flight prewarm ensureRuntime must apply thinking level chosen during startup'
    )

    // 3. Failed setModel and setThinkingLevel roll back synthetic piState to undefined when piState was unset.
    useAppStore.setState((state) => ({
      activeSessionFile: resumedFile,
      draftId: undefined,
      piState: undefined,
      toast: undefined,
      thinkingLevels: ['low', 'high'],
      threads: {
        ...state.threads,
        [resumedFile]: { ...state.threads[resumedFile], piState: undefined, thinkingLevels: ['low', 'high'] }
      }
    }))
    runtime.has = async () => true
    runtime.ensure = async () => ({ ok: true })
    bridge.runtime.request = (command: string) => {
      if (command === 'set_model' || command === 'set_thinking_level') {
        return Promise.reject(new Error('Provider rejected choice'))
      }
      return ok({})
    }

    const badModel: ModelInfo = {
      id: 'bad-model', provider: 'test', api: 'openai-completions',
      reasoning: true, input: ['text'], contextWindow: 32000, maxTokens: 4096
    }
    const modelOk = await useAppStore.getState().setModel(badModel, { sessionKey: resumedFile })
    assert.equal(modelOk, false)
    assert.equal(useAppStore.getState().piState, undefined, 'failed model pick must drop synthetic piState')

    // 4. cycleThinkingLevel does not toast success when setThinkingLevel fails and rolls back.
    useAppStore.setState({ toast: undefined })
    await useAppStore.getState().cycleThinkingLevel(1, resumedFile)
    assert.equal(useAppStore.getState().piState, undefined, 'failed thinking pick must drop synthetic piState')
    assert.equal(useAppStore.getState().toast, undefined, 'cycleThinkingLevel must not show success toast on failure')

    // 5. cycleThinkingLevel DOES toast when setThinkingLevel succeeds.
    bridge.runtime.request = () => ok({})
    await useAppStore.getState().cycleThinkingLevel(1, resumedFile)
    assert.ok(useAppStore.getState().toast?.text.includes('Reasoning effort:'), 'successful cycleThinkingLevel toasts')
  } finally {
    bridge.runtime.request = originalRequest
    bridge.settings.patch = originalSettingsPatch
    if (originalEnsure) runtime.ensure = originalEnsure
    else delete runtime.ensure
    if (originalHas) runtime.has = originalHas
    else delete runtime.has
    useAppStore.setState(previous)
    await useAppStore.getState().newChat().catch(() => undefined)
  }
})

test('a live status keeps its words steady and animates only the ellipsis', () => {
  const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')
  const summary = read('src/renderer/src/components/conversation/RunSummary.tsx')
  const status = read('src/renderer/src/components/RunStatusRow.tsx')
  const helper = read('src/renderer/src/components/AnimatedEllipsis.tsx')
  const css = read('src/renderer/src/styles/conversation-stream.css')

  assert.match(helper, /export function LabelWithEllipsis/, 'the splitter is missing')
  assert.match(helper, /ellipsis-anim__text/, 'the ellipsis must stay in the text')
  assert.match(helper, /ellipsis-anim__dots/, 'the animated dots are missing')
  assert.match(summary, /<LabelWithEllipsis text=\{label\} \/>/, 'the live summary label is not animated')
  assert.match(status, /<LabelWithEllipsis/, 'the run status label is not animated')
  assert.match(css, /\.ellipsis-anim__dots > span \{[\s\S]*?animation: ellipsis-dot/, 'the dots have no animation')
  assert.match(css, /@keyframes ellipsis-dot/, 'the dot keyframes are missing')
  assert.match(
    css,
    /prefers-reduced-motion: reduce[\s\S]*?\.ellipsis-anim__dots > span \{[\s\S]*?animation: none;/,
    'the dots must stop under reduced motion'
  )
})

test('a painted pick is not a reading: cycling effort never claims the model cannot reason', async () => {
  const previous = useAppStore.getState()
  try {
    await useAppStore.getState().newChat()
    // The picker painted the model itself (`setModel`) and Pi has not answered:
    // `piState` exists but carries no level, and no list has arrived. That is
    // what a fresh chat looks like right after a pick.
    const painted: ModelInfo = {
      id: 'workbuddy/hy4flash-free',
      provider: 'magpie',
      name: 'Hy4 flash (FREE) · WorkBuddy',
      reasoning: true,
      input: ['text'],
      contextWindow: 960000,
      maxTokens: 64000
    }
    useAppStore.setState({
      toast: undefined,
      thinkingLevels: [],
      piState: { model: painted, isStreaming: false, isCompacting: false }
    })
    await useAppStore.getState().cycleThinkingLevel(1)
    const toast = useAppStore.getState().toast
    assert.ok(toast, 'the door must say why it did nothing')
    assert.equal(
      toast.text,
      'Reasoning effort can be changed once the conversation starts.',
      'an empty list is a missing reading, not a verdict about the model'
    )
    assert.ok(
      !toast.text.includes('no reasoning levels'),
      'a painted pick must never be turned into "this model has no reasoning levels"'
    )
  } finally {
    useAppStore.setState(previous)
    await useAppStore.getState().newChat().catch(() => undefined)
  }
})

test('an idle follow-up send on a conversation with history previews its bubble and clears the composer before startup', async () => {
  const previous = useAppStore.getState()
  const originalPromptResult = promptResult
  const startup = Promise.withResolvers<string>()
  try {
    await useAppStore.getState().newChat()
    const key = useAppStore.getState().draftId!
    const historyItems = [
      { id: 'u-1', kind: 'user' as const, text: '帮我再清理一下C盘。', images: [], timestamp: 1000, order: 1 },
      {
        id: 'a-1',
        kind: 'assistant' as const,
        blocks: [{ type: 'text' as const, text: '已清掉约 5.3 GB。' }],
        streaming: false,
        timestamp: 2000,
        order: 2
      }
    ]
    const thread = useAppStore.getState().threads[key]
    useAppStore.setState({
      items: historyItems,
      run: { phase: 'idle', turns: 1, settled: true, outcome: 'completed' },
      isStreaming: false,
      threads: {
        ...useAppStore.getState().threads,
        [key]: {
          ...thread,
          items: historyItems,
          run: { phase: 'idle', turns: 1, settled: true, outcome: 'completed' },
          isStreaming: false
        }
      },
      ensureRuntime: () => startup.promise
    })

    useAppStore.getState().updateDraft(key, { text: '继续' })
    const draft = useAppStore.getState().drafts[key]
    promptResult = { disposition: 'started' }
    const sending = useAppStore.getState().submitComposerDraft(key, { draft, text: draft.text, kind: 'steer' })

    const waiting = useAppStore.getState()
    assert.equal(waiting.run.phase, 'queued')
    assert.equal(waiting.run.awaitingPrompt, true)
    assert.equal(waiting.items.length, 3, 'the sent prompt appears immediately below the completed reply')
    const preview = waiting.items[2]
    assert.ok(preview.kind === 'user' && preview.pending && preview.opening && !preview.steering)
    assert.equal(preview.text, '继续')
    assert.equal(editableComposerDraft(waiting, key)?.text, '', 'the composer clears as soon as the bubble is on screen')

    const turns = buildTurns(waiting.items)
    assert.equal(turns.length, 2, 'the pending prompt opens its own turn rather than reusing the previous reply')
    assert.equal(runWorksInTurn(waiting.run, turns[0]), false, 'the finished turn stays settled')
    assert.equal(runWorksInTurn(waiting.run, turns[1]), false, 'awaitingPrompt keeps the queued row outside turn head')

    startup.resolve(key)
    assert.equal(await sending, true)
    emit({ type: 'agent_start' })
    emit({ type: 'message_start', message: { role: 'user', content: '继续（由扩展改写）' } })

    const confirmed = useAppStore.getState()
    assert.equal(confirmed.items.length, 3, 'the echo replaces the optimistic preview in place')
    const user = confirmed.items[2]
    assert.ok(user.kind === 'user' && !user.pending && !user.opening)
    assert.equal(user.id, preview.id)
    assert.equal(user.text, '继续（由扩展改写）')
    assert.equal(confirmed.run.awaitingPrompt, undefined)
  } finally {
    promptResult = originalPromptResult
    useAppStore.setState(previous)
    await useAppStore.getState().newChat().catch(() => undefined)
  }
})

for (const outcome of ['failure', 'stop'] as const) {
  test(`a failed or stopped idle follow-up on a conversation with history removes only the preview and restores the draft (${outcome})`, async () => {
    const previous = useAppStore.getState()
    const startup = Promise.withResolvers<string>()
    try {
      await useAppStore.getState().newChat()
      const key = useAppStore.getState().draftId!
      const historyItems = [
        { id: 'u-1', kind: 'user' as const, text: 'Old question', images: [], timestamp: 1000, order: 1 },
        {
          id: 'a-1',
          kind: 'assistant' as const,
          blocks: [{ type: 'text' as const, text: 'Old answer' }],
          streaming: false,
          timestamp: 2000,
          order: 2
        }
      ]
      const thread = useAppStore.getState().threads[key]
      useAppStore.setState({
        items: historyItems,
        run: { phase: 'idle', turns: 1, settled: true, outcome: 'completed' },
        isStreaming: false,
        threads: {
          ...useAppStore.getState().threads,
          [key]: {
            ...thread,
            items: historyItems,
            run: { phase: 'idle', turns: 1, settled: true, outcome: 'completed' },
            isStreaming: false
          }
        },
        ensureRuntime: () => startup.promise
      })

      useAppStore.getState().updateDraft(key, { text: '继续' })
      const draft = useAppStore.getState().drafts[key]
      const sending = useAppStore.getState().submitComposerDraft(key, { draft, text: draft.text, kind: 'steer' })
      assert.equal(useAppStore.getState().items.length, 3)
      assert.equal(editableComposerDraft(useAppStore.getState(), key)?.text, '')

      if (outcome === 'stop') {
        await useAppStore.getState().stop()
        assert.equal(editableComposerDraft(useAppStore.getState(), key), draft, 'stopping restores the editable draft immediately')
        startup.resolve(key)
      } else {
        startup.reject(new Error('Cold start failed'))
      }

      assert.equal(await sending, false)
      const after = useAppStore.getState()
      assert.deepEqual(after.items.map((item) => item.id), ['u-1', 'a-1'], 'only the pending preview is removed')
      assert.equal(editableComposerDraft(after, key), draft)
      assert.equal(after.run.settled, true)
    } finally {
      useAppStore.setState(previous)
      await useAppStore.getState().newChat().catch(() => undefined)
    }
  })
}

for (const event of [
  { type: 'agent_settled' as const, crashed: true },
  { type: 'message_start' as const, message: { role: 'assistant', content: [] } }
]) {
  test(`an idle follow-up preview on a conversation with history is retired by ${event.type} without a user echo`, async () => {
    const previous = useAppStore.getState()
    const originalPromptResult = promptResult
    try {
      await useAppStore.getState().newChat()
      const key = useAppStore.getState().draftId!
      const historyItems = [
        { id: 'u-1', kind: 'user' as const, text: 'Old question', images: [], timestamp: 1000, order: 1 },
        {
          id: 'a-1',
          kind: 'assistant' as const,
          blocks: [{ type: 'text' as const, text: 'Old answer' }],
          streaming: false,
          timestamp: 2000,
          order: 2
        }
      ]
      const thread = useAppStore.getState().threads[key]
      useAppStore.setState({
        items: historyItems,
        run: { phase: 'idle', turns: 1, settled: true, outcome: 'completed' },
        isStreaming: false,
        threads: {
          ...useAppStore.getState().threads,
          [key]: {
            ...thread,
            items: historyItems,
            run: { phase: 'idle', turns: 1, settled: true, outcome: 'completed' },
            isStreaming: false
          }
        }
      })

      promptResult = { disposition: 'started' }
      await useAppStore.getState().send('继续', [])
      assert.equal(useAppStore.getState().items.length, 3)
      emit({ type: 'agent_start' })
      emit(event)
      assert.deepEqual(useAppStore.getState().items.map((item) => item.id).slice(0, 2), ['u-1', 'a-1'])
      assert.equal(
        useAppStore.getState().items.some((item) => item.kind === 'user' && item.text === '继续'),
        false,
        'the unconfirmed preview is retired without dropping earlier history'
      )
    } finally {
      promptResult = originalPromptResult
      useAppStore.setState(previous)
      await useAppStore.getState().newChat().catch(() => undefined)
    }
  })
}
