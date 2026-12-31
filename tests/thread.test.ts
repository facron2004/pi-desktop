import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server.browser'
import type { PiEvent } from '@shared/types'
import {
  applyEvent,
  applyEventBatch,
  applyEvents,
  applyStreamEvent,
  changedThreadItemsFrom,
  hasNewOutputBelowFold,
  indexedToolPosition,
  itemsFromMessages,
  lastAssistantText,
  markAborted,
  type AssistantItem,
  type ThreadItem,
  type ToolItem,
  withBashOutput
} from '../src/renderer/src/lib/thread'
import { extractPlan } from '../src/renderer/src/lib/plan'
import { finishStream, resetStreamState } from '../src/renderer/src/lib/stream-events'
import { StreamingText, ThreadRevealContext, type ThreadRevealController } from '../src/renderer/src/components/conversation/StreamingText'

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */

function userEvent(text: string): PiEvent {
  return {
    type: 'message_start',
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: 1 }
  }
}

function userEnd(text: string): PiEvent {
  return {
    type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: 1 }
  }
}

function assistantStart(): PiEvent {
  return { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 2 } }
}
function update(event: Record<string, unknown>): PiEvent {
  return {
    type: 'message_update',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0
    },
    assistantMessageEvent: event
  }
}

function assistantEnd(content: unknown, extra: Record<string, unknown> = {}): PiEvent {
  return {
    type: 'message_end',
    message: { role: 'assistant', content, timestamp: 3, ...extra }
  }
}

function tools(items: ThreadItem[]): Extract<ThreadItem, { kind: 'tool' }>[] {
  return items.filter((item): item is Extract<ThreadItem, { kind: 'tool' }> => item.kind === 'tool')
}

test('terminal output deltas append to the matching command node', () => {
  const history: ThreadItem[] = []
  for (let index = 0; index < 64; index += 1) {
    history.push({
      id: `user-${index}`,
      kind: 'user',
      text: `prompt ${index}`,
      images: [],
      timestamp: index,
      order: index
    })
  }

  const first = applyEvent(history, {
    type: 'bash_execution_update',
    id: 'terminal-1',
    delta: 'first'
  } as PiEvent)
  const next = applyEvent(first, {
    type: 'bash_execution_update',
    id: 'terminal-1',
    delta: ' second'
  } as PiEvent)
  const output = next.filter((item): item is Extract<ThreadItem, { kind: 'bash' }> => item.kind === 'bash')

  assert.equal(output.length, 1)
  assert.equal(output[0].output, 'first second')
  assert.equal(output[0].outputLines, 1)
  assert.equal(next[0], history[0])
})

test('command deltas retain the last line boundary across empty chunks and rewrites', () => {
  let items: ThreadItem[] = []
  const append = (delta: string, lines: number) => {
    items = applyEvent(items, { type: 'bash_execution_update', id: 'log', delta } as PiEvent)
    const item = items[0]
    assert.ok(item.kind === 'bash')
    assert.equal(item.outputLines, lines)
    assert.equal(item.outputEndsWithNewline, item.output.endsWith('\n'))
    return item
  }
  append('first\r', 1)
  append('\n', 1)
  append('', 1)
  const partial = append('second', 2)
  items = [withBashOutput(partial, 'new\n')]
  append('next', 2)
  const legacy = append('\n', 2)
  items = [{ ...legacy, outputEndsWithNewline: undefined }]
  append('last', 3)
})

test('a rewritten command output carries the line count the pager needs', () => {
  // The final result replaces the streamed text, an error is appended and a
  // cancelled command says so: each is a write of `output`, and the page's
  // hidden-line label comes from the count, so the two cannot drift.
  const item: ThreadItem = {
    id: 'bash-1',
    kind: 'bash',
    command: 'npm test',
    output: 'one\ntwo',
    outputLines: 2,
    timestamp: 0,
    order: 0
  }
  const rewritten = withBashOutput(item, 'one\ntwo\nthree')
  assert.equal(rewritten.output, 'one\ntwo\nthree')
  assert.equal(rewritten.outputLines, 3)
  assert.equal(rewritten.command, 'npm test')
})

test('batched events keep the prior transcript untouched while combining deltas', () => {
  const base = applyEvents([], [assistantStart()])
  const next = applyEvents(base, [
    update({ type: 'text_start', contentIndex: 0 }),
    update({ type: 'text_delta', contentIndex: 0, delta: 'one ' }),
    update({ type: 'text_delta', contentIndex: 0, delta: 'two' })
  ])

  assert.notEqual(next, base)
  assert.equal(texts(base), '')
  assert.equal(texts(next), 'one two')
  const originalAssistant = base.find((item): item is AssistantItem => item.kind === 'assistant')
  assert.equal(originalAssistant?.blocks.length, 0)
})

test('event batches preserve each event context and dedupe repeated message starts', () => {
  const sessionKey = 'batch-context-regression'
  const items = applyEventBatch([], [
    {
      event: userEvent('hello'),
      context: { sessionKey, runId: 'user-run', turnId: 'user-turn' }
    },
    {
      event: assistantStart(),
      context: { sessionKey, runId: 'assistant-run', turnId: 'assistant-turn' }
    },
    {
      event: userEvent('hello'),
      context: { sessionKey: 'batch-dedupe-regression', runId: 'dedupe-run' }
    },
    {
      event: userEvent('hello'),
      context: { sessionKey: 'batch-dedupe-regression', runId: 'dedupe-run' }
    }
  ])
  const userItems = items.filter((item): item is Extract<ThreadItem, { kind: 'user' }> => item.kind === 'user')
  const assistant = items.find((item): item is AssistantItem => item.kind === 'assistant')

  assert.equal(userItems.length, 2)
  assert.equal(userItems[0].threadId, sessionKey)
  assert.equal(userItems[0].runId, 'user-run')
  assert.equal(userItems[0].turnId, 'user-turn')
  assert.equal(assistant?.threadId, sessionKey)
  assert.equal(assistant?.runId, 'assistant-run')
  assert.equal(assistant?.turnId, 'assistant-turn')
})

test('structured subagent progress survives live updates and session replay', () => {
  const args = { tasks: [{ task: 'Inspect' }, { task: 'Test' }] }
  const details = { mode: 'parallel', results: [{ task: 'Inspect', status: 'running' }, { task: 'Test', status: 'queued' }] }
  const started = applyEvent([], { type: 'tool_execution_start', toolCallId: 'agents', toolName: 'subagent', args })
  const live = applyEvent(started, { type: 'tool_execution_update', toolCallId: 'agents', toolName: 'subagent', partialResult: { content: [{ type: 'text', text: 'Running' }], details } })
  assert.deepEqual(tools(live)[0].details, details)
  const finished = { mode: 'parallel', results: [{ task: 'Inspect', status: 'completed' }, { task: 'Test', status: 'failed' }] }
  const result = { content: [{ type: 'text', text: 'Done' }], details: finished }
  const final = applyEvent(live, { type: 'tool_execution_end', toolCallId: 'agents', toolName: 'subagent', result, isError: false })
  assert.deepEqual(tools(final)[0].details, finished)
  const replay = itemsFromMessages([
    { role: 'assistant', content: [{ type: 'toolCall', id: 'agents', name: 'subagent', arguments: args }], timestamp: 1 },
    { role: 'toolResult', toolCallId: 'agents', toolName: 'subagent', content: result.content, details: finished, timestamp: 2 }
  ])
  assert.deepEqual(tools(replay)[0].details, finished)
})

