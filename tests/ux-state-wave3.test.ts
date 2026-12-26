import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type {
  AppSettings,
  PiEvent,
  RuntimeRekey,
  RuntimeStartOptions,
  RuntimeStatus,
  SessionMeta
} from '@shared/types'
import { THEME_PRESETS, presetPalette } from '../src/shared/theme-presets'
import { contrastRatio } from '../src/renderer/src/lib/accent-ink'
import {
  loadComposerDrafts,
  saveComposerDrafts
} from '../src/renderer/src/lib/composer-drafts'
import { formatClock, formatDayBucket } from '../src/renderer/src/lib/format'
import { extractPlan } from '../src/renderer/src/lib/plan'
import { applyEvent, type AssistantItem, type ThreadItem, type ToolItem } from '../src/renderer/src/lib/thread'
import { getFileSearchStats, invalidateFileSearchWalk, searchWorkspaceFiles } from '../src/main/file-search'
import { getGitStats, readFileDiff, readPatch, readStatus, stopGitHelpers } from '../src/main/git'

/* ------------------------------------------------------------------ *
 * Browser/preload harness for store-level Wave 3 regression tests.
 * ------------------------------------------------------------------ */

const rootStyle = new Map<string, string>()
const rootDataset: Record<string, string> = {}
const localValues = new Map<string, string>()

