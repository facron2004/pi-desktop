import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type {
  AppSettings,
  ExtensionUiRequest,
  PiEvent,
  RuntimeEnsureOptions,
  RuntimeStatus,
  SessionMeta,
  Workspace
} from '@shared/types'
import { goalBadge, goalCanToggleRun } from '../src/shared/goal-display'
import { collectProjects, migrateProjectOrder } from '../src/renderer/src/lib/projects'
import { projectIconEmoji } from '../src/renderer/src/lib/project-icons'
import { PROJECT_ICON_EMOJIS } from '../src/renderer/src/lib/project-icon-data'
import { transcriptOf, type ThreadItem } from '../src/renderer/src/lib/thread'
import { sessionMarkdown } from '../src/renderer/src/lib/session-markdown'
import { clearSessionCache, searchSessions } from '../src/main/sessions'

/* ------------------------------------------------------------------ *
 * Browser/preload harness for Wave 4 store regression tests.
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
  visibilityState: 'visible',
  hasFocus: () => true,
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

const ok = <T,>(value: T) => Promise.resolve(value)

const P1: Workspace = { id: 'p1', path: 'C:/wave4-p1', name: 'Project One', lastOpenedAt: 1 }
const P2: Workspace = { id: 'p2', path: 'C:/wave4-p2', name: 'Project Two', lastOpenedAt: 2 }
const P3: Workspace = { id: 'p3', path: 'C:/wave4-p3', name: 'Project Three', lastOpenedAt: 3 }

const BASE_SETTINGS = {
  workspaces: [P1, P2, P3],
  hiddenProjects: [],
  projectOrder: [P1.path, P2.path, P3.path],
  archivedSessions: [],
  pinnedSessions: [],
  lastSessions: [],
  activeWorkspaceId: P1.id,
  language: 'en'
} as unknown as AppSettings

let emitEvent: (event: PiEvent & { ownerId?: string }) => void = () => {}
let patchHandler: (patch: Partial<AppSettings>) => Promise<AppSettings> = async (patch) => ({
  ...useAppStore.getState().settings,
  ...patch
})
let gitStatusHandler: (cwd: string) => Promise<{ isRepo: boolean; branch?: string; files?: unknown[] }> = async () => ({
  isRepo: false
})
let ensureHandler: (options: RuntimeEnsureOptions) => Promise<{ ok: boolean; error?: string }> = async () => ({
  ok: true
})
let requestHandler: (command: string, payload?: unknown) => Promise<unknown> = async () => ({})
let respondUiHandler: (id: string, response: unknown, ownerId?: string) => Promise<void> = async () => {}
let exportHtmlCalls = 0

const bridge = {
  app: {
    info: () => ok({ forcedTheme: undefined, platform: 'win32' }),
    setTheme: () => ok(undefined),
    getSystemFonts: () => ok([])
  },
  settings: {
    get: () => ok(BASE_SETTINGS),
    patch: (patch: Partial<AppSettings>) => patchHandler(patch)
  },
  runtime: {
    ensure: (options: RuntimeEnsureOptions) => ensureHandler(options),
    start: () => ok({ ok: true }),
    has: () => ok(false),
    stop: () => ok(undefined),
    onEvent: (handler: (event: PiEvent & { ownerId?: string }) => void) => {
      emitEvent = handler
      return () => {}
    },
    onStatus: (_handler: (payload: { ownerId?: string; status: RuntimeStatus }) => void) => () => {},
    onRekey: () => () => {},
    onQueue: () => () => {},
    request: (command: string, payload?: unknown) => requestHandler(command, payload),
    respondUi: (id: string, response: unknown, ownerId?: string) => respondUiHandler(id, response, ownerId)
  },
  sessions: {
    list: () => ok([] as SessionMeta[]),
    hydrate: () => ok({ messages: [], historyTruncated: false }),
    exportHtml: () => {
      exportHtmlCalls += 1
      return ok({ cancelled: true, path: '' })
    }
  },
  workspaces: {
    add: (value: string) => ok({ workspace: { ...P1, path: value }, settings: BASE_SETTINGS }),
    pick: () => ok(undefined)
  },
  git: { status: (cwd: string) => gitStatusHandler(cwd) },
  fs: { search: () => ok([]) }
}

;(globalThis as unknown as { window: unknown }).window = {
  pi: bridge,
  location: { search: '' },
  localStorage: storageMock,
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  addEventListener: () => {},
  removeEventListener: () => {},
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  dispatchEvent: () => true
}

const { extensionUiReceivedAt, useAppStore } = await import('../src/renderer/src/store/useAppStore')

await useAppStore.getState().bootstrap()

const readSource = (relativePath: string) =>
  readFileSync(path.resolve(process.cwd(), relativePath), 'utf8')

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/* ------------------------------------------------------------------ *
 * #126 #1: Cross-project selectSession awaits settings:patch before
 * refreshGit(); FileTree & TextSearch gate on workspaceSynced.
 * ------------------------------------------------------------------ */

