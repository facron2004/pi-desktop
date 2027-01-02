import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { applyEvent, itemsFromMessages, type ThreadItem, type ToolItem } from '../src/renderer/src/lib/thread'
import { projectReusableItems } from '../src/renderer/src/lib/reuse-items'
import { buildTurns } from '../src/renderer/src/lib/turns'
import type { AgentMessage } from '../src/shared/types'
import {
  findSubagentTask,
  subagentTaskTool,
  subagentCalls,
  subagentTasks,
  isActiveSubagent,
  summarizeSubagents,
  subagentPreview,
  type SubagentTreeTask
} from '../src/renderer/src/lib/subagents'

/** A ToolItem shaped like the subagent calls the reducer projects. */
function tool(patch: Partial<ToolItem> = {}): ToolItem {
  return {
    id: 'node', kind: 'tool', toolCallId: 'batch', toolName: 'subagent',
    args: { tasks: [{ task: 'Inspect' }, { task: 'Verify' }] },
    status: 'running', timestamp: 1, order: 1, ...patch
  }
}

/** A bare SubagentTreeTask for the pure helpers (no reducer replay needed). */
function task(patch: Partial<SubagentTreeTask> = {}): SubagentTreeTask {
  return {
    id: 'batch:0',
    task: 'Inspect',
    cwd: '',
    status: 'completed',
    ...patch
  }
}

function message(role: string, content: AgentMessage['content'], timestamp = 1): AgentMessage {
  return { role, content, timestamp }
}

test('subagentTasks flattens two subagent calls in order and ignores unrelated tool nodes', () => {
  const first = tool({ id: 'call-1', toolCallId: 'call-1', args: { tasks: [{ task: 'Inspect' }, { task: 'Verify' }] } })
  const unrelated = tool({ id: 'read-1', toolCallId: 'read-1', toolName: 'read', args: { path: 'a.ts' } })
  const second = applyEvent([], {
    type: 'tool_execution_end', toolCallId: 'call-2', toolName: 'subagent', isError: false,
    result: { content: [{ type: 'text', text: 'Done' }], details: { results: [{ task: 'Summarise', status: 'completed' }] } }
  })
  const items = [first, unrelated, ...second]
  const tasks = subagentTasks(items)
  assert.deepEqual(tasks.map((t) => t.task), ['Inspect', 'Verify', 'Summarise'])
  assert.deepEqual(tasks.map((t) => t.id), ['call-1:0', 'call-1:1', 'call-2:0'])
  // Equivalent to subagentCalls(items).flatMap((call) => call.tasks).
  assert.deepEqual(tasks, subagentCalls(items).flatMap((call) => call.tasks))
})

test('selection resolves the current child across replay, live updates and session switches', () => {
  const id = 'provider:call:3'
  const selected = id + ':0'
  const row = tool({ toolName: 'swarm_task', toolCallId: id, args: { name: 'worker', task: 'Inspect' } })
  const history = [row, tool({ toolCallId: 'batch:2' }), tool({ toolCallId: 'reader', toolName: 'read' })]
  const expected = subagentTasks(history)
  assert.equal(findSubagentTask(history, selected), expected[0])
  assert.equal(findSubagentTask(history, selected), expected[0])
  assert.equal(findSubagentTask(history, 'batch:2:1'), expected[2])
  assert.equal(subagentTaskTool(history, selected)?.toolCallId, id)
  for (const invalid of [id, id + ':00', id + ':', id + ':1', 'reader:0', 'missing:0']) {
    assert.equal(findSubagentTask(history, invalid), undefined)
    assert.equal(subagentTaskTool(history, invalid), undefined)
  }
  const live = applyEvent(history, {
    type: 'tool_execution_end', toolCallId: id, toolName: 'swarm_task', isError: false,
    result: { content: [{ type: 'text', text: 'Result' }] }
  })
  assert.equal(findSubagentTask(live, selected)?.output, 'Result')
  assert.equal(findSubagentTask(history, selected)?.output, undefined)
  const alternate = [tool({ ...row, args: { name: 'other', task: 'Different' } })]
  assert.equal(findSubagentTask(alternate, selected)?.task, 'Different')
  assert.equal(findSubagentTask(live, selected)?.output, 'Result')
  const legacy = [tool({ id: 'legacy:row', toolCallId: '' })]
  assert.equal(findSubagentTask(legacy, 'legacy:row:1')?.task, 'Verify')
  assert.equal(subagentTaskTool(legacy, 'legacy:row:1'), undefined)
})

