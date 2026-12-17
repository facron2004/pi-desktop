import { previousThreadSnapshot, type BashItem, type ThreadItem, type ToolItem } from './thread'
import { commandSummary } from './tools'

/**
 * The command registry.
 *
 * The rail used to be a visibility filter over the active conversation's shell
 * tool calls: a row appeared after a two-second grace and left thirty seconds
 * after it finished, so a command had no identity beyond its row. This module
 * gives the shell call itself a task object: a stable key (`toolCallId` for an
 * agent call, the command's moment for an inline `!`), one lifetime, and one
 * state that the rail, the Commands page and the notifications all read.
 *
 * The object is still a projection of the transcript — events remain the source
 * of truth. Nothing here is stored, and no second reducer exists: a task is what
 * a shell item means, computed from the item and the run it belongs to.
 */

/** How long a live command must run before the rail calls it a task. */
export const TASK_LIVE_GRACE_MS = 2_000
/** How many finished commands the rail's Recent group keeps on screen. */
export const TASK_RECENT_LIMIT = 3
/** How many live commands from other conversations the rail may show. */
export const TASK_ELSEWHERE_LIMIT = 2
/** A backstop for the page's index, not a lifetime: a task outlives its row. */
export const TASK_INDEX_LIMIT = 500

/** Who started the command. */
export type TaskSource = 'agent' | 'you'

/**
 * How a shell command ended.
 *
 * `unrecorded` is the honest answer for a command the run never reported an end
 * for: the process died, or Pi settled while its tool was still marked running.
 * It is not `stopped` — nobody stopped it — and it is not `failed` — there is no
 * failure to point at.
 */
export type TaskState =
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'interrupted'
  | 'unrecorded'

/** Which conversation, and which command inside it. */
export interface TaskTarget {
  sessionKey: string
  /** `toolCallId` for an agent call; `you:<timestamp>:<hash>#n` for an inline one. */
  taskKey: string
}

/** One shell call, as the rail and the Commands page read it. */
export interface TaskRecord {
  target: TaskTarget
  source: TaskSource
  toolName: 'bash' | 'powershell'
  /** The transcript item the live output is patched on. */
  itemId: string
  command: string
  label: string
  state: TaskState
  startedAt?: number
  finishedAt?: number
  durationMs?: number
  exitCode?: number
  /** The newest partial output of a running command. */
  progress?: string
  /** Only inline command deltas carry an incrementally maintained line count. */
  outputLines?: number
  /** The recorded output of a finished command. */
  result?: string
  resultTruncated?: boolean
  resultChars?: number
  resultLoading?: boolean
  resultLoadFailed?: boolean
  /** An inline `!!` command: it is never written into a reopened transcript. */
  sessionOnly?: boolean
  /** An inline command's recorded output was longer than the session kept. */
  truncated?: boolean
  fullOutputPath?: string
  fullOutputError?: string
  /** When the live row may appear: a running command only after the grace. */
  visibleAt: number
  /** The command ran at least the live grace, so it was a task on screen. */
  qualified: boolean
  /** The conversation's name, set only by the cross-conversation projection. */
  sessionName?: string
}

/** The run a thread is in, as the registry needs it to read a stale row. */
export interface TaskThreadContext {
  sessionKey: string
  /** The conversation's run has settled; a still-running tool is unrecorded. */
  settled?: boolean
  runId?: string
  outcome?: 'completed' | 'aborted' | 'failed'
}

/** The state word the rail and the page wear. */
export const TASK_STATE_LABEL: Record<TaskState, string> = {
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  stopped: 'Stopped',
  interrupted: 'Interrupted',
  unrecorded: 'No result recorded'
}

/** The signal a row wears: the lamp has four inks, the state has six words. */
export function signalStatusOf(state: TaskState): 'running' | 'ok' | 'error' | 'aborted' {
  if (state === 'running') return 'running'
  if (state === 'completed') return 'ok'
  if (state === 'failed') return 'error'
  return 'aborted'
}

export function isFinishedState(state: TaskState): boolean {
  return state !== 'running'
}

