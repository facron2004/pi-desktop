import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AppSettings, RuntimeEnsureOptions, RuntimeStatus, SessionMeta, Workspace } from '@shared/types'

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
  useAppStore.setState({
    refreshState: async (target?: string) => {
      refreshes.push(target ?? '')
    },
    refreshCommands: async (target?: string) => {
      refreshes.push(`commands:${target ?? ''}`)
    }
  })
  assert.ok(statusHandler, 'the store has no status subscription')
  statusHandler({ ownerId: key, status: { phase: 'ready', cwd: workspace.path } })
  await warmed()
  assert.deepEqual(refreshes, [], 'a speculative start was read back as the conversation')
  assert.equal(useAppStore.getState().draftId, key, 'the draft was rekeyed before anything was written')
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
