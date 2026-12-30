import test from 'node:test'
import assert from 'node:assert/strict'
import type { SessionMeta } from '@shared/types'
import {
  activeConversationTitle,
  conversationRows,
  findSessionMeta,
  liveConversationRows,
  listPendingUiSessions,
  selectLauncherSessions,
  sessionByFile,
  streamingProjectPaths,
  toDiskConversationRow,
  updateThreadSessionName
} from '../src/renderer/src/lib/live-sessions'
import { projectIndicator } from '../src/renderer/src/lib/session-indicator'
import { applyEvent, applyEventBatch, changedThreadItemsFrom, type ThreadItem } from '../src/renderer/src/lib/thread'
import { resetStreamState } from '../src/renderer/src/lib/stream-events'
import type { SessionThread } from '../src/renderer/src/store/useAppStore'

/** The shape the store keeps for one conversation, with the fields under test. */
function thread(patch: Partial<SessionThread> = {}): SessionThread {
  return {
    items: [],
    run: { phase: 'idle', turns: 0, settled: true },
    isStreaming: false,
    transport: 'connected',
    uiRequests: [],
    uiStatuses: [],
    uiWidgets: [],
    queue: { steering: [], followUp: [] },
    status: { phase: 'ready' },
    forkTargets: [],
    agentMode: 'default',
    models: [],
    thinkingLevels: [],
    commands: [],
    clientKey: 'client-test',
    version: 0,
    ...patch
  }
}

const onDisk = (file: string, cwd = 'E:/work/demo'): SessionMeta => ({
  id: file,
  file,
  cwd,
  preview: file,
  updatedAt: 100,
  messageCount: 2
})

test('a conversation with a prompt in flight is listed before Pi writes its file', () => {
  // The sidebar is built from the session folder, and Pi only writes a JSONL
  // once the first prompt reaches it. A prompt that is still on its way is a
  // real conversation, so it must be in the list the reader sees.
  const rows = conversationRows(
    [],
    {
      'draft:pending': thread({
        items: [
          { id: 'u1', kind: 'user', text: 'fix the build', images: [], timestamp: 5, order: 1 }
        ],
        run: { phase: 'queued', turns: 0, settled: false },
        isStreaming: true
      })
    },
    'E:/work/demo'
  )
  assert.equal(rows.length, 1)
  assert.equal(rows[0].onDisk, false)
  assert.equal(rows[0].preview, 'fix the build')
  // A draft belongs to the project the reader is in.
  assert.equal(rows[0].cwd, 'E:/work/demo')
})

test('a live row updates its cached transcript summary from appended items', () => {
  const key = 'draft:summary-cache'
  const baseItems: ThreadItem[] = [
    { id: 'u1', kind: 'user', text: 'first prompt', images: [], timestamp: 10, order: 1 }
  ]
  const first = conversationRows([], { [key]: thread({ items: baseItems, isStreaming: true }) }, 'E:/work/demo')[0]
  const context = { sessionKey: key, runId: 'summary-run', turnId: 'summary-turn' }
  const withAssistant = applyEventBatch(baseItems, [
    {
      event: { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 20 } },
      context
    }
  ])
  const second = conversationRows([], { [key]: thread({ items: withAssistant, isStreaming: true }) }, 'E:/work/demo')[0]
  const withText = applyEventBatch(withAssistant, [
    {
      event: {
        type: 'message_update',
        assistantMessageEvent: { type: 'text_start', contentIndex: 0 }
      },
      context
    }
  ])
  const third = conversationRows([], { [key]: thread({ items: withText, isStreaming: true }) }, 'E:/work/demo')[0]
  const withTerminal = applyEventBatch(withText, [
    {
      event: { type: 'bash_execution_update', id: 'summary-terminal', delta: 'line' },
      context
    }
  ])
  const fourth = conversationRows([], { [key]: thread({ items: withTerminal, isStreaming: true }) }, 'E:/work/demo')[0]
  const restarted = [
    { id: 'u2', kind: 'user', text: 'replacement history', images: [], timestamp: 5, order: 1 }
  ] satisfies ThreadItem[]
  const rehydrated = conversationRows([], { [key]: thread({ items: restarted, isStreaming: true }) }, 'E:/work/demo')[0]

  assert.equal(first.messageCount, 1)
  assert.equal(first.updatedAt, 10)
  assert.equal(second.messageCount, 2)
  assert.equal(second.updatedAt, 20)
  assert.equal(second.preview, 'first prompt')
  assert.equal(third, second)
  assert.equal(third.messageCount, 2)
  assert.equal(third.updatedAt, 20)
  assert.equal(fourth.messageCount, 2)
  assert.ok(fourth.updatedAt > third.updatedAt)
  assert.equal(rehydrated.messageCount, 1)
  assert.equal(rehydrated.updatedAt, 5)
  assert.equal(rehydrated.preview, 'replacement history')
})

