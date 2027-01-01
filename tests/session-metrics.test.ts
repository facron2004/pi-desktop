import test from 'node:test'
import assert from 'node:assert/strict'
import { sessionMetrics } from '../src/renderer/src/lib/session-metrics'
import { applyEventBatch, applyEvents, type AssistantItem, type ThreadItem, type UserItem, applyStreamEvent } from '../src/renderer/src/lib/thread'
import { resetStreamState } from '../src/renderer/src/lib/stream-events'
import type { SessionStats } from '../src/shared/types'

function user(id: string): UserItem {
  return { id, kind: 'user', text: id, images: [], timestamp: 1, order: 1 }
}

/** The reader's words handed to the run already going: folded into that turn. */
function interjection(id: string, order = 3): UserItem {
  return { id, kind: 'user', text: id, images: [], timestamp: 3, order, steering: true }
}

function assistant(id: string, output: number, input = 100, cacheRead = 100): AssistantItem {
  return {
    id,
    kind: 'assistant',
    blocks: [{ type: 'text', text: id }],
    streaming: false,
    timestamp: 2,
    order: 2,
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite: 0,
      totalTokens: input + output + cacheRead
    }
  }
}

test('Magpie Doubao missing cache counts are not measured misses', () => {
  const missing = { ...assistant('doubao', 10, 900, 0), model: 'doubao-work/minimax-m4' }
  const only = sessionMetrics([missing], undefined, {})
  assert.equal(only.cacheHitPercent, null)
  assert.equal(only.unknownCacheInput, 900)
  assert.equal(only.totalTokens, 910)
  const mixed = [missing, assistant('known', 10)]
  assert.equal(sessionMetrics(mixed, undefined, {}).cacheHitPercent, 50)
  const live = stats({ tokens: { input: 1000, cacheRead: 100, cacheWrite: 0, output: 20, total: 1120 } })
  assert.equal(sessionMetrics(mixed, live, {}).cacheHitPercent, 50)
  const zero = { ...missing, usage: { ...missing.usage!, cacheUnknown: false } }
  assert.equal(sessionMetrics([zero], undefined, {}).cacheHitPercent, 0)
  assert.equal(sessionMetrics([assistant('other', 10, 900, 0)], undefined, {}).cacheHitPercent, 0)
  const reported = { ...assistant('reported', 10), model: 'magpie/doubao-work/glm-5.4' }
  assert.equal(sessionMetrics([reported], undefined, {}).cacheHitPercent, 50)
})

function stats(overrides: Partial<SessionStats> = {}): SessionStats {
  return {
    userMessages: 1,
    assistantMessages: 1,
    toolCalls: 0,
    toolResults: 0,
    totalMessages: 2,
    tokens: { input: 100, output: 50, cacheRead: 100, cacheWrite: 0, total: 250 },
    cost: 0,
    ...overrides
  }
}

test('an interjection is not another round', () => {
  // The reader sent one prompt and then said something to the run it started:
  // the transcript folds that bubble into the same turn (`lib/turns.ts`), so the
  // visible count must not read "2 rounds" — neither from the transcript nor
  // from Pi's own total, which counts every user message.
  const items: ThreadItem[] = [user('u1'), assistant('a1', 50), interjection('steer')]
  assert.equal(sessionMetrics(items, undefined, {}).turnCount, 1)
  assert.equal(sessionMetrics(items, stats({ userMessages: 2 }), {}).turnCount, 1)
  // A second prompt is a second round, and the subtraction cannot take it.
  assert.equal(
    sessionMetrics([...items, user('u2'), assistant('a2', 50)], stats({ userMessages: 3 }), {}).turnCount,
    2
  )
  // Pi's total already counting only the prompts leaves the count alone.
  assert.equal(sessionMetrics([user('u1'), assistant('a1', 50)], stats({ userMessages: 1 }), {}).turnCount, 1)
})

test('rounds and steps follow the visible branch, not prompts edited away', () => {
  const tool: ThreadItem = {
    id: 'tool-1',
    kind: 'tool',
    toolCallId: 'call-1',
    toolName: 'read',
    args: {},
    status: 'ok',
    timestamp: 2,
    order: 2
  }
  const branch: ThreadItem[] = [
    user('u1'), assistant('a1', 10), user('u2'), assistant('a2', 10),
    user('u3'), assistant('a3', 10), tool, user('u4'), assistant('a4', 10)
  ]
  // Pi's `get_session_stats` walks every entry in the session tree, so the two
  // prompts the reader edited away (and their tool calls) are still counted
  // there; the rail and the reader count the four prompts on this branch.
  const metrics = sessionMetrics(branch, stats({ userMessages: 6, toolCalls: 9 }), {})
  assert.equal(metrics.turnCount, 4)
  assert.equal(metrics.stepCount, 1)
  // A bounded tail cannot see the whole branch; Pi's file-wide count is then
  // the only reading that covers the turns above the tail.
  const tail = sessionMetrics(
    [user('u4'), assistant('a4', 10)],
    stats({ userMessages: 6, toolCalls: 9 }),
    {},
    undefined,
    { historyTruncated: true }
  )
  assert.equal(tail.turnCount, 6)
  assert.equal(tail.stepCount, 9)
})