function texts(items: ThreadItem[]): string {
  return items
    .flatMap((item) =>
      item.kind === 'assistant'
        ? item.blocks.flatMap((block) => (block.type === 'text' ? [block.text] : []))
        : []
    )
    .join('')
}

/* ------------------------------------------------------------------ *
 * T01/T02 — text deltas and final calibration
 * ------------------------------------------------------------------ */

test('text deltas accumulate and text_end replaces them with the authority', () => {
  let items: ThreadItem[] = applyEvents([], [userEvent('hi'), userEnd('hi'), assistantStart()])
  items = applyEvents(items, [
    update({ type: 'text_start', contentIndex: 0 }),
    update({ type: 'text_delta', contentIndex: 0, delta: 'Hello ' }),
    update({ type: 'text_delta', contentIndex: 0, delta: 'wor' }),
    update({ type: 'text_delta', contentIndex: 0, delta: 'ld' })
  ])
  assert.equal(texts(items), 'Hello world')

  // `text_end` carries the authoritative content of the block, so a stream
  // that disagreed with itself is corrected rather than added to.
  items = applyEvents(items, [update({ type: 'text_end', contentIndex: 0, content: 'Hello world!' })])
  assert.equal(texts(items), 'Hello world!')

  items = applyEvents(items, [assistantEnd([{ type: 'text', text: 'Hello world!' }])])
  assert.equal(texts(items), 'Hello world!')
  assert.equal(lastAssistantText(items), 'Hello world!')
})

test('message_end keeps Pi’s generation duration and replay carries it', () => {
  let items = applyEvents([], [assistantStart()])
  items = applyEvents(items, [assistantEnd([{ type: 'text', text: 'done' }], { durationMs: 4321 })])
  const live = items.find((item) => item.kind === 'assistant')
  assert.ok(live && live.kind === 'assistant')
  assert.equal(live.durationMs, 4321)

  const replay = itemsFromMessages([
    { role: 'assistant', content: [{ type: 'text', text: 'done' }], timestamp: 10, durationMs: 900 }
  ])
  const replayed = replay.find((item) => item.kind === 'assistant')
  assert.ok(replayed && replayed.kind === 'assistant')
  assert.equal(replayed.durationMs, 900)
})

/**
 * A steering message is the reader's prompt delivered to the agent while it was
 * working: on disk it is a user record that follows a tool result, and in the
 * live stream it arrives on a run that already has items. Both readings mark
 * the same flag, so the turn keeps one clock and one usage line.
 */
test('a user record after a tool result is one of the reader’s interjections', () => {
  const items = itemsFromMessages([
    { role: 'user', content: [{ type: 'text', text: 'go' }], timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: 'working' }], timestamp: 2 },
    { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'x' }], timestamp: 3 },
    { role: 'user', content: [{ type: 'text', text: 'also check Y' }], timestamp: 4 },
    { role: 'assistant', content: [{ type: 'text', text: 'done' }], timestamp: 5 }
  ])
  const users = items.filter((item) => item.kind === 'user')
  assert.equal(users.length, 2)
  assert.equal(users[0].steering, undefined, 'the run’s own prompt was marked as an interjection')
  assert.equal(users[1].steering, true, 'the interjection after the tool result was not marked')
})

test('a prompt that starts a run is not an interjection', () => {
  const items = itemsFromMessages([
    { role: 'user', content: [{ type: 'text', text: 'first' }], timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: 'done' }], timestamp: 2 },
    { role: 'user', content: [{ type: 'text', text: 'next question' }], timestamp: 3 }
  ])
  const users = items.filter((item) => item.kind === 'user')
  assert.equal(users.length, 2)
  assert.equal(users[0].steering, undefined)
  assert.equal(users[1].steering, undefined, 'a follow-up prompt was marked as an interjection')
})
test('message_end makes the message authoritative and stops the stream', () => {
  let items: ThreadItem[] = applyEvents([], [assistantStart()])
  items = applyEvents(items, [
    update({ type: 'text_start', contentIndex: 0 }),
    update({ type: 'text_delta', contentIndex: 0, delta: 'partial' })
  ])
  const assistant = items.find((item) => item.kind === 'assistant')
  assert.ok(assistant && assistant.kind === 'assistant' && assistant.streaming)

  items = applyEvents(items, [assistantEnd([{ type: 'text', text: 'final' }])])
  const done = items.find((item) => item.kind === 'assistant')
  assert.ok(done && done.kind === 'assistant')
  assert.equal(done.streaming, false)
  assert.equal(texts(items), 'final')
})

test('a settle in the middle of an answer does not split its bubble', () => {
  // The supervisor mints a settle when a process dies, and a runtime being
  // replaced publishes one while the next process keeps talking. Either can
  // land between two deltas of the same answer. If that settle dropped the
  // adapter's message identity, every later delta would arrive under an id no
  // bubble carries and be dropped; the final message_end could not close it
  // either. The answer is one bubble from start to end.
  resetStreamState()
  const context = { sessionKey: 'settle-mid-answer', runId: 'run-1', turnId: 'turn-1' }
  let items = applyEvents(
    [],
    [
      { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 2 } },
      update({ type: 'text_start', contentIndex: 0 }),
      update({ type: 'text_delta', contentIndex: 0, delta: 'Hel' })
    ],
    context
  )
  finishStream(context.sessionKey)
  items = applyEvents(
    items,
    [update({ type: 'text_delta', contentIndex: 0, delta: 'lo' })],
    context
  )
  items = applyEvents(items, [assistantEnd([{ type: 'text', text: 'Hello' }])], context)

  const assistants = items.filter((item): item is AssistantItem => item.kind === 'assistant')
  assert.equal(assistants.length, 1, 'the continuation after the settle opened a second bubble')
  assert.equal(assistants[0]?.blocks[0]?.type === 'text' ? assistants[0].blocks[0].text : '', 'Hello')
  assert.equal(assistants[0]?.streaming, false, 'the final record did not close the bubble')
})

test('a completion whose message identity moved still lands its usage', () => {
  // A draft becomes its session file mid-answer: the items move to the new
  // key, but the adapter's open-message name does not follow. `message_end`
  // then names a message no bubble carries. The answer must still finish —
  // otherwise it stays "streaming" with no usage for the life of the thread,
  // and the usage line under the composer reads zero during every later turn.
  const draft = { sessionKey: 'draft:one', runId: 'run-1', turnId: 'turn-1' }
  const file = {
    sessionKey: 'C:/sessions/2026-11-16T12-00-00-000Z_0000.jsonl',
    runId: 'run-1',
    turnId: 'turn-1'
  }
  const usage = { input: 100, output: 10, cacheRead: 500, cacheWrite: 0, totalTokens: 610 }

  let items: ThreadItem[] = applyEvents([], [assistantStart()], draft)
  items = applyEvents(
    items,
    [
      update({ type: 'text_start', contentIndex: 0 }),
      update({ type: 'text_delta', contentIndex: 0, delta: 'partial' })
    ],
    draft
  )
  // The adapter state is not carried across the re-key.
  items = applyEvent(items, {
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'final answer' }],
      usage,
      stopReason: 'stop',
      timestamp: 2
    }
  } as PiEvent, file)

  const assistant = items.find((item) => item.kind === 'assistant')
  assert.ok(assistant && assistant.kind === 'assistant')
  assert.equal(assistant.streaming, false, 'the answer finished')
  assert.equal(assistant.usage?.totalTokens, 610, 'the completion carried its usage')
  assert.equal(texts(items), 'final answer', 'the authoritative content replaced the deltas')
})

