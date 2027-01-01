import { unknownCacheInput } from '../../../shared/cache-usage'
import type { Usage } from '@shared/types'
import type { AssistantBlock, AssistantItem, NoticeItem, RoundBreakItem, ThreadItem, ToolItem, UserItem } from './thread'
import { changedThreadItemsFrom } from './thread'

/**
 * A user message (or Goal Mode continuation round) and everything it produced.
 *
 * The transcript is stored as a flat list of items; the timeline draws turns.
 * A turn is a view-model, not a second source of truth: every array holds the
 * same item objects the reducer produced, so a memoised turn can compare by
 * reference and a streamed delta only re-renders the turn it belongs to.
 */
export interface Turn {
  id: string
  user?: UserItem
  /**
   * Messages the reader sent while this turn was working (interjections).
   *
   * Pi hands a steering message to the running agent instead of starting a new
   * request, so it belongs to this turn: one clock and one usage reading cover
   * the whole run, and the bubbles are drawn where they arrived among the rows.
   */
  steers: UserItem[]
  roundBreak?: RoundBreakItem
  assistants: AssistantItem[]
  tools: ToolItem[]
  notices: NoticeItem[]
  bash: Extract<ThreadItem, { kind: 'bash' }>[]
}

const orphanToolsByTurn = new WeakMap<Turn, ToolItem[]>()

/** Resumed tools without a matching assistant block need a row of their own. */
export function orphanToolsForTurn(turn: Turn): ToolItem[] {
  if (!turn.tools.length) return turn.tools
  const cached = orphanToolsByTurn.get(turn)
  if (cached) return cached
  const referenced = new Set<string>()
  for (const assistant of turn.assistants) {
    for (const block of assistant.blocks) {
      if (block.type === 'toolCall') referenced.add(block.id)
    }
  }
  const tools = turn.tools.filter(tool => !referenced.has(tool.toolCallId))
  orphanToolsByTurn.set(turn, tools)
  return tools
}

/**
 * Pi forks before the next user prompt. The visible turns are a suffix,
 * so no fork anchor can live in the hidden prefix. Goal rounds and steering
 * messages do not create anchors of their own.
 */
const forkPromptsByTurns = new WeakMap<readonly Turn[], (UserItem | undefined)[]>()
const MAX_FORK_LINEAGE_HOPS = 16

export function forkPrompts(visibleTurns: readonly Turn[]): (UserItem | undefined)[] {
  const exact = forkPromptsByTurns.get(visibleTurns)
  if (exact) return exact

  // Streamed deltas replace only the trailing turn without changing any user
  // prompt anchor; reuse the previous fork map in O(1) across those frames.
  const length = visibleTurns.length
  if (length > 0) {
    let cursor = visibleTurns as Turn[]
    let firstChanged = Number.POSITIVE_INFINITY
    for (let hop = 0; hop < MAX_FORK_LINEAGE_HOPS; hop += 1) {
      const change = turnChanges.get(cursor)
      if (!change) break
      if (change.firstChangedIndex < firstChanged) firstChanged = change.firstChangedIndex
      if (firstChanged < length - 1) break
      const base = change.base.deref()
      if (!base || base.length !== length) break
      const cached = forkPromptsByTurns.get(base)
      if (cached) {
        if (visibleTurns[length - 1].user === base[length - 1].user) {
          forkPromptsByTurns.set(visibleTurns, cached)
          return cached
        }
        break
      }
      cursor = base
    }
  }

  const next = new Array<UserItem | undefined>(length)
  let pending: UserItem | undefined
  for (let i = length - 1; i >= 0; i--) {
    next[i] = pending
    pending = visibleTurns[i].user ?? pending
  }
  forkPromptsByTurns.set(visibleTurns, next)
  return next
}

export interface TurnUserMetadata {
  userCount: number
  timestampCounts: ReadonlyMap<number, number>
  lastUserTurnIndex: number
}

export interface TurnRoundMetadata {
  roundCount: number
  timestampCounts: ReadonlyMap<number, number>
}

/**
 * Whether a turn is a Goal Mode round from its own items (continuation break
 * or `desktop_goal_finish` tool call), independent of live `agentMode`.
 */
export function isGoalTurn(turn: Turn): boolean {
  return (
    Boolean(turn.roundBreak) ||
    turn.tools.some((tool) => tool.toolName === 'desktop_goal_finish')
  )
}