test('an interjection Pi still holds is not subtracted yet', () => {
  // The bubble stands in the transcript the moment Pi queues the message, but
  // Pi's own `userMessages` does not count it until it hands the message to the
  // agent. Subtracting it now printed "0 rounds" under a running first turn.
  const held: ThreadItem = { ...interjection('held'), pending: true }
  const items: ThreadItem[] = [user('u1'), assistant('a1', 50), held]
  assert.equal(sessionMetrics(items, stats({ userMessages: 1 }), {}).turnCount, 1)
  assert.equal(sessionMetrics(items, undefined, {}).turnCount, 1)
})

test('a prompt delivered as a steer is still the round it opened', () => {
  // A Side Chat prompt goes out with `streamingBehavior: 'steer'`, and the store
  // paints its bubble before Pi answers. When nothing is on screen above it
  // there is no turn to fold into: the prompt IS the turn. Counting it nowhere
  // read "0 rounds" beside a turn that had just run forty tool calls, and the
  // fallback subtracted the same prompt from Pi's own total a second time.
  const only: ThreadItem[] = [interjection('first'), assistant('a1', 50)]
  assert.equal(sessionMetrics(only, stats({ userMessages: 1 }), {}).turnCount, 1)
  // Pi's reading has not arrived yet: the transcript is the only source.
  assert.equal(sessionMetrics(only, undefined, {}).turnCount, 1)
  // And a real interjection above a turn still is not a second round.
  assert.equal(
    sessionMetrics([user('u1'), assistant('a1', 50), interjection('steer')], stats({ userMessages: 2 }), {})
      .turnCount,
    1
  )
})

test('a complete transcript with an answer never reads zero rounds', () => {
  // The prompt's own item can be missing — an old session whose first record
  // never reached the renderer, a conversation met mid-run. A finished answer
  // is proof that a round ran, so the line must not say none did.
  assert.equal(sessionMetrics([assistant('a1', 50)], undefined, {}).turnCount, 1)
  // A bounded tail is the one transcript that cannot see its own turns, and
  // there Pi's file-wide count is the answer.
  assert.equal(
    sessionMetrics([assistant('a1', 50)], stats({ userMessages: 3 }), {}, undefined, {
      historyTruncated: true
    }).turnCount,
    3
  )
})

test('token totals and the hit rate come from the transcript', () => {
  const metrics = sessionMetrics(
    [user('u1'), assistant('a1', 50), assistant('a2', 50)],
    undefined,
    {}
  )
  assert.equal(metrics.totalTokens, 500)
  assert.equal(metrics.cacheHitPercent, 50)
})

test('a live get_session_stats reading wins over the visible transcript', () => {
  const metrics = sessionMetrics(
    [user('u1'), assistant('a1', 50)],
    stats({ tokens: { input: 300, output: 90, cacheRead: 700, cacheWrite: 0, total: 1090 } }),
    {}
  )
  assert.equal(metrics.totalTokens, 1090)
  assert.equal(metrics.cacheHitPercent, 70)
})

test('cache writes belong to the prompt base of the hit rate', () => {
  const metrics = sessionMetrics(
    [],
    stats({ tokens: { input: 100, output: 50, cacheRead: 700, cacheWrite: 200, total: 1_050 } }),
    {}
  )
  // 700 read / (100 input + 700 read + 200 write)
  assert.equal(metrics.cacheHitPercent, 70)
  assert.equal(metrics.cacheWriteTokens, 200)
})

test('the context reading is a projection of get_session_stats', () => {
  const metrics = sessionMetrics(
    [],
    stats({ contextUsage: { tokens: 18_000, contextWindow: 200_000, percent: 9 } }),
    {}
  )
  assert.deepEqual(
    [metrics.contextTokens, metrics.contextWindow, metrics.contextPercent],
    [18_000, 200_000, 9]
  )
  const cold = sessionMetrics([], undefined, {})
  assert.equal(cold.contextTokens, null)
  assert.equal(cold.cacheHitPercent, null)
})

test('TTFT uses the sample Pi published, not the renderer first-token timestamp', () => {
  const metrics = sessionMetrics([], undefined, {
    runId: 'run-1',
    startedAt: 1_000,
    startedMonotonicAt: 100,
    ttftMs: 820,
    firstTokenAt: 1_820
  })
  assert.equal(metrics.ttftMs, 820)
  assert.equal(sessionMetrics([], undefined, { startedAt: 1_000, firstTokenAt: 1_820 }).ttftMs, null)
})

test('TTFT average includes the current prompt run when its sample is not yet persisted', () => {
  const run = {
    runId: 'run-current',
    ttftMs: 26_500
  }
  const metrics = sessionMetrics([], undefined, run)
  assert.equal(metrics.ttftMs, 26_500)
  assert.equal(metrics.averageTtftMs, 26_500)
})

test('model time and average TTFT use locally recorded session samples', () => {
  const metrics = sessionMetrics(
    [],
    stats({ userMessages: 2 }),
    { settled: true },
    {
      modelDurationsMs: { turn1: 1_200, turn2: 2_800 },
      ttftDurationsMs: { run1: 600, run2: 1_000 },
      toolDurationsMs: {},
      runDurationsMs: {},
      generationWindowMs: {}
    }
  )
  assert.equal(metrics.modelTimeMs, 4_000)
  assert.equal(metrics.averageTtftMs, 800)
})

test('a reopened conversation does not count its assistant durations twice', () => {
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 100 },
    { ...assistant('a1', 100), timestamp: 1_000, durationMs: 1_000 },
    { ...assistant('a2', 100), timestamp: 2_000, durationMs: 2_000 }
  ]
  const metrics = sessionMetrics(items, undefined, {}, {
    modelDurationsMs: {
      'turn-a': 1_000,
      'assistant:1000:turn-a': 1_000,
      'turn-b': 2_000,
      'assistant:2000:turn-b': 2_000
    },
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: {}
  })
  assert.equal(metrics.modelTimeMs, 3_000)
})

