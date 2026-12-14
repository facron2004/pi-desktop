import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentMessage, PiEvent } from '@shared/types'
import {
  applyEvent,
  applyEventBatch,
  itemsFromMessages,
  markAborted,
  type BashItem,
  type ToolItem
} from '../src/renderer/src/lib/thread'
import {
  TASK_STATE_LABEL,
  recentTasks,
  taskIndex,
  signalStatusOf,
  taskRecordsOfThread,
  taskRecordsAcrossThreads,
  tasksAcrossThreads,
  visibleLiveTasks
} from '../src/renderer/src/lib/task-registry'
import { mergeHydratedItems } from '../src/renderer/src/lib/thread'

let order = 0
const nextOrder = () => (order += 1)

function tool(overrides: Partial<ToolItem> & Pick<ToolItem, 'id' | 'toolName'>): ToolItem {
  return {
    kind: 'tool',
    toolCallId: overrides.id,
    args: {},
    status: 'running',
    timestamp: 1,
    order: nextOrder(),
    ...overrides
  }
}

function bash(
  command: string,
  timestamp: number,
  extra: Partial<BashItem> = {}
): BashItem {
  return {
    id: `bash-${timestamp}-${nextOrder()}`,
    kind: 'bash',
    command,
    output: '',
    timestamp,
    order: nextOrder(),
    startedAt: timestamp,
    ...extra
  }
}

test('command subscriptions skip prose but observe output, settlement and replacement', () => {
  const ctx = { sessionKey: 'main', settled: false }
  const command = tool({ id: 'cmd', toolName: 'powershell', args: { command: 'npm test' } })
  const base = applyEvent([command, bash('echo hello', 42)], {
    type: 'message_start', message: { role: 'assistant', content: [], timestamp: 43 }
  })
  const original = taskRecordsOfThread(base, ctx)
  const prose = applyEvent(base, {
    type: 'message_update',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'working' }
  })
  assert.notEqual(prose, base)
  assert.equal(taskRecordsOfThread(prose, ctx), original)
  const progress = applyEvent(prose, {
    type: 'tool_execution_update', toolName: 'powershell', toolCallId: 'cmd',
    partialResult: { content: [{ type: 'text', text: 'step 1' }] }
  })
  const updated = taskRecordsOfThread(progress, ctx)
  assert.notEqual(updated, original)
  assert.equal(updated[1], original[1])
  assert.deepEqual(updated, taskRecordsOfThread(progress.slice(), ctx))
  assert.equal(updated[0].progress, 'step 1')
  assert.equal(original[0].progress, undefined)
  assert.equal(taskRecordsOfThread(progress, { ...ctx, settled: true })[0].state, 'unrecorded')
  assert.equal(taskRecordsOfThread(progress, { sessionKey: 'side' })[0].target.sessionKey, 'side')
  assert.equal(taskRecordsOfThread([command], ctx).length, 1)
})

test('out-of-order command updates match a cold projection across a batch', () => {
  const ctx = { sessionKey: 'main' }
  const items = ['a', 'b', 'c', 'd'].map(id => tool({
    id, toolName: 'bash', args: { command: 'echo ' + id }, status: id === 'b' ? 'proposed' : 'running'
  }))
  const original = taskRecordsOfThread(items, ctx)
  const next = applyEventBatch(items, [
    { event: { type: 'tool_execution_update', toolCallId: 'd', toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: 'four' }] } } },
    { event: { type: 'tool_execution_end', toolCallId: 'a', toolName: 'bash',
      result: { content: [{ type: 'text', text: 'one' }] }, isError: false } }
  ])
  const patched = taskRecordsOfThread(next, ctx)
  assert.equal(patched[0].state, 'completed')
  assert.equal(patched[1], original[1])
  assert.equal(patched[2].progress, 'four')
  assert.deepEqual(patched, taskRecordsOfThread(next.slice(), ctx))
  const started = applyEvent(next, {
    type: 'tool_execution_start', toolName: 'bash', toolCallId: 'b', args: { command: 'echo b' }
  })
  const expanded = taskRecordsOfThread(started, ctx)
  assert.deepEqual(expanded.map(row => row.itemId), ['a', 'b', 'c', 'd'])
  assert.deepEqual(expanded, taskRecordsOfThread(started.slice(), ctx))
})