/** Sum a turn only when every assistant request reported token usage. */
export function usageForTurn(turn: Turn): Usage | undefined {
  if (!turn.assistants.length) return undefined

  const usage: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0
  }
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  let costComplete = true

  for (const assistant of turn.assistants) {
    const message = assistant.usage
    if (!message) return undefined
    const unknown = unknownCacheInput(assistant.model, message)
    if (unknown) usage.unknownCacheInput = (usage.unknownCacheInput ?? 0) + unknown
    usage.input += message.input
    usage.output += message.output
    usage.cacheRead += message.cacheRead
    usage.cacheWrite += message.cacheWrite
    usage.totalTokens += message.totalTokens
    if (message.cost) {
      cost.input += message.cost.input
      cost.output += message.cost.output
      cost.cacheRead += message.cost.cacheRead
      cost.cacheWrite += message.cost.cacheWrite
      cost.total += message.cost.total
    } else {
      costComplete = false
    }
  }

  if (costComplete) usage.cost = cost
  return usage
}

/** The spoken reply after the last tool call; earlier text is progress commentary. */
export function replyStartOf(turn: Turn): AssistantBlock | undefined {
  // A resumed call may have no assistant block. Its first-appearance order
  // still keeps text before that call out of the final reply.
  const lastOrphanOrder = orphanToolsForTurn(turn).reduce(
    (order, tool) => Math.max(order, tool.order),
    -Infinity
  )
  let start: AssistantBlock | undefined
  // Walk only the reply suffix. Nothing before the last call can be its answer.
  for (let i = turn.assistants.length - 1; i >= 0; i--) {
    const assistant = turn.assistants[i]
    if (assistant.order <= lastOrphanOrder) continue
    for (let j = assistant.blocks.length - 1; j >= 0; j--) {
      const block = assistant.blocks[j]
      if (block.type === 'toolCall') return start
      if (block.type === 'image' || (block.type === 'text' && block.text.trim())) {
        start = block
      }
    }
  }
  // No reply after the tools means there is only progress so far. Callers
  // must keep that partial text visible, including after a stop or failure.
  return start
}

/**
 * Whether a live run is working in this turn.
 *
 * A run id is minted when `agent_start` arrives, before Pi echoes the prompt
 * that opened it. On a cold start that gap lasts as long as Pi's boot, and
 * without this check the transcript's last turn — the previous answer — wore
 * the live summary ("Preparing request…"), unfolded its process and dropped
 * its copy actions for the whole wait, then folded again the moment the
 * prompt arrived. The live state belongs to the turn that holds the run's
 * prompt (or its Goal round), never to whichever turn happened to be last.
 */
export function turnOwnsRun(turn: Turn, runId: string | undefined): boolean {
  if (!runId) return false
  if (turn.user?.runId === runId || turn.roundBreak?.runId === runId) return true
  if (turn.steers.some((item) => item.runId === runId)) return true
  if (turn.assistants.some((item) => item.runId === runId)) return true
  if (turn.tools.some((item) => item.runId === runId)) return true
  return turn.notices.some((item) => item.runId === runId)
}

/**
 * Whether a run's live reading belongs in this turn.
 *
 * A send Pi has not echoed yet belongs to no turn: the transcript's last turn
 * is still the previous answer (on a cold start, for the whole boot), and a
 * stop or crash in that window is a verdict about a run that never appeared.
 * Once the prompt (or an answer) starts, the run is attributed by its id. A
 * run without an id outside that window — an inline `!` command, a state the
 * store was revived into — keeps the last-turn reading the transcript always
 * had, and so does a queued run no turn can own yet.
 */
export function runWorksInTurn(
  run: { runId?: string; phase: string; awaitingPrompt?: boolean },
  turn: Turn
): boolean {
  if (run.awaitingPrompt) return false
  if (run.runId === undefined) return run.phase !== 'queued'
  return turnOwnsRun(turn, run.runId)
}

const emptyNoticeSlot: readonly NoticeItem[] = Object.freeze([])

/**
 * Where each notice belongs in the turn's flow.
 *
 * A turn keeps its notices in an array apart from its answers, so drawing that
 * array after the answer puts every notice below everything the turn said — a
 * retry that succeeded then sat at the bottom of a turn that kept growing, no
 * matter where it happened. The item order survives the grouping (`order` is
 * one counter for the whole thread), so this slots each notice in front of the
 * assistant message it arrived before; the last slot holds the ones that came
 * after the final answer.
 */