test('a complete transcript is not inflated by a stale local model journal', () => {
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 100 },
    { ...assistant('a1', 100), timestamp: 1_000, durationMs: 1_000 },
    { ...assistant('a2', 100), timestamp: 2_000, durationMs: 2_000 }
  ]
  const metrics = sessionMetrics(items, undefined, {}, {
    modelDurationsMs: { 'turn-stale': 48 * 60 * 1_000 },
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: {}
  })
  assert.equal(metrics.modelTimeMs, 3_000)
})

test('a truncated transcript includes hidden model time from the local journal', () => {
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 100 },
    { ...assistant('a1', 100), timestamp: 1_000, durationMs: 1_000 }
  ]
  const timing = {
    modelDurationsMs: { 'turn-visible': 1_000, 'turn-hidden': 5_000 },
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: {}
  }
  assert.equal(sessionMetrics(items, undefined, {}, timing, { historyTruncated: true }).modelTimeMs, 6_000)
  assert.equal(sessionMetrics(items, undefined, {}, timing, { historyTruncated: false }).modelTimeMs, 1_000)
})

test('a settled run keeps its measured TTFT when local storage did not record it', () => {
  const metrics = sessionMetrics([], undefined, {
    runId: 'run-current',
    ttftMs: 250,
    settled: true
  })
  assert.equal(metrics.averageTtftMs, 250)
})

test('average TTFT counts one sample per run across multiple model turns', () => {
  const metrics = sessionMetrics([], undefined, {
    runId: 'run-2',
    turnId: 'turn-2',
    ttftMs: 300
  }, {
    modelDurationsMs: {},
    ttftDurationsMs: { 'run-1': 100, 'run-2': 300 },
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: {}
  })
  assert.equal(metrics.ttftMs, 300)
  assert.equal(metrics.averageTtftMs, 200)
})

test('live model time uses a monotonic clock', () => {
  const performanceDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { now: () => 1_800 }
  })
  try {
    const metrics = sessionMetrics([], undefined, { modelTurnStartedAt: 1_000, settled: false })
    assert.equal(metrics.modelTimeMs, 800)
  } finally {
    if (performanceDescriptor) Object.defineProperty(globalThis, 'performance', performanceDescriptor)
  }
})

test('a settled run ignores a stale live model start', () => {
  const metrics = sessionMetrics([], undefined, { modelTurnStartedAt: 1_000, settled: true })
  assert.equal(metrics.modelTimeMs, null)
})

test('tool time uses persisted client timings when Pi did not save a duration', () => {
  const tool: ThreadItem = {
    id: 'tool-1',
    kind: 'tool',
    toolCallId: 'call-1',
    toolName: 'read',
    args: {},
    status: 'ok',
    timestamp: 1,
    order: 1
  }
  const metrics = sessionMetrics(
    [tool],
    stats({ toolCalls: 2 }),
    {},
    {
      modelDurationsMs: {},
      ttftDurationsMs: {},
      toolDurationsMs: { 'call-1': 450 },
      runDurationsMs: {},
      generationWindowMs: {}
    }
  )
  assert.equal(metrics.toolTimeMs, 450)
  assert.equal(metrics.timedToolCalls, 1)
})

test('TPS is the conversation\'s average, not the newest turn\'s', () => {
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('a1', 1_000), timestamp: 2_000 },
    { ...user('u2'), timestamp: 5_000 },
    { ...assistant('a2', 120), timestamp: 6_000 }
  ]
  const timing = {
    modelDurationsMs: {},
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    // 1,000 tokens over 10s, then 120 tokens over 2s: the line reads the sum
    // of both (93.3 tok/s), not the newest turn's 60.
    generationWindowMs: { 'user:0:1000': 10_000, 'user:1:5000': 2_000 },
    generationOutputTokens: { 'user:0:1000': 1_000, 'user:1:5000': 120 }
  }
  assert.equal(sessionMetrics(items, undefined, {}, timing).tps, 93.3)
  // A prompt just sent does not erase the conversation's reading.
  const asked: ThreadItem[] = [...items, { ...user('u3'), timestamp: 9_000 }]
  assert.equal(sessionMetrics(asked, undefined, {}, timing).tps, 93.3)

  const metrics = sessionMetrics(items, undefined, {
    firstTokenAt: 12_000,
    lastTokenAt: 14_000
  })
  assert.equal(metrics.tps, 60, 'the run\'s own span is the reading when no turn was timed')
  assert.equal(sessionMetrics(items, undefined, { firstTokenAt: 10_000 }).tps, null)
})

test('a goal turn adds one window per run under its prompt', () => {
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('a1', 200), timestamp: 2_000 },
    { ...assistant('a2', 200), timestamp: 4_000 }
  ]
  const timing = {
    modelDurationsMs: {},
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    // Two goal rounds on one prompt: 400 tokens over both rounds' 4s, not over
    // round one's 2s alone.
    generationWindowMs: { 'user:0:1000:run-a': 2_000, 'user:0:1000:run-b': 2_000 },
    generationOutputTokens: { 'user:0:1000:run-a': 200, 'user:0:1000:run-b': 200 }
  }
  assert.equal(sessionMetrics(items, undefined, { settled: true }, timing).tps, 100)

  // While the next round runs, the settled rounds keep their pair and only
  // the live round adds its own clock, so the reading does not dip mid-round.
  const live: ThreadItem[] = [
    ...items,
    { ...assistant('a3', 100), timestamp: 6_000, runId: 'run-c' }
  ]
  assert.equal(
    sessionMetrics(live, undefined, { runId: 'run-c', generationMs: 1_000 }, timing).tps,
    100,
    '400 tokens over the settled 4s plus the live round\'s 100 over 1s'
  )
})

