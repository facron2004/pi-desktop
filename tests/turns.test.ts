import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { PiEvent } from '@shared/types'
import { buildTurns, changedTurnsFrom, forkPrompts, hasReplyText, isGoalTurn, noticeSlots, orphanToolsForTurn, replyMarkdownOf, replyStartOf, roundMetadataForTurns, runWorksInTurn, turnOwnsRun, usageForTurn } from '../src/renderer/src/lib/turns'
import type { RoundBreakItem } from '../src/renderer/src/lib/thread'
import { applyEvent, applyEvents, applyStreamEventBatch, changedThreadItemsFrom, type AssistantItem, type NoticeItem, type ThreadItem, type ToolItem, type UserItem } from '../src/renderer/src/lib/thread'
import { resetStreamState } from '../src/renderer/src/lib/stream-events'
import { activityHeadline } from '../src/renderer/src/components/ToolGroup'

function user(id: string): UserItem {
  return { id, kind: 'user', text: id, images: [], timestamp: 1, order: 1 }
}

function assistant(id: string, streaming = false): AssistantItem {
  return {
    id,
    kind: 'assistant',
    blocks: [{ type: 'text', text: id }],
    streaming,
    timestamp: 2,
    order: 2
  }
}

test('visible answer forks keep the next user prompt across goal rounds and steering', () => {
  const next = user('next')
  const turns = buildTurns([
    user('hidden'), user('visible'), assistant('answer'),
    { id: 'round', kind: 'roundBreak', timestamp: 10 },
    { ...user('steer'), steering: true }, next, assistant('last'),
    { id: 'tail', kind: 'roundBreak', timestamp: 11 }
  ])
  assert.deepEqual(forkPrompts(turns.slice(1)), [next, next, undefined, undefined])
  assert.deepEqual(forkPrompts(turns.slice(-3)), forkPrompts(turns).slice(-3))
  assert.deepEqual(forkPrompts([]), [])
})

function assistantWithUsage(id: string, totalTokens: number): AssistantItem {
  return {
    ...assistant(id),
    usage: {
      input: totalTokens - 10,
      output: 5,
      cacheRead: 3,
      cacheWrite: 2,
      totalTokens,
      cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 }
    }
  }
}

test('turn usage preserves missing cache input alongside measured counts', () => {
  const missing = {
    ...assistant('doubao'),
    model: 'doubao-work/minimax-m4',
    usage: { input: 900, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 905 }
  }
  const [turn] = buildTurns([user('start'), missing, assistantWithUsage('other', 20)])
  const usage = usageForTurn(turn)!
  assert.equal(usage.unknownCacheInput, 900)
  assert.equal(usage.input, 910)
  assert.equal(usage.totalTokens, 925)
})

function tool(id: string): ToolItem {
  return {
    id,
    kind: 'tool',
    toolCallId: id,
    toolName: 'read',
    args: { path: 'x' },
    status: 'ok',
    timestamp: 3,
    order: 3
  }
}

function notice(id: string): NoticeItem {
  return { id, kind: 'notice', level: 'info', text: id, timestamp: 4, order: 4 }
}

function textDelta(delta: string): PiEvent {
  return {
    type: 'message_update',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta }
  }
}

test('replyStartOf separates progress before tool calls from the final reply', () => {
  const progress: AssistantItem = {
    ...assistant('progress'),
    blocks: [
      { type: 'text', text: 'I will inspect the file.' },
      { type: 'toolCall', id: 'read', name: 'read', argsText: '{}' }
    ]
  }
  const reply = { ...assistant('reply'), order: 4 }
  const [turn] = buildTurns([user('u'), progress, tool('read'), reply])
  assert.equal(replyStartOf(turn), reply.blocks[0])
})

