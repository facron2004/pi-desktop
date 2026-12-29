import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AppSettings, RuntimeEnsureOptions, RuntimeStatus, SessionMeta, Workspace } from '@shared/types'
import { COMPOSER_DRAFTS_STORAGE_KEY } from '../src/renderer/src/lib/composer-drafts'

/**
 * A new chat is warmed before it is used.
 *
 * Opening the app lands on a new chat, and that chat used to have no Pi process
 * at all: the first prompt paid the whole start-up of the bundled CLI (the
 * reader's own loadout took seconds) before a byte left for the model. The
 * rules pinned here are the shape of the fix:
 *
 * - the launch new chat is warmed at once, and its own blank "New chat" click
 *   keeps that chat instead of minting an id and throwing the warm process away;
 * - the warm process is adopted by the send (`ensure` with `prewarm` absent),
 *   so the supervisor binds the draft to the file at the moment it is used;
 * - a speculative ready reading neither refreshes nor rekeys the draft, because
 *   nothing has been written to the file Pi announced;
 * - leaving the chat stops the speculative process, and a run owns it instead.
 */

/* ------------------------------------------------------------------ *
 * A stand-in for the preload bridge.
 * ------------------------------------------------------------------ */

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
  visibilityState: 'visible',
  addEventListener: () => {},
  removeEventListener: () => {},
  querySelector: () => null
}
;(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (
  callback: () => void
) => {
  callback()
  return 1
}
;(globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = () => {}

const ok = <T,>(value: T) => Promise.resolve(value)

const workspace: Workspace = {
  id: 'warm-project',
  path: 'C:/work/warm-project',
  name: 'warm-project',
  lastOpenedAt: 1
}

const BASE_SETTINGS = {
  workspaces: [workspace],
  hiddenProjects: [],
  projectOrder: [workspace.path],
  archivedSessions: [],
  pinnedSessions: [],
  lastSessions: [],
  activeWorkspaceId: workspace.id,
  model: 'fixture/warm-model'
} as unknown as AppSettings

/** Every `runtime.ensure` the store asked for, in order. */
const ensures: RuntimeEnsureOptions[] = []
const stops: string[] = []
let statusHandler: ((status: { ownerId?: string; status: RuntimeStatus }) => void) | undefined
let ensureAnswer: (options: RuntimeEnsureOptions) => Promise<{ ok: boolean; error?: string }> = async () => ({ ok: true })

const bridge = {
  app: {
    info: () => ok({ forcedTheme: undefined }),
    setTheme: () => ok(undefined),
    getSystemFonts: () => ok([])
  },
  settings: {
    get: () => ok(BASE_SETTINGS),
    patch: (patch: Record<string, unknown>) => ok({ ...BASE_SETTINGS, ...patch })
  },
  runtime: {
    ensure: async (options: RuntimeEnsureOptions) => {
      ensures.push(options)
      return ensureAnswer(options)
    },
    start: () => ok({ ok: true }),
    has: () => ok(false),
    stop: (key: string) => {
      stops.push(key)
      return ok(undefined)
    },
    onEvent: () => () => {},
    onStatus: (handler: (status: { ownerId?: string; status: RuntimeStatus }) => void) => {
      statusHandler = handler
      return () => {}
    },
    onRekey: () => () => {},
    onQueue: () => () => {},
    request: () => ok({})
  },
  sessions: {
    list: () => ok([] as SessionMeta[]),
    hydrate: () => ok({ messages: [], historyTruncated: false })
  },
  workspaces: {
    add: (value: string) =>
      ok({ workspace: { ...workspace, path: value }, settings: BASE_SETTINGS }),
    pick: () => ok(undefined)
  },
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
  clearInterval: () => {},
  setTimeout: (callback: () => void, ms?: number) => setTimeout(callback, ms),
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
  dispatchEvent: () => true
}

const { useAppStore } = await import('../src/renderer/src/store/useAppStore')

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The store's prewarm timer is a zero-delay timer; one tick is enough. */
async function warmed(): Promise<void> {
  await pause(20)
}

function reset(): void {
  ensures.length = 0
  stops.length = 0
  ensureAnswer = async () => ({ ok: true })
}

await useAppStore.getState().bootstrap()
await warmed()

test('the app opens on a new chat and warms it before it is used', async () => {
  const state = useAppStore.getState()
  const draftId = state.draftId
  assert.ok(draftId?.startsWith('draft:'), 'the app did not open on a new chat')
  const warm = ensures.find((options) => options.sessionKey === draftId)
  assert.ok(warm, 'the launch new chat was never warmed')
  assert.equal(warm.prewarm, true, 'the launch start was not speculative')
  assert.equal(warm.cwd, workspace.path, 'the launch new chat was warmed in the wrong folder')
  assert.equal(warm.sessionFile, undefined, 'a new chat has no session file to reopen')
})

test('New chat on the blank new chat keeps that chat, and its warm process', async () => {
  const before = useAppStore.getState().draftId
  assert.ok(before)
  reset()
  await useAppStore.getState().newChat()
  await warmed()
  assert.equal(useAppStore.getState().draftId, before, 'New chat minted a second empty chat')
  assert.deepEqual(stops, [], 'New chat stopped the warm process it should have kept')
  assert.equal(ensures.filter((options) => options.prewarm).length, 1, 'the kept chat was not warmed again')
})

test('an app-driven new chat can start in a working mode, not the Plan default', async () => {
  const before = useAppStore.getState().settings
  useAppStore.setState({ settings: { ...before, defaultPlanMode: true } })
  const current = useAppStore.getState().draftId
  if (current) {
    useAppStore.setState((state) => ({
      threads: {
        ...state.threads,
        [current]: { ...state.threads[current], agentMode: 'plan' }
      }
    }))
  }
  try {
    reset()
    await useAppStore.getState().newChat({ agentMode: 'default' })
    await warmed()
    const key = useAppStore.getState().draftId
    assert.ok(key)
    assert.equal(
      useAppStore.getState().threads[key]?.agentMode,
      'default',
      'the new chat kept the Plan Mode seed'
    )
    const warm = ensures.find((options) => options.sessionKey === key && options.prewarm)
    assert.ok(warm, 'the new chat was not warmed')
    assert.equal(
      warm.defaultAgentMode,
      'default',
      'the process was asked to seed Plan Mode instead of the chat mode'
    )
  } finally {
    useAppStore.setState({ settings: before })
  }
})

test('New chat leaves a blank chat that failed', async () => {
  const failed = useAppStore.getState().draftId
  assert.ok(failed)
  useAppStore.setState((state) => ({
    threads: {
      ...state.threads,
      [failed]: { ...state.threads[failed], error: 'Pi did not start' }
    }
  }))
  await useAppStore.getState().newChat()
  assert.notEqual(useAppStore.getState().draftId, failed, 'New chat kept the chat it is meant to leave')
})

test('the first send takes the warm process over instead of starting another', async () => {
  const key = useAppStore.getState().draftId
  assert.ok(key)
  reset()
  await useAppStore.getState().sendPrompt(key, 'hello', [], 'steer')
  const adopted = ensures.find((options) => options.sessionKey === key)
  assert.ok(adopted, 'the send did not ensure the conversation runtime')
  assert.equal(adopted.prewarm, undefined, 'the send asked for another speculative start')
  assert.deepEqual(stops, [], 'the send stopped the warm process')
})

test('a speculative ready reading neither refreshes nor rekeys the draft', async () => {
  const key = useAppStore.getState().draftId
  assert.ok(key)
  useAppStore.setState((state) => ({
    threads: {
      ...state.threads,
      [key]: { ...state.threads[key], run: { phase: 'idle', turns: 0, settled: true }, isStreaming: false }
    }
  }))
  const state = useAppStore.getState()
  // Warm the current chat again: the send above cleared its speculative mark by
  // taking it over, so the test asks for a fresh speculative start.
  state.prewarmRuntime(key)
  await warmed()
  const refreshes: string[] = []
  const origRefreshState = state.refreshState
  const origRefreshCommands = state.refreshCommands
  useAppStore.setState({
    refreshState: async (target?: string) => {
      refreshes.push(target ?? '')
    },
    refreshCommands: async (target?: string) => {
      refreshes.push(`commands:${target ?? ''}`)
    }
  })
  try {
    assert.ok(statusHandler, 'the store has no status subscription')
    statusHandler({ ownerId: key, status: { phase: 'ready', cwd: workspace.path } })
    await warmed()
    assert.deepEqual(refreshes, [], 'a speculative start was read back as the conversation')
    assert.equal(useAppStore.getState().draftId, key, 'the draft was rekeyed before anything was written')
  } finally {
    useAppStore.setState({
      refreshState: origRefreshState,
      refreshCommands: origRefreshCommands
    })
  }
})

test('the first edit after a clean idle stop reopens just that conversation once', async () => {
  const saved = useAppStore.getState()
  const key = 'C:/sessions/idle-return.jsonl'
  const other = 'C:/sessions/idle-other.jsonl'
  const input = () => useAppStore.getState().prewarmRuntime(key, 'input')
  const emit = (phase: RuntimeStatus['phase'], error?: string) =>
    statusHandler!({ ownerId: key, status: { phase, cwd: workspace.path, error } })
  try {
    reset()
    assert.ok(statusHandler)
    useAppStore.setState({ refreshCommands: async () => {}, refreshState: async () => {} })
    emit('ready')
    input()
    assert.equal(ensures.length, 0, 'typing in a hot session must not start Pi')
    emit('stopped')
    assert.equal(useAppStore.getState().threads[key].status.phase, 'ready')
    useAppStore.getState().prewarmRuntime(other, 'input')
    assert.equal(ensures.length, 0, 'no request while idle or typing elsewhere')
    input()
    input()
    await warmed()
    input()
    assert.equal(ensures.length, 1)
    assert.equal(ensures[0].prewarm, true)
    assert.equal(ensures[0].sessionFile, key)
    assert.equal(ensures[0].cwd, workspace.path)
    emit('ready')
    emit('stopped')
    useAppStore.getState().prewarmRuntime(key)
    await warmed()
    input()
    assert.equal(ensures.length, 2, 'focus already claimed this retirement')
    emit('ready')
    emit('stopped', 'crash')
    input()
    assert.equal(ensures.length, 2, 'a failed process should not retry on each edit')
    emit('ready')
    emit('stopped')
    ensureAnswer = async () => ({ ok: false, error: 'start failed' })
    input()
    await warmed()
    input()
    assert.equal(ensures.length, 3, 'failed speculative start retried on an edit')
  } finally {
    reset()
    useAppStore.setState(saved)
  }
})

test('leaving a warmed chat stops the process nobody used', async () => {
  const key = useAppStore.getState().draftId
  assert.ok(key)
  useAppStore.getState().prewarmRuntime(key)
  await warmed()
  // New chat leaves it only once the chat has work: a blank new chat is kept
  // (the test above), so give this one a message first.
  useAppStore.setState((state) => ({
    threads: {
      ...state.threads,
      [key]: {
        ...state.threads[key],
        items: [{ id: 'warm-user', kind: 'user', text: 'already said', images: [], timestamp: 1, order: 1 }]
      }
    }
  }))
  reset()
  await useAppStore.getState().newChat()
  assert.ok(stops.includes(key), 'the speculative process outlived the view')
})

test('a run owns the process, so no speculative start shadows it', async () => {
  const key = useAppStore.getState().draftId
  assert.ok(key)
  useAppStore.setState((state) => ({
    threads: {
      ...state.threads,
      [key]: { ...state.threads[key], isStreaming: true, run: { phase: 'running', turns: 1, settled: false } }
    }
  }))
  reset()
  useAppStore.getState().prewarmRuntime(key)
  await warmed()
  assert.deepEqual(ensures, [], 'a speculative start was launched over a live run')
  useAppStore.setState((state) => ({
    threads: {
      ...state.threads,
      [key]: { ...state.threads[key], isStreaming: false, run: { phase: 'idle', turns: 1, settled: true } }
    }
  }))
})

test('New chat in a project never reopens a draft that started in another folder', async () => {
  // Start from a blank chat that New chat may keep, then give it the shape a
  // background save used to leave: one project's pointer naming a draft whose
  // thread was started in another folder.
  await useAppStore.getState().newChat()
  const draftA = useAppStore.getState().draftId
  assert.ok(draftA)
  const magpie: Workspace = { id: 'magpie-project', path: 'C:/work/magpie', name: 'magpie', lastOpenedAt: 1 }
  useAppStore.setState((state) => {
    const thread = state.threads[draftA]
    return {
      workspace: magpie,
      settings: {
        ...state.settings,
        workspaces: [...state.settings.workspaces, magpie],
        activeWorkspaceId: magpie.id
      },
      threads: {
        ...state.threads,
        [draftA]: {
          ...thread,
          items: [],
          queue: { steering: [], followUp: [] },
          uiRequest: undefined,
          uiRequests: [],
          error: undefined,
          retry: undefined,
          isStreaming: false,
          run: { phase: 'idle', turns: 0, settled: true },
          status: { ...thread.status, cwd: workspace.path, phase: 'ready' }
        }
      }
    }
  })
  // A fresh storage object is a fresh pointer cache, so the seeded cross is
  // read the way a launch would read it.
  const crossed = new Map(localValues)
  crossed.set(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify({
    version: 1,
    drafts: { [draftA]: { text: '', images: [], files: [], commands: [], history: [] } },
    lastDraftKeys: { [magpie.id]: draftA },
    promotedDrafts: {}
  }))
  ;(globalThis as unknown as { window: { localStorage: unknown } }).window.localStorage = {
    getItem: (key: string) => crossed.get(key) ?? null,
    setItem: (key: string, value: string) => {
      crossed.set(key, value)
    },
    removeItem: (key: string) => {
      crossed.delete(key)
    }
  }

  await useAppStore.getState().newChat()
  const after = useAppStore.getState()
  assert.notEqual(after.draftId, draftA, 'New chat reopened the draft of the project it left')
  assert.equal(after.status.cwd, magpie.path, 'the new chat kept the other project folder')
  assert.equal(after.threads[after.draftId ?? '']?.status.cwd, magpie.path)
})

test('openWorkspace never reopens a crossed-project draft or promoted alias', async () => {
  const prev = useAppStore.getState()
  const origStorage = (globalThis as unknown as { window: { localStorage: unknown } }).window.localStorage
  const magpie: Workspace = { id: 'magpie-open', path: 'C:/work/magpie-open', name: 'magpie-open', lastOpenedAt: 2 }
  const foreignDraft = 'draft:foreign-open'
  const storageMap = new Map<string, string>()
  try {
    ;(globalThis as unknown as { window: { localStorage: unknown } }).window.localStorage = {
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storageMap.set(key, value)
      },
      removeItem: (key: string) => {
        storageMap.delete(key)
      }
    }
    storageMap.set(
      COMPOSER_DRAFTS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        drafts: { [foreignDraft]: { text: 'from workspace A', images: [] } },
        lastDraftKeys: { [magpie.id]: foreignDraft },
        promotedDrafts: {}
      })
    )
    useAppStore.setState((state) => ({
      settings: {
        ...state.settings,
        workspaces: [workspace, magpie]
      },
      threads: {
        ...state.threads,
        [foreignDraft]: {
          ...state.threads[state.draftId ?? Object.keys(state.threads)[0]!]!,
          items: [{ id: 'foreign-u', kind: 'user', text: 'wrong project', images: [], timestamp: 1, order: 1 }],
          isStreaming: false,
          run: { phase: 'idle', turns: 1, settled: true },
          status: { phase: 'ready', cwd: workspace.path }
        }
      }
    }))

    const openedKey = await useAppStore.getState().openWorkspace(magpie, undefined, 'project-switch')
    const after = useAppStore.getState()
    assert.ok(openedKey && openedKey !== foreignDraft, 'openWorkspace reused a crossed-project draft')
    assert.equal(after.draftId, openedKey)
    assert.equal(after.status.cwd, magpie.path)
    assert.equal(after.threads[openedKey]?.status.cwd, magpie.path)
  } finally {
    ;(globalThis as unknown as { window: { localStorage: unknown } }).window.localStorage = origStorage
    useAppStore.setState(prev)
  }
})