test('a turn without a window contributes its answer durations to the same average', () => {
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('a1', 100), timestamp: 2_000, durationMs: 2_000 },
    { ...user('u2'), timestamp: 5_000 },
    { ...assistant('a2', 400), timestamp: 6_000, durationMs: 4_000 },
    { ...user('u3'), timestamp: 9_000 }
  ]
  const timing = {
    modelDurationsMs: {},
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    // The first turn was timed by this app; the second only has Pi's own
    // durations. Both describe the same conversation's output per second.
    generationWindowMs: { 'user:0:1000': 2_000 },
    generationOutputTokens: { 'user:0:1000': 100 }
  }
  assert.equal(sessionMetrics(items, undefined, {}, timing).tps, 83.3)
})

test('a stopped run\'s tokens are never divided by another run\'s window', () => {
  // Round one settled (1,000 tokens over 10s on record); the reader resumed,
  // the second run was stopped after completing 5,000 tokens (a stop records
  // nothing), and a third run answered 200 tokens over 2s and settled. The
  // average may only use the runs it actually measured: 1,200 tokens over 12s.
  // Pairing the whole turn (6,200 tokens) with the recorded windows read
  // 516.7 tok/s.
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('r1', 1_000), timestamp: 2_000 },
    { ...assistant('r2', 5_000), timestamp: 3_000 },
    { ...assistant('r3', 200), timestamp: 4_000, runId: 'run-c' }
  ]
  const timing = {
    modelDurationsMs: {},
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: { 'user:0:1000:run-a': 10_000, 'user:0:1000:run-c': 2_000 },
    generationOutputTokens: { 'user:0:1000:run-a': 1_000, 'user:0:1000:run-c': 200 }
  }
  assert.equal(sessionMetrics(items, undefined, {}, timing).tps, 100)
  // The same pairing after the next prompt: the stopped run's tokens are still
  // left out of the finished turn.
  const asked: ThreadItem[] = [...items, { ...user('u2'), timestamp: 9_000 }]
  assert.equal(sessionMetrics(asked, undefined, {}, timing).tps, 100)
})

test('TPS averages every completed answer, so a later turn does not take over', () => {
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('a1', 120), timestamp: 1_500, durationMs: 2_000 },
    { ...user('u2'), timestamp: 5_000 }
  ]
  assert.equal(
    sessionMetrics(items, undefined, {}).tps,
    60,
    'sending a prompt must not erase the speed of the history so far'
  )
  const answered: ThreadItem[] = [
    ...items,
    { ...assistant('a2', 300), timestamp: 8_000, durationMs: 2_000 }
  ]
  assert.equal(
    sessionMetrics(answered, undefined, {}).tps,
    105,
    '420 output tokens over the 4s the two answers took'
  )
})

test('TPS sums every answer\'s window, so a tool gap is not model time', () => {
  const items: ThreadItem[] = [
    user('u1'),
    assistant('a1', 500),
    assistant('a2', 700)
  ]
  // Two answers generated for 1s each, with a 10s tool call between them.
  const metrics = sessionMetrics(items, undefined, {
    generationMs: 2_000,
    firstTokenAt: 10_000,
    lastTokenAt: 21_000
  })
  assert.equal(metrics.tps, 600)
})

test('TPS holds the completed average throughout the next streamed answer', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance')
  let monotonic = 1_500
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { now: () => monotonic }
  })
  try {
    const streaming = { ...assistant('a2', 0), streaming: true, usage: undefined }
    const items = [user('u1'), assistant('a1', 60), streaming]
    const run = {
      generationMs: 1_000,
      messageGenerationBaseMs: 1_000,
      messageGenerationStartedAt: 1_000
    }
    for (monotonic of [1_500, 2_000, 10_000]) {
      assert.equal(sessionMetrics(items, undefined, run).tps, 60,
        'an unfinished answer has no final token count, so it cannot move the average')
    }
    assert.equal(sessionMetrics(items, undefined, {
      ...run,
      generationMs: 1_500,
      messageGenerationStartedAt: undefined
    }).tps, 60, 'ending a thinking or text block must not count time before message usage arrives')

    assert.equal(sessionMetrics([user('u1'), assistant('a1', 60), assistant('a2', 120)], undefined, {
      ...run,
      generationMs: 2_000,
      messageGenerationStartedAt: undefined
    }).tps, 90, 'message completion publishes its tokens and matching duration together')
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'performance', descriptor)
  }
})

test('TPS waits for a complete sample even if the stream contains partial usage', () => {
  const items = [user('u1'), { ...assistant('a1', 120), streaming: true, durationMs: 400 }]
  assert.equal(sessionMetrics(items, undefined, {
    generationMs: 400,
    messageGenerationBaseMs: 0,
    firstTokenAt: 1_000,
    lastTokenAt: 1_400
  }).tps, null)
})

test('TPS uses the completed answer while live totals include a streaming answer', () => {
  const items = [
    user('u1'),
    { ...assistant('a1', 120), durationMs: 2_000 },
    { ...assistant('a2', 300), streaming: true, durationMs: 400 }
  ]
  const metrics = sessionMetrics(items, stats({
    tokens: { input: 100, output: 420, cacheRead: 0, cacheWrite: 0, total: 520 }
  }), {})
  assert.equal(metrics.outputTokens, 420)
  assert.equal(metrics.tps, 60)
})

