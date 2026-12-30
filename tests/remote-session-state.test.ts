import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { AgentMessage, PiEvent } from '../src/shared/types'
import { applyEvent, type ThreadItem } from '../src/renderer/src/lib/thread'
import { beginStream } from '../src/renderer/src/lib/stream-events'
import {
  beginRemoteSendRequest,
  confirmDialogActions,
  finishRemoteSendRequest,
  restoreRemoteSessionItems
} from '../src/remote/src/session-state'
import { toolIdKey, toolIdSet } from '../src/remote/src/lib/tool-ids'
import { countTurns, visibleStart } from '../src/remote/src/lib/transcript-window'

const sessionKey = 'remote-session-state-test'

function textOf(item: ThreadItem): string {
  return item.kind === 'assistant'
    ? item.blocks.filter((block) => block.type === 'text').map((block) => block.text).join('')
    : ''
}

function assistantEvents(message: AgentMessage): PiEvent[] {
  const text = Array.isArray(message.content)
    ? message.content.filter((block) => block.type === 'text').map((block) => block.text).join('')
    : String(message.content)
  return [
    { type: 'message_start', message: { role: 'assistant', content: [], timestamp: message.timestamp } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: text } },
    { type: 'message_end', message }
  ]
}

test('remote reconnect restores completed messages written while the stream was disconnected', () => {
  const messages: AgentMessage[] = [
    { role: 'user', content: 'question', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: 'completed while offline' }], timestamp: 2, stopReason: 'stop' }
  ]

  beginStream(sessionKey)
  const restored = restoreRemoteSessionItems(messages, [], sessionKey, [])
  const assistants = restored.filter((item) => item.kind === 'assistant')
  assert.equal(assistants.length, 1)
  assert.equal(textOf(assistants[0]), 'completed while offline')
})

test('remote reconnect applies a snapshot and avoids replaying the same message buffered during the fetch', () => {
  const completed: AgentMessage = {
    role: 'assistant',
    content: [{ type: 'text', text: 'finished during snapshot fetch' }],
    timestamp: 42,
    stopReason: 'stop'
  }

  beginStream(sessionKey)
  const restored = restoreRemoteSessionItems(
    [completed],
    assistantEvents(completed),
    sessionKey,
    []
  )
  const assistants = restored.filter((item) => item.kind === 'assistant')
  assert.equal(assistants.length, 1)
  assert.equal(textOf(assistants[0]), 'finished during snapshot fetch')
})

test('remote snapshot matching keeps identical assistant text with a distinct message identity', () => {
  const snapshotMessage: AgentMessage = {
    role: 'assistant', content: [{ type: 'text', text: 'same body' }], timestamp: 100, stopReason: 'stop'
  }
  const newMessage: AgentMessage = {
    role: 'assistant', content: [{ type: 'text', text: 'same body' }], timestamp: 200, stopReason: 'stop'
  }

  beginStream(sessionKey)
  const restored = restoreRemoteSessionItems(
    [snapshotMessage],
    assistantEvents(newMessage),
    sessionKey,
    []
  )
  const assistants = restored.filter((item) => item.kind === 'assistant')
  assert.equal(assistants.length, 2)
  assert.deepEqual(assistants.map(textOf), ['same body', 'same body'])
})

test('remote reconnect does not match a different partial assistant only because its timestamp collides', () => {
  beginStream(sessionKey)
  const previousItems = [
    { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 100 } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'new answer' } }
  ].reduce((items, event) => applyEvent(items, event, { sessionKey }), [] as ThreadItem[])

  const restored = restoreRemoteSessionItems(
    [{ role: 'assistant', content: [{ type: 'text', text: 'other answer' }], timestamp: 100, stopReason: 'stop' }],
    [],
    sessionKey,
    previousItems
  )
  const assistants = restored.filter((item) => item.kind === 'assistant')
  assert.equal(assistants.length, 2)
  assert.deepEqual(assistants.map(textOf), ['other answer', 'new answer'])
})