/** A stable, short digest of a command, for the inline key. */
export function fnv1a(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

/** The key an inline command is known by inside its conversation. */
export function inlineTaskKey(timestamp: number, command: string, occurrence: number): string {
  return occurrenceKey(`you:${timestamp}:${fnv1a(command)}`, occurrence)
}

function occurrenceKey(base: string, occurrence: number): string {
  return occurrence > 0 ? `${base}#${occurrence}` : base
}

function commandOf(item: ToolItem | BashItem): string {
  if (item.kind === 'bash') return item.command
  const command = item.args.command
  return typeof command === 'string' ? command : ''
}

function durationOf(item: ToolItem | BashItem): number | undefined {
  if (item.kind === 'bash') return item.durationMs
  if (typeof item.durationMs === 'number') return item.durationMs
  if (item.startedAt !== undefined && item.finishedAt !== undefined) {
    return Math.max(0, item.finishedAt - item.startedAt)
  }
  return undefined
}

function agentState(item: ToolItem, ctx: TaskThreadContext): TaskState {
  if (item.status === 'running') {
    // A settled run with a tool still marked running has no end record: Pi
    // settled (or died) before the tool reported one. Calling it stopped would
    // claim a stop nobody asked for; calling it failed would invent a failure.
    if (ctx.settled) return 'unrecorded'
    return 'running'
  }
  if (item.status === 'aborted') return item.interrupted ? 'interrupted' : 'stopped'
  return item.status === 'ok' ? 'completed' : 'failed'
}

function inlineState(item: BashItem, ctx: TaskThreadContext): TaskState {
  if (item.cancelled) return 'stopped'
  if (item.exitCode === undefined) return ctx.settled ? 'unrecorded' : 'running'
  return item.exitCode === 0 ? 'completed' : 'failed'
}

/**
 * The command's record, or `undefined` when the item is not a shell command we
 * would ever show. A proposal never ran, so it is not a task.
 */
function readToolRecord(
  item: ToolItem,
  ctx: TaskThreadContext
): TaskRecord | undefined {
  if (!isCommand(item)) return undefined
  if (item.status === 'proposed') return undefined
  const command = commandOf(item)
  if (!command.trim()) return undefined
  const state = agentState(item, ctx)
  const durationMs = durationOf(item)
  const finished = state !== 'running'
  return {
    target: { sessionKey: ctx.sessionKey, taskKey: item.toolCallId || item.id },
    source: 'agent',
    toolName: item.toolName,
    itemId: item.id,
    command,
    label: commandSummary(command),
    state,
    startedAt: item.startedAt,
    finishedAt: item.finishedAt,
    durationMs,
    exitCode: item.exitCode,
    progress: item.progress,
    result: item.result,
    resultTruncated: item.resultTruncated,
    resultChars: item.resultChars,
    resultLoading: item.resultLoading,
    resultLoadFailed: item.resultLoadFailed,
    visibleAt: item.startedAt !== undefined ? item.startedAt + TASK_LIVE_GRACE_MS : 0,
    // A finished command was on screen as a task only if it outlived the grace.
    qualified: finished && durationMs !== undefined && durationMs >= TASK_LIVE_GRACE_MS
  }
}

function readInlineRecord(
  item: BashItem,
  ctx: TaskThreadContext,
  taskKey: string
): TaskRecord | undefined {
  const command = item.command
  if (!command.trim()) return undefined
  const state = inlineState(item, ctx)
  const durationMs = durationOf(item)
  const finished = state !== 'running'
  const startedAt = item.startedAt ?? item.timestamp
  return {
    target: { sessionKey: ctx.sessionKey, taskKey },
    source: 'you',
    toolName: 'bash',
    itemId: item.id,
    command,
    label: commandSummary(command),
    state,
    startedAt,
    finishedAt: item.finishedAt,
    durationMs,
    exitCode: item.exitCode,
    progress: finished ? undefined : item.output,
    outputLines: item.outputLines,
    result: item.output,
    sessionOnly: item.excludeFromContext === true,
    truncated: item.truncated,
    fullOutputPath: item.fullOutputPath,
    fullOutputError: item.fullOutputError,
    visibleAt: startedAt + TASK_LIVE_GRACE_MS,
    qualified: finished && durationMs !== undefined && durationMs >= TASK_LIVE_GRACE_MS
  }
}

const recordCache = new WeakMap<readonly ThreadItem[], Map<string, TaskRecord[]>>()

function isCommand(item: ThreadItem | undefined): item is BashItem | (ToolItem & { toolName: TaskRecord['toolName'] }) {
  return item?.kind === 'bash' ||
    (item?.kind === 'tool' && (item.toolName === 'bash' || item.toolName === 'powershell'))
}

function updateCommands(items: readonly ThreadItem[], key: string, ctx: TaskThreadContext): TaskRecord[] | undefined {
  const previous = previousThreadSnapshot(items)
  if (!previous) return undefined
  const { base, firstChangedIndex } = previous
  const records = recordCache.get(base)?.get(key)
  if (!records) return undefined
  const end = Math.max(base.length, items.length)
  // Walk the changed suffix backwards: the record order is the thread order.
  // A change in membership needs a fresh projection, including occurrence
  // numbers for identical inline commands. Output alone keeps those keys.
  let row = records.length - 1
  let updated: TaskRecord[] | undefined
  for (let i = end - 1; i >= firstChangedIndex; i--) {
    const before = base[i]
    const after = items[i]
    if (!isCommand(before)) {
      if (before !== after && isCommand(after)) return undefined
      continue
    }
    if ((before.kind === 'tool' && before.status === 'proposed') || !commandOf(before).trim()) {
      if (before !== after) return undefined
      continue
    }
    if (before === after) {
      row--
      continue
    }
    if (!after || before.kind !== after.kind || before.id !== after.id || records[row]?.itemId !== before.id) {
      return undefined
    }
    let record: TaskRecord | undefined
    if (before.kind === 'bash' && after.kind === 'bash') {
      if (before.timestamp !== after.timestamp || before.command !== after.command) return undefined
      record = readInlineRecord(after, ctx, records[row].target.taskKey)
    } else if (after.kind === 'tool') {
      record = readToolRecord(after, ctx)
    }
    if (!record) return undefined
    updated ??= records.slice()
    updated[row--] = record
  }
  return updated ?? records
}

function contextKey(ctx: TaskThreadContext): string {
  return `${ctx.sessionKey}\u0000${ctx.settled ? '1' : '0'}\u0000${ctx.runId ?? ''}\u0000${ctx.outcome ?? ''}`
}

/**
 * The conversation's commands, oldest first.
 *
 * This is the only implementation: the rail's three groups, the Commands page's
 * index and its detail all read these records, so a row and the page it opens
 * cannot disagree about a state or a clock.
 */
export function taskRecordsOfThread(
  items: readonly ThreadItem[],
  ctx: TaskThreadContext
): TaskRecord[] {
  let byContext = recordCache.get(items)
  if (!byContext) {
    byContext = new Map()
    recordCache.set(items, byContext)
  }
  const key = contextKey(ctx)
  const cached = byContext.get(key)
  if (cached) return cached
  const previous = updateCommands(items, key, ctx)
  if (previous) {
    byContext.set(key, previous)
    return previous
  }

  const records: TaskRecord[] = []
  // Two identical inline commands in one conversation are two tasks: the moment
  // plus the command names the first, and the occurrence names the second.
  const inlineOccurrences = new Map<string, number>()
  for (const item of items) {
    if (item.kind === 'tool') {
      const record = readToolRecord(item, ctx)
      if (record) records.push(record)
      continue
    }
    if (item.kind !== 'bash') continue
    const base = inlineTaskKey(item.timestamp, item.command, 0)
    const occurrence = inlineOccurrences.get(base) ?? 0
    inlineOccurrences.set(base, occurrence + 1)
    const record = readInlineRecord(item, ctx, occurrenceKey(base, occurrence))
    if (record) records.push(record)
  }
  byContext.set(key, records)
  return records
}

/** The commands still running, oldest first. */
export function liveTasks(records: readonly TaskRecord[]): TaskRecord[] {
  return records.filter((record) => record.state === 'running')
}

/** The newest finished commands that were once live on screen. */
export function recentTasks(records: readonly TaskRecord[], limit = TASK_RECENT_LIMIT): TaskRecord[] {
  if (!Number.isInteger(limit) || limit < 0 || limit > 16) {
    return records
      .filter((record) => record.state !== 'running' && record.qualified)
      .sort((left, right) => (right.finishedAt ?? 0) - (left.finishedAt ?? 0))
      .slice(0, limit)
  }
  if (!limit) return []
  // The rail normally keeps three rows. Walk backwards so most earlier
  // commands fall below the cutoff, even when a long command finished late.
  const recent: TaskRecord[] = []
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]
    if (record.state === 'running' || !record.qualified) continue
    const finished = record.finishedAt ?? 0
    if (recent.length === limit && finished < (recent[limit - 1].finishedAt ?? 0)) continue
    // Earlier input wins equal timestamps, matching a stable descending sort.
    let at = Math.min(recent.length, limit - 1)
    while (at && (recent[at - 1].finishedAt ?? 0) <= finished) {
      recent[at] = recent[at - 1]
      at--
    }
    recent[at] = record
  }
  return recent
}

