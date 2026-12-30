import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { AppSettings, SessionMeta, Workspace } from '@shared/types'

/**
 * Startup and switching, driven through the real store.
 *
 * Three rules are pinned here:
 *
 * - The project on screen follows the conversation at once. It used to wait for
 *   the `activeWorkspaceId` write, so a New chat or a Git read during that
 *   round trip used the folder of the conversation the reader had just left.
 * - A view-only change during that write no longer discards it, while a newer
 *   *project* change still owns the answer.
 * - A new chat keeps the project's unsent draft: an unwritten chat has no row
 *   in the sidebar, so moving the "new chat" pointer used to strand its text.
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
// Frames are queued, not run inline: a test that feeds live events needs a
// queued frame to survive until it can call a store action that drains it.
const rafQueue: Array<() => void> = []
function flushFrames(): void {
  while (rafQueue.length > 0) rafQueue.shift()?.()
}
;(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (
  callback: () => void
) => {
  rafQueue.push(callback)
  return rafQueue.length
}
;(globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = () => {}

const ok = <T,>(value: T) => Promise.resolve(value)

const BASE_SETTINGS: AppSettings = {
  workspaces: [],
  hiddenProjects: [],
  projectOrder: [],
  archivedSessions: [],
  pinnedSessions: [],
  lastSessions: [],
  activeWorkspaceId: null
} as unknown as AppSettings

/** What the next `settings.patch` resolves to; tests replace it per case. */
let patchHandler: (patch: Record<string, unknown>) => Promise<AppSettings> = async () => BASE_SETTINGS
let listHandler: () => Promise<SessionMeta[]> = async () => []
let addHandler: (path: string) => Promise<{ workspace: Workspace; settings: AppSettings }> = async (value) => ({
  workspace: { id: 'added', path: value, name: value, lastOpenedAt: 1 },
  settings: BASE_SETTINGS
})

/** The runtime listeners `bootstrap` installs; the live-event test feeds them. */
let runtimeEventHandlers: Array<(payload: unknown) => void> = []