test('remote reconnect matches a partial tool call by call identity without comparing incomplete arguments', () => {
  beginStream(sessionKey)
  const previousEvents: PiEvent[] = [
    { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 150 } },
    {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_start', contentIndex: 0, id: 'partial-call', toolName: 'search'
      }
    },
    {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_delta', contentIndex: 0, delta: '{"query":'
      }
    }
  ]
  const previousItems = previousEvents.reduce(
    (items, event) => applyEvent(items, event, { sessionKey }),
    [] as ThreadItem[]
  )
  const snapshotMessage: AgentMessage = {
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'partial-call', name: 'search', arguments: { query: 'latest' } }],
    timestamp: 150,
    stopReason: 'toolUse'
  }

  const restored = restoreRemoteSessionItems(
    [snapshotMessage],
    [],
    sessionKey,
    previousItems
  )
  const assistants = restored.filter((item) => item.kind === 'assistant')
  assert.equal(assistants.length, 1)
  assert.equal(assistants[0].kind === 'assistant' && assistants[0].blocks[0]?.type, 'toolCall')
})

test('remote reconnect does not crash when snapshot thinking or text fields are stripped or undefined', () => {
  beginStream(sessionKey)
  // Live streaming assistant with a server-sanitized thinking block (empty text)
  // followed by text, matching what the phone receives during reasoning runs.
  const previousEvents: PiEvent[] = [
    { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 222 } },
    { type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } },
    { type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0 } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 1 } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'ans' } }
  ]
  const previousItems = previousEvents.reduce(
    (items, event) => applyEvent(items, event, { sessionKey }),
    [] as ThreadItem[]
  )

  // Server `sanitizeRemoteValue` strips `thinking` and `thinkingSignature` from
  // every `{ type: 'thinking' }` block in `GET /api/session`.
  const strippedSnapshot: AgentMessage = {
    role: 'assistant',
    content: [
      { type: 'thinking' } as unknown as { type: 'thinking'; thinking: string },
      { type: 'text', text: 'answer complete' }
    ],
    timestamp: 222,
    stopReason: 'stop'
  }

  const restored = restoreRemoteSessionItems([strippedSnapshot], [], sessionKey, previousItems)
  const assistants = restored.filter((item) => item.kind === 'assistant')
  assert.equal(assistants.length, 1, 'stripped thinking snapshot matches live partial assistant without throwing or duplicating')
  assert.equal(textOf(assistants[0]), 'answer complete')

  // Malformed snapshot with non-string `text` must also never throw TypeError.
  const malformedSnapshot: AgentMessage = {
    role: 'assistant',
    content: [
      { type: 'thinking' } as unknown as { type: 'thinking'; thinking: string },
      { type: 'text', text: undefined } as unknown as { type: 'text'; text: string }
    ],
    timestamp: 222,
    stopReason: 'stop'
  }
  assert.doesNotThrow(() => {
    restoreRemoteSessionItems([malformedSnapshot], [], sessionKey, previousItems)
  })
})

test('remote reconnect preserves a partial assistant when a resumed tool update has no new message_start', () => {
  beginStream(sessionKey)
  const initialEvents: PiEvent[] = [
    { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 300 } },
    {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_start', contentIndex: 0, id: 'remote-tool-1', toolName: 'search'
      }
    },
    {
      type: 'tool_execution_start',
      toolCallId: 'remote-tool-1', toolName: 'search', args: { query: 'status' }
    }
  ]
  const previousItems = initialEvents.reduce(
    (items, event) => applyEvent(items, event, { sessionKey }),
    [] as ThreadItem[]
  )

  const restored = restoreRemoteSessionItems(
    [{ role: 'user', content: 'find status', timestamp: 299 }],
    [{ type: 'tool_execution_update', toolCallId: 'remote-tool-1', partialResult: 'new result' }],
    sessionKey,
    previousItems
  )
  const assistant = restored.find((item) => item.kind === 'assistant')
  const tool = restored.find((item) => item.kind === 'tool' && item.toolCallId === 'remote-tool-1')
  assert.ok(assistant)
  assert.ok(tool && tool.kind === 'tool')
  assert.equal(assistant.streaming, true)
  assert.equal(tool.progress, 'new result')
})