test('a prompt that has not reached Pi yet is still listed', () => {
  // `send` sets the run to queued before any event arrives, so a thread with
  // no items at all is still work the reader must be able to find.
  const rows = conversationRows(
    [],
    { 'draft:sending': thread({ run: { phase: 'queued', turns: 0, settled: false } }) },
    'E:/work/demo'
  )
  assert.equal(rows.length, 1)
  assert.equal(rows[0].onDisk, false)
})

test('an abandoned empty chat is not a conversation', () => {
  // "New chat" opens a blank composer, and the welcome screen already stands
  // for it; listing every abandoned draft would fill the sidebar with ghosts.
  const rows = conversationRows([], { 'draft:blank': thread() }, 'E:/work/demo')
  assert.deepEqual(rows, [])
})

test('a conversation already on disk is listed once, from the disk row', () => {
  // The live row exists only for a key disk does not cover, so the handover
  // from a draft (or an unflushed path) to the file renames the same row.
  const rows = conversationRows(
    [onDisk('E:/work/demo/a.jsonl')],
    {
      'E:/work/demo/a.jsonl': thread({
        items: [{ id: 'u1', kind: 'user', text: 'hi', images: [], timestamp: 5, order: 1 }]
      })
    },
    'E:/work/demo'
  )
  assert.equal(rows.length, 1)
  assert.equal(rows[0].onDisk, true)
  assert.equal(rows[0].file, 'E:/work/demo/a.jsonl')
})

test('streaming project paths use the session cwd index and draft workspace', () => {
  const sessions = [onDisk('E:/work/demo/a.jsonl', 'E:/work/session-project')]
  const threads = {
    'E:/work/demo/a.jsonl': thread({ isStreaming: true }),
    'draft:active': thread({ isStreaming: true })
  }

  const paths = streamingProjectPaths(sessions, threads, 'draft:active', 'E:/work/draft-project')

  assert.deepEqual(paths, ['e:/work/session-project', 'e:/work/draft-project'])
})

test('two conversations created in quick succession are both listed', () => {
  // The reported bug: conversation one is still running and conversation two
  // is queued behind it in the same folder, so neither has a JSONL yet and
  // both were missing from the sidebar at once.
  const rows = conversationRows(
    [],
    {
      'draft:first': thread({
        items: [{ id: 'u1', kind: 'user', text: 'CASE:A', images: [], timestamp: 10, order: 1 }],
        run: { phase: 'working', turns: 1, settled: false },
        isStreaming: true
      }),
      'draft:second': thread({
        items: [{ id: 'u2', kind: 'user', text: 'CASE:B', images: [], timestamp: 20, order: 2 }],
        run: { phase: 'queued', turns: 0, settled: false },
        isStreaming: true
      })
    },
    'E:/work/demo'
  )
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map((row) => row.onDisk), [false, false])
  // The one being worked on leads the project.
  assert.equal(rows[0].preview, 'CASE:B')
  assert.equal(rows[1].preview, 'CASE:A')
})

test('a conversation on disk keeps its place when a live one appears', () => {
  const rows = conversationRows(
    [onDisk('E:/work/demo/a.jsonl')],
    {
      'draft:new': thread({
        items: [{ id: 'u1', kind: 'user', text: 'new work', images: [], timestamp: 50, order: 1 }],
        run: { phase: 'queued', turns: 0, settled: false },
        isStreaming: true
      })
    },
    'E:/work/demo'
  )
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map((row) => row.onDisk), [false, true])
})