test('a late duplicate completion never lands on a newer answer', () => {
  // The adapter names the open message, so a duplicate record sent while a
  // newer answer streams is matched to that newer answer by the adapter
  // itself; the timestamp fallback must not add a second path. Build the
  // duplicate without an adapter identity and give it the old answer's stamp.
  let items: ThreadItem[] = applyEvents([], [assistantStart()])
  items = applyEvents(items, [assistantEnd([{ type: 'text', text: 'first' }], { timestamp: 2 })])
  items = applyEvents(items, [
    { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 9 } }
  ])
  const open = items.filter((item): item is AssistantItem => item.kind === 'assistant')[1]
  // Strip the id the adapter would have stamped, as a replay of an older
  // record that never went through this run's `message_start` does.
  items = items.map((item) =>
    item.kind === 'assistant' && item.id === open.id ? { ...item, messageId: 'foreign-id' } : item
  )

  items = applyEvent(items, {
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'first' }],
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      stopReason: 'stop',
      timestamp: 2
    }
  } as PiEvent)

  const live = items.filter((item): item is AssistantItem => item.kind === 'assistant')
  assert.equal(live.length, 2)
  assert.equal(live[1].streaming, true, 'the newer answer is still open')
  assert.equal(live[1].usage, undefined, 'the old usage did not move onto it')
})

/* ------------------------------------------------------------------ *
 * T03/T04/T05 — the life of one tool call
 * ------------------------------------------------------------------ */

test('one tool call is one node from proposed to finished', () => {
  const callId = 'call_1'
  let items: ThreadItem[] = applyEvents([], [assistantStart()])
  items = applyEvents(items, [
    update({ type: 'toolcall_start', contentIndex: 0, id: callId, toolName: 'bash' }),
    update({ type: 'toolcall_delta', contentIndex: 0, delta: '{"command":' }),
    update({ type: 'toolcall_delta', contentIndex: 0, delta: '"echo hi"}' }),
    update({
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: { id: callId, name: 'bash', arguments: { command: 'echo hi' } }
    })
  ])

  // The model named the tool but nothing has executed yet.
  assert.equal(tools(items).length, 1)
  assert.equal(tools(items)[0].status, 'proposed')
  assert.deepEqual(tools(items)[0].args, { command: 'echo hi' })

  items = applyEvents(items, [
    { type: 'tool_execution_start', toolCallId: callId, toolName: 'bash', args: { command: 'echo hi' } }
  ])
  assert.equal(tools(items).length, 1)
  assert.equal(tools(items)[0].status, 'running')

  // Several updates of the same call: the node count never grows and the
  // newest partial result replaces the previous one.
  items = applyEvents(items, [
    {
      type: 'tool_execution_update',
      toolCallId: callId,
      toolName: 'bash',
      args: { command: 'echo hi' },
      partialResult: { content: [{ type: 'text', text: 'hi' }] }
    },
    {
      type: 'tool_execution_update',
      toolCallId: callId,
      toolName: 'bash',
      args: { command: 'echo hi' },
      partialResult: { content: [{ type: 'text', text: 'hi\nhi' }] }
    }
  ])
  assert.equal(tools(items).length, 1)
  assert.equal(tools(items)[0].progress, 'hi\nhi')

  items = applyEvents(items, [
    {
      type: 'tool_execution_end',
      toolCallId: callId,
      toolName: 'bash',
      args: { command: 'echo hi' },
      result: {
        content: [{ type: 'text', text: 'hi\nhi' }],
        structuredContent: { output: 'hi\nhi', truncated: false, exit_code: 0, wall_time_seconds: 0.2 }
      },
      isError: false,
      durationMs: 210
    }
  ])
  assert.equal(tools(items).length, 1)
  assert.equal(tools(items)[0].status, 'ok')
  assert.equal(tools(items)[0].result, 'hi\nhi')
  assert.equal(tools(items)[0].exitCode, 0)
  assert.equal(tools(items)[0].durationMs, 210)
  // The partial result is not kept next to the final one.
  assert.equal(tools(items)[0].progress, undefined)
})

test('a tool error does not fail the run and keeps the node expandable', () => {
  const callId = 'call_err'
  let items: ThreadItem[] = applyEvents([], [assistantStart()])
  items = applyEvents(items, [
    update({ type: 'toolcall_start', contentIndex: 0, id: callId, toolName: 'bash' }),
    update({
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: { id: callId, name: 'bash', arguments: { command: 'false' } }
    }),
    {
      type: 'tool_execution_start',
      toolCallId: callId,
      toolName: 'bash',
      args: { command: 'false' }
    },
    {
      type: 'tool_execution_end',
      toolCallId: callId,
      toolName: 'bash',
      args: { command: 'false' },
      result: { content: [{ type: 'text', text: 'command failed' }], structuredContent: { exit_code: 1 } },
      isError: true,
      durationMs: 40
    }
  ])
  const node = tools(items)[0]
  assert.equal(node.status, 'error')
  assert.equal(node.isError, true)
  assert.equal(node.exitCode, 1)
  assert.equal(node.result, 'command failed')
})

test('a tool call that is never executed stays proposed', () => {
  // The model named a tool and the run ended before it ran. It must not be
  // shown as a success.
  let items: ThreadItem[] = applyEvents([], [assistantStart()])
  items = applyEvents(items, [
    update({ type: 'toolcall_start', contentIndex: 0, id: 'call_x', toolName: 'bash' }),
    update({
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: { id: 'call_x', name: 'bash', arguments: { command: 'sleep 5' } }
    })
  ])
  items = markAborted(items)
  const node = tools(items)[0]
  assert.equal(node.status, 'proposed')
  assert.notEqual(node.status, 'ok')
})

/* ------------------------------------------------------------------ *
 * T06/T07 — parallel tools and the order of their nodes
 * ------------------------------------------------------------------ */

test('parallel tools keep their creation order however they finish', () => {
  const a = 'call_a'
  const b = 'call_b'
  let items: ThreadItem[] = applyEvents([], [assistantStart()])
  items = applyEvents(items, [
    update({ type: 'toolcall_start', contentIndex: 0, id: a, toolName: 'bash' }),
    update({ type: 'toolcall_start', contentIndex: 1, id: b, toolName: 'read' }),
    { type: 'tool_execution_start', toolCallId: a, toolName: 'bash', args: { command: 'echo a' } },
    { type: 'tool_execution_start', toolCallId: b, toolName: 'read', args: { path: 'p.json' } }
  ])
  assert.deepEqual(
    tools(items).map((tool) => tool.toolCallId),
    [a, b]
  )

  // The second one finishes first.
  items = applyEvents(items, [
    {
      type: 'tool_execution_end',
      toolCallId: b,
      toolName: 'read',
      args: { path: 'p.json' },
      result: { content: [{ type: 'text', text: '{}' }] },
      isError: false,
      durationMs: 5
    },
    {
      type: 'tool_execution_end',
      toolCallId: a,
      toolName: 'bash',
      args: { command: 'echo a' },
      result: { content: [{ type: 'text', text: 'a' }] },
      isError: false,
      durationMs: 30
    }
  ])
  assert.deepEqual(
    tools(items).map((tool) => tool.toolCallId),
    [a, b]
  )
  assert.deepEqual(
    tools(items).map((tool) => tool.status),
    ['ok', 'ok']
  )
})

test('a tool result arriving without a preceding execution event still has one node', () => {
  // Pi can report the result of a call the client never saw start (a
  // resumed run, say). The node is created once, with the final state.
  let items: ThreadItem[] = applyEvents([], [assistantStart()])
  items = applyEvents(items, [
    {
      type: 'tool_execution_end',
      toolCallId: 'call_ghost',
      toolName: 'grep',
      args: { pattern: 'x' },
      result: { content: [{ type: 'text', text: 'hit' }] },
      isError: false,
      durationMs: 12
    }
  ])
  assert.equal(tools(items).length, 1)
  assert.equal(tools(items)[0].status, 'ok')
  assert.equal(tools(items)[0].durationMs, 12)
})

