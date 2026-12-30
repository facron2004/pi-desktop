import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import {
  GOAL_STATUS_KEY,
  SUBAGENT_EDITOR_CANCEL_STATUS_KEY,
  type ExtensionUiResponse,
  type AppSettings,
  type GitBranches,
  type GitWorktreeResult,
  type PiEvent,
  type RpcTraceHint,
  type RuntimeEnsureOptions,
  type RuntimeQueueEvent,
  type RuntimeStatus,
  type SessionMeta,
  type SessionExportResult,
  type SessionHydrationResult,
  type SettingsPatchBaseline,
  type Workspace
} from '@shared/types'
import { SettingsStore } from '../src/main/settings'
import { lastAssistantText } from '../src/renderer/src/lib/thread'
import type { ThreadItem, UserItem } from '../src/renderer/src/lib/thread'
import {
  listPendingUiSessions,
  liveConversationRows,
  streamingProjectPaths
} from '../src/renderer/src/lib/live-sessions'
import { projectIndicator, sessionIndicator } from '../src/renderer/src/lib/session-indicator'

type EventPayload = { ownerId: string; event: PiEvent }
type RekeyPayload = { from: string; to: string; replace?: boolean }
const eventListeners = new Set<(payload: EventPayload) => void>()
const rekeyListeners = new Set<(change: RekeyPayload) => void>()
const statusListeners = new Set<(payload: { ownerId: string; status: RuntimeStatus }) => void>()
const queueListeners = new Set<(payload: RuntimeQueueEvent) => void>()
const notificationListeners = new Set<(payload: { sessionKey: string; reply?: string }) => void>()
const sessionChangedListeners = new Set<(payload: { file: string; name: string }) => void>()
const emit = (payload: EventPayload) => eventListeners.forEach(handler => handler(payload))
const rekey = (change: RekeyPayload) => rekeyListeners.forEach(handler => handler(change))
const emitStatus = (payload: { ownerId: string; status: RuntimeStatus }) => statusListeners.forEach(handler => handler(payload))
const emitQueue = (payload: RuntimeQueueEvent) => queueListeners.forEach(handler => handler(payload))
const emitSessionChanged = (payload: { file: string; name: string }) => sessionChangedListeners.forEach(handler => handler(payload))
function subscribe<T>(listeners: Set<T>, handler: T): () => void {
  listeners.add(handler)
  return () => { listeners.delete(handler) }
}
const calls: { command: string; key?: string; payload?: Record<string, unknown> }[] = []
const ensureCalls: RuntimeEnsureOptions[] = []
const respondUiCalls: { requestId: string; response: ExtensionUiResponse; key?: string }[] = []
let customRespondUi: ((requestId: string, response: ExtensionUiResponse, key?: string) => Promise<void>) | undefined
const stopped: string[] = []
const exportMarkdownCalls: { owner: string; markdown: string }[] = []
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const bridge = {
  app: {
    info: async () => ({}),
    setTheme: async () => {},
    onNotificationOpen: (handler: (payload: { sessionKey: string; reply?: string }) => void) =>
      subscribe(notificationListeners, handler)
  },
  settings: { get: async () => ({ workspaces: [] }), patch: async (patch: object) => ({ workspaces: [], ...patch }) },
  workspaces: {
    add: async (path: string) => {
      const workspace = { id: path, name: path, path, lastOpenedAt: 0 }
      return { workspace, settings: { ...useAppStore.getState().settings, workspaces: [workspace] } }
    },
    remove: async (id?: string, hiddenPath?: string) => {
      const settings = useAppStore.getState().settings
      const workspace = settings.workspaces.find((entry) => entry.id === id)
      if (workspace) stopped.push(workspace.path)
      return {
        ...settings,
        workspaces: settings.workspaces.filter((workspace) => workspace.id !== id),
        hiddenProjects: hiddenPath
          ? [...new Set([...(settings.hiddenProjects ?? []), hiddenPath])]
          : settings.hiddenProjects
      }
    }
  },
  sessions: {
    list: async () => [],
    onChanged: (handler: (payload: { file: string; name: string }) => void) =>
      subscribe(sessionChangedListeners, handler),
    exportHtml: async (_owner: string): Promise<SessionExportResult> => ({ cancelled: true }),
    exportMarkdown: async (owner: string, markdown: string): Promise<SessionExportResult> => {
      exportMarkdownCalls.push({ owner, markdown })
      return { cancelled: false, path: 'C:/exports/pi-session.md' }
    },
    hydrate: async () => ({ messages: [], historyTruncated: false }),
    remove: async (_file?: string) => true
  },
  git: {
    status: async () => ({ isRepo: false }),
    branches: async (_expectedRoot?: string): Promise<GitBranches> => ({ detached: false, branches: [], worktrees: [] }),
    addWorktree: async (_path: string, _branch: string, _create?: boolean, _expectedRoot?: string): Promise<GitWorktreeResult> => ({ ok: false })
  },
  runtime: {
    ensure: async (options: RuntimeEnsureOptions) => {
      ensureCalls.push(options)
      return { ok: true }
    },
    has: async (_key: string) => true,
    stop: async (_key?: string) => {},
    stopCwd: async (cwd: string) => { stopped.push(cwd) },
    onEvent: (handler: (payload: EventPayload) => void) => subscribe(eventListeners, handler),
    onRekey: (handler: (change: RekeyPayload) => void) => subscribe(rekeyListeners, handler),
    onStatus: (handler: (payload: { ownerId: string; status: RuntimeStatus }) => void) => subscribe(statusListeners, handler),
    onQueue: (handler: (payload: RuntimeQueueEvent) => void) => subscribe(queueListeners, handler),
    respondUi: async (requestId: string, response: ExtensionUiResponse, key?: string) => {
      respondUiCalls.push({ requestId, response, key })
      if (customRespondUi) await customRespondUi(requestId, response, key)
    },
    request: async (
      command: string, payload?: Record<string, unknown>, _timeout?: number, _trace?: RpcTraceHint, key?: string
    ): Promise<unknown> => {
      calls.push({ command, key, payload })
      if (command === 'prompt') return { disposition: 'started' }
      if (command === 'get_state') return { sessionFile: key, isStreaming: false }
      return {}
    }
  }
}
const docListeners = new Map<string, Set<() => void>>()
Object.assign(globalThis, {
  document: {
    documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
    addEventListener: (type: string, handler: () => void) => {
      const set = docListeners.get(type) ?? new Set()
      set.add(handler)
      docListeners.set(type, set)
    },
    removeEventListener: (type: string, handler: () => void) => {
      docListeners.get(type)?.delete(handler)
    },
    dispatchEvent: (type: string) => {
      docListeners.get(type)?.forEach((fn) => fn())
    }
  },
  window: { pi: bridge, location: { search: '' }, matchMedia: () => ({ matches: false }) }
})
const {
  useAppStore,
  draftKeyOf,
  editableComposerDraft,
  enforceSessionLru,
  touchSessionLru,
  resetClientFollowUpsForTests
} = await import('../src/renderer/src/store/useAppStore')
await useAppStore.getState().bootstrap()
const initial = useAppStore.getState()
const originalRequest = bridge.runtime.request
const originalEnsure = bridge.runtime.ensure
const originalStop = bridge.runtime.stop
const originalHydrate = bridge.sessions.hydrate
const originalGitStatus = bridge.git.status
afterEach(async () => {
  await tick()
  bridge.runtime.request = originalRequest
  bridge.runtime.ensure = originalEnsure
  bridge.runtime.stop = originalStop
  bridge.sessions.hydrate = originalHydrate
  bridge.git.status = originalGitStatus
  customRespondUi = undefined
  calls.length = 0
  ensureCalls.length = 0
  respondUiCalls.length = 0
  stopped.length = 0
  exportMarkdownCalls.length = 0
  useAppStore.setState(initial, true)
  Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
  Reflect.deleteProperty(globalThis, 'cancelAnimationFrame')
})

const session = (file: string): SessionMeta => ({
  id: file, file, cwd: '', preview: file, updatedAt: 1, messageCount: 0
})

for (const errorText of ['Unknown task mode', 'Unknown mode']) {
  test(`a stale desktop main process explains how to recover from ${errorText}`, async () => {
    await useAppStore.getState().selectSession(session('mode.jsonl'))
    let prompts = 0
    const retired: string[] = []
    bridge.runtime.stop = async (key) => { if (key) retired.push(key) }
    bridge.runtime.request = async (command, ...args) => {
      if (command === 'prompt') {
        prompts += 1
        throw new Error(errorText)
      }
      return originalRequest(command, ...args)
    }
    await useAppStore.getState().setAgentMode('swarm')
    assert.equal(prompts, 2, 'retry the idle Pi once before asking for an app restart')
    assert.deepEqual(retired, ['mode.jsonl'])
    assert.equal(useAppStore.getState().agentMode, 'default')
    assert.equal(useAppStore.getState().error, 'Restart Pi Desktop to load the updated task modes')
  })
}

test('an old Pi extension can be refreshed without restarting the desktop', async () => {
  await useAppStore.getState().selectSession(session('mode.jsonl'))
  let prompts = 0
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'prompt' && ++prompts === 1) throw new Error('Unknown task mode')
    if (command === 'prompt') {
      emit({ ownerId: 'mode.jsonl', event: { type: 'extension_ui_request', method: 'setStatus', statusKey: 'pi-desktop-mode', statusText: 'swarm' } })
      return { disposition: 'handled' }
    }
    return originalRequest(command, ...args)
  }
  await useAppStore.getState().setAgentMode('swarm')
  assert.equal(prompts, 2)
  assert.equal(useAppStore.getState().agentMode, 'swarm')
  assert.equal(useAppStore.getState().error, undefined)
})