export function noticeSlots(turn: Turn, notices: readonly NoticeItem[] = turn.notices): readonly (readonly NoticeItem[])[] {
  const slots = new Array<readonly NoticeItem[]>(turn.assistants.length + 1).fill(emptyNoticeSlot)
  let assistant = 0
  let current: NoticeItem[] | undefined
  for (const notice of notices) {
    while (assistant < turn.assistants.length && turn.assistants[assistant].order <= notice.order) {
      assistant += 1
      current = undefined
    }
    if (!current) {
      current = []
      slots[assistant] = current
    }
    current.push(notice)
  }
  return slots
}

/** Check the copy control without joining the entire answer during render. */
export function hasReplyText(turn: Turn): boolean {
  const start = replyStartOf(turn)
  if (start?.type === 'text') return true
  // An image can start the reply. Text before it may be process commentary.
  let inReply = !start
  for (const assistant of turn.assistants) {
    for (const block of assistant.blocks) {
      if (block === start) inReply = true
      if (inReply && block.type === 'text' && /\S/.test(block.text)) return true
    }
  }
  return false
}

/**
 * The Markdown of a turn's spoken reply, for its copy control.
 *
 * It starts where `replyStartOf` starts: text before the last tool call is
 * process commentary, not the answer. A turn that never reached a reply (a
 * stop mid-process) copies what it did write, because that is what the reader
 * can see. Images are left out: their data is not a sentence, and a reader who
 * wants the picture saves it from its own card.
 */
export function replyMarkdownOf(turn: Turn): string {
  const start = replyStartOf(turn)
  const parts: string[] = []
  let inReply = !start
  for (const assistant of turn.assistants) {
    for (const block of assistant.blocks) {
      if (block === start) inReply = true
      if (!inReply) continue
      if (block.type !== 'text') continue
      const text = block.text.trim()
      if (text) parts.push(text)
    }
  }
  return parts.join('\n\n').trim()
}

interface TurnBuild {
  items: ThreadItem[]
  turns: Turn[]
  /** Item index where each turn begins. */
  starts: number[]
}

const RECENT_BUILD_LIMIT = 8
const recentBuilds: TurnBuild[] = []
const buildByItems = new WeakMap<ThreadItem[], TurnBuild>()
const turnChanges = new WeakMap<Turn[], { base: WeakRef<Turn[]>; firstChangedIndex: number }>()
const userMetadataByTurns = new WeakMap<Turn[], TurnUserMetadata>()
const roundMetadataByTurns = new WeakMap<Turn[], TurnRoundMetadata>()

function rememberBuild(build: TurnBuild): void {
  buildByItems.set(build.items, build)
  const existingIndex = recentBuilds.indexOf(build)
  if (existingIndex === 0) return
  if (existingIndex > 0) recentBuilds.splice(existingIndex, 1)
  recentBuilds.unshift(build)
  if (recentBuilds.length > RECENT_BUILD_LIMIT) recentBuilds.pop()
}

/** Earliest turn changed since `base`, when `buildTurns` recorded the lineage. */
export function changedTurnsFrom(turns: Turn[], base: Turn[]): number | undefined {
  let current = turns
  let firstChangedIndex = Number.POSITIVE_INFINITY
  while (current !== base) {
    const change = turnChanges.get(current)
    if (!change) return undefined
    firstChangedIndex = Math.min(firstChangedIndex, change.firstChangedIndex)
    const baseTurns = change.base.deref()
    if (!baseTurns) return undefined
    current = baseTurns
  }
  return Number.isFinite(firstChangedIndex) ? firstChangedIndex : undefined
}

/**
 * Group a flat item list into turns from scratch.
 *
 * Kept private: callers use `buildTurns`, which reuses the untouched prefix of
 * the previous build instead of walking a long transcript again on every
 * streamed delta.
 */