;(globalThis as unknown as { document: unknown }).document = {
  documentElement: {
    dataset: rootDataset,
    style: {
      setProperty: (name: string, value: string) => {
        rootStyle.set(name, value)
      },
      removeProperty: (name: string) => {
        rootStyle.delete(name)
      }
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

const storageMock = {
  getItem: (key: string) => localValues.get(key) ?? null,
  setItem: (key: string, value: string) => {
    localValues.set(key, value)
  },
  removeItem: (key: string) => {
    localValues.delete(key)
  },
  clear: () => {
    localValues.clear()
  }
}
;(globalThis as unknown as { localStorage: unknown }).localStorage = storageMock

let emitRekey: (change: RuntimeRekey) => void = () => {}
let emitNotificationOpen: ((payload: { sessionKey: string; reply?: string }) => void | Promise<void>) | undefined
let emitTrayOpen: ((payload: { key: string }) => void | Promise<void>) | undefined

let listedSessions: SessionMeta[] = []
let removeSessionOk = true
const settingsPatchBehavior: (patch: Partial<AppSettings>) => Promise<AppSettings> = async (patch) => ({
  ...useAppStore.getState().settings,
  ...patch
})

const ok = <T,>(value: T) => Promise.resolve(value)

const bridge = {
  app: {
    info: () => ok({ forcedTheme: undefined, platform: 'win32' }),
    setTheme: () => ok(undefined),
    getSystemFonts: () => ok([]),
    onNotificationOpen: (handler: (payload: { sessionKey: string; reply?: string }) => void | Promise<void>) => {
      emitNotificationOpen = handler
      return () => {
        emitNotificationOpen = undefined
      }
    }
  },
  tray: {
    setConversations: () => {},
    onOpenConversation: (handler: (payload: { key: string }) => void | Promise<void>) => {
      emitTrayOpen = handler
      return () => {
        emitTrayOpen = undefined
      }
    }
  },
  settings: {
    get: () => ok({ workspaces: [], activeWorkspaceId: null, theme: 'dark', language: 'en' }),
    patch: (patch: Partial<AppSettings>) => settingsPatchBehavior(patch)
  },
  runtime: {
    start: (_options: RuntimeStartOptions) => ok({ ok: true }),
    stop: () => ok(undefined),
    has: () => ok(false),
    onEvent: (_handler: (event: PiEvent) => void) => () => {},
    onStatus: (_handler: (status: RuntimeStatus) => void) => () => {},
    onRekey: (handler: (change: RuntimeRekey) => void) => {
      emitRekey = handler
      return () => {}
    },
    request: () => ok({}),
    respondUi: () => ok(undefined)
  },
  sessions: {
    list: () => ok(listedSessions),
    remove: () => ok(removeSessionOk),
    read: () => ok({ messages: [], historyTruncated: false })
  },
  workspaces: { pick: () => ok(undefined), add: () => ok({}) },
  git: { status: () => ok({ isRepo: false }) },
  fs: { search: () => ok([]) },
  sideChat: { stopForParent: () => ok(undefined) }
}

;(globalThis as unknown as { window: unknown }).window = {
  pi: bridge,
  location: { search: '' },
  localStorage: storageMock,
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  addEventListener: () => {},
  removeEventListener: () => {},
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout
}

const { accessibleAccentText, applyAppearance, useAppStore } = await import('../src/renderer/src/store/useAppStore')

const readSource = (relativePath: string) =>
  readFileSync(path.resolve(process.cwd(), relativePath), 'utf8')

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = hex.replace(/^#/, '')
  return {
    r: Number.parseInt(clean.slice(0, 2), 16),
    g: Number.parseInt(clean.slice(2, 4), 16),
    b: Number.parseInt(clean.slice(4, 6), 16)
  }
}

await useAppStore.getState().bootstrap()
assert.equal(useAppStore.getState().error, undefined, 'bootstrap must complete without error')

/* ------------------------------------------------------------------ *
 * #78 Item 1: persistPromotedDraft preserves links across projects,
 * stamps the promoted thread's own workspace, and deleteSession drops
 * promoted rescue drafts.
 * ------------------------------------------------------------------ */

test('#78-1: promoting a draft in Project B preserves Project A promoted link and stamps promoted thread workspace', async () => {
  const prev = useAppStore.getState()
  localValues.clear()
  const wsA = { id: 'ws-a', path: 'C:/proj-a', name: 'A', lastOpenedAt: 1 }
  const wsB = { id: 'ws-b', path: 'C:/proj-b', name: 'B', lastOpenedAt: 2 }
  const draftA = 'draft:promo-a'
  const draftB = 'draft:promo-b'
  const fileA = 'C:/sessions/promo-a.jsonl'
  const fileB = 'C:/sessions/promo-b.jsonl'

  try {
    useAppStore.setState({
      workspace: wsA,
      settings: { ...prev.settings, workspaces: [wsA, wsB] },
      draftId: draftA,
      activeSessionFile: undefined,
      drafts: {
        [draftA]: { text: 'unsent in A', images: [] },
        [draftB]: { text: 'unsent in B', images: [] }
      },
      threads: {
        [draftA]: {
          ...prev.threads[prev.draftId ?? '']!,
          items: [],
          status: { phase: 'ready', cwd: wsA.path },
          run: { phase: 'idle', turns: 0, settled: true },
          isStreaming: false,
          clientKey: 'ck-a',
          uiRequests: [],
          uiStatuses: [],
          uiWidgets: [],
          queue: { steering: [], followUp: [] },
          forkTargets: [],
          agentMode: 'default',
          models: [],
          thinkingLevels: [],
          commands: [],
          transport: 'connected',
          version: 1
        },
        [draftB]: {
          ...prev.threads[prev.draftId ?? '']!,
          items: [],
          status: { phase: 'ready', cwd: wsB.path },
          run: { phase: 'idle', turns: 0, settled: true },
          isStreaming: false,
          clientKey: 'ck-b',
          uiRequests: [],
          uiStatuses: [],
          uiWidgets: [],
          queue: { steering: [], followUp: [] },
          forkTargets: [],
          agentMode: 'default',
          models: [],
          thinkingLevels: [],
          commands: [],
          transport: 'connected',
          version: 1
        }
      }
    })

    // Promote draft A while viewing workspace A.
    emitRekey({ from: draftA, to: fileA, reason: 'start' })
    let saved = loadComposerDrafts(storageMock)
    assert.equal(saved.promotedDrafts?.[fileA], draftA)
    assert.equal(saved.lastDraftKeys[wsA.id], draftA)
    assert.equal(saved.drafts[draftA]?.text, 'unsent in A')

    // Promote background draft B (whose cwd is wsB) while STILL viewing workspace A!
    emitRekey({ from: draftB, to: fileB, reason: 'start' })
    saved = loadComposerDrafts(storageMock)
    assert.equal(saved.promotedDrafts?.[fileA], draftA, 'Project A promoted link must not be wiped')
    assert.equal(saved.promotedDrafts?.[fileB], draftB, 'Project B promoted link must be recorded')
    assert.equal(saved.lastDraftKeys[wsA.id], draftA, 'Project A lastDraftKey must remain draftA')
    assert.equal(saved.lastDraftKeys[wsB.id], draftB, 'Project B lastDraftKey must be stamped on wsB, not wsA')

    // Deleting promoted session fileA cleans up its promoted link, mirror draft, and lastDraftKey.
    removeSessionOk = true
    listedSessions = [{ id: 's-a', file: fileA, cwd: wsA.path, createdAt: 1, updatedAt: 1, messageCount: 0 }]
    useAppStore.setState({ sessions: listedSessions })
    await useAppStore.getState().deleteSession(fileA)
    saved = loadComposerDrafts(storageMock)
    assert.equal(saved.promotedDrafts?.[fileA], undefined, 'deleted promoted link must be cleared')
    assert.equal(saved.drafts[draftA], undefined, 'orphaned rescue mirror draft must be removed')
    assert.equal(saved.promotedDrafts?.[fileB], draftB, 'unrelated project promoted link must remain')
    assert.equal(saved.lastDraftKeys[wsB.id], draftB)
  } finally {
    listedSessions = []
    useAppStore.setState(prev)
  }
})

/* ------------------------------------------------------------------ *
 * #78 Item 2: openWorkspace preserves live/in-flight draft threads
 * and does not collide with already-promoted draft aliases.
 * ------------------------------------------------------------------ */

test('#78-2: openWorkspace reuses live draft thread and avoids colliding with promoted draft alias', async () => {
  const prev = useAppStore.getState()
  localValues.clear()
  const wsA = { id: 'ws-live-a', path: 'C:/live-a', name: 'LiveA', lastOpenedAt: 1 }
  const wsB = { id: 'ws-live-b', path: 'C:/live-b', name: 'LiveB', lastOpenedAt: 2 }
  const liveDraft = 'draft:live-inflight'
  const promotedDraft = 'draft:already-promoted'
  const promotedFile = 'C:/sessions/already-promoted.jsonl'

  try {
    saveComposerDrafts(
      {
        drafts: { [liveDraft]: { text: 'pending', images: [] } },
        lastDraftKeys: { [wsA.id]: liveDraft }
      },
      storageMock
    )
    const userItem: ThreadItem = {
      id: 'u-live',
      kind: 'user',
      text: 'still streaming prompt',
      images: [],
      timestamp: 100,
      order: 1
    }
    useAppStore.setState({
      workspace: wsB,
      settings: { ...prev.settings, workspaces: [wsA, wsB] },
      activeSessionFile: undefined,
      draftId: 'draft:other',
      threads: {
        [liveDraft]: {
          items: [userItem],
          run: { phase: 'queued', turns: 0, settled: false },
          isStreaming: true,
          transport: 'connected',
          uiRequests: [],
          clientKey: 'ck-live',
          uiStatuses: [],
          uiWidgets: [],
          queue: { steering: [], followUp: [] },
          status: { phase: 'starting', cwd: wsA.path },
          forkTargets: [],
          agentMode: 'default',
          models: [],
          thinkingLevels: [],
          commands: [],
          version: 2,
          notice: 'unread'
        }
      }
    })

    await useAppStore.getState().openWorkspace(wsA, undefined, 'project-switch')
    let next = useAppStore.getState()
    assert.equal(next.draftId, liveDraft)
    assert.equal(next.items.length, 1, 'live draft items must not be clobbered by emptyThread')
    assert.equal(next.isStreaming, true, 'live draft streaming state must be preserved')
    assert.equal(next.threads[liveDraft]?.notice, undefined, 'opening clears notice')

    // Case 2: promoted draft alias still present in lastDraftKeys.
    useAppStore.setState({
      workspace: wsB,
      draftId: promotedDraft,
      activeSessionFile: undefined,
      threads: {
        ...next.threads,
        [promotedDraft]: {
          items: [],
          run: { phase: 'idle', turns: 0, settled: true },
          isStreaming: false,
          transport: 'connected',
          uiRequests: [],
          clientKey: 'ck-promoted',
          uiStatuses: [],
          uiWidgets: [],
          queue: { steering: [], followUp: [] },
          status: { phase: 'ready', cwd: wsB.path },
          forkTargets: [],
          agentMode: 'default',
          models: [],
          thinkingLevels: [],
          commands: [],
          version: 1
        }
      },
      drafts: { [promotedDraft]: { text: 'typed before switch', images: [] } }
    })
    emitRekey({ from: promotedDraft, to: promotedFile, reason: 'start' })
    // Switch away to wsA then back to wsB without sessionFile.
    await useAppStore.getState().openWorkspace(wsA, undefined, 'project-switch')
    await useAppStore.getState().openWorkspace(wsB, undefined, 'project-switch')
    next = useAppStore.getState()
    assert.equal(
      next.activeSessionFile,
      promotedFile,
      'empty promoted draft must be reused via its canonical session file instead of splitting across an aliased draftId'
    )
    assert.equal(next.draftId, undefined)

    // If the promoted session is already settled with completed messages, openWorkspace mints a fresh unaliased draft.
    useAppStore.setState((state) => ({
      threads: {
        ...state.threads,
        [promotedFile]: {
          ...state.threads[promotedFile]!,
          items: [userItem],
          run: { phase: 'idle', turns: 1, settled: true },
          isStreaming: false
        }
      }
    }))
    await useAppStore.getState().openWorkspace(wsA, undefined, 'project-switch')
    await useAppStore.getState().openWorkspace(wsB, undefined, 'project-switch')
    next = useAppStore.getState()
    assert.equal(next.activeSessionFile, undefined)
    assert.ok(next.draftId && next.draftId !== promotedDraft, 'stale promoted alias must be ignored in favor of a fresh draft')
  } finally {
    useAppStore.setState(prev)
  }
})

/* ------------------------------------------------------------------ *
 * #78 Item 3: archiveSession clears thread.notice + bound side notice,
 * and Sidebar buildAttentionSignature excludes side & archived keys.
 * ------------------------------------------------------------------ */

test('#78-3: archiveSession clears in-memory thread and side notices, and Sidebar excludes side/archived keys from attention', async () => {
  const prev = useAppStore.getState()
  const mainFile = 'C:/sessions/arch-main.jsonl'
  const sideFile = 'C:/sessions/_side-chats/arch-side.jsonl'
  try {
    useAppStore.setState({
      sessions: [{ id: 'arch-1', file: mainFile, cwd: 'C:/proj', createdAt: 1, updatedAt: 2, messageCount: 2 }],
      settings: { ...prev.settings, archivedSessions: [] },
      activeSessionFile: undefined,
      sideByMainKey: { [mainFile]: sideFile },
      sideParentByKey: { [sideFile]: mainFile },
      sideNotices: { [sideFile]: 'unread' },
      sessionNotices: { [mainFile]: 'error' },
      threads: {
        [mainFile]: {
          items: [],
          run: { phase: 'idle', turns: 1, settled: true },
          isStreaming: false,
          transport: 'connected',
          uiRequests: [],
          clientKey: 'ck-arch-main',
          uiStatuses: [],
          uiWidgets: [],
          queue: { steering: [], followUp: [] },
          status: { phase: 'ready', cwd: 'C:/proj' },
          forkTargets: [],
          agentMode: 'default',
          models: [],
          thinkingLevels: [],
          commands: [],
          version: 1,
          notice: 'error'
        },
        [sideFile]: {
          items: [],
          run: { phase: 'idle', turns: 1, settled: true },
          isStreaming: false,
          transport: 'connected',
          uiRequests: [],
          clientKey: 'ck-arch-side',
          uiStatuses: [],
          uiWidgets: [],
          queue: { steering: [], followUp: [] },
          status: { phase: 'ready', cwd: 'C:/proj' },
          forkTargets: [],
          agentMode: 'default',
          models: [],
          thinkingLevels: [],
          commands: [],
          version: 1,
          notice: 'unread'
        }
      }
    })

    await useAppStore.getState().archiveSession(mainFile)
    const after = useAppStore.getState()
    assert.equal(after.threads[mainFile]?.notice, undefined, 'archived main thread must clear notice')
    assert.equal(after.threads[sideFile]?.notice, undefined, 'bound side thread must clear notice')
    assert.equal(after.sideNotices[sideFile], undefined, 'bound sideNotices entry must be deleted')
    assert.equal(after.sessionNotices[mainFile], undefined, 'persisted sessionNotice must be cleared')

    // The attention signature skips side-chat keys and archived files. It is
    // `lib/sidebar-view.ts` that builds it now, not the component, so the guard
    // is read where it lives.
    const sidebarView = readSource('src/renderer/src/lib/sidebar-view.ts')
    assert.match(sidebarView, /if \(isSideSessionKey\(key\)\) continue/)
    assert.match(sidebarView, /if \(hasArchived && archivedFiles\.has\(archiveSessionKey\(key\)\)\) continue/)
    assert.match(sidebarView, /if \(isSideSessionKey\(file\)\) continue/)
    assert.match(sidebarView, /if \(hasArchived && archivedFiles\.has\(archiveSessionKey\(file\)\)\) continue/)
  } finally {
    useAppStore.setState(prev)
  }
})

/* ------------------------------------------------------------------ *
 * #78 Item 4: extractPlan incremental streaming & todo fast path,
 * UsageBar & ExtensionDialog narrow/memoized selectors.
 * ------------------------------------------------------------------ */

test('#78-4: extractPlan incrementally parses streaming checklists in O(delta) and preserves identity across prose deltas', () => {
  // Build a real streaming transcript via applyEvent so changedThreadItemsFrom marks tail index.
  let items: ThreadItem[] = applyEvent([], {
    type: 'message_end',
    message: { role: 'user', content: 'Make a plan', timestamp: 1 }
  })
  items = applyEvent(items, { type: 'message_start', message: { role: 'assistant', timestamp: 2 } })
  items = applyEvent(items, {
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '- [x] First step\n- [ ] Second step\n' }
  })

  const plan1 = extractPlan(items, 5)
  assert.ok(plan1)
  assert.equal(plan1.done, 1)
  assert.equal(plan1.total, 2)

  // Stream 500 prose deltas on the same message: plan identity must stay identical and fast.
  for (let i = 0; i < 500; i += 1) {
    items = applyEvent(items, {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: `word${i} ` }
    })
  }
  const plan2 = extractPlan(items, 5)
  assert.equal(plan2, plan1, 'prose deltas after a streaming checklist keep the same Plan reference')

  // Appending a third checklist line updates the plan incrementally.
  items = applyEvent(items, {
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '\n- [ ] Third step' }
  })
  const plan3 = extractPlan(items, 5)
  assert.equal(plan3?.total, 3)
  assert.equal(plan3?.entries[2]?.text, 'Third step')

  // CRLF streaming chunks (including split \r / \n boundaries) must not drop steps.
  let crlfItems: ThreadItem[] = applyEvent([], {
    type: 'message_end',
    message: { role: 'user', content: 'CRLF plan', timestamp: 20 }
  })
  crlfItems = applyEvent(crlfItems, { type: 'message_start', message: { role: 'assistant', timestamp: 21 } })
  crlfItems = applyEvent(crlfItems, {
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '- [x] Alpha\r\n- [ ] Beta\r' }
  })
  const crlfMid = extractPlan(crlfItems, 1)
  assert.equal(crlfMid?.total, 2, 'split \\r boundary tail line must match checklist')
  assert.equal(crlfMid?.entries[1]?.text, 'Beta')
  crlfItems = applyEvent(crlfItems, {
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '\n- [ ] Gamma\r\nMore text' }
  })
  const crlfFull = extractPlan(crlfItems, 1)
  assert.equal(crlfFull?.total, 3, 'CRLF completed chunk must preserve all 3 steps')
  assert.deepEqual(
    crlfFull?.entries.map((e) => e.text),
    ['Alpha', 'Beta', 'Gamma']
  )

  // Todo plan fast path keeps identity across trailing streaming assistant deltas,
  // and still rescans if an earlier non-tail item changes even with same toolsRevision.
  const todoItem: ToolItem = {
    id: 'todo-fast',
    kind: 'tool',
    toolCallId: 'todo-fast',
    toolName: 'desktop_todo',
    args: { items: [{ text: 'Alpha', status: 'in_progress' }, { text: 'Beta', status: 'pending' }] },
    status: 'ok',
    timestamp: 10,
    order: 1
  }
  const streamA: AssistantItem = {
    id: 'stream-a',
    kind: 'assistant',
    blocks: [{ type: 'text', text: 'Working...' }],
    streaming: true,
    timestamp: 11,
    order: 2
  }
  const streamB: AssistantItem = {
    ...streamA,
    blocks: [{ type: 'text', text: 'Working... more tokens' }]
  }
  const todo1 = extractPlan([todoItem, streamA], 9)
  const todo2 = extractPlan([todoItem, streamB], 9)
  assert.ok(todo1)
  assert.equal(todo2, todo1)

  // Mutating an earlier assistant item via applyEvent (changedThreadItemsFrom < tailIndex)
  // must NOT stay stuck on the stale tail fast path even when toolsRevision is unchanged.
  const earlier1: AssistantItem = {
    id: 'a-earlier',
    kind: 'assistant',
    blocks: [{ type: 'text', text: '- [ ] Old 1\n- [ ] Old 2' }],
    streaming: false,
    timestamp: 30,
    order: 1
  }
  const tailStreaming: AssistantItem = {
    id: 'a-tail',
    kind: 'assistant',
    blocks: [{ type: 'text', text: 'tail prose' }],
    streaming: true,
    timestamp: 31,
    order: 2
  }
  const beforeEarlierEdit = applyEvent([earlier1, tailStreaming], {
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '!' }
  })
  assert.equal(extractPlan(beforeEarlierEdit, 42)?.entries[0]?.text, 'Old 1')
  const editedEarlier: ThreadItem[] = [
    { ...earlier1, blocks: [{ type: 'text', text: '- [x] New 1\n- [ ] New 2' }] },
    beforeEarlierEdit[1]
  ]
  assert.equal(extractPlan(editedEarlier, 42)?.entries[0]?.text, 'New 1')

  // Verify UsageBar no longer subscribes to useSessionViewSlice and ExtensionDialog uses memoized selectors.
  const usageBar = readSource('src/renderer/src/components/UsageBar.tsx')
  assert.equal(usageBar.includes('useSessionViewSlice'), false, 'UsageBar must not subscribe to full useSessionViewSlice')
  assert.match(usageBar, /usageMetricsSignature/)
  const extDialog = readSource('src/renderer/src/components/ExtensionDialog.tsx')
  assert.match(extDialog, /useAppStore\(selectPendingUiSignature\)/)
  assert.match(extDialog, /useAppStore\(selectActiveConversationTitle\)/)
})