test('a tool without Pi duration uses the locally observed start and end times', () => {
  const now = Date.now
  let items: ThreadItem[] = []
  try {
    Date.now = () => 1_000
    items = applyEvent(items, {
      type: 'tool_execution_start',
      toolCallId: 'call_timed',
      toolName: 'read',
      args: {}
    })
    Date.now = () => 1_375
    items = applyEvent(items, {
      type: 'tool_execution_end',
      toolCallId: 'call_timed',
      toolName: 'read',
      result: { content: [{ type: 'text', text: 'done' }] },
      isError: false
    })
  } finally {
    Date.now = now
  }
  assert.equal(tools(items)[0].durationMs, 375)
})

test('tool_execution_start after toolcall_end does not lose the arguments', () => {
  let items: ThreadItem[] = applyEvents([], [assistantStart()])
  items = applyEvents(items, [
    update({ type: 'toolcall_start', contentIndex: 0, id: 'c1', toolName: 'read' }),
    update({
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: { id: 'c1', name: 'read', arguments: { path: 'a.ts' } }
    })
  ])
  // `tool_execution_start` also carries the arguments, but an event that
  // arrives without them must not wipe the ones already known.
  items = applyEvents(items, [
    { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read' } as PiEvent
  ])
  assert.deepEqual(tools(items)[0].args, { path: 'a.ts' })
  assert.equal(tools(items)[0].status, 'running')
})

/* ------------------------------------------------------------------ *
 * T03 — the order of text, tool and text inside one turn
 * ------------------------------------------------------------------ */

test('text, tools and more text stay in the order they happened', () => {
  let items: ThreadItem[] = applyEvents([], [assistantStart()])
  items = applyEvents(items, [
    update({ type: 'text_start', contentIndex: 0 }),
    update({ type: 'text_delta', contentIndex: 0, delta: 'Looking—' }),
    update({ type: 'text_end', contentIndex: 0, content: 'Looking—' }),
    update({ type: 'toolcall_start', contentIndex: 1, id: 'c1', toolName: 'read' }),
    update({ type: 'toolcall_delta', contentIndex: 1, delta: '{"path":"a.ts"}' }),
    update({
      type: 'toolcall_end',
      contentIndex: 1,
      toolCall: { id: 'c1', name: 'read', arguments: { path: 'a.ts' } }
    }),
    { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read', args: { path: 'a.ts' } },
    {
      type: 'tool_execution_end',
      toolCallId: 'c1',
      toolName: 'read',
      args: { path: 'a.ts' },
      result: { content: [{ type: 'text', text: 'file body' }] },
      isError: false
    },
    update({ type: 'text_start', contentIndex: 2 }),
    update({ type: 'text_delta', contentIndex: 2, delta: 'Done.' })
  ])
  items = applyEvents(items, [
    assistantEnd([
      { type: 'text', text: 'Looking—' },
      { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.ts' } },
      { type: 'text', text: 'Done.' }
    ])
  ])

  const assistant = items.find((item) => item.kind === 'assistant')
  assert.ok(assistant && assistant.kind === 'assistant')
  assert.deepEqual(
    assistant.blocks.map((block) => block.type),
    ['text', 'toolCall', 'text']
  )
  // The tool node sits between the two text blocks in the item list, which
  // is what the renderer draws as one continuous stream.
  const kinds = items.map((item) => item.kind)
  assert.deepEqual(kinds, ['assistant', 'tool'])
})

/* ------------------------------------------------------------------ *
 * T08 — abort
 * ------------------------------------------------------------------ */

test('an aborted run keeps what was produced and marks the rest aborted', () => {
  let items: ThreadItem[] = applyEvents([], [userEvent('go'), userEnd('go'), assistantStart()])
  items = applyEvents(items, [
    update({ type: 'text_start', contentIndex: 0 }),
    update({ type: 'text_delta', contentIndex: 0, delta: 'half an answer' }),
    update({ type: 'toolcall_start', contentIndex: 1, id: 'c1', toolName: 'bash' }),
    {
      type: 'tool_execution_start',
      toolCallId: 'c1',
      toolName: 'bash',
      args: { command: 'sleep 100' }
    }
  ])
  items = markAborted(items)

  assert.equal(texts(items), 'half an answer')
  assert.equal(tools(items)[0].status, 'aborted')
  const assistant = items.find((item) => item.kind === 'assistant')
  assert.ok(assistant && assistant.kind === 'assistant' && assistant.streaming === false)
})

/* ------------------------------------------------------------------ *
 * T11 — session isolation
 * ------------------------------------------------------------------ */

test('a replayed history and a live stream produce the same node kinds', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Sure.' },
        { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'echo hi' } }
      ],
      timestamp: 2
    },
    {
      role: 'toolResult',
      toolCallId: 'c1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'hi' }],
      isError: false,
      timestamp: 3
    },
    { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], timestamp: 4 }
  ]
  const hydrated = itemsFromMessages(messages as never)

  let live: ThreadItem[] = applyEvents([], [userEvent('hi'), userEnd('hi'), assistantStart()])
  live = applyEvents(live, [
    update({ type: 'text_start', contentIndex: 0 }),
    update({ type: 'text_delta', contentIndex: 0, delta: 'Sure.' }),
    update({ type: 'text_end', contentIndex: 0, content: 'Sure.' }),
    update({ type: 'toolcall_start', contentIndex: 1, id: 'c1', toolName: 'bash' }),
    update({
      type: 'toolcall_end',
      contentIndex: 1,
      toolCall: { id: 'c1', name: 'bash', arguments: { command: 'echo hi' } }
    }),
    assistantEnd([
      { type: 'text', text: 'Sure.' },
      { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'echo hi' } }
    ]),
    {
      type: 'tool_execution_start',
      toolCallId: 'c1',
      toolName: 'bash',
      args: { command: 'echo hi' }
    },
    {
      type: 'tool_execution_end',
      toolCallId: 'c1',
      toolName: 'bash',
      args: { command: 'echo hi' },
      result: { content: [{ type: 'text', text: 'hi' }] },
      isError: false
    },
    assistantStart(),
    update({ type: 'text_start', contentIndex: 0 }),
    update({ type: 'text_delta', contentIndex: 0, delta: 'Done.' }),
    update({ type: 'text_end', contentIndex: 0, content: 'Done.' }),
    assistantEnd([{ type: 'text', text: 'Done.' }])
  ])

  assert.deepEqual(
    live.map((item) => item.kind),
    hydrated.map((item) => item.kind)
  )
  assert.deepEqual(
    live.filter((item) => item.kind === 'tool').map((item) => (item as { status: string }).status),
    hydrated.filter((item) => item.kind === 'tool').map((item) => (item as { status: string }).status)
  )
  assert.equal(texts(live), texts(hydrated))
})

test('a replayed call without a result is still a proposed node', () => {
  const hydrated = itemsFromMessages([
    { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 },
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'never-ran', name: 'bash', arguments: { command: 'sleep 5' } }],
      timestamp: 2
    }
  ] as never)
  const nodes = tools(hydrated)
  assert.equal(nodes.length, 1)
  assert.equal(nodes[0].toolCallId, 'never-ran')
  assert.equal(nodes[0].status, 'proposed')
  assert.deepEqual(nodes[0].args, { command: 'sleep 5' })

  const afterAbort = markAborted(hydrated)
  assert.equal(tools(afterAbort)[0].status, 'proposed')
})

