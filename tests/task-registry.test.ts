import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentMessage } from '@shared/types'
import {
  itemsFromMessages,
  markAborted,
  type BashItem,
  type ToolItem
} from '../src/renderer/src/lib/thread'
import {
  TASK_STATE_LABEL,
  recentTasks,
  signalStatusOf,
  taskRecordsOfThread,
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