test('a notice is slotted where it arrived, not after the turn\'s last answer', () => {
  const before: NoticeItem = { ...notice('context-compacted'), order: 2 }
  const first = { ...assistant('first'), order: 3 }
  const retry: NoticeItem = {
    ...notice('retry-succeeded'),
    level: 'success',
    source: 'retry',
    order: 5
  }
  const second = { ...assistant('second'), order: 6 }
  const late: NoticeItem = { ...notice('stopped'), order: 9 }
  const [turn] = buildTurns([user('u'), before, first, retry, second, late])
  assert.deepEqual(
    noticeSlots(turn).map((slot) => slot.map((item) => item.id)),
    [['context-compacted'], ['retry-succeeded'], ['stopped']]
  )
  // A retry notice in a settled turn is still one slot, not a second answer.
  assert.equal(noticeSlots(turn).length, turn.assistants.length + 1)
})

test('sparse notice slots share only empty rows and keep consecutive notices in order', () => {
  const messages = Array.from({ length: 1000 }, (_, index) => ({
    ...assistant(String(index)), order: index * 10
  }))
  const [turn] = buildTurns([user('u'), ...messages])
  const first = { ...notice('one'), order: 20 }
  const second = { ...notice('two'), order: 22 }
  const last = { ...notice('last'), order: 10001 }
  const slots = noticeSlots(turn, [first, second, last])
  assert.equal(slots.length, 1001)
  assert.equal(new Set(slots).size, 3)
  assert.deepEqual(slots[3], [first, second])
  assert.deepEqual(slots[1000], [last])
  assert.ok(Object.isFrozen(slots[0]))
  assert.deepEqual(noticeSlots(turn, [])[3], [])
})

test('replyStartOf keeps all text in a reply without tool calls', () => {
  const reply = assistant('reply')
  const [turn] = buildTurns([user('u'), reply, { ...assistant('continuation'), order: 3 }])
  assert.equal(replyStartOf(turn), reply.blocks[0])
})

test('the copied reply starts after the process commentary', () => {
  const progress: AssistantItem = {
    ...assistant('progress'),
    blocks: [
      { type: 'text', text: 'I will inspect the file.' },
      { type: 'toolCall', id: 'read', name: 'read', argsText: '{}' }
    ]
  }
  const reply = {
    ...assistant('reply'),
    order: 4,
    blocks: [{ type: 'text', text: 'The file contains **two** exports.' }]
  } as AssistantItem
  const [turn] = buildTurns([user('u'), progress, tool('read'), reply])
  assert.equal(replyMarkdownOf(turn), 'The file contains **two** exports.')
})

test('a turn that stopped before its reply copies what it wrote', () => {
  const progress: AssistantItem = {
    ...assistant('progress'),
    blocks: [
      { type: 'text', text: 'Looking at the file.' },
      { type: 'toolCall', id: 'read', name: 'read', argsText: '{}' }
    ]
  }
  const [turn] = buildTurns([user('u'), progress, tool('read')])
  assert.equal(replyMarkdownOf(turn), 'Looking at the file.')
  assert.equal(hasReplyText(turn), true)
})

test('a copied reply keeps its Markdown and joins paragraphs', () => {
  const reply = {
    ...assistant('reply'),
    blocks: [
      { type: 'text', text: '# Title\n\nSome `code`.' },
      { type: 'text', text: '  Second paragraph.  ' }
    ]
  } as AssistantItem
  const [turn] = buildTurns([user('u'), reply])
  assert.equal(replyMarkdownOf(turn), '# Title\n\nSome `code`.\n\nSecond paragraph.')
  assert.equal(replyMarkdownOf(buildTurns([user('u')])[0]), '')
})

test('replyStartOf respects text and tools interleaved in one assistant message', () => {
  const reply: AssistantItem = {
    ...assistant('reply'),
    blocks: [
      { type: 'text', text: 'Progress' },
      { type: 'toolCall', id: 'read', name: 'read', argsText: '{}' },
      { type: 'thinking', text: 'private reasoning' },
      { type: 'text', text: '   ' },
      { type: 'text', text: 'Final answer' },
      { type: 'text', text: 'More of the final answer' }
    ]
  }
  const [turn] = buildTurns([user('u'), reply, tool('read')])
  assert.equal(replyStartOf(turn), reply.blocks[4])
})