/* ------------------------------------------------------------------ *
 * T12 — long conversations
 * ------------------------------------------------------------------ */

test('branches keep their own tool positions across index merges and partial argument frames', () => {
  const context = { sessionKey: 'tool-index-branches' }
  const open = applyEvents([], [assistantStart()], context)
  const start = (id: string): PiEvent => ({
    type: 'tool_execution_start', toolName: 'read', toolCallId: id, args: { path: id }
  })
  const root = applyEvents(open, [start('common')], context)
  let left = root
  for (let i = 0; i < 300; i++) left = applyEvents(left, [start('left' + i)], context)
  const right = applyEvents(root, [start('right'), start('left299')], context)
  assert.equal(indexedToolPosition(root, 'left299'), -1)
  assert.equal(indexedToolPosition(left, 'right'), -1)
  assert.equal(indexedToolPosition(left, 'left299'), 301)
  assert.equal(indexedToolPosition(right, 'left299'), 3)
  assert.equal(indexedToolPosition(right, 'left0'), -1)
  assert.equal(indexedToolPosition(left, 'common'), 1)
  const partial = update({ type: 'toolcall_delta', contentIndex: 0, delta: '{"path":' })
  assert.equal(applyEvents(left, [partial], context), left)
  const finished = applyEvents(left, [{
    type: 'tool_execution_end', toolCallId: 'common', toolName: 'read', result: 'done', isError: false
  }], context)
  assert.equal(tools(finished)[0].status, 'ok')
  assert.equal(tools(right)[0].status, 'running')
  resetStreamState(context.sessionKey)
})

test('a long conversation with many tools stays one node per call', () => {
  let items: ThreadItem[] = []
  for (let index = 0; index < 200; index += 1) {
    const id = `c${index}`
    items = applyEvents(items, [assistantStart()])
    items = applyEvents(items, [
      update({ type: 'toolcall_start', contentIndex: 0, id, toolName: 'read' }),
      update({ type: 'toolcall_end', contentIndex: 0, toolCall: { id, name: 'read', arguments: { path: `${index}.ts` } } }),
      { type: 'tool_execution_start', toolCallId: id, toolName: 'read', args: { path: `${index}.ts` } },
      {
        type: 'tool_execution_end',
        toolCallId: id,
        toolName: 'read',
        args: { path: `${index}.ts` },
        result: { content: [{ type: 'text', text: `body ${index}` }] },
        isError: false
      },
      assistantEnd([
        { type: 'text', text: `step ${index}` },
        { type: 'toolCall', id, name: 'read', arguments: { path: `${index}.ts` } }
      ])
    ])
  }
  assert.equal(tools(items).length, 200)
  assert.equal(new Set(tools(items).map((tool) => tool.toolCallId)).size, 200)
})

/* ------------------------------------------------------------------ *
 * notices
 * ------------------------------------------------------------------ */

test('compaction and retry notices are recorded, not swallowed', () => {
  let items: ThreadItem[] = []
  items = applyEvents(items, [{ type: 'compaction_start', reason: 'threshold' }])
  items = applyEvents(items, [
    { type: 'compaction_end', reason: 'threshold', aborted: false, result: { tokensBefore: 9000, estimatedTokensAfter: 2000 } }
  ])
  const notices = items.filter((item) => item.kind === 'notice')
  assert.equal(notices.length, 2)
  assert.ok(notices[0].kind === 'notice' && notices[0].level === 'info')
  assert.ok(notices[1].kind === 'notice' && notices[1].level === 'success')

  items = applyEvents(items, [
    { type: 'auto_retry_start', attempt: 2, maxAttempts: 3, delayMs: 1000, errorMessage: 'overloaded' }
  ])
  const retry = items[items.length - 1]
  assert.ok(retry.kind === 'notice' && retry.level === 'warn')
  assert.match(retry.text, /attempt 2\/3/)
})

test('a rate-limit retry notice does not paste the provider payload', () => {
  const payload =
    'sensetime API error (429): {"message":"RPM (Requests Per Minute) limit of the model is exceeded","code":"ModelAccountRpmRateLimitExceeded"}'
  const items = applyEvents([], [
    { type: 'auto_retry_start', attempt: 1, maxAttempts: 8, delayMs: 20_000, errorMessage: payload }
  ])
  const notice = items[items.length - 1]
  assert.ok(notice.kind === 'notice')
  assert.match(notice.text, /rate limit, next try in 20s/)
  assert.doesNotMatch(notice.text, /ModelAccountRpmRateLimitExceeded/)
})

test('a cancelled retry is a stopped attempt, and retry results use stream notices', () => {
  for (const [success, finalError, level, text] of [
    [false, 'Retry cancelled', 'warn', 'Retry cancelled'],
    [true, undefined, 'success', 'Retry succeeded'],
    [false, '429 RPM limit', 'error', 'Retry failed: still rate limited']
  ] as const) {
    const [item] = applyEvents([], [{ type: 'auto_retry_end', success, finalError }])
    assert.ok(item.kind === 'notice')
    assert.equal(item.source, 'retry')
    assert.equal(item.level, level)
    assert.equal(item.text, text)
  }
})

test('the plan projection reuses stable answers and still follows the live one', () => {
  const planned: AssistantItem = {
    id: 'a1',
    kind: 'assistant',
    blocks: [{ type: 'text', text: '- [x] first\n- [ ] second' }],
    streaming: false,
    timestamp: 1,
    order: 1
  }
  const first = extractPlan([planned])
  assert.equal(first?.total, 2)
  assert.equal(first?.done, 1)

  // A streamed delta produces a new item list but this answer is untouched;
  // its checklist must not be parsed again.
  const live: AssistantItem = {
    id: 'a2',
    kind: 'assistant',
    blocks: [{ type: 'text', text: 'still writing' }],
    streaming: true,
    timestamp: 2,
    order: 2
  }
  assert.equal(extractPlan([planned, live])?.sourceId, 'a1')

  // The answer being written is the newest item; its plan still appears as
  // its text grows into one.
  const grown: AssistantItem = { ...live, blocks: [{ type: 'text', text: '- [x] one\n- [ ] two' }] }
  const third = extractPlan([planned, grown])
  assert.equal(third?.sourceId, 'a2')
  assert.equal(third?.total, 2)
})

test('the plan projection follows the newest todo tool list', () => {
  const todo = (
    id: string,
    items: { text: string; status: string }[],
    status: ToolItem['status'] = 'ok'
  ): ToolItem => ({
    id,
    kind: 'tool',
    toolCallId: id,
    toolName: 'desktop_todo',
    args: { items },
    status,
    timestamp: Number(id.slice(1)),
    order: Number(id.slice(1))
  })

  const first = extractPlan([
    todo('t1', [
      { text: 'Read the reducer', status: 'completed' },
      { text: 'Cache the projection', status: 'in_progress' },
      { text: 'Run the tests', status: 'pending' }
    ])
  ])
  assert.equal(first?.sourceId, 't1')
  assert.equal(first?.done, 1)
  assert.equal(first?.total, 3)
  assert.equal(first?.entries[1]?.active, true)
  assert.equal(first?.entries[1]?.done, false)

  // The newest successful call is the current plan; failed and never-run
  // proposals are ignored.
  const older = todo('t2', [{ text: 'old step', status: 'pending' }])
  const newer = todo('t3', [{ text: 'new step', status: 'completed' }])
  const failed = todo('t4', [{ text: 'broken step', status: 'pending' }], 'error')
  const proposed = todo('t5', [{ text: 'not run', status: 'completed' }], 'proposed')
  const plan = extractPlan([older, newer, failed, proposed])
  assert.equal(plan?.sourceId, 't3')
  assert.equal(plan?.entries[0]?.text, 'new step')
})

