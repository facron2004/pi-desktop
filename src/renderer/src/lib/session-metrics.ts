import { unknownCacheInput } from '../../../shared/cache-usage'
import type { SessionStats } from '@shared/types'
import { previousThreadSnapshot, type ThreadItem } from './thread'
import {
  accumulateDelegationUsage,
  createDelegationUsageScan,
  finishDelegationUsage,
  type DelegationUsageScan,
  type SubagentUsage
} from './subagent-usage'
import {
  monotonicNow,
  type SessionTimingRecord,
  timingFieldRevision,
  userGenerationRuns
} from './session-timing'

/**
 * The numbers shown under the composer after a run.
 *
 * Token totals and the cache hit rate are projections of the transcript and
 * Pi's `get_session_stats`. Turn/step counts and complete tool durations come
 * come from session items, supplemented with client-observed timing samples
 * stored per session in `session-timing.ts`. This is the only place that
 * derives the displayed metrics from those sources.
 */
export interface RunTiming {
  startedAt?: number
  startedMonotonicAt?: number
  /** Pi-observed run start to the first nonempty text delta. */
  ttftMs?: number
  firstTokenAt?: number
  lastTokenAt?: number
  /**
   * Summed completed generation blocks in this run.
   *
   * A run that calls tools writes several answers; the wall clock between
   * them is tool time, not model time.
   */
  generationMs?: number
  /** Generation time before the current assistant message began. */
  messageGenerationBaseMs?: number
  /** Monotonic start of the answer currently being generated. */
  messageGenerationStartedAt?: number
  modelTurnStartedAt?: number
  runId?: string
  turnId?: string
  settled?: boolean
}

export interface SessionMetrics {
  /** Tokens used by the conversation so far. */
  totalTokens: number
  inputTokens: number
  outputTokens: number
  unknownCacheInput?: number
  cacheReadTokens: number
  cacheWriteTokens: number
  turnCount: number
  stepCount: number
  /** Sum of tool durations available in the transcript or local timing record. */
  toolTimeMs: number | null
  timedToolCalls: number
  /** Average of recorded runs and the current run sample, or null. */
  averageTtftMs: number | null
  /** Sum of recorded model response timings for the session. */
  modelTimeMs: number | null
  /** Cache reads as a share of all prompt tokens, or null when unknown. */
  cacheHitPercent: number | null
  contextTokens: number | null
  contextWindow: number | null
  contextPercent: number | null
  /**
   * The conversation's average output speed.
   *
   * Every completed turn's tokens over the generation time measured for that
   * turn, summed across the conversation — not the newest turn's own rate.
   * A turn's time is the decode windows this app timed (one per run under the
   * prompt); a turn it never timed falls back to the durations Pi recorded on
   * its answers.
   */
  tps: number | null
  /** Pi's run-start to first-text timing sample. */
  ttftMs: number | null
  /**
   * Tokens the subagents reported.
   *
   * They are already part of the totals above: a child is a separate Pi
   * process, but its consumption is the same budget the reader is asking about,
   * so the card prints one figure and this field only says how much of it came
   * from children (the task rail shows the same split per task).
   */
  subagentTokens: number
  /** Summed subagent cost, or null when no task reported one. */
  subagentCost: number | null
  /** Tasks that contributed to the subagent reading. */
  subagentTaskCount: number
}

function round(value: number, digits = 1): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function validNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * Output produced by the answers of one run, after the latest prompt.
 *
 * `lastTurnOutput` spans everything since the last user message, and a run can
 * begin in the middle of that span: the app restarting while a goal keeps
 * working reopens the conversation at the same prompt, so the older answers are
 * in the transcript while the restarted run's `generationMs` only covers its
 * own. Dividing that total by the new windows reported a speed several times
 * the model's (1,449 tok/s on a real goal). The numerator must cover exactly
 * the answers whose windows the denominator sums.
 *
 * A steer keeps the run id and resets the windows at the new prompt, which is
 * why the scan stops at the latest user item as well.
 */
export function runOutputSince(
  items: readonly ThreadItem[],
  afterIndex: number,
  runId: string
): number {
  let output = 0
  for (let index = items.length - 1; index > afterIndex; index -= 1) {
    const item = items[index]
    if (item.kind !== 'assistant' || item.streaming || item.runId !== runId) continue
    output += validNonNegative(item.usage?.output) ?? 0
  }
  return output
}

/**
 * One prompt's answered output, for the conversation-wide speed reading.
 *
 * `output` is the turn's completed answer tokens; `missingOutput` says one of
 * those answers did not report them, which makes the total untrustworthy.
 * `timedOutput` / `timedMs` pair only the answers that carried Pi's own
 * duration, the fallback for a turn this app never timed.
 */
interface TurnDigest {
  timestamp: number
  ordinal: number
  output: number
  missingOutput: boolean
  timedOutput: number
  timedMs: number
  /**
   * The runs that produced completed output in this turn ('' for an answer
   * with no run identity, e.g. a transcript read from disk). A legacy window
   * recorded before per-run pairs existed covers only the runs it measured, so
   * the whole-turn fallback must know whether every producing run is on record.
   */
  runsWithOutput: string[]
}

interface PrefixCheckpoint {
  endIndex: number
  input: number
  output: number
  unknownInput: number
  cacheRead: number
  cacheWrite: number
  total: number
  completedTurns: TurnDigest[]
  userTimestampCounts: Map<number, number>
  transcriptTurnCount: number
  steeringTurnCount: number
  leadingSteeringCount: number
  toolItemCount: number
  knownToolTimeMs: number
  timedToolCalls: number
  transcriptModelMs: number
  timedOutput: number
  timedOutputMs: number
  untimedOutputByTimestamp: Map<number, number | null>
  completedAssistantCount: number
  completedAssistantDurationCount: number
  subagents: DelegationUsageScan
  usedToolDurations: boolean
}

