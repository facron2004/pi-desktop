import test from 'node:test'
import assert from 'node:assert/strict'
import {
  itemsFromMessages,
  type AssistantItem,
  type ToolItem
} from '../src/renderer/src/lib/thread'
import { subagentUsage } from '../src/renderer/src/lib/subagent-usage'
import { sessionMetrics } from '../src/renderer/src/lib/session-metrics'

function tool(patch: Partial<ToolItem> = {}): ToolItem {
  return {
    id: 'node',
    kind: 'tool',
    toolCallId: 'batch',
    toolName: 'subagent',
    args: { tasks: [{ task: 'Inspect' }] },
    status: 'ok',
    timestamp: 1,
    order: 1,
    ...patch
  }
}

function assistant(): AssistantItem {
  return {
    id: 'assistant',
    kind: 'assistant',
    blocks: [{ type: 'text', text: 'Done' }],
    usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0, totalTokens: 130 },
    streaming: false,
    timestamp: 2,
    order: 2
  }
}

test('one subagent call sums the usage of its single task', () => {
  const usage = subagentUsage([tool({
    args: { task: 'Inspect' },
    details: {
      results: [{
        task: 'Inspect',
        status: 'completed',
        usage: { input: 120, output: 30, cacheRead: 40, cacheWrite: 10, cost: 0.0123 }
      }]
    }
  })])
  assert.equal(usage.tokens, 200)
  // The split by kind is what lets the conversation's usage card fold a child
  // into its own rows instead of printing a second, unaddable total.
  assert.equal(usage.input, 120)
  assert.equal(usage.output, 30)
  assert.equal(usage.cacheRead, 40)
  assert.equal(usage.cacheWrite, 10)
  assert.equal(usage.cost, 0.0123)
  assert.equal(usage.tasks, 1)
  assert.equal(usage.settled, 1)
})

test('a batch adds every task, and only terminal states count as settled', () => {
  const usage = subagentUsage([tool({
    status: 'running',
    args: { tasks: [{ task: 'A' }, { task: 'B' }, { task: 'C' }, { task: 'D' }] },
    details: {
      results: [
        {
          task: 'A',
          status: 'completed',
          usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: 0.25 }
        },
        { task: 'B', status: 'failed', usage: { input: 20, output: 10 } },
        { task: 'C', status: 'timed_out', usage: { input: 4, output: 1 } },
        // Still running: its tokens count, but it has not settled.
        { task: 'D', status: 'running' }
      ]
    }
  })])
  assert.equal(usage.tokens, 18 + 30 + 5)
  assert.equal(usage.cost, 0.25)
  assert.equal(usage.tasks, 4)
  assert.equal(usage.settled, 3)
})

test('a conversation without subagents reports zeros and no cost', () => {
  const empty = subagentUsage([])
  assert.equal(empty.tokens, 0)
  assert.equal(empty.cost, undefined)
  assert.equal(empty.tasks, 0)
  assert.equal(empty.settled, 0)
  assert.deepEqual(subagentUsage([tool({ toolName: 'read', details: { results: [] } })]), empty)
})

test('a replayed session reports the usage its tool result recorded', () => {
  const items = itemsFromMessages([
    {
      role: 'assistant',
      timestamp: 1,
      content: [{
        type: 'toolCall',
        id: 'batch',
        name: 'subagent',
        arguments: { tasks: [{ task: 'Inspect' }] }
      }]
    },
    {
      role: 'toolResult',
      timestamp: 2,
      toolCallId: 'batch',
      toolName: 'subagent',
      isError: false,
      content: [],
      details: {
        results: [{
          task: 'Inspect',
          status: 'completed',
          usage: { input: 7, output: 3, cacheRead: 1, cacheWrite: 1, cost: 0.5 }
        }]
      }
    }
  ])
  const usage = subagentUsage(items)
  assert.equal(usage.tokens, 12)
  assert.equal(usage.cost, 0.5)
  assert.equal(usage.tasks, 1)
  assert.equal(usage.settled, 1)
})