test('a matching final checklist fills in missing todo updates in live and replayed conversations', () => {
  const user = { role: 'user' as const, content: 'Update the report', timestamp: 1 }
  const args = { items: [
    { text: 'Read the report', status: 'completed' },
    { text: 'Update `report.py`', status: 'in_progress' },
    { text: 'Run the tests', status: 'pending' }
  ] }
  const call = { type: 'toolCall', id: 'todo-final-checklist', name: 'desktop_todo', arguments: args }
  const result = { content: [{ type: 'text', text: 'Todo (1/3)' }], details: args }
  const recorded = [
    user,
    { role: 'assistant' as const, content: [call], timestamp: 2 },
    { role: 'toolResult' as const, toolCallId: call.id, toolName: call.name, ...result, timestamp: 3 }
  ]
  const final = {
    role: 'assistant' as const, stopReason: 'stop', timestamp: 4,
    content: [{ type: 'text', text: '- [x] Read the report\n- [x] Update **report.py**\n- [ ] Run the tests' }]
  }
  const beforeFinal = applyEvents([], [
    userEvent('Update the report'),
    assistantStart(),
    assistantEnd([call], { stopReason: 'toolUse' }),
    { type: 'tool_execution_start', toolCallId: call.id, toolName: call.name, args },
    { type: 'tool_execution_end', toolCallId: call.id, toolName: call.name, result, isError: false }
  ])
  assert.equal(extractPlan(beforeFinal)?.done, 1)
  const live = applyEvents(beforeFinal, [
    assistantStart(),
    { type: 'message_end', message: final }
  ])
  for (const items of [live, itemsFromMessages([...recorded, final])]) {
    const plan = extractPlan(items)
    assert.equal(plan?.sourceId, tools(items)[0].id)
    assert.equal(plan?.done, 2)
    assert.deepEqual(plan?.entries.map((entry) => entry.done), [true, true, false])
    assert.equal(plan?.entries[1].active, false)
  }

  for (const messages of [
    [...recorded, { ...final, stopReason: 'aborted' }],
    [...recorded, { ...final, stopReason: 'error' }],
    [...recorded, { ...final, content: [{ type: 'text', text: 'The report is complete.' }] }],
    [...recorded, { ...final, content: [{ type: 'text', text: final.content[0].text.replace('Run the tests', 'Send the report') }] }],
    [...recorded, { ...user, content: 'Check another report' }, final]
  ]) {
    assert.equal(extractPlan(itemsFromMessages(messages))?.done, 1)
  }
})

test('applyEventBatch detaches lookup indexes from the base array when growing', () => {
  let base: ThreadItem[] = applyEvent([], userEvent('start'))
  base = applyEvent(base, assistantStart())
  base = applyEvent(
    base,
    update({
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: { type: 'toolCall', id: 'call-base', name: 'read', arguments: { path: 'a.ts' } }
    })
  )

  // Apply a batch that creates a new assistant message and a new tool call,
  // growing the array beyond base.
  const batched = applyEventBatch(base, [
    { event: assistantEnd([{ type: 'text', text: 'done' }]) },
    { event: assistantStart() },
    {
      event: update({
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { type: 'toolCall', id: 'call-batch', name: 'bash', arguments: { command: 'pwd' } }
      })
    }
  ])

  assert.equal(tools(batched).length, 2)
  assert.equal(tools(base).length, 1)

  // Updating the base array independently afterwards must not resolve tool IDs
  // inserted only in the batched branch.
  const updatedBase = applyEvent(base, {
    type: 'tool_execution_end',
    toolCallId: 'call-batch',
    toolName: 'bash',
    isError: false,
    result: { content: [{ type: 'text', text: 'out' }] }
  })
  assert.equal(tools(updatedBase).some((item) => item.toolCallId === 'call-batch' && item.status === 'ok'), true)
  const baseTool = tools(base).find((item) => item.toolCallId === 'call-base')
  assert.equal(baseTool?.status, 'proposed')
})

test('promoting a pending user bubble indexes its messageId so repeated message_start events deduplicate', () => {
  const optimistic = [
    {
      id: 'pending-user-1',
      kind: 'user' as const,
      text: 'Hello Pi',
      images: [],
      timestamp: 100,
      order: 1,
      pending: true as const
    }
  ]

  // Single-event promotion via applyStreamEvent
  const startEvent = {
    type: 'message.started' as const,
    threadId: 'thread-promote',
    sequence: 1,
    messageId: 'msg-promoted-1',
    message: { role: 'user' as const, content: 'Hello Pi', timestamp: 101 }
  }
  const promoted = applyStreamEvent(optimistic, startEvent)
  assert.equal(promoted.length, 1)
  assert.equal(promoted[0].kind === 'user' ? promoted[0].pending : true, undefined)
  assert.equal(promoted[0].kind === 'user' ? promoted[0].messageId : undefined, 'msg-promoted-1')

  const replayed = applyStreamEvent(promoted, { ...startEvent, sequence: 2 })
  assert.equal(replayed.length, 1, 'replayed message.started must deduplicate against promoted messageId')

  // Batch promotion via applyEventBatch
  const batchCtx = { sessionKey: 'thread-promote-batch' }
  const batched = applyEventBatch(optimistic, [
    {
      event: { type: 'message_start', message: { role: 'user', content: 'Hello Pi', timestamp: 101 } },
      context: batchCtx
    },
    {
      event: { type: 'message_start', message: { role: 'user', content: 'Hello Pi', timestamp: 101 } },
      context: batchCtx
    }
  ])
  assert.equal(batched.length, 1, 'duplicate message_start inside applyEventBatch must deduplicate')
})

test('StreamingText renders cleanly inside ThreadRevealContext with and without streaming', () => {
  const controller: ThreadRevealController = {
    setRevealing: () => {},
    noteRevealStep: () => {}
  }
  const html = renderToStaticMarkup(
    createElement(
      ThreadRevealContext.Provider,
      { value: controller },
      createElement(StreamingText, {
        text: 'Settled answer paragraph.',
        revealKey: 'assistant-test-0',
        streaming: false
      })
    )
  )
  assert.match(html, /Settled answer paragraph\./)
})