test('adopting a prewarmed draft refreshes commands and models without rekeying an unflushed sessionFile', async () => {
  const prev = useAppStore.getState()
  const originalRequest = bridge.runtime.request
  const requestedCommands: string[] = []
  try {
    await useAppStore.getState().newChat()
    const key = useAppStore.getState().draftId
    assert.ok(key)
    useAppStore.getState().prewarmRuntime(key)
    await warmed()

    // Reproduce a send joining startup. Ready and adoption both want to
    // fetch the catalog, but neither should get ahead of the first prompt.
    ensureAnswer = async () => {
      statusHandler?.({ ownerId: key, status: { phase: 'ready', cwd: workspace.path } })
      return { ok: true }
    }
    bridge.runtime.request = ((command: string) => {
      requestedCommands.push(command)
      if (command === 'get_state') {
        return ok({
          isStreaming: false,
          isCompacting: false,
          sessionFile: 'C:/sessions/unflushed-warm.jsonl',
          model: { provider: 'fixture', id: 'warm-model' },
          thinkingLevel: 'medium'
        })
      }
      if (command === 'get_available_models') {
        return ok({ models: [{ provider: 'fixture', id: 'warm-model', name: 'Warm Model' }] })
      }
      if (command === 'get_available_thinking_levels') {
        return ok({ levels: ['low', 'medium', 'high'] })
      }
      if (command === 'get_commands') {
        return ok({ commands: [] })
      }
      if (command === 'prompt') {
        return ok({ disposition: 'started' })
      }
      return ok({})
    }) as typeof bridge.runtime.request

    await useAppStore.getState().sendPrompt(key, 'adopt warm', [], 'steer')
    await warmed()
    const after = useAppStore.getState()
    assert.equal(after.draftId, key, 'adopting prewarm must not rekey onto an unflushed sessionFile from get_state')
    assert.equal(after.activeSessionFile, undefined)
    const prompt = requestedCommands.indexOf('prompt')
    assert.ok(prompt >= 0)
    for (const command of ['get_state', 'get_commands', 'get_available_models', 'get_available_thinking_levels']) {
      assert.ok(requestedCommands.indexOf(command) > prompt, command)
      assert.equal(requestedCommands.filter((name) => name === command).length, 1, command)
    }
    assert.equal(after.models[0]?.id, 'warm-model')
    assert.deepEqual(after.thinkingLevels, ['low', 'medium', 'high'])
    assert.equal(after.piState?.sessionFile, undefined, 'unflushed sessionFile must not be stamped onto piState')
  } finally {
    reset()
    bridge.runtime.request = originalRequest
    useAppStore.setState(prev)
  }
})