test('a settled conversation without a file is not kept alive forever', () => {
  // A run that settled and produced no file was an extension command or a
  // failed launch; the empty transcript is not something to hold on to.
  const rows = conversationRows([], { 'draft:dead': thread({ run: { phase: 'idle', turns: 0, settled: true } }) }, 'E:/work/demo')
  assert.deepEqual(rows, [])
})

test('a queued follow-up counts as work even with an empty transcript', () => {
  const rows = conversationRows(
    [],
    { 'draft:queued': thread({ queue: { steering: [], followUp: ['one more thing'] } }) },
    'E:/work/demo'
  )
  assert.equal(rows.length, 1)
})

test('the title bar reads the same live row as the sidebar, not the project name', () => {
  // A long run has not flushed its JSONL yet: `sessions` is empty, but the
  // sidebar shows the first prompt. Reading only the disk list used to make
  // the title bar fall back to the project name for exactly this window.
  const prompt = '继续优化咖啡机控制的后端，压力在 9bar 附近来回横跳'
  const title = activeConversationTitle(
    [],
    {
      'draft:coffee': thread({
        items: [{ id: 'u1', kind: 'user', text: prompt, images: [], timestamp: 5, order: 1 }],
        run: { phase: 'working', turns: 1, settled: false },
        isStreaming: true
      })
    },
    'draft:coffee'
  )
  assert.equal(title, prompt)
})

test('an active draft title resolves directly without enumerating other threads', () => {
  const prompt = 'fix the active draft'
  const threads = new Proxy(
    {
      'draft:active-title': thread({
        items: [{ id: 'u1', kind: 'user', text: prompt, images: [], timestamp: 5, order: 1 }],
        run: { phase: 'working', turns: 1, settled: false },
        isStreaming: true
      })
    },
    {
      ownKeys: () => {
        throw new Error('active draft lookup should not enumerate all threads')
      }
    }
  )

  assert.equal(activeConversationTitle([], threads, 'draft:active-title'), prompt)
})

test('active session title reuses the normalized path index for stable sessions', () => {
  const sessions = [
    { ...onDisk('E:/work/demo/a.jsonl'), name: 'Active session' }
  ]
  const iterator = sessions[Symbol.iterator].bind(sessions)
  let iterations = 0
  Object.defineProperty(sessions, Symbol.iterator, {
    value: function* () {
      iterations += 1
      yield* iterator()
    }
  })

  assert.equal(activeConversationTitle(sessions, {}, 'E:/work/demo/a.jsonl'), 'Active session')
  assert.equal(activeConversationTitle(sessions, {}, 'E:/work/demo/a.jsonl'), 'Active session')
  assert.equal(iterations, 1)
})

test('workspace jumps use the first normalized path, model and command lookups require an exact key', () => {
  const first = onDisk('E:/Work/A.jsonl')
  const alias = onDisk('e:\\work\\a.jsonl')
  const sessions = [first, alias, { ...alias, name: 'duplicate' }]
  assert.equal(findSessionMeta(alias.file, sessions, {}), first)
  assert.equal(findSessionMeta('E:/WORK/a.jsonl/', sessions, {}), first)
  assert.equal(sessionByFile(sessions, alias.file), alias)
  assert.equal(sessionByFile(sessions, 'E:/WORK/a.jsonl/'), undefined)

  const renamed = { ...alias, name: 'new title' }
  const refreshed = [renamed, first]
  assert.equal(findSessionMeta(first.file, refreshed, {}), renamed)
  assert.equal(sessionByFile(refreshed, alias.file), renamed)
  assert.equal(sessionByFile(sessions, alias.file), alias)
  assert.equal(sessionByFile([first], alias.file), undefined)
})

test('workspace jumps still resolve a live draft and stop resolving it after removal', () => {
  const key = 'draft:holder'
  const sessions = [onDisk('E:/work/A.jsonl')]
  const threads = { [key]: thread({ isStreaming: true }) }
  const target = findSessionMeta(key, sessions, threads, 'E:/work')
  assert.equal(target?.file, key)
  assert.equal(target?.cwd, 'E:/work')
  assert.equal(findSessionMeta(key, sessions, {}), undefined)
})