/** The rows a rail drawn at `now` shows as live. */
export function visibleLiveTasks(records: readonly TaskRecord[], now: number): TaskRecord[] {
  return records.filter((record) => record.state === 'running' && record.visibleAt <= now)
}

/** How long a finished background task keeps its row before leaving the rail. */
export const TASK_LINGER_MS = 30_000

/**
 * The rows the task rail shows at `now`.
 *
 * The rail is the original glance over this conversation's agent shell work: a
 * live command appears after the two-second grace, and a finished one stays for
 * the linger only when it outlived the grace while it ran. Inline `!` commands
 * and other conversations belong to the registry and the Commands page, not
 * the rail.
 */
export function backgroundTasksAt(records: readonly TaskRecord[], now: number): TaskRecord[] {
  const rows: TaskRecord[] = []
  for (const record of records) {
    if (record.source !== 'agent') continue
    if (record.state === 'running') {
      if (record.visibleAt <= now) rows.push(record)
      continue
    }
    if (!record.qualified || record.finishedAt === undefined) continue
    if (now < record.finishedAt + TASK_LINGER_MS) rows.push(record)
  }
  return rows
}

/** Whether the rail still has a clock to tick: live work or a lingering row. */
export function backgroundTasksTicking(records: readonly TaskRecord[], now: number): boolean {
  return records.some((record) => {
    if (record.source !== 'agent') return false
    if (record.state === 'running') return true
    return record.qualified && record.finishedAt !== undefined && record.finishedAt + TASK_LINGER_MS > now
  })
}

