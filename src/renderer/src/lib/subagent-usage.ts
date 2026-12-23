import { unknownCacheInput } from '../../../shared/cache-usage'
import type { ThreadItem } from './thread'
import { subagentCallOf, type SubagentCall } from './subagents'

/**
 * The tokens and cost the children of one conversation reported.
 *
 * A child runs as its own Pi process, so its usage never appears in the
 * parent's `get_session_stats` or in the parent transcript's usage. The reader
 * still asks one question — "what did this conversation cost?" — so the
 * conversation's usage card folds every kind of child token into the matching
 * parent row (`sessionMetrics` does the addition) and prints one total. The
 * split by kind is kept here so that fold stays exact instead of pouring a
 * single opaque number into the input row.
 *
 * Two child shapes report through two different records:
 *
 * - a `subagent` call reports one usage object per task, additive across calls;
 * - a Swarm worker is a long-lived process whose roster snapshot carries its
 *   **cumulative** usage, so every snapshot of one worker is another reading of
 *   the same tokens and the newest (largest) one wins. Summing snapshots would
 *   multiply a running team's consumption by the number of tool results.
 *
 * The cost only counts what a child reported; a child that reported none leaves
 * the sum unchanged rather than guessing a price.
 */
export interface SubagentUsage {
  /** Sum of input + output + cache read + cache write across every child. */
  tokens: number
  input: number
  output: number
  unknownCacheInput?: number
  cacheRead: number
  cacheWrite: number
  /** Sum of the costs children reported, or undefined when none reported one. */
  cost?: number
  /** Subagent tasks plus Swarm workers that took part in the reading. */
  tasks: number
  /** Subagent tasks that reported a terminal state. */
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

/** One Swarm worker's cumulative usage, as its newest roster reported it. */
interface SwarmWorkerReading {
  tokens: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cost?: number
  model?: string
  /** The roster carried the split; an older snapshot carries only `tokens`. */
  split: boolean
}

/**
 * What one pass over a conversation's items accumulates.
 *
 * `summarizeItems` builds this while it walks the transcript anyway, and
 * `subagentUsage` uses it for a standalone reading. Both doors read one
 * implementation so a Swarm worker cannot be counted by one and missed by the
 * other.
 */
export interface DelegationUsageScan {
  usage: SubagentUsage
  /** Highest cumulative reading per worker instance. */
  workers: Map<string, SwarmWorkerReading>
}

export function createDelegationUsageScan(): DelegationUsageScan {
  return { usage: createSubagentUsage(), workers: new Map() }
}

export function accumulateDelegationUsage(scan: DelegationUsageScan, item: ThreadItem): void {
  if (item.kind !== 'tool') return
  if (item.toolName === 'subagent') {
    accumulateSubagentCall(scan.usage, subagentCallOf(item))
    return
  }
  if (!item.toolName.startsWith('swarm_')) return
  accumulateSwarmRoster(scan, item.details)
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function accumulateSwarmRoster(scan: DelegationUsageScan, details: unknown): void {
  const source = record(details)
  // `workers` is the team as the call found it; `retired` is the final reading
  // of workers a disband (or a team end) removed, which is the only roster
  // that ever carries a background dispatch's spend.
  accumulateWorkerList(scan, source.workers)
  accumulateWorkerList(scan, source.retired)
}

function accumulateWorkerList(scan: DelegationUsageScan, roster: unknown): void {
  if (!Array.isArray(roster)) return
  for (const value of roster) {
    const worker = record(value)
    const name = text(worker.name)
    if (!name) continue
    // A worker's name is reused across teams, and a recreated worker starts
    // its usage at zero; the uid keeps those two instances apart. Snapshots
    // written before the uid existed fall back to the name.
    const key = text(worker.uid) ?? name
    const split = record(worker.usage)
    const input = finite(split.input) ?? 0
    const output = finite(split.output) ?? 0
    const cacheRead = finite(split.cacheRead) ?? 0
    const cacheWrite = finite(split.cacheWrite) ?? 0
    const hasSplit = finite(split.input) !== undefined ||
      finite(split.output) !== undefined ||
      finite(split.cacheRead) !== undefined ||
      finite(split.cacheWrite) !== undefined
    const reading: SwarmWorkerReading = {
      tokens: hasSplit ? input + output + cacheRead + cacheWrite : finite(worker.tokens) ?? 0,
      input,
      output,
      cacheRead,
      cacheWrite,
      // The extension's cost accumulator starts at 0, so a zero here means no
      // child reported a price — the contract's "none reported" — not a free turn.
      cost: finite(worker.cost) || finite(split.cost) || undefined,
      model: text(worker.model),
      split: hasSplit
    }
    const current = scan.workers.get(key)
    // A roster is cumulative, so a smaller reading is an older snapshot that
    // arrived later in the transcript, not more work to add. An equal reading
    // still upgrades a scalar one that had no split.
    if (
      !current ||
      reading.tokens > current.tokens ||
      (reading.tokens === current.tokens && reading.split && !current.split)
    ) {
      scan.workers.set(key, { ...reading, model: reading.model ?? current?.model })
    }
  }
}

/** Add every Swarm worker's newest reading to the accumulated child usage. */
export function finishDelegationUsage(scan: DelegationUsageScan): SubagentUsage {
  const usage = scan.usage
  for (const worker of scan.workers.values()) {
    usage.tasks += 1
    usage.tokens += worker.tokens
    if (worker.split) {
      usage.input += worker.input
      usage.output += worker.output
      usage.cacheRead += worker.cacheRead
      usage.cacheWrite += worker.cacheWrite
      const unknown = unknownCacheInput(worker.model, {
        input: worker.input,
        cacheRead: worker.cacheRead,
        cacheWrite: worker.cacheWrite
      })
      if (unknown) usage.unknownCacheInput = (usage.unknownCacheInput ?? 0) + unknown
    }
    if (worker.cost !== undefined) usage.cost = (usage.cost ?? 0) + worker.cost
  }
  return usage
}

/**
 * Derive child usage from the tool nodes, through the same projections the
 * tree, the rail and the Swarm page use. No second parser: `subagentCallOf`
 * already reads `details.results[].usage`, and the Swarm roster is the
 * extension's own cumulative reading.
 */
export function subagentUsage(items: readonly ThreadItem[]): SubagentUsage {
  const scan = createDelegationUsageScan()
  for (const item of items) accumulateDelegationUsage(scan, item)
  return finishDelegationUsage(scan)
}