const bridge = {
  app: {
    info: () => ok({ forcedTheme: undefined }),
    setTheme: () => ok(undefined),
    getSystemFonts: () => ok([])
  },
  settings: {
    get: () => ok(BASE_SETTINGS),
    patch: (patch: Record<string, unknown>) => patchHandler(patch)
  },
  runtime: {
    ensure: () => ok({ ok: true }),
    start: () => ok({ ok: true }),
    has: () => ok(false),
    stop: () => ok(undefined),
    onEvent: (handler: (payload: unknown) => void) => {
      runtimeEventHandlers.push(handler)
      return () => {
        runtimeEventHandlers = runtimeEventHandlers.filter((existing) => existing !== handler)
      }
    },
    onStatus: () => () => {},
    onRekey: () => () => {},
    onQueue: () => () => {},
    request: () => ok({}),
    respondUi: () => ok(undefined)
  },
  sessions: {
    list: () => listHandler(),
    hydrate: () => ok({ messages: [], historyTruncated: false }),
    read: () => ok({ messages: [], historyTruncated: false })
  },
  workspaces: {
    add: (value: string) => addHandler(value),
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

const P1: Workspace = { id: 'p1', path: 'C:/one', name: 'One', lastOpenedAt: 1 }
const P2: Workspace = { id: 'p2', path: 'C:/two', name: 'Two', lastOpenedAt: 2 }
const P3: Workspace = { id: 'p3', path: 'C:/three', name: 'Three', lastOpenedAt: 3 }

function settingsWith(active: Workspace | null, workspaces: Workspace[]): AppSettings {
  return { ...BASE_SETTINGS, workspaces, activeWorkspaceId: active?.id ?? null }
}

function session(file: string, cwd: string, id: string): SessionMeta {
  return { id, file, cwd, preview: id, updatedAt: 1, messageCount: 0 }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/** Reset the slices these cases read without taking apart the whole store. */
function reset(slice: Partial<ReturnType<typeof useAppStore.getState>>): void {
  useAppStore.setState({
    threads: {},
    sessions: [],
    workspace: undefined,
    activeSessionFile: undefined,
    draftId: undefined,
    items: [],
    drafts: {},
    toast: undefined,
    composerText: undefined,
    composerTexts: {},
    composerInsert: undefined,
    composerInserts: {},
    ...slice
  })
}

test('the project follows the selected conversation before the settings write returns', async () => {
  const settings = settingsWith(P1, [P1, P2])
  const gate = deferred<AppSettings>()
  const patches: Record<string, unknown>[] = []
  patchHandler = (patch) => {
    patches.push(patch)
    return gate.promise
  }
  const inP1 = session('C:/one/a.jsonl', P1.path, 'a')
  const inP2 = session('C:/two/b.jsonl', P2.path, 'b')
  reset({ settings, workspace: P1, sessions: [inP1, inP2], draftId: 'draft:start' })

  const pending = useAppStore.getState().selectSession(inP2)

  // The view and the project move together: no window in which the transcript
  // is P2's while `workspace` still names P1.
  assert.equal(useAppStore.getState().workspace?.id, P2.id)
  assert.equal(useAppStore.getState().activeSessionFile, inP2.file)
  assert.deepEqual(patches, [{ activeWorkspaceId: P2.id }], 'one write, for the project that is now open')

  // A view-only change during the round trip must not drop the answer.
  await useAppStore.getState().newChat()
  assert.equal(useAppStore.getState().status.cwd, P2.path, 'a new chat starts in the conversation folder')

  gate.resolve(settingsWith(P2, [P1, P2]))
  await pending
  assert.equal(useAppStore.getState().settings.activeWorkspaceId, P2.id)
  assert.equal(useAppStore.getState().workspace?.id, P2.id)
})

test('a new chat drains the queued frame before it snapshots the threads it leaves', async () => {
  patchHandler = async (patch) => ({ ...BASE_SETTINGS, ...patch } as AppSettings)
  // Bootstrap installs the runtime listener the way the app does; it is the
  // only door to live events and it is idempotent.
  await useAppStore.getState().bootstrap()
  assert.ok(runtimeEventHandlers.length > 0, 'the runtime listener was not installed')

  const settings = settingsWith(P1, [P1])
  const open = session('C:/one/open.jsonl', P1.path, 'open')
  reset({
    settings,
    workspace: P1,
    sessions: [open],
    activeSessionFile: open.file,
    threads: {}
  })

  const emit = (event: Record<string, unknown>): void => {
    for (const handler of runtimeEventHandlers) handler({ ownerId: open.file, event })
  }
  emit({
    type: 'message_start',
    message: { role: 'assistant', content: [], timestamp: 1 }
  })
  emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'hello' }
  })

  await useAppStore.getState().newChat()

  // The frame those two records queued belongs to the conversation being left.
  // A snapshot taken before the drain rebuilt `threads` from the map that
  // predates them, so the message vanished with it.
  const kept = useAppStore.getState().threads[open.file]
  const assistants = kept?.items.filter((item) => item.kind === 'assistant') ?? []
  assert.equal(assistants.length, 1, 'the queued message was dropped with the map the snapshot carried')

  // And later records still reach the bubble that was already on screen.
  emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' world' }
  })
  flushFrames()
  const assistant = useAppStore
    .getState()
    .threads[open.file]?.items.find((item) => item.kind === 'assistant')
  assert.ok(assistant && assistant.kind === 'assistant')
  assert.equal(assistant.blocks[0]?.type === 'text' ? assistant.blocks[0].text : '', 'hello world')
})

test('a conversation in a secondary folder keeps its project and registers nothing', async () => {
  const project: Workspace = {
    id: 'p1',
    path: 'C:/one',
    name: 'One',
    lastOpenedAt: 1,
    folders: ['C:/one', 'C:/one/docs']
  }
  const settings = settingsWith(project, [project])
  const patches: Record<string, unknown>[] = []
  patchHandler = (patch) => {
    patches.push(patch)
    return Promise.resolve(settings)
  }
  const inDocs = session('C:/one/docs/d.jsonl', 'C:/one/docs', 'docs')
  reset({ settings, workspace: project, sessions: [inDocs], draftId: 'draft:start' })

  await useAppStore.getState().selectSession(inDocs)

  // A secondary folder belongs to the project that lists it. Matching only the
  // primary `path` synthesized a `session-*` project for the folder, so opening
  // this conversation registered a second project beside the one it is in.
  assert.equal(useAppStore.getState().workspace?.id, project.id, 'the folder resolved to another project')
  assert.deepEqual(patches, [], 'opening the conversation wrote a project registration')
  assert.deepEqual(
    useAppStore.getState().settings.workspaces.map((item) => item.id),
    [project.id]
  )
})