test('repeated bootstrap processes each runtime event once', async () => {
  await Promise.all([useAppStore.getState().bootstrap(), useAppStore.getState().bootstrap()])
  await useAppStore.getState().bootstrap()
  await useAppStore.getState().newChat()
  const ownerId = useAppStore.getState().draftId!
  const send = (event: PiEvent) => emit({ ownerId, event })
  const message = { role: 'user', content: 'same prompt', timestamp: 1 }
  const content = [
    { type: 'thinking', thinking: 'Inspect the project' },
    { type: 'toolCall', id: 'read-once', name: 'read', arguments: { path: 'AGENTS.md' } }
  ]
  send({ type: 'agent_start' })
  send({ type: 'message_start', message })
  send({ type: 'turn_start' })
  send({ type: 'message_start', message: { role: 'assistant', content: [] } })
  send({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } })
  send({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Inspect the project' } })
  const assistant = useAppStore.getState().items.findLast(item => item.kind === 'assistant')
  assert.ok(assistant?.kind === 'assistant')
  assert.deepEqual(assistant.blocks, [{ type: 'thinking', text: 'Inspect the project' }], 'streamed deltas must not repeat')
  send({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', contentIndex: 1, toolCall: content[1] } })
  send({ type: 'message_end', message: { role: 'assistant', content } })
  send({ type: 'tool_execution_start', toolCallId: 'read-once', toolName: 'read', args: { path: 'AGENTS.md' } })
  send({ type: 'tool_execution_end', toolCallId: 'read-once', toolName: 'read', result: { content: [{ type: 'text', text: 'rules' }] }, isError: false })
  const state = useAppStore.getState()
  assert.deepEqual(state.items.map(item => item.kind), ['user', 'assistant', 'tool'])
  assert.equal(state.run.turns, 1)
  assert.deepEqual([eventListeners.size, rekeyListeners.size, statusListeners.size], [1, 1, 1])

  send({ type: 'message_start', message: { ...message, timestamp: 2 } })
  assert.equal(useAppStore.getState().items.filter(item => item.kind === 'user').length, 2, 'intentional identical prompts must stay separate')
})

for (const phase of ['branches', 'create', 'register', 'sessions'] as const) {
  test(`worktree submission preserves its draft when navigation wins during ${phase}`, { timeout: 5_000 }, async (t) => {
    const reached = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const pause = async (stage: typeof phase) => {
      if (stage !== phase) return
      reached.resolve()
      await resume.promise
    }
    const source: Workspace = { id: 'source', name: 'Source', path: 'C:/worktree-source', lastOpenedAt: 0 }
    const target = 'C:/worktree-target'
    t.mock.method(bridge.git, 'branches', async () => {
      await pause('branches')
      return { isRepo: true, current: 'main', detached: false, branches: [], worktrees: [] }
    })
    const create = t.mock.method(bridge.git, 'addWorktree', async () => {
      await pause('create')
      return { ok: true, path: target }
    })
    const add = bridge.workspaces.add
    const register = t.mock.method(bridge.workspaces, 'add', async (path: string) => {
      await pause('register')
      return add(path)
    })
    t.mock.method(bridge.sessions, 'list', async () => {
      if (useAppStore.getState().workspace?.path === target) await pause('sessions')
      return []
    })

    await useAppStore.getState().openWorkspace(source)
    const key = useAppStore.getState().draftId!
    useAppStore.setState({ git: { isRepo: true, branch: 'main' }, pendingWorktree: true })
    useAppStore.getState().updateDraft(key, { text: 'Only for the requested worktree' })
    const draft = useAppStore.getState().drafts[key]
    const send = useAppStore.getState().submitComposerDraft(key, { draft, text: draft.text, kind: 'steer' })

    await reached.promise
    await useAppStore.getState().selectSession(session('other-conversation.jsonl'))
    resume.resolve()

    assert.equal(await send, false)
    assert.equal(useAppStore.getState().activeSessionFile, 'other-conversation.jsonl')
    assert.equal(useAppStore.getState().drafts[key]?.text, draft.text)
    assert.equal(create.mock.callCount(), phase === 'branches' ? 0 : 1)
    assert.equal(register.mock.callCount(), phase === 'register' || phase === 'sessions' ? 1 : 0)
    assert.equal(calls.some(({ command }) => command === 'prompt'), false)
  })
}

test('worktree submission sends its first prompt to the newly opened checkout', async (t) => {
  const source: Workspace = { id: 'source', name: 'Source', path: 'C:/worktree-source', lastOpenedAt: 0 }
  const target = 'C:/worktree-target'
  const branches = t.mock.method(bridge.git, 'branches', async () => ({
    isRepo: true, current: 'main', detached: false, branches: [], worktrees: []
  }))
  const create = t.mock.method(bridge.git, 'addWorktree', async () => ({ ok: true, path: target }))
  await useAppStore.getState().openWorkspace(source)
  useAppStore.setState({ git: { isRepo: true, branch: 'main' }, pendingWorktree: true })

  assert.equal(await useAppStore.getState().send('Start the worktree conversation', []), true)
  assert.deepEqual(branches.mock.calls[0]?.arguments, [source.path])
  assert.deepEqual(create.mock.calls[0]?.arguments, ['', 'main-wt', true, source.path])
  assert.equal(useAppStore.getState().workspace?.path, target)
  assert.equal(ensureCalls.at(-1)?.cwd, target)
  assert.equal(calls.find(({ command }) => command === 'prompt')?.key, useAppStore.getState().draftId)
})

test('an interjection stands in the conversation while Pi holds it', async () => {
  await useAppStore.getState().newChat()
  const owner = useAppStore.getState().draftId!
  const send = (event: PiEvent) => emit({ ownerId: owner, event })
  send({ type: 'agent_start' })
  send({ type: 'turn_start' })
  const prompt = { role: 'user', content: 'Start the report', timestamp: 1 }
  send({ type: 'message_start', message: prompt })
  send({ type: 'message_end', message: prompt })
  // The run is working and the reader interjects: Pi holds the message for the
  // next step of the run it interrupted.
  bridge.runtime.request = async (command, ...args) =>
    command === 'prompt' ? { disposition: 'queued' } : originalRequest(command, ...args)
  assert.equal(await useAppStore.getState().send('Add the failures first', []), true)

  const users = () => useAppStore.getState().items.filter((item) => item.kind === 'user')
  assert.equal(users().length, 2, 'the interjection is not in the conversation')
  const held = users().at(-1)
  assert.ok(held?.kind === 'user')
  assert.equal(held.text, 'Add the failures first')
  assert.equal(held.pending, true, 'the bubble claims a record Pi has not written yet')
  // `steering` is what folds it into the turn it interrupted instead of opening
  // a second round in the transcript.
  assert.equal(held.steering, true, 'the interjection would read as a new turn')

  // Pi reads it at the next step and echoes it: the standing bubble becomes the
  // record instead of a second copy appearing beside it.
  const interjection = { role: 'user', content: 'Add the failures first', timestamp: 2 }
  send({ type: 'message_start', message: interjection })
  assert.equal(users().length, 2, 'the echo made a second bubble')
  const delivered = users().at(-1)
  assert.ok(delivered?.kind === 'user')
  assert.equal(delivered.pending, undefined)
  assert.equal(delivered.steering, true)
})

test('an interjection is in the conversation before Pi answers the send', async () => {
  await useAppStore.getState().newChat()
  const owner = useAppStore.getState().draftId!
  const send = (event: PiEvent) => emit({ ownerId: owner, event })
  send({ type: 'agent_start' })
  send({ type: 'turn_start' })
  const prompt = { role: 'user', content: 'Start the report', timestamp: 1 }
  send({ type: 'message_start', message: prompt })
  send({ type: 'message_end', message: prompt })

  const answer = Promise.withResolvers<unknown>()
  const asked = Promise.withResolvers<void>()
  bridge.runtime.request = async (command, ...args) => {
    if (command !== 'prompt') return originalRequest(command, ...args)
    asked.resolve()
    return answer.promise
  }
  const sending = useAppStore.getState().send('Add the failures first', [])
  await asked.promise

  // Pi can hold the answer for minutes — a prompt sent while an `agent_settled`
  // handler runs is deferred until that handler returns, and a throttle retry
  // sleeps there. The reader's words stand in the conversation meanwhile, not
  // only in the box.
  const users = () => useAppStore.getState().items.filter((item) => item.kind === 'user')
  const bubble = users().at(-1)
  assert.ok(bubble?.kind === 'user')
  assert.equal(bubble.text, 'Add the failures first')
  assert.equal(bubble.pending, true, 'the bubble claims a record Pi has not written yet')
  assert.equal(bubble.steering, true, 'the interjection would read as a new turn')

  answer.resolve({ disposition: 'queued' })
  assert.equal(await sending, true)
  assert.equal(users().length, 2, 'the answer added a second bubble')

  const interjection = { role: 'user', content: 'Add the failures first', timestamp: 2 }
  send({ type: 'message_start', message: interjection })
  assert.equal(users().length, 2, 'the echo made a second bubble')
  const delivered = users().at(-1)
  assert.ok(delivered?.kind === 'user')
  assert.equal(delivered.id, bubble.id)
  assert.equal(delivered.pending, undefined)
  assert.equal(delivered.steering, true)
})

test('an aborted run keeps its interjection for the next run', async () => {
  await useAppStore.getState().newChat()
  const owner = useAppStore.getState().draftId!
  const send = (event: PiEvent) => emit({ ownerId: owner, event })
  send({ type: 'agent_start' })
  send({ type: 'turn_start' })
  const prompt = { role: 'user', content: 'Start the report', timestamp: 1 }
  send({ type: 'message_start', message: prompt })
  send({ type: 'message_end', message: prompt })
  bridge.runtime.request = async (command, ...args) =>
    command === 'prompt' ? { disposition: 'queued' } : originalRequest(command, ...args)
  assert.equal(await useAppStore.getState().send('Add the failures first', []), true)

  // An extension called `ctx.abort()`: Pi ends the run but keeps the steering
  // queue, and the next run polls it before its first request. The bubble
  // stands for words the model will still read, so the settle keeps it.
  send({ type: 'agent_settled', aborted: true })
  const users = () => useAppStore.getState().threads[owner].items.filter((item) => item.kind === 'user')
  assert.deepEqual(users().map((item) => item.kind === 'user' && item.text),
    ['Start the report', 'Add the failures first'])
  const held = users().at(-1)
  assert.ok(held?.kind === 'user')
  assert.equal(held.pending, true)

  // The next run delivers it at its first step.
  send({ type: 'agent_start' })
  send({ type: 'turn_start' })
  send({ type: 'message_start', message: { role: 'user', content: 'Add the failures first', timestamp: 2 } })
  assert.equal(users().length, 2, 'the delivery made a second bubble')
  const delivered = users().at(-1)
  assert.ok(delivered?.kind === 'user')
  assert.equal(delivered.pending, undefined, 'the delivered message still claims a record')
})

test('a crash drops the interjection its process was holding', async () => {
  await useAppStore.getState().newChat()
  const owner = useAppStore.getState().draftId!
  const send = (event: PiEvent) => emit({ ownerId: owner, event })
  send({ type: 'agent_start' })
  send({ type: 'turn_start' })
  const prompt = { role: 'user', content: 'Start the report', timestamp: 1 }
  send({ type: 'message_start', message: prompt })
  send({ type: 'message_end', message: prompt })
  bridge.runtime.request = async (command, ...args) =>
    command === 'prompt' ? { disposition: 'queued' } : originalRequest(command, ...args)
  assert.equal(await useAppStore.getState().send('Add the failures first', []), true)

  // The process died and took its queue with it: nothing will ever read it.
  send({ type: 'agent_settled', crashed: true })
  const users = useAppStore.getState().threads[owner].items.filter((item) => item.kind === 'user')
  assert.deepEqual(users.map((item) => item.kind === 'user' && item.text), ['Start the report'],
    'a message no process holds stayed in the transcript')
})

test('a cold first send shows its bubble and a fresh box before startup and survives rekey and folder wait', async () => {
  await useAppStore.getState().newChat()
  const key = useAppStore.getState().draftId!
  const ready = Promise.withResolvers<{ ok: boolean }>()
  bridge.runtime.ensure = () => ready.promise
  useAppStore.getState().updateDraft(key, {
    text: 'First prompt',
    images: [{ type: 'image', id: 'a', name: 'test.png', data: 'AA==', mimeType: 'image/png', bytes: 1 }]
  })
  const draft = useAppStore.getState().drafts[key]
  const submission = { draft, text: draft.text, kind: 'steer' as const }
  const sending = useAppStore.getState().submitComposerDraft(key, submission)
  const waiting = useAppStore.getState()
  assert.equal(waiting.run.phase, 'queued')
  assert.equal(waiting.items.length, 1)
  const first = waiting.items[0]
  assert.ok(first.kind === 'user' && first.pending && !first.steering)
  assert.equal(first.text, draft.text)
  assert.equal(first.images[0].data, 'AA==')
  assert.equal(waiting.drafts[key], draft)
  assert.equal(editableComposerDraft(waiting, key)?.text, '')
  assert.equal(calls.some(({ command }) => command === 'prompt'), false)
  const file = 'first-send.jsonl'
  rekey({ from: key, to: file })
  emitQueue({ ownerId: file, cwd: 'C:/p', queued: true, position: 1 })
  assert.equal(useAppStore.getState().items.length, 1)
  assert.equal(editableComposerDraft(useAppStore.getState(), file)?.text, '')
  assert.equal(await useAppStore.getState().submitComposerDraft(file, submission), false)
  useAppStore.getState().updateDraft(file, { text: 'Next prompt' })
  assert.deepEqual(useAppStore.getState().drafts[file].images, [])
  ready.resolve({ ok: true })
  await sending
  assert.equal(calls.filter(({ command }) => command === 'prompt').length, 1)
  assert.equal(useAppStore.getState().items[0].id, first.id)
  emit({ ownerId: file, event: { type: 'agent_start' } })
  emit({ ownerId: file, event: { type: 'message_start', message: { role: 'user', content: 'Rewritten by extension' } } })
  const after = useAppStore.getState()
  assert.equal(after.items.length, 1)
  const confirmed = after.items[0]
  assert.ok(confirmed.kind === 'user' && !confirmed.pending && !confirmed.opening)
  assert.equal(confirmed.text, 'Rewritten by extension')
  assert.equal(confirmed.id, first.id)
  assert.equal(after.drafts[file].text, 'Next prompt')
})

for (const event of [
  { type: 'agent_settled', crashed: true },
  { type: 'message_start', message: { role: 'assistant', content: [] } }
] as const) {
  test(`a first ${event.type} without a user echo retires the preview`, async () => {
    await useAppStore.getState().newChat()
    const ownerId = useAppStore.getState().draftId!
    await useAppStore.getState().send('First prompt', [])
    assert.equal(useAppStore.getState().items.length, 1)
    emit({ ownerId, event: { type: 'agent_start' } })
    emit({ ownerId, event })
    await tick()
    assert.ok(!useAppStore.getState().items.some((item) => item.kind === 'user'))
  })
}

for (const outcome of ['failure', 'stop'] as const) {
  test(`a startup ${outcome} removes the waiting bubble and restores the first draft`, async () => {
    await useAppStore.getState().newChat()
    const key = useAppStore.getState().draftId!
    const ready = Promise.withResolvers<{ ok: boolean }>()
    bridge.runtime.ensure = () => ready.promise
    useAppStore.getState().updateDraft(key, { text: 'Keep me' })
    const draft = useAppStore.getState().drafts[key]
    const sending = useAppStore.getState().submitComposerDraft(key, { draft, text: draft.text, kind: 'steer' })
    assert.equal(useAppStore.getState().items.length, 1)
    if (outcome === 'stop') {
      await useAppStore.getState().stop()
      ready.resolve({ ok: true })
    } else {
      ready.reject(new Error('Cold start failed'))
    }
    assert.equal(await sending, false)
    const after = useAppStore.getState()
    assert.deepEqual(after.items, [])
    assert.equal(editableComposerDraft(after, key), draft)
    assert.equal(after.run.settled, true)
    assert.equal(calls.some(({ command }) => command === 'prompt'), false)
  })
}

test('a send stays with its draft when the view changes during startup', async () => {
  await useAppStore.getState().newChat()
  const owner = useAppStore.getState().draftId!
  let ready!: (value: { ok: boolean }) => void
  bridge.runtime.ensure = () => new Promise((resolve) => { ready = resolve })
  const sending = useAppStore.getState().send('for A only', [])
  await useAppStore.getState().newChat()
  const viewing = useAppStore.getState().draftId!
  rekey({ from: owner, to: 'A.jsonl' })
  ready({ ok: true })
  await sending
  const prompt = calls.find(({ command }) => command === 'prompt')
  assert.ok(prompt?.key === owner || prompt?.key === 'A.jsonl')
  assert.equal(useAppStore.getState().draftId, viewing)
  assert.equal(useAppStore.getState().run.phase, 'idle')
  assert.equal(useAppStore.getState().threads['A.jsonl'].run.phase, 'working')
})

test('composer acceptance clears only the submitted revision across a session rekey', async () => {
  for (const editWhileWaiting of [false, true]) {
    const response = Promise.withResolvers<unknown>()
    const promptStarted = Promise.withResolvers<void>()
    bridge.runtime.request = async (command, ...args) => {
      if (command !== 'prompt') return originalRequest(command, ...args)
      promptStarted.resolve()
      return response.promise
    }
    await useAppStore.getState().newChat()
    const key = useAppStore.getState().draftId!
    const file = `composer-sent-${editWhileWaiting}.jsonl`
    useAppStore.getState().updateDraft(key, { text: 'Submitted draft' })
    const draft = useAppStore.getState().drafts[key]
    const input = { draft, text: draft.text, kind: 'steer' as const }
    const pending = useAppStore.getState().submitComposerDraft(key, input)
    await promptStarted.promise
    rekey({ from: key, to: file })
    assert.equal(await useAppStore.getState().submitComposerDraft(file, input), false, 'a second click cannot resend')
    if (editWhileWaiting) useAppStore.getState().updateDraft(file, { text: 'New draft started while waiting' })
    await useAppStore.getState().newChat()
    response.resolve({ disposition: 'started' })
    assert.equal(await pending, true)
    const after = useAppStore.getState().drafts[file]
    assert.equal(after?.text, editWhileWaiting ? 'New draft started while waiting' : '')
    if (!editWhileWaiting) assert.deepEqual(after?.history, [draft.text])
  }
})

test('cancelling a queued composer submission restores a single copy', async () => {
  const response = Promise.withResolvers<unknown>()
  const promptStarted = Promise.withResolvers<void>()
  await useAppStore.getState().selectSession(session('cancel-composer.jsonl'))
  const key = useAppStore.getState().activeSessionFile!
  bridge.runtime.request = async (command, payload, timeout, trace, owner) => {
    if (command === 'prompt') {
      if (payload?.streamingBehavior === 'followUp') return { disposition: 'queued' }
      promptStarted.resolve()
      return response.promise
    }
    if (command === 'clear_queue') {
      response.resolve({ disposition: 'handled', cancelled: true })
      return { steering: ['Still in the composer'], followUp: ['Earlier queued message'] }
    }
    return originalRequest(command, payload, timeout, trace, owner)
  }
  // The follow-up is one this client queued, so the recall knows it for the
  // reader's own and takes it back with the cancelled submission.
  await useAppStore.getState().sendPrompt(key, 'Earlier queued message', [], 'followUp')
  useAppStore.getState().updateDraft(key, { text: 'Still in the composer' })
  const draft = useAppStore.getState().drafts[key]
  const pending = useAppStore.getState().submitComposerDraft(key, { draft, text: draft.text, kind: 'steer' })
  await promptStarted.promise
  await useAppStore.getState().clearQueue(true)

  assert.equal(await pending, false)
  assert.equal(useAppStore.getState().drafts[key]?.text, 'Still in the composer\nEarlier queued message')
})

test('the queue card lists the reader’s follow-ups, not notices an extension injected', async () => {
  const key = 'queue-ownership.jsonl'
  await useAppStore.getState().selectSession(session(key))
  emit({ ownerId: key, event: { type: 'agent_start' } })
  bridge.runtime.request = async (command, payload, timeout, trace, owner) => {
    if (command === 'prompt') return { disposition: 'queued' }
    return originalRequest(command, payload, timeout, trace, owner)
  }
  await useAppStore.getState().sendPrompt(key, 'one more thing', [], 'followUp')
  emit({
    ownerId: key,
    event: {
      type: 'queue_update',
      steering: [],
      followUp: [
        'one more thing',
        '[acp_delegate] 4 delegates finished (0 completed, 4 FAILED). [acp_delegate FAILED] **researcher**'
      ]
    }
  })

  assert.deepEqual(useAppStore.getState().threads[key].queue.followUp, ['one more thing'])
  assert.deepEqual(useAppStore.getState().queue.followUp, ['one more thing'], 'the viewed mirror carries the same reading')
})

test('recalling the queue takes back the reader’s follow-ups and leaves an injected notice out of the editor', async () => {
  const key = 'queue-recall-ownership.jsonl'
  await useAppStore.getState().selectSession(session(key))
  emit({ ownerId: key, event: { type: 'agent_start' } })
  const notice = '[acp_delegate] 2 delegates finished (0 completed, 2 FAILED).'
  const cleared = { steering: [], followUp: ['one more thing', notice] }
  bridge.runtime.request = async (command, payload, timeout, trace, owner) => {
    if (command === 'prompt') return { disposition: 'queued' }
    if (command === 'clear_queue') return cleared
    return originalRequest(command, payload, timeout, trace, owner)
  }
  await useAppStore.getState().sendPrompt(key, 'one more thing', [], 'followUp')
  emit({ ownerId: key, event: { type: 'queue_update', steering: [], followUp: ['one more thing', notice] } })

  await useAppStore.getState().clearQueue(true)

  assert.equal(useAppStore.getState().drafts[key]?.text, 'one more thing')
  assert.deepEqual(useAppStore.getState().threads[key].queue, { steering: [], followUp: [] })
  // Clearing the queue also ends the claim on the prompt it returned: the
  // same words arriving later are another writer's message, not a waiting
  // one of the reader's.
  emit({ ownerId: key, event: { type: 'queue_update', steering: [], followUp: ['one more thing'] } })
  assert.deepEqual(useAppStore.getState().threads[key].queue.followUp, [])
})

test('stopping puts the reader’s follow-up back in the editor and leaves an injected notice out', async () => {
  const key = 'queue-stop-ownership.jsonl'
  await useAppStore.getState().selectSession(session(key))
  emit({ ownerId: key, event: { type: 'agent_start' } })
  const notice = '[acp_delegate] 1 delegates finished (0 completed, 1 FAILED).'
  bridge.runtime.request = async (command, payload, timeout, trace, owner) => {
    if (command === 'prompt') return { disposition: 'queued' }
    if (command === 'clear_queue') return { steering: [], followUp: ['one more thing', notice] }
    return originalRequest(command, payload, timeout, trace, owner)
  }
  await useAppStore.getState().sendPrompt(key, 'one more thing', [], 'followUp')
  emit({ ownerId: key, event: { type: 'queue_update', steering: [], followUp: ['one more thing', notice] } })

  await useAppStore.getState().stop()

  const restored = useAppStore.getState().drafts[key]?.text ?? ''
  assert.match(restored, /one more thing/)
  assert.doesNotMatch(restored, /acp_delegate/)
})

test('a follow-up Pi started instead of queuing does not own a later queue entry', async () => {
  const key = 'queue-started.jsonl'
  await useAppStore.getState().selectSession(session(key))
  bridge.runtime.request = async (command, payload, timeout, trace, owner) => {
    if (command === 'prompt') return { disposition: 'started' }
    return originalRequest(command, payload, timeout, trace, owner)
  }
  await useAppStore.getState().sendPrompt(key, 'hello there', [], 'followUp')
  emit({ ownerId: key, event: { type: 'queue_update', steering: [], followUp: ['hello there'] } })

  assert.deepEqual(useAppStore.getState().threads[key].queue.followUp, [],
    'a message that opened a run was never waiting in the queue')
})

test('a delivered follow-up releases its claim, so the same words are not owned later', async () => {
  const key = 'queue-delivered.jsonl'
  await useAppStore.getState().selectSession(session(key))
  emit({ ownerId: key, event: { type: 'agent_start' } })
  bridge.runtime.request = async (command, payload, timeout, trace, owner) => {
    if (command === 'prompt') return { disposition: 'queued' }
    return originalRequest(command, payload, timeout, trace, owner)
  }
  await useAppStore.getState().sendPrompt(key, '继续', [], 'followUp')
  emit({ ownerId: key, event: { type: 'queue_update', steering: [], followUp: ['继续'] } })
  assert.deepEqual(useAppStore.getState().threads[key].queue.followUp, ['继续'])
  // Pi took the entry: the claim ends with it.
  emit({ ownerId: key, event: { type: 'queue_update', steering: [], followUp: [] } })
  // Another writer then queues the same words; they are not the reader's.
  emit({ ownerId: key, event: { type: 'queue_update', steering: [], followUp: ['继续'] } })
  assert.deepEqual(useAppStore.getState().threads[key].queue.followUp, [])
})

test('a skill command Pi expands stays the reader’s queued follow-up', async () => {
  const key = 'queue-skill-expanded.jsonl'
  await useAppStore.getState().selectSession(session(key))
  emit({ ownerId: key, event: { type: 'agent_start' } })
  const expanded = '<skill name="pdf" location="C:/skills/pdf/SKILL.md">\nRead the PDF skill.\n</skill>\n\nsummarize section 3'
  bridge.runtime.request = async (command, payload, timeout, trace, owner) => {
    if (command === 'prompt') return { disposition: 'queued' }
    if (command === 'clear_queue') return { steering: [], followUp: [expanded] }
    return originalRequest(command, payload, timeout, trace, owner)
  }
  await useAppStore.getState().sendPrompt(key, '/skill:pdf summarize section 3', [], 'followUp')
  // Pi queues the expanded block, not the typed command.
  emit({ ownerId: key, event: { type: 'queue_update', steering: [], followUp: [expanded] } })

  assert.deepEqual(useAppStore.getState().threads[key].queue.followUp, [expanded])
  await useAppStore.getState().clearQueue(true)
  assert.equal(useAppStore.getState().drafts[key]?.text, expanded, 'the recalled prompt is what Pi held')
})

test('a steer with a waiting follow-up’s words does not release its claim', async () => {
  const key = 'queue-steer-same-text.jsonl'
  await useAppStore.getState().selectSession(session(key))
  emit({ ownerId: key, event: { type: 'agent_start' } })
  bridge.runtime.request = async (command, payload, timeout, trace, owner) => {
    if (command !== 'prompt') return originalRequest(command, payload, timeout, trace, owner)
    return { disposition: payload?.streamingBehavior === 'followUp' ? 'queued' : 'handled' }
  }
  await useAppStore.getState().sendPrompt(key, 'run the tests', [], 'followUp')
  await useAppStore.getState().sendPrompt(key, 'run the tests', [], 'steer')
  emit({ ownerId: key, event: { type: 'queue_update', steering: ['run the tests'], followUp: ['run the tests'] } })

  assert.deepEqual(useAppStore.getState().threads[key].queue.followUp, ['run the tests'],
    'the steer was not queued, so it must not take the follow-up’s place')
})

test('a queued follow-up stays the reader’s when its draft becomes a session file', async () => {
  await useAppStore.getState().newChat()
  const draftKey = useAppStore.getState().draftId!
  emit({ ownerId: draftKey, event: { type: 'agent_start' } })
  bridge.runtime.request = async (command, payload, timeout, trace, owner) => {
    if (command === 'prompt') return { disposition: 'queued' }
    return originalRequest(command, payload, timeout, trace, owner)
  }
  await useAppStore.getState().sendPrompt(draftKey, 'one more thing', [], 'followUp')
  rekey({ from: draftKey, to: 'queue-rekey.jsonl' })
  emit({ ownerId: 'queue-rekey.jsonl', event: { type: 'queue_update', steering: [], followUp: ['one more thing'] } })

  assert.deepEqual(useAppStore.getState().threads['queue-rekey.jsonl'].queue.followUp, ['one more thing'])
})

test('a crashed settle drops what the dead process still held', async () => {
  const key = 'queue-crash.jsonl'
  await useAppStore.getState().selectSession(session(key))
  emit({ ownerId: key, event: { type: 'agent_start' } })
  bridge.runtime.request = async (command, payload, timeout, trace, owner) => {
    if (command === 'prompt') return { disposition: 'queued' }
    return originalRequest(command, payload, timeout, trace, owner)
  }
  await useAppStore.getState().sendPrompt(key, 'one more thing', [], 'followUp')
  emit({ ownerId: key, event: { type: 'queue_update', steering: [], followUp: ['one more thing'] } })
  emit({ ownerId: key, event: { type: 'agent_settled', crashed: true } })

  assert.deepEqual(useAppStore.getState().threads[key].queue, { steering: [], followUp: [] })
  // The record went with the queue: the same words arriving later are another
  // writer's message, not a waiting prompt of the reader's.
  emit({ ownerId: key, event: { type: 'queue_update', steering: [], followUp: ['one more thing'] } })
  assert.deepEqual(useAppStore.getState().threads[key].queue.followUp, [])
})

test('a background conversation’s follow-up is judged by its own queue', async () => {
  const shown = session('queue-view-shown.jsonl')
  const background = 'queue-view-background.jsonl'
  await useAppStore.getState().selectSession(shown)
  bridge.runtime.request = async (command, payload, timeout, trace, owner) => {
    if (command === 'prompt') return { disposition: 'queued' }
    return originalRequest(command, payload, timeout, trace, owner)
  }
  await useAppStore.getState().sendPrompt(background, 'one more thing', [], 'followUp')
  emit({ ownerId: background, event: { type: 'queue_update', steering: [], followUp: ['one more thing'] } })

  assert.deepEqual(useAppStore.getState().threads[background].queue.followUp, ['one more thing'])
  assert.deepEqual(useAppStore.getState().queue.followUp, [], 'the viewed mirror belongs to the conversation on screen')
})

test('a follow-up is owned before Pi answers, so a queue that beats the response shows', async () => {
  const key = 'queue-gate-ownership.jsonl'
  await useAppStore.getState().selectSession(session(key))
  emit({ ownerId: key, event: { type: 'agent_start' } })
  const response = Promise.withResolvers<unknown>()
  let inRequest = false
  bridge.runtime.request = async (command, payload, timeout, trace, owner) => {
    if (command !== 'prompt') return originalRequest(command, payload, timeout, trace, owner)
    inRequest = true
    return response.promise
  }
  const sending = useAppStore.getState().sendPrompt(key, 'gate held', [], 'followUp')
  while (!inRequest) await tick()
  // Pi reports the queue before it answers the prompt: the entry must already
  // be the reader's at that moment, or the card would hide it.
  emit({ ownerId: key, event: { type: 'queue_update', steering: [], followUp: ['gate held'] } })
  assert.deepEqual(useAppStore.getState().threads[key].queue.followUp, ['gate held'])
  response.resolve({ disposition: 'queued' })
  await sending
})

test('a reloaded renderer still knows the reader’s queued follow-up', async () => {
  const record = new Map<string, string>()
  const sessionStorage = {
    get length() { return record.size },
    clear: () => record.clear(),
    getItem: (name: string) => record.get(name) ?? null,
    key: (index: number) => [...record.keys()][index] ?? null,
    removeItem: (name: string) => { record.delete(name) },
    setItem: (name: string, value: string) => { record.set(name, value) }
  } as Storage
  Object.assign(globalThis.window as object, { sessionStorage })
  try {
    const key = 'queue-reload.jsonl'
    await useAppStore.getState().selectSession(session(key))
    emit({ ownerId: key, event: { type: 'agent_start' } })
    bridge.runtime.request = async (command, payload, timeout, trace, owner) => {
      if (command === 'prompt') return { disposition: 'queued' }
      return originalRequest(command, payload, timeout, trace, owner)
    }
    await useAppStore.getState().sendPrompt(key, 'one more thing', [], 'followUp')
    // The window crashed and reloaded: the module's memory is gone while Pi
    // and its queue kept running. sessionStorage is what remembers.
    resetClientFollowUpsForTests()
    emit({ ownerId: key, event: { type: 'queue_update', steering: [], followUp: ['one more thing'] } })
    assert.deepEqual(useAppStore.getState().threads[key].queue.followUp, ['one more thing'])
  } finally {
    Reflect.deleteProperty(globalThis.window as object, 'sessionStorage')
  }
})

test('clearing a background queue restores its own draft and leaves the chat on screen alone', async () => {
  // The side chat and the main chat share one Composer, so "clear the queue"
  // on the visible box must name its conversation. Without the key it cleared
  // whichever conversation the view happened to show.
  const shown = session('clear-queue-shown.jsonl')
  const background = session('clear-queue-background.jsonl')
  await useAppStore.getState().selectSession(shown)
  const shownKey = useAppStore.getState().activeSessionFile!
  useAppStore.getState().updateDraft(shownKey, { text: 'Shown draft' })
  useAppStore.getState().updateDraft(background.file, { text: 'Background draft' })
  bridge.runtime.request = async (command, payload, timeout, trace, key) => {
    if (command === 'clear_queue') {
      calls.push({ command, key, payload })
      return { steering: ['Background queued'], followUp: [] }
    }
    return originalRequest(command, payload, timeout, trace, key)
  }

  await useAppStore.getState().clearQueue(true, background.file)

  const clearCall = calls.find(({ command }) => command === 'clear_queue')
  assert.equal(clearCall?.key, background.file, 'the queue was cleared on the wrong conversation')
  assert.equal(useAppStore.getState().drafts[background.file]?.text, 'Background draft\nBackground queued')
  assert.equal(useAppStore.getState().drafts[shownKey]?.text, 'Shown draft')
  assert.equal(useAppStore.getState().error, undefined)
})

test('stopping restores an image-only directory prompt to its owner even if Pi could not clear its queue', async () => {
  const key = 'restore-queued-image.jsonl'
  const other = 'viewing-other-chat.jsonl'
  await useAppStore.getState().selectSession(session(key))
  emit({ ownerId: key, event: { type: 'agent_start' } })
  emit({ ownerId: key, event: { type: 'queue_update', steering: ['Still in Pi'], followUp: [] } })
  useAppStore.getState().updateDraft(key, { text: 'Work in progress' })
  const cleared = Promise.withResolvers<unknown>()
  bridge.runtime.request = async (command, payload, timeout, trace, owner) => {
    if (command === 'clear_queue') return cleared.promise
    if (command === 'prompt') {
      calls.push({ command, key: owner, payload })
      return { disposition: 'queued' }
    }
    return originalRequest(command, payload, timeout, trace, owner)
  }
  // The image prompt was queued through this client, so the recall knows the
  // entry is the reader's (and not a notice an extension injected).
  await useAppStore.getState().sendPrompt(key, '', [{ data: 'AA==', mimeType: 'image/png' }], 'followUp')

  const stopping = useAppStore.getState().stop()
  await useAppStore.getState().selectSession(session(other))
  cleared.resolve({
    steering: [],
    followUp: [{ text: '', images: [{ data: 'AA==', mimeType: 'image/png' }] }],
    queueError: 'Pi could not clear its queue'
  })
  await stopping

  const state = useAppStore.getState()
  assert.equal(state.activeSessionFile, other)
  assert.equal(state.drafts[other], undefined)
  assert.equal(state.drafts[key]?.text, 'Work in progress')
  assert.deepEqual(state.drafts[key]?.images.map(({ data, mimeType, bytes }) => ({ data, mimeType, bytes })), [
    { data: 'AA==', mimeType: 'image/png', bytes: 1 }
  ])
  assert.deepEqual(state.threads[key].queue.steering, ['Still in Pi'])
  assert.equal(state.threads[key].error, 'Pi could not clear its queue')
  assert.equal(state.threads[key].run.phase, 'aborting')

  // Abort succeeded without killing Pi; once Pi settles the aborted run, the
  // recalled draft and image can be submitted cleanly.
  emit({ ownerId: key, event: { type: 'agent_settled', aborted: true } })

  await state.selectSession(session(key))
  const draft = useAppStore.getState().drafts[key]
  assert.equal(await state.submitComposerDraft(key, { draft, text: draft.text, kind: 'steer' }), true)
  assert.deepEqual(calls.findLast(({ command }) => command === 'prompt')?.payload, {
    message: 'Work in progress',
    streamingBehavior: 'steer',
    images: [{ data: 'AA==', mimeType: 'image/png' }]
  })
})

for (const action of ['stop', 'clear queue'] as const) {
  test(`${action} during image setup preserves the draft without sending the generation prompt`, async () => {
    await useAppStore.getState().selectSession(session('cancel-image-setup.jsonl'))
    const key = useAppStore.getState().activeSessionFile!
    const setupStarted = Promise.withResolvers<void>()
    const setupResponse = Promise.withResolvers<unknown>()
    const generationPrompts: unknown[] = []
    let preparedId: string | undefined
    const cancelledIds: string[] = []
    bridge.runtime.request = async (command, ...args) => {
      if (command === 'clear_queue') return { steering: [], followUp: [] }
      if (command !== 'prompt') return originalRequest(command, ...args)
      const message = String(args[0]?.message)
      if (message.startsWith('/desktop-image ')) {
        const options = JSON.parse(message.slice('/desktop-image '.length))
        if (options.cancel) {
          cancelledIds.push(options.cancel)
        } else if (!preparedId) {
          assert.equal(typeof options.id, 'string')
          preparedId = options.id
          setupStarted.resolve()
          return setupResponse.promise
        }
        return { disposition: 'handled' }
      }
      generationPrompts.push(args[0])
      return { disposition: 'started' }
    }

    const image = { model: 'test/image', size: '1024x1024', quality: 'auto', count: 1 }
    useAppStore.getState().updateDraft(key, {
      text: '', image,
      images: [{ type: 'image', mimeType: 'image/png', data: 'AA==', id: 'reference', name: 'reference.png', bytes: 1 }]
    })
    const draft = useAppStore.getState().drafts[key]
    const submission = { draft, text: draft.text, kind: 'steer' as const, imageOptions: image, sendImage: image }
    const pending = useAppStore.getState().submitComposerDraft(key, submission)
    await setupStarted.promise
    if (action === 'stop') await useAppStore.getState().stop()
    else await useAppStore.getState().clearQueue(true)
    setupResponse.resolve({ disposition: 'handled', cancelled: action === 'clear queue' })

    assert.equal(await pending, false)
    assert.deepEqual(generationPrompts, [])
    assert.deepEqual(cancelledIds, action === 'stop' ? [preparedId] : [])
    assert.equal(useAppStore.getState().drafts[key], draft)
    assert.equal(useAppStore.getState().run.phase, 'idle')
    assert.equal(useAppStore.getState().run.outcome, 'aborted')

    assert.equal(await useAppStore.getState().submitComposerDraft(key, submission), true)
    assert.deepEqual(generationPrompts, [{
      message: 'Create a refined variation based on the attached reference image.',
      streamingBehavior: 'steer',
      images: [{ mimeType: 'image/png', data: 'AA==' }]
    }], 'a fresh click can send the same reference image')
    assert.deepEqual(useAppStore.getState().drafts[key]?.images, [])
  })
}

test('a late prompt response updates its own thread', async () => {
  await useAppStore.getState().selectSession(session('A.jsonl'))
  useAppStore.setState((state) => ({ settings: { ...state.settings, language: 'zh-CN' } }))
  let finish!: (value: unknown) => void
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'prompt') return new Promise((resolve) => { finish = resolve })
    return originalRequest(command, ...args)
  }
  const sending = useAppStore.getState().send('/handled', [])
  await tick()
  await useAppStore.getState().selectSession(session('B.jsonl'))
  finish({ disposition: 'handled' })
  await sending
  assert.equal(useAppStore.getState().items.length, 0)
  const items = useAppStore.getState().threads['A.jsonl'].items
  assert.equal(items.length, 1)
  assert.equal(items[0].kind === 'notice' && items[0].text, 'Pi 已接收 /handled')
})

for (const responseFirst of [true, false]) {
  test(`the Swarm command acknowledgement stays out of the transcript when it arrives ${responseFirst ? 'before' : 'after'} the run starts`, async () => {
    const key = 'swarm-command.jsonl'
    const task = 'Review the benchmark cases'
    const response = Promise.withResolvers<unknown>()
    await useAppStore.getState().selectSession(session(key))
    bridge.runtime.request = (command, ...args) => command === 'prompt'
      ? response.promise
      : originalRequest(command, ...args)
    const sending = useAppStore.getState().send(`/swarm ${task}`, [])
    await tick()
    emitQueue({ ownerId: key, cwd: 'C:/p', queued: true, position: 1 })
    assert.ok(useAppStore.getState().items.some((item) => item.kind === 'user' && item.pending))

    const start = () => {
      emit({ ownerId: key, event: { type: 'agent_start' } })
      emit({ ownerId: key, event: { type: 'message_start', message: { role: 'user', content: task } } })
    }
    if (!responseFirst) start()
    response.resolve({ disposition: 'handled' })
    assert.equal(await sending, true)
    if (responseFirst) start()

    const { items, run, isStreaming } = useAppStore.getState()
    assert.equal(run.phase, 'working')
    assert.equal(isStreaming, true)
    assert.equal(items.length, 1)
    assert.ok(items[0].kind === 'user' && items[0].text === task && !items[0].pending)
  })
}

test('a prompt held behind another conversation stays visible until Pi echoes it', async () => {
  await useAppStore.getState().selectSession(session('A.jsonl'))
  let finish!: (value: unknown) => void
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'prompt') return new Promise((resolve) => { finish = resolve })
    return originalRequest(command, ...args)
  }
  const sending = useAppStore.getState().send('held prompt', [])
  await tick()
  // Nothing has reached Pi yet, so there is nothing to show.
  assert.deepEqual(useAppStore.getState().items.map((item) => item.kind), [])

  // The supervisor reports the prompt is waiting for the folder.
  emitQueue({
    ownerId: 'A.jsonl',
    cwd: 'C:/p',
    queued: true,
    position: 1,
    holderOwnerId: 'B.jsonl',
    holderCwd: 'C:/p'
  })
  const waiting = useAppStore.getState().items.find((item) => item.kind === 'user')
  assert.ok(waiting?.kind === 'user' && waiting.pending === true, 'the held prompt is shown as waiting')
  assert.equal(useAppStore.getState().cwdWait?.position, 1)

  finish({ disposition: 'started' })
  await sending
  emit({ ownerId: 'A.jsonl', event: { type: 'message_start', message: { role: 'user', content: 'held prompt' } } })
  const echoed = useAppStore.getState().items.filter((item) => item.kind === 'user')
  assert.equal(echoed.length, 1, 'the echo claims the waiting bubble instead of adding a second one')
  assert.ok(echoed[0]?.kind === 'user' && echoed[0].pending !== true)
})