/* ------------------------------------------------------------------ *
 * #78 Items 5 & 6: source assertions for SettingsScreen & macOS labels
 * ------------------------------------------------------------------ */

test('#78-5/6: ShortcutsList, GeneralSettings, and SettingsScreen clean up timers and preserve Shift+Ctrl+F & macOS glyphs', () => {
  const shortcutsList = readSource('src/renderer/src/components/ShortcutsList.tsx')
  assert.match(shortcutsList, /formatPlatformShortcut\(t\('Include Ctrl or Alt'\), platform\)/)
  const general = readSource('src/renderer/src/components/settings/GeneralSettings.tsx')
  assert.match(general, /formatPlatformShortcut\(t\('Press Ctrl\+Enter'\), info\?\.platform\)/)
  const settingsDialog = readSource('src/renderer/src/components/SettingsScreen.tsx')
  assert.match(settingsDialog, /if \(retryTimer !== undefined\) window\.clearTimeout\(retryTimer\)/)
  assert.match(settingsDialog, /!event\.altKey && !event\.shiftKey && event\.key\.toLowerCase\(\) === 'f'/)
})

/* ------------------------------------------------------------------ *
 * #78 Item 7: useAppStore localized toasts/errors (togglePin,
 * deleteSession, cycleThinkingLevel)
 * ------------------------------------------------------------------ */