/**
 * One command by its target, from the thread it belongs to.
 *
 * The target carries the conversation, because a rail row in one conversation
 * can point at a command in another; the caller resolves the thread.
 */
export function findTaskRecord(
  records: readonly TaskRecord[],
  target: TaskTarget | null | undefined
): TaskRecord | undefined {
  if (!target) return undefined
  return records.find((record) => record.target.taskKey === target.taskKey)
}

interface LoadedThread {
  items: readonly ThreadItem[]
  run?: Omit<TaskThreadContext, 'sessionKey'>
}

function recordsForLoadedThread(key: string, thread: LoadedThread): TaskRecord[] {
  return taskRecordsOfThread(thread.items, {
    sessionKey: key,
    settled: thread.run?.settled,
    runId: thread.run?.runId,
    outcome: thread.run?.outcome
  })
}

/**
 * The live commands of the other loaded conversations.
 *
 * The scope is honest: only conversations this window has loaded exist here, and
 * only their live work. A finished command in another conversation is not news
 * the rail can carry (the notification is the separate, opt-in door), and a
 * cross-restart index is another project.
 */
export function tasksAcrossThreads(
  threads: Record<string, LoadedThread>,
  options: {
    currentKey: string
    nameOf?: (key: string) => string
    /** Side-chat keys are another surface's conversations. */
    exclude?: (key: string) => boolean
    limit?: number
  }
): TaskRecord[] {
  const limit = options.limit ?? TASK_ELSEWHERE_LIMIT
  if (limit === 0) return []
  const live: TaskRecord[] = []
  for (const [key, thread] of Object.entries(threads)) {
    // A settled run projects unfinished calls as unrecorded, never running.
    if (!thread || thread.run?.settled || key === options.currentKey || isSideSessionKey(key) || options.exclude?.(key)) continue
    for (const record of recordsForLoadedThread(key, thread)) {
      if (record.state === 'running') live.push(record)
    }
  }
  // Resolving a title can search the session library and walk a transcript.
  // Only the visible rows need names, and two may share one conversation.
  const names = new Map<string, string>()
  live.sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0))
  return live.slice(0, limit).map(record => {
    const key = record.target.sessionKey
    const sessionName = names.get(key) ?? options.nameOf?.(key) ?? ''
    names.set(key, sessionName)
    return { ...record, sessionName }
  })
}