test('background settlement refreshes only the runtime that settled', async () => {
  await useAppStore.getState().selectSession(session('A.jsonl'))
  emit({ ownerId: 'A.jsonl', event: { type: 'agent_start' } })
  await useAppStore.getState().selectSession(session('B.jsonl'))
  calls.length = 0
  emit({ ownerId: 'A.jsonl', event: { type: 'agent_settled' } })
  await tick()
  assert.ok(calls.some(({ command }) => command === 'get_state'))
  assert.ok(calls.every(({ key }) => key === 'A.jsonl'))
  assert.equal(useAppStore.getState().activeSessionFile, 'B.jsonl')
  assert.equal(useAppStore.getState().threads['A.jsonl'].run.settled, true)
})

test('an in-flight state read cannot switch the view back to its owner', async () => {
  await useAppStore.getState().selectSession(session('A.jsonl'))
  let finish!: (value: unknown) => void
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'get_state') return new Promise((resolve) => { finish = resolve })
    return originalRequest(command, ...args)
  }
  const refreshing = useAppStore.getState().refreshState()
  await useAppStore.getState().selectSession(session('B.jsonl'))
  finish({ sessionFile: 'A.jsonl', sessionName: 'A' })
  await refreshing
  assert.equal(useAppStore.getState().activeSessionFile, 'B.jsonl')
  assert.equal(useAppStore.getState().piState?.sessionName, undefined)
  assert.equal(useAppStore.getState().threads['A.jsonl'].piState?.sessionName, 'A')
})

test('a pending animation frame follows the draft file binding', async () => {
  const frames: (() => void)[] = []
  Object.assign(globalThis, {
    requestAnimationFrame: (callback: () => void) => { frames.push(callback); return frames.length },
    cancelAnimationFrame: () => {}
  })
  await useAppStore.getState().newChat()
  const draft = useAppStore.getState().draftId!
  emit({ ownerId: draft, event: { type: 'message_start', message: { role: 'assistant', content: [] } } })
  emit({ ownerId: draft, event: {
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'A text' }
  } })
  rekey({ from: draft, to: 'A.jsonl' })
  frames.forEach((frame) => frame())
  assert.equal(useAppStore.getState().threads[draft], undefined)
  assert.equal(useAppStore.getState().threads['A.jsonl'].items.length, 1)
  assert.equal(useAppStore.getState().items.length, 1)
})

test('stopping captures its target before clearing the queue', async () => {
  await useAppStore.getState().selectSession(session('A.jsonl'))
  emit({ ownerId: 'A.jsonl', event: { type: 'agent_start' } })
  let finish!: (value: unknown) => void
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'clear_queue') return new Promise((resolve) => { finish = resolve })
    if (command === 'abort') emit({ ownerId: 'A.jsonl', event: { type: 'agent_settled', aborted: true } })
    return originalRequest(command, ...args)
  }
  const stopping = useAppStore.getState().stop()
  await useAppStore.getState().selectSession(session('B.jsonl'))
  finish({ steering: [], followUp: [] })
  await stopping
  assert.equal(calls.find(({ command }) => command === 'abort')?.key, 'A.jsonl')
  assert.equal(useAppStore.getState().run.phase, 'idle')
  assert.equal(useAppStore.getState().threads['A.jsonl'].run.phase, 'idle')
})

test('removing an inactive workspace stops its background runtimes', async () => {
  const a = { id: 'a', path: 'C:/a', name: 'A', lastOpenedAt: 1 }
  const b = { id: 'b', path: 'C:/b', name: 'B', lastOpenedAt: 1 }
  useAppStore.setState({ workspace: b, settings: { ...initial.settings, workspaces: [a, b], activeWorkspaceId: b.id } })
  await useAppStore.getState().removeWorkspace(a)
  assert.deepEqual(stopped, [a.path])
  assert.equal(useAppStore.getState().workspace?.id, b.id)
})

test('agent modes remain attached to their own conversations', async () => {
  await useAppStore.getState().selectSession(session('A.jsonl'))
  emit({ ownerId: 'A.jsonl', event: { type: 'extension_ui_request', method: 'setStatus', statusKey: 'pi-desktop-mode', statusText: 'plan' } })
  await useAppStore.getState().selectSession(session('B.jsonl'))
  assert.equal(useAppStore.getState().agentMode, 'default')
  await useAppStore.getState().selectSession(session('A.jsonl'))
  assert.equal(useAppStore.getState().agentMode, 'plan')
})

test('resuming a saved chat does not override its model with global defaults', async () => {
  await useAppStore.getState().selectSession(session('A.jsonl'))
  useAppStore.setState({ settings: { ...initial.settings, model: 'another/model', thinkingLevel: 'high' } })
  const starts: RuntimeEnsureOptions[] = []
  bridge.runtime.ensure = async (options) => { starts.push(options); return { ok: true } }
  await useAppStore.getState().send('resume A', [])
  assert.equal(starts[0].sessionFile, 'A.jsonl')
  assert.equal(starts[0].model, undefined)
  assert.equal(starts[0].thinkingLevel, undefined)
})

test('inline shell output stays in its own chat after switching views', async () => {
  await useAppStore.getState().selectSession(session('A.jsonl'))
  let finish!: (value: unknown) => void
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'bash') return new Promise((resolve) => { finish = resolve })
    return originalRequest(command, ...args)
  }
  const running = useAppStore.getState().runInlineBash('echo A')
  await tick()
  await useAppStore.getState().selectSession(session('B.jsonl'))
  const frames: (() => void)[] = []
  Object.assign(globalThis, {
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    cancelAnimationFrame: () => {}
  })
  const id = useAppStore.getState().threads['A.jsonl'].items[0].id
  emit({ ownerId: 'A.jsonl', event: { type: 'bash_execution_update', id, delta: 'pending' } })
  assert.ok(frames.length)
  finish({ output: 'A output', exitCode: 0 })
  await running
  for (const frame of frames.splice(0)) frame()
  await tick()
  assert.equal(useAppStore.getState().items.length, 0)
  const item = useAppStore.getState().threads['A.jsonl'].items[0]
  assert.equal(item.kind === 'bash' && item.output, 'A output')
})

test('a new prompt after an aborted run can start normally', async () => {
  await useAppStore.getState().selectSession(session('A.jsonl'))
  emit({ ownerId: 'A.jsonl', event: { type: 'agent_start' } })
  emit({ ownerId: 'A.jsonl', event: { type: 'agent_settled', aborted: true } })
  await tick()
  calls.length = 0
  await useAppStore.getState().send('try again', [])
  assert.equal(calls.find(({ command }) => command === 'prompt')?.key, 'A.jsonl')
  assert.equal(useAppStore.getState().run.phase, 'working')
  assert.equal(useAppStore.getState().run.outcome, undefined)
})

test('the first delta of a block paints at once, and one frame of the rest paints once', async () => {
  const frames: (() => void)[] = []
  Object.assign(globalThis, {
    requestAnimationFrame: (callback: () => void) => { frames.push(callback); return frames.length },
    cancelAnimationFrame: () => {}
  })
  await useAppStore.getState().selectSession(session('A.jsonl'))
  emit({ ownerId: 'A.jsonl', event: { type: 'agent_start' } })
  emit({ ownerId: 'A.jsonl', event: { type: 'message_start', message: { role: 'assistant', content: [] } } })
  let paints = 0
  const unsubscribe = useAppStore.subscribe((state, previous) => {
    if (state.items !== previous.items) paints += 1
  })
  // The delta that flips the run into `generating` drains this conversation's
  // batch (`needsPhase` in `handleEvent`): the first words must not wait for a
  // frame, because the reveal starts from them.
  emit({ ownerId: 'A.jsonl', event: {
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'x' }
  } })
  assert.equal(paints, 1, 'the first delta paints at once')
  for (let i = 0; i < 99; i += 1) {
    emit({ ownerId: 'A.jsonl', event: {
      type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'x' }
    } })
  }
  assert.equal(paints, 1, 'everything after the first delta waits for the frame')
  frames.forEach(frame => frame())
  unsubscribe()
  assert.equal(paints, 2, 'one frame of the following deltas is one paint')
  const item = useAppStore.getState().items[0]
  assert.equal(item.kind === 'assistant' && item.blocks[0].type === 'text' && item.blocks[0].text, 'x'.repeat(100))
})

test('a fork finishing in the background cannot rename the chat on screen', async () => {
  await useAppStore.getState().selectSession(session('A.jsonl'))
  let finish!: (value: unknown) => void
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'fork') return new Promise((resolve) => { finish = resolve })
    return originalRequest(command, ...args)
  }
  const forking = useAppStore.getState().forkFrom('message-1')
  await tick()
  await useAppStore.getState().selectSession(session('B.jsonl'))
  rekey({ from: 'A.jsonl', to: 'fork.jsonl' })
  finish({ sessionFile: 'fork.jsonl', text: 'fork prompt', cancelled: false })
  await forking
  assert.equal(useAppStore.getState().activeSessionFile, 'B.jsonl')
  assert.ok(useAppStore.getState().threads['A.jsonl'])
  assert.ok(useAppStore.getState().threads['fork.jsonl'])
  assert.equal(calls.find(({ command }) => command === 'set_session_name')?.key, 'fork.jsonl')
  assert.equal(useAppStore.getState().composerInsert, undefined)
})

for (const operation of ['fork', 'clone'] as const) {
  test(`${operation} restores the new branch transcript after context compaction`, async () => {
    const source = `${operation}-compacted-source.jsonl`
    const target = `${operation}-compacted-target.jsonl`
    const history: SessionHydrationResult['messages'] = [
      { role: 'user', content: 'Older original prompt', timestamp: 1 },
      { role: 'assistant', content: 'Older original answer', timestamp: 2 },
      { role: 'user', content: 'Prompt at the fork point', timestamp: 3 }
    ]
    let finishTargetRead!: (value: SessionHydrationResult) => void
    const startedTargetRead = Promise.withResolvers<void>()
    bridge.sessions.hydrate = async (file) => {
      if (file === source) return { messages: history, historyTruncated: false }
      assert.equal(file, target)
      startedTargetRead.resolve()
      return new Promise((resolve) => { finishTargetRead = resolve })
    }
    await useAppStore.getState().selectSession(session(source))
    const parent = useAppStore.getState().items
    bridge.runtime.request = async (command, ...args) => {
      if (command === operation) {
        rekey({ from: source, to: target })
        return { sessionFile: target, cancelled: false, text: 'Prompt at the fork point' }
      }
      if (command === 'get_messages') {
        return { messages: [{ role: 'compactionSummary', summary: 'Only model context' }] }
      }
      return originalRequest(command, ...args)
    }

    const open = operation === 'fork'
      ? useAppStore.getState().forkFrom('fork-point')
      : useAppStore.getState().duplicateSession()
    await Promise.race([startedTargetRead.promise, open])
    assert.equal(typeof finishTargetRead, 'function', 'the new JSONL supplies the transcript')
    assert.equal(useAppStore.getState().items.length, 0, 'source items must not appear in the new branch')
    emit({
      ownerId: target,
      event: { type: 'message_start', message: { role: 'user', content: 'Live prompt', timestamp: 4 } }
    })
    const saved = operation === 'fork' ? history.slice(0, 2) : history
    finishTargetRead({ messages: saved, historyTruncated: true })
    await open

    const state = useAppStore.getState()
    assert.equal(state.activeSessionFile, target)
    assert.equal(state.historyTruncated, true)
    assert.equal(lastAssistantText(state.items), 'Older original answer')
    assert.deepEqual(state.items.flatMap(item => item.kind === 'user' ? [item.text] : []), [
      'Older original prompt',
      ...(operation === 'clone' ? ['Prompt at the fork point'] : []),
      'Live prompt'
    ])
    assert.deepEqual(state.threads[source]?.items, parent)
  })
}

test('an unpersisted fork restores shell output from before the first prompt', async () => {
  const source = 'fork-shell-source.jsonl'
  const target = 'fork-shell-target.jsonl'
  await useAppStore.getState().selectSession(session(source))
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'fork') {
      rekey({ from: source, to: target })
      return { sessionFile: target, cancelled: false, text: 'First prompt' }
    }
    if (command === 'get_messages' && args[3] === target) {
      return { messages: [{ role: 'bashExecution', command: 'echo fixture', output: 'fixture', timestamp: 1 }] }
    }
    return originalRequest(command, ...args)
  }

  await useAppStore.getState().forkFrom('first-prompt')
  const state = useAppStore.getState()
  assert.equal(state.activeSessionFile, target)
  assert.equal(state.items.length, 1)
  assert.equal(state.items[0]?.kind === 'bash' && state.items[0].output, 'fixture')
  assert.equal(state.drafts[target]?.text, 'First prompt')
})

test('a fork from a message returns its prompt and pictures to the new branch', async () => {
  const owner = 'fork-message-source.jsonl'
  const target = 'fork-message-target.jsonl'
  await useAppStore.getState().selectSession(session(owner))
  const image = { data: 'aGVsbG8=', mimeType: 'image/png' }
  const item: UserItem = {
    id: 'fork-message-user',
    kind: 'user',
    text: 'Fix this',
    images: [image],
    timestamp: 5,
    order: 1
  }
  const thread = useAppStore.getState().threads[owner]
  useAppStore.setState({
    items: [item],
    threads: { ...useAppStore.getState().threads, [owner]: { ...thread, items: [item] } }
  })
  // A live prompt has no persisted entry id; the saved branch supplies it.
  bridge.sessions.hydrate = async (file) => ({
    messages: file === owner
      ? [{ role: 'user', content: 'Fix this', timestamp: 5, entryId: 'fork-entry' }]
      : [],
    historyTruncated: false
  })
  let forkedFrom: unknown
  bridge.runtime.request = async (command, payload, timeout, trace, key) => {
    if (command === 'fork') {
      forkedFrom = payload?.entryId
      rekey({ from: owner, to: target })
      return { sessionFile: target, text: 'Fix this', cancelled: false }
    }
    return originalRequest(command, payload, timeout, trace, key)
  }

  assert.equal(await useAppStore.getState().forkFromMessage(item), true)
  assert.equal(forkedFrom, 'fork-entry')
  const state = useAppStore.getState()
  assert.equal(state.activeSessionFile, target)
  assert.equal(state.drafts[target]?.text, 'Fix this')
  assert.equal(state.drafts[target]?.images.length, 1)
  assert.equal(state.drafts[target]?.images[0]?.data, image.data)
})

test('a fork after an answer anchors before the next prompt and leaves the box empty', async () => {
  const owner = 'fork-answer-source.jsonl'
  const target = 'fork-answer-target.jsonl'
  await useAppStore.getState().selectSession(session(owner))
  const nextPrompt: UserItem = {
    id: 'next-prompt',
    kind: 'user',
    text: 'Try another angle',
    images: [],
    entryId: 'next-entry',
    timestamp: 3,
    order: 3
  }
  let forkedFrom: unknown
  bridge.runtime.request = async (command, payload, timeout, trace, key) => {
    if (command === 'fork') {
      forkedFrom = payload?.entryId
      rekey({ from: owner, to: target })
      return { sessionFile: target, text: 'Try another angle', cancelled: false }
    }
    return originalRequest(command, payload, timeout, trace, key)
  }

  assert.equal(await useAppStore.getState().forkAfterAnswer(nextPrompt), true)
  assert.equal(forkedFrom, 'next-entry', 'the fork lands before the prompt that followed the answer')
  const state = useAppStore.getState()
  assert.equal(state.activeSessionFile, target)
  assert.equal(state.drafts[target]?.text ?? '', '', 'the box starts empty')
  assert.equal(state.composerInsert, undefined)
})

test('a fork after the last answer clones the conversation as a branch', async () => {
  const owner = 'fork-last-source.jsonl'
  const target = 'fork-last-target.jsonl'
  await useAppStore.getState().selectSession(session(owner))
  useAppStore.setState({ sessions: [session(owner)] })
  let renamed: unknown
  bridge.runtime.request = async (command, payload, timeout, trace, key) => {
    if (command === 'clone') {
      rekey({ from: owner, to: target })
      return { sessionFile: target, cancelled: false }
    }
    if (command === 'set_session_name') {
      renamed = payload?.name
      return {}
    }
    return originalRequest(command, payload, timeout, trace, key)
  }

  assert.equal(await useAppStore.getState().forkAfterAnswer(undefined), true)
  assert.match(String(renamed), /· branch$/)
  const state = useAppStore.getState()
  assert.equal(state.activeSessionFile, target)
  assert.equal(state.drafts[target]?.text ?? '', '')
})

test('the sidebar forks a conversation at its latest state, even when it is not on screen', async () => {
  const other = 'sidebar-other.jsonl'
  const row = 'sidebar-row.jsonl'
  const target = 'sidebar-row-fork.jsonl'
  await useAppStore.getState().selectSession(session(other))
  useAppStore.setState({ sessions: [session(other), session(row)] })
  let cloned = false
  let renamed: unknown
  bridge.runtime.request = async (command, payload, timeout, trace, key) => {
    if (command === 'clone') {
      cloned = true
      rekey({ from: row, to: target })
      return { sessionFile: target, cancelled: false }
    }
    if (command === 'set_session_name') {
      renamed = payload?.name
      return {}
    }
    return originalRequest(command, payload, timeout, trace, key)
  }

  assert.equal(await useAppStore.getState().forkSessionFrom(session(row)), true)
  assert.equal(cloned, true, 'the sidebar fork clones the whole conversation at its leaf')
  assert.match(String(renamed), /· branch$/)
  const state = useAppStore.getState()
  assert.equal(state.activeSessionFile, target)
  assert.equal(state.drafts[target]?.text ?? '', '', 'nothing is sent back to the box')
})

test('session export reports a saved file and a viewer failure separately from cancellation', async (t) => {
  const owner = 'export-viewer-failure.jsonl'
  await useAppStore.getState().selectSession(session(owner))
  await tick()
  const thread = useAppStore.getState().threads[owner]
  const items: ThreadItem[] = [
    { id: 'export-viewer-user', kind: 'user', text: 'Export this conversation', images: [], timestamp: 1, order: 1 }
  ]
  useAppStore.setState({
    items,
    threads: { ...useAppStore.getState().threads, [owner]: { ...thread, items } }
  })
  useAppStore.getState().clearToast()
  t.mock.method(bridge.sessions, 'exportHtml', async () => {
    assert.equal(useAppStore.getState().toast?.text, 'Exporting…')
    return { cancelled: true }
  })
  await useAppStore.getState().exportSession()
  assert.equal(useAppStore.getState().toast, undefined)

  t.mock.method(bridge.sessions, 'exportHtml', async (key): Promise<SessionExportResult> => {
    assert.equal(key, owner)
    return { cancelled: false, path: 'C:/exports/conversation.html', openError: 'No associated HTML viewer' }
  })
  await useAppStore.getState().exportSession()
  assert.equal(
    useAppStore.getState().toast?.text,
    'Exported conversation.html. Could not open the exported file: No associated HTML viewer'
  )
  assert.equal(useAppStore.getState().toast?.level, 'warning')
  assert.equal(useAppStore.getState().toast?.openPath, 'C:/exports/conversation.html')
})