test('replyStartOf preserves progress when no answer follows the final call', () => {
  const progress: AssistantItem = {
    ...assistant('progress'),
    blocks: [
      { type: 'text', text: 'Partial result before a stop' },
      { type: 'toolCall', id: 'read', name: 'read', argsText: '{}' }
    ]
  }
  const [turn] = buildTurns([user('u'), progress, { ...tool('read'), status: 'aborted' }])
  assert.equal(replyStartOf(turn), undefined)
})

test('replyStartOf keeps an image-only final answer outside the process', () => {
  const reply: AssistantItem = {
    ...assistant('image'), order: 4,
    blocks: [{ type: 'image', data: 'image', mimeType: 'image/png' }]
  }
  const [turn] = buildTurns([user('u'), assistant('progress'), tool('orphan'), reply])
  assert.equal(replyStartOf(turn), reply.blocks[0])
  assert.equal(hasReplyText(turn), false)
  assert.equal(replyMarkdownOf(turn), '')
  for (const text of ['  \n ', 'Caption']) {
    const captioned = { ...reply, blocks: [...reply.blocks, { type: 'text' as const, text }] }
    const [next] = buildTurns([user('u'), assistant('progress'), tool('orphan'), captioned])
    assert.equal(hasReplyText(next), Boolean(text.trim()))
    assert.equal(replyMarkdownOf(next), text.trim())
  }
})

test('replyStartOf accounts for resumed tools without their original call block', () => {
  const reply = { ...assistant('reply'), order: 4 }
  const [turn] = buildTurns([user('u'), assistant('progress'), tool('orphan'), reply])
  assert.equal(replyStartOf(turn), reply.blocks[0])
  assert.equal(replyStartOf(buildTurns([user('u'), assistant('progress'), tool('orphan')])[0]), undefined)
})

test('buildTurns attaches everything after a user message to that turn', () => {
  const items: ThreadItem[] = [user('u1'), assistant('a1'), tool('t1'), notice('n1'), user('u2')]
  const turns = buildTurns(items)
  assert.equal(turns.length, 2)
  assert.equal(turns[0].user?.id, 'u1')
  assert.deepEqual(turns[0].assistants.map((item) => item.id), ['a1'])
  assert.deepEqual(turns[0].tools.map((item) => item.id), ['t1'])
  assert.deepEqual(turns[0].notices.map((item) => item.id), ['n1'])
  assert.equal(turns[1].user?.id, 'u2')
})

test('usageForTurn sums every assistant request within each displayed turn', () => {
  const turns = buildTurns([
    user('u1'),
    assistantWithUsage('a1-tool-call', 1_000),
    tool('t1'),
    assistantWithUsage('a1-reply', 2_000),
    user('u2'),
    assistantWithUsage('a2-reply', 3_000)
  ])

  assert.deepEqual(usageForTurn(turns[0]), {
    input: 2_980,
    output: 10,
    cacheRead: 6,
    cacheWrite: 4,
    totalTokens: 3_000,
    cost: { input: 2, output: 4, cacheRead: 6, cacheWrite: 8, total: 20 }
  })
  assert.equal(usageForTurn(turns[1])?.totalTokens, 3_000)
  assert.equal(usageForTurn(buildTurns([user('u3')])[0]), undefined)
})

test('partial usage never becomes a complete token or cost total', () => {
  const first = assistantWithUsage('first', 100)
  const last = assistantWithUsage('last', 200)
  delete last.usage!.cost
  const [missingCost] = buildTurns([user('u'), first, last])
  assert.equal(usageForTurn(missingCost)?.totalTokens, 300)
  assert.equal(usageForTurn(missingCost)?.cost, undefined)
  const [missingTokens] = buildTurns([user('u'), first, assistant('missing'), last])
  assert.equal(usageForTurn(missingTokens), undefined)
})

test('reply starts at the first nonblank block across messages after the final call', () => {
  const call = assistant('progress')
  call.blocks.push({ type: 'toolCall', id: 't', name: 'read' }, { type: 'text', text: '  ' })
  const first = assistant('first')
  const [turn] = buildTurns([user('u'), call, tool('t'), first, assistant('second')])
  assert.equal(replyStartOf(turn), first.blocks[0])
})