interface ItemsDigest {
  toolDurationsRef: Record<string, number> | undefined
  toolDurationsRev: number
  input: number
  output: number
  unknownInput: number
  cacheRead: number
  cacheWrite: number
  total: number
  /** Every finished prompt of the transcript, oldest first. */
  completedTurns: TurnDigest[]
  /** True when the live tail added a user timestamp already present in `completedTurns`. */
  tailCollidesWithCompletedTurnTimestamp: boolean
  /** Frozen accumulator right before `lastUserIndex` so tail updates avoid rescanning history. */
  prefixBeforeLastUser: PrefixCheckpoint | null
  lastTurnOutput: number
  lastTurnMissingOutput: boolean
  lastTurnTimedOutput: number
  lastTurnTimedMs: number
  lastUserIndex: number
  lastUserTimestamp: number | undefined
  lastUserOrdinal: number | undefined
  baseUserTimestampCounts: ReadonlyMap<number, number> | null
  tailUserTimestampCounts: Map<number, number>
  transcriptTurnCount: number
  /** User messages that were interjections, folded into the turn they hit. */
  steeringTurnCount: number
  /**
   * Delivered interjections that stand before any turn of their own.
   *
   * A prompt is an interjection because Pi hands it to the run already going,
   * and on screen it folds into the turn above it. A prompt with no turn above
   * it — the first message of a conversation — has nothing to fold into, so it
   * is the turn, and the transcript shows it that way.
   */
  leadingSteeringCount: number
  toolItemCount: number
  knownToolTimeMs: number
  timedToolCalls: number
  hasStreamingAssistant: boolean
  transcriptModelMs: number
  timedOutput: number
  timedOutputMs: number
  /** Positive output without a duration, split across frozen prefix and live tail to avoid cloning on tail updates. */
  baseUntimedOutputByTimestamp: ReadonlyMap<number, number | null> | null
  tailUntimedOutputByTimestamp: Map<number, number | null>
  completedAssistantCount: number
  completedAssistantDurationCount: number
  subagents: SubagentUsage
}

const itemsDigestCache = new WeakMap<readonly ThreadItem[], ItemsDigest>()

function cloneDelegationScan(scan: DelegationUsageScan): DelegationUsageScan {
  return {
    usage: { ...scan.usage },
    workers: scan.workers.size > 0 ? new Map(scan.workers) : new Map()
  }
}

function isTerminalToolStatus(status: string): boolean {
  return status === 'ok' || status === 'error' || status === 'aborted'
}

/**
 * True when an in-place update to the final thread item cannot alter any
 * field of `ItemsDigest` (streaming assistant text/thinking deltas, or running
 * non-delegation tool output deltas).
 */
function isDigestUnchangedTailUpdate(
  previous: ThreadItem | undefined,
  next: ThreadItem | undefined
): boolean {
  if (!previous || !next || previous.kind !== next.kind) return false
  if (previous.kind === 'assistant' && next.kind === 'assistant') {
    return (
      previous.streaming === true &&
      next.streaming === true &&
      previous.usage === next.usage &&
      previous.model === next.model
    )
  }
  if (previous.kind === 'tool' && next.kind === 'tool') {
    if (isTerminalToolStatus(previous.status) || isTerminalToolStatus(next.status)) return false
    if (previous.toolName !== next.toolName) return false
    if (previous.toolName === 'subagent') return false
    if (previous.toolName.startsWith('swarm_') && previous.details !== next.details) return false
    return true
  }
  return false
}

function findUnchangedTailDigest(
  items: readonly ThreadItem[],
  toolDurationsMs: Record<string, number> | undefined,
  toolRev: number
): ItemsDigest | null {
  const lastIndex = items.length - 1
  if (lastIndex < 0) return null
  const tailItem = items[lastIndex]
  let cursor: readonly ThreadItem[] = items
  for (let hop = 0; hop < 32; hop += 1) {
    const link = previousThreadSnapshot(cursor)
    if (!link || link.base.length !== items.length || link.firstChangedIndex < lastIndex) return null
    cursor = link.base
    const baseDigest = itemsDigestCache.get(cursor)
    if (!baseDigest) continue
    if (baseDigest.toolDurationsRef !== toolDurationsMs || baseDigest.toolDurationsRev !== toolRev) {
      return null
    }
    return isDigestUnchangedTailUpdate(cursor[lastIndex], tailItem) ? baseDigest : null
  }
  return null
}

/**
 * Walk back along live reducer snapshot links until we find an already-digested
 * ancestor whose frozen prefix before `lastUserIndex` is still untouched.
 */