test('a saved HTML export keeps the destination for the toast action', async (t) => {
  const owner = 'export-success.jsonl'
  await useAppStore.getState().selectSession(session(owner))
  await tick()
  const thread = useAppStore.getState().threads[owner]
  const items: ThreadItem[] = [
    { id: 'export-success-user', kind: 'user', text: 'Export this conversation', images: [], timestamp: 1, order: 1 }
  ]
  useAppStore.setState({
    items,
    threads: { ...useAppStore.getState().threads, [owner]: { ...thread, items } }
  })
  useAppStore.getState().clearToast()
  t.mock.method(bridge.sessions, 'exportHtml', async (key): Promise<SessionExportResult> => {
    assert.equal(key, owner)
    return { cancelled: false, path: 'C:/exports/conversation.html' }
  })
  await useAppStore.getState().exportSession()
  assert.equal(useAppStore.getState().toast?.text, 'Exported conversation.html')
  assert.equal(useAppStore.getState().toast?.level, 'info')
  assert.equal(useAppStore.getState().toast?.openPath, 'C:/exports/conversation.html')
})

test('exporting Markdown labels partial history without starting Pi', async () => {
  await useAppStore.getState().newChat()
  const owner = useAppStore.getState().draftId!
  const thread = useAppStore.getState().threads[owner]
  const items: ThreadItem[] = [
    { id: 'export-user', kind: 'user', text: 'Write it down', images: [], timestamp: 1, order: 1 },
    {
      id: 'export-reply',
      kind: 'assistant',
      streaming: false,
      timestamp: 2,
      order: 2,
      blocks: [{ type: 'text', text: '## Already Markdown\n\n```sh\nnpm test\n```' }]
    }
  ]
  useAppStore.setState({
    threads: { ...useAppStore.getState().threads, [owner]: { ...thread, items, historyTruncated: true } }
  })
  const ensuresBefore = ensureCalls.length

  await useAppStore.getState().exportSessionMarkdown()

  assert.equal(ensureCalls.length, ensuresBefore, 'exporting Markdown started Pi')
  assert.equal(exportMarkdownCalls.length, 1)
  const [call] = exportMarkdownCalls
  assert.equal(call.owner, owner)
  assert.match(call.markdown, /^# /)
  assert.match(call.markdown, /\n> This export includes the loaded conversation history\. Earlier messages may be missing\.\n\n## You/)
  assert.match(call.markdown, /## You\n\nWrite it down/)
  assert.match(call.markdown, /## Pi\n\n## Already Markdown/)
  assert.match(call.markdown, /```sh\nnpm test\n```/)
  assert.equal(useAppStore.getState().toast?.text, 'Exported pi-session.md')
  assert.equal(useAppStore.getState().toast?.level, 'info')
  assert.equal(useAppStore.getState().toast?.openPath, 'C:/exports/pi-session.md')
})

test('an empty conversation is not exported as Markdown', async () => {
  await useAppStore.getState().newChat()
  await useAppStore.getState().exportSessionMarkdown()
  assert.equal(exportMarkdownCalls.length, 0)
  assert.equal(useAppStore.getState().toast?.text, 'There is nothing to export yet')
  assert.equal(useAppStore.getState().toast?.level, 'warning')
})

test('editing a repeated live prompt uses the matching saved entry instead of an older branch', async () => {
  const ownerId = 'edit-repeated-prompt.jsonl'
  await useAppStore.getState().selectSession(session(ownerId))
  emit({ ownerId, event: {
    type: 'message_start', message: { role: 'user', content: 'Same prompt', timestamp: 200 }
  } })
  emit({ ownerId, event: { type: 'agent_settled', aborted: false } })
  const prompt = useAppStore.getState().items.find(item => item.kind === 'user')
  assert.ok(prompt)
  let ambiguous = true
  bridge.sessions.hydrate = async () => ({
    historyTruncated: false,
    messages: [
      { role: 'user', content: 'Same prompt', timestamp: 100, entryId: 'older' },
      { role: 'user', content: 'Same prompt', timestamp: 200, entryId: 'chosen' },
      ...(ambiguous ? [{ role: 'user', content: 'Same prompt', timestamp: 200, entryId: 'ambiguous' }] : [])
    ]
  })
  const prompts: (string | undefined)[] = []
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'get_commands') return { commands: [{ name: 'desktop-rewind', source: 'extension' }] }
    if (command === 'prompt') {
      const message = args[0]?.message as string | undefined
      prompts.push(message)
      if (message?.startsWith('/desktop-rewind')) return { disposition: 'handled' }
    }
    return originalRequest(command, ...args)
  }

  await useAppStore.getState().editMessageFrom(prompt)
  assert.deepEqual(prompts, [], 'identical text and timestamps are ambiguous')
  ambiguous = false
  await useAppStore.getState().editMessageFrom(prompt)
  // A turn with no answer is re-run in the conversation it belongs to: the
  // rewind, then the edited prompt itself, on the same session.
  assert.deepEqual(prompts, ['/desktop-rewind chosen', 'Same prompt'])
  assert.equal(useAppStore.getState().drafts[ownerId]?.text ?? '', '')
})

test('rewinding a compacted conversation keeps the saved transcript before the edited entry', async () => {
  const ownerId = 'edit-compacted.jsonl'
  const history: SessionHydrationResult = {
    messages: [
      { role: 'user', content: 'Original question', timestamp: 1, entryId: 'first' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'earlier-read', name: 'read', arguments: { path: 'notes.md' } }], timestamp: 2 },
      { role: 'toolResult', toolCallId: 'earlier-read', toolName: 'read', content: 'Original tool output', timestamp: 3 },
      { role: 'assistant', content: 'Original answer', timestamp: 4 },
      { role: 'user', content: 'Revise this question', timestamp: 5, entryId: 'edit-me' },
      { role: 'assistant', content: 'Abandoned answer', timestamp: 6 }
    ],
    historyTruncated: true
  }
  bridge.sessions.hydrate = async () => history
  await useAppStore.getState().selectSession(session(ownerId))
  const before = useAppStore.getState().items
  const editIndex = before.findIndex(item => item.kind === 'user' && item.entryId === 'edit-me')
  assert.ok(editIndex > 0)
  const target = before[editIndex]
  assert.ok(target.kind === 'user')

  bridge.runtime.request = async (command, ...args) => {
    if (command === 'get_commands') return { commands: [{ name: 'desktop-rewind', source: 'extension' }] }
    if (command === 'prompt') {
      assert.equal(args[0]?.message, '/desktop-rewind edit-me')
      return { disposition: 'handled' }
    }
    if (command === 'get_messages') return { messages: [{ role: 'compactionSummary', summary: 'Compressed model context' }] }
    return originalRequest(command, ...args)
  }

  await useAppStore.getState().editMessageFrom(target)
  const state = useAppStore.getState()
  assert.deepEqual(state.items.map(item => item.kind), before.slice(0, editIndex).map(item => item.kind))
  assert.ok(state.items.some(item => item.kind === 'tool' && item.result === 'Original tool output'))
  assert.equal(lastAssistantText(state.items), 'Original answer')
  assert.equal(state.historyTruncated, true)
  assert.equal(state.drafts[ownerId]?.text, 'Revise this question')
})

test('editing a dead turn re-runs it in its own conversation, never in a new one', async () => {
  const first = 'dead-edit-first.jsonl'
  const second = 'dead-edit-second.jsonl'
  bridge.sessions.hydrate = async () => ({
    messages: [{ role: 'user', content: 'Original prompt', timestamp: 100, entryId: 'original' }],
    historyTruncated: false
  })
  const prompts: (string | undefined)[] = []
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'get_commands') return {
      commands: [{ name: 'desktop-rewind', source: 'extension' }]
    }
    if (command === 'prompt') {
      const message = args[0]?.message as string | undefined
      prompts.push(message)
      if (message?.startsWith('/desktop-rewind')) return { disposition: 'handled' }
    }
    return originalRequest(command, ...args)
  }

  for (const owner of [first, second]) {
    await useAppStore.getState().selectSession(session(owner))
    const before = prompts.length
    await useAppStore.getState().editMessageFrom('original', 'Original prompt')
    assert.equal(useAppStore.getState().activeSessionFile, owner, 'the edit moved the conversation to another session')
    assert.equal(useAppStore.getState().rewindUndo, undefined, 'a turn with no answer is re-run, not recalled')
    assert.deepEqual(
      prompts.slice(before),
      ['/desktop-rewind original', 'Original prompt'],
      'the edited prompt did not run again on the session it came from'
    )
  }
})

test('cancelling a queued undo keeps the edit available for retry', async () => {
  const ownerId = 'undo-edit-cancelled.jsonl'
  let hydrations = 0
  bridge.sessions.hydrate = async () => {
    hydrations += 1
    return {
      messages: [
        { role: 'user', content: 'Original prompt', timestamp: 100, entryId: 'original' },
        { role: 'assistant', content: 'Original reply', timestamp: 200 }
      ],
      historyTruncated: false
    }
  }
  let undoResponse: { disposition: string; cancelled?: boolean } = { disposition: 'handled', cancelled: true }
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'get_commands') return {
      commands: [{ name: 'desktop-rewind', source: 'extension' }, { name: 'desktop-undo-rewind', source: 'extension' }]
    }
    if (command !== 'prompt') return originalRequest(command, ...args)
    return args[0]?.message === '/desktop-undo-rewind' ? undoResponse : { disposition: 'handled' }
  }
  await useAppStore.getState().selectSession(session(ownerId))
  await useAppStore.getState().editMessageFrom('original', 'Original prompt')
  const edited = useAppStore.getState()
  hydrations = 0

  await useAppStore.getState().undoRewind()
  const cancelled = useAppStore.getState()
  assert.equal(cancelled.rewindUndo, true)
  assert.equal(cancelled.items, edited.items)
  assert.equal(cancelled.drafts[ownerId], edited.drafts[ownerId])
  assert.equal(cancelled.toast?.level, 'warning')
  assert.equal(hydrations, 0)

  undoResponse = { disposition: 'started' }
  await useAppStore.getState().undoRewind()
  assert.equal(useAppStore.getState().rewindUndo, true)
  assert.equal(useAppStore.getState().toast?.level, 'error')
  assert.equal(hydrations, 0)

  undoResponse = { disposition: 'handled' }
  await useAppStore.getState().undoRewind()
  assert.equal(useAppStore.getState().rewindUndo, undefined)
  assert.equal(lastAssistantText(useAppStore.getState().items), 'Original reply')
})

test('a rejected rewind keeps the transcript and composer even if Pi acknowledges the command', async () => {
  const ownerId = 'edit-stale-branch.jsonl'
  bridge.sessions.hydrate = async () => ({
    messages: [{ role: 'user', content: 'Old branch prompt', timestamp: 100, entryId: 'old' }],
    historyTruncated: false
  })
  await useAppStore.getState().selectSession(session(ownerId))
  useAppStore.getState().insertIntoComposer('Current draft', 'replace')
  const prompt = useAppStore.getState().items.find(item => item.kind === 'user')
  assert.ok(prompt)

  bridge.runtime.request = async (command, ...args) => {
    if (command === 'get_commands') return { commands: [{ name: 'desktop-rewind', source: 'extension' }] }
    if (command === 'prompt') {
      assert.equal(args[0]?.message, '/desktop-rewind old')
      emit({ ownerId, event: {
        type: 'extension_error',
        extensionPath: 'command:desktop-rewind',
        event: 'command',
        error: 'This message is no longer on the active branch'
      } })
      return { disposition: 'handled' }
    }
    return originalRequest(command, ...args)
  }

  await useAppStore.getState().editMessageFrom(prompt)
  const state = useAppStore.getState()
  assert.equal(state.drafts[ownerId]?.text, 'Current draft')
  assert.ok(state.items.some(item => item.id === prompt.id))
  assert.equal(state.error, 'This message is no longer on the active branch')
  assert.ok(!calls.some(({ command }) => command === 'get_messages'))
})

test('sending an edited prompt rewinds the branch and sends the new text on it', async () => {
  // What the transcript's in-place editor does on Send: edit and send is one
  // action, on the session the prompt belongs to. The prompt does not wait in
  // the composer, and there is no undo — the branch moved on with the send.
  const ownerId = 'inline-edit-send.jsonl'
  bridge.sessions.hydrate = async () => ({
    messages: [
      { role: 'user', content: 'Original prompt', timestamp: 100, entryId: 'original' },
      { role: 'assistant', content: 'Original reply', timestamp: 200 }
    ],
    historyTruncated: false
  })
  const prompts: (string | undefined)[] = []
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'get_commands') return { commands: [{ name: 'desktop-rewind', source: 'extension' }] }
    if (command === 'prompt') {
      const message = args[0]?.message as string | undefined
      prompts.push(message)
      if (message?.startsWith('/desktop-rewind')) return { disposition: 'handled' }
    }
    return originalRequest(command, ...args)
  }
  await useAppStore.getState().selectSession(session(ownerId))
  const item = useAppStore.getState().items.find(
    (entry): entry is UserItem => entry.kind === 'user'
  )
  assert.ok(item)

  const sent = await useAppStore.getState().submitMessageEdit(item, 'Edited prompt')
  assert.equal(sent, true)
  assert.deepEqual(prompts, ['/desktop-rewind original', 'Edited prompt'])
  const state = useAppStore.getState()
  assert.equal(state.drafts[ownerId]?.text ?? '', '', 'the edited text is sent, not recalled into the composer')
  assert.equal(state.rewindUndo, undefined, 'a sent edit cannot be taken back; the branch moved on')
})

test('an empty edit is refused before the branch moves', async () => {
  const ownerId = 'inline-edit-empty.jsonl'
  bridge.sessions.hydrate = async () => ({
    messages: [{ role: 'user', content: 'Original prompt', timestamp: 100, entryId: 'original' }],
    historyTruncated: false
  })
  let prompts = 0
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'get_commands') return { commands: [{ name: 'desktop-rewind', source: 'extension' }] }
    if (command === 'prompt') prompts += 1
    return originalRequest(command, ...args)
  }
  await useAppStore.getState().selectSession(session(ownerId))
  const item = useAppStore.getState().items.find(
    (entry): entry is UserItem => entry.kind === 'user'
  )
  assert.ok(item)
  assert.equal(await useAppStore.getState().submitMessageEdit(item, '   '), false)
  assert.equal(prompts, 0, 'nothing may be rewound for an edit that will not be sent')
})

test('a failed edit send leaves the text in the composer instead of dropping it', async () => {
  const ownerId = 'inline-edit-failure.jsonl'
  bridge.sessions.hydrate = async () => ({
    messages: [{ role: 'user', content: 'Original prompt', timestamp: 100, entryId: 'original' }],
    historyTruncated: false
  })
  bridge.runtime.request = async (command, payload, ...rest) => {
    if (command === 'get_commands') return { commands: [{ name: 'desktop-rewind', source: 'extension' }] }
    if (command === 'prompt' && String(payload?.message ?? '').startsWith('/desktop-rewind')) {
      return { disposition: 'handled' }
    }
    if (command === 'prompt' && payload?.message === 'Edited prompt') throw new Error('Pi is not running')
    return originalRequest(command, payload, ...rest)
  }
  await useAppStore.getState().selectSession(session(ownerId))
  const item = useAppStore.getState().items.find(
    (entry): entry is UserItem => entry.kind === 'user'
  )
  assert.ok(item)

  assert.equal(await useAppStore.getState().submitMessageEdit(item, 'Edited prompt'), false)
  const state = useAppStore.getState()
  assert.equal(state.drafts[ownerId]?.text, 'Edited prompt', 'the reader keeps the text they edited')
  assert.equal(state.rewindUndo, undefined)
})

test('an explicitly stopped worker settles without sending reads to a dead runtime', async () => {
  await useAppStore.getState().selectSession(session('A.jsonl'))
  emit({ ownerId: 'A.jsonl', event: { type: 'agent_start' } })
  await useAppStore.getState().selectSession(session('B.jsonl'))
  calls.length = 0
  emit({ ownerId: 'A.jsonl', event: { type: 'agent_settled', aborted: true, runtimeStopped: true } })
  await tick()
  assert.equal(calls.length, 0)
  assert.equal(useAppStore.getState().threads['A.jsonl'].isStreaming, false)
  assert.equal(useAppStore.getState().threads['A.jsonl'].run.outcome, 'aborted')
  assert.equal(useAppStore.getState().activeSessionFile, 'B.jsonl')
})

test('replacing an unpersisted file follows its in-flight updates without leaving a ghost thread', async () => {
  await useAppStore.getState().selectSession(session('unpersisted.jsonl'))
  let finish!: (value: unknown) => void
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'prompt') return new Promise(resolve => { finish = resolve })
    return originalRequest(command, ...args)
  }
  const sending = useAppStore.getState().send('same conversation', [])
  await tick()
  rekey({ from: 'unpersisted.jsonl', to: 'replacement.jsonl', replace: true })
  finish({ disposition: 'handled' })
  await sending
  assert.equal(useAppStore.getState().activeSessionFile, 'replacement.jsonl')
  assert.equal(useAppStore.getState().threads['unpersisted.jsonl'], undefined)
  assert.equal(useAppStore.getState().threads['replacement.jsonl'].run.phase, 'idle')
})

test('a new chat while the conversation list is being read keeps the fresh list', async () => {
  // The list describes the project, not the conversation on screen, so a
  // view-only change must not throw it away. This is the bug that made two
  // conversations created in quick succession both vanish from the sidebar:
  // a settle started the read, the reader asked for the next conversation,
  // and the refreshed list was dropped.
  let release!: () => void
  const reading = new Promise<void>((resolve) => {
    release = resolve
  })
  bridge.sessions.list = async () => {
    await reading
    return [session('A.jsonl')]
  }
  const refreshing = useAppStore.getState().refreshSessions()
  await useAppStore.getState().newChat()
  release()
  await refreshing
  await tick()
  assert.deepEqual(
    useAppStore.getState().sessions.map((entry) => entry.file),
    ['A.jsonl'],
    'the refreshed list must survive a new chat'
  )
  assert.ok(useAppStore.getState().draftId?.startsWith('draft:'), 'the new chat still owns the screen')
})

test('a project switch while the conversation list is being read discards it', async () => {
  // The other half of the same rule: a read that started in one project must
  // not land in another. The first read is held; the switch's own read
  // returns the new project's conversations.
  let release!: () => void
  const reading = new Promise<void>((resolve) => {
    release = resolve
  })
  let calls = 0
  bridge.sessions.list = async () => {
    calls += 1
    if (calls === 1) {
      await reading
      return [session('OLD.jsonl')]
    }
    return [session('NEW.jsonl')]
  }
  const refreshing = useAppStore.getState().refreshSessions()
  // Not awaited yet: its own refresh waits on the same read this test holds.
  const switching = useAppStore.getState().openWorkspace(undefined, undefined, 'project-switch')
  release()
  await Promise.all([refreshing, switching])
  await tick()
  assert.deepEqual(
    useAppStore.getState().sessions.map((entry) => entry.file),
    ['NEW.jsonl'],
    'the stale list must not paint over the project the switch opened'
  )
})

for (const fails of [false, true]) {
  test(`selecting another project's conversation discards a stale Git ${fails ? 'failure' : 'result'}`, async () => {
    const a = { id: 'project-a', path: 'C:/review-a', name: 'A', lastOpenedAt: 1 }
    const b = { id: 'project-b', path: 'C:/review-b', name: 'B', lastOpenedAt: 1 }
    useAppStore.setState({
      workspace: a,
      settings: { ...initial.settings, workspaces: [a, b], activeWorkspaceId: a.id }
    })
    let resolveOld!: (value: { isRepo: boolean; branch: string }) => void
    let rejectOld!: (error: Error) => void
    const oldRead = new Promise<{ isRepo: boolean; branch: string }>((resolve, reject) => {
      resolveOld = resolve
      rejectOld = reject
    })
    let reads = 0
    bridge.git.status = async () => ++reads === 1 ? oldRead : { isRepo: true, branch: 'branch-B' }
    const refreshing = useAppStore.getState().refreshGit()
    await useAppStore.getState().selectSession({ ...session('B.jsonl'), cwd: b.path })
    await tick()
    assert.equal(useAppStore.getState().git?.branch, 'branch-B')
    if (fails) rejectOld(new Error('The old project is unavailable'))
    else resolveOld({ isRepo: true, branch: 'branch-A' })
    await refreshing
    assert.equal(useAppStore.getState().workspace?.path, b.path)
    assert.equal(useAppStore.getState().git?.branch, 'branch-B')
  })
}

test('a conversation switch within the same project keeps an in-flight Git result', async () => {
  const workspace = { id: 'project-a', path: 'C:/review-a', name: 'A', lastOpenedAt: 1 }
  useAppStore.setState({
    workspace,
    settings: { ...initial.settings, workspaces: [workspace], activeWorkspaceId: workspace.id }
  })
  let resolve!: (value: { isRepo: boolean; branch: string }) => void
  bridge.git.status = () => new Promise((finish) => { resolve = finish })
  const refreshing = useAppStore.getState().refreshGit()
  await useAppStore.getState().selectSession({ ...session('A.jsonl'), cwd: 'c:\\review-a\\' })
  resolve({ isRepo: true, branch: 'branch-A' })
  await refreshing
  assert.equal(useAppStore.getState().git?.branch, 'branch-A')
})

test('coalesced drainPending flushes multi-session batches in one atomic store dispatch', async () => {
  const frames: (() => void)[] = []
  Object.assign(globalThis, {
    requestAnimationFrame: (callback: () => void) => { frames.push(callback); return frames.length },
    cancelAnimationFrame: () => {}
  })

  // Select active session A
  await useAppStore.getState().selectSession(session('A.jsonl'))
  emit({ ownerId: 'A.jsonl', event: { type: 'agent_start' } })

  // Background session B is auto-initialized and starts
  emit({ ownerId: 'B.jsonl', event: { type: 'agent_start' } })

  // Queue message events for active session A
  emit({ ownerId: 'A.jsonl', event: { type: 'message_start', message: { role: 'assistant', content: [] } } })
  emit({ ownerId: 'A.jsonl', event: {
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hello from A' }
  } })

  // Queue message events for background session B
  emit({ ownerId: 'B.jsonl', event: { type: 'message_start', message: { role: 'assistant', content: [] } } })
  emit({ ownerId: 'B.jsonl', event: {
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hello from B' }
  } })

  // Each first delta painted at once, in its own dispatch, when it flipped that
  // run into `generating`; the frame under test reduces what follows it.
  assert.equal(lastAssistantText(useAppStore.getState().threads['A.jsonl'].items), 'Hello from A')
  assert.equal(lastAssistantText(useAppStore.getState().threads['B.jsonl'].items), 'Hello from B')
  emit({ ownerId: 'A.jsonl', event: {
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' + more from A' }
  } })
  emit({ ownerId: 'B.jsonl', event: {
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' + more from B' }
  } })

  // Now both batches are queued in pending.
  // Count how many store state notifications fire during the rAF flush.
  let updateCount = 0
  const unsubscribe = useAppStore.subscribe(() => {
    updateCount += 1
  })

  frames.forEach((frame) => frame())
  unsubscribe()

  // Must update store exactly once atomically, coalescing all session batches
  assert.equal(updateCount, 1, 'all session batches must be flushed in a single atomic Zustand update')

  // Active session view has A's items
  const activeItems = useAppStore.getState().items
  assert.ok(activeItems.length > 0)
  assert.equal(useAppStore.getState().threads['A.jsonl'].items.length, activeItems.length)

  // Background session B has B's items stored in its thread
  const bItems = useAppStore.getState().threads['B.jsonl'].items
  assert.ok(bItems.length > 0)

  // Active view does not contain B's items
  assert.notEqual(activeItems, bItems)
})