test('buildTurns gives leading items their own synthetic turn', () => {
  const turns = buildTurns([assistant('a1'), notice('n1')])
  assert.equal(turns.length, 1)
  assert.equal(turns[0].user, undefined)
  assert.equal(turns[0].assistants[0].id, 'a1')
})

test('buildTurns preserves the item objects so memo comparisons stay cheap', () => {
  const items: ThreadItem[] = [user('u1'), assistant('a1'), tool('t1')]
  const turns = buildTurns(items)
  assert.equal(turns[0].user, items[0])
  assert.equal(turns[0].assistants[0], items[1])
  assert.equal(turns[0].tools[0], items[2])
})

test('buildTurns is empty for an empty thread', () => {
  assert.deepEqual(buildTurns([]), [])
})

test('resumed tools stay visible until the assistant references their exact call id', () => {
  const prefix = [user('u'), tool('a'), tool('b')]
  function render(id: string, text: string) {
    const tail = assistant(text)
    if (id) tail.blocks.unshift({ type: 'toolCall', name: 'read', id })
    return orphanToolsForTurn(buildTurns([...prefix, tail])[0])
  }
  const initial = render('a', 'draft')
  assert.deepEqual(initial, [prefix[2]])
  assert.equal(render('a', 'continued'), initial)
  assert.deepEqual(render('b', 'replacement'), [prefix[1]])
  assert.deepEqual(render('', 'removed'), prefix.slice(1))
  assert.deepEqual(render('a', 'restored'), initial)
})

test('assistant tail updates preserve tool indexes until a tool changes', () => {
  const prefix = [user('u'), assistant('first'), notice('n')]
  const call = tool('call')
  const before = buildTurns([...prefix, call, assistant('draft', true)])
  const after = buildTurns([...prefix, call, assistant('answer')])
  assert.equal(after[0].tools, before[0].tools)
  assert.equal(after[0].notices, before[0].notices)
  assert.equal(roundMetadataForTurns(after), roundMetadataForTurns(before))
  assert.equal(changedTurnsFrom(after, before), 0)
  assert.equal(before[0].assistants[1].id, 'draft')
  assert.deepEqual(after[0].assistants.map(a => a.id), ['first', 'answer'])
  const changed = buildTurns([...prefix, { ...call, status: 'error' }, assistant('edited')])
  assert.equal(changed[0].tools[0].status, 'error')
  buildTurns([assistant('old')])
  assert.equal(buildTurns([assistant('new')])[0].id, 'turn-new')
})

test('buildTurns reuses finished turns when a live delta replaces the last assistant', () => {
  const u1 = user('u1')
  const a1 = assistant('a1')
  const u2 = user('u2')
  const firstItems: ThreadItem[] = [u1, a1, u2, assistant('a2')]
  const first = buildTurns(firstItems)
  const liveItems: ThreadItem[] = [u1, a1, u2, assistant('a2-live')]
  const next = buildTurns(liveItems)

  assert.equal(next.length, 2)
  // The completed turn is the same object: its memoised render can bail out.
  assert.equal(next[0], first[0])
  // Only the turn being written is rebuilt.
  assert.notEqual(next[1], first[1])
  assert.equal(next[1].assistants[0].id, 'a2-live')
})

test('buildTurns reuses every old turn when a new user message starts a new one', () => {
  const firstItems: ThreadItem[] = [user('u1'), assistant('a1')]
  const first = buildTurns(firstItems)
  const appended: ThreadItem[] = [...firstItems, user('u2'), assistant('a2')]
  const next = buildTurns(appended)

  assert.equal(next.length, 2)
  assert.equal(next[0], first[0])
  assert.equal(next[1].user?.id, 'u2')
})

test('buildTurns returns the same result for the same items array', () => {
  const items: ThreadItem[] = [user('u1'), assistant('a1')]
  const first = buildTurns(items)
  assert.equal(buildTurns(items), first)
})