test('TPS uses matching samples when session stats and the journal cover a larger history', () => {
  const items = [
    { ...user('visible'), timestamp: 4_000 },
    { ...assistant('visible-answer', 120), timestamp: 4_500, durationMs: 2_000 }
  ]
  const metrics = sessionMetrics(items, stats({
    userMessages: 2,
    assistantMessages: 2,
    tokens: { input: 100, output: 1120, cacheRead: 0, cacheWrite: 0, total: 1220 }
  }), {}, {
    modelDurationsMs: { 'assistant:1500:old': 10_000, 'assistant:4500:visible': 2_000 },
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: {}
  }, { historyTruncated: true })
  assert.equal(metrics.outputTokens, 1120)
  assert.equal(metrics.modelTimeMs, 12_000)
  assert.equal(metrics.tps, 60)
})

test('TPS ignores a model sample from a different assistant message', () => {
  const items = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('a1', 120), timestamp: 1_500 }
  ]
  const metrics = sessionMetrics(items, undefined, {}, {
    modelDurationsMs: { 'assistant:3500:another-branch': 2_000 },
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: {}
  })
  assert.equal(metrics.tps, null)
})

test('TPS leaves an ambiguous assistant timestamp unmeasured', () => {
  const answer = { ...assistant('a1', 120), timestamp: 1_500 }
  const items = [{ ...user('u1'), timestamp: 1_000 }, answer]
  const timing = {
    modelDurationsMs: { 'assistant:1500:recorded': 2_000 },
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: {}
  }
  assert.equal(sessionMetrics(items, undefined, {}, timing).tps, 60)
  assert.equal(sessionMetrics([...items, { ...answer, id: 'a2' }], undefined, {}, timing).tps, null)
  assert.equal(sessionMetrics(items, undefined, {}, {
    ...timing,
    modelDurationsMs: { ...timing.modelDurationsMs, 'assistant:1500:other-branch': 3_000 }
  }).tps, null)
})

test('TPS is restored from the saved generation window after reopening a session', () => {
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 2_000 },
    assistant('a1', 120)
  ]
  const metrics = sessionMetrics(items, undefined, {}, {
    modelDurationsMs: {},
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: { '2000': 2_000 }
  })
  assert.equal(metrics.tps, 60)
})

test('a legacy window does not divide another run\'s tokens', () => {
  // A goal's first round settled under the previous build (a v10 window and
  // no token count); the second run was stopped after answering. Pairing the
  // whole turn with round one's window reads 620 t/s; the per-answer fallback
  // reads (5000 + 1200) / 12 s.
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('round-one', 5_000), timestamp: 2_000, durationMs: 10_000, runId: 'run-a' },
    { ...assistant('stopped-run', 1_200), timestamp: 3_000, durationMs: 2_000, runId: 'run-b' },
    { ...user('u2'), timestamp: 4_000 }
  ]
  const timing = {
    modelDurationsMs: {},
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: { 'user:0:1000': 10_000 }
  }
  assert.equal(sessionMetrics(items, undefined, {}, timing).tps, 516.7)
})

test('TPS survives a long-session tail that restarts user ordinals at zero', () => {
  const items: ThreadItem[] = [
    { ...user('u43'), timestamp: 2_000 },
    assistant('a43', 120)
  ]
  const metrics = sessionMetrics(items, undefined, {}, {
    modelDurationsMs: {},
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: { 'user:42:2000': 2_000 }
  })
  assert.equal(metrics.tps, 60)
})

test('TPS does not reuse a sample when another user message shares its timestamp', () => {
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 2_000 },
    assistant('a1', 120),
    { ...user('u2'), timestamp: 2_000 },
    assistant('a2', 90)
  ]
  const metrics = sessionMetrics(items, undefined, {}, {
    modelDurationsMs: {},
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: { 'user:42:2000': 2_000 }
  })
  assert.equal(metrics.tps, null)
})

test('TPS divides only the answers whose windows the current run timed', () => {
  // A goal keeps working after an app restart, and the restarted run is a new
  // run with a new generation window while the transcript still holds every
  // answer from the same prompt. Dividing all of them by the new window is the
  // 1,449 tok/s reading this bug produced.
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('before-restart-a', 80_000), timestamp: 2_000 },
    { ...assistant('before-restart-b', 20_000), timestamp: 3_000 },
    { ...assistant('after-restart', 1_000), timestamp: 4_000, runId: 'run-new' }
  ]
  const metrics = sessionMetrics(items, undefined, {
    runId: 'run-new',
    generationMs: 2_000,
    settled: true
  })
  assert.equal(metrics.tps, 500, '1000 tokens of the restarted run over its own 2s, not 101000')

  // Without a run identity the transcript is a reopened conversation, and its
  // saved generation window was measured for the whole turn.
  assert.equal(
    sessionMetrics(items, undefined, {}, {
      modelDurationsMs: {},
      ttftDurationsMs: {},
      toolDurationsMs: {},
      runDurationsMs: {},
      generationWindowMs: {}
    }).tps,
    null
  )
})