test('events for unvisited background sessions establish thread shell with running and unread status', async () => {
  assert.equal(useAppStore.getState().threads['background-task.jsonl'], undefined)

  // Incoming event for unvisited session initializes shell and sets streaming
  emit({ ownerId: 'background-task.jsonl', event: { type: 'agent_start' } })
  const thread = useAppStore.getState().threads['background-task.jsonl']
  assert.ok(thread, 'thread shell must be created')
  assert.equal(thread.isStreaming, true, 'background session must reflect running state')

  // When settled in background, unread notice is set
  emit({ ownerId: 'background-task.jsonl', event: { type: 'agent_settled', aborted: false } })
  const settledThread = useAppStore.getState().threads['background-task.jsonl']
  assert.equal(settledThread.isStreaming, false)
  assert.equal(settledThread.notice, 'unread', 'background session must acquire unread notice')
  assert.equal(
    useAppStore.getState().sessionNotices['background-task.jsonl'],
    'unread',
    'the unread mark must survive the thread for the next run'
  )

  // A restart loses the live thread; the persisted mark is what the sidebar
  // falls back to until the reader opens the conversation.
  useAppStore.setState((state) => {
    const threads = { ...state.threads }
    delete threads['background-task.jsonl']
    return { threads }
  })
  assert.equal(
    useAppStore.getState().sessionNotices['background-task.jsonl'],
    'unread',
    'the persisted mark must outlive the in-memory thread'
  )
  await useAppStore.getState().selectSession(session('background-task.jsonl'))
  assert.equal(
    useAppStore.getState().sessionNotices['background-task.jsonl'],
    undefined,
    'opening the conversation clears the persisted mark'
  )
})

test('unpinning from an old view preserves pins from a different window', async (t) => {
  const directory = 'C:/tmp'
  const fileName = `settings-pin-view-${process.pid}.json`
  mkdirSync(directory, { recursive: true })
  const local = new SettingsStore(fileName)
  try {
    const first = 'C:/sessions/first.jsonl'
    const other = 'C:/sessions/other.jsonl'
    useAppStore.setState({ settings: local.patch({ pinnedSessions: [first] }) })
    new SettingsStore(fileName).patch({ pinnedSessions: [first, other] })
    assert.deepEqual(local.get().pinnedSessions, [first, other])
    t.mock.method(bridge.settings, 'patch', async (patch: Partial<AppSettings>, baseline?: SettingsPatchBaseline) =>
      local.patch(patch, baseline)
    )

    await useAppStore.getState().togglePin(first)

    assert.deepEqual(useAppStore.getState().settings.pinnedSessions, [other])
    assert.deepEqual(new SettingsStore(fileName).get().pinnedSessions, [other])
    useAppStore.getState().clearToast()
  } finally {
    rmSync(path.join(directory, fileName), { force: true })
  }
})

test('deleted sessions are not resurrected by late background events', async () => {
  await useAppStore.getState().selectSession(session('deleted-session.jsonl'))
  assert.ok(useAppStore.getState().threads['deleted-session.jsonl'])

  // Delete session
  await useAppStore.getState().deleteSession('deleted-session.jsonl')
  assert.equal(useAppStore.getState().threads['deleted-session.jsonl'], undefined)

  // Late events from terminating child process arrive
  emit({ ownerId: 'deleted-session.jsonl', event: { type: 'agent_start' } })
  emit({ ownerId: 'deleted-session.jsonl', event: { type: 'agent_settled', aborted: true } })

  // Thread must remain deleted and not resurrected
  assert.equal(useAppStore.getState().threads['deleted-session.jsonl'], undefined, 'deleted session must not be resurrected')
})

test('high-concurrency streaming across 12+ concurrent sessions merges atomically without dropping deltas or corrupting items', async () => {
  const frames: (() => void)[] = []
  Object.assign(globalThis, {
    requestAnimationFrame: (callback: () => void) => { frames.push(callback); return frames.length },
    cancelAnimationFrame: () => {}
  })

  const sessionCount = 12
  const sessionIds = Array.from({ length: sessionCount }, (_, i) => `concurrent-${i}.jsonl`)

  // Select the first session as active
  await useAppStore.getState().selectSession(session(sessionIds[0]))

  // Start all sessions
  for (const id of sessionIds) {
    emit({ ownerId: id, event: { type: 'agent_start' } })
    emit({ ownerId: id, event: { type: 'message_start', message: { role: 'assistant', content: [] } } })
  }

  // Interleave 20 text deltas across all 12 sessions in round-robin fashion (240 deltas total in one rAF frame)
  const deltasPerSession = 20
  for (let r = 0; r < deltasPerSession; r++) {
    for (let s = 0; s < sessionCount; s++) {
      const delta = `[S${s}#${r}]`
      emit({
        ownerId: sessionIds[s],
        event: {
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta }
        }
      })
    }
  }

  // Count store dispatches during the frame flush
  let updateCount = 0
  const unsubscribe = useAppStore.subscribe(() => {
    updateCount += 1
  })

  // Flush frame
  frames.forEach((frame) => frame())
  frames.length = 0
  unsubscribe()

  // Must update store exactly once atomically for all 12 sessions
  assert.equal(updateCount, 1, 'all 12 concurrent session batches must be flushed in a single atomic Zustand update')

  // Verify active session projection
  const activeItems = useAppStore.getState().items
  assert.ok(activeItems.length > 0)
  assert.equal(useAppStore.getState().threads[sessionIds[0]].items.length, activeItems.length)

  // Verify text content across all 12 sessions
  for (let s = 0; s < sessionCount; s++) {
    const thread = useAppStore.getState().threads[sessionIds[s]]
    assert.ok(thread, `thread ${sessionIds[s]} must exist`)
    const expected = Array.from({ length: deltasPerSession }, (_, r) => `[S${s}#${r}]`).join('')
    const actual = lastAssistantText(thread.items)
    assert.equal(actual, expected, `Session ${sessionIds[s]} text must contain all concatenated deltas without drop or cross-session corruption`)
  }

  // Second frame: send 10 more deltas
  for (let r = deltasPerSession; r < deltasPerSession + 10; r++) {
    for (let s = 0; s < sessionCount; s++) {
      const delta = `[S${s}#${r}]`
      emit({
        ownerId: sessionIds[s],
        event: {
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta }
        }
      })
    }
  }

  let secondUpdateCount = 0
  const unsubscribe2 = useAppStore.subscribe(() => {
    secondUpdateCount += 1
  })
  frames.forEach((frame) => frame())
  frames.length = 0
  unsubscribe2()

  assert.equal(secondUpdateCount, 1, 'second frame must also flush all 12 sessions in a single atomic update')

  for (let s = 0; s < sessionCount; s++) {
    const thread = useAppStore.getState().threads[sessionIds[s]]
    const expected = Array.from({ length: deltasPerSession + 10 }, (_, r) => `[S${s}#${r}]`).join('')
    const actual = lastAssistantText(thread.items)
    assert.equal(actual, expected, `Session ${sessionIds[s]} must preserve full 30-delta text across multiple frames`)
  }

  // Authoritative message_end completion
  for (let s = 0; s < sessionCount; s++) {
    const fullText = Array.from({ length: deltasPerSession + 10 }, (_, r) => `[S${s}#${r}]`).join('')
    emit({
      ownerId: sessionIds[s],
      event: {
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: fullText }] }
      }
    })
  }
})

test('active session projection updates top-level items while inactive background sessions do not pollute active items', async () => {
  const frames: (() => void)[] = []
  Object.assign(globalThis, {
    requestAnimationFrame: (callback: () => void) => { frames.push(callback); return frames.length },
    cancelAnimationFrame: () => {}
  })

  // Select Session A as active
  await useAppStore.getState().selectSession(session('active-proj-A.jsonl'))
  emit({ ownerId: 'active-proj-A.jsonl', event: { type: 'agent_start' } })
  emit({ ownerId: 'active-proj-A.jsonl', event: { type: 'message_start', message: { role: 'assistant', content: [] } } })
  emit({ ownerId: 'active-proj-A.jsonl', event: {
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Active initial text' }
  } })
  frames.forEach((frame) => frame())
  frames.length = 0

  const initialActiveItems = useAppStore.getState().items
  assert.equal(lastAssistantText(initialActiveItems), 'Active initial text')

  // Now, ONLY background sessions B and C receive deltas. Active session A receives NOTHING.
  emit({ ownerId: 'bg-proj-B.jsonl', event: { type: 'agent_start' } })
  emit({ ownerId: 'bg-proj-B.jsonl', event: { type: 'message_start', message: { role: 'assistant', content: [] } } })
  emit({ ownerId: 'bg-proj-B.jsonl', event: {
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Background B delta' }
  } })

  emit({ ownerId: 'bg-proj-C.jsonl', event: { type: 'agent_start' } })
  emit({ ownerId: 'bg-proj-C.jsonl', event: { type: 'message_start', message: { role: 'assistant', content: [] } } })
  emit({ ownerId: 'bg-proj-C.jsonl', event: {
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Background C delta' }
  } })

  // Flush background session batches
  frames.forEach((frame) => frame())
  frames.length = 0

  // Top-level active items must remain strictly untouched (same reference)
  assert.equal(useAppStore.getState().items, initialActiveItems, 'top-level items must not be re-allocated or modified when only background sessions stream')
  assert.equal(lastAssistantText(useAppStore.getState().items), 'Active initial text')

  // Background sessions must have their text updated in state.threads
  assert.equal(lastAssistantText(useAppStore.getState().threads['bg-proj-B.jsonl'].items), 'Background B delta')
  assert.equal(lastAssistantText(useAppStore.getState().threads['bg-proj-C.jsonl'].items), 'Background C delta')

  // Now switch active view from A to B
  await useAppStore.getState().selectSession(session('bg-proj-B.jsonl'))
  assert.equal(lastAssistantText(useAppStore.getState().items), 'Background B delta')

  // Now both A (now background) and B (now active) receive new deltas
  emit({ ownerId: 'active-proj-A.jsonl', event: {
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' + A background update' }
  } })
  emit({ ownerId: 'bg-proj-B.jsonl', event: {
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' + B active update' }
  } })

  frames.forEach((frame) => frame())
  frames.length = 0

  // Top-level active items must now reflect B (the new active view)
  assert.equal(lastAssistantText(useAppStore.getState().items), 'Background B delta + B active update')
  // A's thread holds its update without polluting the active view
  assert.equal(lastAssistantText(useAppStore.getState().threads['active-proj-A.jsonl'].items), 'Active initial text + A background update')
})

test('hiddenFlushTimer flushes queued deltas across multiple sessions when document visibility is hidden and rAF is paused', async () => {
  // Mock document.visibilityState = 'hidden'
  const originalVisibility = (globalThis as any).document?.visibilityState
  Object.defineProperty(globalThis.document, 'visibilityState', {
    value: 'hidden',
    configurable: true,
    writable: true
  })

  // rAF should not be called when window is hidden
  let rafCalled = false
  Object.assign(globalThis, {
    requestAnimationFrame: () => {
      rafCalled = true
      return 1
    },
    cancelAnimationFrame: () => {}
  })

  try {
    await useAppStore.getState().selectSession(session('hidden-active.jsonl'))
    emit({ ownerId: 'hidden-active.jsonl', event: { type: 'agent_start' } })
    emit({ ownerId: 'hidden-bg.jsonl', event: { type: 'agent_start' } })
    emit({ ownerId: 'hidden-active.jsonl', event: { type: 'message_start', message: { role: 'assistant', content: [] } } })
    emit({ ownerId: 'hidden-bg.jsonl', event: { type: 'message_start', message: { role: 'assistant', content: [] } } })

    // The first delta of each block paints at once — the phase transition
    // carries it, not a frame — and only what follows it waits for the timer.
    emit({ ownerId: 'hidden-active.jsonl', event: {
      type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Active hidden delta' }
    } })
    emit({ ownerId: 'hidden-bg.jsonl', event: {
      type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Background hidden delta' }
    } })

    // Verify rAF was not called
    assert.equal(rafCalled, false, 'requestAnimationFrame must not be scheduled when window is hidden')
    assert.equal(
      lastAssistantText(useAppStore.getState().items),
      'Active hidden delta',
      'the first words do not wait for the hidden timer'
    )
    assert.equal(lastAssistantText(useAppStore.getState().threads['hidden-bg.jsonl'].items), 'Background hidden delta')

    // Everything after the first delta queues.
    emit({ ownerId: 'hidden-active.jsonl', event: {
      type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' + second' }
    } })
    emit({ ownerId: 'hidden-bg.jsonl', event: {
      type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' + second' }
    } })
    assert.equal(
      lastAssistantText(useAppStore.getState().items),
      'Active hidden delta',
      'assistant text waits at the first delta until the hidden timer fires'
    )
    assert.equal(
      lastAssistantText(useAppStore.getState().threads['hidden-bg.jsonl'].items),
      'Background hidden delta',
      'background text waits at the first delta until the hidden timer fires'
    )

    // Wait for HIDDEN_EVENT_FLUSH_MS (100ms) to fire
    await new Promise((resolve) => setTimeout(resolve, 140))

    // Now hiddenFlushTimer should have fired and drained pending items atomically
    assert.equal(lastAssistantText(useAppStore.getState().items), 'Active hidden delta + second')
    assert.equal(lastAssistantText(useAppStore.getState().threads['hidden-bg.jsonl'].items), 'Background hidden delta + second')

    // Test early manual drain clearing hiddenFlushTimer
    emit({ ownerId: 'hidden-active.jsonl', event: {
      type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' + second delta' }
    } })
    // Explicit manual drain via tool_execution_start which flushes immediately
    emit({ ownerId: 'hidden-active.jsonl', event: { type: 'tool_execution_start', toolCallId: 't1', toolName: 'test' } })

    // The explicit tool_execution_start triggers immediate flush and cancels hiddenFlushTimer
    assert.ok(lastAssistantText(useAppStore.getState().items).includes('second delta'))
  } finally {
    Object.defineProperty(globalThis.document, 'visibilityState', {
      value: originalVisibility,
      configurable: true,
      writable: true
    })
  }
})

test('visibilitychange from hidden to visible immediately drains pending multi-session deltas without waiting for timer', async () => {
  const originalVisibility = (globalThis as any).document?.visibilityState
  Object.defineProperty(globalThis.document, 'visibilityState', {
    value: 'hidden',
    configurable: true,
    writable: true
  })
  Object.assign(globalThis, {
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {}
  })

  try {
    await useAppStore.getState().selectSession(session('vis-active.jsonl'))
    emit({ ownerId: 'vis-active.jsonl', event: { type: 'agent_start' } })
    emit({ ownerId: 'vis-bg.jsonl', event: { type: 'agent_start' } })
    emit({ ownerId: 'vis-active.jsonl', event: { type: 'message_start', message: { role: 'assistant', content: [] } } })
    emit({ ownerId: 'vis-bg.jsonl', event: { type: 'message_start', message: { role: 'assistant', content: [] } } })

    // The first delta of each block paints at once; the rest queues while hidden.
    emit({ ownerId: 'vis-active.jsonl', event: {
      type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Vis active delta' }
    } })
    emit({ ownerId: 'vis-bg.jsonl', event: {
      type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Vis bg delta' }
    } })
    assert.equal(lastAssistantText(useAppStore.getState().items), 'Vis active delta')
    assert.equal(lastAssistantText(useAppStore.getState().threads['vis-bg.jsonl'].items), 'Vis bg delta')
    emit({ ownerId: 'vis-active.jsonl', event: {
      type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' + more' }
    } })
    emit({ ownerId: 'vis-bg.jsonl', event: {
      type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' + more' }
    } })

    // Before visibility change, the deltas after the first are not applied
    assert.equal(lastAssistantText(useAppStore.getState().items), 'Vis active delta')
    assert.equal(lastAssistantText(useAppStore.getState().threads['vis-bg.jsonl'].items), 'Vis bg delta')

    // Window becomes visible again
    Object.defineProperty(globalThis.document, 'visibilityState', {
      value: 'visible',
      configurable: true,
      writable: true
    })
    ;(globalThis.document as any).dispatchEvent('visibilitychange')

    // Must have drained immediately without waiting for 100ms timer
    assert.equal(
      lastAssistantText(useAppStore.getState().items),
      'Vis active delta + more',
      'active items must be drained immediately on visibility change'
    )
    assert.equal(
      lastAssistantText(useAppStore.getState().threads['vis-bg.jsonl'].items),
      'Vis bg delta + more',
      'background items must be drained immediately on visibility change'
    )
  } finally {
    Object.defineProperty(globalThis.document, 'visibilityState', {
      value: originalVisibility,
      configurable: true,
      writable: true
    })
  }
})

test('per-session drafts stay isolated across switches and migrate on draft promotion preserving clientKey', async () => {
  await useAppStore.getState().selectSession(session('draft-a.jsonl'))
  useAppStore.getState().updateDraft('draft-a.jsonl', {
    text: 'unsent A',
    images: [{ id: 'img-a', data: 'Zm9v', mimeType: 'image/png' }]
  })

  await useAppStore.getState().selectSession(session('draft-b.jsonl'))
  assert.equal(useAppStore.getState().drafts['draft-a.jsonl']?.text, 'unsent A')
  useAppStore.getState().updateDraft('draft-b.jsonl', { text: 'unsent B' })

  assert.equal(useAppStore.getState().drafts['draft-a.jsonl']?.images.length, 1)
  assert.equal(useAppStore.getState().drafts['draft-b.jsonl']?.text, 'unsent B')

  await useAppStore.getState().newChat()
  const draftKey = draftKeyOf(useAppStore.getState())
  assert.ok(draftKey.startsWith('draft:'))
  const draftClientKey = useAppStore.getState().clientKey
  useAppStore.getState().updateDraft(draftKey, { text: 'follow-up draft' })

  rekey({ from: draftKey, to: 'promoted-session.jsonl', replace: true })
  const promoted = useAppStore.getState()
  assert.equal(promoted.activeSessionFile, 'promoted-session.jsonl')
  assert.equal(promoted.clientKey, draftClientKey)
  assert.equal(promoted.drafts[draftKey], undefined)
  assert.equal(promoted.drafts['promoted-session.jsonl']?.text, 'follow-up draft')

  // Rekeying must not overwrite an existing image-only draft on the target key.
  await useAppStore.getState().newChat()
  const draftKey2 = draftKeyOf(useAppStore.getState())
  useAppStore.getState().updateDraft(draftKey2, { text: 'incoming text' })
  useAppStore.getState().updateDraft('img-target.jsonl', {
    text: '',
    images: [{ id: 'img-only', data: 'YmFy', mimeType: 'image/png' }]
  })
  rekey({ from: draftKey2, to: 'img-target.jsonl', replace: true })
  assert.equal(useAppStore.getState().drafts['img-target.jsonl']?.text, '')
  assert.equal(useAppStore.getState().drafts['img-target.jsonl']?.images.length, 1)
})

test('set_editor_text routes background edits to drafts without overwriting active composerText', async () => {
  await useAppStore.getState().selectSession(session('editor-fg.jsonl'))
  useAppStore.getState().updateDraft('editor-fg.jsonl', { text: 'fg draft' })

  emit({
    ownerId: 'editor-bg.jsonl',
    event: { type: 'extension_ui_request', id: 'ed-1', method: 'set_editor_text', text: 'bg text' }
  })

  assert.equal(useAppStore.getState().composerText, undefined)
  assert.equal(useAppStore.getState().drafts['editor-fg.jsonl']?.text, 'fg draft')
  assert.equal(useAppStore.getState().drafts['editor-bg.jsonl']?.text, 'bg text')

  emit({
    ownerId: 'editor-fg.jsonl',
    event: { type: 'extension_ui_request', id: 'ed-2', method: 'set_editor_text', text: 'fg override' }
  })

  assert.equal(useAppStore.getState().composerText, 'fg override')
  assert.equal(useAppStore.getState().drafts['editor-fg.jsonl']?.text, 'fg override')
})

test('concurrent extension uiRequests queue FIFO per thread, respond IPC-first with double-submit guard, and restore run phase', async () => {
  await useAppStore.getState().selectSession(session('ui-a.jsonl'))
  emit({ ownerId: 'ui-a.jsonl', event: { type: 'agent_start' } })
  emit({ ownerId: 'ui-a.jsonl', event: { type: 'message_start', message: { role: 'assistant', content: [] } } })
  emit({
    ownerId: 'ui-a.jsonl',
    event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Working...' } }
  })
  assert.equal(useAppStore.getState().run.phase, 'generating')

  emit({ ownerId: 'ui-a.jsonl', event: { type: 'extension_ui_request', id: 'req-1', method: 'confirm', title: 'First', message: 'One?' } })
  emit({ ownerId: 'ui-a.jsonl', event: { type: 'extension_ui_request', id: 'req-2', method: 'input', title: 'Second', placeholder: 'Two' } })

  assert.equal(useAppStore.getState().uiRequests.length, 2)
  assert.equal(useAppStore.getState().uiRequest?.id, 'req-1')
  assert.equal(useAppStore.getState().run.phase, 'waiting_approval')

  await useAppStore.getState().selectSession(session('ui-b.jsonl'))
  assert.equal(useAppStore.getState().uiRequests.length, 0)
  assert.equal(useAppStore.getState().threads['ui-a.jsonl'].uiRequests.length, 2)

  // Deferred IPC response: ensures queue pops only after IPC resolves and duplicate clicks are ignored.
  let resolveRpc!: () => void
  let rejectNext = false
  customRespondUi = () =>
    new Promise<void>((resolve, reject) => {
      if (rejectNext) {
        reject(new Error('IPC down'))
        return
      }
      resolveRpc = resolve
    })

  const firstAttempt = useAppStore.getState().respondUi({ confirmed: true }, { sessionKey: 'ui-a.jsonl', requestId: 'req-1' })
  const duplicateAttempt = useAppStore.getState().respondUi({ confirmed: true }, { sessionKey: 'ui-a.jsonl', requestId: 'req-1' })
  assert.equal(respondUiCalls.length, 1)
  assert.equal(useAppStore.getState().threads['ui-a.jsonl'].uiRequests[0]?.id, 'req-1')

  resolveRpc()
  await Promise.all([firstAttempt, duplicateAttempt])

  assert.equal(useAppStore.getState().threads['ui-a.jsonl'].uiRequests.length, 1)
  assert.equal(useAppStore.getState().threads['ui-a.jsonl'].uiRequests[0]?.id, 'req-2')
  assert.equal(useAppStore.getState().threads['ui-a.jsonl'].run.phase, 'waiting_approval')

  // If IPC rejects on req-2, keep req-2 intact so user can retry cleanly.
  rejectNext = true
  await useAppStore.getState().respondUi({ value: 'retry' }, { sessionKey: 'ui-a.jsonl', requestId: 'req-2' })
  assert.equal(useAppStore.getState().threads['ui-a.jsonl'].uiRequests.length, 1)
  assert.equal(useAppStore.getState().error, 'IPC down')
  rejectNext = false
  customRespondUi = undefined

  // Cancelling a queued editor dialog via reserved status key dismisses it and restores 'generating'.
  emit({
    ownerId: 'ui-a.jsonl',
    event: {
      type: 'extension_ui_request',
      id: 'cancel-1',
      method: 'setStatus',
      statusKey: SUBAGENT_EDITOR_CANCEL_STATUS_KEY,
      statusText: JSON.stringify({ requestId: 'req-2' })
    }
  })

  assert.equal(useAppStore.getState().threads['ui-a.jsonl'].uiRequests.length, 0)
  assert.equal(useAppStore.getState().threads['ui-a.jsonl'].uiRequest, undefined)
  assert.equal(useAppStore.getState().threads['ui-a.jsonl'].run.phase, 'generating')
  const lastCall = respondUiCalls[respondUiCalls.length - 1]
  assert.equal(lastCall?.requestId, 'req-2')
  assert.deepEqual(lastCall?.response, { confirmed: false, cancelled: true })
})