test('Pi owns the name of a live conversation', () => {
  // A hot `set_session_name` reaches the thread before the JSONL is re-read,
  // so the live name wins over the first prompt in both places.
  const title = activeConversationTitle(
    [],
    {
      'draft:coffee': thread({
        items: [{ id: 'u1', kind: 'user', text: 'a long first prompt', images: [], timestamp: 5, order: 1 }],
        piState: { isStreaming: true, isCompacting: false, sessionName: '压力稳定性修复' },
        run: { phase: 'working', turns: 1, settled: false },
        isStreaming: true
      })
    },
    'draft:coffee'
  )
  assert.equal(title, '压力稳定性修复')
})

test('a conversation on disk wears the disk row name, like the sidebar', () => {
  const title = activeConversationTitle(
    [{ ...onDisk('E:/work/demo/a.jsonl'), name: 'Renamed on disk' }],
    {
      'E:/work/demo/a.jsonl': thread({
        piState: { isStreaming: false, isCompacting: false, sessionName: 'Stale live name' }
      })
    },
    'E:/work/demo/a.jsonl'
  )
  assert.equal(title, 'Renamed on disk')
})

test('renaming a background conversation updates its cached Pi name', () => {
  const stale = thread({
    piState: { isStreaming: false, isCompacting: false, sessionName: 'Old title' }
  })
  const other = thread({ piState: { isStreaming: false, isCompacting: false, sessionName: 'Other title' } })
  const threads = {
    'E:/work/demo/a.jsonl': stale,
    'E:/work/demo/b.jsonl': other
  }

  const next = updateThreadSessionName(threads, 'e:\\work\\demo\\a.jsonl', 'New title')

  assert.equal(next['E:/work/demo/a.jsonl'].piState?.sessionName, 'New title')
  assert.equal(next['E:/work/demo/a.jsonl'].version, stale.version + 1)
  assert.equal(next['E:/work/demo/b.jsonl'], other)
})

test('a disk row with no name still shows its preview', () => {
  const title = activeConversationTitle([onDisk('E:/work/demo/a.jsonl')], {}, 'E:/work/demo/a.jsonl')
  assert.equal(title, 'E:/work/demo/a.jsonl')
})

test('a blank chat has no conversation title', () => {
  // The welcome screen may then fall back to the project name.
  assert.equal(activeConversationTitle([], { 'draft:blank': thread() }, 'draft:blank'), '')
  assert.equal(activeConversationTitle([], {}, undefined), '')
})

test('liveConversationRows and streamingProjectPaths return stable references when unchanged and deduplicate paths', () => {
  const emptyRowsA = liveConversationRows([], {}, 'E:/work/demo')
  const emptyRowsB = liveConversationRows([], {}, 'E:/work/demo')
  assert.equal(emptyRowsA, emptyRowsB)

  const emptyPathsA = streamingProjectPaths([], {}, undefined, 'E:/work/demo')
  const emptyPathsB = streamingProjectPaths([], {}, undefined, 'E:/work/demo')
  assert.equal(emptyPathsA, emptyPathsB)

  const threads = {
    'E:/work/demo/a.jsonl': thread({ isStreaming: true, run: { phase: 'working', turns: 1, settled: false, startedAt: 10 }, status: { phase: 'ready', cwd: 'E:\\work\\demo' } }),
    'E:/work/demo/b.jsonl': thread({ isStreaming: true, run: { phase: 'working', turns: 1, settled: false, startedAt: 20 }, status: { phase: 'ready', cwd: 'e:/work/demo' } })
  }
  const rows1 = liveConversationRows([], threads, 'E:/work/demo')
  const rows2 = liveConversationRows([], threads, 'E:/work/demo')
  assert.equal(rows1, rows2)

  const paths1 = streamingProjectPaths([], threads, undefined, 'E:/work/demo')
  const paths2 = streamingProjectPaths([], threads, undefined, 'E:/work/demo')
  assert.deepEqual(paths1, ['e:/work/demo'])
  assert.equal(paths1, paths2)
})