function buildFresh(items: ThreadItem[]): TurnBuild {
  const turns: Turn[] = []
  const starts: number[] = []
  const timestampCounts = new Map<number, number>()
  const roundTimestampCounts = new Map<number, number>()
  let userCount = 0
  let roundCount = 0
  let lastUserTurnIndex = -1
  let current: Turn | null = null

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item.kind === 'user') {
      // An interjection continues the turn it interrupted: the same turn object
      // is replaced by one that also holds the bubble, so a memoised turn sees
      // new props instead of being mutated behind its back.
      const interrupted = item.steering ? current : null
      if (interrupted) {
        const folded: Turn = { ...interrupted, steers: [...interrupted.steers, item] }
        turns[turns.length - 1] = folded
        current = folded
        continue
      }
      current = { id: item.id, user: item, steers: [], assistants: [], tools: [], notices: [], bash: [] }
      turns.push(current)
      starts.push(index)
      userCount += 1
      lastUserTurnIndex = turns.length - 1
      timestampCounts.set(item.timestamp, (timestampCounts.get(item.timestamp) ?? 0) + 1)
      continue
    }
    if (item.kind === 'roundBreak') {
      current = { id: item.id, roundBreak: item, steers: [], assistants: [], tools: [], notices: [], bash: [] }
      turns.push(current)
      starts.push(index)
      roundCount += 1
      roundTimestampCounts.set(item.timestamp, (roundTimestampCounts.get(item.timestamp) ?? 0) + 1)
      continue
    }
    if (!current) {
      current = { id: `turn-${item.id}`, steers: [], assistants: [], tools: [], notices: [], bash: [] }
      turns.push(current)
      starts.push(index)
    }
    if (item.kind === 'assistant') current.assistants.push(item)
    else if (item.kind === 'tool') current.tools.push(item)
    else if (item.kind === 'notice') current.notices.push(item)
    else if (item.kind === 'bash') current.bash.push(item)
  }

  userMetadataByTurns.set(turns, { userCount, timestampCounts, lastUserTurnIndex })
  roundMetadataByTurns.set(turns, { roundCount, timestampCounts: roundTimestampCounts })
  return { items, turns, starts }
}

/** Metadata built with the turn list and incrementally reused across stream updates. */
export function userMetadataForTurns(turns: Turn[]): TurnUserMetadata {
  const cached = userMetadataByTurns.get(turns)
  if (cached) return cached
  let userCount = 0
  let lastUserTurnIndex = -1
  const timestampCounts = new Map<number, number>()
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index]
    if (!turn.user) continue
    userCount += 1
    lastUserTurnIndex = index
    timestampCounts.set(turn.user.timestamp, (timestampCounts.get(turn.user.timestamp) ?? 0) + 1)
  }
  const metadata = { userCount, timestampCounts, lastUserTurnIndex }
  userMetadataByTurns.set(turns, metadata)
  return metadata
}

/** Round-continuation metadata built with the turn list and reused across stream updates. */
export function roundMetadataForTurns(turns: Turn[]): TurnRoundMetadata {
  const cached = roundMetadataByTurns.get(turns)
  if (cached) return cached
  let roundCount = 0
  const timestampCounts = new Map<number, number>()
  for (const turn of turns) {
    if (!turn.roundBreak) continue
    roundCount += 1
    timestampCounts.set(turn.roundBreak.timestamp, (timestampCounts.get(turn.roundBreak.timestamp) ?? 0) + 1)
  }
  const metadata = { roundCount, timestampCounts }
  roundMetadataByTurns.set(turns, metadata)
  return metadata
}

function timestampsInRange(
  turns: Turn[],
  startIndex: number,
  pick: (turn: Turn) => { timestamp: number } | undefined
): number[] {
  const timestamps: number[] = []
  for (let index = startIndex; index < turns.length; index += 1) {
    const item = turns[index] ? pick(turns[index]) : undefined
    if (item) timestamps.push(item.timestamp)
  }
  return timestamps
}

function sameTimestamps(left: number[], right: number[]): boolean {
  return left.length === right.length && left.every((timestamp, index) => timestamp === right[index])
}

function adjustTimestampCounts(
  previousCounts: ReadonlyMap<number, number>,
  removed: readonly number[],
  added: readonly number[]
): { changed: boolean; timestampCounts: ReadonlyMap<number, number> } {
  if (sameTimestamps([...removed], [...added])) {
    return { changed: false, timestampCounts: previousCounts }
  }
  const nextCounts = new Map(previousCounts)
  for (const timestamp of removed) {
    const count = nextCounts.get(timestamp) ?? 0
    if (count <= 1) nextCounts.delete(timestamp)
    else nextCounts.set(timestamp, count - 1)
  }
  for (const timestamp of added) {
    nextCounts.set(timestamp, (nextCounts.get(timestamp) ?? 0) + 1)
  }
  return { changed: true, timestampCounts: nextCounts }
}