test('background warning/error notifications attribute their conversation title', async () => {
  await useAppStore.getState().selectSession(session('notify-fg.jsonl'))
  useAppStore.setState((state) => ({
    sessions: [
      ...state.sessions,
      { ...session('notify-bg.jsonl'), name: 'Deploy Pipeline' }
    ]
  }))

  emit({
    ownerId: 'notify-bg.jsonl',
    event: { type: 'extension_ui_request', id: 'n-1', method: 'notify', notifyType: 'warning', message: 'Token expiring' }
  })
  assert.equal(useAppStore.getState().toast?.text, '[Deploy Pipeline] Token expiring')

  emit({
    ownerId: 'notify-fg.jsonl',
    event: { type: 'extension_ui_request', id: 'n-2', method: 'notify', notifyType: 'error', message: 'Local failure' }
  })
  assert.equal(useAppStore.getState().toast?.text, 'Local failure')
  useAppStore.getState().clearToast()
})

test('a native notification reply continues its own conversation in the background', async () => {
  const foreground = session('notification-foreground.jsonl')
  const background = { ...session('notification-background.jsonl'), cwd: 'E:/background' }
  await useAppStore.getState().selectSession(foreground)
  useAppStore.setState({ sessions: [foreground, background], composerText: 'Foreground draft' })

  for (const listener of notificationListeners) {
    listener({ sessionKey: background.file, reply: '  Continue with the next step  ' })
    listener({ sessionKey: foreground.file, reply: '   ' })
    listener({ sessionKey: 'missing.jsonl', reply: 'Do not redirect this reply' })
  }
  await tick()

  assert.deepEqual(calls.filter((call) => call.command === 'prompt'), [{
    command: 'prompt', key: background.file,
    payload: { message: 'Continue with the next step', streamingBehavior: 'followUp' }
  }])
  assert.ok(ensureCalls.some(({ sessionKey, cwd }) => sessionKey === background.file && cwd === background.cwd))
  assert.equal(useAppStore.getState().activeSessionFile, foreground.file)
  assert.equal(useAppStore.getState().composerText, 'Foreground draft')

  for (const listener of notificationListeners) listener({ sessionKey: background.file })
  await tick()
  assert.equal(useAppStore.getState().activeSessionFile, background.file)
})

/**
 * The folder queue's clear event can be missed — the queue drops an entry while
 * the conversation is off screen, or the thread is rekeyed as the prompt lands.
 * A prompt in the conversation is proof the wait is over, so the row must not
 * keep saying it is waiting on another conversation.
 */
test('a prompt that lands in the thread clears a stale folder-queue wait', async () => {
  const queued = session('cwd-wait-stale.jsonl')
  await useAppStore.getState().selectSession(queued)
  emitQueue({
    ownerId: queued.file,
    queued: true,
    position: 1,
    holderOwnerId: 'other.jsonl',
    holderCwd: queued.cwd,
    cwd: queued.cwd
  })
  assert.ok(useAppStore.getState().threads[queued.file]?.cwdWait, 'the wait was not recorded')

  emit({
    ownerId: queued.file,
    event: {
      type: 'message_start',
      message: { role: 'user', content: [{ type: 'text', text: '已经开始了' }], timestamp: 10 }
    }
  })
  await tick()
  assert.equal(useAppStore.getState().threads[queued.file]?.cwdWait, undefined, 'a started prompt left the row waiting')
})
test('fork rekey creates a fresh transcript while keeping the parent intact', async () => {
  await useAppStore.getState().selectSession(session('fork-parent.jsonl'))
  emit({ ownerId: 'fork-parent.jsonl', event: { type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'parent msg' }], timestamp: 1 } } })
  const parentClientKey = useAppStore.getState().clientKey

  rekey({ from: 'fork-parent.jsonl', to: 'fork-child.jsonl', replace: false })
  const after = useAppStore.getState()

  assert.ok(after.threads['fork-parent.jsonl'])
  assert.equal(after.threads['fork-parent.jsonl'].items.length, 1)
  assert.equal(after.threads['fork-parent.jsonl'].clientKey, parentClientKey)

  assert.ok(after.threads['fork-child.jsonl'])
  assert.deepEqual(after.threads['fork-child.jsonl'].items, [])
  assert.deepEqual(after.items, [])
  assert.equal(after.hydratingSessionFile, 'fork-child.jsonl')
  assert.notEqual(after.threads['fork-child.jsonl'].clientKey, parentClientKey)
  assert.equal(after.activeSessionFile, 'fork-child.jsonl')
})

test('runtime.onQueue updates and clears per-thread cwdWait state', async () => {
  await useAppStore.getState().selectSession(session('cwd-a.jsonl'))
  emitQueue({ ownerId: 'cwd-a.jsonl', queued: true, position: 2, holderOwnerId: 'cwd-b.jsonl', cwd: 'E:/repo' })

  assert.deepEqual(useAppStore.getState().cwdWait, {
    position: 2,
    holderOwnerId: 'cwd-b.jsonl',
    holderCwd: undefined,
    externalHolder: undefined,
    cwd: 'E:/repo'
  })
  assert.deepEqual(useAppStore.getState().threads['cwd-a.jsonl'].cwdWait, {
    position: 2,
    holderOwnerId: 'cwd-b.jsonl',
    holderCwd: undefined,
    externalHolder: undefined,
    cwd: 'E:/repo'
  })

  emit({ ownerId: 'cwd-a.jsonl', event: { type: 'agent_start' } })
  assert.equal(useAppStore.getState().cwdWait, undefined)
  assert.equal(useAppStore.getState().threads['cwd-a.jsonl'].cwdWait, undefined)
})

test('hydrateSession deduplicates concurrent loads and preserves live prompt items appended mid-hydration', async () => {
  let hydrateCalls = 0
  let resolveHydrate!: (result: SessionHydrationResult) => void
  bridge.sessions.hydrate = async () => {
    hydrateCalls += 1
    return await new Promise<SessionHydrationResult>((resolve) => {
      resolveHydrate = resolve
    })
  }

  const p1 = useAppStore.getState().selectSession(session('hyd.jsonl'))
  const p2 = useAppStore.getState().hydrateSession('hyd.jsonl')
  assert.equal(hydrateCalls, 1)

  // User prompt lands live while disk hydration is still in flight.
  emit({
    ownerId: 'hyd.jsonl',
    event: { type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'live tail' }], timestamp: 200 } }
  })

  resolveHydrate({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'historical prompt' }], timestamp: 100 },
      { role: 'assistant', content: [{ type: 'text', text: 'historical answer' }], timestamp: 150 }
    ],
    historyTruncated: true
  })
  await Promise.all([p1, p2])

  const items = useAppStore.getState().threads['hyd.jsonl'].items
  assert.equal(useAppStore.getState().threads['hyd.jsonl'].historyTruncated, true)
  assert.equal(items.length, 3)
  assert.equal(items[0]?.kind === 'user' ? items[0].text : '', 'historical prompt')
  assert.equal(items[1]?.kind, 'assistant')
  assert.equal(lastAssistantText([items[1]]), 'historical answer')
  assert.equal(items[2]?.kind === 'user' ? items[2].text : '', 'live tail')
})

test('manual context compaction preserves the transcript and records the completed compaction', async () => {
  const ownerId = 'manual-compaction.jsonl'
  const history: SessionHydrationResult = {
    messages: [
      { role: 'user', content: 'Original prompt', timestamp: 1 },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'old-read', name: 'read', arguments: { path: 'notes.md' } }], timestamp: 2 },
      { role: 'toolResult', toolCallId: 'old-read', toolName: 'read', content: 'Original tool output', timestamp: 3 },
      { role: 'assistant', content: 'Original answer', timestamp: 4 },
      { role: 'user', content: 'Recent prompt', timestamp: 5 }
    ],
    historyTruncated: false
  }
  bridge.sessions.hydrate = async () => history
  await useAppStore.getState().selectSession(session(ownerId))
  const before = useAppStore.getState().items
  assert.ok(before.some(item => item.kind === 'tool' && item.result === 'Original tool output'))

  const result = { summary: 'Compressed context', tokensBefore: 6000, estimatedTokensAfter: 1200 }
  let compacted = false
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'compact') {
      compacted = true
      emit({ ownerId, event: { type: 'compaction_start', reason: 'manual' } })
      emit({ ownerId, event: { type: 'compaction_end', reason: 'manual', aborted: false, result } })
      return result
    }
    if (command === 'get_messages') {
      return { messages: [{ role: 'compactionSummary', summary: result.summary }, history.messages.at(-1)] }
    }
    if (command === 'get_session_stats' && compacted) {
      return { contextUsage: { tokens: null, contextWindow: 100_000, percent: null } }
    }
    return originalRequest(command, ...args)
  }

  assert.equal(await useAppStore.getState().compact(), true)
  const state = useAppStore.getState()
  assert.equal(compacted, true)
  assert.equal(state.run.compaction, undefined)
  assert.deepEqual(state.items.slice(0, before.length), before)
  assert.ok(state.items.some(item => item.kind === 'notice' && item.text === 'Context compacted (6000 → ~1200 tokens)'))
  assert.equal(state.stats?.contextUsage?.contextWindow, 100_000)
})

test('opening a cold conversation shows the saved mode and goal before Pi starts', async () => {
  const goal = { text: 'Verify the saved goal', status: 'paused' as const }
  const disk: SessionHydrationResult = {
    messages: [{ role: 'user', content: goal.text, timestamp: 1 }],
    historyTruncated: false,
    taskMode: { mode: 'goal', goal }
  }
  bridge.sessions.hydrate = async () => disk
  await useAppStore.getState().selectSession(session('cold-goal.jsonl'))

  const state = useAppStore.getState()
  assert.equal(state.agentMode, 'goal')
  assert.deepEqual(state.uiStatuses.find(({ key }) => key === GOAL_STATUS_KEY), {
    key: GOAL_STATUS_KEY, text: JSON.stringify(goal)
  })
  assert.equal(ensureCalls.length, 0)
})

test('late history hydration cannot restore a goal already cleared by Pi', async () => {
  const ownerId = 'live-goal-clear.jsonl'
  let finishRead!: (result: SessionHydrationResult) => void
  bridge.sessions.hydrate = async () => new Promise((resolve) => { finishRead = resolve })
  const selected = useAppStore.getState().selectSession(session(ownerId))
  emit({
    ownerId,
    event: { type: 'extension_ui_request', id: 'live-mode', method: 'setStatus', statusKey: 'pi-desktop-mode', statusText: 'default' }
  })
  emit({
    ownerId,
    event: { type: 'extension_ui_request', id: 'live-clear', method: 'setStatus', statusKey: GOAL_STATUS_KEY }
  })
  finishRead({
    messages: [{ role: 'user', content: 'Old goal', timestamp: 1 }],
    historyTruncated: false,
    taskMode: { mode: 'goal', goal: { text: 'Old goal', status: 'active' } }
  })
  await selected
  assert.equal(useAppStore.getState().agentMode, 'default')
  assert.equal(useAppStore.getState().uiStatuses.some(({ key }) => key === GOAL_STATUS_KEY), false)
})

for (const entry of ['sidebar', 'workspace'] as const) {
  test(`${entry} opens the saved history of a conversation already streaming`, async () => {
    const workspace = { id: 'reconnect', path: 'E:/repo', name: 'Repo', lastOpenedAt: 1 }
    const ownerId = `reconnect-${entry}.jsonl`
    const meta = { ...session(ownerId), cwd: workspace.path }
    const call = { type: 'toolCall' as const, id: 'reconnected-tool', name: 'bash', arguments: { command: 'echo ok' } }
    const assistant = { role: 'assistant', content: [{ type: 'text' as const, text: 'Running the check' }, call], timestamp: 4 }
    const disk: SessionHydrationResult = {
      messages: [
        { role: 'user', content: 'Continue', timestamp: 1 },
        { role: 'assistant', content: 'Previous answer', timestamp: 2 },
        { role: 'user', content: 'Continue', timestamp: 3 },
        assistant
      ],
      historyTruncated: false
    }
    let calls = 0
    bridge.sessions.hydrate = async () => { calls += 1; return disk }
    const send = (event: PiEvent) => emit({ ownerId, event })
    send({ type: 'agent_start' })
    send({ type: 'turn_start' })
    send({ type: 'message_start', message: { ...assistant, content: [] } })
    send({ type: 'message_end', message: assistant })
    send({ type: 'tool_execution_start', toolName: 'bash', toolCallId: call.id, args: call.arguments })
    send({ type: 'tool_execution_update', toolCallId: call.id, partialResult: { content: [{ type: 'text', text: 'still working' }] } })
    const liveItems = useAppStore.getState().threads[ownerId].items
    assert.deepEqual(liveItems.map(({ kind }) => kind), ['assistant', 'tool'])

    // The sidebar can still have a live row with no count from disk.
    if (entry === 'sidebar') await useAppStore.getState().selectSession(meta)
    else await useAppStore.getState().openWorkspace(workspace, ownerId)

    const state = useAppStore.getState()
    assert.equal(calls, 1)
    assert.equal(state.isStreaming, true)
    assert.deepEqual(state.items.map(({ kind }) => kind), ['user', 'assistant', 'user', 'assistant', 'tool'])
    assert.deepEqual(state.items.filter(item => item.kind === 'user').map(({ timestamp }) => timestamp), [1, 3])
    assert.equal(lastAssistantText(state.items.slice(0, 2)), 'Previous answer')
    assert.equal(state.items[3].id, liveItems[0].id)
    const tool = state.items[4]
    assert.ok(tool.kind === 'tool')
    assert.equal(tool.id, liveItems[1].id)
    assert.equal(tool.status, 'running')
    assert.equal(tool.progress, 'still working')

    await useAppStore.getState().selectSession(meta)
    assert.equal(calls, 1, 'reselecting with history already loaded should use the cache')
    send({ type: 'tool_execution_end', toolCallId: call.id, result: { content: [{ type: 'text', text: 'ok' }] }, isError: false })
    const tools = useAppStore.getState().items.filter(item => item.kind === 'tool')
    assert.deepEqual(tools.map(({ id, status, result }) => [id, status, result]), [[tool.id, 'ok', 'ok']])
  })
}

test('returning to a conversation whose history read was superseded retries the load', async () => {
  const a = { ...session('hydrate-reselect-a.jsonl'), messageCount: 2 }
  const b = { ...session('hydrate-reselect-b.jsonl'), messageCount: 1 }
  let readsA = 0
  let finishFirstRead!: (result: SessionHydrationResult) => void
  bridge.sessions.hydrate = async (file?: string) => {
    if (file === a.file && ++readsA === 1) {
      return new Promise<SessionHydrationResult>(resolve => { finishFirstRead = resolve })
    }
    return { messages: [{ role: 'user', content: file ?? '', timestamp: 1 }], historyTruncated: false }
  }
  const first = useAppStore.getState().selectSession(a)
  await useAppStore.getState().selectSession(b)
  const back = useAppStore.getState().selectSession(a)
  finishFirstRead({ messages: [], historyTruncated: false })
  await Promise.all([first, back])

  const state = useAppStore.getState()
  assert.equal(state.activeSessionFile, a.file)
  assert.equal(state.hydratingSessionFile, undefined)
  assert.equal(readsA, 2)
  assert.equal(state.items[0]?.kind === 'user' && state.items[0].text, a.file)
})

test('deskPage unread mark, hadError settlement, idle draft pruning, prewarm flag, and per-owner drainPending', async () => {
  // 1. Settling active session while deskPage is open marks unread; returning clears notice.
  await useAppStore.getState().selectSession(session('desk.jsonl'))
  useAppStore.getState().setDeskPage('marketplace')
  emit({ ownerId: 'desk.jsonl', event: { type: 'agent_start' } })
  emit({ ownerId: 'desk.jsonl', event: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ready' }] } } })
  emit({ ownerId: 'desk.jsonl', event: { type: 'agent_settled', aborted: false } })
  assert.equal(useAppStore.getState().threads['desk.jsonl'].notice, 'unread')
  useAppStore.getState().setDeskPage(null)
  assert.equal(useAppStore.getState().threads['desk.jsonl'].notice, undefined)

  // 2. Extension error sets hadError and settles run as failed.
  emit({ ownerId: 'desk.jsonl', event: { type: 'agent_start' } })
  emit({ ownerId: 'desk.jsonl', event: { type: 'extension_error', extensionPath: 'ext.ts', event: 'turn_start', error: 'Upstream failure' } })
  emit({ ownerId: 'desk.jsonl', event: { type: 'agent_settled', aborted: false } })
  assert.equal(useAppStore.getState().threads['desk.jsonl'].run.outcome, 'failed')

  // 3. Switching away from an untouched empty draft prunes it.
  await useAppStore.getState().newChat()
  const firstDraft = draftKeyOf(useAppStore.getState())
  await useAppStore.getState().newChat()
  const secondDraft = draftKeyOf(useAppStore.getState())
  assert.equal(useAppStore.getState().threads[firstDraft], undefined)
  assert.ok(useAppStore.getState().threads[secondDraft])

  // 4. prewarmRuntime sends prewarm: true.
  useAppStore.getState().prewarmRuntime('cold-disk.jsonl')
  await tick()
  assert.equal(ensureCalls.some((opt) => opt.sessionKey === 'cold-disk.jsonl' && opt.prewarm === true), true)

  // 5. Draining pending updates for owner A leaves owner B pending until next frame.
  let scheduledFrame: (() => void) | undefined
  Object.assign(globalThis, {
    requestAnimationFrame: (cb: () => void) => {
      scheduledFrame = cb
      return 1
    },
    cancelAnimationFrame: () => {}
  })
  await useAppStore.getState().selectSession(session('drain-a.jsonl'))
  emit({ ownerId: 'drain-a.jsonl', event: { type: 'agent_start' } })
  emit({ ownerId: 'drain-b.jsonl', event: { type: 'agent_start' } })
  emit({ ownerId: 'drain-a.jsonl', event: { type: 'message_start', message: { role: 'assistant', content: [] } } })
  emit({ ownerId: 'drain-b.jsonl', event: { type: 'message_start', message: { role: 'assistant', content: [] } } })

  emit({
    ownerId: 'drain-a.jsonl',
    event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'alpha' } }
  })
  emit({
    ownerId: 'drain-b.jsonl',
    event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'beta' } }
  })
  // Each first delta painted at once, when its run flipped into `generating`;
  // the per-owner queue this part is about is what follows.
  assert.equal(lastAssistantText(useAppStore.getState().threads['drain-a.jsonl'].items), 'alpha')
  assert.equal(lastAssistantText(useAppStore.getState().threads['drain-b.jsonl'].items), 'beta')
  emit({
    ownerId: 'drain-a.jsonl',
    event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' + more' } }
  })
  emit({
    ownerId: 'drain-b.jsonl',
    event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' + more' } }
  })

  // Settling drain-a drains ONLY drain-a; drain-b stays queued until rAF fires.
  emit({
    ownerId: 'drain-a.jsonl',
    event: { type: 'agent_settled', aborted: false }
  })
  assert.equal(lastAssistantText(useAppStore.getState().threads['drain-a.jsonl'].items), 'alpha + more')
  assert.equal(lastAssistantText(useAppStore.getState().threads['drain-b.jsonl'].items), 'beta')

  scheduledFrame?.()
  assert.equal(lastAssistantText(useAppStore.getState().threads['drain-b.jsonl'].items), 'beta + more')
})