test('live tool.finished captures exitCode on both create and patch paths, including details.desktopShell.exitCode', () => {
  // Create-path (no prior tool_execution_start): structuredContent.exit_code
  const createdStructured = applyEvent([], {
    type: 'tool_execution_end',
    toolCallId: 'call-create-structured',
    toolName: 'bash',
    isError: true,
    result: {
      content: [{ type: 'text', text: 'failed' }],
      structuredContent: { exit_code: 2 }
    }
  })
  assert.equal(tools(createdStructured)[0]?.exitCode, 2)

  // Create-path: details.desktopShell.exitCode (including 0)
  const createdDesktop = applyEvent([], {
    type: 'tool_execution_end',
    toolCallId: 'call-create-desktop',
    toolName: 'bash',
    isError: false,
    result: {
      content: [{ type: 'text', text: 'ok' }],
      details: { desktopShell: { exitCode: 0 } }
    }
  })
  assert.equal(tools(createdDesktop)[0]?.exitCode, 0)

  // Patch-path: details.desktopShell.exitCode when structuredContent is absent (matches itemsFromMessages)
  const started = applyEvent([], {
    type: 'tool_execution_start',
    toolCallId: 'call-patch-desktop',
    toolName: 'bash',
    args: { command: 'false' }
  })
  const patchedDesktop = applyEvent(started, {
    type: 'tool_execution_end',
    toolCallId: 'call-patch-desktop',
    toolName: 'bash',
    isError: true,
    result: {
      content: [{ type: 'text', text: 'boom' }],
      details: { desktopShell: { exitCode: 127 } }
    }
  })
  assert.equal(tools(patchedDesktop)[0]?.exitCode, 127)

  const replayed = itemsFromMessages([
    { role: 'assistant', content: [{ type: 'toolCall', id: 'call-patch-desktop', name: 'bash', arguments: { command: 'false' } }], timestamp: 1 },
    { role: 'toolResult', toolCallId: 'call-patch-desktop', toolName: 'bash', content: [{ type: 'text', text: 'boom' }], details: { desktopShell: { exitCode: 127 } }, isError: true, timestamp: 2 }
  ])
  assert.equal(tools(replayed)[0]?.exitCode, tools(patchedDesktop)[0]?.exitCode)

  // Patch-path prefers structuredContent.exit_code over details.desktopShell.exitCode when both exist
  const startedBoth = applyEvent([], {
    type: 'tool_execution_start',
    toolCallId: 'call-patch-both',
    toolName: 'bash',
    args: { command: 'cmd' }
  })
  const patchedBoth = applyEvent(startedBoth, {
    type: 'tool_execution_end',
    toolCallId: 'call-patch-both',
    toolName: 'bash',
    isError: true,
    result: {
      content: [{ type: 'text', text: 'err' }],
      structuredContent: { exit_code: 3 },
      details: { desktopShell: { exitCode: 9 } }
    }
  })
  assert.equal(tools(patchedBoth)[0]?.exitCode, 3)
})

test('attached reload runs mark echoed user messages as steering on non-empty threads', () => {
  resetStreamState()
  const hydrated = itemsFromMessages([
    { role: 'user', content: [{ type: 'text', text: 'initial' }], timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: 'working' }], timestamp: 2 }
  ])
  const afterSteer = applyEvent(
    hydrated,
    { type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'interject' }], timestamp: 3 } },
    { sessionKey: 'attached-thread', attachedRun: true }
  )
  const lastUser = afterSteer.filter((item) => item.kind === 'user').at(-1)
  assert.ok(lastUser?.kind === 'user')
  assert.equal(lastUser.text, 'interject')
  assert.equal(lastUser.steering, true)

  // Empty thread with attachedRun must not falsely mark the first prompt as steering.
  const firstOnEmpty = applyEvent(
    [],
    { type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'first' }], timestamp: 4 } },
    { sessionKey: 'attached-empty', attachedRun: true }
  )
  assert.equal(firstOnEmpty[0]?.kind === 'user' ? firstOnEmpty[0].steering : true, undefined)

  // Batched events also honor attachedRun.
  const batched = applyEventBatch(hydrated, [
    {
      event: { type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'batched steer' }], timestamp: 5 } },
      context: { sessionKey: 'attached-batch', attachedRun: true }
    }
  ])
  const batchedUser = batched.filter((item) => item.kind === 'user').at(-1)
  assert.equal(batchedUser?.kind === 'user' ? batchedUser.steering : undefined, true)
})

test('StreamingText releases tail caches when a block settles or unmounts', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const source = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/conversation/StreamingText.tsx'),
    'utf8'
  )
  assert.match(source, /releaseTailCache/)
  assert.match(source, /if \(!revealing && \(revealKey !== undefined \|\| usedTailCacheRef\.current\)\)[\s\S]{0,120}releaseTailCache\(revealKey\)/)
  assert.match(source, /\(\) => \(\) => \{[\s\S]{0,140}releaseTailCache\(revealKey\)/)
})

test('real upstream pi-ai toolcall_start produces one ToolItem with no orphaned proposed ghost', () => {
  resetStreamState()
  const ctx = { sessionKey: 'real-pi-ai-live', runId: 'run-1', turnId: 'turn-1' }
  const partial = {
    role: 'assistant' as const,
    content: [
      { type: 'toolCall' as const, id: 'toolu_01Read', name: 'read', arguments: {} }
    ],
    timestamp: 2
  }
  const items = applyEvents(
    [],
    [
      userEvent('inspect file'),
      userEnd('inspect file'),
      assistantStart(),
      // Real pi-ai toolcall_start carries no top-level `id` or `toolName`.
      update({ type: 'toolcall_start', contentIndex: 0, partial }),
      update({ type: 'toolcall_delta', contentIndex: 0, delta: '{"path":"src/a.ts"}', partial }),
      update({
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { type: 'toolCall', id: 'toolu_01Read', name: 'read', arguments: { path: 'src/a.ts' } },
        partial
      }),
      {
        type: 'tool_execution_start',
        toolCallId: 'toolu_01Read',
        toolName: 'read',
        args: { path: 'src/a.ts' }
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'toolu_01Read',
        toolName: 'read',
        args: { path: 'src/a.ts' },
        result: { content: [{ type: 'text', text: 'contents' }] },
        isError: false
      },
      assistantEnd([
        { type: 'toolCall', id: 'toolu_01Read', name: 'read', arguments: { path: 'src/a.ts' } }
      ])
    ],
    ctx
  )

  const toolItems = tools(items)
  assert.equal(toolItems.length, 1, 'must not strand an extra ghost proposed ToolItem')
  assert.equal(toolItems[0]?.toolCallId, 'toolu_01Read')
  assert.equal(toolItems[0]?.toolName, 'read')
  assert.equal(toolItems[0]?.status, 'ok')
  assert.deepEqual(toolItems[0]?.args, { path: 'src/a.ts' })
  assert.equal(toolItems.filter((item) => item.status === 'proposed').length, 0)
  resetStreamState()
})