test('a live chat with no project carries no project folder', () => {
  const projectless = 'C:/Users/demo/AppData/Roaming/pi-desktop/chats'
  // A chat that uses no project runs in the app's own chats folder. A row that
  // carried that cwd gave the folder a project row of its own — a "chats"
  // folder above the reader's real projects.
  const rows = liveConversationRows(
    [],
    { 'draft:no-project': thread({ isStreaming: true, status: { phase: 'ready', cwd: projectless } }) },
    undefined,
    projectless
  )
  assert.equal(rows.length, 1)
  assert.equal(rows[0].cwd, '')

  // Case and slash style do not make a different folder on Windows.
  const spelled = liveConversationRows(
    [],
    {
      'draft:no-project': thread({
        isStreaming: true,
        status: { phase: 'ready', cwd: 'c:\\users\\demo\\appdata\\roaming\\pi-desktop\\chats' }
      })
    },
    undefined,
    projectless
  )
  assert.equal(spelled[0].cwd, '')
})

test('listPendingUiSessions lists threads waiting on dialogs and counts queued requests', () => {
  const req1 = { id: 'req-1', method: 'confirm', title: 'Confirm', message: 'Proceed?' } as any
  const req2 = { id: 'req-2', method: 'input', title: 'Input', placeholder: 'Name' } as any
  const threads = {
    'E:/work/demo/a.jsonl': thread({
      uiRequest: req1,
      uiRequests: [req1, req2],
      status: { phase: 'ready', cwd: 'E:/work/demo' }
    }),
    'E:/work/demo/b.jsonl': thread({
      uiRequest: req2,
      piState: { isStreaming: false, isCompacting: false, sessionName: 'Background task' }
    }),
    'E:/work/demo/idle.jsonl': thread()
  }

  const listed = listPendingUiSessions(threads, [{ ...onDisk('E:/work/demo/a.jsonl'), name: 'Session A' }])
  assert.equal(listed.length, 2)
  assert.deepEqual(listed[0], {
    sessionKey: 'E:/work/demo/a.jsonl',
    request: req1,
    count: 2,
    title: 'Session A',
    cwd: 'E:/work/demo'
  })
  assert.deepEqual(listed[1], {
    sessionKey: 'E:/work/demo/b.jsonl',
    request: req2,
    count: 1,
    title: 'Background task',
    cwd: undefined
  })

  // Draft with only a pending uiRequest still counts as live work
  const withDialog = liveConversationRows([], { 'draft:ui': thread({ uiRequests: [req1], uiRequest: req1 }) }, 'E:/work/demo')
  assert.equal(withDialog.some((row) => row.file === 'draft:ui'), true)
})

test('projectIndicator resolves highest-precedence mark across a collapsed project sessions', () => {
  assert.equal(projectIndicator([]), 'idle')
  assert.equal(projectIndicator([{ isStreaming: false }]), 'idle')
  assert.equal(projectIndicator([{ isStreaming: false }, { isStreaming: true }]), 'running')
  assert.equal(projectIndicator([{ isStreaming: true }, { isStreaming: false, notice: 'unread' }]), 'unread')
  assert.equal(projectIndicator([{ isStreaming: false, notice: 'unread' }, { isStreaming: false, notice: 'error' }]), 'error')
  assert.equal(
    projectIndicator([
      { isStreaming: false, notice: 'error' },
      { isStreaming: true, needsInput: true }
    ]),
    'needs-input'
  )
})

test('toDiskConversationRow and conversationRows preserve row object identity for untouched SessionMeta entries', () => {
  const metaA = onDisk('E:/work/demo/a.jsonl')
  const metaB = onDisk('E:/work/demo/b.jsonl')
  const rows1 = conversationRows([metaA, metaB], {}, 'E:/work/demo')
  assert.equal(rows1.length, 2)
  assert.equal(rows1[0].onDisk, true)
  assert.equal(toDiskConversationRow(metaA), rows1[0])

  // Simulate an incremental SessionListDelta replacing only metaB while preserving metaA's identity.
  const updatedB = { ...metaB, updatedAt: 999, messageCount: 5 }
  const rows2 = conversationRows([metaA, updatedB], {}, 'E:/work/demo')
  assert.equal(rows2[0], rows1[0], 'untouched SessionMeta must keep exact ConversationRow object identity')
  assert.notEqual(rows2[1], rows1[1], 'replaced SessionMeta must produce a fresh ConversationRow')
  assert.equal(rows2[1].messageCount, 5)
})