test('buildTurns rebuilds the containing turn when a middle item changes', () => {
  const firstItems: ThreadItem[] = [user('u1'), assistant('a1'), user('u2'), assistant('a2')]
  buildTurns(firstItems)
  const changed: ThreadItem[] = [
    user('u1'),
    { ...assistant('a1'), blocks: [{ type: 'text', text: 'edited' }] },
    user('u2'),
    assistant('a2')
  ]
  const next = buildTurns(changed)

  assert.equal(next.length, 2)
  assert.equal(next[0].assistants[0].blocks[0].text, 'edited')
  assert.equal(next[1].user?.id, 'u2')
})

test('buildTurns uses reducer change hints across multiple updates', () => {
  const firstItems: ThreadItem[] = [
    user('u1'),
    assistant('a1'),
    user('u2'),
    assistant('a2', true)
  ]
  const first = buildTurns(firstItems)
  const changedOnce = applyEvent(firstItems, textDelta('More'))
  const changedTwice = applyEvent(changedOnce, textDelta(' text'))

  assert.equal(changedThreadItemsFrom(changedTwice, firstItems), 3)
  const next = buildTurns(changedTwice)
  assert.equal(changedTurnsFrom(next, first), 1)
  assert.equal(next[0], first[0])
  assert.equal(next[1].assistants[0].blocks[0].text, 'a2More text')
})

test('buildTurns preserves recent turn builds across multi-thread interleaving', () => {
  const threadA: ThreadItem[] = [user('ua1'), assistant('aa1'), user('ua2'), assistant('aa2')]
  const threadB: ThreadItem[] = [user('ub1'), assistant('ab1')]

  const builtA = buildTurns(threadA)
  const builtB = buildTurns(threadB)
  assert.equal(buildTurns(threadA), builtA)
  assert.equal(buildTurns(threadB), builtB)
})

test('buildTurns splits Goal Mode rounds at RoundBreakItem and keeps earlier rounds stable', () => {
  const rb1: RoundBreakItem = {
    id: 'rb1',
    kind: 'roundBreak',
    entryId: 'entry-rb-1',
    order: 2,
    timestamp: 2000,
  }
  const a1 = {
    ...assistant('a1'),
    timestamp: 1500,
    usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  }
  const a2 = {
    ...assistant('a2'),
    timestamp: 2500,
    usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  }

  const base: ThreadItem[] = [user('u1'), a1, rb1, a2]
  const first = buildTurns(base)
  assert.equal(first.length, 2)
  assert.equal(first[0].user?.id, 'u1')
  assert.equal(first[0].roundBreak, undefined)
  assert.equal(first[1].user, undefined)
  assert.equal(first[1].roundBreak?.id, 'rb1')
  assert.equal(usageForTurn(first[0])?.totalTokens, 120)
  assert.equal(usageForTurn(first[1])?.totalTokens, 60)

  const roundMeta = roundMetadataForTurns(first)
  assert.equal(roundMeta.roundCount, 1)
  assert.equal(roundMeta.timestampCounts.get(2000), 1)

  const streamed: ThreadItem[] = [
    base[0],
    base[1],
    base[2],
    {
      ...a2,
      blocks: [{ type: 'text', text: 'a2 updated' }],
    },
  ]
  const next = buildTurns(streamed)
  assert.equal(next.length, 2)
  assert.equal(next[0], first[0])
  assert.notEqual(next[1], first[1])
})

/**
 * An interjection is delivered to the running agent, not queued as the next
 * prompt: Pi folds it into the turn, so the timeline must not open a second
 * turn for it. One turn means one clock and one usage reading for the whole
 * run — the numbers stay with where the run started.
 */