/**
 * Every command of every loaded conversation. Without a title resolver retain
 * the original records so the page can name only the rows it displays.
 */
export function taskRecordsAcrossThreads(
  threads: Record<string, LoadedThread>,
  options: {
    nameOf?: (key: string) => string
    exclude?: (key: string) => boolean
  } = {}
): TaskRecord[] {
  const rows: TaskRecord[] = []
  for (const [key, thread] of Object.entries(threads)) {
    if (!thread) continue
    if (options.exclude?.(key)) continue
    if (isSideSessionKey(key)) continue
    const records = recordsForLoadedThread(key, thread)
    if (!records.length) continue
    const name = options.nameOf?.(key)
    for (const record of records) {
      rows.push(name === undefined ? record : { ...record, sessionName: name })
    }
  }
  return rows
}

/** A side-chat session's storage key, as the main process writes it. */
export function isSideSessionKey(key: string): boolean {
  return key.startsWith('draft:side:') || /[\\/]_side-chats[\\/]/.test(key)
}

/** The page's index: every command, newest first, bounded. */
export function taskIndex(records: readonly TaskRecord[], limit = TASK_INDEX_LIMIT): TaskRecord[] {
  const newest = (left: TaskRecord, right: TaskRecord) => (right.startedAt ?? 0) - (left.startedAt ?? 0)
  if (!Number.isInteger(limit) || limit < 0 || records.length <= limit * 2) {
    return records.slice().sort(newest).slice(0, limit)
  }
  if (!limit) return []
  // A single transcript often already runs oldest to newest. If the cutoff
  // splits a tie, keep the first members of the tie, not the last ones.
  let i = 1
  while (i < records.length && (records[i - 1].startedAt ?? 0) <= (records[i].startedAt ?? 0)) i++
  if (i === records.length) {
    const start = records.length - limit
    const time = records[start].startedAt ?? 0
    let first = start
    while (first > 0 && (records[first - 1].startedAt ?? 0) === time) first--
    const page = records.slice(start)
    for (let offset = 0; first < start && offset < limit && (page[offset].startedAt ?? 0) === time; offset++) {
      page[offset] = records[first + offset]
    }
    return page.sort(newest)
  }
  // Keep at most two pages of candidates. Stable sorting each batch keeps
  // earlier records ahead of later ties, including ties at the cutoff.
  const candidates: TaskRecord[] = []
  let cutoff: number | undefined
  for (const record of records) {
    if (cutoff !== undefined && (record.startedAt ?? 0) <= cutoff) continue
    candidates.push(record)
    if (candidates.length === limit * 2) {
      candidates.sort(newest)
      candidates.length = limit
      cutoff = candidates[limit - 1].startedAt ?? 0
    }
  }
  return candidates.sort(newest).slice(0, limit)
}