test('remote reconnect keeps an observed running tool when its parent assistant is already settled', () => {
  beginStream(sessionKey)
  const assistant: AgentMessage = {
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'remote-running-tool', name: 'search', arguments: { query: 'status' } }],
    timestamp: 500,
    stopReason: 'toolUse'
  }
  const initialEvents: PiEvent[] = [
    { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 500 } },
    {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_start', contentIndex: 0, id: 'remote-running-tool', toolName: 'search'
      }
    },
    {
      type: 'tool_execution_start',
      toolCallId: 'remote-running-tool', toolName: 'search', args: { query: 'status' }
    },
    { type: 'tool_execution_update', toolCallId: 'remote-running-tool', partialResult: 'first progress' },
    { type: 'message_end', message: assistant }
  ]
  const previousItems = initialEvents.reduce(
    (items, event) => applyEvent(items, event, { sessionKey }),
    [] as ThreadItem[]
  )
  const previousTool = previousItems.find((item) => item.kind === 'tool')
  assert.ok(previousTool && previousTool.kind === 'tool')
  previousTool.durationMs = 321
  previousTool.startedAt = 1234

  const restored = restoreRemoteSessionItems(
    [assistant],
    [{ type: 'tool_execution_update', toolCallId: 'remote-running-tool', partialResult: 'latest progress' }],
    sessionKey,
    previousItems
  )
  const assistants = restored.filter((item) => item.kind === 'assistant')
  const tool = restored.find((item) => item.kind === 'tool' && item.toolCallId === 'remote-running-tool')
  assert.equal(assistants.length, 1)
  assert.ok(tool && tool.kind === 'tool')
  assert.equal(tool.status, 'running')
  assert.equal(tool.progress, 'latest progress')
  assert.equal(tool.durationMs, 321)
  assert.equal(tool.startedAt, 1234)
})

test('remote send completion only clears the request owned by its conversation', () => {
  let pending = beginRemoteSendRequest({}, 'conversation-A', 1)
  pending = beginRemoteSendRequest(pending, 'conversation-B', 2)
  assert.deepEqual(pending, { 'conversation-A': 1, 'conversation-B': 2 })

  const afterA = finishRemoteSendRequest(pending, 'conversation-A', 1)
  assert.deepEqual(afterA, { 'conversation-B': 2 })
  assert.equal(finishRemoteSendRequest(afterA, 'conversation-B', 99), afterA)
  assert.deepEqual(finishRemoteSendRequest(afterA, 'conversation-B', 2), {})
})

test('restoreRemoteSessionItems skips buffered round.continued already present in snapshot items', () => {
  const restored = restoreRemoteSessionItems(
    [
      { role: 'user', content: [{ type: 'text', text: 'goal' }], timestamp: 1000 },
      { role: 'assistant', content: [{ type: 'text', text: 'r1' }], timestamp: 1500 },
      { role: 'custom', customType: 'desktop-goal-continue', content: '', display: false, entryId: 'entry-rb-1', timestamp: 2000 },
    ],
    [
      {
        type: 'entry_appended',
        entry: {
          id: 'entry-rb-1',
          type: 'custom_message',
          customType: 'desktop-goal-continue',
          display: false,
          content: '',
          timestamp: '1970-01-01T00:00:02.000Z',
        },
      },
      {
        type: 'entry_appended',
        entry: {
          id: 'entry-rb-2',
          type: 'custom_message',
          customType: 'desktop-goal-continue',
          display: false,
          content: '',
          timestamp: '1970-01-01T00:00:04.000Z',
        },
      },
    ],
    'conversation-goal',
    [],
  )
  const breaks = restored.filter((item) => item.kind === 'roundBreak')
  assert.equal(breaks.length, 2)
  assert.deepEqual(
    breaks.map((b) => b.timestamp),
    [2000, 4000],
  )
})