test('#78-7: togglePin, deleteSession, and cycleThinkingLevel localize templates and thinking levels in zh-CN', async () => {
  const prev = useAppStore.getState()
  const file = 'C:/sessions/zh-test.jsonl'
  try {
    useAppStore.setState({
      settings: { ...prev.settings, language: 'zh-CN', pinnedSessions: [] },
      sessions: [{ id: 'zh-1', file, name: '构建报告', cwd: 'C:/proj', createdAt: 1, updatedAt: 2, messageCount: 1 }],
      thinkingLevels: ['low', 'high'],
      piState: { thinkingLevel: 'low', isStreaming: false, isCompacting: false }
    })

    await useAppStore.getState().togglePin(file)
    assert.equal(useAppStore.getState().toast?.text, '已将 构建报告 置顶')
    await useAppStore.getState().togglePin(file)
    assert.equal(useAppStore.getState().toast?.text, '已取消置顶 构建报告')

    // cycleThinkingLevel localizes level names.
    await useAppStore.getState().cycleThinkingLevel(1)
    assert.equal(useAppStore.getState().toast?.text, '推理强度：高')

    // deleteSession failure localizes error template.
    removeSessionOk = false
    await useAppStore.getState().deleteSession(file)
    assert.equal(useAppStore.getState().error, '无法删除 构建报告')
  } finally {
    removeSessionOk = true
    useAppStore.setState(prev)
  }
})

/* ------------------------------------------------------------------ *
 * #78 Item 8: formatClock respects language; formatDayBucket classifies
 * today vs yesterday accurately.
 * ------------------------------------------------------------------ */

test('#78-8: formatClock honors zh-CN locale and formatDayBucket separates Today from Yesterday', () => {
  const now = new Date(2026, 10, 30, 14, 0, 0) // Nov 30, 2026 14:00
  const yesterday = new Date(2026, 10, 29, 23, 30, 0) // Nov 29, 2026 23:30
  const twoDaysAgo = new Date(2026, 10, 28, 12, 0, 0) // Nov 28, 2026 12:00

  assert.equal(formatDayBucket(now.getTime(), 'en', now), 'Today')
  assert.equal(formatDayBucket(new Date(2026, 10, 30, 0, 0, 0).getTime(), 'en', now), 'Today')
  assert.equal(formatDayBucket(yesterday.getTime(), 'en', now), 'Yesterday')
  assert.equal(formatDayBucket(new Date(2026, 10, 29, 0, 0, 0).getTime(), 'en', now), 'Yesterday')
  assert.equal(formatDayBucket(twoDaysAgo.getTime(), 'en', now), 'Earlier this week')

  const zhClock = formatClock(yesterday.getTime(), now, 'zh-CN')
  assert.match(zhClock, /11月29日|11\/29/, `expected zh-CN date formatting, got: ${zhClock}`)

  // MessageItem and Thread pass language into formatClock without introducing native title attributes.
  const msgItem = readSource('src/renderer/src/components/MessageItem.tsx')
  assert.match(msgItem, /formatClock\(item\.timestamp, undefined, clockLanguage\)/)
  const thread = readSource('src/renderer/src/components/Thread.tsx')
  assert.match(thread, /formatClock\(lastAssistant\.timestamp, undefined, clockLanguage\)/)
})

/* ------------------------------------------------------------------ *
 * #77 Item 3: Notification open/reply and tray open refresh sessions
 * once when target is missing from state.sessions before dropping.
 * ------------------------------------------------------------------ */

test('#77-3: onNotificationOpen refreshes sessions once before dropping an unrefreshed background session', async () => {
  const prev = useAppStore.getState()
  const bgFile = 'C:/sessions/bg-scheduled.jsonl'
  const selected: string[] = []
  const origSelect = useAppStore.getState().selectSession
  try {
    useAppStore.setState({
      sessions: [],
      selectSession: async (meta) => {
        selected.push(meta.file)
      }
    })
    listedSessions = [
      { id: 'bg-1', file: bgFile, name: 'Nightly run', cwd: 'C:/proj', createdAt: 1, updatedAt: 2, messageCount: 2 }
    ]
    assert.ok(emitNotificationOpen, 'notification open listener must be registered')
    await emitNotificationOpen!({ sessionKey: bgFile })
    assert.deepEqual(selected, [bgFile], 'background session should be opened after refreshSessions')

    selected.length = 0
    useAppStore.setState({ sessions: [] })
    assert.ok(emitTrayOpen, 'tray open listener must be registered')
    await emitTrayOpen!({ key: bgFile })
    assert.deepEqual(selected, [bgFile], 'tray open should also refresh once and open the session')
  } finally {
    listedSessions = []
    useAppStore.setState({ ...prev, selectSession: origSelect })
  }
})