test('a restarted run does not borrow the dead process\'s tokens for its own clock', () => {
  const streaming: AssistantItem = {
    ...assistant('after-restart', 0),
    streaming: true,
    usage: undefined,
    timestamp: 4_000,
    runId: 'run-new'
  }
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('before-restart', 50_000), timestamp: 2_000 },
    streaming
  ]
  const metrics = sessionMetrics(items, undefined, {
    runId: 'run-new',
    generationMs: 0,
    messageGenerationBaseMs: 0,
    messageGenerationStartedAt: 3_000
  })
  assert.equal(metrics.tps, null)
})

test('a live run this window met mid-flight does not pair the turn with a partial window', () => {
  // A renderer reload reattaches to the run Pi kept going: the transcript
  // holds every answer of the turn, the store holds no run id, and the window
  // it measured began at the reattach. Dividing 60,000 tokens by the first
  // 300 ms of that window read 180,820 tok/s on a real turn.
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('a1', 30_000), timestamp: 2_000 },
    { ...assistant('a2', 30_000), timestamp: 3_000 }
  ]
  const attached = {
    phase: 'tool_running' as const,
    settled: false,
    generationMs: 300,
    firstTokenAt: 600,
    lastTokenAt: 900
  }
  assert.equal(sessionMetrics(items, undefined, attached).tps, null)
  // Pi's per-answer durations are the honest reading that remains.
  const timed: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('a1', 30_000), timestamp: 2_000, durationMs: 10_000 },
    { ...assistant('a2', 30_000), timestamp: 3_000, durationMs: 10_000 }
  ]
  assert.equal(sessionMetrics(timed, undefined, attached).tps, 3000)
  // A reopened conversation (no live run) still reads its recorded pair: the
  // window there was measured for the whole turn.
  assert.equal(
    sessionMetrics(items, undefined, {}, {
      modelDurationsMs: {},
      ttftDurationsMs: {},
      toolDurationsMs: {},
      runDurationsMs: {},
      generationWindowMs: { 'user:0:1000': 2_000 },
      generationOutputTokens: { 'user:0:1000': 60_000 }
    }).tps,
    30_000
  )
})

test('a journal pair with no output does not suppress the turn\'s fallback', () => {
  // The settle of a run this window met mid-flight records no window; one
  // recorded before that guard could still carry the window with zero tokens.
  // It must not count as "paired" and silence the per-answer fallback.
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('a1', 100), timestamp: 2_000, durationMs: 2_000 },
    { ...user('u2'), timestamp: 3_000 },
    { ...assistant('a2', 200), timestamp: 4_000, durationMs: 4_000 },
    { ...user('u3'), timestamp: 5_000 }
  ]
  const timing = {
    modelDurationsMs: {},
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: { 'user:0:1000': 2_000 },
    generationOutputTokens: { 'user:0:1000': 0 }
  }
  // Turn one has no usable pair, so it reads its answer's own duration (50
  // tok/s) rather than contributing nothing; turn two is untimed.
  assert.equal(sessionMetrics(items, undefined, {}, timing).tps, 50)
})

test('reopened conversations do not infer TTFT from message timestamps', () => {
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('a1', 100), timestamp: 1_500, durationMs: 2_000 },
    { ...assistant('a2', 300), timestamp: 5_000, durationMs: 3_000 }
  ]
  const metrics = sessionMetrics(items, undefined, {})
  assert.equal(metrics.averageTtftMs, null, 'assistant timestamps are recorded before provider generation starts')
  assert.equal(metrics.ttftMs, null)
  assert.equal(metrics.tps, 80, '400 output tokens over two 2s/3s answer windows')
  assert.equal(metrics.modelTimeMs, 5_000, 'sum of both assistant generation durations')
})

test('a zero generation window does not hide TPS from answer durations', () => {
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('a1', 400), timestamp: 1_500, durationMs: 5_000 }
  ]
  const metrics = sessionMetrics(items, undefined, { generationMs: 0 })
  assert.equal(metrics.tps, 80, '400 output tokens over the 5s Pi recorded on the answer')
})

test('a later message without usage does not contribute its duration to TPS', () => {
  const bare: AssistantItem = {
    id: 'a-bare',
    kind: 'assistant',
    blocks: [{ type: 'text', text: 'done' }],
    streaming: false,
    timestamp: 3,
    order: 3,
    durationMs: 3_000
  }
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('a1', 120), timestamp: 1_500, durationMs: 2_000 },
    bare
  ]
  assert.equal(sessionMetrics(items, undefined, { generationMs: 0 }).tps, 60)
})

test('TPS averages the model samples when no generation window was closed', () => {
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('a1', 1000), timestamp: 1_500 },
    { ...user('u2'), timestamp: 5_000 },
    { ...assistant('a2', 120), timestamp: 6_000 }
  ]
  const metrics = sessionMetrics(items, undefined, { generationMs: 0 }, {
    modelDurationsMs: {
      'turn-old': 9_000,
      'assistant:1500:turn-old': 9_000,
      'turn-new': 2_000,
      'assistant:6000:turn-new': 2_000
    },
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: {}
  })
  assert.equal(metrics.tps, 101.8, '1120 output tokens over the 11s both answers took')
})

test('reopened conversations leave TPS unmeasured when assistant durations are missing', () => {
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('a1', 100), timestamp: 1_500 },
    { ...assistant('a2', 300), timestamp: 20_000 }
  ]
  const metrics = sessionMetrics(items, undefined, {})
  assert.equal(metrics.tps, null, 'message timestamps span tool time and cannot prove generation speed')
})