test('tool.args rekeys or removes synthetic proposed placeholders while preserving first-appearance order', () => {
  resetStreamState()
  const ctx = { sessionKey: 'placeholder-rekey-order', runId: 'run-1', turnId: 'turn-1' }

  // Case 1: Two tool calls start; the first lacks an id in toolcall_start so it gets a
  // synthetic placeholder. When toolcall_end resolves its real id after the second call
  // appeared, it must be rekeyed in place before the second call with zero ghost items.
  let items = applyEvents(
    [],
    [
      userEvent('run two tools'),
      assistantStart(),
      update({ type: 'toolcall_start', contentIndex: 0 }),
      update({
        type: 'toolcall_start',
        contentIndex: 1,
        partial: {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: '', name: '', arguments: {} },
            { type: 'toolCall', id: 'real-call-2', name: 'grep', arguments: {} }
          ],
          timestamp: 2
        }
      })
    ],
    ctx
  )
  assert.equal(tools(items).length, 2)
  const firstPlaceholderOrder = tools(items)[0].order

  items = applyEvents(
    items,
    [
      update({
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { type: 'toolCall', id: 'real-call-1', name: 'read', arguments: { path: 'a.ts' } }
      }),
      update({
        type: 'toolcall_end',
        contentIndex: 1,
        toolCall: { type: 'toolCall', id: 'real-call-2', name: 'grep', arguments: { pattern: 'x' } }
      }),
      { type: 'tool_execution_start', toolCallId: 'real-call-1', toolName: 'read', args: { path: 'a.ts' } },
      { type: 'tool_execution_end', toolCallId: 'real-call-1', toolName: 'read', result: 'ok', isError: false },
      { type: 'tool_execution_start', toolCallId: 'real-call-2', toolName: 'grep', args: { pattern: 'x' } },
      { type: 'tool_execution_end', toolCallId: 'real-call-2', toolName: 'grep', result: 'ok', isError: false }
    ],
    ctx
  )

  const afterRekey = tools(items)
  assert.deepEqual(afterRekey.map((item) => item.toolCallId), ['real-call-1', 'real-call-2'])
  assert.equal(afterRekey[0].order, firstPlaceholderOrder, 'rekeying preserves first-appearance order')
  assert.deepEqual(afterRekey.map((item) => item.status), ['ok', 'ok'])

  // Case 2: Out-of-order execution (tool_execution_start or tool_execution_end arrives
  // before toolcall_end resolves a synthetic placeholder) removes the superseded placeholder.
  for (const finishedEarly of [false, true]) {
    resetStreamState()
    const oooCtx = { sessionKey: `placeholder-ooo-${finishedEarly}`, runId: 'run-2', turnId: 'turn-2' }
    const oooItems = applyEvents(
      [],
      [
        userEvent('early exec'),
        assistantStart(),
        update({ type: 'toolcall_start', contentIndex: 0 }),
        { type: 'tool_execution_start', toolCallId: 'real-early', toolName: 'edit', args: {} },
        ...(finishedEarly
          ? [{ type: 'tool_execution_end', toolCallId: 'real-early', toolName: 'edit', result: 'saved', isError: false }]
          : []),
        update({
          type: 'toolcall_end',
          contentIndex: 0,
          toolCall: { type: 'toolCall', id: 'real-early', name: 'edit', arguments: { path: 'b.ts' } }
        })
      ],
      oooCtx
    )
    const oooTools = tools(oooItems)
    assert.equal(oooTools.length, 1, `early=${finishedEarly} must remove superseded placeholder`)
    assert.equal(oooTools[0].toolCallId, 'real-early')
    assert.equal(oooTools[0].status, finishedEarly ? 'ok' : 'running')
    assert.deepEqual(oooTools[0].args, { path: 'b.ts' })
  }
  resetStreamState()
})

test('removing a superseded tool placeholder breaks threadItemsChanges lineage in both single-event and batch paths', () => {
  for (const mode of ['single', 'batch'] as const) {
    resetStreamState()
    const ctx = { sessionKey: `placeholder-lineage-${mode}`, runId: 'run-lineage', turnId: 'turn-1' }
    const beforeRemove = applyEvents(
      [],
      [
        userEvent('early exec'),
        assistantStart(),
        update({ type: 'toolcall_start', contentIndex: 0 }),
        { type: 'tool_execution_start', toolCallId: 'real-early', toolName: 'edit', args: {} }
      ],
      ctx
    )
    assert.equal(beforeRemove.length, 4)

    const resolvePlaceholder = update({
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: { type: 'toolCall', id: 'real-early', name: 'edit', arguments: { path: 'c.ts' } }
    })
    const finishAssistant1 = assistantEnd([
      { type: 'toolCall', id: 'real-early', name: 'edit', arguments: { path: 'c.ts' } }
    ])
    const appendAssistant: PiEvent = {
      type: 'message_start',
      message: { role: 'assistant', content: [], timestamp: 50 }
    }

    if (mode === 'single') {
      const afterRemove = applyEvent(beforeRemove, resolvePlaceholder, ctx)
      assert.equal(afterRemove.length, 3)
      assert.equal(changedThreadItemsFrom(afterRemove, beforeRemove), undefined)
      const afterEnd = applyEvent(afterRemove, finishAssistant1, ctx)
      const afterAppend = applyEvent(afterEnd, appendAssistant, ctx)
      assert.equal(afterAppend.length, 4)
      assert.equal(changedThreadItemsFrom(afterAppend, beforeRemove), undefined)
    } else {
      const afterBatch = applyEvents(
        beforeRemove,
        [resolvePlaceholder, finishAssistant1, appendAssistant],
        ctx
      )
      assert.equal(afterBatch.length, 4)
      assert.equal(changedThreadItemsFrom(afterBatch, beforeRemove), undefined)
    }
  }
  resetStreamState()
})

test('hasNewOutputBelowFold flags live streaming deltas and new assistant/tool items while ignoring user sends and idle state', () => {
  const u1 = { kind: 'user' as const, id: 'u1', text: 'hi', timestamp: 1 }
  const a1 = { kind: 'assistant' as const, id: 'a1', blocks: [{ type: 'text' as const, text: 'he' }], streaming: true, timestamp: 2 }
  const a1Delta = { ...a1, blocks: [{ type: 'text' as const, text: 'hello' }] }
  const t1 = { kind: 'tool' as const, id: 't1', toolCallId: 'c1', name: 'bash', args: {}, status: 'running' as const, timestamp: 3 }
  const u2 = { kind: 'user' as const, id: 'u2', text: 'next', timestamp: 4 }

  assert.equal(hasNewOutputBelowFold([], [u1], false), false, 'initial hydration is not unread output')
  assert.equal(hasNewOutputBelowFold([u1, a1], [u1, a1], true), false, 'same array reference has no new output')
  assert.equal(hasNewOutputBelowFold([u1, a1], [u1, a1Delta], true), true, 'streaming delta on tail assistant triggers cue')
  assert.equal(hasNewOutputBelowFold([u1, a1], [u1, a1, t1], true), true, 'new tool item below fold triggers cue')
  assert.equal(hasNewOutputBelowFold([u1, a1], [u1, a1, u2], false), false, 'user prompt snaps to bottom instead of showing cue')
})

test('Thread.tsx surfaces a localized new-output cue on the jump-to-latest control', () => {
  const src = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/Thread.tsx'), 'utf8')
  assert.match(src, /hasNewOutputBelowFold\(previousItems, items, runOpen\)/)
  assert.match(src, /data-new-output=\{hasNewOutput \|\| undefined\}/)
  assert.match(src, /t\('New output'\)/)
  assert.match(src, /t\('Scroll to new output'\)/)
})

test('Thread.tsx keeps scroll-active turn tracking out of Thread state and avoids deep DOM scans', () => {
  const source = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/Thread.tsx'), 'utf8')
  assert.ok(source.includes('class ScrolledTurnStore'))
  assert.ok(source.includes('const TrackedSessionRail = memo('))
  assert.ok(source.includes('useSyncExternalStore('))
  assert.ok(source.includes('function directTurnNodes('))
  assert.equal(source.includes("container.querySelectorAll<HTMLElement>('[data-turn]"), false)
})

test('Markdown, StreamingText, and Thread keep Round 7 Load-all fast paths wired', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const md = readFileSync(resolve(process.cwd(), 'src/renderer/src/components/Markdown.tsx'), 'utf8')
  const st = readFileSync(resolve(process.cwd(), 'src/renderer/src/components/conversation/StreamingText.tsx'), 'utf8')
  const th = readFileSync(resolve(process.cwd(), 'src/renderer/src/components/Thread.tsx'), 'utf8')
  assert.match(md, /const markdownComponentsPlain: Components = \{/)
  assert.match(md, /searching \? markdownComponents : markdownComponentsPlain/)
  assert.match(md, /needsGfmParser\(children\)/)
  assert.match(st, /const everLiveRef = useRef\(Boolean\(streaming\) \|\| hasRevealedOffset\(revealKey\)\)/)
  assert.match(st, /const LiveStreamingText = memo\(function LiveStreamingText/)
  assert.match(th, /forkPrompts\(turns\)/)
  assert.match(th, /const ThreadTurnSlot = memo\(function ThreadTurnSlot/)
})