test('output patches preserve duplicate inline keys and skip hidden commands', () => {
  const ctx = { sessionKey: 'main' }
  const first = bash('echo hello', 42)
  const second = bash('echo hello', 42)
  const items = [first, second, bash(' ', 43),
    tool({ id: 'p', toolName: 'bash', status: 'proposed', args: { command: 'npm test' } })]
  const original = taskRecordsOfThread(items, ctx)
  const next = applyEvent(items, { type: 'bash_execution_update', id: second.id, delta: 'hello' } as PiEvent)
  const updated = taskRecordsOfThread(next, ctx)
  assert.equal(updated.length, 2)
  assert.equal(updated[0], original[0])
  assert.equal(updated[1].progress, 'hello')
  assert.equal(updated[1].outputLines, 1)
  const appended = applyEvent(next, { type: 'bash_execution_update', id: second.id, delta: '\nworld\n' } as PiEvent)
  const continued = taskRecordsOfThread(appended, ctx)[1]
  assert.equal(continued.progress, 'hello\nworld\n')
  assert.equal(continued.outputLines, 2)
  assert.equal(updated[1].target.taskKey, original[1].target.taskKey)
  assert.match(updated[1].target.taskKey, /#1$/)
  assert.deepEqual(updated, taskRecordsOfThread(next.slice(), ctx))
})

test('the rail resolves titles only after limiting live rows, while the page retains history', () => {
  const call = (id: string, startedAt: number) =>
    tool({ id, startedAt, toolName: 'bash', args: { command: 'echo ' + id } })
  const threads = {
    current: { items: [call('current', 0)] },
    settled: { items: [call('unfinished', 0)], run: { settled: true } },
    finished: { items: [bash('done', 1, { exitCode: 0 })] },
    excluded: { items: [call('excluded', 0)] },
    older: { items: [call('first', 2), call('second', 2)] },
    newer: { items: [call('third', 3)] },
    empty: { items: [] }
  }
  const names: string[] = []
  const options = {
    currentKey: 'current',
    exclude: (key: string) => key === 'excluded',
    nameOf: (key: string) => { names.push(key); return key.toUpperCase() }
  }
  const rail = tasksAcrossThreads(threads, options)
  assert.deepEqual(names, ['older'])
  assert.deepEqual(rail.map(row => row.itemId), ['first', 'second'])
  assert.deepEqual(rail.map(row => row.sessionName), ['OLDER', 'OLDER'])
  assert.deepEqual(tasksAcrossThreads(threads, { ...options, limit: 0 }), [])
  assert.deepEqual(names, ['older'])
  const page = taskRecordsAcrossThreads(threads, options)
  assert.equal(page.find(row => row.itemId === 'unfinished')?.state, 'unrecorded')
  assert.equal(page.find(row => row.command === 'done')?.state, 'completed')
  const unnamed = taskRecordsAcrossThreads(threads)
  const original = taskRecordsOfThread(threads.older.items, { sessionKey: 'older' })[0]
  assert.equal(unnamed.find(row => row.itemId === 'first'), original)
  assert.equal(page.find(row => row.itemId === 'first')?.sessionName, 'OLDER')
  assert.equal(original.sessionName, undefined)
  assert.ok(page.some(row => row.itemId === 'third'))
  assert.ok(!names.includes('empty'))
})

test('one shell call has one stable key, whatever the hydrated item id is', () => {
  const messages = [
    {
      role: 'assistant',
      timestamp: 1_000,
      content: [
        { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'npm run build' } }
      ]
    },
    {
      role: 'toolResult',
      timestamp: 6_000,
      toolCallId: 'call-1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'built' }],
      durationMs: 5_000,
      isError: false,
      details: { desktopShell: { exitCode: 0 } }
    }
  ] as unknown as AgentMessage[]

  const first = itemsFromMessages(messages)
  const second = itemsFromMessages(messages, { idBase: 'subagent' })
  const firstRecord = taskRecordsOfThread(first, { sessionKey: 's1' })[0]
  const secondRecord = taskRecordsOfThread(second, { sessionKey: 's1' })[0]

  assert.equal(firstRecord.target.taskKey, 'call-1')
  assert.equal(secondRecord.target.taskKey, 'call-1')
  // The item ids differ between the two projections; the task key does not.
  const firstTool = first.find((item) => item.kind === 'tool')
  const secondTool = second.find((item) => item.kind === 'tool')
  assert.notEqual(firstTool?.id, secondTool?.id)

  // The end record is now readable after a reopen: the exit code is persisted
  // beside the result, and the start is derived from the recorded duration.
  const hydrated = firstTool as ToolItem
  assert.equal(hydrated.exitCode, 0)
  assert.equal(hydrated.startedAt, 1_000)
  assert.equal(hydrated.finishedAt, 6_000)
  assert.equal(firstRecord.state, 'completed')
  assert.equal(firstRecord.durationMs, 5_000)
})