test('selecting a Swarm child leaves unrelated delegation payloads untouched', () => {
  const unrelated = tool({ toolCallId: 'other' })
  Object.defineProperty(unrelated, 'details', { get: () => assert.fail('unrelated results were projected') })
  const row = tool({ toolName: 'swarm_message', toolCallId: 'target', args: { name: 'worker', message: 'Check' } })
  const items = [unrelated, row]
  assert.equal(findSubagentTask(items, 'target:0')?.task, 'Check')
  assert.equal(subagentTaskTool(items, 'target:0')?.toolCallId, 'target')
})

test('subagentTasks returns [] for a thread with no subagent calls', () => {
  const items = itemsFromMessages([
    { role: 'user', timestamp: 1, content: 'hello' },
    { role: 'assistant', timestamp: 2, content: [{ type: 'toolCall', id: 'r', name: 'read', arguments: { path: 'a.ts' } }] },
    { role: 'toolResult', timestamp: 3, toolCallId: 'r', toolName: 'read', isError: false, content: [{ type: 'text', text: 'file contents' }] }
  ])
  assert.deepEqual(subagentTasks(items), [])
  assert.deepEqual(subagentTasks([]), [])
})

test('isActiveSubagent is true only for running and queued tasks', () => {
  for (const status of ['running', 'queued'] as const) {
    assert.equal(isActiveSubagent(task({ status })), true, `${status} is active`)
  }
  for (const status of ['proposed', 'completed', 'failed', 'aborted', 'timed_out'] as const) {
    assert.equal(isActiveSubagent(task({ status })), false, `${status} is not active`)
  }
})

test('summarizeSubagents counts total, active and finished, leaving proposed in total only', () => {
  const tasks = [
    task({ status: 'running' }),
    task({ status: 'queued' }),
    task({ status: 'completed' }),
    task({ status: 'failed' }),
    task({ status: 'aborted' }),
    task({ status: 'timed_out' }),
    task({ status: 'proposed' })
  ]
  assert.deepEqual(summarizeSubagents(tasks), { total: 7, active: 2, finished: 4 })
  assert.deepEqual(summarizeSubagents([]), { total: 0, active: 0, finished: 0 })
})

test('subagentPreview prefers live progressText over activity while running', () => {
  const live = task({
    status: 'running',
    progressText: 'Streaming lines 1-2 of the file',
    activity: 'Reading src/index.ts',
    toolName: 'read',
    output: 'should not win'
  })
  assert.equal(subagentPreview(live), 'Streaming lines 1-2 of the file')
  // With no progress text, the running activity/toolName pair is the preview.
  const activity = task({ status: 'running', activity: 'Reading', toolName: 'read', output: 'should not win' })
  assert.equal(subagentPreview(activity), 'Reading · read')
})

test('subagentPreview prefers errorMessage over output for a failed task', () => {
  assert.equal(
    subagentPreview(task({ status: 'failed', errorMessage: 'Child exited with code 3', output: 'partial work' })),
    'Child exited with code 3'
  )
  // The same terminal group reads errorMessage first.
  assert.equal(
    subagentPreview(task({ status: 'aborted', errorMessage: 'Stopped by the user', output: 'partial work' })),
    'Stopped by the user'
  )
  assert.equal(
    subagentPreview(task({ status: 'timed_out', errorMessage: 'Subagent timed out', output: 'partial work' })),
    'Subagent timed out'
  )
})