function findReusablePrefix(
  items: readonly ThreadItem[],
  toolDurationsMs: Record<string, number> | undefined,
  toolRev: number
): PrefixCheckpoint | null {
  let cursor: readonly ThreadItem[] = items
  let firstChanged = Number.POSITIVE_INFINITY
  for (let hop = 0; hop < 128; hop += 1) {
    const link = previousThreadSnapshot(cursor)
    if (!link) return null
    firstChanged = Math.min(firstChanged, link.firstChangedIndex)
    cursor = link.base
    const baseDigest = itemsDigestCache.get(cursor)
    if (!baseDigest) continue
    const prefix = baseDigest.prefixBeforeLastUser
    if (!prefix) return null
    if (firstChanged < prefix.endIndex) return null
    // `prefix` already closed the turn before `endIndex` into `completedTurns`.
    // Only reuse it when `items[prefix.endIndex]` is still a non-steering user
    // prompt opening the tail turn (e.g., reject when an optimistic prompt at
    // `endIndex` was promoted to `steering: true` or the list shrank).
    const anchor = items[prefix.endIndex]
    if (!anchor || anchor.kind !== 'user' || anchor.steering) return null
    if (
      prefix.usedToolDurations &&
      (baseDigest.toolDurationsRef !== toolDurationsMs || baseDigest.toolDurationsRev !== toolRev)
    ) {
      return null
    }
    return prefix
  }
  return null
}

interface TtftAggregateCache {
  rev: number
  sum: number
  count: number
}
const ttftAggregateCache = new WeakMap<Record<string, number>, TtftAggregateCache>()

function ttftAggregate(ttftDurationsMs: Record<string, number> | undefined): { sum: number; count: number } {
  if (!ttftDurationsMs) return { sum: 0, count: 0 }
  const rev = timingFieldRevision(ttftDurationsMs)
  const cached = ttftAggregateCache.get(ttftDurationsMs)
  if (cached && cached.rev === rev) return cached
  let sum = 0
  let count = 0
  for (const id in ttftDurationsMs) {
    const value = ttftDurationsMs[id]
    if (Number.isFinite(value) && value >= 0) {
      sum += value
      count += 1
    }
  }
  const entry = { rev, sum, count }
  ttftAggregateCache.set(ttftDurationsMs, entry)
  return entry
}

interface ModelDurationAggregateCache {
  rev: number
  turnModelSum: number
  hasTurnModelSamples: boolean
  messageModelSum: number
  assistantDurationsByTs: Map<number, number | null>
}
const modelDurationAggregateCache = new WeakMap<Record<string, number>, ModelDurationAggregateCache>()

function modelDurationAggregate(
  modelDurationsMs: Record<string, number> | undefined
): ModelDurationAggregateCache | null {
  if (!modelDurationsMs) return null
  const rev = timingFieldRevision(modelDurationsMs)
  const cached = modelDurationAggregateCache.get(modelDurationsMs)
  if (cached && cached.rev === rev) return cached
  let turnModelSum = 0
  let hasTurnModelSamples = false
  let messageModelSum = 0
  const assistantDurationsByTs = new Map<number, number | null>()
  for (const id in modelDurationsMs) {
    const value = modelDurationsMs[id]
    if (!Number.isFinite(value) || value < 0) continue
    if (id.startsWith('assistant:')) {
      messageModelSum += value
      const stamp = /^assistant:(\d+)(?::|$)/.exec(id)
      const timestamp = stamp ? Number(stamp[1]) : undefined
      if (timestamp !== undefined) {
        assistantDurationsByTs.set(timestamp, assistantDurationsByTs.has(timestamp) ? null : value)
      }
    } else {
      turnModelSum += value
      hasTurnModelSamples = true
    }
  }
  const entry: ModelDurationAggregateCache = {
    rev,
    turnModelSum,
    hasTurnModelSamples,
    messageModelSum,
    assistantDurationsByTs
  }
  modelDurationAggregateCache.set(modelDurationsMs, entry)
  return entry
}

interface CompletedSpeedCache {
  windowsRef: Record<string, number> | undefined
  windowsRev: number
  outputsRef: Record<string, number> | undefined
  outputsRev: number
  speedOutput: number
  speedMs: number
}
const completedSpeedCache = new WeakMap<readonly TurnDigest[], CompletedSpeedCache>()