test('bootstrap resolves before slow sessions.list finishes while still warming the new chat and populating sessions', async () => {
  const prev = useAppStore.getState()
  const originalList = bridge.sessions.list
  const originalStart = useAppStore.getState().settings
  const pendingSessions = Promise.withResolvers<SessionMeta[]>()
  const delayedSession: SessionMeta = {
    id: 'delayed-1',
    file: 'C:/sessions/delayed-1.jsonl',
    cwd: workspace.path,
    preview: 'delayed prompt',
    createdAt: 10,
    updatedAt: 20,
    messageCount: 2
  }
  try {
    reset()
    bridge.sessions.list = () => pendingSessions.promise
    let settled = false
    const bootTask = useAppStore.getState().bootstrap().then(() => {
      settled = true
    })
    await pause(10)
    assert.equal(settled, true, 'bootstrap must not block startupReady on sessions:list')
    await bootTask
    const draftId = useAppStore.getState().draftId
    assert.ok(draftId?.startsWith('draft:'))
    await warmed()
    assert.ok(
      ensures.some((options) => options.sessionKey === draftId && options.prewarm === true),
      'new chat prewarm should start without waiting for sessions:list'
    )

    pendingSessions.resolve([delayedSession])
    await pause(10)
    assert.equal(useAppStore.getState().sessions.some((entry) => entry.file === delayedSession.file), true)
  } finally {
    bridge.sessions.list = originalList
    useAppStore.setState({ ...prev, settings: originalStart })
  }
})