/* ------------------------------------------------------------------ *
 * #79 Item 8: AppToast monotonic id, toastHeld across replacement,
 * persistent live region, Escape dismissal, and openFile/openSession.
 * ------------------------------------------------------------------ */

test('#79-8: showToast assigns monotonic ids and respects holdToast across replacements', async () => {
  const prev = useAppStore.getState()
  const origSetTimeout = globalThis.setTimeout
  const scheduled: Array<() => void> = []
  ;(globalThis as unknown as { setTimeout: unknown }).setTimeout = (fn: () => void) => {
    scheduled.push(fn)
    return scheduled.length as unknown as ReturnType<typeof setTimeout>
  }
  try {
    useAppStore.getState().clearToast()
    useAppStore.getState().showToast('First')
    const first = useAppStore.getState().toast
    assert.ok(first && typeof first.id === 'number')
    assert.equal(scheduled.length, 1, 'unheld toast starts auto-dismiss timer')

    useAppStore.getState().holdToast()
    useAppStore.getState().showToast('Second')
    const second = useAppStore.getState().toast
    assert.ok(second && second.id > first.id, 'replacement toast gets a strictly larger monotonic id')
    assert.equal(scheduled.length, 1, 'held toast must NOT start a new auto-dismiss timer on replacement')

    useAppStore.getState().releaseToast()
    assert.equal(scheduled.length, 2, 'releasing hold resumes auto-dismiss timer')
    useAppStore.getState().clearToast()

    // AppToast source invariants: persistent role="status", key={toast.id}, joint hold, Escape, .catch() + t(failure).
    const toastSrc = readSource('src/renderer/src/components/AppToast.tsx')
    assert.match(toastSrc, /<div className="app-toast-layer" role="status" aria-live="polite" aria-atomic="true">/)
    assert.match(toastSrc, /key=\{toast\.id\}/)
    assert.match(toastSrc, /event\.currentTarget\.contains\(event\.relatedTarget as Node \| null\)/)
    assert.match(toastSrc, /event\.key !== 'Escape'/)
    assert.match(toastSrc, /\.catch\(\(error: unknown\)/)
    assert.match(toastSrc, /replace\('\{message\}', \(\) => t\(failure\)\)/)
  } finally {
    ;(globalThis as unknown as { setTimeout: unknown }).setTimeout = origSetTimeout
    useAppStore.getState().clearToast()
    useAppStore.setState(prev)
  }
})

/* ------------------------------------------------------------------ *
 * #80 Item 1: applyAppearance computes accessible --accent-text for
 * every built-in theme preset (normal >= 4.5:1, contrast >= 7:1) and
 * removes --accent-text when not needed while keeping --accent intact.
 * ------------------------------------------------------------------ */

test('#80-1: applyAppearance derives WCAG-compliant --accent-text across all theme presets and removes it when unneeded', () => {
  const baseSettings = useAppStore.getState().settings

  for (const preset of THEME_PRESETS) {
    for (const dark of [false, true]) {
      const palette = presetPalette(preset, dark)
      for (const themeTone of ['neutral', 'contrast'] as const) {
        const floor = themeTone === 'contrast' ? 7 : 4.5
        rootStyle.clear()
        applyAppearance({
          ...baseSettings,
          theme: dark ? 'dark' : 'light',
          themeTone,
          accentColor: preset.accent,
          customBg: palette.bg,
          customFg: palette.fg
        })
        assert.equal(
          rootStyle.get('--accent'),
          preset.accent,
          `${preset.id} (${dark ? 'dark' : 'light'}) must keep --accent unchanged for filled controls`
        )
        const effectiveHex = rootStyle.get('--accent-text') ?? preset.accent
        const bgRgb = hexToRgb(palette.bg)
        const accentRgb = hexToRgb(preset.accent)
        const soft12 = {
          r: Math.round(bgRgb.r * 0.88 + accentRgb.r * 0.12),
          g: Math.round(bgRgb.g * 0.88 + accentRgb.g * 0.12),
          b: Math.round(bgRgb.b * 0.88 + accentRgb.b * 0.12)
        }
        const soft15 = {
          r: Math.round(bgRgb.r * 0.85 + accentRgb.r * 0.15),
          g: Math.round(bgRgb.g * 0.85 + accentRgb.g * 0.15),
          b: Math.round(bgRgb.b * 0.85 + accentRgb.b * 0.15)
        }
        const effectiveRgb = hexToRgb(effectiveHex)
        const canvasRatio = contrastRatio(effectiveRgb, bgRgb)
        const soft12Ratio = contrastRatio(effectiveRgb, soft12)
        const soft15Ratio = contrastRatio(effectiveRgb, soft15)
        assert.ok(
          canvasRatio >= floor && soft12Ratio >= floor && soft15Ratio >= floor,
          `${preset.id} ${dark ? 'dark' : 'light'} ${themeTone}: --accent-text (${effectiveHex}) scored canvas=${canvasRatio.toFixed(2)}, soft12=${soft12Ratio.toFixed(2)}, soft15=${soft15Ratio.toFixed(2)} < ${floor}:1`
        )
        // If raw accent already met the floor on both canvas and --accent-soft, --accent-text must be omitted.
        const rawMin = Math.min(contrastRatio(accentRgb, bgRgb), contrastRatio(accentRgb, soft15))
        if (rawMin >= floor) {
          assert.equal(
            rootStyle.has('--accent-text'),
            false,
            `${preset.id} ${dark ? 'dark' : 'light'} ${themeTone} should remove --accent-text when raw accent already clears ${floor}:1`
          )
        } else {
          assert.equal(
            rootStyle.has('--accent-text'),
            true,
            `${preset.id} ${dark ? 'dark' : 'light'} ${themeTone} must set --accent-text when raw accent (${rawMin.toFixed(2)}:1) fails ${floor}:1`
          )
        }
      }
    }
  }

  // Switching from Nord Light (needs --accent-text) back to Default Light removes --accent-text.
  applyAppearance({
    ...baseSettings,
    theme: 'light',
    themeTone: 'neutral',
    accentColor: '#88C0D0',
    customBg: '#ECEFF4'
  })
  assert.ok(rootStyle.get('--accent-text'), 'Nord Light must set --accent-text')
  applyAppearance({
    ...baseSettings,
    theme: 'light',
    themeTone: 'neutral',
    accentColor: undefined,
    customBg: undefined
  })
  assert.equal(rootStyle.has('--accent-text'), false, 'Default Light must remove --accent-text')

  // Direct helper check on pure values.
  assert.equal(accessibleAccentText(hexToRgb('#292929'), hexToRgb('#ffffff'), false, false), null)
  const githubDarkLink = accessibleAccentText(hexToRgb('#0969DA'), hexToRgb('#0D1117'), true, false)
  assert.ok(githubDarkLink)
  assert.ok(contrastRatio(hexToRgb(githubDarkLink), hexToRgb('#0D1117')) >= 4.5)
})

/* ------------------------------------------------------------------ *
 * UX Perf + Shell Audit Regression Checks:
 * - projectlessRoot filtering in notification/tray routing
 * - stopSession fallback escalation & phase preservation on abort failure
 * - file-search concurrent walk & non-empty query walk caching
 * - Thread post-settle reveal follow, jump buttons, & Sidebar SearchClock/Chats +
 * ------------------------------------------------------------------ */

test('ux-perf: notification & tray open keep live projectless conversations out of project switching', async () => {
  const prev = useAppStore.getState()
  const projectlessDir = 'C:/app-data/pi-desktop/chats'
  const draftKey = 'draft:projectless-live'
  const selectedRows: Array<{ file: string; cwd: string }> = []
  const origSelect = useAppStore.getState().selectSession
  try {
    useAppStore.setState({
      workspace: undefined,
      info: { ...(prev.info ?? {}), platform: 'win32', projectlessRoot: projectlessDir } as AppStoreInfo,
      settings: { ...prev.settings, activeWorkspaceId: null },
      sessions: [],
      threads: {
        ...prev.threads,
        [draftKey]: {
          items: [{ id: 'u-p', kind: 'user', text: 'no project chat', images: [], timestamp: 10, order: 1 }],
          run: { phase: 'working', turns: 1, settled: false, startedAt: 10 },
          isStreaming: true,
          transport: 'connected',
          uiRequests: [],
          clientKey: 'ck-projectless',
          uiStatuses: [],
          uiWidgets: [],
          queue: { steering: [], followUp: [] },
          status: { phase: 'ready', cwd: 'c:\\app-data\\pi-desktop\\chats' },
          forkTargets: [],
          agentMode: 'default',
          models: [],
          thinkingLevels: [],
          commands: [],
          version: 1
        }
      },
      selectSession: async (meta) => {
        selectedRows.push({ file: meta.file, cwd: meta.cwd })
      }
    })

    await emitNotificationOpen!({ sessionKey: draftKey })
    await emitTrayOpen!({ key: draftKey })
    assert.deepEqual(selectedRows, [
      { file: draftKey, cwd: '' },
      { file: draftKey, cwd: '' }
    ])

    // Real selectSession also treats projectlessRoot cwd as projectless without creating a workspace.
    useAppStore.setState({ selectSession: origSelect })
    await useAppStore.getState().selectSession({
      id: draftKey,
      file: draftKey,
      cwd: 'c:\\app-data\\pi-desktop\\chats',
      createdAt: 10,
      updatedAt: 10,
      messageCount: 1
    })
    assert.equal(useAppStore.getState().workspace, undefined)
  } finally {
    useAppStore.setState({ ...prev, selectSession: origSelect })
  }
})

type AppStoreInfo = NonNullable<ReturnType<typeof useAppStore.getState>['info']>

test('ux-perf: stopSession escalates to runtime.stop on abort error and preserves tool_running if both fail', async () => {
  const prev = useAppStore.getState()
  const originalRequest = bridge.runtime.request
  const runtime = bridge.runtime as typeof bridge.runtime & { stop: (key?: string) => Promise<void> }
  const originalStop = runtime.stop
  const key = 'C:/sessions/stop-recovery.jsonl'
  try {
    // 1. Live tool_running run where abort fails -> runtime.stop succeeds and settles cleanly as aborted.
    let stopCalls = 0
    bridge.runtime.request = ((command: string) => {
      if (command === 'clear_queue') return ok({ steering: [], followUp: [] })
      if (command === 'abort') return Promise.reject(new Error('abort timed out'))
      return ok({})
    }) as typeof bridge.runtime.request
    runtime.stop = async () => {
      stopCalls += 1
    }
    const runningTool: ToolItem = {
      id: 'tool-1',
      kind: 'tool',
      toolCallId: 'call-1',
      toolName: 'bash',
      status: 'running',
      order: 2
    }
    useAppStore.setState((state) => ({
      activeSessionFile: key,
      draftId: undefined,
      isStreaming: true,
      run: { phase: 'tool_running', turns: 1, settled: false, runId: 'run-1' },
      items: [runningTool],
      threads: {
        ...state.threads,
        [key]: {
          ...state.threads[state.draftId ?? Object.keys(state.threads)[0]!]!,
          items: [runningTool],
          isStreaming: true,
          run: { phase: 'tool_running', turns: 1, settled: false, runId: 'run-1' },
          status: { phase: 'ready', cwd: 'C:/proj' },
          transport: 'connected',
          uiRequests: [],
          uiStatuses: [],
          uiWidgets: [],
          queue: { steering: [], followUp: [] },
          forkTargets: [],
          agentMode: 'default',
          models: [],
          thinkingLevels: [],
          commands: [],
          clientKey: 'ck-stop-1',
          version: 1
        }
      }
    }))

    await useAppStore.getState().stopSession(key)
    assert.equal(stopCalls, 1)
    assert.equal(useAppStore.getState().run.phase, 'idle')
    assert.equal(useAppStore.getState().run.settled, true)
    assert.equal(useAppStore.getState().run.outcome, 'aborted')
    assert.equal(useAppStore.getState().isStreaming, false)
    assert.equal((useAppStore.getState().items[0] as ToolItem).status, 'aborted')

    // 2. Live tool_running run where BOTH abort AND runtime.stop reject -> preserve tool_running instead of clobbering to working.
    runtime.stop = async () => {
      throw new Error('still running')
    }
    useAppStore.setState((state) => ({
      isStreaming: true,
      run: { phase: 'tool_running', turns: 1, settled: false, runId: 'run-2' },
      items: [runningTool],
      threads: {
        ...state.threads,
        [key]: {
          ...state.threads[key]!,
          items: [runningTool],
          isStreaming: true,
          run: { phase: 'tool_running', turns: 1, settled: false, runId: 'run-2' }
        }
      }
    }))
    await useAppStore.getState().stopSession(key)
    assert.equal(useAppStore.getState().run.phase, 'tool_running')
    assert.equal(useAppStore.getState().run.settled, false)

    // 3. Post-ensure pre-agent_start abort error (!runId) must still settle aborted, never wedge in working.
    useAppStore.setState((state) => ({
      isStreaming: true,
      run: { phase: 'queued', turns: 0, settled: false },
      items: [],
      threads: {
        ...state.threads,
        [key]: {
          ...state.threads[key]!,
          items: [],
          isStreaming: true,
          run: { phase: 'queued', turns: 0, settled: false }
        }
      }
    }))
    await useAppStore.getState().stopSession(key)
    assert.equal(useAppStore.getState().run.phase, 'idle')
    assert.equal(useAppStore.getState().run.settled, true)
    assert.equal(useAppStore.getState().run.outcome, 'aborted')
    assert.equal(useAppStore.getState().isStreaming, false)
  } finally {
    bridge.runtime.request = originalRequest
    runtime.stop = originalStop
    useAppStore.setState(prev)
  }
})

test('ux-perf: searchWorkspaceFiles caches completed non-empty walks for subsequent typed queries', async () => {
  const temp = realpathSync(tmpdir())
  const root = mkdtempSync(path.join(temp, 'pi-desktop-wave3-fsearch-'))
  try {
    mkdirSync(path.join(root, 'nested', 'alpha'), { recursive: true })
    mkdirSync(path.join(root, 'nested', 'beta'), { recursive: true })
    writeFileSync(path.join(root, 'nested', 'alpha', 'one.ts'), 'export const one = 1\n')
    writeFileSync(path.join(root, 'nested', 'beta', 'two.ts'), 'export const two = 2\n')
    writeFileSync(path.join(root, 'root.md'), '# root\n')
    invalidateFileSearchWalk()

    const before = getFileSearchStats()
    const first = await searchWorkspaceFiles(root, 'nested')
    const mid = getFileSearchStats()
    assert.equal(mid.walks - before.walks, 1)
    assert.deepEqual(first.entries.map((entry) => entry.name).sort(), ['one.ts', 'two.ts'])

    const second = await searchWorkspaceFiles(root, 'alpha')
    const third = await searchWorkspaceFiles(root, 'root.md')
    const after = getFileSearchStats()
    assert.equal(after.walks - mid.walks, 0, 'follow-up typed queries must reuse cached walk')
    assert.equal(after.reused - mid.reused, 2)
    assert.deepEqual(second.entries.map((entry) => entry.name), ['one.ts'])
    assert.deepEqual(third.entries.map((entry) => entry.name), ['root.md'])
  } finally {
    invalidateFileSearchWalk()
    rmSync(realpathSync(root), { recursive: true, force: true })
  }
})

test('ux-perf: Thread reveal scroll follow, bidirectional scroll jumps, and Sidebar SearchClock + flat Chats guard', () => {
  const streamingText = readSource('src/renderer/src/components/conversation/StreamingText.tsx')
  assert.match(streamingText, /export const ThreadRevealContext = createContext<ThreadRevealController \| null>\(null\)/)
  assert.match(streamingText, /controller\.noteRevealStep\(\)/)

  const thread = readSource('src/renderer/src/components/Thread.tsx')
  assert.match(thread, /<ThreadRevealContext\.Provider value=\{revealController\}>/)
  assert.match(thread, /const revealing = activeRevealsRef\.current\.size > 0 \|\| revealGraceRef\.current/)
  assert.match(thread, /stickRef\.current && \(shrank \|\| isStreamingRef\.current \|\| revealing\) && distance > 1/)
  // One chevron at a time: the way back to the latest is what a reader who has
  // scrolled away wants, and the way to the top replaces it only from the
  // bottom — a conversation scrolled into the middle drew both at once.
  assert.match(thread, /const showJumpBottom = !atBottom/)
  assert.match(thread, /const showJumpTop = !showJumpBottom && !atTop/)
  assert.doesNotMatch(thread, /const showJumpTop = !atTop\b/)
  assert.doesNotMatch(thread, /scrollDirection/)

  const sidebar = readSource('src/renderer/src/components/Sidebar.tsx')
  assert.match(sidebar, /toDiskConversationRow/)
  assert.doesNotMatch(sidebar, /sessions\.map\(\(session\) => \(\{ \.\.\.session, onDisk: true \}\)\)/)
  assert.match(sidebar, /function SearchClock\(/)
  assert.match(
    sidebar,
    /sidebarGroupBy === 'flat' \? \(\s*<button\s+className="sidebar__section-action"\s+disabled=\{!workspace && \(statusPhase === 'error' \|\| statusPhase === 'stopped'\)\}/
  )
})

test('ux-perf: refreshGit upgrades in-flight counts:false reads via lineCounts, dedupes lineCounts, and honors maxAgeMs', async () => {
  const prev = useAppStore.getState()
  const gitBridge = bridge.git as typeof bridge.git & {
    lineCounts?: (expectedRoot?: string) => Promise<Record<string, { added: number; removed: number }>>
  }
  const originalStatus = bridge.git.status
  const originalLineCounts = gitBridge.lineCounts
  const ws = { id: 'git-dedup-ws', path: 'C:/work/git-dedup', name: 'GitDedup', lastOpenedAt: 1 }
  let statusCalls = 0
  let lineCountCalls = 0
  const pendingStatus = Promise.withResolvers<{
    isRepo: boolean
    root: string
    branch: string
    detached: boolean
    ahead: number
    behind: number
    files: { path: string; index: string; worktree: string; staged: boolean; untracked: boolean }[]
    staged: number
    unstaged: number
    clean: boolean
    countsPending: boolean
  }>()
  const pendingCounts = Promise.withResolvers<Record<string, { added: number; removed: number }>>()
  try {
    useAppStore.setState({
      workspace: ws,
      settings: { ...prev.settings, workspaces: [ws], activeWorkspaceId: ws.id },
      git: undefined,
      gitReadAt: 0
    })
    bridge.git.status = () => {
      statusCalls += 1
      return pendingStatus.promise
    }
    gitBridge.lineCounts = () => {
      lineCountCalls += 1
      return pendingCounts.promise
    }

    const background = useAppStore.getState().refreshGit({ counts: false })
    const foreground = useAppStore.getState().refreshGit({ maxAgeMs: 1_500 })
    assert.equal(statusCalls, 1, 'counts:true refresh behind counts:false must reuse the in-flight git:status')

    pendingStatus.resolve({
      isRepo: true,
      root: ws.path,
      branch: 'main',
      detached: false,
      ahead: 0,
      behind: 0,
      files: [{ path: 'src/a.ts', index: ' ', worktree: 'M', staged: false, untracked: false }],
      staged: 0,
      unstaged: 1,
      clean: false,
      countsPending: true
    })
    await background
    const concurrentCounts = useAppStore.getState().ensureGitLineCounts()
    pendingCounts.resolve({ 'src/a.ts': { added: 3, removed: 1 } })
    await Promise.all([foreground, concurrentCounts])

    assert.equal(statusCalls, 1)
    assert.equal(lineCountCalls, 1, 'concurrent ensureGitLineCounts calls share one git:lineCounts read')
    assert.equal(useAppStore.getState().git?.countsPending, false)
    assert.deepEqual(
      [useAppStore.getState().git?.files[0]?.added, useAppStore.getState().git?.files[0]?.removed],
      [3, 1]
    )

    // Fresh maxAgeMs read costs 0 processes; explicit refreshGit() still refreshes.
    await useAppStore.getState().refreshGit({ maxAgeMs: 1_500 })
    assert.equal(statusCalls, 1)

    bridge.git.status = () => {
      statusCalls += 1
      return ok({ isRepo: false })
    }
    await useAppStore.getState().refreshGit()
    assert.equal(statusCalls, 2)
  } finally {
    bridge.git.status = originalStatus
    gitBridge.lineCounts = originalLineCounts
    useAppStore.setState(prev)
  }
})

test('ux-perf: stopSession bounds clear_queue timeout and dispatches abort even when clear_queue fails or errors', async () => {
  const prev = useAppStore.getState()
  const originalRequest = bridge.runtime.request
  const key = 'stop-abort-order.jsonl'
  try {
    await useAppStore.getState().selectSession({
      id: 'stop-order',
      file: key,
      cwd: 'C:/work/stop-order',
      preview: 'run',
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1
    })

    // 1. Returned queueError still delivers abort before surfacing the queue error.
    const seen: { command: string; timeout?: number }[] = []
    useAppStore.setState((state) => ({
      isStreaming: true,
      run: { phase: 'working', turns: 1, settled: false, runId: 'run-stop-1' },
      threads: {
        ...state.threads,
        [key]: {
          ...state.threads[key]!,
          isStreaming: true,
          run: { phase: 'working', turns: 1, settled: false, runId: 'run-stop-1' }
        }
      }
    }))
    bridge.runtime.request = (command: string, _payload?: unknown, timeout?: number) => {
      seen.push({ command, timeout })
      if (command === 'clear_queue') return ok({ steering: [], followUp: [], queueError: 'queue failed' })
      return ok({})
    }
    await useAppStore.getState().stopSession(key)
    assert.deepEqual(
      seen.map((entry) => entry.command),
      ['clear_queue', 'abort'],
      'queueError must not skip sending abort'
    )
    assert.ok((seen[0]?.timeout ?? 99_999) <= 2_000, 'clear_queue on stop must use a bounded timeout')
    assert.equal(useAppStore.getState().threads[key]?.error, 'queue failed')

    // 2. Rejected clear_queue still delivers abort before entering fallback error handling.
    seen.length = 0
    useAppStore.setState((state) => ({
      isStreaming: true,
      run: { phase: 'working', turns: 1, settled: false, runId: 'run-stop-2' },
      threads: {
        ...state.threads,
        [key]: {
          ...state.threads[key]!,
          isStreaming: true,
          error: undefined,
          run: { phase: 'working', turns: 1, settled: false, runId: 'run-stop-2' }
        }
      }
    }))
    bridge.runtime.request = (command: string, _payload?: unknown, timeout?: number) => {
      seen.push({ command, timeout })
      if (command === 'clear_queue') return Promise.reject(new Error('clear_queue timed out'))
      return ok({})
    }
    await useAppStore.getState().stopSession(key)
    assert.deepEqual(seen.map((entry) => entry.command), ['clear_queue', 'abort'])
  } finally {
    bridge.runtime.request = originalRequest
    useAppStore.setState(prev)
  }
})

test('ux-perf: readStatus coalesces concurrent reads, and readFileDiff/readPatch coalesce misses and reuse cached status metadata', async () => {
  const temp = realpathSync(tmpdir())
  const root = mkdtempSync(path.join(temp, 'pi-desktop-wave3-git-'))
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    git('init', '--quiet')
    git('config', 'user.name', 'Pi Desktop test')
    git('config', 'user.email', 'pi-desktop-test@example.invalid')
    writeFileSync(path.join(root, 'tracked.txt'), 'one\ntwo\n')
    git('add', 'tracked.txt')
    git('commit', '-qm', 'initial')

    writeFileSync(path.join(root, 'tracked.txt'), 'one\ntwo\nthree\n')
    writeFileSync(path.join(root, 'untracked.txt'), 'fresh file\n')

    // Concurrent readFileDiff misses for the same file share one read: one status
    // read, and the old side comes from the warm `cat-file` child.
    const beforeCoalesce = getGitStats().spawns
    const [d1, d2] = await Promise.all([
      readFileDiff(root, 'tracked.txt'),
      readFileDiff(root, 'tracked.txt')
    ])
    const coalesceSpawns = getGitStats().spawns - beforeCoalesce
    assert.equal(coalesceSpawns, 1, 'concurrent uncached readFileDiff calls should share one status read')
    assert.equal(d1.newText, 'one\ntwo\nthree\n')
    assert.deepEqual(d1, d2)

    // Concurrent counts:false + counts:true readStatus runs git status once + diff --numstat once (2 spawns total).
    const beforeStatus = getGitStats().spawns
    const [sPlain, sCounts] = await Promise.all([
      readStatus(root, { counts: false }),
      readStatus(root, { counts: true })
    ])
    const statusSpawns = getGitStats().spawns - beforeStatus
    assert.equal(statusSpawns, 2, 'concurrent counts:false and counts:true should coalesce git status')
    assert.equal(sPlain.files.length, 2)
    assert.equal(sCounts.countsPending, false)

    // Subsequent uncached readFileDiff / readPatch reuse the readStatus snapshot under matching HEAD+index.
    writeFileSync(path.join(root, 'tracked.txt'), 'one\ntwo\nthree\nfour\n')
    const beforeSnapshotTracked = getGitStats().spawns
    const modifiedDiff = await readFileDiff(root, 'tracked.txt')
    const trackedSpawns = getGitStats().spawns - beforeSnapshotTracked
    assert.equal(trackedSpawns, 0, 'tracked readFileDiff with a fresh status snapshot reads the old side from the warm child')
    assert.equal(modifiedDiff.oldText, 'one\ntwo\n')
    assert.equal(modifiedDiff.newText, 'one\ntwo\nthree\nfour\n')

    const beforeSnapshotUntracked = getGitStats().spawns
    const untrackedDiff = await readFileDiff(root, 'untracked.txt')
    const untrackedSpawns = getGitStats().spawns - beforeSnapshotUntracked
    assert.equal(untrackedSpawns, 0, 'untracked readFileDiff with fresh status snapshot costs 0 git spawns')
    assert.equal(untrackedDiff.untracked, true)
    assert.equal(untrackedDiff.newText, 'fresh file\n')

    const beforeSinglePatch = getGitStats().spawns
    const patch = await readPatch(root, 'tracked.txt')
    const singlePatchSpawns = getGitStats().spawns - beforeSinglePatch
    assert.equal(singlePatchSpawns, 1, 'single-file readPatch with fresh status snapshot skips extra git status')
    assert.match(patch.text, /\+four/)
  } finally {
    // The warm child holds this repository until it is stopped.
    await stopGitHelpers()
    await rm(realpathSync(root), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

test('ux-perf: Sidebar caches normalized search fields with useDeferredValue and exposes project popup ARIA, while TaskPanel/ReviewView pass git freshness window', () => {
  const sidebar = readSource('src/renderer/src/components/Sidebar.tsx')
  assert.match(sidebar, /useDeferredValue/)
  assert.match(sidebar, /const sessionLowerFields = new WeakMap<SessionMeta, readonly \[string, string, string\]>\(\)/)
  assert.match(sidebar, /const deferredSearchNeedle = useDeferredValue\(searchNeedle\)/)
  assert.match(sidebar, /className="project__icon-control"[\s\S]{0,240}?aria-haspopup="dialog"[\s\S]{0,80}?aria-expanded=\{open\}/)
  assert.match(sidebar, /className="icon-btn project__action-btn"[\s\S]{0,200}?aria-haspopup="menu"[\s\S]{0,80}?aria-expanded=\{open\}/)

  const taskPanel = readSource('src/renderer/src/components/TaskPanel.tsx')
  assert.match(taskPanel, /readGitStatus\(PROJECT_GIT_FRESH_MS\)/)

  const reviewView = readSource('src/renderer/src/components/ReviewView.tsx')
  assert.match(reviewView, /if \(active\) void refreshGit\(\{ maxAgeMs: PROJECT_GIT_FRESH_MS \}\)/)
})