test('TPS is the answer\'s own window, not the wait in front of it', () => {
  // One answer that Pi timed at 5s end to end — the queue, the prefill and the
  // wait for the first token are inside that number — but which streamed its
  // 200 tokens in 1s once the first one arrived.
  const items: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000 },
    { ...assistant('a1', 200), timestamp: 1_500, durationMs: 5_000 }
  ]
  assert.equal(
    sessionMetrics(items, undefined, { generationMs: 1_000 }).tps,
    200,
    'the reading divides by the stream window, not by the request it waited in'
  )
  // Dividing by Pi's end-to-end duration instead reads 40 t/s. That is the
  // number that made an agentic session look three times slower than the same
  // model run natively: most of its answers are short tool calls, so the wait
  // in front of each one dominated the average.
  assert.equal(
    sessionMetrics(items, undefined, {}).tps,
    40,
    'a transcript with no window on record still falls back to Pi\'s duration'
  )
})

test('incremental summarizeItems and cached timing aggregates match cold calculation across live updates and new turns', () => {
  const base: ThreadItem[] = [
    { ...user('u1'), timestamp: 1_000, order: 1 },
    {
      id: 't1',
      kind: 'tool',
      toolCallId: 'c1',
      toolName: 'bash',
      args: { command: 'echo 1' },
      status: 'ok',
      durationMs: 250,
      timestamp: 1_100,
      order: 2
    },
    { ...assistant('a1', 300), timestamp: 1_500, order: 3, durationMs: 1_000, runId: 'r1' },
    { ...user('u2'), timestamp: 5_000, order: 4 },
    { ...assistant('a2', 400), timestamp: 5_500, order: 5, durationMs: 2_000, runId: 'r2' }
  ]
  const timing = {
    modelDurationsMs: { 'assistant:1500:0': 1_000, 'assistant:5500:0': 2_000 },
    ttftDurationsMs: { r1: 120, r2: 180 },
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: { 'user:0:1000:r1': 500, 'user:1:5000:r2': 1_000 },
    generationOutputTokens: { 'user:0:1000:r1': 300, 'user:1:5000:r2': 400 }
  }
  const ctx = { sessionKey: 'inc-metrics', runId: 'r3', turnId: 'turn-3' }
  const run3 = { runId: 'r3', settled: false, generationMs: 500, ttftMs: 210 }

  // Warm cache on base
  assert.deepEqual(
    sessionMetrics(base, undefined, { settled: true }, timing),
    sessionMetrics(base.slice(), undefined, { settled: true }, structuredClone(timing))
  )

  // Append a new live turn via reducer snapshot links
  const step1 = applyEventBatch(base, [
    { event: { type: 'message_start', message: { role: 'user', content: 'turn 3', timestamp: 9_000 } }, context: ctx },
    { event: { type: 'tool_execution_start', toolCallId: 'c3', toolName: 'bash', args: { command: 'npm test' } }, context: ctx }
  ])
  assert.deepEqual(
    sessionMetrics(step1, undefined, run3, timing),
    sessionMetrics(step1.slice(), undefined, run3, structuredClone(timing))
  )

  // Stream partial progress + complete tool + complete assistant in turn 3
  const step2 = applyEventBatch(step1, [
    {
      event: {
        type: 'tool_execution_update',
        toolCallId: 'c3',
        toolName: 'bash',
        partialResult: { content: [{ type: 'text', text: 'running...' }] }
      },
      context: ctx
    }
  ])
  const step3 = applyEventBatch(step2, [
    {
      event: {
        type: 'tool_execution_end',
        toolCallId: 'c3',
        toolName: 'bash',
        result: { content: [{ type: 'text', text: 'ok' }] },
        isError: false
      },
      context: ctx
    },
    {
      event: {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'All good.' }],
          usage: { input: 500, output: 200, cacheRead: 100, cacheWrite: 0, totalTokens: 800 },
          timestamp: 9_500
        }
      },
      context: ctx
    }
  ])
  assert.deepEqual(
    sessionMetrics(step3, undefined, run3, timing),
    sessionMetrics(step3.slice(), undefined, run3, structuredClone(timing))
  )

  // Collision check: a prompt in the tail reusing an earlier turn timestamp
  // must invalidate the completed-turn speed cache and match cold output.
  const collided = applyEventBatch(step3, [
    {
      event: { type: 'message_start', message: { role: 'user', content: 'steer', timestamp: 1_000 } },
      context: ctx
    }
  ])
  assert.deepEqual(
    sessionMetrics(collided, undefined, run3, timing),
    sessionMetrics(collided.slice(), undefined, run3, structuredClone(timing))
  )

  // Regression: when an optimistic pending prompt at `prefix.endIndex` is
  // promoted to `steering: true`, the prefix before it must NOT be reused
  // (its previous turn was not closed by a steering interjection).
  const withPending: ThreadItem[] = [
    { ...user('u0'), timestamp: 1_000, order: 1 },
    { ...assistant('a0', 200), timestamp: 1_500, order: 2, durationMs: 500, runId: 'r0' },
    { ...user('pending-steer'), text: 'wait, check X too', timestamp: 2_000, order: 3, pending: true }
  ]
  // Warm digest with `prefixBeforeLastUser` anchored at index 2 (`pending-steer`).
  assert.deepEqual(
    sessionMetrics(withPending, undefined, { runId: 'r0', settled: false }),
    sessionMetrics(withPending.slice(), undefined, { runId: 'r0', settled: false })
  )
  const promotedToSteering = applyEventBatch(withPending, [
    {
      event: {
        type: 'message_start',
        message: { role: 'user', content: 'wait, check X too', timestamp: 2_000, steering: true }
      },
      context: { sessionKey: 'inc-metrics', runId: 'r0', turnId: 'turn-0' }
    }
  ])
  assert.deepEqual(
    sessionMetrics(promotedToSteering, undefined, { runId: 'r0', settled: false }),
    sessionMetrics(promotedToSteering.slice(), undefined, { runId: 'r0', settled: false })
  )
})