test('a steering message stays inside the turn it interrupted', () => {
  const first = assistantWithUsage('a1', 100)
  const steer: UserItem = {
    id: 'u2',
    kind: 'user',
    text: '插话',
    images: [],
    timestamp: 3,
    order: 3,
    steering: true
  }
  const second = assistantWithUsage('a2', 40)
  const turns = buildTurns([user('u1'), first, steer, second])

  assert.equal(turns.length, 1, 'the interjection opened a second turn')
  assert.equal(turns[0].user?.id, 'u1', 'the turn lost its own prompt')
  assert.deepEqual(turns[0].steers.map((item) => item.id), ['u2'])
  assert.equal(turns[0].assistants.length, 2, 'the work after the interjection left the turn')
  // One reading for the run, not one per interjection.
  assert.equal(usageForTurn(turns[0])?.totalTokens, 140)
})

test('a steering message folds into the turn while the run streams', () => {
  const started = buildTurns([user('u1'), assistant('a1')])
  assert.equal(started.length, 1)
  // The reducer appends the interjection and then the work that followed it.
  const withSteer = buildTurns([
    user('u1'),
    assistant('a1'),
    { ...user('u2'), id: 'u2', order: 3, steering: true } as UserItem,
    assistant('a2')
  ])
  assert.equal(withSteer.length, 1, 'the appended interjection started a second turn')
  assert.equal(withSteer[0].steers.length, 1)
  assert.equal(withSteer[0].assistants.length, 2)
  // The prefix is still reused: only the turn the interjection landed in was rebuilt.
  assert.equal(withSteer[0] === started[0], false)
})

test('a prompt sent after the run settled still opens its own turn', () => {
  const followUp: UserItem = { id: 'u2', kind: 'user', text: 'follow up', images: [], timestamp: 4, order: 4 }
  const turns = buildTurns([user('u1'), assistantWithUsage('a1', 100), followUp, assistantWithUsage('a2', 40)])
  assert.equal(turns.length, 2)
  assert.equal(usageForTurn(turns[0])?.totalTokens, 100)
  assert.equal(usageForTurn(turns[1])?.totalTokens, 40)
})

test('isGoalTurn identifies continuation rounds and desktop_goal_finish turns across agentMode changes', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const rb: RoundBreakItem = { id: 'rb-1', kind: 'roundBreak', timestamp: 10 }
  const [normalTurn, continuedTurn, finishedRound] = buildTurns([
    user('u1'),
    assistant('a1'),
    rb,
    assistant('a2'),
    user('u2'),
    { ...tool('g-finish'), toolName: 'desktop_goal_finish', order: 6 },
    { ...assistant('a3'), order: 7 }
  ])
  assert.equal(isGoalTurn(normalTurn), false)
  assert.equal(isGoalTurn(continuedTurn), true)
  assert.equal(isGoalTurn(finishedRound), true)

  const thread = readFileSync(resolve(process.cwd(), 'src/renderer/src/components/Thread.tsx'), 'utf8')
  assert.match(thread, /previous\.goalRound !== next\.goalRound/)
  assert.match(thread, /isGoalTurn\(turn\) \|\| \(liveTail && goalRound\)/)
  assert.match(thread, /goalRound=\{effectiveGoalRound\}/)
})

test('a run belongs to the turn holding its prompt, not to the last turn', () => {
  const settled = buildTurns([user('earlier'), assistant('old answer')])
  assert.equal(turnOwnsRun(settled[0], 'run-1'), false, 'a run id no item carries belongs to no turn')
  assert.equal(turnOwnsRun(settled[0], undefined), false)
  // The prompt is the item that opens the turn a run works in.
  const withPrompt = buildTurns([user('earlier'), assistant('old answer'), { ...user('prompt'), runId: 'run-1' }])
  assert.equal(turnOwnsRun(withPrompt[1], 'run-1'), true)
  // A steering message carries the run it interrupted, and folds into that turn.
  const steered = buildTurns([
    { ...user('start'), runId: 'run-2' },
    { ...assistant('a1', true), runId: 'run-2' },
    { ...user('steer'), steering: true, runId: 'run-2' }
  ])
  assert.equal(turnOwnsRun(steered[0], 'run-2'), true)
  // A Goal Mode continuation round has no prompt; its round break owns the run.
  const goal = buildTurns([
    { ...user('done'), runId: 'run-3' },
    assistant('a1'),
    { id: 'rb', kind: 'roundBreak', timestamp: 9, runId: 'run-4' } as RoundBreakItem,
    { ...assistant('round answer', true), runId: 'run-4' }
  ])
  assert.equal(turnOwnsRun(goal[1], 'run-4'), true)
})