test('subagentPreview picks the newest assistant text and ignores thinking/toolCall/image blocks', () => {
  const withNewestText = task({
    status: 'completed',
    messages: [
      message('assistant', 'old answer', 1),
      message('user', 'do the thing', 2),
      message('assistant', [
        { type: 'thinking', thinking: 'hidden reasoning' },
        { type: 'toolCall', id: 'c', name: 'read', arguments: { path: 'a.ts' } },
        { type: 'image', data: 'AAA', mimeType: 'image/png' },
        { type: 'text', text: 'The newest' },
        { type: 'text', text: 'answer is 42' }
      ], 3)
    ]
  })
  assert.equal(subagentPreview(withNewestText), 'The newest answer is 42')

  // A newest assistant message with no text blocks is skipped; an older
  // assistant text is then used, and non-text blocks never leak in.
  const skipEmptyNewest = task({
    status: 'completed',
    messages: [
      message('assistant', 'older real answer', 1),
      message('assistant', [
        { type: 'thinking', thinking: 'just thinking' },
        { type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'ls' } }
      ], 2)
    ]
  })
  assert.equal(subagentPreview(skipEmptyNewest), 'older real answer')
})

test('subagentPreview falls back to output, then activity/toolName, then progressText', () => {
  assert.equal(
    subagentPreview(task({ status: 'completed', output: 'Final answer text', activity: 'Reading', toolName: 'read' })),
    'Final answer text'
  )
  assert.equal(
    subagentPreview(task({ status: 'completed', activity: 'Reading', toolName: 'read' })),
    'Reading · read'
  )
  assert.equal(subagentPreview(task({ status: 'completed', activity: 'Working' })), 'Working')
  assert.equal(subagentPreview(task({ status: 'completed', toolName: 'bash' })), 'bash')
  assert.equal(
    subagentPreview(task({ status: 'completed', progressText: 'A tail of the answer' })),
    'A tail of the answer'
  )
  // A whitespace-only source is skipped rather than returned.
  assert.equal(
    subagentPreview(task({ status: 'completed', output: '   \n\t  ', activity: 'Reading', toolName: 'read' })),
    'Reading · read'
  )
})

test('subagentPreview collapses whitespace and clamps long values to 240 chars ending in an ellipsis', () => {
  assert.equal(
    subagentPreview(task({ status: 'completed', output: '  first line\n\tsecond   line\r\n  third  ' })),
    'first line second line third'
  )
  const preview = subagentPreview(task({ status: 'completed', output: 'x'.repeat(300) }))
  assert.equal(preview.length, 240)
  assert.equal(preview.slice(0, 239), 'x'.repeat(239))
  assert.equal(preview.endsWith('…'), true)
})

test('subagentPreview returns an empty string for a queued task with no content', () => {
  assert.equal(subagentPreview(task({ status: 'queued' })), '')
})

test('a finished task preview can come from its replayed messages rather than raw thinking text', () => {
  const items = itemsFromMessages([
    { role: 'assistant', timestamp: 1, content: [{ type: 'toolCall', id: 'batch', name: 'subagent', arguments: { tasks: [{ task: 'Review' }] } }] },
    {
      role: 'toolResult', timestamp: 2, toolCallId: 'batch', toolName: 'subagent', isError: false,
      content: [],
      details: { results: [
        { task: 'Review', status: 'completed', messages: [
          { role: 'assistant', timestamp: 3, content: [
            { type: 'thinking', thinking: 'RAW HIDDEN THOUGHT' },
            { type: 'text', text: 'The refactor is complete.' }
          ] }
        ] }
      ] }
    }
  ])
  const finished = subagentTasks(items)[0]
  assert.equal(finished.status, 'completed')
  const preview = subagentPreview(finished)
  assert.equal(preview, 'The refactor is complete.')
  assert.equal(preview.includes('RAW HIDDEN THOUGHT'), false)
})

/* ------------------------------------------------------------------ *
 * A re-projected transcript keeps its identities
 *
 * A running child's task snapshot is re-parsed on every update, so the
 * messages array is a new pointer each time even when its content is not.
 * If the projection mints fresh ids from it, every turn is a new React key
 * and the panel rebuilds its whole transcript on every child event — the
 * flicker the subagent conversation used to show.
 * ------------------------------------------------------------------ */

const childTranscript: AgentMessage[] = [
  { role: 'user', timestamp: 1_000, content: 'Inspect apps/api/src/store' },
  {
    role: 'assistant',
    timestamp: 2_000,
    content: [
      { type: 'text', text: 'Reading the schema first.' },
      { type: 'toolCall', id: 'call_schema', name: 'read', arguments: { path: 'db.ts' } }
    ]
  },
  {
    role: 'toolResult',
    timestamp: 3_000,
    toolCallId: 'call_schema',
    toolName: 'read',
    isError: false,
    content: 'export function initSchema() {}'
  },
  { role: 'compactionSummary', timestamp: 3_500, content: '', summary: 'earlier work' },
  { role: 'assistant', timestamp: 4_000, content: 'N+1 queries in listItems().' }
]