test('multiple concurrent draft and saved conversations in the same project stay isolated across boots, rekeys, switches, and attention states', async () => {
  const projectPath = 'E:/same-project'
  const ws = { id: 'ws-same', path: projectPath, name: 'same-project', lastOpenedAt: 1 }
  useAppStore.setState({
    workspace: ws,
    settings: { ...initial.settings, workspaces: [ws], activeWorkspaceId: ws.id }
  })

  // Hold ensure per sessionKey so both drafts are concurrently mid-boot.
  const ensureGates = new Map<string, (value: { ok: boolean }) => void>()
  bridge.runtime.ensure = (options) => {
    ensureCalls.push(options)
    return new Promise((resolve) => {
      ensureGates.set(options.sessionKey, resolve)
    })
  }

  // 1. Create Draft A and start sending before its runtime finishes booting.
  await useAppStore.getState().newChat()
  const draftA = useAppStore.getState().draftId!
  assert.ok(draftA.startsWith('draft:'))
  const sendA = useAppStore.getState().send('Prompt for conversation A', [])

  // Pre-await state must mark Draft A as active work with project cwd so New chat cannot prune it.
  const midBootA = useAppStore.getState().threads[draftA]
  assert.ok(midBootA)
  assert.equal(midBootA.isStreaming, true)
  assert.equal(midBootA.run.settled, false)
  assert.equal(midBootA.status.cwd, projectPath)

  // 2. Immediately create Draft B in the same project while Draft A is still booting.
  await useAppStore.getState().newChat()
  const draftB = useAppStore.getState().draftId!
  assert.ok(draftB.startsWith('draft:'))
  assert.notEqual(draftB, draftA)
  assert.ok(useAppStore.getState().threads[draftA], 'starting Draft B must not prune mid-boot Draft A')
  const sendB = useAppStore.getState().send('Prompt for conversation B', [])

  // Both Draft A and Draft B appear in liveConversationRows for the same workspace before any JSONL exists.
  const stateMidBoot = useAppStore.getState()
  const rowsMidBoot = liveConversationRows(stateMidBoot.sessions, stateMidBoot.threads, projectPath)
  assert.deepEqual(rowsMidBoot.map((r) => r.file).sort(), [draftA, draftB].sort())
  assert.equal(rowsMidBoot.every((r) => r.cwd === projectPath && r.onDisk === false), true)
  assert.deepEqual(
    streamingProjectPaths(stateMidBoot.sessions, stateMidBoot.threads, stateMidBoot.draftId, projectPath),
    ['e:/same-project']
  )

  // Resolve both boots concurrently and verify both prompt RPCs dispatch independently.
  ensureGates.get(draftA)?.({ ok: true })
  ensureGates.get(draftB)?.({ ok: true })
  await Promise.all([sendA, sendB])

  assert.equal(calls.filter((c) => c.command === 'prompt' && c.key === draftA).length, 1)
  assert.equal(calls.filter((c) => c.command === 'prompt' && c.key === draftB).length, 1)
  assert.equal(useAppStore.getState().threads[draftA].run.phase, 'working')
  assert.equal(useAppStore.getState().threads[draftB].run.phase, 'working')
  const clientKeyA = useAppStore.getState().threads[draftA].clientKey
  const clientKeyB = useAppStore.getState().threads[draftB].clientKey
  assert.notEqual(clientKeyA, clientKeyB)

  // 3. Stream deltas into both drafts concurrently, then rekey Draft A to .jsonl while viewing Draft B.
  emit({ ownerId: draftA, event: { type: 'agent_start' } })
  emit({ ownerId: draftB, event: { type: 'agent_start' } })
  emit({ ownerId: draftA, event: { type: 'message_start', message: { role: 'assistant', content: [] } } })
  emit({ ownerId: draftB, event: { type: 'message_start', message: { role: 'assistant', content: [] } } })
  emit({ ownerId: draftA, event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Reply A' } } })
  emit({ ownerId: draftB, event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Reply B' } } })

  const fileA = `${projectPath}/conv-a.jsonl`
  const fileB = `${projectPath}/conv-b.jsonl`
  rekey({ from: draftA, to: fileA })

  const afterRekeyA = useAppStore.getState()
  assert.equal(afterRekeyA.draftId, draftB, 'rekeying background Draft A must keep Draft B on screen')
  assert.equal(afterRekeyA.activeSessionFile, undefined)
  assert.equal(afterRekeyA.threads[draftA], undefined)
  assert.ok(afterRekeyA.threads[fileA])
  assert.equal(afterRekeyA.threads[fileA].clientKey, clientKeyA)
  assert.equal(afterRekeyA.threads[fileA].isStreaming, true)
  assert.equal(lastAssistantText(afterRekeyA.threads[fileA].items), 'Reply A')
  assert.equal(lastAssistantText(afterRekeyA.threads[draftB].items), 'Reply B')

  // Switching to fileA and back to draftB never aborts or stops either running conversation.
  bridge.runtime.ensure = originalEnsure
  let stopCalls = 0
  bridge.runtime.stop = async () => { stopCalls += 1 }
  await useAppStore.getState().selectSession({ ...session(fileA), cwd: projectPath })
  assert.equal(useAppStore.getState().activeSessionFile, fileA)
  assert.equal(lastAssistantText(useAppStore.getState().items), 'Reply A')
  useAppStore.getState().prewarmRuntime(fileA)
  await tick()
  assert.equal(
    ensureCalls.some((opt) => opt.sessionKey === fileA && opt.prewarm === true),
    false,
    'must not prewarm an already-streaming conversation'
  )

  // Rekey Draft B to fileB while viewing fileA.
  rekey({ from: draftB, to: fileB })
  assert.equal(useAppStore.getState().activeSessionFile, fileA)
  assert.equal(useAppStore.getState().threads[draftB], undefined)
  assert.equal(useAppStore.getState().threads[fileB]?.clientKey, clientKeyB)
  assert.equal(lastAssistantText(useAppStore.getState().threads[fileB].items), 'Reply B')
  assert.equal(stopCalls, 0)
  assert.equal(calls.some((c) => c.command === 'abort'), false)

  // Selecting a stale draftB key right after rekey opens fileB cleanly without spawning a ghost draft.
  await useAppStore.getState().selectSession({ ...session(draftB), cwd: projectPath })
  assert.equal(useAppStore.getState().activeSessionFile, fileB)
  assert.equal(useAppStore.getState().draftId, undefined)
  assert.equal(useAppStore.getState().threads[draftB], undefined)
  assert.equal(lastAssistantText(useAppStore.getState().items), 'Reply B')

  // 4. Concurrent attention indicators in the same project: needs-input > error > unread > running.
  emit({
    ownerId: fileB,
    event: { type: 'extension_ui_request', id: 'dlg-b', method: 'confirm', title: 'Approve', message: 'Run tool?' }
  })
  const pending = listPendingUiSessions(useAppStore.getState().threads, useAppStore.getState().sessions)
  assert.equal(pending.length, 1)
  assert.equal(pending[0]?.sessionKey, fileB)
  assert.equal(pending[0]?.cwd, projectPath)

  const indicators1 = [fileA, fileB].map((k) => {
    const t = useAppStore.getState().threads[k]
    return { isStreaming: t.isStreaming, notice: t.notice, needsInput: Boolean(t.uiRequest || t.uiRequests?.length) }
  })
  assert.equal(sessionIndicator(indicators1[0]), 'running')
  assert.equal(sessionIndicator(indicators1[1]), 'needs-input')
  assert.equal(projectIndicator(indicators1), 'needs-input')

  // Answer fileB's dialog, move view to a fresh chat, then settle fileA with error and fileB normally.
  await useAppStore.getState().respondUi({ confirmed: true }, { sessionKey: fileB, requestId: 'dlg-b' })
  await useAppStore.getState().newChat()
  emit({ ownerId: fileA, event: { type: 'extension_error', extensionPath: 'ext.ts', event: 'turn_start', error: 'Boom' } })
  emit({ ownerId: fileA, event: { type: 'agent_settled', aborted: false } })
  emit({ ownerId: fileB, event: { type: 'agent_settled', aborted: false } })

  const tA = useAppStore.getState().threads[fileA]
  const tB = useAppStore.getState().threads[fileB]
  assert.equal(tA.notice, 'error')
  assert.equal(tB.notice, 'unread')
  assert.equal(
    projectIndicator([
      { isStreaming: tA.isStreaming, notice: tA.notice, needsInput: false },
      { isStreaming: tB.isStreaming, notice: tB.notice, needsInput: false }
    ]),
    'error'
  )
})

test('concurrent inline bash across drafts in the same project and operation cwdWait detail stay isolated', async () => {
  const projectPath = 'E:/bash-project'
  const ws = { id: 'ws-bash', path: projectPath, name: 'bash-project', lastOpenedAt: 1 }
  useAppStore.setState({
    workspace: ws,
    settings: { ...initial.settings, workspaces: [ws], activeWorkspaceId: ws.id }
  })

  const ensureGates = new Map<string, (value: { ok: boolean }) => void>()
  bridge.runtime.ensure = (options) => {
    ensureCalls.push(options)
    return new Promise((resolve) => {
      ensureGates.set(options.sessionKey, resolve)
    })
  }

  const bashGates = new Map<string, (value: { output?: string; exitCode?: number; cancelled?: boolean }) => void>()
  bridge.runtime.request = async (command, payload, timeout, trace, key) => {
    if (command === 'bash') {
      calls.push({ command, key, payload })
      return new Promise((resolve) => {
        if (key) bashGates.set(key, resolve)
      })
    }
    return originalRequest(command, payload, timeout, trace, key)
  }

  // Start inline bash on Draft A before ensure resolves.
  await useAppStore.getState().newChat()
  const draftA = useAppStore.getState().draftId!
  const runA = useAppStore.getState().runInlineBash('echo A')

  const midBootA = useAppStore.getState().threads[draftA]
  assert.ok(midBootA)
  assert.equal(midBootA.isStreaming, true)
  assert.equal(midBootA.run.settled, false)
  assert.equal(midBootA.status.cwd, projectPath)

  // Creating Draft B mid-boot keeps Draft A alive and allows concurrent inline bash.
  await useAppStore.getState().newChat()
  const draftB = useAppStore.getState().draftId!
  assert.notEqual(draftB, draftA)
  assert.ok(useAppStore.getState().threads[draftA], 'Draft A running inline bash must not be pruned')
  const runB = useAppStore.getState().runInlineBash('echo B')

  // Background drafts running in the active workspace contribute to streamingProjectPaths.
  assert.deepEqual(
    streamingProjectPaths(
      [],
      {
        [draftA]: { ...useAppStore.getState().threads[draftA]!, status: { phase: 'ready' } },
        [draftB]: useAppStore.getState().threads[draftB]!
      },
      'draft:other',
      projectPath
    ),
    ['e:/bash-project']
  )

  ensureGates.get(draftA)?.({ ok: true })
  ensureGates.get(draftB)?.({ ok: true })
  await tick()

  assert.equal(bashGates.size, 2, 'both inline bash commands must dispatch concurrently')
  assert.equal(calls.filter((c) => c.command === 'bash' && c.key === draftA).length, 1)
  assert.equal(calls.filter((c) => c.command === 'bash' && c.key === draftB).length, 1)

  // Settling Draft A leaves Draft B still running.
  bashGates.get(draftA)?.({ output: 'out A', exitCode: 0 })
  await runA
  assert.equal(useAppStore.getState().threads[draftA].isStreaming, false)
  assert.equal(useAppStore.getState().threads[draftA].run.settled, true)
  assert.equal(useAppStore.getState().threads[draftB].isStreaming, true)
  assert.equal(useAppStore.getState().threads[draftB].run.settled, false)

  // Stopping Draft B dispatches abort_bash and abort cleanly.
  await useAppStore.getState().stop()
  assert.equal(calls.some((c) => c.command === 'abort_bash' && c.key === draftB), true)
  assert.equal(calls.some((c) => c.command === 'abort' && c.key === draftB), true)
  bashGates.get(draftB)?.({ output: '', exitCode: 130, cancelled: true })
  await runB
  assert.equal(useAppStore.getState().threads[draftB].isStreaming, false)
  assert.equal(useAppStore.getState().threads[draftB].run.settled, true)
  assert.equal(useAppStore.getState().threads[draftB].run.outcome, 'aborted')

  // Exclusive operation lock records operation:* holder metadata and clears on queue release.
  emitQueue({
    ownerId: draftB,
    queued: true,
    position: 1,
    holderOwnerId: 'operation:deadbeef',
    holderCwd: projectPath,
    cwd: projectPath
  })
  assert.deepEqual(useAppStore.getState().threads[draftB].cwdWait, {
    position: 1,
    holderOwnerId: 'operation:deadbeef',
    holderCwd: projectPath,
    externalHolder: undefined,
    cwd: projectPath
  })
  assert.deepEqual(useAppStore.getState().cwdWait, {
    position: 1,
    holderOwnerId: 'operation:deadbeef',
    holderCwd: projectPath,
    externalHolder: undefined,
    cwd: projectPath
  })
  emitQueue({ ownerId: draftB, queued: false, cwd: projectPath })
  assert.equal(useAppStore.getState().threads[draftB].cwdWait, undefined)
  assert.equal(useAppStore.getState().cwdWait, undefined)
})

test('a toast holds while it has attention and resumes its clock on release', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  useAppStore.getState().clearToast()
  useAppStore.getState().showToast('Hold me', 'info')
  t.mock.timers.tick(1_000)
  useAppStore.getState().holdToast()
  t.mock.timers.tick(10_000)
  assert.equal(useAppStore.getState().toast?.text, 'Hold me')
  useAppStore.getState().releaseToast()
  t.mock.timers.tick(3_199)
  assert.equal(useAppStore.getState().toast?.text, 'Hold me')
  t.mock.timers.tick(1)
  assert.equal(useAppStore.getState().toast, undefined)
})

test('non-zero exit preserves diagnostic error, selectSession revives settled dead status, and restartSession reboots runtime', async () => {
  await useAppStore.getState().selectSession(session('crash-a.jsonl'))
  emitStatus({ ownerId: 'crash-a.jsonl', status: { phase: 'stopped', cwd: '', error: 'Pi exited with code 1' } })

  let state = useAppStore.getState()
  assert.equal(state.status.phase, 'stopped')
  assert.equal(state.transport, 'disconnected')
  assert.equal(state.error, 'Pi exited with code 1')

  // Switching away and returning revives settled dead runtime status for cold compose while keeping diagnostic visibility.
  await useAppStore.getState().selectSession(session('other-b.jsonl'))
  await useAppStore.getState().selectSession(session('crash-a.jsonl'))
  state = useAppStore.getState()
  assert.equal(state.status.phase, 'ready')
  assert.equal(state.transport, 'connected')
  assert.equal(state.error, 'Pi exited with code 1')

  // Simulate another unexpected stop, then recover explicitly via restartSession.
  emitStatus({ ownerId: 'crash-a.jsonl', status: { phase: 'stopped', cwd: '', error: 'Segmentation fault' } })
  ensureCalls.length = 0
  await useAppStore.getState().restartSession('crash-a.jsonl')
  state = useAppStore.getState()
  assert.equal(ensureCalls.length, 1)
  assert.equal(ensureCalls[0]?.sessionKey, 'crash-a.jsonl')
  assert.equal(ensureCalls[0]?.trace?.sourceAction, 'manual-restart')
  assert.equal(state.error, undefined)
  assert.equal(state.status.phase, 'ready')
  assert.equal(state.transport, 'connected')
})

test('session renames use incremental list deltas and concurrent incremental refreshes preserve all changed keys', async () => {
  const originalList = bridge.sessions.list
  const listCalls: Array<unknown> = []
  const gate = Promise.withResolvers<void>()
  let holdFirstDelta = false
  try {
    const rowA = session('A.jsonl')
    const rowB = session('B.jsonl')
    useAppStore.setState({ sessions: [rowA, rowB] })
    await useAppStore.getState().selectSession(rowA)

    bridge.sessions.list = (async (_cwd?: string, options?: { changed?: string[]; delta?: boolean }) => {
      listCalls.push(options ?? null)
      if (holdFirstDelta && options?.changed?.includes('A.jsonl')) {
        await gate.promise
      }
      if (options?.delta) {
        const changed = (options.changed ?? []).map((file) => session(file))
        return { changed, removed: [], total: 2 }
      }
      return [rowA, rowB]
    }) as typeof bridge.sessions.list

    emitSessionChanged({ file: 'A.jsonl', name: 'Renamed A' })
    await tick()
    emit({ ownerId: 'A.jsonl', event: { type: 'session_info_changed', name: 'Renamed A 2' } })
    await tick()

    assert.equal(listCalls.length >= 2, true)
    assert.deepEqual(listCalls[0], { changed: ['A.jsonl'], delta: true })
    assert.deepEqual(listCalls[1], { changed: ['A.jsonl'], delta: true })

    listCalls.length = 0
    holdFirstDelta = true
    const first = useAppStore.getState().refreshSessions({ incremental: true, changed: ['A.jsonl'] })
    const second = useAppStore.getState().refreshSessions({ incremental: true, changed: ['B.jsonl'] })
    assert.equal(listCalls.length, 1)
    gate.resolve()
    await Promise.all([first, second])
    assert.deepEqual(listCalls, [
      { changed: ['A.jsonl'], delta: true },
      { changed: ['B.jsonl'], delta: true }
    ])
  } finally {
    bridge.sessions.list = originalList
  }
})

test('structured PR creation marks its conversation before settle, even in the background', async () => {
  useAppStore.setState({ scheduleGitRefresh: () => {} })
  const ownerId = 'create-pr.jsonl'
  await useAppStore.getState().selectSession(session(ownerId))
  emit({ ownerId, event: { type: 'agent_start' } })
  const create = (toolCallId: string, number: number, isError = false) => {
    const toolName = 'bash'
    emit({ ownerId, event: { type: 'tool_execution_start', toolCallId, toolName, args: { command: 'cd repo && gh pr create --fill' } } })
    emit({ ownerId, event: { type: 'tool_execution_end', toolCallId, toolName, isError,
      result: { content: [{ type: 'text', text: 'https://github.com/o/r/pull/' + number + '\n' }] } } })
  }
  create('first', 3015)
  assert.deepEqual(useAppStore.getState().createdPullRequests[ownerId], [{ number: 3015, url: 'https://github.com/o/r/pull/3015' }])
  await useAppStore.getState().selectSession(session('other.jsonl'))
  create('second', 3016)
  create('failed', 3017, true)
  assert.deepEqual(useAppStore.getState().createdPullRequests[ownerId].map(pr => pr.number), [3015, 3016])
  assert.equal(useAppStore.getState().createdPullRequests['other.jsonl'], undefined)
})

test('opening an original session recovers missing creations without attributing them to a fork', async () => {
  const url = 'https://github.com/o/r/pull/3019'
  const messages = [
    { role: 'user', content: 'send', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'pr', name: 'bash', arguments: { command: 'gh pr create' } }], timestamp: 2 },
    { role: 'toolResult', toolName: 'bash', toolCallId: 'pr', content: [{ type: 'text', text: url }], isError: false, timestamp: 3 }
  ]
  bridge.sessions.hydrate = async () => ({ messages: messages as never[], historyTruncated: false, originalSession: true })
  await useAppStore.getState().selectSession(session('original.jsonl'))
  assert.deepEqual(useAppStore.getState().createdPullRequests['original.jsonl'], [{ number: 3019, url }])
  bridge.sessions.hydrate = async () => ({ messages: messages as never[], historyTruncated: false })
  await useAppStore.getState().selectSession(session('fork.jsonl'))
  assert.equal(useAppStore.getState().createdPullRequests['fork.jsonl'], undefined)
})

test('PR attribution survives agent_start and archiveSession and is cleared only by deleteSession', async () => {
  useAppStore.setState({ scheduleGitRefresh: () => {} })
  const file = 'pr-persist.jsonl'
  const meta = session(file)
  useAppStore.setState((state) => ({ sessions: [...state.sessions, meta] }))
  await useAppStore.getState().selectSession(meta)
  emit({ ownerId: file, event: { type: 'agent_start' } })
  emit({ ownerId: file, event: { type: 'tool_execution_start', toolCallId: 'pr-1', toolName: 'bash', args: { command: 'gh pr create' } } })
  emit({
    ownerId: file,
    event: {
      type: 'tool_execution_end',
      toolCallId: 'pr-1',
      toolName: 'bash',
      isError: false,
      result: { content: [{ type: 'text', text: 'https://github.com/o/r/pull/4101\n' }] }
    }
  })
  assert.deepEqual(useAppStore.getState().createdPullRequests[file], [
    { number: 4101, url: 'https://github.com/o/r/pull/4101' }
  ])

  // Starting a follow-up turn calls forgetSessionNotice; PR attribution must remain intact.
  useAppStore.getState().rememberSessionNotice(file, 'completed')
  emit({ ownerId: file, event: { type: 'agent_start' } })
  assert.equal(useAppStore.getState().sessionNotices[file], undefined)
  assert.deepEqual(useAppStore.getState().createdPullRequests[file], [
    { number: 4101, url: 'https://github.com/o/r/pull/4101' }
  ])

  // Archiving is restorable and must also keep PR attribution.
  await useAppStore.getState().archiveSession(file)
  assert.deepEqual(useAppStore.getState().createdPullRequests[file], [
    { number: 4101, url: 'https://github.com/o/r/pull/4101' }
  ])

  // Permanent deletion removes the PR attribution.
  await useAppStore.getState().deleteSession(file)
  assert.equal(useAppStore.getState().createdPullRequests[file], undefined)
})

test('sendSidePrompt decides showInterjection from Side Chat run.settled, not Main Chat run.settled', async () => {
  const b = bridge as Record<string, unknown>
  const prevSideChat = b.sideChat
  const mainKey = 'main-side-steer.jsonl'
  const sideKey = 'draft:side:steer-check'
  try {
    b.sideChat = {
      resolve: async (parentSessionKey: string) => ({
        parentSessionKey,
        activeSideKey: sideKey,
        hasPersistedHistory: false,
        parentRunning: false,
        parentTurnCount: 0,
        sessionChangedFiles: []
      }),
      stagePrompt: async () => {},
      clear: async (parentSessionKey: string) => ({
        parentSessionKey,
        activeSideKey: 'draft:side:cleared',
        hasPersistedHistory: false,
        parentRunning: false,
        parentTurnCount: 0,
        sessionChangedFiles: []
      }),
      stopForParent: async () => {}
    }

    await useAppStore.getState().selectSession(session(mainKey))
    await useAppStore.getState().ensureSideChatForActiveMain()

    // Case (a): Main idle (settled: true), Side running (settled: false) -> steer shows optimistic steering bubble.
    emit({ ownerId: sideKey, event: { type: 'agent_start' } })
    assert.equal(useAppStore.getState().run.settled, true)
    assert.equal(useAppStore.getState().threads[sideKey]?.run.settled, false)

    const holdA = Promise.withResolvers<unknown>()
    const askedA = Promise.withResolvers<void>()
    bridge.runtime.request = async (command, ...args) => {
      if (command === 'prompt') {
        askedA.resolve()
        return holdA.promise
      }
      return originalRequest(command, ...args)
    }
    const sendA = useAppStore.getState().sendSidePrompt('Side steer while main idle', { kind: 'steer', sideSessionKey: sideKey })
    await askedA.promise
    const sideUsersA = useAppStore.getState().threads[sideKey].items.filter((item) => item.kind === 'user')
    assert.equal(sideUsersA.length, 1, 'steering in running Side Chat must show an optimistic bubble even when Main is idle')
    assert.equal(sideUsersA[0]?.steering, true)
    assert.equal(sideUsersA[0]?.pending, true)
    holdA.resolve({ disposition: 'queued' })
    assert.equal(await sendA, true)

    // Settle Side Chat; start Main Chat.
    emit({ ownerId: sideKey, event: { type: 'agent_settled', aborted: false } })
    emit({ ownerId: mainKey, event: { type: 'agent_start' } })
    assert.equal(useAppStore.getState().run.settled, false)
    assert.equal(useAppStore.getState().threads[sideKey]?.run.settled, true)

    // Case (b): Main running (settled: false), Side idle (settled: true) -> steer kind must NOT insert a steering bubble.
    const holdB = Promise.withResolvers<unknown>()
    const askedB = Promise.withResolvers<void>()
    bridge.runtime.request = async (command, ...args) => {
      if (command === 'prompt') {
        askedB.resolve()
        return holdB.promise
      }
      return originalRequest(command, ...args)
    }
    const beforeCount = useAppStore.getState().threads[sideKey].items.length
    const sendB = useAppStore.getState().sendSidePrompt('Fresh side prompt while main running', { kind: 'steer', sideSessionKey: sideKey })
    await askedB.promise
    assert.equal(
      useAppStore.getState().threads[sideKey].items.length,
      beforeCount,
      'idle Side Chat must not erroneously inject a steering bubble because Main Chat is running'
    )
    holdB.resolve({ disposition: 'started' })
    assert.equal(await sendB, true)
  } finally {
    if (prevSideChat === undefined) delete b.sideChat
    else b.sideChat = prevSideChat
  }
})

test('stopSession surfaces clear_queue error/failure without killing live Pi when abort succeeds', async () => {
  const key = 'stop-keep-alive.jsonl'
  await useAppStore.getState().selectSession(session(key))
  const runtimeStops: string[] = []
  bridge.runtime.stop = async (target?: string) => {
    if (target) runtimeStops.push(target)
  }

  // Case 1: clear_queue rejects, abort succeeds -> error surfaced, runtime.stop NOT called.
  emit({ ownerId: key, event: { type: 'agent_start' } })
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'clear_queue') throw new Error('clear_queue timed out')
    if (command === 'abort') return {}
    return originalRequest(command, ...args)
  }
  await useAppStore.getState().stopSession(key)
  assert.deepEqual(runtimeStops, [], 'runtime.stop must not kill a live Pi after abort succeeds')
  assert.equal(useAppStore.getState().threads[key]?.error, 'clear_queue timed out')
  assert.equal(useAppStore.getState().threads[key]?.run.phase, 'aborting')

  // Case 2: clear_queue returns queueError, abort succeeds -> error surfaced, runtime.stop NOT called.
  emit({ ownerId: key, event: { type: 'agent_settled', aborted: true } })
  emit({ ownerId: key, event: { type: 'agent_start' } })
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'clear_queue') return { steering: [], followUp: [], queueError: 'queue busy' }
    if (command === 'abort') return {}
    return originalRequest(command, ...args)
  }
  await useAppStore.getState().stopSession(key)
  assert.deepEqual(runtimeStops, [], 'runtime.stop must not kill a live Pi when clear_queue reports queueError after abort succeeds')
  assert.equal(useAppStore.getState().threads[key]?.error, 'queue busy')

  // Case 3: abort itself rejects -> fallback runtime.stop IS called.
  emit({ ownerId: key, event: { type: 'agent_settled', aborted: true } })
  emit({ ownerId: key, event: { type: 'agent_start' } })
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'clear_queue') return { steering: [], followUp: [] }
    if (command === 'abort') throw new Error('abort RPC failed')
    return originalRequest(command, ...args)
  }
  await useAppStore.getState().stopSession(key)
  assert.deepEqual(runtimeStops, [key], 'abort RPC failure still falls back to runtime.stop')
})

test('respondUi preserves sibling queued dialogs when draft rekeys while IPC is in flight', async () => {
  await useAppStore.getState().newChat()
  const draftKey = useAppStore.getState().draftId!
  const fileKey = 'rekeyed-ui-dialogs.jsonl'

  emit({ ownerId: draftKey, event: { type: 'agent_start' } })
  emit({ ownerId: draftKey, event: { type: 'extension_ui_request', id: 'dlg-1', method: 'confirm', title: 'First' } })
  emit({ ownerId: draftKey, event: { type: 'extension_ui_request', id: 'dlg-2', method: 'input', title: 'Second' } })
  assert.equal(useAppStore.getState().uiRequests.length, 2)

  const gate = Promise.withResolvers<void>()
  customRespondUi = () => gate.promise

  const responding = useAppStore.getState().respondUi({ confirmed: true }, { sessionKey: draftKey, requestId: 'dlg-1' })
  rekey({ from: draftKey, to: fileKey })
  gate.resolve()
  await responding

  const thread = useAppStore.getState().threads[fileKey]
  assert.ok(thread, 'rekeyed thread exists')
  assert.deepEqual(thread.uiRequests.map((entry) => entry.id), ['dlg-2'])
  assert.equal(thread.uiRequest?.id, 'dlg-2')
  assert.equal(thread.run.phase, 'waiting_approval')
})