test('switchProject skips workspaces.add for known projects and keeps it for unregistered paths', async () => {
  const prev = useAppStore.getState()
  const originalAdd = bridge.workspaces.add
  const originalPatch = bridge.settings.patch
  const projectA: Workspace = { id: 'proj-a', path: 'C:/work/proj-a', name: 'A', lastOpenedAt: 10 }
  const projectB: Workspace = { id: 'proj-b', path: 'C:/work/proj-b', name: 'B', lastOpenedAt: 20 }
  const freshPath = 'C:/work/proj-c'
  const addCalls: string[] = []
  let patchCalls = 0
  try {
    useAppStore.setState({
      workspace: projectA,
      settings: { ...prev.settings, workspaces: [projectA, projectB], activeWorkspaceId: projectA.id }
    })
    bridge.workspaces.add = (value: string) => {
      addCalls.push(value)
      const created: Workspace = { id: 'proj-c', path: value, name: 'C', lastOpenedAt: Date.now() }
      return ok({
        workspace: created,
        settings: { ...useAppStore.getState().settings, workspaces: [...useAppStore.getState().settings.workspaces, created] }
      })
    }
    bridge.settings.patch = (patch: Record<string, unknown>) => {
      patchCalls += 1
      return ok({ ...useAppStore.getState().settings, ...patch })
    }

    await useAppStore.getState().switchProject(projectB.path)
    assert.deepEqual(addCalls, [], 'registered project switch must use one settings.patch without workspaces.add')
    assert.equal(patchCalls, 1)
    assert.equal(useAppStore.getState().workspace?.id, projectB.id)

    patchCalls = 0
    await useAppStore.getState().switchProject(freshPath)
    assert.deepEqual(addCalls, [freshPath], 'unregistered folder still registers via workspaces.add')
    assert.equal(patchCalls, 1)
  } finally {
    bridge.workspaces.add = originalAdd
    bridge.settings.patch = originalPatch
    useAppStore.setState(prev)
  }
})