const idsOf = (items: ThreadItem[]): string[] => items.map((item) => item.id)
const assistantsOf = (items: ThreadItem[]): string[] =>
  items.filter((item) => item.kind === 'assistant').map((item) => item.id)

test('re-projecting the same child transcript keeps every id and position', () => {
  const first = itemsFromMessages(childTranscript, { idBase: 'subagent-batch:0' })
  // The child's snapshot arrives as freshly parsed JSON on every update.
  const reparsed = JSON.parse(JSON.stringify(childTranscript)) as AgentMessage[]
  const second = itemsFromMessages(reparsed, { idBase: 'subagent-batch:0' })
  assert.deepEqual(idsOf(second), idsOf(first))
  assert.deepEqual(second.map((item) => item.order), first.map((item) => item.order))
  // One projection still names each item once.
  assert.equal(new Set(idsOf(first)).size, first.length)
})

test('a child that grows keeps the identities it already had', () => {
  const first = itemsFromMessages(childTranscript, { idBase: 'subagent-batch:0' })
  const grown = [
    ...childTranscript,
    { role: 'assistant', timestamp: 5_000, content: 'Writing the fix.' }
  ] as AgentMessage[]
  const second = itemsFromMessages(grown, { idBase: 'subagent-batch:0' })
  assert.deepEqual(idsOf(second).slice(0, first.length), idsOf(first))
  assert.equal(second.at(-1)!.id, 'subagent-batch:0:assistant:5000')
})

test('a truncated transcript keeps the identity of what is left', () => {
  const first = itemsFromMessages(childTranscript, { idBase: 'subagent-batch:0' })
  // The main process drops the oldest messages past its limits; what survives
  // must not be renamed just because it moved to the front.
  const window = itemsFromMessages(childTranscript.slice(2), { idBase: 'subagent-batch:0' })
  const toolId = (items: ThreadItem[]) => items.find((item) => item.kind === 'tool')?.id
  assert.equal(toolId(window), toolId(first))
  assert.deepEqual(assistantsOf(window), assistantsOf(first).slice(1))
})

test('two subagent transcripts never share ids, and a plain replay still mints fresh ones', () => {
  const first = itemsFromMessages(childTranscript, { idBase: 'subagent-batch:0' })
  const second = itemsFromMessages(childTranscript, { idBase: 'subagent-batch:1' })
  assert.notEqual(first[0]!.id, second[0]!.id)
  // The default stays positional-free: callers that never asked for stability
  // keep the counter-minted ids the rest of the app already uses.
  assert.notEqual(itemsFromMessages(childTranscript)[0]!.id, itemsFromMessages(childTranscript)[0]!.id)
})

test('the subagent panel gives an unchanged row its own object back', () => {
  // The wiring is the fix: a stable projection with no caller reusing it would
  // still rebuild every turn. Held to the call site, like the other component
  // rules.
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/SubagentConversation.tsx'),
    'utf8'
  )
  assert.match(source, /projectReusableItems\(task\.messages \?\? \[\], previousItems\.current, `subagent-\$\{task\.id\}`\)/)
})

/* ------------------------------------------------------------------ *
 * Reuse is what keeps the settled turns out of a child update
 * ------------------------------------------------------------------ */

const twoTurnTranscript = (reply: string): AgentMessage[] => [
  ...childTranscript,
  { role: 'user', timestamp: 5_000, content: 'Now write the fix.' },
  { role: 'assistant', timestamp: 6_000, content: reply }
]

