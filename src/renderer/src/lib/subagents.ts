import type {
  AgentMessage,
  ContentBlock,
  SubagentTaskProgress,
  SubagentTaskStatus
} from '@shared/types'
import { indexedToolPosition, type ThreadItem, type ToolItem } from './thread'

/** The four token kinds a child reports, kept apart so a parent can total them. */
export interface SubagentTokenUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface SubagentTreeTask extends Omit<SubagentTaskProgress, 'status'> {
  id: string
  status: SubagentTaskStatus | 'proposed' | 'dispatched'
  source?: 'swarm'
  /** Optional turn id emitted by Swarm tools so `swarm_collect` can settle `wait: false` dispatches. */
  turnId?: string
  /** Token usage the child reported, for the compact row metrics. */
  tokens?: number
  /**
   * The same reading split by kind. The conversation's usage card folds these
   * into its own rows, so a subagent is not a second, unaddable number.
   */
  tokenUsage?: SubagentTokenUsage
  cost?: number
}

export interface SubagentCall {
  id: string
  tasks: SubagentTreeTask[]
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function time(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function numberOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function statusOf(tool: ToolItem, result: Record<string, unknown>): SubagentTreeTask['status'] {
  if (tool.status === 'proposed') return 'proposed'
  // A sibling can still be running after this task finishes. Likewise, a
  // parent abort must not change a child that already completed successfully.
  if (result.status === 'completed' || result.status === 'failed' || result.status === 'aborted' || result.status === 'timed_out') {
    return result.status
  }
  // A stopped parent makes every unfinished child aborted even if a late
  // progress update still says it was running.
  if (tool.status === 'aborted') return 'aborted'
  // Live batches can be observed while the parent tool node is already `ok`
  // (for example a persisted update); the per-task status is newer than the
  // parent node's terminal state.
  if (result.status === 'queued' || result.status === 'running') return result.status
  if (result.aborted || result.stopReason === 'aborted') return 'aborted'
  if (typeof result.exitCode === 'number' && result.exitCode !== -1) {
    return result.exitCode === 0 && result.stopReason !== 'error' ? 'completed' : 'failed'
  }
  if (tool.status === 'error') return 'failed'
  if (tool.status === 'ok') return 'completed'
  // Old sessions did not record explicit task states; -1 meant a live child.
  return result.exitCode === -1 ? 'running' : 'queued'
}

const subagentCallCache = new WeakMap<ToolItem, SubagentCall>()

export function isDelegationTool(name: string): boolean {
  return name === 'subagent' || name === 'swarm_task' || name === 'swarm_message'
}

function findMatchingSwarmWorker(
  workers: readonly Record<string, unknown>[],
  name: string | undefined,
  task: string | undefined
): Record<string, unknown> | undefined {
  if (!name) return undefined
  if (task) {
    const exact = workers.find((entry) => entry.name === name && entry.task === task)
    if (exact) return exact
    // Grouped backlog turns (`groupSize > 1`) join their individual briefings with ` · `.
    const grouped = workers.find(
      (entry) =>
        entry.name === name &&
        typeof entry.task === 'string' &&
        entry.task.split(' · ').some((part) => part.trim() === task)
    )
    if (grouped) return grouped
  }
  return undefined
}

/** A batch keeps the submission order even if a later worker finishes first. */
function swarmAssignment(item: ToolItem, id: string): SubagentCall {
  const batch = item.toolName === 'swarm_task' && Array.isArray(item.args.tasks) ? item.args.tasks : undefined
  const requested: Record<string, unknown>[] = batch ? batch.map(record) : [item.args]
  if (batch && Array.isArray(item.args.backlog)) {
    for (const task of item.args.backlog) requested.push({ task })
  }
  const details = record(item.details)
  const workers = Array.isArray(details.workers) ? details.workers.map(record) : []
  const assignments = Array.isArray(details.assignments) ? details.assignments : []
  const tasks = requested.map((args, index): SubagentTreeTask => {
    const result = batch ? record(assignments[index]) : {}
    const name = (text(args.name) ?? text(result.name))?.trim().toLowerCase()
    const task = (text(args.task) || text(args.message))?.trim()
    const worker = findMatchingSwarmWorker(workers, name, task)
    const turnId = text(batch ? result.turnId : details.turnId)
    let status = statusOf(item, result)
    if (!batch && item.status === 'running' && worker?.status === 'working') status = 'running'
    if (result.status === 'dispatched' || (!batch && item.status === 'ok' && item.args.wait === false)) status = 'dispatched'
    let report = item.result
    if (batch) {
      const start = time(result.start)
      const end = time(result.end)
      report = start !== undefined && end !== undefined && start >= 0 && end >= start
        ? item.result?.slice(start, end) : undefined
    }
    return {
      id: id + ':' + index,
      source: 'swarm',
      ...(turnId ? { turnId } : {}),
      task: task || name || 'Swarm',
      label: name,
      cwd: '',
      status,
      model: text(worker?.model),
      activity: status === 'running' ? text(worker?.activity) : undefined,
      toolName: status === 'running' ? text(worker?.toolName) : undefined,
      progressText: status === 'running' ? text(worker?.progressText) : undefined,
      startedAt: time(result.startedAt) ?? item.startedAt,
      finishedAt: status === 'dispatched' ? time(result.finishedAt) : (time(result.finishedAt) ?? item.finishedAt),
      output: status === 'completed' || status === 'dispatched' ? report : undefined,
      errorMessage: status === 'failed' ? report ?? (assignments.length ? undefined : item.result) : undefined
    }
  })
  return { id, tasks }
}

/** Parse one subagent tool item once; unchanged nodes reuse the cached object. */
export function subagentCallOf(item: ToolItem): SubagentCall {
  const cached = subagentCallCache.get(item)
  if (cached) return cached
  const id = item.toolCallId || item.id
  if (item.toolName !== 'subagent') {
    const call = swarmAssignment(item, id)
    subagentCallCache.set(item, call)
    return call
  }
  const details = record(item.details)
  const results = Array.isArray(details.results) ? details.results.map(record) : []
  const requested = Array.isArray(item.args.tasks) ? item.args.tasks.map(record) : [item.args]
  const count = Math.max(requested.length, results.length, 1)
  const call: SubagentCall = {
    id,
    tasks: Array.from({ length: count }, (_, index) => {
      const result = results[index] ?? {}
      const args = requested[index] ?? {}
      const status = statusOf(item, result)
      const usage = record(result.usage)
      return {
        id: `${id}:${index}`,
        task: text(result.task) || text(args.task) || 'Subagent',
        label: text(result.label) || text(args.label),
        cwd: text(result.cwd) || text(args.cwd) || text(item.args.cwd) || '',
        status,
        model: text(result.model) || text(item.args.model),
        activity: status === 'running' ? text(result.activity) : undefined,
        toolName: status === 'running' ? text(result.toolName) : undefined,
        progressText: status === 'running' ? text(result.progressText) : undefined,
        startedAt: time(result.startedAt),
        finishedAt: time(result.finishedAt) ?? (status === 'aborted' ? item.finishedAt : undefined),
        tokens: usage.input !== undefined || usage.output !== undefined
          ? numberOf(usage.input) + numberOf(usage.output) + numberOf(usage.cacheRead) + numberOf(usage.cacheWrite)
          : undefined,
        tokenUsage: usage.input !== undefined ||
          usage.output !== undefined ||
          usage.cacheRead !== undefined ||
          usage.cacheWrite !== undefined
          ? {
              input: numberOf(usage.input),
              output: numberOf(usage.output),
              cacheRead: numberOf(usage.cacheRead),
              cacheWrite: numberOf(usage.cacheWrite)
            }
          : undefined,
        cost: typeof usage.cost === 'number' ? usage.cost : undefined,
        messages: Array.isArray(result.messages) ? result.messages as AgentMessage[] : undefined,
        messagesTruncated: result.messagesTruncated === true,
        output: text(result.output) || (count === 1 ? item.result : undefined),
        errorMessage: text(result.errorMessage) || (status === 'failed' ? text(result.stderr) : undefined)
      }
    })
  }
  subagentCallCache.set(item, call)
  return call
}

/** Derive the tree from tool nodes, shared by live progress and session replay. */
export function subagentCalls(items: readonly ThreadItem[]): SubagentCall[] {
  const calls: SubagentCall[] = []
  for (const item of items) {
    if (item.kind !== 'tool' || !isDelegationTool(item.toolName)) continue
    calls.push(subagentCallOf(item))
  }
  return calls
}

/* ------------------------------------------------------------------ *
 * The title badge's projection
 *
 * The badge beside the conversation title and the task rail read the very
 * same tool nodes. Everything below is derived from `subagentCalls`, so a
 * live progress update reaches the badge without a second store of state.
 * ------------------------------------------------------------------ */

const TERMINAL_STATUSES = new Set<SubagentTreeTask['status']>([
  'completed', 'failed', 'aborted', 'timed_out'
])

/** Every child task of one conversation, in the order the calls appeared. */
export function subagentTasks(items: readonly ThreadItem[]): SubagentTreeTask[] {
  return subagentCalls(items).flatMap((call) => call.tasks)
}

/** The child the main stage is showing: one task of one conversation. */
export interface SubagentSelection {
  /** The conversation whose transcript carries the delegation row. */
  sessionKey: string
  taskId: string
}

// History may have no live reducer index. Only index its delegations, on demand.
const replayDelegations = new WeakMap<readonly ThreadItem[], Map<string, ToolItem>>()

function delegationRow(items: readonly ThreadItem[], callId: string): ToolItem | undefined {
  const index = indexedToolPosition(items, callId)
  if (index !== undefined) {
    const row = items[index]
    return row?.kind === 'tool' && (row.toolCallId || row.id) === callId && isDelegationTool(row.toolName)
      ? row : undefined
  }
  let rows = replayDelegations.get(items)
  if (!rows) {
    rows = new Map()
    for (const row of items) {
      if (row.kind !== 'tool' || !isDelegationTool(row.toolName)) continue
      const id = row.toolCallId || row.id
      if (!rows.has(id)) rows.set(id, row)
    }
    replayDelegations.set(items, rows)
  }
  return rows.get(callId)
}

// The title and stage repeatedly request one selection between transcript
// updates. Keep only the most recent hit per immutable thread snapshot.
const selectedChild = new WeakMap<readonly ThreadItem[], { item: ToolItem; task: SubagentTreeTask }>()

// A child ID ends with its position in the call. Provider call IDs may
// themselves contain colons. Use the current snapshot's row on every lookup.
function taskOwner(items: readonly ThreadItem[] | undefined, taskId: string) {
  if (!items) return undefined
  const previous = selectedChild.get(items)
  if (previous?.task.id === taskId) return previous
  const split = taskId.lastIndexOf(':')
  if (split < 0) return undefined
  const item = delegationRow(items, taskId.slice(0, split))
  if (!item) return undefined
  const index = Number(taskId.slice(split + 1))
  const task = subagentCallOf(item).tasks[index]
  if (task?.id !== taskId) return undefined
  const owner = { item, task }
  selectedChild.set(items, owner)
  return owner
}

/** One child task of a conversation, by id. */
export function findSubagentTask(
  items: readonly ThreadItem[] | undefined,
  taskId: string
): SubagentTreeTask | undefined {
  return taskOwner(items, taskId)?.task
}

export interface SubagentTaskToolRef {
  toolCallId: string
  detailsTruncated: boolean
  resultTruncated: boolean
  resultLoading: boolean
  resultLoadFailed: boolean
}

/**
 * The delegation tool row that owns a child task.
 *
 * A reopened conversation carries the row without the children's transcripts,
 * so opening one has to find the row before it can ask for the rest.
 */
export function subagentTaskTool(
  items: readonly ThreadItem[] | undefined,
  taskId: string
): SubagentTaskToolRef | undefined {
  const item = taskOwner(items, taskId)?.item
  if (!item?.toolCallId) return undefined
  return {
    toolCallId: item.toolCallId,
    detailsTruncated: item.detailsTruncated === true,
    resultTruncated: item.resultTruncated === true,
    resultLoading: item.resultLoading === true,
    resultLoadFailed: item.resultLoadFailed === true
  }
}

/** Only a task that still occupies a worker slot is in flight. */
export function isActiveSubagent(task: SubagentTreeTask): boolean {
  return task.status === 'running' || task.status === 'queued'
}

export interface SubagentSummary {
  total: number
  active: number
  finished: number
}

export function summarizeSubagents(tasks: readonly SubagentTreeTask[]): SubagentSummary {
  let active = 0
  let finished = 0
  for (const task of tasks) {
    if (isActiveSubagent(task)) active += 1
    if (TERMINAL_STATUSES.has(task.status)) finished += 1
  }
  return { total: tasks.length, active, finished }
}

const PREVIEW_LIMIT = 240

/** One line is all the badge's list has room for. */
function clipPreview(value: string): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  return flat.length > PREVIEW_LIMIT
    ? `${flat.slice(0, PREVIEW_LIMIT - 1)}…`
    : flat
}

function activityOf(task: SubagentTreeTask): string {
  return [task.activity, task.toolName]
    .filter((part): part is string => Boolean(part))
    .join(' · ')
}

/**
 * The last thing the child actually said. Thinking, tool calls and images are
 * not its answer, and an older assistant message is not the newest one.
 */
function lastAssistantText(messages: readonly AgentMessage[] | undefined): string {
  if (!messages) return ''
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role !== 'assistant') continue
    const content = message.content
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .filter((block): block is Extract<ContentBlock, { type: 'text' }> =>
              Boolean(block) && typeof block === 'object' && (block as ContentBlock).type === 'text')
            .map((block) => block.text ?? '')
            .join(' ')
        : ''
    if (text.trim()) return text
  }
  return ''
}

/**
 * A short look at what a child is doing or produced, for the title badge.
 *
 * A live tail wins while it runs, a failure explains itself, and a finished
 * child answers with its own last words. Nothing here invents content: an
 * empty source simply falls through to the next one.
 */
export function subagentPreview(task: SubagentTreeTask): string {
  const candidates: (string | undefined)[] = []
  if (task.status === 'running') {
    candidates.push(task.progressText, activityOf(task))
  }
  if (task.status === 'failed' || task.status === 'aborted' || task.status === 'timed_out') {
    candidates.push(task.errorMessage)
  }
  candidates.push(
    lastAssistantText(task.messages),
    task.output,
    activityOf(task),
    task.progressText
  )
  for (const candidate of candidates) {
    const preview = clipPreview(candidate ?? '')
    if (preview) return preview
  }
  return ''
}