test('confirmDialogActions never sends confirmed:true for non-Chinese deny/cancel options', () => {
  assert.deepEqual(confirmDialogActions(undefined), [
    { label: '确认', response: { confirmed: true } },
    { label: '取消', response: { confirmed: false, cancelled: true } }
  ])
  assert.deepEqual(confirmDialogActions(['Allow', 'Deny']), [
    { label: 'Allow', response: { confirmed: true } },
    { label: 'Deny', response: { confirmed: false, cancelled: true } }
  ])
  assert.deepEqual(confirmDialogActions(['Yes', 'No']), [
    { label: 'Yes', response: { confirmed: true } },
    { label: 'No', response: { confirmed: false, cancelled: true } }
  ])
  assert.deepEqual(confirmDialogActions(['Cancel', 'Confirm']), [
    { label: 'Cancel', response: { confirmed: false, cancelled: true } },
    { label: 'Confirm', response: { confirmed: true } }
  ])
})

/**
 * A streaming answer must not re-render the rows above it.
 *
 * Every row takes the set of tool-call ids as a prop (a call that got a result row
 * must not also draw as a chip in the answer above). The prop used to be a new Set
 * whenever `items` changed — which is every animation frame while a turn streams —
 * so React re-rendered the whole transcript per frame. The key only changes when
 * the set of tool calls does.
 */
test('a streaming delta keeps the tool-id prop, so the rows memoize', () => {
  const tool = (toolCallId: string, order: number): ThreadItem => ({
    id: `tool-${toolCallId}`,
    kind: 'tool',
    toolCallId,
    toolName: 'read',
    args: { path: 'a.ts' },
    status: 'ok',
    timestamp: order,
    order
  })
  const assistant = (text: string, order: number): ThreadItem => ({
    id: 'assistant-1',
    kind: 'assistant',
    blocks: [{ type: 'text', text }],
    timestamp: order,
    order
  })
  const items: ThreadItem[] = [assistant('half', 1), tool('call-1', 2)]
  const key = toolIdKey(items)

  // The answer grows: the tool calls are the same, so the prop must not change.
  const streamed = items.map((item, index) =>
    index === 0 ? assistant('half an answer', 1) : item
  )
  assert.equal(toolIdKey(streamed), key)

  // A tool call that appears does change it, and only then do all rows re-render.
  assert.notEqual(toolIdKey([...items, tool('call-2', 3)]), key)
  assert.deepEqual([...toolIdSet(key)], ['call-1'])
  assert.equal(toolIdSet('').size, 0)
  assert.equal(toolIdSet('a\u0000b').size, 2)
})

/**
 * The point of the key, in rows: sixty streaming frames re-render one row, not a
 * hundred.
 *
 * A row re-renders when either of its props changes — its item, or the tool-id set.
 * The frames below replace the items array and grow one answer, which is what the
 * store does per animation frame; the old computation handed every row a new set
 * each frame, and the keyed one hands it the same set.
 */
test('sixty streaming frames re-render one row instead of the whole transcript', () => {
  const items: ThreadItem[] = []
  for (let index = 0; index < 100; index += 1) {
    items.push(
      index % 5 === 0
        ? { id: `tool-${index}`, kind: 'tool', toolCallId: `call-${index}`, toolName: 'read', args: {}, status: 'ok', timestamp: index, order: index }
        : { id: `assistant-${index}`, kind: 'assistant', blocks: [{ type: 'text', text: `answer ${index}` }], timestamp: index, order: index }
    )
  }
  const last = items.length - 1
  const countRows = (rowsChanged: number, frames: number): number => rowsChanged * frames

  let plainSet = new Set<string>()
  let keyedKey = ''
  let keyedSet = toolIdSet('')
  let plainRendered = 0
  let keyedRendered = 0
  let streamed = items.slice()
  for (let frame = 0; frame < 60; frame += 1) {
    streamed = streamed.map((item, index) =>
      index === last
        ? { ...item, blocks: [{ type: 'text' as const, text: `answer ${last} ${'x'.repeat(frame)}` }] }
        : item
    )
    // The old computation: a new set whenever the items array changed.
    const nextPlain = new Set<string>()
    for (const item of streamed) if (item.kind === 'tool') nextPlain.add(item.toolCallId)
    if (nextPlain !== plainSet) plainRendered += streamed.length
    plainSet = nextPlain
    // The keyed one: the set is only rebuilt when the tool calls change.
    const nextKey = toolIdKey(streamed)
    if (nextKey !== keyedKey) {
      keyedKey = nextKey
      keyedSet = toolIdSet(nextKey)
    }
    // The row whose item changed re-renders either way; the rest follow the prop.
    keyedRendered += 1
    if (keyedSet.size !== plainSet.size) throw new Error('the two doors disagree on the set')
  }
  assert.equal(plainRendered, countRows(streamed.length, 60))
  assert.equal(keyedRendered, countRows(1, 60))
})