test('one child update keeps every row and turn it did not change', () => {
  const idBase = 'subagent-batch:0'
  const first = projectReusableItems(twoTurnTranscript('Writing.'), [], idBase)
  const firstTurns = buildTurns(first)
  assert.equal(firstTurns.length, 2)

  // The child's reply streams: the last row changes, everything before it is the
  // same message parsed again into new objects.
  const next = projectReusableItems(twoTurnTranscript('Writing the fix now.'), first, idBase)
  const nextTurns = buildTurns(next)

  assert.equal(next.length, first.length)
  assert.deepEqual(next.map((item) => item.id), first.map((item) => item.id), 'ids are stable')
  for (let index = 0; index < first.length - 1; index += 1) {
    assert.equal(next[index], first[index], `row ${index} should be the object it was`)
  }
  assert.notEqual(next.at(-1), first.at(-1), 'the row that changed is a new object')
  // The settled turn is reused, so its components never render again; only the
  // turn the streamed reply belongs to is rebuilt.
  assert.equal(nextTurns[0], firstTurns[0], 'the settled turn was rebuilt')
  assert.notEqual(nextTurns[1], firstTurns[1], 'the streaming turn must follow its reply')
})

test('a row whose content changed is never served from the cache', () => {
  const idBase = 'subagent-batch:0'
  const first = projectReusableItems(twoTurnTranscript('Writing.'), [], idBase)
  // Same id (the timestamp names the user message), different text: reuse has to
  // compare the content, not only the id.
  const edited = twoTurnTranscript('Writing.')
  edited[0] = { role: 'user', timestamp: 1_000, content: 'Inspect apps/api/src/schema' }
  const next = projectReusableItems(edited, first, idBase)
  assert.notEqual(next[0], first[0], 'an edited prompt kept its old row')
  for (let index = 1; index < first.length; index += 1) {
    assert.equal(next[index], first[index], `row ${index} should be the object it was`)
  }
})

test('SubagentStage and SubagentConversation wire Swarm stop and live worker progress cleanly', () => {
  const conv = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/SubagentConversation.tsx'),
    'utf8'
  )
  const stage = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/SubagentStage.tsx'),
    'utf8'
  )

  // SubagentConversation allows Stop when onCancel is passed for Swarm tasks, prioritizes
  // approval-wait ahead of Running {tool}, and shows live tool/activity.
  assert.doesNotMatch(conv, /canStop = Boolean\(onCancel\) && active && task\.source !== 'swarm'/)
  assert.match(conv, /task\.source === 'swarm' && task\.status === 'dispatched'/)
  assert.match(
    conv,
    /activityText === 'Waiting for approval'[\s\S]{0,160}?t\('Waiting for approval'\)[\s\S]{0,160}?t\('Running \{tool\}'\)\.replace\('\{tool\}', \(\) => toolText\)/
  )
  assert.match(conv, /\{liveActivity \? \(\s*<div className="subagent-conversation__truncated" role="status">/)

  // SubagentStage reconciles settled wait:false turns, overlays live SWARM_STATUS_KEY
  // snapshots (including approval-wait, exact ` · `-segment matching, queued/dispatched
  // taskMatches guards, finishedAt clearing on running promotion), and wires stopSwarmWorker.
  assert.match(stage, /swarmAssignments\(items\)/)
  assert.match(stage, /entry\.key === SWARM_STATUS_KEY/)
  assert.match(stage, /parseSwarmSnapshots\(swarmRosterText\)/)
  assert.match(stage, /stopSwarmWorker\(swarmWorkerName, targetSessionKey \|\| undefined\)/)
  assert.match(stage, /liveWorker\.task\.split\(' · '\)\.some\(\(part\) => part\.trim\(\) === task\.task\)/)
  assert.match(stage, /\(task\.status === 'queued' \|\| task\.status === 'dispatched'\) && taskMatches/)
  assert.match(stage, /nextStatus === 'running' \? \{ finishedAt: undefined \} : \{\}/)
  assert.match(stage, /liveWorker\.waitingApproval\s*\?\s*'Waiting for approval'/)
  assert.match(stage, /liveWorker\.pendingApprovalTool \?\? liveWorker\.toolName \?\? task\.toolName/)
  assert.match(stage, /progressText:\s*liveWorker\.progressText \|\| task\.progressText/)
  assert.match(stage, /if \(task\.status !== 'dispatched' \|\| liveWorker\.finishedAt === undefined\) return task\s*if \(!taskMatches\) return task/)
  assert.match(stage, /Boolean\(liveWorker && isSwarmWorking\(liveWorker\)\) &&\s*liveTaskMatches/)
})