test('a run with no id is live outside the queued window, and never on the wrong turn', () => {
  const [turn] = buildTurns([{ ...user('prompt'), runId: 'run-1' }, assistant('answer')])
  // Queued is the window between send and Pi's echo: no item is tied to the
  // run yet, so the previous answer must not become its live tail.
  assert.equal(runWorksInTurn({ phase: 'queued' }, turn), false)
  // A send Pi has not echoed (the whole cold boot) belongs to no turn, even
  // after `agent_start` minted the id.
  assert.equal(runWorksInTurn({ phase: 'working', awaitingPrompt: true, runId: 'run-1' }, turn), false)
  assert.equal(runWorksInTurn({ phase: 'idle', awaitingPrompt: true }, turn), false)
  // An inline command or a revived store state carries no run id and keeps
  // the last-turn reading the transcript always had.
  assert.equal(runWorksInTurn({ phase: 'working' }, turn), true)
  // With an id, only the turn holding that run is live.
  assert.equal(runWorksInTurn({ phase: 'working', runId: 'run-1' }, turn), true)
  assert.equal(runWorksInTurn({ phase: 'working', runId: 'run-2' }, turn), false)
})

test('buildTurns incremental cache steps back when a turn opener becomes steering or is removed', () => {
  // 1. A turn-starting user item at turnIndex > 0 promoted to `steering: true`
  // must fold into the preceding turn instead of staying a separate turn.
  const u1 = user('u1-inc-steer')
  const a1 = assistant('a1-inc-steer')
  const u2 = user('u2-inc-steer')
  const a2 = assistant('a2-inc-steer')
  const beforePromote: ThreadItem[] = [u1, a1, u2, a2]
  const initialTurns = buildTurns(beforePromote)
  assert.equal(initialTurns.length, 2)

  const promotedItems: ThreadItem[] = [u1, a1, { ...u2, steering: true }, a2]
  const afterPromote = buildTurns(promotedItems)
  assert.equal(afterPromote.length, 1, 'promoted steering item must fold into the preceding turn')
  assert.equal(afterPromote[0].user?.id, u1.id)
  assert.deepEqual(afterPromote[0].steers.map((s) => s.id), [u2.id])
  assert.deepEqual(afterPromote[0].assistants.map((a) => a.id), [a1.id, a2.id])

  // 2. Removing a turn-starting pending/opening prompt while leaving a following
  // assistant item must fold that assistant into the preceding turn instead of
  // creating a detached synthetic `turn-<id>` turn.
  const u1b = user('u1-inc-drop')
  const a1b = assistant('a1-inc-drop')
  const u2b: UserItem = { ...user('u2-inc-drop'), opening: true, pending: true }
  const a2b = assistant('a2-inc-drop')
  const withOpening: ThreadItem[] = [u1b, a1b, u2b, a2b]
  assert.equal(buildTurns(withOpening).length, 2)

  const afterClearOpening: ThreadItem[] = [u1b, a1b, a2b]
  const mergedTurns = buildTurns(afterClearOpening)
  assert.equal(mergedTurns.length, 1, 'removing an opening prompt must merge trailing items into the preceding turn')
  assert.equal(mergedTurns[0].user?.id, u1b.id)
  assert.deepEqual(mergedTurns[0].assistants.map((a) => a.id), [a1b.id, a2b.id])

  // 3. Removing a trailing turn opener with no items after it cleanly drops
  // that turn while keeping the untouched preceding turn by reference.
  const u1c = user('u1-inc-trunc')
  const a1c = assistant('a1-inc-trunc')
  const u2c: UserItem = { ...user('u2-inc-trunc'), pending: true }
  const beforeTrunc = buildTurns([u1c, a1c, u2c])
  assert.equal(beforeTrunc.length, 2)
  const afterTrunc = buildTurns([u1c, a1c])
  assert.equal(afterTrunc.length, 1)
  assert.equal(afterTrunc[0], beforeTrunc[0])
})