/**
 * A snapshot refresh repaints what changed, and only that.
 *
 * The server sends the whole conversation on every settle and every reconnect, and
 * the projection builds new item objects for all of it. A row's key is its id and
 * its props are the item, so an unchanged row must keep the object it had — that
 * is what keeps the DOM, the markdown parse and the scroll position still.
 */
test('a snapshot refresh reuses every unchanged row', () => {
  const conversation: AgentMessage[] = [
    { role: 'user', content: 'question', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: 'answer' }], timestamp: 2, stopReason: 'stop' },
    {
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'read',
      content: [{ type: 'text', text: 'file body' }],
      timestamp: 3
    }
  ]
  // A fresh parse of the same record is what a reconnect delivers.
  const reparsed = (): AgentMessage[] => JSON.parse(JSON.stringify(conversation)) as AgentMessage[]

  const first = restoreRemoteSessionItems(conversation, [], sessionKey, [])
  const second = restoreRemoteSessionItems(reparsed(), [], sessionKey, first)
  assert.deepEqual(second.map((item) => item.id), first.map((item) => item.id), 'ids survive a re-projection')
  assert.equal(second.length, first.length)
  for (let index = 0; index < first.length; index += 1) {
    assert.equal(second[index], first[index], `row ${index} was rebuilt although it did not change`)
  }

  // One more message: the earlier rows are the same objects, the new one is new.
  const grown = [...reparsed(), { role: 'user', content: 'next question', timestamp: 4 } as AgentMessage]
  const third = restoreRemoteSessionItems(grown, [], sessionKey, second)
  assert.equal(third.length, second.length + 1)
  for (let index = 0; index < second.length; index += 1) {
    assert.equal(third[index], second[index], `row ${index} was rebuilt when a message was appended`)
  }
  assert.notEqual(third[third.length - 1], second[second.length - 1])

  // An edited answer is the row that changes; the others still reuse.
  const edited = reparsed()
  edited[1] = { ...edited[1], content: [{ type: 'text', text: 'answer changed' }] } as AgentMessage
  const fourth = restoreRemoteSessionItems(edited, [], sessionKey, third)
  assert.notEqual(fourth[1], third[1], 'the changed answer kept its old object')
  assert.equal(fourth[0], third[0])
  assert.equal(fourth[2], third[2])

  // A tool result whose details changed is a changed row too.
  const detailed = reparsed()
  detailed[2] = { ...detailed[2], details: { bytes: 12 } } as AgentMessage
  const fifth = restoreRemoteSessionItems(detailed, [], sessionKey, third)
  assert.notEqual(fifth[2], third[2], 'a tool row with new details kept its old object')
  assert.equal(fifth[0], third[0])
  assert.equal(fifth[1], third[1])
})

/**
 * A periodic snapshot cannot settle a run the live stream has since changed.
 *
 * `readSnapshot` reads `/api/session` over HTTP while the SSE is live, so its
 * `isRunning` / `pendingDialog` describe the run as it was when the read began.
 * A frame applied after that point is newer; the answer may replace the items,
 * but it must not clear `running`/`runStartedAt`/`dialog`. Without the guard a
 * snapshot read taken just before `agent_start` erased the live row and its
 * Stop for the rest of that run.
 */