/**
 * Group the flat item list into turns: a user message and everything it produced.
 *
 * The reducer replaces one item at a time (`replaceItem` keeps the identity of
 * every other item), so a live delta always produces an items array sharing a
 * long prefix with the previous one. Rebuilding only the turn that contains the
 * first changed item keeps the per-frame work proportional to the live turn
 * rather than to the whole conversation.
 */
export function buildTurns(items: ThreadItem[]): Turn[] {
  const exact = buildByItems.get(items)
  if (exact) {
    rememberBuild(exact)
    return exact.turns
  }

  let cache: TurnBuild | undefined
  let firstDiff: number | undefined
  for (const candidate of recentBuilds) {
    const hinted = changedThreadItemsFrom(items, candidate.items)
    if (hinted !== undefined) {
      cache = candidate
      firstDiff = hinted
      break
    }
  }
  if (!cache) cache = recentBuilds[0]
  if (!cache) {
    const fresh = buildFresh(items)
    rememberBuild(fresh)
    return fresh.turns
  }

  if (firstDiff === undefined) {
    const shared = Math.min(cache.items.length, items.length)
    firstDiff = 0
    while (firstDiff < shared && cache.items[firstDiff] === items[firstDiff]) firstDiff += 1
  }

  if (firstDiff === cache.items.length && firstDiff === items.length) {
    return cache.turns
  }

  // A delta replacing only the trailing assistant cannot change turn
  // boundaries, tools, notices or timing indexes. Keep their identities so
  // consumers such as the tool-call map can reuse their work across frames.
  const last = cache.turns.length - 1
  const tail = items[firstDiff]
  if (
    firstDiff === items.length - 1 && items.length === cache.items.length &&
    tail?.kind === 'assistant' && cache.items[firstDiff]?.kind === 'assistant' &&
    firstDiff > cache.starts[last]
  ) {
    const turn = cache.turns[last]
    const assistants = turn.assistants.slice()
    assistants[assistants.length - 1] = tail
    const turns = cache.turns.slice()
    turns[last] = { ...turn, assistants }
    // Text and thinking deltas leave the set of referenced tools intact.
    // A final message can replace or remove a call, even at the same length.
    const orphans = orphanToolsByTurn.get(turn)
    if (orphans) {
      const previous = turn.assistants[assistants.length - 1].blocks
      if (previous.length === tail.blocks.length && previous.every((block, index) => {
        const next = tail.blocks[index]
        return block.type === 'toolCall'
          ? next.type === 'toolCall' && block.id === next.id
          : next.type !== 'toolCall'
      })) orphanToolsByTurn.set(turns[last], orphans)
    }
    userMetadataByTurns.set(turns, userMetadataForTurns(cache.turns))
    roundMetadataByTurns.set(turns, roundMetadataForTurns(cache.turns))
    rememberBuild({ items, turns, starts: cache.starts })
    turnChanges.set(turns, { base: new WeakRef(cache.turns), firstChangedIndex: last })
    return turns
  }

  let reuseTurns: number
  let rebuildFrom: number
  if (firstDiff >= cache.items.length) {
    // Items were appended. Anything other than a user prompt or Goal Mode
    // continuation continues the old last turn, so that turn has to be
    // rebuilt; everything before it survives.
    const appended = items[firstDiff]
    const continuesTurn = Boolean(appended) && (
      // An interjection folds into the turn above it, so that turn is rebuilt
      // from its own start exactly as an appended row would be.
      (appended.kind === 'user' ? Boolean(appended.steering) : appended.kind !== 'roundBreak')
    )
    if (appended && continuesTurn && cache.turns.length > 0) {
      reuseTurns = cache.turns.length - 1
      rebuildFrom = cache.starts[cache.starts.length - 1]
    } else {
      reuseTurns = cache.turns.length
      rebuildFrom = cache.items.length
    }
  } else {
    // An existing item was replaced: rebuild the turn that contains it.
    let low = 0
    let high = cache.starts.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (cache.starts[middle] <= firstDiff) low = middle + 1
      else high = middle
    }
    let turnIndex = Math.max(0, low - 1)
    rebuildFrom = cache.starts[turnIndex] ?? firstDiff
    if (turnIndex > 0 && rebuildFrom < items.length) {
      const opener = items[rebuildFrom]
      const opensTurn =
        opener.kind === 'roundBreak' || (opener.kind === 'user' && !opener.steering)
      if (!opensTurn) {
        turnIndex -= 1
        rebuildFrom = cache.starts[turnIndex]
      }
    }
    reuseTurns = turnIndex
  }

  const suffix = buildFresh(rebuildFrom === 0 ? items : items.slice(rebuildFrom))
  let turns: Turn[]
  if (reuseTurns === 0) {
    turns = suffix.turns
  } else if (reuseTurns === cache.turns.length - 1 && suffix.turns.length === 1) {
    turns = cache.turns.slice()
    turns[reuseTurns] = suffix.turns[0]
  } else {
    turns = new Array<Turn>(reuseTurns + suffix.turns.length)
    for (let index = 0; index < reuseTurns; index += 1) turns[index] = cache.turns[index]
    for (let index = 0; index < suffix.turns.length; index += 1) {
      turns[reuseTurns + index] = suffix.turns[index]
    }
  }

  const previousMetadata = userMetadataForTurns(cache.turns)
  const previousSuffixTimestamps = timestampsInRange(cache.turns, reuseTurns, (turn) => turn.user)
  const nextSuffixTimestamps = timestampsInRange(suffix.turns, 0, (turn) => turn.user)
  const { changed: timestampsChanged, timestampCounts } = adjustTimestampCounts(
    previousMetadata.timestampCounts,
    previousSuffixTimestamps,
    nextSuffixTimestamps
  )
  let lastUserTurnIndex = -1
  for (let index = turns.length - 1; index >= reuseTurns; index -= 1) {
    if (turns[index]?.user) {
      lastUserTurnIndex = index
      break
    }
  }
  if (lastUserTurnIndex < 0 && previousMetadata.lastUserTurnIndex < reuseTurns) {
    lastUserTurnIndex = previousMetadata.lastUserTurnIndex
  } else if (lastUserTurnIndex < 0) {
    for (let index = reuseTurns - 1; index >= 0; index -= 1) {
      if (turns[index]?.user) {
        lastUserTurnIndex = index
        break
      }
    }
  }
  const userCount = previousMetadata.userCount - previousSuffixTimestamps.length + nextSuffixTimestamps.length
  const metadata = timestampsChanged ||
    userCount !== previousMetadata.userCount ||
    lastUserTurnIndex !== previousMetadata.lastUserTurnIndex
    ? { userCount, timestampCounts, lastUserTurnIndex }
    : previousMetadata
  userMetadataByTurns.set(turns, metadata)

  const previousRoundMetadata = roundMetadataForTurns(cache.turns)
  const previousRoundTimestamps = timestampsInRange(cache.turns, reuseTurns, (turn) => turn.roundBreak)
  const nextRoundTimestamps = timestampsInRange(suffix.turns, 0, (turn) => turn.roundBreak)
  const { changed: roundTimestampsChanged, timestampCounts: roundTimestampCounts } = adjustTimestampCounts(
    previousRoundMetadata.timestampCounts,
    previousRoundTimestamps,
    nextRoundTimestamps
  )
  const roundCount = previousRoundMetadata.roundCount - previousRoundTimestamps.length + nextRoundTimestamps.length
  const roundMetadata = roundTimestampsChanged || roundCount !== previousRoundMetadata.roundCount
    ? { roundCount, timestampCounts: roundTimestampCounts }
    : previousRoundMetadata
  roundMetadataByTurns.set(turns, roundMetadata)

  let starts: number[]
  if (
    reuseTurns === cache.turns.length - 1 &&
    suffix.starts.length === 1 &&
    cache.starts[reuseTurns] === rebuildFrom
  ) {
    starts = cache.starts
  } else {
    starts = new Array<number>(reuseTurns + suffix.starts.length)
    for (let index = 0; index < reuseTurns; index += 1) starts[index] = cache.starts[index]
    for (let index = 0; index < suffix.starts.length; index += 1) {
      starts[reuseTurns + index] = suffix.starts[index] + rebuildFrom
    }
  }

  const nextBuild: TurnBuild = { items, turns, starts }
  rememberBuild(nextBuild)
  turnChanges.set(turns, { base: new WeakRef(cache.turns), firstChangedIndex: reuseTurns })
  return turns
}