test('a live run keeps the exit code and start it saw through a hydration merge', () => {
  const live = tool({
    id: 'tool-live',
    toolCallId: 'call-2',
    toolName: 'bash',
    args: { command: 'pnpm test' },
    status: 'running',
    startedAt: 500
  })
  const saved = tool({
    id: 'tool-saved',
    toolCallId: 'call-2',
    toolName: 'bash',
    args: { command: 'pnpm test' },
    status: 'error',
    startedAt: 500,
    finishedAt: 4_500,
    durationMs: 4_000,
    exitCode: 2
  })
  const [merged] = mergeHydratedItems([saved], [live])
  assert.equal(merged.kind, 'tool')
  if (merged.kind !== 'tool') throw new Error('expected a tool node')
  assert.equal(merged.status, 'error')
  assert.equal(merged.exitCode, 2)
  assert.equal(merged.startedAt, 500)
  assert.equal(merged.durationMs, 4_000)
})

test('the six task states are read from the call and the run that owns it', () => {
  const running = tool({
    id: 'running',
    toolName: 'bash',
    args: { command: 'npm run watch' },
    startedAt: 1_000
  })
  const completed = tool({
    id: 'completed',
    toolName: 'bash',
    args: { command: 'npm run build' },
    status: 'ok',
    startedAt: 2_000,
    finishedAt: 8_000
  })
  const failed = tool({
    id: 'failed',
    toolName: 'powershell',
    args: { command: 'pnpm test' },
    status: 'error',
    startedAt: 2_000,
    finishedAt: 5_000,
    exitCode: 1
  })
  const stopped = tool({
    id: 'stopped',
    toolName: 'bash',
    args: { command: 'npm run dev' },
    status: 'aborted',
    startedAt: 2_000,
    finishedAt: 6_000
  })
  const interrupted = { ...stopped, id: 'interrupted', interrupted: true }

  const records = taskRecordsOfThread(
    [running, completed, failed, stopped, interrupted],
    { sessionKey: 's1' }
  )
  assert.deepEqual(records.map((record) => record.state), [
    'running',
    'completed',
    'failed',
    'stopped',
    'interrupted'
  ])
  assert.equal(records[2].exitCode, 1)
  assert.equal(signalStatusOf('interrupted'), 'aborted')

  // A settled run that still holds a running tool has no end record: the
  // honest word is "No result recorded", not a invented failure.
  const settled = taskRecordsOfThread([running], { sessionKey: 's1', settled: true })
  assert.equal(settled[0].state, 'unrecorded')
  assert.equal(TASK_STATE_LABEL.unrecorded, 'No result recorded')
})

test('the two-second grace is a visibility gate, not a lifetime', () => {
  const records = taskRecordsOfThread(
    [
      tool({
        id: 'live',
        toolName: 'bash',
        args: { command: 'npm run watch' },
        startedAt: 1_000
      }),
      tool({
        id: 'quick',
        toolName: 'bash',
        args: { command: 'git status' },
        status: 'ok',
        startedAt: 2_000,
        finishedAt: 2_400
      }),
      tool({
        id: 'long',
        toolName: 'bash',
        args: { command: 'npm run build' },
        status: 'ok',
        startedAt: 2_000,
        finishedAt: 8_000
      })
    ],
    { sessionKey: 's1' }
  )
  assert.deepEqual(visibleLiveTasks(records, 2_999).map((record) => record.itemId), [])
  assert.deepEqual(visibleLiveTasks(records, 3_000).map((record) => record.itemId), ['live'])
  // A day later the finished command is still a record; only its row is gone.
  assert.deepEqual(recentTasks(records).map((record) => record.itemId), ['long'])
  assert.equal(recentTasks(records)[0].qualified, true)
})

test('Recent keeps the newest three qualified outcomes, newest first', () => {
  const items = Array.from({ length: 5 }, (_, index) =>
    tool({
      id: `build-${index}`,
      toolName: 'bash',
      args: { command: `npm run build ${index}` },
      status: 'ok',
      startedAt: index * 10_000,
      finishedAt: index * 10_000 + 5_000
    })
  )
  const records = taskRecordsOfThread(items, { sessionKey: 's1' })
  assert.deepEqual(
    recentTasks(records).map((record) => record.itemId),
    ['build-4', 'build-3', 'build-2']
  )
})