test('a newer project change owns the settings answer of an older one', async () => {
  const settings = settingsWith(P1, [P1, P2, P3])
  const gates: Array<{ promise: Promise<AppSettings>; resolve: (value: AppSettings) => void }> = []
  patchHandler = () => {
    const gate = deferred<AppSettings>()
    gates.push(gate)
    return gate.promise
  }
  const inP1 = session('C:/one/a.jsonl', P1.path, 'a')
  const inP2 = session('C:/two/b.jsonl', P2.path, 'b')
  const inP3 = session('C:/three/c.jsonl', P3.path, 'c')
  reset({ settings, workspace: P1, sessions: [inP1, inP2, inP3], draftId: 'draft:start' })

  const first = useAppStore.getState().selectSession(inP2)
  const second = useAppStore.getState().selectSession(inP3)
  assert.equal(gates.length, 2, 'each project change owns its own write')
  assert.equal(useAppStore.getState().workspace?.id, P3.id)

  // The older answer lands first and must not pull the project back to P2.
  gates[0]!.resolve(settingsWith(P2, [P1, P2, P3]))
  await first
  assert.equal(useAppStore.getState().workspace?.id, P3.id)
  assert.notEqual(useAppStore.getState().settings.activeWorkspaceId, P2.id)

  gates[1]!.resolve(settingsWith(P3, [P1, P2, P3]))
  await second
  assert.equal(useAppStore.getState().settings.activeWorkspaceId, P3.id)
})

test('a project switch overtaken by a view change reports that it did not switch', async () => {
  const settings = settingsWith(P1, [P1, P2])
  const add = deferred<{ workspace: Workspace; settings: AppSettings }>()
  addHandler = () => add.promise
  patchHandler = async (patch) => ({ ...settings, ...patch } as AppSettings)
  const inP1 = session('C:/one/a.jsonl', P1.path, 'a')
  reset({ settings, workspace: P1, sessions: [inP1], draftId: 'draft:start' })

  const switching = useAppStore.getState().switchProject(P2.path, { allowWhileRunning: true })
  // The reader starts a new chat while the project is being opened.
  await useAppStore.getState().newChat()
  add.resolve({ workspace: P2, settings: settingsWith(P2, [P1, P2]) })

  assert.equal(await switching, undefined, 'the caller must be able to see that the switch lost')
  assert.equal(useAppStore.getState().workspace?.id, P1.id, 'the project the reader was in stays')
})

test('a new chat keeps the unsent draft of a chat Pi has never written', async () => {
  const settings = settingsWith(P1, [P1])
  patchHandler = async (patch) => ({ ...settings, ...patch } as AppSettings)
  reset({ settings, workspace: P1 })

  await useAppStore.getState().newChat()
  const draftKey = useAppStore.getState().draftId
  assert.ok(draftKey?.startsWith('draft:'), 'a new chat starts as a draft')
  useAppStore.getState().insertIntoComposer('a long prompt still being written')
  assert.equal(useAppStore.getState().drafts[draftKey!]?.text, 'a long prompt still being written')

  // Ctrl+N in the same chat: the prompt must survive the "new" chat.
  await useAppStore.getState().newChat()
  assert.equal(useAppStore.getState().draftId, draftKey, 'the unsent prompt keeps its chat')
  assert.equal(useAppStore.getState().drafts[draftKey!]?.text, 'a long prompt still being written')

  // Leaving for a written conversation and coming back through New chat finds
  // it again instead of opening a blank box.
  const written = session('C:/one/written.jsonl', P1.path, 'written')
  reset({
    settings,
    workspace: P1,
    sessions: [written],
    threads: useAppStore.getState().threads,
    drafts: useAppStore.getState().drafts
  })
  await useAppStore.getState().selectSession(written)
  assert.equal(useAppStore.getState().activeSessionFile, written.file)
  await useAppStore.getState().newChat()
  assert.equal(useAppStore.getState().draftId, draftKey, 'the project remembers its unsent draft')
  assert.equal(useAppStore.getState().drafts[draftKey!]?.text, 'a long prompt still being written')
})