test('rewindToMessageEdit preserves toolOutputsTruncated for earlier turns', async () => {
  const file = 'rewind-truncated.jsonl'
  const hydratedMessages = [
    { role: 'user', entryId: 'entry-u1', content: [{ type: 'text', text: 'turn 1' }], timestamp: 1 },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'call-trunc', name: 'bash', arguments: { command: 'cat big' } }], timestamp: 2 },
    { role: 'toolResult', toolCallId: 'call-trunc', toolName: 'bash', content: [{ type: 'text', text: 'preview...' }], isError: false, timestamp: 3 },
    { role: 'user', entryId: 'entry-u2', content: [{ type: 'text', text: 'turn 2' }], timestamp: 4 },
    { role: 'assistant', content: [{ type: 'text', text: 'answer 2' }], timestamp: 5 }
  ]
  const truncatedMeta = [{ toolCallId: 'call-trunc', chars: 50_000, details: true }]

  bridge.sessions.hydrate = async () => ({
    messages: hydratedMessages as never[],
    historyTruncated: false,
    toolOutputsTruncated: truncatedMeta
  })
  bridge.runtime.request = async (command, payload, timeout, trace, key) => {
    if (command === 'get_commands') return { commands: [{ name: 'desktop-rewind' }] }
    if (command === 'prompt' && String(payload?.message).startsWith('/desktop-rewind')) {
      return { disposition: 'handled' }
    }
    if (command === 'get_messages') return { messages: hydratedMessages.slice(0, 3) }
    return originalRequest(command, payload, timeout, trace, key)
  }

  await useAppStore.getState().selectSession(session(file))
  await useAppStore.getState().editMessageFrom('entry-u2')
  assert.equal(useAppStore.getState().error, undefined)

  const toolItem = useAppStore.getState().items.find((item) => item.kind === 'tool' && item.toolCallId === 'call-trunc')
  assert.ok(toolItem && toolItem.kind === 'tool')
  assert.equal(toolItem.resultTruncated, true)
  assert.equal(toolItem.resultChars, 50_000)
  assert.equal(toolItem.detailsTruncated, true)
})

test('requestPromptPrediction checks submittingDrafts by composer clientKey before and after suggest', async () => {
  const b = bridge as Record<string, unknown>
  const prevPredictions = b.predictions
  const key = 'predict-submit-guard.jsonl'
  let suggestCalls = 0
  let suggestGate = Promise.withResolvers<string | null>()
  try {
    b.predictions = {
      suggest: async () => {
        suggestCalls += 1
        return suggestGate.promise
      }
    }
    await useAppStore.getState().selectSession(session(key))
    useAppStore.setState((state) => ({ settings: { ...state.settings, promptPrediction: true } }))

    // Start a prompt submission so submittingDrafts[thread.clientKey] is active.
    const submitGate = Promise.withResolvers<unknown>()
    const promptStarted = Promise.withResolvers<void>()
    bridge.runtime.request = async (command, ...args) => {
      if (command === 'prompt') {
        promptStarted.resolve()
        return submitGate.promise
      }
      return originalRequest(command, ...args)
    }
    const emptyDraft = { text: '', images: [] }
    const submitting = useAppStore.getState().submitComposerDraft(key, { draft: emptyDraft, text: 'hello', kind: 'steer' })
    await promptStarted.promise

    // Pre-await guard must skip calling predictions.suggest while clientKey is submitting.
    await useAppStore.getState().requestPromptPrediction(key)
    assert.equal(suggestCalls, 0, 'requestPromptPrediction must skip while composer clientKey is submitting')

    submitGate.resolve({ disposition: 'started' })
    await submitting

    // Post-await guard: submission begins while suggest is in flight -> result must be discarded.
    suggestGate = Promise.withResolvers<string | null>()
    const predictInFlight = useAppStore.getState().requestPromptPrediction(key)
    assert.equal(suggestCalls, 1)

    const submitGate2 = Promise.withResolvers<unknown>()
    const promptStarted2 = Promise.withResolvers<void>()
    bridge.runtime.request = async (command, ...args) => {
      if (command === 'prompt') {
        promptStarted2.resolve()
        return submitGate2.promise
      }
      return originalRequest(command, ...args)
    }
    const submitting2 = useAppStore.getState().submitComposerDraft(key, { draft: emptyDraft, text: 'next', kind: 'steer' })
    await promptStarted2.promise

    suggestGate.resolve('Suggested follow-up')
    await predictInFlight
    assert.equal(useAppStore.getState().promptPrediction, undefined, 'post-await guard must discard prediction when submittingDrafts[clientKey] is active')

    submitGate2.resolve({ disposition: 'started' })
    await submitting2
  } finally {
    if (prevPredictions === undefined) delete b.predictions
    else b.predictions = prevPredictions
  }
})

test('reattached reload runs mark echoed user steers as steering without minting a new runId', async () => {
  const file = 'reattached-steer.jsonl'
  bridge.sessions.hydrate = async () => ({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'initial task' }], timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: 'in progress' }], timestamp: 2 }
    ] as never[],
    historyTruncated: false
  })
  await useAppStore.getState().selectSession(session(file))
  const attachedRun = { phase: 'working' as const, turns: 0, settled: false, attached: true as const }
  useAppStore.setState((state) => ({
    isStreaming: true,
    run: attachedRun,
    threads: {
      ...state.threads,
      [file]: { ...state.threads[file], isStreaming: true, run: attachedRun }
    }
  }))

  // Pi echoes a steer while the reloaded window is attached to the run (no optimistic pending bubble).
  emit({
    ownerId: file,
    event: {
      type: 'message_start',
      message: { role: 'user', content: [{ type: 'text', text: 'adjust course' }], timestamp: 3 }
    }
  })

  const state = useAppStore.getState()
  const users = state.items.filter((item) => item.kind === 'user')
  assert.equal(users.length, 2)
  assert.equal(users[1]?.text, 'adjust course')
  assert.equal(users[1]?.steering, true, 'echoed steer on a reattached run must carry steering: true')
  assert.equal(state.run.runId, undefined, 'reattached run must not mint a fresh runId on steer echo')
  assert.equal(state.run.attached, true)
})

test('clearActiveSideChat clears timed dialog timers and setThinkingLevel rolls back sideThinkingOverrides on failure', async () => {
  const b = bridge as Record<string, unknown>
  const prevSideChat = b.sideChat
  const mainKey = 'main-side-p2.jsonl'
  const sideKey = 'draft:side:p2-a'
  const nextSideKey = 'draft:side:p2-b'
  try {
    b.sideChat = {
      resolve: async (parentSessionKey: string) => ({
        parentSessionKey,
        activeSideKey: sideKey,
        hasPersistedHistory: false,
        parentRunning: false,
        parentTurnCount: 0,
        sessionChangedFiles: []
      }),
      stagePrompt: async () => {},
      clear: async (parentSessionKey: string) => ({
        parentSessionKey,
        activeSideKey: nextSideKey,
        hasPersistedHistory: false,
        parentRunning: false,
        parentTurnCount: 0,
        sessionChangedFiles: []
      }),
      stopForParent: async () => {}
    }

    await useAppStore.getState().selectSession(session(mainKey))
    await useAppStore.getState().ensureSideChatForActiveMain()

    // 1. setThinkingLevel rolls back sideThinkingOverrides when RPC fails (both unset and prior override).
    bridge.runtime.request = async (command, ...args) => {
      if (command === 'set_thinking_level') throw new Error('thinking RPC rejected')
      return originalRequest(command, ...args)
    }
    const okUnset = await useAppStore.getState().setThinkingLevel('high', { sessionKey: sideKey })
    assert.equal(okUnset, false)
    assert.equal(useAppStore.getState().sideThinkingOverrides[sideKey], undefined)

    useAppStore.setState((state) => ({
      sideThinkingOverrides: { ...state.sideThinkingOverrides, [sideKey]: 'low' }
    }))
    const okRestore = await useAppStore.getState().setThinkingLevel('high', { sessionKey: sideKey })
    assert.equal(okRestore, false)
    assert.equal(useAppStore.getState().sideThinkingOverrides[sideKey], 'low')

    // 2. clearActiveSideChat calls clearThreadExtensionUiMeta so a timed dialog on the old side thread
    // does not leave a stray timer or dialog behind.
    emit({
      ownerId: sideKey,
      event: {
        type: 'extension_ui_request',
        id: 'side-timed-dlg',
        method: 'confirm',
        title: 'Timed side confirm',
        timeout: 40
      }
    })
    assert.equal(useAppStore.getState().threads[sideKey]?.uiRequests.length, 1)
    const cleared = await useAppStore.getState().clearActiveSideChat()
    assert.equal(cleared, nextSideKey)
    assert.equal(useAppStore.getState().threads[sideKey], undefined)
    assert.deepEqual(useAppStore.getState().threads[nextSideKey]?.uiRequests, [])

    const { readFileSync } = await import('node:fs')
    const storeSource = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/store/useAppStore.ts'), 'utf8')
    assert.match(storeSource, /if \(prevKey && prevKey !== nextKey\) \{\s*clearThreadExtensionUiMeta\(threads\[prevKey\]\)/)
  } finally {
    if (prevSideChat === undefined) delete b.sideChat
    else b.sideChat = prevSideChat
  }
})

test('turn_start on a reload-reattached run preserves aborting/waiting_approval and increments turn counters', async () => {
  const file = 'reattached-turn-start.jsonl'
  await useAppStore.getState().selectSession(session(file))

  // Case 1: attached run in aborting phase
  const abortingRun = { phase: 'aborting' as const, turns: 2, roundTurns: 2, settled: false, attached: true as const }
  useAppStore.setState((state) => ({
    isStreaming: true,
    run: abortingRun,
    threads: {
      ...state.threads,
      [file]: { ...state.threads[file], isStreaming: true, run: abortingRun }
    }
  }))
  emit({ ownerId: file, event: { type: 'turn_start' } })
  const afterAbortTurn = useAppStore.getState().run
  assert.equal(afterAbortTurn.phase, 'aborting', 'turn_start must not overwrite aborting on an attached run')
  assert.equal(afterAbortTurn.turns, 3)
  assert.equal(afterAbortTurn.roundTurns, 3)
  assert.ok(afterAbortTurn.turnId)
  assert.equal(typeof afterAbortTurn.modelTurnStartedAt, 'number')

  // Case 2: attached run waiting on an approval dialog
  const approvalReq = { id: 'req-attached-1', method: 'confirm' as const, title: 'Approve?' }
  const waitingRun = { phase: 'waiting_approval' as const, turns: 3, roundTurns: 3, settled: false, attached: true as const }
  useAppStore.setState((state) => ({
    isStreaming: true,
    uiRequest: approvalReq,
    uiRequests: [approvalReq],
    run: waitingRun,
    threads: {
      ...state.threads,
      [file]: {
        ...state.threads[file],
        isStreaming: true,
        uiRequest: approvalReq,
        uiRequests: [approvalReq],
        run: waitingRun
      }
    }
  }))
  emit({ ownerId: file, event: { type: 'turn_start' } })
  const afterWaitTurn = useAppStore.getState().run
  assert.equal(afterWaitTurn.phase, 'waiting_approval', 'turn_start must preserve waiting_approval on an attached run')
  assert.equal(afterWaitTurn.turns, 4)
  assert.equal(afterWaitTurn.roundTurns, 4)
})

test('refreshCommands filters out internal desktop-undo-rewind while keeping ordinary commands', async () => {
  const file = 'commands-filter.jsonl'
  await useAppStore.getState().selectSession(session(file))
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'get_commands') {
      return {
        commands: [
          { name: 'desktop-rewind', source: 'extension' },
          { name: 'desktop-undo-rewind', source: 'extension' },
          { name: 'desktop-mode', source: 'extension' },
          { name: 'custom-helper', source: 'extension', description: 'User command' }
        ]
      }
    }
    return originalRequest(command, ...args)
  }
  await useAppStore.getState().refreshCommands(file)
  const names = useAppStore.getState().commands.map((command) => command.name)
  assert.equal(names.includes('desktop-undo-rewind'), false)
  assert.equal(names.includes('desktop-rewind'), false)
  assert.equal(names.includes('custom-helper'), true)
})

test('rewindToMessageEdit refuses unhandled /desktop-rewind responses without wiping transcript or sending', async () => {
  const ownerId = 'rewind-unhandled.jsonl'
  bridge.sessions.hydrate = async () => ({
    messages: [
      { role: 'user', content: 'First prompt', timestamp: 100, entryId: 'entry-1' },
      { role: 'assistant', content: 'First answer', timestamp: 200 }
    ],
    historyTruncated: false
  })
  await useAppStore.getState().selectSession(session(ownerId))
  const originalItems = useAppStore.getState().items
  const target = originalItems.find((item): item is UserItem => item.kind === 'user')
  assert.ok(target)

  for (const badResponse of [{ disposition: 'started' }, { disposition: 'queued' }, {}]) {
    const seenCommands: string[] = []
    const sentPrompts: string[] = []
    bridge.runtime.request = async (command, payload, ...rest) => {
      seenCommands.push(command)
      if (command === 'get_commands') return { commands: [{ name: 'desktop-rewind', source: 'extension' }] }
      if (command === 'prompt') {
        sentPrompts.push(String(payload?.message ?? ''))
        return badResponse
      }
      return originalRequest(command, payload, ...rest)
    }

    const ok = await useAppStore.getState().submitMessageEdit(target, 'Edited prompt')
    assert.equal(ok, false)
    assert.deepEqual(sentPrompts, ['/desktop-rewind entry-1'], 'must not send edited prompt when rewind was not handled')
    assert.equal(seenCommands.includes('get_messages'), false, 'must not reloadMessages on unhandled rewind')
    assert.equal(seenCommands.includes('get_state'), false, 'must not refreshState on unhandled rewind')
    const state = useAppStore.getState()
    assert.equal(state.items, originalItems, 'local transcript must stay intact')
    assert.equal(state.error, 'This message cannot be edited')
    assert.equal(state.toast?.text, 'This message cannot be edited')
    assert.equal(state.toast?.level, 'error')
    assert.equal(state.forking, false)
  }
})

test('agent_settled scopes error detection to the settling run so a prior failed turn cannot poison a later settle', async () => {
  const bg = 'prior-error-bg.jsonl'
  const active = 'active-viewer.jsonl'
  await useAppStore.getState().selectSession(session(bg))
  await useAppStore.getState().selectSession(session(active))

  // Run 1 fails in background conversation.
  emit({ ownerId: bg, event: { type: 'agent_start' } })
  emit({ ownerId: bg, event: { type: 'message_start', message: { role: 'user', content: 'turn 1', timestamp: 1 } } })
  emit({ ownerId: bg, event: { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 2 } } })
  emit({
    ownerId: bg,
    event: {
      type: 'message_end',
      message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'provider 500', timestamp: 3 }
    }
  })
  emit({ ownerId: bg, event: { type: 'agent_settled', aborted: false } })
  assert.equal(useAppStore.getState().threads[bg]?.run.outcome, 'failed')
  assert.equal(useAppStore.getState().threads[bg]?.notice, 'error')

  // Run 2 starts and settles cleanly without emitting a new assistant item.
  useAppStore.getState().clearToast()
  emit({ ownerId: bg, event: { type: 'agent_start' } })
  emit({ ownerId: bg, event: { type: 'message_start', message: { role: 'user', content: '/noop', timestamp: 4 } } })
  emit({ ownerId: bg, event: { type: 'agent_settled', aborted: false } })
  assert.equal(useAppStore.getState().threads[bg]?.run.outcome, 'completed', 'prior failed turn must not poison run 2')
  assert.equal(useAppStore.getState().threads[bg]?.notice, 'unread')
  assert.equal(useAppStore.getState().toast?.level, 'info')

  // Run without runId (reload-reattached): error before latest user does not poison settle,
  // while error after latest user still fails.
  const attachedFile = 'prior-error-attached.jsonl'
  await useAppStore.getState().selectSession(session(attachedFile))
  useAppStore.setState((state) => {
    const base = state.threads[attachedFile]
    const items: ThreadItem[] = [
      { id: 'u1', kind: 'user', text: 'first', images: [], timestamp: 1, order: 1 },
      { id: 'a1', kind: 'assistant', blocks: [], stopReason: 'error', error: 'boom', streaming: false, timestamp: 2, order: 2 },
      { id: 'u2', kind: 'user', text: 'second', images: [], timestamp: 3, order: 3 }
    ]
    const attachedRun = { phase: 'working' as const, turns: 1, settled: false, attached: true as const }
    return {
      items,
      isStreaming: true,
      run: attachedRun,
      threads: { ...state.threads, [attachedFile]: { ...base, items, isStreaming: true, run: attachedRun } }
    }
  })
  emit({ ownerId: attachedFile, event: { type: 'agent_settled', aborted: false } })
  assert.equal(useAppStore.getState().run.outcome, 'completed')

  // Error assistant AFTER latest user item on an attached run still settles as failed.
  useAppStore.setState((state) => {
    const base = state.threads[attachedFile]
    const items: ThreadItem[] = [
      ...base.items,
      { id: 'a2', kind: 'assistant', blocks: [], stopReason: 'error', error: 'boom2', streaming: false, timestamp: 4, order: 4 }
    ]
    const attachedRun = { phase: 'working' as const, turns: 1, settled: false, attached: true as const }
    return {
      items,
      isStreaming: true,
      run: attachedRun,
      threads: { ...state.threads, [attachedFile]: { ...base, items, isStreaming: true, run: attachedRun } }
    }
  })
  emit({ ownerId: attachedFile, event: { type: 'agent_settled', aborted: false } })
  assert.equal(useAppStore.getState().run.outcome, 'failed')

  // A trailing steering user bubble after an error assistant on an attached run must NOT mask the failure.
  useAppStore.setState((state) => {
    const base = state.threads[attachedFile]
    const items: ThreadItem[] = [
      ...base.items,
      { id: 'u-steer', kind: 'user', text: 'wait, check X too', images: [], steering: true, timestamp: 5, order: 5 }
    ]
    const attachedRun = { phase: 'working' as const, turns: 1, settled: false, attached: true as const }
    return {
      items,
      isStreaming: true,
      run: attachedRun,
      threads: { ...state.threads, [attachedFile]: { ...base, items, isStreaming: true, run: attachedRun } }
    }
  })
  emit({ ownerId: attachedFile, event: { type: 'agent_settled', aborted: false } })
  assert.equal(useAppStore.getState().run.outcome, 'failed')
})

test('rekeyThread fork/clone branch resets error, uiRequest/uiRequests, queue, retry, and run state', async () => {
  const source = 'fork-dirty-source.jsonl'
  const branch = 'fork-dirty-branch.jsonl'
  await useAppStore.getState().selectSession(session(source))
  const dialog = { id: 'dlg-parent', method: 'confirm' as const, title: 'Parent dialog' }
  const dirtyRun = { phase: 'idle' as const, turns: 3, settled: true, outcome: 'failed' as const, durationMs: 5000 }
  const dirtyRetry = { attempt: 2, maxAttempts: 3, delayMs: 1000, retryAt: Date.now() + 1000, errorMessage: '429' }
  useAppStore.setState((state) => ({
    error: 'Parent failed',
    uiRequest: dialog,
    uiRequests: [dialog],
    queue: { steering: ['steer-1'], followUp: ['follow-1'] },
    retry: dirtyRetry,
    run: dirtyRun,
    threads: {
      ...state.threads,
      [source]: {
        ...state.threads[source],
        error: 'Parent failed',
        uiRequest: dialog,
        uiRequests: [dialog],
        queue: { steering: ['steer-1'], followUp: ['follow-1'] },
        retry: dirtyRetry,
        run: dirtyRun,
        isStreaming: true
      }
    }
  }))

  rekey({ from: source, to: branch, replace: false })
  const state = useAppStore.getState()
  const forked = state.threads[branch]
  assert.ok(forked)
  assert.equal(forked.error, undefined)
  assert.equal(forked.uiRequest, undefined)
  assert.deepEqual(forked.uiRequests, [])
  assert.deepEqual(forked.queue, { steering: [], followUp: [] })
  assert.equal(forked.retry, undefined)
  assert.equal(forked.isStreaming, false)
  assert.deepEqual(forked.run, { phase: 'idle', turns: 0, settled: true })
  // Parent retains its own state intact.
  assert.equal(state.threads[source]?.error, 'Parent failed')
  assert.equal(state.threads[source]?.uiRequests.length, 1)
})

test('background settle toast escapes $ patterns, and compaction tracks canonical keys, clears run.compaction, and exempts LRU', async () => {
  // 1. Background-settle toast preserves `$&` and `$$` literally in conversation titles.
  const dollarFile = 'dollar-title.jsonl'
  const viewedFile = 'viewer-chat.jsonl'
  useAppStore.setState({
    sessions: [
      { ...session(dollarFile), name: 'Fix $& and $$ price' },
      session(viewedFile)
    ]
  })
  await useAppStore.getState().selectSession(session(viewedFile))
  emit({ ownerId: dollarFile, event: { type: 'agent_start' } })
  emit({ ownerId: dollarFile, event: { type: 'agent_settled', aborted: false } })
  assert.equal(useAppStore.getState().toast?.text, 'Fix $& and $$ price finished')

  // 2. compactionInFlight normalizes keys via threadKey and migrates on rekeyThread,
  // and successful compact() clears run.compaction even if Pi skips compaction_end.
  await useAppStore.getState().newChat()
  const draftKey = useAppStore.getState().draftId!
  const promotedKey = 'compacted-promoted.jsonl'
  const compactGate = Promise.withResolvers<unknown>()
  const compactStarted = Promise.withResolvers<void>()
  let compactRpcCount = 0
  bridge.runtime.request = async (command, ...args) => {
    if (command === 'get_commands') return { commands: [] }
    if (command === 'compact') {
      compactRpcCount += 1
      compactStarted.resolve()
      return compactGate.promise
    }
    return originalRequest(command, ...args)
  }

  const firstCompact = useAppStore.getState().compact(undefined, draftKey)
  await compactStarted.promise
  emit({ ownerId: draftKey, event: { type: 'compaction_start', reason: 'manual' } })
  rekey({ from: draftKey, to: promotedKey, replace: true })
  assert.ok(useAppStore.getState().threads[promotedKey]?.run.compaction)

  // Duplicate compact() against the promoted file key must be rejected while first is in flight.
  const duplicate = await useAppStore.getState().compact(undefined, promotedKey)
  assert.equal(duplicate, false)
  assert.equal(compactRpcCount, 1, 'duplicate compact across rekey must not issue a second compact RPC')
  assert.equal(useAppStore.getState().toast?.text, 'Context compaction is already running')

  // Resolve compact without emitting compaction_end -> run.compaction must still clear.
  compactGate.resolve({})
  assert.equal(await firstCompact, true)
  assert.equal(useAppStore.getState().threads[promotedKey]?.run.compaction, undefined)

  // 3. enforceSessionLru exempts an inactive loaded thread with active run.compaction.
  const compactingKey = 'lru-compacting.jsonl'
  const makeLoaded = (text: string, compacting = false) => ({
    ...useAppStore.getState().threads[viewedFile],
    items: [{ id: `u-${text}`, kind: 'user' as const, text, images: [], timestamp: 1, order: 1 }],
    historyLoaded: true,
    isStreaming: false,
    run: {
      phase: 'idle' as const,
      turns: 1,
      settled: true,
      ...(compacting ? { compaction: { reason: 'manual', startedAt: 1, startedMonotonicAt: 1 } } : {})
    },
    version: 2
  })
  const lruThreads: Record<string, ReturnType<typeof makeLoaded>> = {
    [compactingKey]: makeLoaded('compacting', true)
  }
  touchSessionLru(compactingKey)
  for (let i = 1; i <= 4; i += 1) {
    const k = `lru-other-${i}.jsonl`
    lruThreads[k] = makeLoaded(`other-${i}`)
    touchSessionLru(k)
  }
  const afterLru = enforceSessionLru(lruThreads, viewedFile, 2)
  assert.equal(afterLru[compactingKey].items.length, 1, 'active run.compaction must exempt thread from LRU eviction')
  assert.equal(afterLru['lru-other-1.jsonl'].items.length, 0)
  assert.equal(afterLru['lru-other-2.jsonl'].items.length, 0)
})