test('subagent tokens are folded into the conversation totals and its cache rate', () => {
  const metrics = sessionMetrics(
    [assistant(), tool({ order: 3, timestamp: 3, details: {
      results: [{
        task: 'Inspect',
        status: 'completed',
        usage: { input: 120, output: 80, cacheRead: 40, cacheWrite: 10, cost: 0.0123 }
      }]
    } })],
    undefined,
    {}
  )
  // Parent: 100 in / 20 out / 10 cache read / 0 cache write.
  // Child:  120 in / 80 out / 40 cache read / 10 cache write.
  // The card prints one usage figure, so every kind lands in its own row and the
  // rate is measured over the combined prompt: 50 / (50 + 220 + 10).
  assert.equal(metrics.totalTokens, 380)
  assert.equal(metrics.inputTokens, 220)
  assert.equal(metrics.outputTokens, 100)
  assert.equal(metrics.cacheReadTokens, 50)
  assert.equal(metrics.cacheWriteTokens, 10)
  assert.equal(metrics.cacheHitPercent, 17.9)
  // The split stays available: the rail and the tooltip say how much came from
  // children even though the card no longer gives it a row.
  assert.equal(metrics.subagentTokens, 250)
  assert.equal(metrics.subagentCost, 0.0123)
  assert.equal(metrics.subagentTaskCount, 1)
})

test('swarm rosters fold every worker once, at its newest cumulative reading', () => {
  const roster = (workers: unknown[]) => ({ workers })
  const usage = subagentUsage([
    tool({
      id: 'first',
      toolCallId: 'first',
      toolName: 'swarm_task',
      timestamp: 3,
      order: 3,
      details: roster([
        {
          name: 'alpha',
          uid: 'alpha:1:1',
          model: 'test/model',
          tokens: 100,
          cost: 0.1,
          usage: { input: 60, output: 20, cacheRead: 15, cacheWrite: 5, cost: 0.1 }
        },
        {
          name: 'beta',
          uid: 'beta:2:1',
          model: 'test/model',
          tokens: 40,
          cost: 0.04,
          usage: { input: 20, output: 10, cacheRead: 8, cacheWrite: 2, cost: 0.04 }
        }
      ])
    }),
    tool({
      id: 'second',
      toolCallId: 'second',
      toolName: 'swarm_collect',
      timestamp: 4,
      order: 4,
      details: roster([{
        name: 'alpha',
        uid: 'alpha:1:1',
        model: 'test/model',
        tokens: 250,
        cost: 0.25,
        usage: { input: 150, output: 50, cacheRead: 35, cacheWrite: 15, cost: 0.25 }
      }])
    })
  ])
  // The second snapshot reports the same worker's cumulative usage. Adding both
  // snapshots would count alpha's first 100 tokens twice.
  assert.equal(usage.tokens, 290)
  assert.equal(usage.input, 170)
  assert.equal(usage.output, 60)
  assert.equal(usage.cacheRead, 43)
  assert.equal(usage.cacheWrite, 17)
  assert.equal(usage.cost, 0.29)
  assert.equal(usage.tasks, 2)
})

test('a disbanded worker counts through the retired roster its last call carries', () => {
  const identity = { name: 'alpha', uid: 'alpha:1:1', model: 'test/model' }
  const usage = subagentUsage([
    // A background dispatch snapshots the roster before the work; its reading
    // is zero tokens.
    tool({
      id: 'dispatch',
      toolCallId: 'dispatch',
      toolName: 'swarm_task',
      timestamp: 3,
      order: 3,
      details: { workers: [{ ...identity, tokens: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } }] }
    }),
    // The disband result carries the final reading as `retired`. Without it the
    // worker's spend would never reach the transcript again.
    tool({
      id: 'end',
      toolCallId: 'end',
      toolName: 'swarm_disband',
      timestamp: 4,
      order: 4,
      details: { workers: [], retired: [{ ...identity, tokens: 250, cost: 0.25,
        usage: { input: 150, output: 50, cacheRead: 35, cacheWrite: 15, cost: 0.25 } }] }
    })
  ])
  assert.equal(usage.tokens, 250)
  assert.equal(usage.input, 150)
  assert.equal(usage.output, 50)
  assert.equal(usage.cacheRead, 35)
  assert.equal(usage.cacheWrite, 15)
  assert.equal(usage.cost, 0.25)
  assert.equal(usage.tasks, 1)
})