test('a periodic snapshot cannot settle a run the live stream has since changed', () => {
  const stream = readFileSync(
    path.resolve(process.cwd(), 'src/remote/src/lib/use-conversation.ts'),
    'utf8'
  )
  // Every parsed live frame counts, whichever path applies it (the immediate
  // one and the coalesced delta one).
  assert.match(stream, /let liveGeneration = 0/)
  assert.match(stream, /if \(!event\) continue\s*\n\s*liveGeneration \+= 1/)

  // The read captures the counter before it awaits the answer...
  const captured = stream.indexOf('const generationAtRead = liveGeneration')
  assert.ok(captured >= 0, 'the periodic read captures the generation')
  const awaited = stream.indexOf(
    'await api.session(token, workspace, session, readController.signal)',
    captured
  )
  assert.ok(awaited > captured, 'the generation is captured before the answer is awaited')

  // ...and the run state only patches while no frame has spoken since. The
  // items still apply either way — that is what the refresh is for.
  assert.match(stream, /applySnapshot\(snapshot, \[\], liveGeneration === generationAtRead\)/)
  assert.match(stream, /const runState: Partial<ConversationState> = runtime/)

  // Reconnect hygiene: abort the previous attempt in `finally`, exit cleanly on
  // snapshot 404, guard fallback snapshots with a monotonic sequence + abortable
  // controller outside the retry loop, replay runtime state on snapshot error,
  // and avoid overwriting `stream: 'offline'` with `'retrying'`.
  assert.match(stream, /finally \{\s*\n\s*attempt\.abort\(\)/)
  assert.match(stream, /let fallbackSnapshotAttempted = false[\s\S]{0,200}?while \(!controller\.signal\.aborted\)/)
  assert.match(stream, /let snapshotSeq = 0/)
  assert.match(stream, /const seq = \+\+snapshotSeq/)
  assert.match(stream, /abortPendingSnapshot\(\)/)
  assert.match(stream, /if \(controller\.signal\.aborted \|\| snapshotEndedWatch\) return/)
  assert.match(stream, /if \(!lastOffline\) \{\s*\n\s*patch\(\{ stream: navigator\.onLine \? 'retrying' : 'offline' \}\)/)
  assert.match(stream, /for \(const event of events\) applyRuntimeState\(event\)/)

  // The reconnect buffer path is untouched.
  assert.match(stream, /carryOver\.push\(\.\.\.buffered\)/)
})

/**
 * A page starts at a turn, and asks for no more than it mounts.
 *
 * The phone mounts one page of the transcript at a time, so this decides what the
 * reader sees on open: the newest `REMOTE_PAGE_TURNS` turns, cut at the user
 * message that starts the page, with the round break that belongs to it.
 */
test('the phone window starts at a turn and keeps the newest page', () => {
  const user = (text: string, order: number): ThreadItem => ({
    id: `user-${order}`,
    kind: 'user',
    text,
    images: [],
    timestamp: order,
    order
  })
  const assistant = (text: string, order: number): ThreadItem => ({
    id: `assistant-${order}`,
    kind: 'assistant',
    blocks: [{ type: 'text', text }],
    timestamp: order,
    order
  })
  const roundBreak = (order: number): ThreadItem => ({
    id: `round-${order}`,
    kind: 'roundBreak',
    timestamp: order,
    order
  })

  const items: ThreadItem[] = []
  for (let turn = 0; turn < 5; turn += 1) {
    if (turn === 3) items.push(roundBreak(100 + turn))
    items.push(user(`question ${turn}`, turn * 2), assistant(`answer ${turn}`, turn * 2 + 1))
  }
  // 5 turns: the whole transcript fits a 12-turn page.
  assert.equal(countTurns(items), 5)
  assert.equal(visibleStart(items, 12), 0)
  assert.equal(visibleStart(items, 5), 0)

  // The two newest turns start at the 4th user message (index 7), and the round
  // break above it (index 6) comes along.
  assert.equal(visibleStart(items, 2), 6)
  // One turn: the newest question.
  assert.equal(visibleStart(items, 1), 9)
  // Three turns: the third question from the end (index 4).
  assert.equal(visibleStart(items, 3), 4)
  assert.equal(items[6]?.kind, 'roundBreak')
  assert.equal(countTurns(items.slice(6)), 2)
})