function summarizeItems(
  items: readonly ThreadItem[],
  toolDurationsMs: Record<string, number> | undefined
): ItemsDigest {
  const toolRev = timingFieldRevision(toolDurationsMs)
  const cached = itemsDigestCache.get(items)
  if (cached && cached.toolDurationsRef === toolDurationsMs && cached.toolDurationsRev === toolRev) {
    return cached
  }

  const unchanged = findUnchangedTailDigest(items, toolDurationsMs, toolRev)
  if (unchanged) {
    itemsDigestCache.set(items, unchanged)
    return unchanged
  }

  const reusable = findReusablePrefix(items, toolDurationsMs, toolRev)

  let input = reusable ? reusable.input : 0
  let output = reusable ? reusable.output : 0
  let unknownInput = reusable ? reusable.unknownInput : 0
  let cacheRead = reusable ? reusable.cacheRead : 0
  let cacheWrite = reusable ? reusable.cacheWrite : 0
  let total = reusable ? reusable.total : 0
  let currentTurnCompletedOutput = 0
  let currentTurnMissingOutput = false
  let currentTurnTimedOutput = 0
  let currentTurnTimedMs = 0
  let currentTurnRuns: string[] = []
  let completedTurns: TurnDigest[] = reusable ? reusable.completedTurns : []
  let completedTurnsOwned = !reusable
  let lastUserIndex = -1
  let lastUserTimestamp: number | undefined
  let lastUserOrdinal: number | undefined
  let baseUserTimestampCounts: ReadonlyMap<number, number> | null = reusable
    ? reusable.userTimestampCounts
    : null
  let tailUserTimestampCounts = new Map<number, number>()
  const materializeUserTimestampCounts = (): Map<number, number> => {
    const merged = baseUserTimestampCounts ? new Map(baseUserTimestampCounts) : new Map<number, number>()
    for (const [ts, count] of tailUserTimestampCounts) {
      merged.set(ts, (merged.get(ts) ?? 0) + count)
    }
    return merged
  }
  let transcriptTurnCount = reusable ? reusable.transcriptTurnCount : 0
  let steeringTurnCount = reusable ? reusable.steeringTurnCount : 0
  let leadingSteeringCount = reusable ? reusable.leadingSteeringCount : 0
  let toolItemCount = reusable ? reusable.toolItemCount : 0
  let knownToolTimeMs = reusable ? reusable.knownToolTimeMs : 0
  let timedToolCalls = reusable ? reusable.timedToolCalls : 0
  let hasStreamingAssistant = false
  let transcriptModelMs = reusable ? reusable.transcriptModelMs : 0
  let timedOutput = reusable ? reusable.timedOutput : 0
  let timedOutputMs = reusable ? reusable.timedOutputMs : 0
  let baseUntimedOutputByTimestamp: ReadonlyMap<number, number | null> | null = reusable
    ? reusable.untimedOutputByTimestamp
    : null
  let tailUntimedOutputByTimestamp = new Map<number, number | null>()
  const materializeUntimedOutput = (): Map<number, number | null> => {
    const merged = baseUntimedOutputByTimestamp
      ? new Map(baseUntimedOutputByTimestamp)
      : new Map<number, number | null>()
    for (const [ts, value] of tailUntimedOutputByTimestamp) {
      merged.set(ts, value)
    }
    return merged
  }
  let completedAssistantCount = reusable ? reusable.completedAssistantCount : 0
  let completedAssistantDurationCount = reusable ? reusable.completedAssistantDurationCount : 0
  const subagents = reusable ? cloneDelegationScan(reusable.subagents) : createDelegationUsageScan()
  let usedToolDurations = reusable ? reusable.usedToolDurations : false
  let prefixBeforeLastUser: PrefixCheckpoint | null = reusable
  let tailCollidesWithCompletedTurnTimestamp = false

  const startIndex = reusable ? reusable.endIndex : 0
  for (let index = startIndex; index < items.length; index += 1) {
    const item = items[index]
    if (item.kind === 'user') {
      // An interjection is the reader's words handed to the run already going:
      // it continues the turn above it (the transcript folds it in, see
      // `lib/turns.ts`), so it is not another round and it does not close the
      // previous turn's output accounting either. Only the timestamp is kept,
      // so a hydrated row can still be identified against a repeated send.
      //
      // Only a **delivered** interjection counts: while Pi still holds it
      // (`pending`), it is not in its session yet, so `stats.userMessages` does
      // not include it either — subtracting it there would print "0 rounds"
      // under a first turn that is running.
      if (item.steering) {
        // Only a delivered interjection is subtracted from Pi's own total: a
        // held one (`pending`) is not in its session yet and is not counted
        // there either. Neither kind is a round of its own.
        if (!item.pending) {
          steeringTurnCount += 1
          // Nothing above it to fold into: this prompt is the conversation's
          // first turn, whatever Pi calls the delivery.
          if (transcriptTurnCount === 0) leadingSteeringCount += 1
        }
        if (prefixBeforeLastUser?.userTimestampCounts.has(item.timestamp)) {
          tailCollidesWithCompletedTurnTimestamp = true
        }
        tailUserTimestampCounts.set(item.timestamp, (tailUserTimestampCounts.get(item.timestamp) ?? 0) + 1)
        continue
      }
      if (lastUserIndex >= 0 && lastUserTimestamp !== undefined && lastUserOrdinal !== undefined) {
        if (!completedTurnsOwned) {
          completedTurns = completedTurns.slice()
          completedTurnsOwned = true
        }
        completedTurns.push({
          timestamp: lastUserTimestamp,
          ordinal: lastUserOrdinal,
          output: currentTurnCompletedOutput,
          missingOutput: currentTurnMissingOutput,
          timedOutput: currentTurnTimedOutput,
          timedMs: currentTurnTimedMs,
          runsWithOutput: currentTurnRuns
        })
      }
      // Snapshot the frozen state immediately before this user prompt when we
      // are starting a turn past index 0 (and not merely re-entering `reusable.endIndex`).
      if (index > 0 && (!reusable || index > reusable.endIndex)) {
        const mergedTimestamps = materializeUserTimestampCounts()
        const frozenUntimed =
          tailUntimedOutputByTimestamp.size > 0
            ? materializeUntimedOutput()
            : baseUntimedOutputByTimestamp
              ? (baseUntimedOutputByTimestamp as Map<number, number | null>)
              : new Map<number, number | null>()
        prefixBeforeLastUser = {
          endIndex: index,
          input,
          output,
          unknownInput,
          cacheRead,
          cacheWrite,
          total,
          completedTurns,
          userTimestampCounts: mergedTimestamps,
          transcriptTurnCount,
          steeringTurnCount,
          leadingSteeringCount,
          toolItemCount,
          knownToolTimeMs,
          timedToolCalls,
          transcriptModelMs,
          timedOutput,
          timedOutputMs,
          untimedOutputByTimestamp: frozenUntimed,
          completedAssistantCount,
          completedAssistantDurationCount,
          subagents: cloneDelegationScan(subagents),
          usedToolDurations
        }
        baseUserTimestampCounts = mergedTimestamps
        tailUserTimestampCounts = new Map()
        baseUntimedOutputByTimestamp = frozenUntimed
        tailUntimedOutputByTimestamp = new Map()
        completedTurnsOwned = false
        tailCollidesWithCompletedTurnTimestamp = false
      }
      currentTurnCompletedOutput = 0
      currentTurnMissingOutput = false
      currentTurnTimedOutput = 0
      currentTurnTimedMs = 0
      currentTurnRuns = []
      hasStreamingAssistant = false
      lastUserIndex = index
      lastUserTimestamp = item.timestamp
      lastUserOrdinal = transcriptTurnCount
      if (prefixBeforeLastUser?.userTimestampCounts.has(item.timestamp)) {
        tailCollidesWithCompletedTurnTimestamp = true
      }
      tailUserTimestampCounts.set(item.timestamp, (tailUserTimestampCounts.get(item.timestamp) ?? 0) + 1)
      transcriptTurnCount += 1
    } else if (item.kind === 'tool') {
      toolItemCount += 1
      const terminal = item.status === 'ok' || item.status === 'error' || item.status === 'aborted'
      if (terminal) {
        const inlineDuration = validNonNegative(item.durationMs)
        let duration = inlineDuration
        if (duration === undefined) {
          usedToolDurations = true
          duration = validNonNegative(toolDurationsMs?.[item.toolCallId])
        }
        if (duration !== undefined) {
          knownToolTimeMs += duration
          timedToolCalls += 1
        }
      }
      accumulateDelegationUsage(subagents, item)
    } else if (item.kind === 'assistant') {
      const duration = validNonNegative(item.durationMs)
      if (!item.streaming) {
        const produced = validNonNegative(item.usage?.output)
        completedAssistantCount += 1
        currentTurnCompletedOutput += produced ?? 0
        currentTurnMissingOutput ||= produced === undefined
        if (produced) currentTurnRuns.push(item.runId ?? '')
        if (duration !== undefined) {
          completedAssistantDurationCount += 1
          // Only a completed answer has a final duration. A streaming message
          // can carry a partial `durationMs`, and counting it here made model
          // time (and the average speed built on it) move while nothing had
          // been measured yet.
          transcriptModelMs += duration
        }
        if (duration && produced) {
          timedOutput += produced
          timedOutputMs += duration
          currentTurnTimedOutput += produced
          currentTurnTimedMs += duration
        }
        const seenBefore =
          tailUntimedOutputByTimestamp.has(item.timestamp) ||
          Boolean(baseUntimedOutputByTimestamp?.has(item.timestamp))
        tailUntimedOutputByTimestamp.set(
          item.timestamp,
          !duration && produced && !seenBefore ? produced : null
        )
      } else {
        hasStreamingAssistant = true
      }
      if (item.usage) {
        unknownInput += unknownCacheInput(item.model, item.usage)
        input += item.usage.input
        output += item.usage.output
        cacheRead += item.usage.cacheRead
        cacheWrite += item.usage.cacheWrite
        total += item.usage.totalTokens
      }
    }
  }

  const digest: ItemsDigest = {
    toolDurationsRef: toolDurationsMs,
    toolDurationsRev: toolRev,
    input,
    output,
    unknownInput,
    cacheRead,
    cacheWrite,
    total,
    completedTurns,
    tailCollidesWithCompletedTurnTimestamp,
    prefixBeforeLastUser,
    lastTurnOutput: currentTurnMissingOutput ? 0 : currentTurnCompletedOutput,
    lastTurnMissingOutput: currentTurnMissingOutput,
    lastTurnTimedOutput: currentTurnTimedOutput,
    lastTurnTimedMs: currentTurnTimedMs,
    lastUserIndex,
    lastUserTimestamp,
    lastUserOrdinal,
    baseUserTimestampCounts,
    tailUserTimestampCounts,
    transcriptTurnCount,
    steeringTurnCount,
    leadingSteeringCount,
    toolItemCount,
    knownToolTimeMs,
    timedToolCalls,
    hasStreamingAssistant,
    transcriptModelMs,
    timedOutput,
    timedOutputMs,
    baseUntimedOutputByTimestamp,
    tailUntimedOutputByTimestamp,
    completedAssistantCount,
    completedAssistantDurationCount,
    subagents: finishDelegationUsage(subagents)
  }
  itemsDigestCache.set(items, digest)
  return digest
}