test('real upstream pi-ai toolcall_start yields clean TurnActivity captions with zero proposed tools', () => {
  resetStreamState()
  const ctx = { sessionKey: 'turns-real-pi-ai', runId: 'run-1', turnId: 'turn-1' }
  const partialRead = {
    role: 'assistant' as const,
    content: [{ type: 'toolCall' as const, id: 'toolu_turn_1', name: 'read', arguments: {} }],
    timestamp: 2
  }
  const items = applyEvents(
    [],
    [
      { type: 'message_start', message: { role: 'user', content: 'read file', timestamp: 1 } },
      { type: 'message_end', message: { role: 'user', content: 'read file', timestamp: 1 } },
      { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 2 } },
      {
        type: 'message_update',
        assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial: partialRead }
      },
      {
        type: 'message_update',
        assistantMessageEvent: {
          type: 'toolcall_end',
          contentIndex: 0,
          toolCall: { type: 'toolCall', id: 'toolu_turn_1', name: 'read', arguments: { path: 'a.ts' } },
          partial: partialRead
        }
      },
      { type: 'tool_execution_start', toolCallId: 'toolu_turn_1', toolName: 'read', args: { path: 'a.ts' } },
      {
        type: 'tool_execution_end',
        toolCallId: 'toolu_turn_1',
        toolName: 'read',
        args: { path: 'a.ts' },
        result: { content: [{ type: 'text', text: 'ok' }] },
        isError: false
      },
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'toolu_turn_1', name: 'read', arguments: { path: 'a.ts' } }],
          timestamp: 3
        }
      }
    ],
    ctx
  )

  const [turn] = buildTurns(items)
  assert.equal(turn.tools.length, 1)
  assert.equal(turn.tools.filter((item) => item.status === 'proposed').length, 0)
  const headline = activityHeadline(turn.tools, (text) => text)
  assert.equal(headline.status, 'ok')
  assert.equal(headline.title, 'Explored')
  assert.equal(headline.label, 'Explored')
  assert.equal(headline.busy, false)
  resetStreamState()
})

test('forkPrompts reuses cached fork anchors across trailing streaming deltas and updates on new turns', () => {
  const base: ThreadItem[] = [
    { id: 'u1', kind: 'user', text: 'First', timestamp: 1, order: 1, messageId: 'um1' },
    { id: 'a1', kind: 'assistant', blocks: [{ type: 'text', text: 'One' }], streaming: false, timestamp: 2, order: 2, messageId: 'am1' },
    { id: 'u2', kind: 'user', text: 'Second', timestamp: 3, order: 3, messageId: 'um2' },
    { id: 'a2', kind: 'assistant', blocks: [{ type: 'text', text: '' }], streaming: true, timestamp: 4, order: 4, messageId: 'am2' }
  ]
  const turns0 = buildTurns(base)
  const forks0 = forkPrompts(turns0)
  assert.equal(forks0[0]?.id, 'u2')
  assert.equal(forks0[1], undefined)

  const items1 = applyStreamEventBatch(base, [
    { type: 'message.delta', messageId: 'am2', blockType: 'text', contentIndex: 0, delta: 'streamed' }
  ])
  const turns1 = buildTurns(items1)
  const forks1 = forkPrompts(turns1)
  assert.equal(forks1, forks0, 'trailing assistant delta reuses fork prompt anchors without reallocating')

  const items2 = applyStreamEventBatch(items1, [
    { type: 'message.started', messageId: 'um3', message: { role: 'user', content: 'Third', timestamp: 5 } }
  ])
  const turns2 = buildTurns(items2)
  const forks2 = forkPrompts(turns2)
  assert.notEqual(forks2, forks1)
  assert.equal(forks2.length, 3)
  assert.equal(forks2[0]?.id, 'u2')
  assert.equal(forks2[1]?.text, 'Third')
  assert.equal(forks2[2], undefined)
})