test('real upstream pi-ai toolcall_start does not double UsageBar stepCount', () => {
  resetStreamState()
  const ctx = { sessionKey: 'metrics-real-pi-ai', runId: 'run-1', turnId: 'turn-1' }
  const partial = {
    role: 'assistant' as const,
    content: [{ type: 'toolCall' as const, id: 'toolu_metric_1', name: 'bash', arguments: {} }],
    timestamp: 2
  }
  const items = applyEvents(
    [],
    [
      { type: 'message_start', message: { role: 'user', content: 'run tests', timestamp: 1 } },
      { type: 'message_end', message: { role: 'user', content: 'run tests', timestamp: 1 } },
      { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 2 } },
      {
        type: 'message_update',
        assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial }
      },
      {
        type: 'message_update',
        assistantMessageEvent: {
          type: 'toolcall_end',
          contentIndex: 0,
          toolCall: { type: 'toolCall', id: 'toolu_metric_1', name: 'bash', arguments: { command: 'npm test' } },
          partial
        }
      },
      { type: 'tool_execution_start', toolCallId: 'toolu_metric_1', toolName: 'bash', args: { command: 'npm test' } },
      {
        type: 'tool_execution_end',
        toolCallId: 'toolu_metric_1',
        toolName: 'bash',
        args: { command: 'npm test' },
        result: { content: [{ type: 'text', text: 'ok' }] },
        isError: false,
        durationMs: 40
      },
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'toolu_metric_1', name: 'bash', arguments: { command: 'npm test' } }],
          timestamp: 3
        }
      }
    ],
    ctx
  )

  const metrics = sessionMetrics(items, undefined, { settled: true })
  assert.equal(metrics.stepCount, 1, 'live stepCount must count one real tool call, not a ghost + real pair')
  resetStreamState()
})

test('sessionMetrics reuses unchanged tail digest across streaming text and running tool output deltas identically to cold scan', () => {
  const base: ThreadItem[] = [
    { id: 'u1', kind: 'user', text: 'turn 1', timestamp: 1000, order: 1 },
    {
      id: 'a1',
      kind: 'assistant',
      blocks: [{ type: 'text', text: 'reply 1' }],
      streaming: false,
      timestamp: 1100,
      order: 2,
      usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 0, totalTokens: 170 }
    },
    { id: 'u2', kind: 'user', text: 'turn 2', timestamp: 2000, order: 3 },
    {
      id: 'a2',
      kind: 'assistant',
      blocks: [{ type: 'text', text: 'step 1' }],
      streaming: false,
      timestamp: 2100,
      order: 4,
      usage: { input: 200, output: 40, cacheRead: 30, cacheWrite: 0, totalTokens: 270 }
    }
  ]
  const timing = {
    modelDurationsMs: { 'assistant:1100': 1000, 'assistant:2100': 800 },
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: {},
    generationOutputTokens: {}
  }
  const run = { settled: true }
  // Prime cache on base
  sessionMetrics(base, undefined, run, timing)

  let live = applyStreamEvent(base, {
    type: 'message.started',
    threadId: 'th-sm',
    runId: 'r-sm',
    turnId: 't-sm',
    messageId: 'm-live',
    message: { role: 'assistant', timestamp: 2200 }
  })
  sessionMetrics(live, undefined, run, timing)

  for (let i = 0; i < 5; i += 1) {
    live = applyStreamEvent(live, {
      type: 'message.delta',
      threadId: 'th-sm',
      runId: 'r-sm',
      turnId: 't-sm',
      messageId: 'm-live',
      contentIndex: 0,
      blockType: 'text',
      delta: 'chunk-' + i + ' '
    })
    assert.deepEqual(
      sessionMetrics(live, undefined, run, timing),
      sessionMetrics([...live], undefined, run, timing)
    )
  }

  live = applyStreamEvent(live, {
    type: 'tool.started',
    threadId: 'th-sm',
    runId: 'r-sm',
    turnId: 't-sm',
    toolCallId: 'tc-live',
    toolName: 'bash',
    args: { command: 'echo hi' },
    timestamp: 2300
  })
  sessionMetrics(live, undefined, run, timing)

  for (let i = 0; i < 5; i += 1) {
    live = applyStreamEvent(live, {
      type: 'tool.output.delta',
      threadId: 'th-sm',
      runId: 'r-sm',
      turnId: 't-sm',
      toolCallId: 'tc-live',
      toolName: 'bash',
      output: 'line ' + i + '\n'
    })
    assert.deepEqual(
      sessionMetrics(live, undefined, run, timing),
      sessionMetrics([...live], undefined, run, timing)
    )
  }

  // Transition to terminal tool status must invalidate unchanged-tail reuse
  live = applyStreamEvent(live, {
    type: 'tool.finished',
    threadId: 'th-sm',
    runId: 'r-sm',
    turnId: 't-sm',
    toolCallId: 'tc-live',
    toolName: 'bash',
    output: 'done',
    isError: false,
    durationMs: 75
  })
  const afterFinish = sessionMetrics(live, undefined, run, timing)
  assert.deepEqual(afterFinish, sessionMetrics([...live], undefined, run, timing))
  assert.equal(afterFinish.toolTimeMs, 75)
})