test('#126-1: cross-project selectSession waits for settings.patch before refreshGit and drops stale project git refreshes', async () => {
  const prev = useAppStore.getState()
  const origPatch = patchHandler
  const origGit = gitStatusHandler
  try {
    const gitCalls: string[] = []
    const gates: Array<{ promise: Promise<AppSettings>; resolve: (v: AppSettings) => void }> = []
    patchHandler = () => {
      const gate = deferred<AppSettings>()
      gates.push(gate)
      return gate.promise
    }
    gitStatusHandler = async (cwd: string) => {
      gitCalls.push(cwd)
      return { isRepo: true, branch: `branch:${cwd}`, files: [] }
    }

    const inP2: SessionMeta = { id: 's2', file: 'C:/wave4-p2/s2.jsonl', cwd: P2.path, preview: 'p2', updatedAt: 1, messageCount: 0 }
    const inP3: SessionMeta = { id: 's3', file: 'C:/wave4-p3/s3.jsonl', cwd: P3.path, preview: 'p3', updatedAt: 2, messageCount: 0 }
    useAppStore.setState({
      settings: { ...BASE_SETTINGS, activeWorkspaceId: P1.id },
      workspace: P1,
      git: undefined,
      sessions: [inP2, inP3],
      threads: {},
      draftId: 'draft:start-w4',
      activeSessionFile: undefined
    })

    const first = useAppStore.getState().selectSession(inP2)
    assert.equal(useAppStore.getState().workspace?.id, P2.id, 'workspace updates synchronously')
    assert.deepEqual(gitCalls, [], 'refreshGit must wait until settings.patch updates activeWorkspaceId')

    // Supersede with P3 before P2 settles.
    const second = useAppStore.getState().selectSession(inP3)
    assert.equal(gates.length, 2)
    assert.deepEqual(gitCalls, [], 'neither cross-project click fires git:status before settings.patch')

    // Resolving P2 late must not trigger git:status or revert settings.
    gates[0]!.resolve({ ...BASE_SETTINGS, activeWorkspaceId: P2.id })
    await first
    assert.deepEqual(gitCalls, [], 'stale P2 settings resolution must not call refreshGit')

    // Resolving P3 triggers git:status for P3 once activeWorkspaceId matches.
    gates[1]!.resolve({ ...BASE_SETTINGS, activeWorkspaceId: P3.id })
    await second
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(gitCalls, [P3.path])
    assert.equal(useAppStore.getState().git?.branch, `branch:${P3.path}`)

    // Source checks for FileTree & TextSearch workspace synchronization.
    const fileTree = readSource('src/renderer/src/components/FileTree.tsx')
    assert.match(fileTree, /const workspaceSynced = useAppStore\(/)
    assert.match(fileTree, /if \(!root \|\| !workspaceSynced\) return/)
    const textSearch = readSource('src/renderer/src/components/TextSearch.tsx')
    assert.match(textSearch, /const workspaceSynced = useAppStore\(/)
    assert.match(textSearch, /if \(!workspaceSynced\) return/)
  } finally {
    patchHandler = origPatch
    gitStatusHandler = origGit
    useAppStore.setState(prev)
  }
})

/* ------------------------------------------------------------------ *
 * The project painted when a conversation opens is the project the
 * settings write names, even when two projects claim its folder.
 * ------------------------------------------------------------------ */

test('opening a conversation in a folder two projects claim paints the owner it persists', async () => {
  const prev = useAppStore.getState()
  const origPatch = patchHandler
  try {
    // A settings file written before the claim was refused: the open project
    // names the folder as its secondary, another project owns it as its
    // primary. `workspaceOfSession` (and trust) resolve that folder to the
    // primary owner, so the view must move there too.
    const owner: Workspace = {
      id: 'owner',
      path: 'C:/wave4-claimed',
      name: 'Owner',
      lastOpenedAt: 3
    }
    const claimant: Workspace = {
      id: 'claimant',
      path: 'C:/wave4-claimant',
      name: 'Claimant',
      lastOpenedAt: 4,
      folders: ['C:/wave4-claimed']
    }
    const settings = {
      ...BASE_SETTINGS,
      workspaces: [claimant, owner],
      projectOrder: [claimant.path, owner.path],
      activeWorkspaceId: claimant.id
    } as AppSettings
    const written: Array<Partial<AppSettings>> = []
    patchHandler = async (patch) => {
      written.push(patch)
      return { ...settings, ...patch }
    }
    const inClaimed: SessionMeta = {
      id: 's-claimed',
      file: 'C:/wave4-claimed/s.jsonl',
      cwd: 'C:/wave4-claimed',
      preview: 'claimed',
      updatedAt: 1,
      messageCount: 0
    }
    useAppStore.setState({
      settings,
      workspace: claimant,
      git: undefined,
      gitReadAt: 0,
      sessions: [inClaimed],
      threads: {},
      draftId: 'draft:start-claimed',
      activeSessionFile: undefined
    })

    await useAppStore.getState().selectSession(inClaimed)

    // The view used to ask only whether the *open* project's own folder list
    // matched the conversation, so it stayed on the secondary claimant while
    // the settings write named the owner — the header and New chat on one
    // project, Git, file roots and the next launch on another.
    assert.equal(useAppStore.getState().workspace?.id, owner.id, 'the view stayed on the secondary claimant')
    assert.deepEqual(written.map((patch) => patch.activeWorkspaceId), [owner.id])
    assert.equal(useAppStore.getState().settings.activeWorkspaceId, owner.id)
  } finally {
    patchHandler = origPatch
    useAppStore.setState(prev)
  }
})

test('a conversation in a folder only the stale open project claims registers and paints the same project', async () => {
  const prev = useAppStore.getState()
  const origPatch = patchHandler
  try {
    // `settings` (another window's write, or a refresh) no longer says the
    // open project claims this folder, while the workspace object on screen
    // still does. The old predicate trusted the stale list, painted nothing,
    // and let the write register a brand-new project beside it.
    const open: Workspace = { id: 'open', path: 'C:/wave4-open', name: 'Open', lastOpenedAt: 4 }
    const stale: Workspace = { ...open, folders: ['C:/wave4-fresh'] }
    const settings = {
      ...BASE_SETTINGS,
      workspaces: [open],
      projectOrder: [open.path],
      activeWorkspaceId: open.id
    } as AppSettings
    patchHandler = async (patch) => ({ ...settings, ...patch })
    const inFresh: SessionMeta = {
      id: 's-fresh',
      file: 'C:/wave4-fresh/s.jsonl',
      cwd: 'C:/wave4-fresh',
      preview: 'fresh',
      updatedAt: 1,
      messageCount: 0
    }
    useAppStore.setState({
      settings,
      workspace: stale,
      git: undefined,
      gitReadAt: 0,
      sessions: [inFresh],
      threads: {},
      draftId: 'draft:start-fresh',
      activeSessionFile: undefined
    })

    await useAppStore.getState().selectSession(inFresh)

    const state = useAppStore.getState()
    assert.equal(state.workspace?.path, 'C:/wave4-fresh', 'the conversation folder did not become the project')
    assert.equal(
      state.workspace?.id,
      state.settings.activeWorkspaceId,
      'the project on screen and the persisted one disagree'
    )
    assert.ok(
      state.settings.workspaces.some((workspace) => workspace.id === state.workspace?.id),
      'the painted project is not the one that was registered'
    )
  } finally {
    patchHandler = origPatch
    useAppStore.setState(prev)
  }
})

/* ------------------------------------------------------------------ *
 * #126 #2: Prewarmed draft refreshState keeps owner = draftKey and
 * ensureRuntime refreshes commands when adopting a prewarmed draft.
 * ------------------------------------------------------------------ */

test('#126-2: prewarmed draft refreshState avoids phantom JSONL owner and adoption triggers refreshCommands', async () => {
  const prev = useAppStore.getState()
  const origEnsure = ensureHandler
  const origRequest = requestHandler
  try {
    const rpcCalls: string[] = []
    ensureHandler = async () => ({ ok: true })
    requestHandler = async (command: string) => {
      rpcCalls.push(command)
      if (command === 'get_state') {
        return {
          sessionFile: 'C:/sessions/phantom-unwritten.jsonl',
          isStreaming: false,
          isCompacting: false,
          thinkingLevel: 'high'
        }
      }
      if (command === 'get_available_thinking_levels') {
        return { levels: ['low', 'medium', 'high'] }
      }
      if (command === 'get_available_models') {
        return { models: [] }
      }
      if (command === 'get_commands') {
        return { commands: [{ name: 'ext-cmd', description: 'Extension command', source: 'extension' }] }
      }
      return {}
    }

    await useAppStore.getState().newChat()
    const draftKey = useAppStore.getState().draftId!
    assert.ok(draftKey.startsWith('draft:'))

    // Mark draft as speculatively prewarmed.
    useAppStore.getState().prewarmRuntime(draftKey)
    await new Promise((resolve) => setTimeout(resolve, 20))

    // Calling refreshState while speculative must update draftKey, never create a phantom thread.
    await useAppStore.getState().refreshState(draftKey)
    const afterRefresh = useAppStore.getState()
    assert.equal(afterRefresh.draftId, draftKey)
    assert.equal(afterRefresh.threads['C:/sessions/phantom-unwritten.jsonl'], undefined)
    assert.deepEqual(afterRefresh.threads[draftKey]?.thinkingLevels, ['low', 'medium', 'high'])
    assert.equal(afterRefresh.threads[draftKey]?.piState?.thinkingLevel, 'high')

    // Adopting the prewarmed draft triggers refreshCommands so extension commands load.
    rpcCalls.length = 0
    await useAppStore.getState().ensureRuntime(draftKey, 'prompt-send')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(rpcCalls.includes('get_commands'), 'adopting prewarmed runtime must call get_commands')
    assert.ok(
      useAppStore.getState().commands.some((cmd) => cmd.name === 'ext-cmd'),
      'extension slash commands must be populated after prewarm adoption'
    )
  } finally {
    ensureHandler = origEnsure
    requestHandler = origRequest
    useAppStore.setState(prev)
  }
})

/* ------------------------------------------------------------------ *
 * #126 #3: Multi-folder projects, custom names, order migration,
 * and primary-folder collision guard.
 * ------------------------------------------------------------------ */

test('#126-3: collectProjects indexes all folders, preserves custom names with slashes, and migrateProjectOrder keeps row placement', () => {
  const workspaces: Workspace[] = [
    {
      id: 'ws-multi',
      path: 'C:/work/api',
      name: 'Frontend / API',
      folders: ['C:/work/api', 'C:/work/web'],
      lastOpenedAt: 20
    },
    {
      id: 'ws-own',
      path: 'C:/work/shared',
      name: 'Shared / Core',
      folders: ['C:/work/shared'],
      lastOpenedAt: 10
    }
  ]
  const sessions: SessionMeta[] = [
    { id: 's-primary', file: 's1.jsonl', cwd: 'C:/work/api', preview: 'p', updatedAt: 10, messageCount: 1 },
    { id: 's-secondary', file: 's2.jsonl', cwd: 'c:\\work\\web\\', preview: 's', updatedAt: 20, messageCount: 1 },
    { id: 's-own', file: 's3.jsonl', cwd: 'C:/work/shared', preview: 'o', updatedAt: 30, messageCount: 1 }
  ]
  const projects = collectProjects(workspaces, sessions)
  assert.equal(projects.length, 2, 'secondary-folder session must not create a duplicate unregistered project')
  assert.equal(projects[0].name, 'Frontend / API', 'custom name with slash must not be truncated by basename()')
  assert.equal(projects[0].sessions.length, 2, 'secondary folder chats stay grouped under the parent project')
  assert.equal(projects[1].name, 'Shared / Core')
  assert.equal(projects[1].sessions.length, 1)

  // Order migration preserves row slot and deduplicates target.
  assert.deepEqual(
    migrateProjectOrder(['C:/a', 'C:/old', 'C:/b'], 'c:\\old\\', 'C:/new'),
    ['C:/a', 'C:/new', 'C:/b']
  )
  assert.deepEqual(
    migrateProjectOrder(['C:/a', 'C:/new', 'C:/old', 'C:/b'], 'C:/old', 'C:/new'),
    ['C:/a', 'C:/new', 'C:/b']
  )
  assert.deepEqual(
    migrateProjectOrder(['C:/a', 'C:/b'], 'C:/missing', 'C:/new'),
    ['C:/a', 'C:/b']
  )

  const editDialog = readSource('src/renderer/src/components/EditProjectDialog.tsx')
  assert.match(editDialog, /Another project already uses this folder\./)
  assert.match(editDialog, /withNewProjectFirst\(/)
  assert.match(editDialog, /migrateProjectOrder\(/)
  assert.match(editDialog, /useAppStore\.getState\(\)\.workspace/)
  assert.match(editDialog, /if \(primaryChanged\)\s*\{\s*await switchProject\(targetWorkspace\.path, \{ allowWhileRunning: true \}\)/)

  const selector = readSource('src/renderer/src/components/ProjectSelector.tsx')
  assert.doesNotMatch(selector, /basename\(p\.name\)/)
  assert.doesNotMatch(selector, /basename\(workspace\.name\)/)
})

/* ------------------------------------------------------------------ *
 * #126 #4: projectIconEmoji accepts all 160 picker emojis via
 * Intl.Segmenter, keywords/emojis have no double-escapes, and Reset
 * is enabled for non-neutral color.
 * ------------------------------------------------------------------ */

test('#126-4: projectIconEmoji accepts every picker emoji, rejects ASCII/multi-grapheme, and icon data has no literal escapes', () => {
  assert.equal(PROJECT_ICON_EMOJIS.length, 160)
  for (const entry of PROJECT_ICON_EMOJIS) {
    assert.equal(
      projectIconEmoji(entry.emoji),
      entry.emoji,
      `picker emoji ${JSON.stringify(entry.emoji)} must be accepted by projectIconEmoji`
    )
    assert.equal(entry.emoji.includes('\\x'), false, `emoji must not contain literal \\x escape: ${entry.emoji}`)
    assert.equal(entry.keywords.includes('\\x'), false, `keywords must not contain literal \\x escape: ${entry.keywords}`)
  }

  // Representative multi-codepoint emojis: variation selector, ZWJ, keycap, flag, copyright.
  for (const multi of ['🖥️', '☑️', '©️', '👨‍💼', '🦸‍♀️', '🏌️‍♂️', '5️⃣', '🇩🇪', '🇸🇹']) {
    assert.equal(projectIconEmoji(multi), multi)
  }

  // Invalid inputs remain rejected.
  for (const bad of [undefined, '', '   ', 'A', '5', 'ab', '🚀🎯', '\u0007', '🚀'.repeat(20)]) {
    assert.equal(projectIconEmoji(bad), undefined, `expected ${JSON.stringify(bad)} to be rejected`)
  }

  const picker = readSource('src/renderer/src/components/ProjectIconPicker.tsx')
  assert.match(picker, /disabled=\{!icon && color === DEFAULT_PROJECT_ICON_COLOR\}/)
})

/* ------------------------------------------------------------------ *
 * #126 #5: RunStatusRow gates activity substitution on
 * connected + tool_running only.
 * ------------------------------------------------------------------ */

test('#126-5: RunStatusRow preserves blocking/stopping/disconnected labels when tool activity exists', () => {
  const source = readSource('src/renderer/src/components/RunStatusRow.tsx')
  assert.match(
    source,
    /const showActivity = Boolean\([\s\S]*?!waiting &&[\s\S]*?!compacting &&[\s\S]*?activity &&[\s\S]*?transport === 'connected' &&[\s\S]*?run\.phase === 'tool_running'[\s\S]*?\)/
  )
  assert.match(source, /\{showActivity \? null : \(/)
  assert.match(source, /: compacting \? null : showActivity && activity \? \(/)
})

/* ------------------------------------------------------------------ *
 * #126 #6: GoalBar allows toggling/resuming blocked goals.
 * ------------------------------------------------------------------ */

test('#126-6: goalCanToggleRun allows resuming blocked goals while keeping complete non-toggleable', () => {
  assert.equal(goalCanToggleRun(goalBadge('blocked', false)), true)
  assert.equal(goalCanToggleRun(goalBadge('paused', false)), true)
  assert.equal(goalCanToggleRun(goalBadge('active', true)), true)
  assert.equal(goalCanToggleRun(goalBadge('complete', false)), false)
})

/* ------------------------------------------------------------------ *
 * #126 #7: searchSessions recovers tail session_info renames after
 * reaching 2 hits AND hydrates head cwd/sessionId/preview on
 * startOffset > 0 large-file direct fallback scans.
 * ------------------------------------------------------------------ */

test('#126-7: searchSessions preserves tail renames after 2 hits and hydrates head metadata when startOffset > 0', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-wave4-search-'))
  clearSessionCache()
  try {
    const projectDir = path.join(dir, '--c-wave4-project--')
    mkdirSync(projectDir, { recursive: true })

    // Case 1: >= 2 hits followed by a tail session_info rename.
    const renamedFile = path.join(projectDir, 'renamed-tail.jsonl')
    writeFileSync(
      renamedFile,
      [
        JSON.stringify({ type: 'session', id: 'sess-renamed', cwd: 'C:/wave4-project', timestamp: '2026-12-01T00:00:00Z' }),
        JSON.stringify({ type: 'message', id: 'm1', message: { role: 'user', content: 'First prompt mentions needlewave4 alpha' } }),
        JSON.stringify({ type: 'message', id: 'm2', message: { role: 'assistant', content: 'Second reply mentions needlewave4 beta' } }),
        JSON.stringify({ type: 'message', id: 'm3', message: { role: 'user', content: 'Third message mentions needlewave4 gamma' } }),
        JSON.stringify({ type: 'session_info', name: 'Final Tail Title' })
      ].join('\n') + '\n',
      'utf8'
    )

    const tailHits = await searchSessions('needlewave4', 30, { sessionRoots: [dir] })
    assert.equal(tailHits.length, 2, 'caps at 2 hits per conversation')
    for (const hit of tailHits) {
      assert.equal(hit.name, 'Final Tail Title', 'tail session_info rename must be read even after 2 hits')
      assert.equal(hit.cwd, 'C:/wave4-project')
      assert.equal(hit.sessionId, 'sess-renamed')
    }

    // Case 2: >8 MB file on direct fallback (no searchIndexDir -> startOffset > 0).
    const bigFile = path.join(projectDir, 'large-offset.jsonl')
    const padChunk = JSON.stringify({
      type: 'message',
      id: 'pad',
      message: { role: 'assistant', content: 'x'.repeat(32_000) }
    }) + '\n'
    const lines: string[] = [
      JSON.stringify({ type: 'session', id: 'sess-large-id', cwd: 'C:/wave4-large-proj', timestamp: '2026-12-01T00:00:00Z' }) + '\n',
      JSON.stringify({ type: 'message', id: 'head-u', message: { role: 'user', content: 'Original head prompt before large history' } }) + '\n'
    ]
    // ~8.6 MB padding so direct fallback scans with startOffset > 0 (MAX_SEARCH_FILE_BYTES = 8 MB).
    for (let i = 0; i < 275; i += 1) lines.push(padChunk)
    lines.push(
      JSON.stringify({ type: 'message', id: 'tail-u1', message: { role: 'user', content: 'Late message with largefallbacktoken one' } }) + '\n',
      JSON.stringify({ type: 'message', id: 'tail-a2', message: { role: 'assistant', content: 'Late reply with largefallbacktoken two' } }) + '\n',
      JSON.stringify({ type: 'session_info', name: 'Large Session Renamed' }) + '\n'
    )
    writeFileSync(bigFile, lines.join(''), 'utf8')

    const largeHits = await searchSessions('largefallbacktoken', 30, {
      sessionRoots: [dir],
      budgetBytes: 20 * 1024 * 1024
    })
    assert.equal(largeHits.length, 2)
    for (const hit of largeHits) {
      assert.equal(hit.sessionId, 'sess-large-id', 'head sessionId must be hydrated when startOffset > 0')
      assert.equal(hit.cwd, 'C:/wave4-large-proj', 'head cwd must be hydrated when startOffset > 0')
      assert.equal(hit.preview, 'Original head prompt before large history', 'head first-user preview must win')
      assert.equal(hit.name, 'Large Session Renamed', 'tail rename must still be applied')
    }
  } finally {
    clearSessionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ *
 * #126 #8, #9, #10: ProcessTrail Ban icon, CSS resting settling
 * transitions & compact tables, and TextSearch Try again button.
 * ------------------------------------------------------------------ */

test('#126-8/9/10: ProcessTrail aborted Ban icon, CSS settling transitions + fit-content table, and TextSearch Try again', () => {
  const trail = readSource('src/renderer/src/components/ProcessTrail.tsx')
  assert.match(trail, /\bBan\b/)
  assert.match(trail, /status === 'aborted'\s*\?\s*Ban/)

  const css = readSource('src/renderer/src/styles/conversation-stream.css')
  const globalCss = readSource('src/renderer/src/styles/global.css')
  // Table shrink-to-fit sizing lives on `.md table` in global.css (`3faf0d8`)
  // instead of being duplicated on `.assistant__text .md table`.
  assert.match(globalCss, /\.md table \{[^}]*width:\s*max-content;[^}]*max-width:\s*100%;/)
  assert.doesNotMatch(css, /\.assistant__text \.md table \{[^}]*width:\s*(?:100%|fit-content);/)
  assert.match(
    css,
    /\.tool--link \.tool-link__icon,\s*\.tool > \.tool__head \.tool__icon,\s*\.process > \.process__head \.process__icon \{\s*transition:\s*color var\(--dur-base\) var\(--ease\);/
  )
  assert.match(
    css,
    /\.thinking \.thinking__title,\s*\.process \.process__label,[\s\S]*?\.run-status \.run-status__activity-label \{\s*transition:\s*opacity var\(--dur-base\) var\(--ease\);/
  )
  assert.match(
    css,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.tool--link \.tool-link__icon,[\s\S]*?\.run-status \.run-status__activity-label \{\s*transition:\s*none;/
  )

  const textSearch = readSource('src/renderer/src/components/TextSearch.tsx')
  assert.match(textSearch, /const \[retryToken, setRetryToken\] = useState\(0\)/)
  assert.match(textSearch, /\[trimmed, root, workspaceSynced, retryToken\]/)
  assert.match(textSearch, /setRetryToken\(\(count\) => count \+ 1\)/)
  assert.match(textSearch, /\{t\('Try again'\)\}/)
})

/* ------------------------------------------------------------------ *
 * #125 #2: transcriptOf closes unclosed CommonMark code fences and
 * exportSession guards empty chats before booting Pi.
 * ------------------------------------------------------------------ */

test('#125-2: transcriptOf closes unclosed fences per turn and exportSession refuses empty chats without booting Pi', async () => {
  const items: ThreadItem[] = [
    { id: 'u1', kind: 'user', text: 'Here is code:\n```ts\nconst a = 1', images: [], timestamp: 1, order: 1 },
    {
      id: 'a1',
      kind: 'assistant',
      streaming: false,
      timestamp: 2,
      order: 2,
      blocks: [{ type: 'text', text: 'Nested:\n````md\n```js\nhi\n```' }]
    },
    { id: 'u2', kind: 'user', text: 'Tilde:\n~~~\nhello\n```', images: [], timestamp: 3, order: 3 },
    {
      id: 'a2',
      kind: 'assistant',
      streaming: false,
      timestamp: 4,
      order: 4,
      blocks: [{ type: 'text', text: '```inline``` stays inline\n\n```js\nclosed()\n```' }]
    }
  ]

  const text = transcriptOf(items)
  assert.ok(text.includes('```ts\nconst a = 1\n```\n\n## Pi'), 'unclosed 3-backtick fence must close before next turn')
  assert.ok(text.includes('````md\n```js\nhi\n```\n````\n\n## You'), 'unclosed 4-backtick fence must close with 4 backticks')
  assert.ok(text.includes('~~~\nhello\n```\n~~~\n\n## Pi'), 'unclosed tilde fence must close with tildes')
  assert.ok(text.endsWith('```inline``` stays inline\n\n```js\nclosed()\n```'), 'inline and closed fences stay unchanged')

  const md = sessionMarkdown(items, { title: 'Export test' })
  assert.ok(md.includes('## You\n\nHere is code:\n```ts\nconst a = 1\n```'))

  // Empty chat exportSession guard must not call ensureRuntime or exportHtml.
  const prev = useAppStore.getState()
  const origEnsure = ensureHandler
  try {
    let ensureCalls = 0
    exportHtmlCalls = 0
    ensureHandler = async () => {
      ensureCalls += 1
      return { ok: true }
    }
    await useAppStore.getState().newChat()
    useAppStore.getState().clearToast()
    await useAppStore.getState().exportSession()
    assert.equal(ensureCalls, 0, 'empty exportSession must not cold-boot Pi')
    assert.equal(exportHtmlCalls, 0, 'empty exportSession must not open Save dialog')
    assert.equal(useAppStore.getState().toast?.text, 'There is nothing to export yet')
    assert.equal(useAppStore.getState().toast?.level, 'warning')
  } finally {
    ensureHandler = origEnsure
    useAppStore.setState(prev)
  }
})

/* ------------------------------------------------------------------ *
 * #125 #3 & #4: Timed extension dialogs track receivedAt, auto-prune
 * without sending a late response, surface respondUi failure toast,
 * and ExtensionDialog wires keyboard/a11y/switcher improvements.
 * ------------------------------------------------------------------ */

test('#125-3/4: timed extension dialogs stamp receivedAt, auto-prune after timeout + 300ms without respondUi, and toast respondUi errors', async () => {
  const prev = useAppStore.getState()
  const origRespond = respondUiHandler
  try {
    const sentResponses: string[] = []
    respondUiHandler = async (id: string) => {
      sentResponses.push(id)
    }

    await useAppStore.getState().newChat()
    const key = useAppStore.getState().draftId!
    const timedId = 'timed-req-w4'
    const req: ExtensionUiRequest = {
      id: timedId,
      method: 'confirm',
      title: 'Timed confirm',
      message: 'Approve?',
      timeout: 50
    }
    emitEvent({ type: 'extension_ui_request', ownerId: key, ...req } as unknown as PiEvent & { ownerId?: string })
    const stamped = extensionUiReceivedAt.get(timedId)
    assert.ok(typeof stamped === 'number', 'receivedAt must be stamped on arrival')
    assert.equal(useAppStore.getState().uiRequest?.id, timedId)

    // Duplicate delivery must not overwrite receivedAt.
    await new Promise((resolve) => setTimeout(resolve, 15))
    emitEvent({ type: 'extension_ui_request', ownerId: key, ...req } as unknown as PiEvent & { ownerId?: string })
    assert.equal(extensionUiReceivedAt.get(timedId), stamped, 'receivedAt must remain arrival time')

    // Wait past timeout (50ms) + 300ms grace period -> auto-pruned without respondUi.
    await new Promise((resolve) => setTimeout(resolve, 420))
    assert.equal(useAppStore.getState().uiRequest, undefined, 'expired timed dialog must auto-prune')
    assert.equal(extensionUiReceivedAt.has(timedId), false, 'receivedAt entry must be cleaned up on prune')
    assert.deepEqual(sentResponses, [], 'auto-prune must NOT send a late respondUi')

    // respondUi failure must surface an error toast above modal scrim.
    const failId = 'fail-req-w4'
    respondUiHandler = async () => {
      throw new Error('Bridge disconnected')
    }
    emitEvent({
      type: 'extension_ui_request',
      ownerId: key,
      id: failId,
      method: 'input',
      title: 'Ask'
    } as unknown as PiEvent & { ownerId?: string })
    useAppStore.getState().clearToast()
    await useAppStore.getState().respondUi({ value: 'hello' }, { sessionKey: key, requestId: failId })
    assert.equal(useAppStore.getState().toast?.level, 'error')
    assert.equal(useAppStore.getState().toast?.text, 'Bridge disconnected')

    // Clean up failed request via agent_settled.
    emitEvent({ type: 'agent_settled', ownerId: key, aborted: false } as unknown as PiEvent & { ownerId?: string })
    assert.equal(extensionUiReceivedAt.has(failId), false, 'agent_settled must clean up extensionUiReceivedAt')

    // Source checks for ExtensionDialog.tsx.
    const dialog = readSource('src/renderer/src/components/ExtensionDialog.tsx')
    assert.match(dialog, /extensionUiReceivedAt\.get\(request\.id\)/)
    assert.match(dialog, /Pi resolves this on its own in 1 second/)
    assert.match(dialog, /const request = selectedExplicit\s*\?\s*selectedExplicit\.request/)
    assert.match(dialog, /event\.key === 'Enter' && \(event\.ctrlKey \|\| event\.metaKey\)/)
    assert.match(dialog, /\{request\.method === 'confirm' \? null : \(/)
    assert.match(dialog, /aria-describedby=\{\s*planReview\s*\?\s*'extension-dialog-plan-note'\s*:\s*request\.message\s*\?\s*'extension-dialog-message'\s*:\s*undefined/)
    assert.doesNotMatch(dialog, /<button\s+(?:ref=\{declineRef\}\s+)?className="btn/, 'all footer buttons must declare type="button"')
  } finally {
    respondUiHandler = origRespond
    useAppStore.setState(prev)
  }
})

/* ------------------------------------------------------------------ *
 * #125 #9: setAutoCompaction & setAutoRetry surface failures via
 * showToast(..., 'error').
 * ------------------------------------------------------------------ */

test('#125-9: setAutoCompaction and setAutoRetry show error toasts when RPC fails', async () => {
  const prev = useAppStore.getState()
  const origEnsure = ensureHandler
  const origRequest = requestHandler
  try {
    ensureHandler = async () => ({ ok: true })
    requestHandler = async (command: string) => {
      if (command === 'set_auto_compaction') throw new Error('Compaction toggle failed')
      if (command === 'set_auto_retry') throw new Error('Retry toggle failed')
      return {}
    }

    await useAppStore.getState().newChat()
    useAppStore.getState().clearToast()
    await useAppStore.getState().setAutoCompaction(false)
    assert.equal(useAppStore.getState().toast?.level, 'error')
    assert.equal(useAppStore.getState().toast?.text, 'Compaction toggle failed')

    useAppStore.getState().clearToast()
    await useAppStore.getState().setAutoRetry(false)
    assert.equal(useAppStore.getState().toast?.level, 'error')
    assert.equal(useAppStore.getState().toast?.text, 'Retry toggle failed')
  } finally {
    ensureHandler = origEnsure
    requestHandler = origRequest
    useAppStore.setState(prev)
  }
})
