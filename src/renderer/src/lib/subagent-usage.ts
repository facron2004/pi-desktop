import { unknownCacheInput } from '../../../shared/cache-usage'
import type { ThreadItem } from './thread'
import { subagentCallOf, type SubagentCall } from './subagents'

/**
 * The tokens and cost the subagents of one conversation reported.
 *
 * A child runs as its own Pi process, so its usage never appears in the
 * parent's `get_session_stats` or in the parent transcript's usage. The reader
 * still asks one question — "what did this conversation cost?" — so the
 * conversation's usage card folds every kind of child token into the matching
 * parent row (`sessionMetrics` does the addition) and prints one total. The
 * split by kind is kept here so that fold stays exact instead of pouring a
 * single opaque number into the input row.
 *
 * The cost only counts what a child reported; a child that reported none leaves
 * the sum unchanged rather than guessing a price.
 */
export interface SubagentUsage {
  /** Sum of input + output + cache read + cache write across every task. */
  tokens: number
  input: number
  output: number
  unknownCacheInput?: number
  cacheRead: number
  cacheWrite: number
  /** Sum of the costs tasks reported, or undefined when none reported one. */
  cost?: number
  /** Tasks that took part in the reading. */
  tasks: number
  /** Tasks that reported a terminal state. */
  settled: number
}

/** A task status that means the child stopped reporting progress. */
const SETTLED: ReadonlySet<string> = new Set(['completed', 'failed', 'aborted', 'timed_out'])

export function createSubagentUsage(): SubagentUsage {
  return { tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tasks: 0, settled: 0 }
}

export function accumulateSubagentCall(usage: SubagentUsage, call: SubagentCall): void {
  for (const task of call.tasks) {
    usage.tasks += 1
    usage.tokens += task.tokens ?? 0
    if (task.tokenUsage) {
      const unknown = unknownCacheInput(task.model, task.tokenUsage)
      if (unknown) usage.unknownCacheInput = (usage.unknownCacheInput ?? 0) + unknown
      usage.input += task.tokenUsage.input
      usage.output += task.tokenUsage.output
      usage.cacheRead += task.tokenUsage.cacheRead
      usage.cacheWrite += task.tokenUsage.cacheWrite
    }
    // `subagentCalls` only sets a cost when the child reported a number;
    // a non-finite report is not a cost and must not poison the sum.
    if (typeof task.cost === 'number' && Number.isFinite(task.cost)) {
      usage.cost = (usage.cost ?? 0) + task.cost
    }
    if (SETTLED.has(task.status)) usage.settled += 1
  }
}

/**
 * Derive the subagent usage from the tool nodes, through the same projection
 * the tree and the rail use. No second parser: `subagentCalls` already reads
 * `details.results[].usage` and applies the token arithmetic.
 */
export function subagentUsage(items: readonly ThreadItem[]): SubagentUsage {
  const usage = createSubagentUsage()

  for (const item of items) {
    if (item.kind !== 'tool' || item.toolName !== 'subagent') continue
    accumulateSubagentCall(usage, subagentCallOf(item))
  }

  return usage
}