test('a worker that reported no cost leaves the cost unset', () => {
  const usage = subagentUsage([
    tool({
      toolName: 'swarm_spawn',
      details: { workers: [{ name: 'alpha', uid: 'alpha:1:1', tokens: 0, cost: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } }] }
    })
  ])
  // The extension's accumulator starts at 0, so a zero is "nothing reported",
  // not a free turn, and the sum keeps its "undefined when none reported one".
  assert.equal(usage.cost, undefined)
})

test('a recreated worker with the same name is another worker, not a newer reading', () => {
  const items = [
    tool({
      id: 'old',
      toolCallId: 'old',
      toolName: 'swarm_task',
      details: {
        workers: [{
          name: 'alpha',
          uid: 'alpha:1:1',
          tokens: 100,
          usage: { input: 80, output: 10, cacheRead: 5, cacheWrite: 5 }
        }]
      }
    }),
    tool({
      id: 'new',
      toolCallId: 'new',
      toolName: 'swarm_spawn',
      details: {
        workers: [{
          name: 'alpha',
          uid: 'alpha:2:2',
          tokens: 30,
          usage: { input: 20, output: 5, cacheRead: 3, cacheWrite: 2 }
        }]
      }
    })
  ]
  const usage = subagentUsage(items)
  // A recreated instance starts at zero; its 30 tokens are new work even
  // though the name and the earlier reading are larger.
  assert.equal(usage.tokens, 130)
  assert.equal(usage.tasks, 2)
})

test('a roster written before the split still counts its total', () => {
  const usage = subagentUsage([
    tool({
      id: 'legacy',
      toolCallId: 'legacy',
      toolName: 'swarm_status',
      details: { workers: [{ name: 'alpha', tokens: 180, cost: 0.2 }] }
    })
  ])
  assert.equal(usage.tokens, 180)
  // The split cannot be reconstructed, so it must not be invented; the total
  // still reaches the conversation's usage figure.
  assert.equal(usage.input, 0)
  assert.equal(usage.output, 0)
  assert.equal(usage.cost, 0.2)
  assert.equal(usage.tasks, 1)
})

test('swarm worker tokens are folded into the conversation totals and cache rate', () => {
  const metrics = sessionMetrics(
    [
      assistant(),
      tool({
        id: 'swarm',
        toolCallId: 'swarm',
        toolName: 'swarm_task',
        order: 3,
        timestamp: 3,
        details: {
          workers: [{
            name: 'alpha',
            uid: 'alpha:1:1',
            model: 'test/model',
            tokens: 250,
            cost: 0.0123,
            usage: { input: 120, output: 80, cacheRead: 40, cacheWrite: 10, cost: 0.0123 }
          }]
        }
      })
    ],
    undefined,
    {}
  )
  // Parent 130 + worker 250, through the same rows a subagent uses.
  assert.equal(metrics.totalTokens, 380)
  assert.equal(metrics.inputTokens, 220)
  assert.equal(metrics.outputTokens, 100)
  assert.equal(metrics.cacheReadTokens, 50)
  assert.equal(metrics.cacheWriteTokens, 10)
  assert.equal(metrics.cacheHitPercent, 17.9)
  assert.equal(metrics.subagentTokens, 250)
  assert.equal(metrics.subagentCost, 0.0123)
  assert.equal(metrics.subagentTaskCount, 1)
})

test('a conversation without subagents keeps its totals untouched', () => {
  const metrics = sessionMetrics([assistant()], undefined, {})
  assert.equal(metrics.totalTokens, 130)
  assert.equal(metrics.cacheHitPercent, 9.1)
  assert.equal(metrics.subagentTokens, 0)
  assert.equal(metrics.subagentTaskCount, 0)
})