test('bounded command lists preserve stable ordering across batches and missing times', () => {
  const [base] = taskRecordsOfThread([bash('test', 1)], { sessionKey: 's' })
  for (const times of [
    (i: number) => i,
    (i: number) => -i,
    (i: number) => Math.floor(i / 7),
    (i: number) => i % 11 === 0 ? undefined : (i * 67) % 93
  ]) {
    const rows = Object.freeze(Array.from({ length: 2101 }, (_, i) => ({
      ...base, itemId: String(i), startedAt: times(i), finishedAt: times(i),
      qualified: i % 5 !== 0, state: i % 3 ? 'completed' as const : 'running' as const
    })))
    const index = rows.slice().sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
    const recent = rows.filter(row => row.qualified && row.state !== 'running')
      .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
    for (const limit of [0, 1, 3, 7, 16, 50, 500, 3000]) {
      assert.deepEqual(taskIndex(rows, limit), index.slice(0, limit))
      assert.deepEqual(recentTasks(rows, limit), recent.slice(0, limit))
    }
  }
})

test('a proposed call and a non-shell tool are not tasks', () => {
  const records = taskRecordsOfThread(
    [
      tool({ id: 'proposed', toolName: 'bash', args: { command: 'rm -rf build' }, status: 'proposed' }),
      tool({ id: 'grep', toolName: 'grep', args: { pattern: 'TODO' } }),
      tool({ id: 'empty', toolName: 'bash', args: { command: '   ' } }),
      tool({ id: 'sub', toolName: 'subagent', args: { task: 'Audit' } })
    ],
    { sessionKey: 's1' }
  )
  assert.deepEqual(records, [])
})

test('markAborted keeps the output the command reached and marks a crash', () => {
  const items = [
    tool({
      id: 'build',
      toolName: 'bash',
      args: { command: 'npm run build' },
      status: 'running',
      startedAt: 1_000,
      progress: 'vite v5 compiling\n'
    })
  ]
  const [aborted] = markAborted(items, { interrupted: true })
  assert.equal(aborted.kind, 'tool')
  if (aborted.kind !== 'tool') throw new Error('expected a tool node')
  assert.equal(aborted.status, 'aborted')
  assert.equal(aborted.progress, 'vite v5 compiling\n')
  assert.equal(aborted.interrupted, true)

  const [stopped] = markAborted(items)
  assert.equal(stopped.kind, 'tool')
  if (stopped.kind !== 'tool') throw new Error('expected a tool node')
  assert.equal(stopped.interrupted, undefined)
})

test('an inline command is a task of its own, with a key that two identical calls cannot share', () => {
  const records = taskRecordsOfThread(
    [
      bash('pnpm test', 1_000, { exitCode: 0, finishedAt: 4_000, durationMs: 3_000 }),
      bash('pnpm test', 1_000, {
        exitCode: 0,
        finishedAt: 4_000,
        durationMs: 3_000,
        excludeFromContext: true
      }),
      bash('sleep 60', 5_000),
      bash('interrupted', 6_000, { cancelled: true, exitCode: 130, finishedAt: 7_000, durationMs: 1_000 })
    ],
    { sessionKey: 's1' }
  )
  assert.deepEqual(records.map((record) => record.source), ['you', 'you', 'you', 'you'])
  assert.equal(new Set(records.map((record) => record.target.taskKey)).size, 4)
  assert.equal(records[1].sessionOnly, true)
  assert.equal(records[2].state, 'running')
  assert.equal(records[2].progress, '')
  assert.equal(records[3].state, 'stopped')
  assert.equal(records[0].state, 'completed')
})

test('the other-conversation scope is live, loaded and never the side chat', () => {
  const live = tool({
    id: 'far-live',
    toolCallId: 'call-far-live',
    toolName: 'bash',
    args: { command: 'pnpm dev' },
    startedAt: 5
  })
  const done = tool({
    id: 'far-done',
    toolCallId: 'call-far-done',
    toolName: 'bash',
    args: { command: 'pnpm build' },
    status: 'ok',
    startedAt: 4,
    finishedAt: 9
  })
  const side = tool({
    id: 'side',
    toolCallId: 'call-side',
    toolName: 'bash',
    args: { command: 'side work' },
    startedAt: 6
  })
  const records = tasksAcrossThreads(
    {
      current: { items: [live] },
      other: { items: [done, live], run: { settled: false, runId: 'run-2' } },
      'draft:side:x': { items: [side] }
    },
    { currentKey: 'current', nameOf: () => 'Other conversation' }
  )
  assert.deepEqual(records.map((record) => record.target.taskKey), ['call-far-live'])
  assert.equal(records[0].sessionName, 'Other conversation')
  assert.equal(records[0].state, 'running')
})