test('setWorkspaceTrust restarts an idle active runtime only when effectiveTrust flips', async () => {
  const prev = useAppStore.getState()
  const originalHas = bridge.runtime.has
  const originalStop = bridge.runtime.stop
  const originalPatch = bridge.settings.patch
  const proj: Workspace = { id: 'trust-proj', path: 'C:/work/trust-proj', name: 'Trust', lastOpenedAt: 1 }
  let live = true
  try {
    useAppStore.setState({
      workspace: proj,
      settings: { ...prev.settings, workspaces: [proj], activeWorkspaceId: proj.id, trustProject: false }
    })
    await useAppStore.getState().newChat()
    const key = useAppStore.getState().draftId!
    await warmed()
    reset()

    bridge.runtime.has = () => ok(live)
    bridge.runtime.stop = (target: string) => {
      stops.push(target)
      live = false
      return ok(undefined)
    }
    bridge.settings.patch = (patch: Record<string, unknown>) => ok({ ...useAppStore.getState().settings, ...patch })

    // Global default is false -> explicit false keeps effectiveTrust false: no restart.
    await useAppStore.getState().setWorkspaceTrust(proj.id, false)
    assert.deepEqual(stops, [])
    assert.deepEqual(ensures, [])

    // Flip effectiveTrust from false -> true: stops idle prewarmed runtime and re-warms with new trust.
    live = true
    await useAppStore.getState().setWorkspaceTrust(proj.id, true)
    await warmed()
    assert.deepEqual(stops, [key])
    assert.equal(useAppStore.getState().workspace?.trust, true)
    assert.equal(ensures.some((options) => options.sessionKey === key && options.prewarm === true), true)

    // Streaming conversation is never interrupted while running.
    reset()
    live = true
    useAppStore.setState((state) => ({
      threads: {
        ...state.threads,
        [key]: { ...state.threads[key]!, isStreaming: true, run: { phase: 'working', turns: 1, settled: false } }
      }
    }))
    await useAppStore.getState().setWorkspaceTrust(proj.id, false)
    assert.deepEqual(stops, [])
    assert.deepEqual(ensures, [])
  } finally {
    bridge.runtime.has = originalHas
    bridge.runtime.stop = originalStop
    bridge.settings.patch = originalPatch
    useAppStore.setState(prev)
  }
})