test('an unreadable conversation list keeps the last one instead of freezing the launch', async () => {
  const listed = [session('C:/one/a.jsonl', P1.path, 'a')]
  const settings = settingsWith(P1, [P1])
  reset({ settings, workspace: P1, sessions: listed })
  listHandler = async () => {
    throw new Error('Reading the conversation list took too long.')
  }

  await useAppStore.getState().refreshSessions()
  assert.deepEqual(useAppStore.getState().sessions, listed, 'the list on screen is kept')
  assert.equal(useAppStore.getState().toast?.level, 'warning', 'the reader is told the list could not be read')
})

/* ------------------------------------------------------------------ *
 * The two component rules that have no store action of their own.
 * ------------------------------------------------------------------ */

const rendererRoot = path.resolve(process.cwd(), 'src', 'renderer', 'src')

test('the sidebar reveal retries until the row exists', () => {
  const source = readFileSync(path.join(rendererRoot, 'components', 'Sidebar.tsx'), 'utf8')
  // Marking the reveal done before the scroll happened made it a one-shot that
  // a session refresh could cancel.
  assert.match(
    source,
    /if \(!row\) return[\s\S]{0,160}rememberSeenReveal\(key, identity\)/,
    'the reveal must mark itself done only after the row was scrolled into view'
  )
  assert.match(
    source,
    /row\.scrollIntoView\(\{ block: 'nearest' \}\)\s*\n\s*rememberSeenReveal\(key, identity\)/,
    'the reveal marked itself done before it scrolled'
  )
})

test('a project edit is written onto the workspace that is current after the await', () => {
  const source = readFileSync(path.join(rendererRoot, 'components', 'Sidebar.tsx'), 'utf8')
  assert.match(source, /function patchActiveWorkspace\(/, 'the sidebar lost its re-read helper')
  assert.match(source, /patchActiveWorkspace\(project\.id, \{ icon:/)
  assert.match(source, /patchActiveWorkspace\(projectId, \{ name \}\)/)
  assert.doesNotMatch(
    source,
    /setState\(\{ workspace: \{ \.\.\.workspace,/,
    'a captured workspace is written back after the await'
  )
  assert.match(
    source,
    /const switched = await switchProject\(project\.path[^)]*\)\s*\n\s*if \(switched === undefined\) return/,
    'New chat in this project must stop when the switch lost'
  )
})

test('clearing a side chat asks before it drops an unsent prompt', () => {
  const header = readFileSync(
    path.join(rendererRoot, 'components', 'side-chat', 'SideChatHeader.tsx'),
    'utf8'
  )
  assert.doesNotMatch(header, /if \(sideItemCount > 0\) \{/, 'the clear still asks only when rows exist')
  assert.match(
    header,
    /const handleRequestClear = \(\) => \{[\s\S]{0,500}?setConfirmClearOpen\(true\)/,
    'the clear no longer asks before it starts a fresh side chat'
  )
})

test('a side prompt that could not be sent goes back to the composer', () => {
  const panel = readFileSync(
    path.join(rendererRoot, 'components', 'side-chat', 'SideChatPanel.tsx'),
    'utf8'
  )
  assert.match(
    panel,
    /const originMainKey = draftKeyOf\(useAppStore\.getState\(\)\)[\s\S]{0,1400}?accepted = await sendSidePrompt\(cleanPrompt, \{ sideSessionKey: resolvedKey \}\)[\s\S]{0,500}?if \(!accepted\) \{\s*insertIntoComposer\(cleanPrompt, 'append', originMainKey \|\| undefined\)\s*\}/,
    'the /side prompt is dropped or sent back to the wrong composer when the side chat refuses it'
  )
})