test('selectLauncherSessions ranks attention rows and caps recent idle rows without scanning tail sessions', () => {
  const sessions = Array.from({ length: 1_000 }, (_, i) => ({
    ...onDisk(`E:/work/demo/s-${String(i).padStart(4, '0')}.jsonl`),
    updatedAt: 10_000 - i
  }))
  const threads = {
    [sessions[900].file]: thread({ isStreaming: true, uiRequest: { id: 'q1', method: 'select' } as never }),
    [sessions[800].file]: thread({ isStreaming: true }),
    [sessions[700].file]: thread({ notice: 'unread' })
  }
  const notices = {
    [sessions[600].file]: 'error' as const
  }
  const liveDraft = {
    ...onDisk('draft:fresh'),
    updatedAt: 99_999,
    onDisk: false
  }

  const { attention, recent } = selectLauncherSessions({
    sessions,
    liveRows: [liveDraft],
    threads,
    sessionNotices: notices,
    activeKey: sessions[0].file,
    archivedSessions: [sessions[1].file, sessions[800].file], // idle archived skipped; running archived kept
    sideParentByKey: { [sessions[2].file]: 'parent-session' },
    recentLimit: 5
  })

  assert.deepEqual(
    attention.map((entry) => `${entry.session.file}:${entry.indicator}`),
    [
      `${sessions[900].file}:needs-input`,
      `${sessions[800].file}:running`,
      `${sessions[600].file}:error`,
      `${sessions[700].file}:unread`
    ]
  )
  // Live idle draft leads recent idle rows; active (0), archived idle (1), and side parent (2) are excluded.
  assert.deepEqual(
    recent.map((entry) => entry.session.file),
    ['draft:fresh', sessions[3].file, sessions[4].file, sessions[5].file, sessions[6].file]
  )
})

test('liveConversationRows recounts messages and timestamps after placeholder tool removal plus append', () => {
  for (const mode of ['batch', 'single'] as const) {
    resetStreamState()
    const key = `draft:placeholder-summary-${mode}`
    const context = { sessionKey: key, runId: 'run-summary', turnId: 'turn-1' }
    const beforeRemove = applyEventBatch([], [
      { event: { type: 'message_start', message: { role: 'user', content: 'first prompt', timestamp: 10 } }, context },
      { event: { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 20 } }, context },
      { event: { type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0 } }, context },
      { event: { type: 'tool_execution_start', toolCallId: 'real-call', toolName: 'read', args: {}, timestamp: 25 }, context }
    ])
    assert.equal(beforeRemove.length, 4)

    const initialRow = liveConversationRows(
      [],
      { [key]: thread({ items: beforeRemove, isStreaming: true }) },
      'E:/work/demo'
    )[0]
    assert.equal(initialRow.messageCount, 2)
    assert.equal(initialRow.preview, 'first prompt')

    const removeEvent = {
      type: 'message_update' as const,
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { type: 'toolCall', id: 'real-call', name: 'read', arguments: { path: 'a.ts' } }
      }
    }
    const finishAssistant1Event = {
      type: 'message_end' as const,
      message: {
        role: 'assistant' as const,
        content: [{ type: 'toolCall' as const, id: 'real-call', name: 'read', arguments: { path: 'a.ts' } }],
        timestamp: 20
      }
    }
    const appendAssistantEvent = {
      type: 'message_start' as const,
      message: { role: 'assistant' as const, content: [], timestamp: 9_999_999_999_999 }
    }

    const after =
      mode === 'batch'
        ? applyEventBatch(beforeRemove, [
            { event: removeEvent, context },
            { event: finishAssistant1Event, context },
            { event: appendAssistantEvent, context }
          ])
        : applyEvent(
            applyEvent(applyEvent(beforeRemove, removeEvent, context), finishAssistant1Event, context),
            appendAssistantEvent,
            context
          )

    assert.equal(after.length, 4)
    assert.equal(changedThreadItemsFrom(after, beforeRemove), undefined)
    const updatedRow = liveConversationRows(
      [],
      { [key]: thread({ items: after, isStreaming: true }) },
      'E:/work/demo'
    )[0]
    assert.equal(updatedRow.messageCount, 3, `${mode}: must count appended assistant after placeholder removal`)
    assert.equal(updatedRow.updatedAt, 9_999_999_999_999, `${mode}: must include appended assistant timestamp`)
  }
  resetStreamState()
})