export function sessionMetrics(
  items: readonly ThreadItem[],
  stats: SessionStats | undefined,
  run: RunTiming,
  timing?: SessionTimingRecord,
  options: { historyTruncated?: boolean } = {}
): SessionMetrics {
  const {
    input,
    output,
    unknownInput,
    cacheRead,
    cacheWrite,
    total,
    completedTurns,
    tailCollidesWithCompletedTurnTimestamp,
    lastTurnOutput,
    lastTurnMissingOutput,
    lastTurnTimedOutput,
    lastTurnTimedMs,
    lastUserIndex,
    lastUserTimestamp,
    lastUserOrdinal,
    baseUserTimestampCounts,
    tailUserTimestampCounts,
    transcriptTurnCount,
    steeringTurnCount,
    leadingSteeringCount,
    toolItemCount,
    knownToolTimeMs,
    timedToolCalls,
    hasStreamingAssistant,
    transcriptModelMs,
    timedOutput,
    timedOutputMs,
    baseUntimedOutputByTimestamp,
    tailUntimedOutputByTimestamp,
    completedAssistantCount,
    completedAssistantDurationCount,
    subagents
  } = summarizeItems(items, timing?.toolDurationsMs)

  // A live `get_session_stats` wins over the visible transcript, which is
  // only the current branch and may be behind by one event.
  const statsTokens = stats?.tokens
  const hasStatsTokens = Boolean(statsTokens && statsTokens.total > 0)
  const parentTotal = hasStatsTokens ? statsTokens!.total : total
  const parentInput = hasStatsTokens ? statsTokens!.input : input
  const parentOutput = hasStatsTokens ? statsTokens!.output : output
  const parentCacheRead = hasStatsTokens ? statsTokens!.cacheRead : cacheRead
  const parentCacheWrite = hasStatsTokens ? statsTokens!.cacheWrite : cacheWrite
  // A subagent is its own Pi process, so none of its usage reaches the parent's
  // statistics or transcript. The reader is still asking one question — what did
  // this conversation cost? — so each kind is folded into the matching row and
  // the cache rate is measured over the combined prompt. The context window is
  // deliberately untouched: that reading describes this conversation's own
  // process, and a child's window is not part of it.
  const totalTokens = parentTotal + subagents.tokens
  const inputTokens = parentInput + subagents.input
  const outputTokens = parentOutput + subagents.output
  const cacheReadTokens = parentCacheRead + subagents.cacheRead
  const cacheWriteTokens = parentCacheWrite + subagents.cacheWrite
  // Every prompt token is either fresh input, a cache read or a cache write;
  // leaving writes out of the base inflated the rate on a growing context.
  const excluded = Math.min(parentInput, unknownInput) + (subagents.unknownCacheInput ?? 0)
  const hitBase = cacheReadTokens + inputTokens + cacheWriteTokens - excluded
  const cacheHitPercent = hitBase > 0 ? round((cacheReadTokens / hitBase) * 100) : null

  // Rounds and steps describe the conversation on screen — the branch the
  // reader is reading, which is also what the turn rail's ticks count. Pi's
  // `get_session_stats` walks every entry in the session tree (all branches),
  // so its `userMessages` and `toolCalls` also count prompts the reader edited
  // away or abandoned on a fork: a four-prompt conversation read "6 rounds"
  // because two earlier prompts were still in the file. The transcript is the
  // authority for the branch it shows; only a bounded tail — where it cannot
  // see the whole branch — falls back to Pi's file-wide count.
  //
  // An interjection never was another round either way: the transcript folds it
  // into the turn it interrupted, and when Pi's total is the source the
  // delivered ones are subtracted (a held one is not in Pi's session yet).
  //
  // The exception is a delivered interjection with no turn above it: nothing on
  // screen can fold it, so it is the turn — the first prompt of a conversation
  // whose delivery Pi labelled `steer` (a Side Chat prompt, a message handed to
  // a run this window met in flight). Counting it nowhere made the usage line
  // print "0 rounds" under a turn that had just run forty tool calls, and the
  // old fallback subtracted it from Pi's own total as well: one prompt, counted
  // twice as "not a round".
  const roundsShown = transcriptTurnCount + leadingSteeringCount
  const foldedSteers = Math.max(0, steeringTurnCount - leadingSteeringCount)
  const branchCounts = options.historyTruncated !== true && roundsShown > 0
  // A complete transcript that shows a finished answer had a prompt in front of
  // it, even when no item carries it (a session whose first record never
  // reached the renderer). A round already ran; the line must not say none did.
  const answered = options.historyTruncated !== true && completedAssistantCount > 0
  const turnCount = branchCounts
    ? roundsShown
    : Math.max(
        stats?.userMessages !== undefined ? stats.userMessages - foldedSteers : 0,
        roundsShown,
        answered ? 1 : 0
      )
  const stepCount = branchCounts ? toolItemCount : stats?.toolCalls ?? toolItemCount
  const toolTimeMs = stepCount === 0 && toolItemCount === 0
    ? 0
    : timedToolCalls > 0
      ? knownToolTimeMs
      : null

  const context = stats?.contextUsage
  const contextTokens = context?.tokens ?? null
  const contextWindow = context?.contextWindow ?? null
  const contextPercent = context?.percent ?? null

  const ttftMs = validNonNegative(run.ttftMs) ?? null
  const { sum: ttftSum, count: ttftCount } = ttftAggregate(timing?.ttftDurationsMs)
  const currentRunRecorded = Boolean(run.runId && timing?.ttftDurationsMs[run.runId] !== undefined)
  const includeCurrentTtft = !currentRunRecorded && ttftMs !== null
  const averageTtftMs = ttftCount || includeCurrentTtft
    ? round((ttftSum + (includeCurrentTtft ? ttftMs! : 0)) / (ttftCount + (includeCurrentTtft ? 1 : 0)))
    : null
  // Pi's session statistics cover the full session. Keep model samples at that
  // same scope, including messages in other branches and outside a long tail.
  //
  // The transcript already carries Pi's own `durationMs` per assistant message,
  // while the local record is an append-only journal. Adding the two would
  // count every message twice after reopening a conversation — the 48-minute
  // "model time" from a 24-minute session. Use the larger complete reading
  // instead: the local journal can cover branches the visible transcript does
  // not, and the transcript is the authority for the branch it does show.
  const modelAgg = modelDurationAggregate(timing?.modelDurationsMs)
  const measuredModelMs = modelAgg
    ? (modelAgg.hasTurnModelSamples ? modelAgg.turnModelSum : modelAgg.messageModelSum)
    : 0
  // Journal fallback durations are computed lazily below only when no turn window exists.
  const liveModelTime = run.modelTurnStartedAt !== undefined && !run.settled
    ? Math.max(0, monotonicNow() - run.modelTurnStartedAt)
    : 0
  // A complete transcript is authoritative: every completed assistant message
  // carries Pi's own duration, so an older local journal cannot inflate it.
  // Only fall back to the journal when the visible transcript has gaps (for
  // example a bounded tail or messages recorded before Pi emitted durations).
  const completeTranscriptModel = options.historyTruncated !== true &&
    completedAssistantCount > 0 && completedAssistantDurationCount === completedAssistantCount
  const baseModelMs = completeTranscriptModel
    ? transcriptModelMs
    : transcriptModelMs > 0
      ? (measuredModelMs > 0 ? Math.max(measuredModelMs, transcriptModelMs) : transcriptModelMs)
      : measuredModelMs
  const modelTimeMs = baseModelMs > 0 || liveModelTime > 0
    ? baseModelMs + liveModelTime
    : null
  // ------------------------------------------------------------ output speed
  //
  // The reading is the conversation's average, not the newest turn's rate:
  // every completed turn contributes the tokens it produced over the time the
  // model spent generating them, and the line prints the sum of both.
  //
  // A turn's time is the decode windows this app measured for it
  // (`generationWindowMs`, one entry per run under the prompt), and each run's
  // tokens are stored beside its own window (`generationOutputTokens`). The
  // pair is what makes the reading exact: a turn can also hold answers from a
  // run that never settled (a stop, a failure, a crash), and those tokens have
  // no window to divide. A turn this app never timed — an imported transcript,
  // or history from before the journal existed — falls back to Pi's own
  // per-answer `durationMs`. That duration is end-to-end — the queue, the
  // prefill and the first-token wait are inside it — and reads roughly three
  // times slower on the short tool-call answers of an agentic turn, which is
  // why the window wins wherever it exists.
  const generationWindowsRef = timing?.generationWindowMs
  const generationOutputsRef = timing?.generationOutputTokens
  const generationWindows = generationWindowsRef ?? {}
  const generationOutputs = generationOutputsRef ?? {}
  const windowsRev = timingFieldRevision(generationWindowsRef)
  const outputsRev = timingFieldRevision(generationOutputsRef)
  let speedOutput = 0
  let speedMs = 0
  const addSpeedSample = (turnOutput: number, turnMs: number): void => {
    if (turnOutput > 0 && turnMs > 0) {
      speedOutput += turnOutput
      speedMs += turnMs
    }
  }
  const userTimestampCount = (timestamp: number): number =>
    (baseUserTimestampCounts?.get(timestamp) ?? 0) + (tailUserTimestampCounts.get(timestamp) ?? 0)
  const cachedSpeed = !tailCollidesWithCompletedTurnTimestamp
    ? completedSpeedCache.get(completedTurns)
    : undefined
  if (
    cachedSpeed &&
    cachedSpeed.windowsRef === generationWindowsRef &&
    cachedSpeed.windowsRev === windowsRev &&
    cachedSpeed.outputsRef === generationOutputsRef &&
    cachedSpeed.outputsRev === outputsRev
  ) {
    speedOutput = cachedSpeed.speedOutput
    speedMs = cachedSpeed.speedMs
  } else {
    for (const turn of completedTurns) {
      const runs = userGenerationRuns(
        generationWindows,
        generationOutputs,
        turn.timestamp,
        turn.ordinal,
        userTimestampCount(turn.timestamp)
      )
      let paired = 0
      let legacyWindowMs = 0
      for (const run of runs) {
        // A pair only counts when it carries a reading on both sides: a run
        // recorded with no output (it settled before completing an answer) must
        // not suppress the turn's per-answer fallback.
        if (run.windowMs !== undefined && run.outputTokens !== undefined &&
          run.windowMs > 0 && run.outputTokens > 0) {
          addSpeedSample(run.outputTokens, run.windowMs)
          paired += 1
        } else if (run.windowMs !== undefined && run.outputTokens === undefined) {
          legacyWindowMs += run.windowMs
        }
      }
      if (paired > 0) continue
      // Windows recorded before tokens were stored beside them: the whole turn
      // is the only numerator that can be paired with them — but only while the
      // transcript's run identities are all on record. A turn that also holds a
      // stopped or crashed run's answers would otherwise divide those tokens by
      // another run's clock. A transcript read from disk carries no run ids at
      // all, and there the legacy pairing is the only reading there is.
      const journaledRuns = new Set(runs.map((sample) => sample.runId))
      const hasRunIds = turn.runsWithOutput.some((runId) => runId !== '')
      const unjournaled = hasRunIds &&
        turn.runsWithOutput.some((runId) => runId === '' || !journaledRuns.has(runId))
      if (legacyWindowMs > 0 && !turn.missingOutput && turn.output > 0 && !unjournaled) {
        addSpeedSample(turn.output, legacyWindowMs)
      } else {
        addSpeedSample(turn.timedOutput, turn.timedMs)
      }
    }
    if (!tailCollidesWithCompletedTurnTimestamp && completedTurns.length > 0) {
      completedSpeedCache.set(completedTurns, {
        windowsRef: generationWindowsRef,
        windowsRev,
        outputsRef: generationOutputsRef,
        outputsRev,
        speedOutput,
        speedMs
      })
    }
  }
  // Usage arrives when the message completes. Pair those tokens only with
  // completed messages' windows: a growing live denominator with a frozen
  // numerator makes the reading fall on every delta and jump on completion.
  // Closed thinking/text blocks still belong to the unfinished message.
  const measuredWindowMs = (hasStreamingAssistant
    ? run.messageGenerationBaseMs
    : run.generationMs) ?? 0
  // Older runs, and tests, still report a single span; keep it as a fallback.
  const legacyWindowMs =
    !hasStreamingAssistant && run.lastTokenAt !== undefined && run.firstTokenAt !== undefined
      ? run.lastTokenAt - run.firstTokenAt
      : 0
  const runWindowMs = measuredWindowMs > 0 ? measuredWindowMs : legacyWindowMs
  // A live run this window met in flight — a reload reattached to the run Pi
  // kept going — has no run id, and its `generationMs` began at the reattach
  // while the transcript still holds every answer of the turn. Pairing those
  // tokens with that clock read 180,820 tok/s on a real turn. Until such a run
  // settles (and writes no partial window), the live reading is Pi's own
  // per-answer durations, which the fallback below prints.
  const partialLiveRun = run.settled === false && run.runId === undefined
  if (lastUserIndex >= 0) {
    const runs = userGenerationRuns(
      generationWindows,
      generationOutputs,
      lastUserTimestamp,
      lastUserOrdinal,
      lastUserTimestamp === undefined ? 0 : userTimestampCount(lastUserTimestamp)
    )
    const live = !run.settled && run.runId !== undefined
    let paired = 0
    let legacyJournalMs = 0
    let runRecorded = false
    for (const sample of runs) {
      // A live run's own entry is the previous settle of a revived run; the
      // cumulative pair below already covers everything it measured.
      if (live && sample.runId === run.runId) continue
      if (sample.windowMs !== undefined && sample.outputTokens !== undefined) {
        addSpeedSample(sample.outputTokens, sample.windowMs)
        paired += 1
        if (run.runId !== undefined && sample.runId === run.runId) runRecorded = true
      } else if (sample.windowMs !== undefined) {
        legacyJournalMs += sample.windowMs
      }
    }
    // The numerator is scoped to the run when the store knows which one it is:
    // after a restart the transcript still holds the answers from the process
    // that died, while `generationMs` starts again at zero. Dividing those
    // tokens by this run's clock is the 1,449 tok/s reading a real goal
    // produced. A transcript with no run identity (reopened, cold) keeps the
    // whole turn as its scope, the way its restored window was measured.
    const runOutputSample = run.runId !== undefined
      ? runOutputSince(items, lastUserIndex, run.runId)
      : lastTurnOutput
    if (!partialLiveRun && runWindowMs > 0 && runOutputSample > 0 && (live || !runRecorded)) {
      // The run being watched, or one that ended without a journal entry (a
      // stop, a failure, a crash): exactly the answers it timed itself. A run
      // whose settle recorded its own pair is already counted above.
      addSpeedSample(runOutputSample, runWindowMs)
      paired += 1
    }
    if (paired === 0 && !partialLiveRun && legacyJournalMs > 0 && !lastTurnMissingOutput && lastTurnOutput > 0 &&
      !(run.runId !== undefined && runOutputSample > 0)) {
      // Windows recorded before tokens were stored beside them pair with the
      // whole turn only while no unjournaled run has an answer of its own:
      // otherwise those tokens would be divided by another run's clock.
      addSpeedSample(lastTurnOutput, legacyJournalMs)
      paired += 1
    }
    if (paired === 0) addSpeedSample(lastTurnTimedOutput, lastTurnTimedMs)
  } else if (runWindowMs > 0 && run.runId !== undefined) {
    // A run whose prompt is not in the visible tail (a bounded transcript).
    addSpeedSample(runOutputSince(items, -1, run.runId), runWindowMs)
  }
  // A journal can hold per-message durations whose transcript lost its own
  // (an older Pi wrote the session without them). They are the last resort, for
  // a conversation in which no turn produced a usable pair at all.
  let tps: number | null
  if (speedMs > 0) {
    tps = round(speedOutput / (speedMs / 1000))
  } else {
    let fallbackOutput = timedOutput
    let fallbackMs = timedOutputMs
    if (modelAgg && modelAgg.assistantDurationsByTs.size > 0) {
      if (baseUntimedOutputByTimestamp && baseUntimedOutputByTimestamp.size > 0) {
        for (const [timestamp, untimed] of baseUntimedOutputByTimestamp) {
          if (!untimed || tailUntimedOutputByTimestamp.has(timestamp)) continue
          const duration = modelAgg.assistantDurationsByTs.get(timestamp)
          if (duration) {
            fallbackOutput += untimed
            fallbackMs += duration
          }
        }
      }
      if (tailUntimedOutputByTimestamp.size > 0) {
        for (const [timestamp, untimed] of tailUntimedOutputByTimestamp) {
          if (!untimed) continue
          const duration = modelAgg.assistantDurationsByTs.get(timestamp)
          if (duration) {
            fallbackOutput += untimed
            fallbackMs += duration
          }
        }
      }
    }
    tps = fallbackMs > 0 ? round(fallbackOutput / (fallbackMs / 1000)) : null
  }

  return {
    totalTokens,
    inputTokens,
    outputTokens,
    unknownCacheInput: excluded,
    cacheReadTokens,
    cacheWriteTokens,
    turnCount,
    stepCount,
    toolTimeMs,
    timedToolCalls,
    averageTtftMs,
    modelTimeMs,
    cacheHitPercent,
    contextTokens,
    contextWindow,
    contextPercent,
    // The conversation's average: every timed turn's tokens over the decode
    // windows measured for it, with Pi's end-to-end durations only where no
    // window exists at all.
    tps,
    ttftMs,
    subagentTokens: subagents.tokens,
    subagentCost: subagents.cost ?? null,
    subagentTaskCount: subagents.tasks
  }
}
