import type { ThreadItem, ToolItem } from './thread'
import { subagentCallOf, type SubagentTreeTask } from './subagents'

export type SwarmDisplayStatus = SwarmWorkerStatus | 'queued' | 'approval' | 'history'

/**
 * What the page should show for one worker.
 *
 * The same worker data means different things live and after the turn: a
 * running worker in a replayed conversation did finish, a worker blocked on a
 * tool approval dialog needs attention distinct from normal execution, and an
 * idle worker with a queue has work waiting even though its status says idle.
 */
export function displayStatusOf(worker: SwarmWorkerState, live: boolean): SwarmDisplayStatus {
  const active = isSwarmWorking(worker)
  if (!live && active) return 'history'
  if (live && worker.waitingApproval && (worker.status === 'working' || worker.status === 'starting')) {
    return 'approval'
  }
  if (live && worker.status === 'idle' && (worker.queued ?? 0) > 0) return 'queued'
  return worker.status
}

/** True when a worker failed, including a failed worker later retired by disband. */
export function isWorkerFailed(worker: SwarmWorkerState, live: boolean): boolean {
  return displayStatusOf(worker, live) === 'failed' || (worker.retired === true && worker.lastStatus === 'failed')
}

/** One task the lead handed to a worker, projected from its tool call. */
export interface SwarmAssignment {
  id: string
  worker: string
  task: string
  status: SubagentTreeTask['status']
  at?: number
  tokens?: number
  model?: string
  turnId?: string
  result: SubagentTreeTask
}

function normalizeSettledStatus(value: unknown): SubagentTreeTask['status'] | undefined {
  if (value === 'idle' || value === 'completed') return 'completed'
  if (value === 'failed') return 'failed'
  if (value === 'stopped' || value === 'aborted') return 'aborted'
  if (value === 'timed_out') return 'timed_out'
  return undefined
}

function extractWorkerSection(textValue: string | undefined, workerName: string): string | undefined {
  if (!textValue || !workerName) return undefined
  const prefix = `[${workerName}] `
  const sections = textValue.split('\n\n---\n\n')
  for (let index = sections.length - 1; index >= 0; index -= 1) {
    const section = sections[index]?.trim()
    if (section?.startsWith(prefix)) return section
  }
  return undefined
}

interface IndexedAssignment {
  itemIndex: number
  assignment: SwarmAssignment
}

function applyCollectSettlement(
  entries: IndexedAssignment[],
  collectIndex: number,
  collect: ToolItem
): void {
  if (collect.status !== 'ok' && collect.status !== 'error') return
  const details = record(collect.details)
  const settledList = Array.isArray(details.settled) ? details.settled : undefined
  const workerSnapshots = Array.isArray(details.workers)
    ? details.workers.map(normalizeWorker).filter((entry): entry is SwarmWorkerState => Boolean(entry))
    : []
  const snapshotByName = new Map(workerSnapshots.map((worker) => [worker.name.trim().toLowerCase(), worker]))
  const settledAt = collect.finishedAt ?? collect.timestamp

  if (settledList !== undefined) {
    for (const rawEntry of settledList) {
      const entry = record(rawEntry)
      const status = normalizeSettledStatus(entry.status)
      if (!status) continue
      const turnId = text(entry.turnId)
      const name = text(entry.name)?.trim().toLowerCase()
      let match: IndexedAssignment | undefined
      if (turnId) {
        match = entries.find(
          (candidate) =>
            candidate.itemIndex < collectIndex &&
            candidate.assignment.status === 'dispatched' &&
            candidate.assignment.turnId === turnId
        )
      }
      if (!match && name) {
        // Chronological match for legacy dispatches without turnId.
        // Never allow a settled entry with a different explicit turnId to hijack another turn.
        for (let index = entries.length - 1; index >= 0; index -= 1) {
          const candidate = entries[index]
          if (
            candidate.itemIndex < collectIndex &&
            candidate.assignment.status === 'dispatched' &&
            candidate.assignment.worker === name &&
            (!turnId || !candidate.assignment.turnId)
          ) {
            match = candidate
            break
          }
        }
      }
      if (!match) continue
      const finishedAt = numberOf(entry.finishedAt) ?? settledAt
      const start = numberOf(entry.start)
      const end = numberOf(entry.end)
      const sliced =
        start !== undefined && end !== undefined && start >= 0 && end >= start
          ? collect.result?.slice(start, end)
          : undefined
      const worker = name ? snapshotByName.get(name) : undefined
      const output = text(entry.output) ?? sliced ?? worker?.output ?? match.assignment.result.output
      const errorMessage =
        status === 'failed' || status === 'timed_out'
          ? text(entry.errorMessage) ?? sliced ?? worker?.errorMessage ?? match.assignment.result.errorMessage
          : undefined
      match.assignment = {
        ...match.assignment,
        status,
        at: finishedAt ?? match.assignment.at,
        result: {
          ...match.assignment.result,
          status,
          finishedAt: finishedAt ?? match.assignment.result.finishedAt,
          output: status === 'completed' ? output : undefined,
          errorMessage
        }
      }
    }
    return
  }

  // Fallback for legacy swarm_collect records without `details.settled`:
  // settle dispatched assignments for workers targeted by this collect that
  // have already returned to a terminal/idle state with an empty queue.
  if (workerSnapshots.length === 0) return
  const rawRequested = Array.isArray(collect.args?.names)
    ? collect.args.names
    : typeof collect.args?.name === 'string'
      ? [collect.args.name]
      : undefined
  const requestedNames = rawRequested
    ? new Set(
        rawRequested
          .filter((entry): entry is string => typeof entry === 'string')
          .map((entry) => entry.trim().toLowerCase())
          .filter(Boolean)
      )
    : undefined

  for (const worker of workerSnapshots) {
    const name = worker.name.trim().toLowerCase()
    if (requestedNames && requestedNames.size > 0 && !requestedNames.has(name)) continue
    if (isSwarmWorking(worker)) continue
    const status = normalizeSettledStatus(worker.status)
    if (!status) continue
    const finishedAt = worker.finishedAt ?? settledAt
    let attachedReport = false
    for (const candidate of entries) {
      if (candidate.itemIndex >= collectIndex) continue
      if (candidate.assignment.status !== 'dispatched' || candidate.assignment.worker !== name) continue
      const report = !attachedReport
        ? worker.output ?? extractWorkerSection(collect.result, worker.name)
        : undefined
      attachedReport = true
      candidate.assignment = {
        ...candidate.assignment,
        status,
        at: finishedAt ?? candidate.assignment.at,
        result: {
          ...candidate.assignment.result,
          status,
          finishedAt: finishedAt ?? candidate.assignment.result.finishedAt,
          output: status === 'completed' ? (report ?? candidate.assignment.result.output) : undefined,
          errorMessage: status === 'failed' ? (worker.errorMessage ?? report) : undefined
        }
      }
    }
  }
}

/** Every swarm_task / swarm_message in invocation order, newest first. */
export function swarmAssignments(items: readonly ThreadItem[]): SwarmAssignment[] {
  const indexed: IndexedAssignment[] = []
  // Newest call first. The workers in one call retain their submission order.
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.kind !== 'tool' || (item.toolName !== 'swarm_task' && item.toolName !== 'swarm_message')) continue
    const tasks = subagentCallOf(item).tasks
    // A worker can claim more work later in the same call.
    const display = Array.isArray(item.args.backlog) ? [...tasks].reverse() : tasks
    for (const task of display) {
      indexed.push({
        itemIndex: i,
        assignment: {
          id: task.id,
          worker: (task.label ?? '').trim(),
          task: task.task,
          status: task.status,
          at: task.finishedAt ?? task.startedAt,
          tokens: task.tokens,
          model: task.model,
          ...(task.turnId ? { turnId: task.turnId } : {}),
          result: task
        }
      })
    }
  }
  // Reconcile wait:false dispatches against subsequent swarm_collect calls in chronological order.
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (item.kind === 'tool' && item.toolName === 'swarm_collect') {
      applyCollectSettlement(indexed, i, item)
    }
  }
  return indexed.map((entry) => entry.assignment)
}

function workerMatchesAssignmentTask(workerTask: string | undefined, task: string): boolean {
  if (!workerTask) return false
  if (workerTask === task) return true
  return workerTask.split(' · ').some((part) => part.trim() === task)
}

/**
 * Overlay live worker state onto projected assignments.
 *
 * Tool results only snapshot `details.workers` at launch and settle, while
 * `uiStatuses` streams live `progressText`, `toolName`, `activity` and
 * `waitingApproval`. Overlaying the live roster keeps the assignment reader
 * (`SubagentConversation`) live during a run and closes `wait: false`
 * dispatches once the worker finishes even before `swarm_collect` runs.
 */
export function projectSwarmAssignments(
  assignments: readonly SwarmAssignment[],
  liveWorkers: readonly SwarmWorkerState[],
  live: boolean
): SwarmAssignment[] {
  if (!live || liveWorkers.length === 0 || assignments.length === 0) return [...assignments]
  const next = assignments.slice()
  const byName = new Map(liveWorkers.map((worker) => [worker.name.trim().toLowerCase(), worker]))

  for (const [key, worker] of byName) {
    if (worker.status === 'working' || worker.status === 'starting') {
      // Match every active assignment belonging to `worker.task` (including
      // all siblings of a `groupSize > 1` grouped backlog turn), falling back
      // to the single newest active assignment when none matches by text.
      const matchedIndices: number[] = []
      let fallbackIndex = -1
      for (let i = 0; i < next.length; i += 1) {
        const entry = next[i]
        if (entry.worker !== key) continue
        if (entry.status !== 'running' && entry.status !== 'dispatched' && entry.status !== 'queued') continue
        if (workerMatchesAssignmentTask(worker.task, entry.task)) {
          matchedIndices.push(i)
        } else if (fallbackIndex < 0) {
          fallbackIndex = i
        }
      }
      const targetIndices = matchedIndices.length > 0
        ? matchedIndices
        : fallbackIndex >= 0
          ? [fallbackIndex]
          : []
      for (const targetIndex of targetIndices) {
        const current = next[targetIndex]
        const promotedStatus: SubagentTreeTask['status'] =
          worker.status === 'working' && (current.status === 'queued' || current.status === 'dispatched')
            ? 'running'
            : current.status
        const liveActivity = worker.waitingApproval
          ? 'Waiting for approval'
          : worker.activity ?? current.result.activity
        const liveTool = worker.pendingApprovalTool ?? worker.toolName ?? current.result.toolName
        const liveProgress = worker.progressText || current.result.progressText
        next[targetIndex] = {
          ...current,
          status: promotedStatus,
          model: worker.model ?? current.model,
          result: {
            ...current.result,
            status: promotedStatus,
            ...(promotedStatus === 'running' ? { finishedAt: undefined } : {}),
            model: worker.model ?? current.result.model,
            activity: liveActivity,
            toolName: liveTool,
            progressText: liveProgress
          }
        }
      }
      continue
    }

    // Worker is no longer working and has an empty queue: reconcile finished
    // `wait: false` dispatches whose timestamp precedes the worker's finish.
    if (isSwarmWorking(worker) || worker.finishedAt === undefined) continue
    const settledStatus = normalizeSettledStatus(worker.status)
    if (!settledStatus) continue
    let attachedReport = false
    for (let i = 0; i < next.length; i += 1) {
      const current = next[i]
      if (current.worker !== key || current.status !== 'dispatched') continue
      const dispatchAt = current.result.startedAt ?? current.at
      if (dispatchAt !== undefined && worker.finishedAt < dispatchAt) continue
      const report = !attachedReport ? worker.output : undefined
      const errorMessage = !attachedReport ? worker.errorMessage : undefined
      attachedReport = true
      next[i] = {
        ...current,
        status: settledStatus,
        at: worker.finishedAt,
        model: worker.model ?? current.model,
        result: {
          ...current.result,
          status: settledStatus,
          finishedAt: worker.finishedAt,
          model: worker.model ?? current.result.model,
          output: settledStatus === 'completed' ? (report ?? current.result.output) : undefined,
          errorMessage: settledStatus === 'failed' ? (errorMessage ?? current.result.errorMessage) : undefined
        }
      }
    }
  }

  return next
}

export function assignmentsByWorker(assignments: readonly SwarmAssignment[]): Map<string, SwarmAssignment[]> {
  const lanes = new Map<string, SwarmAssignment[]>()
  // Iterate oldest first so a lane reads left to right like the work happened.
  for (const assignment of [...assignments].reverse()) {
    const key = assignment.worker || '—'
    const lane = lanes.get(key)
    if (lane) lane.push(assignment)
    else lanes.set(key, [assignment])
  }
  return lanes
}

export interface SwarmAssignmentCounts {
  total: number
  active: number
  queued: number
  completed: number
  failed: number
}

/**
 * What the header says the hand-overs are doing.
 *
 * `dispatched` is a `wait: false` hand-over that a worker took: it is in
 * flight, not waiting in a queue, so it counts as active while the team is
 * live. A closed session is a snapshot, so nothing is active there — a
 * replayed `running` or `dispatched` record says what was true then, not that
 * work is happening now.
 */
export function countAssignments(
  assignments: readonly SwarmAssignment[],
  live = true
): SwarmAssignmentCounts {
  const counts: SwarmAssignmentCounts = { total: assignments.length, active: 0, queued: 0, completed: 0, failed: 0 }
  for (const assignment of assignments) {
    if (assignment.status === 'running' || assignment.status === 'dispatched') {
      if (live) counts.active += 1
    } else if (assignment.status === 'queued') counts.queued += 1
    else if (assignment.status === 'failed' || assignment.status === 'timed_out') counts.failed += 1
    else if (assignment.status === 'completed') counts.completed += 1
  }
  return counts
}

export type SwarmWorkerFilter = 'all' | 'active' | 'idle' | 'failed'

export function filterWorkers(
  workers: readonly SwarmWorkerState[],
  live: boolean,
  filter: SwarmWorkerFilter
): SwarmWorkerState[] {
  if (filter === 'all') return [...workers]
  return workers.filter((worker) => {
    const status = displayStatusOf(worker, live)
    const retiredFailed = worker.retired === true && worker.lastStatus === 'failed'
    if (filter === 'active') {
      return status === 'starting' || status === 'working' || status === 'queued' || status === 'approval'
    }
    if (filter === 'failed') return status === 'failed' || retiredFailed
    if (retiredFailed) return false
    return status === 'idle' || status === 'stopped' || status === 'history'
  })
}

export type SwarmAssignmentFilter = 'all' | 'active' | 'done' | 'failed'

export function filterAssignments(
  assignments: readonly SwarmAssignment[],
  filter: SwarmAssignmentFilter,
  live = true
): SwarmAssignment[] {
  if (filter === 'all') return [...assignments]
  return assignments.filter((assignment) => {
    if (filter === 'active') {
      if (assignment.status === 'queued') return true
      if (!live) return false
      return assignment.status === 'running' || assignment.status === 'dispatched'
    }
    if (filter === 'failed') return assignment.status === 'failed' || assignment.status === 'timed_out'
    return assignment.status === 'completed'
  })
}

/** One line of the orchestration feed: what a worker is doing, or what was handed over. */
export interface SwarmFeedEvent {
  id: string
  kind: 'worker' | 'assignment'
  at?: number
  name: string
  task?: string
  activity?: string
  status: SwarmDisplayStatus | SubagentTreeTask['status']
  assignment?: SwarmAssignment
}

/**
 * The orchestration feed: live workers first (that is what is happening now),
 * then the newest hand-offs. Capped so a long session stays readable.
 */
export function swarmFeed(
  workers: readonly SwarmWorkerState[],
  assignments: readonly SwarmAssignment[],
  live: boolean,
  limit = 8
): SwarmFeedEvent[] {
  const events: SwarmFeedEvent[] = []
  if (live) {
    for (const worker of workers) {
      if (!isSwarmWorking(worker)) continue
      events.push({
        id: `worker:${worker.name}`,
        kind: 'worker',
        at: worker.startedAt,
        name: worker.name,
        task: worker.task,
        activity: swarmPreview(worker),
        status: displayStatusOf(worker, true)
      })
    }
  }
  for (const assignment of assignments) {
    events.push({
      id: `assignment:${assignment.id}`,
      kind: 'assignment',
      at: assignment.at,
      name: assignment.worker,
      task: assignment.task,
      status: assignment.status,
      assignment
    })
  }
  return events
    .sort((left, right) => (left.kind === right.kind
      ? (right.at ?? 0) - (left.at ?? 0)
      : left.kind === 'worker' ? -1 : 1))
    .slice(0, Math.max(0, limit))
}

/** Earliest start across workers, for the overview's "elapsed" reading. */
export function swarmStartedAt(workers: readonly SwarmWorkerState[]): number | undefined {
  let earliest: number | undefined
  for (const worker of workers) {
    if (worker.startedAt === undefined) continue
    if (earliest === undefined || worker.startedAt < earliest) earliest = worker.startedAt
  }
  return earliest
}

/** Stable bounds for the team elapsed clock so ticking stays inside one leaf component. */
export interface SwarmElapsedBounds {
  start: number
  end?: number
  ticking: boolean
}

export function swarmElapsedBounds(
  workers: readonly SwarmWorkerState[],
  live: boolean,
  assignments: readonly SwarmAssignment[] = []
): SwarmElapsedBounds | undefined {
  let start: number | undefined
  const noteStart = (value: number | undefined): void => {
    if (value === undefined) return
    if (start === undefined || value < start) start = value
  }
  for (const worker of workers) noteStart(worker.startedAt)
  for (const assignment of assignments) noteStart(assignment.result.startedAt)
  if (start === undefined) return undefined
  if (live && workers.some((worker) => isSwarmWorking(worker))) {
    return { start, ticking: true }
  }
  let end: number | undefined
  const noteEnd = (value: number | undefined): void => {
    if (value === undefined) return
    if (end === undefined || value > end) end = value
  }
  for (const worker of workers) noteEnd(worker.finishedAt)
  for (const assignment of assignments) noteEnd(assignment.result.finishedAt)
  return end === undefined ? undefined : { start, end, ticking: false }
}

/**
 * How long the team has been at it.
 *
 * A worker snapshot rewrites `startedAt` on every turn, so the anchor is the
 * earliest start any hand-over recorded — that record lives in the tool result
 * and does not move when a follow-up starts. The end is now while anyone is
 * working, otherwise the last finish on record. A team with no clock at all
 * answers `undefined` rather than a zero that reads as a measurement.
 */
export function swarmElapsedMs(
  workers: readonly SwarmWorkerState[],
  now: number,
  live: boolean,
  assignments: readonly SwarmAssignment[] = []
): number | undefined {
  const bounds = swarmElapsedBounds(workers, live, assignments)
  if (!bounds) return undefined
  if (bounds.ticking) return Math.max(0, now - bounds.start)
  return bounds.end === undefined ? undefined : Math.max(0, bounds.end - bounds.start)
}

/**
 * Workers that a `swarm_disband` retired.
 *
 * A disband result replaces the roster with an empty one, so the final
 * cumulative reading of the workers it removed travels in `details.retired`.
 * Every disband reading is accumulated — a second disband must not erase the
 * first team's spend. One lane per name, newest snapshot winning: a worker
 * re-spawned under the same name keeps the latest final reading, and the
 * earlier instance's spend stays in the conversation's usage total.
 */
export function swarmRetired(items: readonly ThreadItem[]): SwarmWorkerState[] {
  const byWorker = new Map<string, { worker: SwarmWorkerState; at: number }>()
  for (const item of items) {
    if (item.kind !== 'tool' || !item.toolName.startsWith('swarm_')) continue
    const details = record(item.details)
    if (!Array.isArray(details.retired)) continue
    const at = item.finishedAt ?? item.timestamp ?? 0
    for (const entry of details.retired) {
      const worker = normalizeWorker(entry)
      if (!worker) continue
      // One lane per name: a re-spawned worker's latest final reading is the
      // one the board should carry, and the earlier instance's spend stays in
      // the conversation's usage total.
      const key = worker.name.trim().toLowerCase()
      const prior = byWorker.get(key)
      if (prior && prior.at > at) continue
      const failed =
        worker.lastStatus === 'failed' ||
        worker.status === 'failed' ||
        Boolean(worker.errorMessage)
      byWorker.set(key, {
        worker: {
          ...worker,
          status: 'stopped',
          retired: true,
          ...(failed ? { lastStatus: 'failed' } : {})
        },
        at
      })
    }
  }
  return [...byWorker.values()].map((entry) => entry.worker)
}

/** One worker's lane on the dispatch board. */
export interface SwarmLane {
  key: string
  worker: SwarmWorkerState
  retired: boolean
  /** Oldest → newest, the order the work happened. */
  assignments: SwarmAssignment[]
}

/**
 * The board's lanes: one stable slot per worker, in roster order, with the
 * retired snapshots appended behind the live team and a lane synthesized for a
 * worker that only exists in the hand-over history. Lanes never re-sort as
 * statuses change — a lane moving under the reader's pointer is exactly what
 * the board exists to prevent.
 */
export function swarmLanes(
  workers: readonly SwarmWorkerState[],
  assignments: readonly SwarmAssignment[],
  retired: readonly SwarmWorkerState[] = [],
  options?: {
    live?: boolean
    historyWorkers?: readonly SwarmWorkerState[]
  }
): SwarmLane[] {
  const lanes: SwarmLane[] = []
  const byName = new Map<string, SwarmLane>()
  const uids = new Set<string>()
  const historyByName = new Map(
    (options?.historyWorkers ?? []).map((worker) => [worker.name.trim().toLowerCase(), worker])
  )
  const add = (worker: SwarmWorkerState, isRetired: boolean): void => {
    const key = worker.name.trim().toLowerCase()
    if (!key || byName.has(key)) return
    const lane: SwarmLane = { key, worker, retired: isRetired, assignments: [] }
    byName.set(key, lane)
    lanes.push(lane)
    if (worker.uid) uids.add(worker.uid)
  }
  for (const worker of workers) add(worker, worker.retired === true)
  for (const worker of retired) {
    if (worker.uid && uids.has(worker.uid)) continue
    add(
      {
        ...worker,
        status: 'stopped',
        retired: true,
        ...(worker.lastStatus ? { lastStatus: worker.lastStatus } : {})
      },
      true
    )
  }
  for (const assignment of [...assignments].reverse()) {
    const name = assignment.worker.trim()
    // A backlog entry no worker claimed has no name: it counts in the readings
    // and surfaces in `swarmBacklog`, never as a lane for a nonexistent worker.
    if (!name) continue
    const key = name.toLowerCase()
    let lane = byName.get(key)
    if (!lane) {
      if (options?.live) {
        // In a live session, a worker absent from the live roster (for example
        // disbanded via `/desktop-swarm-disband`, which writes no `swarm_disband`
        // tool item) is already retired. Carry forward its last known snapshot
        // so failure status, errorMessage, tokens, cost and commit survive.
        const prior = historyByName.get(key)
        const failed = prior
          ? prior.lastStatus === 'failed' || prior.status === 'failed' || Boolean(prior.errorMessage)
          : false
        const retiredWorker: SwarmWorkerState = prior
          ? {
              ...prior,
              status: 'stopped',
              retired: true,
              ...(failed ? { lastStatus: 'failed' } : {})
            }
          : { name, status: 'stopped', retired: true, task: assignment.task }
        lane = { key, worker: retiredWorker, retired: true, assignments: [] }
      } else {
        lane = { key, worker: { name, status: 'idle', task: assignment.task }, retired: false, assignments: [] }
      }
      byName.set(key, lane)
      lanes.push(lane)
    }
    lane.assignments.push(assignment)
  }
  return lanes
}

/** Shared-backlog assignments that no worker has claimed yet, oldest → newest. */
export function swarmBacklog(assignments: readonly SwarmAssignment[]): SwarmAssignment[] {
  const unclaimed: SwarmAssignment[] = []
  for (let i = assignments.length - 1; i >= 0; i -= 1) {
    const assignment = assignments[i]
    if (!assignment.worker.trim()) unclaimed.push(assignment)
  }
  return unclaimed
}

/** Match a lane against the board's search query across identity, git, activity and tasks. */
export function laneMatchesQuery(lane: SwarmLane, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  const worker = lane.worker
  const fields: (string | undefined)[] = [
    worker.name,
    worker.role,
    worker.task,
    worker.errorMessage,
    worker.branch,
    worker.toolName,
    worker.pendingApprovalTool,
    ...(worker.filesChanged ?? []),
    ...(worker.ownedPaths ?? []),
    ...lane.assignments.map((assignment) => assignment.task)
  ]
  return fields.some((value) => typeof value === 'string' && value.toLowerCase().includes(needle))
}

/** Match an unclaimed shared-backlog entry against the search query. */
export function assignmentMatchesQuery(assignment: SwarmAssignment, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return (
    assignment.task.toLowerCase().includes(needle) ||
    assignment.worker.toLowerCase().includes(needle) ||
    (assignment.result.errorMessage?.toLowerCase().includes(needle) ?? false)
  )
}

/** One reading a lane's lamp takes; `undefined` leaves the lamp quiet. */
export type SwarmSignal = 'running' | 'warn' | 'error' | 'aborted'

/** The traffic-lamp reading for a worker's display status. */
export function swarmSignalOf(status: SwarmDisplayStatus): SwarmSignal | undefined {
  if (status === 'starting' || status === 'working') return 'running'
  if (status === 'queued' || status === 'approval') return 'warn'
  if (status === 'failed') return 'error'
  if (status === 'stopped' || status === 'history') return 'aborted'
  return undefined
}

/** The team's lamp: a closed connection outranks any count, then failure, then work. */
export function swarmTeamSignal(summary: SwarmSummary, live: boolean): SwarmSignal | 'ok' {
  if (!live) return 'aborted'
  if (summary.failed > 0) return 'error'
  if (summary.working > 0) return 'running'
  return 'ok'
}

export type SwarmAssignmentStatus = SwarmAssignment['status'] | 'snapshot'

/**
 * A replayed roster keeps a worker's last status; a hand-over that says
 * `running` in a closed session is a snapshot of it, not work in flight.
 */
export function assignmentDisplayStatus(
  status: SwarmAssignment['status'],
  live: boolean
): SwarmAssignmentStatus {
  return !live && status === 'running' ? 'snapshot' : status
}

/**
 * The projection the Swarm panel reads.
 *
 * Swarm tools report their whole worker roster in `details.workers`, and the
 * extension also publishes the same roster through the `setStatus` channel
 * while it runs. Both are projections of one process state: the details keep
 * the invited history of a session, the status entry carries what is live now.
 */

export const SWARM_STATUS_KEY = 'pi-desktop-swarm'

export type SwarmWorkerStatus = 'starting' | 'working' | 'idle' | 'failed' | 'stopped'

/** The split a worker's cumulative usage carries; every part is optional. */
export interface SwarmWorkerUsage {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  cost?: number
}

/** Compact diff summary emitted by Git-backed workers. */
export interface SwarmDiffStat {
  files: number
  insertions: number
  deletions: number
}

/** One recent tool execution emitted on a live worker snapshot. */
export interface SwarmRecentTool {
  name: string
  summary?: string
  status?: string
  at?: number
}

/** Team-level Git or shared-folder facts emitted alongside a roster. */
export interface SwarmTeamSummary {
  mode?: 'git' | 'folder'
  base?: string
  targetLabel?: string
  orchestratorHead?: string
  integratedHead?: string
  unmergedCount?: number
  conflictCount?: number
}

export interface SwarmWorkerState {
  name: string
  /** The worker instance this snapshot describes; a re-spawn starts a new one. */
  uid?: string
  thinking?: string
  usage?: SwarmWorkerUsage
  /** True for a snapshot that arrived through `swarm_disband`'s `retired` list. */
  retired?: boolean
  /** The status a retired worker held before disband (e.g. `failed`). */
  lastStatus?: SwarmWorkerStatus
  branch?: string
  worktree?: string
  sharedFolder?: string
  commit?: string
  orchestrator?: string
  role?: string
  status: SwarmWorkerStatus
  model?: string
  task?: string
  output?: string
  outputTruncated?: boolean
  progressText?: string
  activity?: string
  toolName?: string
  startedAt?: number
  finishedAt?: number
  recycled?: boolean
  queued?: number
  turns?: number
  tokens?: number
  cost?: number
  errorMessage?: string
  waitingApproval?: boolean
  pendingApprovalTool?: string
  lastActivityAt?: number
  contextTokens?: number
  recentTools?: SwarmRecentTool[]
  filesChanged?: string[]
  diffStat?: SwarmDiffStat
  unmerged?: boolean
  conflict?: boolean
  readOnly?: boolean
  ownedPaths?: string[]
  blockedBy?: string[]
}

const STATUSES = new Set<SwarmWorkerStatus>(['starting', 'working', 'idle', 'failed', 'stopped'])

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const list = value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim())
  return list.length > 0 ? list : undefined
}

function diffStatOf(value: unknown): SwarmDiffStat | undefined {
  const raw = record(value)
  const files = nonNegative(raw.files)
  const insertions = nonNegative(raw.insertions) ?? nonNegative(raw.added)
  const deletions = nonNegative(raw.deletions) ?? nonNegative(raw.removed)
  if (files === undefined && insertions === undefined && deletions === undefined) return undefined
  return {
    files: files ?? 0,
    insertions: insertions ?? 0,
    deletions: deletions ?? 0
  }
}

function recentToolsOf(value: unknown): SwarmRecentTool[] | undefined {
  if (!Array.isArray(value)) return undefined
  const tools: SwarmRecentTool[] = []
  for (const entry of value) {
    const raw = record(entry)
    const name = text(raw.name) ?? text(raw.toolName)
    if (!name) continue
    tools.push({
      name,
      summary: text(raw.summary),
      status: text(raw.status),
      at: numberOf(raw.at)
    })
  }
  return tools.length > 0 ? tools : undefined
}

function teamSummaryOf(value: unknown): SwarmTeamSummary | undefined {
  const raw = record(value)
  const mode = raw.mode === 'git' || raw.mode === 'folder' ? raw.mode : undefined
  const base = text(raw.base)
  const targetLabel = text(raw.targetLabel)
  const orchestratorHead = text(raw.orchestratorHead)
  const integratedHead = text(raw.integratedHead)
  const unmergedCount = nonNegative(raw.unmergedCount)
  const conflictCount = nonNegative(raw.conflictCount)
  if (
    mode === undefined &&
    base === undefined &&
    targetLabel === undefined &&
    orchestratorHead === undefined &&
    integratedHead === undefined &&
    unmergedCount === undefined &&
    conflictCount === undefined
  ) {
    return undefined
  }
  return {
    mode,
    base,
    targetLabel,
    orchestratorHead,
    integratedHead,
    unmergedCount,
    conflictCount
  }
}

function usageOf(value: unknown): SwarmWorkerUsage | undefined {
  const raw = record(value)
  const usage: SwarmWorkerUsage = {
    input: nonNegative(raw.input),
    output: nonNegative(raw.output),
    cacheRead: nonNegative(raw.cacheRead),
    cacheWrite: nonNegative(raw.cacheWrite),
    cost: nonNegative(raw.cost)
  }
  return Object.values(usage).some((part) => part !== undefined) ? usage : undefined
}

function normalizeWorker(value: unknown): SwarmWorkerState | undefined {
  const raw = record(value)
  const name = text(raw.name)
  if (!name) return undefined
  const status = text(raw.status) as SwarmWorkerStatus | undefined
  const lastStatus = text(raw.lastStatus) as SwarmWorkerStatus | undefined
  const waitingApproval = raw.waitingApproval === true || undefined
  const unmerged = raw.unmerged === true || undefined
  const conflict = raw.conflict === true || undefined
  const readOnly = raw.readOnly === true || undefined
  return {
    name,
    uid: text(raw.uid),
    thinking: text(raw.thinking),
    usage: usageOf(raw.usage),
    retired: raw.retired === true,
    ...(lastStatus && STATUSES.has(lastStatus) ? { lastStatus } : {}),
    branch: text(raw.branch),
    worktree: text(raw.worktree),
    sharedFolder: text(raw.sharedFolder),
    commit: text(raw.commit),
    orchestrator: text(raw.orchestrator),
    role: text(raw.role),
    status: status && STATUSES.has(status) ? status : 'idle',
    model: text(raw.model),
    task: text(raw.task),
    output: text(raw.output),
    outputTruncated: raw.outputTruncated === true,
    progressText: text(raw.progressText),
    activity: text(raw.activity),
    toolName: text(raw.toolName),
    startedAt: numberOf(raw.startedAt),
    finishedAt: numberOf(raw.finishedAt),
    recycled: raw.recycled === true,
    queued: numberOf(raw.queued),
    turns: numberOf(raw.turns),
    tokens: nonNegative(raw.tokens),
    cost: nonNegative(raw.cost),
    errorMessage: text(raw.errorMessage),
    ...(waitingApproval ? { waitingApproval } : {}),
    ...(text(raw.pendingApprovalTool) ? { pendingApprovalTool: text(raw.pendingApprovalTool) } : {}),
    ...(numberOf(raw.lastActivityAt) !== undefined ? { lastActivityAt: numberOf(raw.lastActivityAt) } : {}),
    ...(nonNegative(raw.contextTokens) !== undefined ? { contextTokens: nonNegative(raw.contextTokens) } : {}),
    ...(recentToolsOf(raw.recentTools) ? { recentTools: recentToolsOf(raw.recentTools) } : {}),
    ...(stringList(raw.filesChanged) ? { filesChanged: stringList(raw.filesChanged) } : {}),
    ...(diffStatOf(raw.diffStat) ? { diffStat: diffStatOf(raw.diffStat) } : {}),
    ...(unmerged ? { unmerged } : {}),
    ...(conflict ? { conflict } : {}),
    ...(readOnly ? { readOnly } : {}),
    ...(stringList(raw.ownedPaths) ? { ownedPaths: stringList(raw.ownedPaths) } : {}),
    ...(stringList(raw.blockedBy) ? { blockedBy: stringList(raw.blockedBy) } : {})
  }
}

export interface SwarmLiveStatus {
  workers: SwarmWorkerState[]
  team?: SwarmTeamSummary
}

/**
 * Parse the live status entry, supporting both the legacy array format and an
 * object envelope `{ workers, team }`.
 */
export function parseSwarmStatus(value: string | undefined): SwarmLiveStatus {
  if (!value) return { workers: [] }
  try {
    const parsed: unknown = JSON.parse(value)
    if (Array.isArray(parsed)) {
      return {
        workers: parsed.flatMap((entry) => {
          const worker = normalizeWorker(entry)
          return worker ? [worker] : []
        })
      }
    }
    const envelope = record(parsed)
    const rawWorkers = Array.isArray(envelope.workers) ? envelope.workers : []
    return {
      workers: rawWorkers.flatMap((entry) => {
        const worker = normalizeWorker(entry)
        return worker ? [worker] : []
      }),
      team: teamSummaryOf(envelope.team)
    }
  } catch {
    return { workers: [] }
  }
}

/** The status entry carries the live roster as JSON; anything else is ignored. */
export function parseSwarmSnapshots(value: string | undefined): SwarmWorkerState[] {
  return parseSwarmStatus(value).workers
}

/** Each tool result carries a complete roster at the time it was reported. */
export function swarmWorkers(items: readonly ThreadItem[]): SwarmWorkerState[] {
  let latest: unknown[] = []
  let reportedAt = -Infinity
  for (const item of items) {
    if (item.kind !== 'tool' || !item.toolName.startsWith('swarm_')) continue
    const details = record(item.details)
    if (!Array.isArray(details.workers)) continue
    // Tool cards stay in invocation order, even when their results arrive out of order.
    const timestamp = item.finishedAt ?? item.timestamp
    if (timestamp < reportedAt) continue
    latest = details.workers
    reportedAt = timestamp
  }
  return latest.flatMap((entry) => {
    const worker = normalizeWorker(entry)
    return worker ? [worker] : []
  })
}

/**
 * Latest recorded snapshot per worker name across every Swarm tool call.
 *
 * Unlike `swarmWorkers` (which only returns the single most recent roster),
 * this preserves the last recorded reading of workers removed by a live
 * `/desktop-swarm-disband` command even after subsequent tool calls run on
 * remaining peers.
 */
export function swarmWorkerHistory(items: readonly ThreadItem[]): SwarmWorkerState[] {
  const byWorker = new Map<string, { worker: SwarmWorkerState; at: number }>()
  for (const item of items) {
    if (item.kind !== 'tool' || !item.toolName.startsWith('swarm_')) continue
    const details = record(item.details)
    const at = item.finishedAt ?? item.timestamp ?? 0
    for (const list of [details.workers, details.retired]) {
      if (!Array.isArray(list)) continue
      for (const entry of list) {
        const worker = normalizeWorker(entry)
        if (!worker) continue
        const key = worker.name.trim().toLowerCase()
        const prior = byWorker.get(key)
        if (prior && prior.at > at) continue
        byWorker.set(key, { worker, at })
      }
    }
  }
  return [...byWorker.values()].map((entry) => entry.worker)
}

/** Latest team-level Git or shared-folder summary from live status or tool history. */
export function swarmTeam(
  items: readonly ThreadItem[],
  liveStatus?: string
): SwarmTeamSummary | undefined {
  const liveTeam = parseSwarmStatus(liveStatus).team
  if (liveTeam) return liveTeam
  let latest: SwarmTeamSummary | undefined
  let reportedAt = -Infinity
  for (const item of items) {
    if (item.kind !== 'tool' || !item.toolName.startsWith('swarm_')) continue
    const details = record(item.details)
    const summary = teamSummaryOf(details.team)
    if (!summary) continue
    const timestamp = item.finishedAt ?? item.timestamp
    if (timestamp < reportedAt) continue
    latest = summary
    reportedAt = timestamp
  }
  return latest
}

/** Cumulative token and cost totals across every Swarm worker instance (keyed by uid). */
export interface SwarmTotals {
  tokens: number
  cost: number
}

function workerTokensOf(worker: SwarmWorkerState): number {
  const split = worker.usage
  if (
    split &&
    (split.input !== undefined ||
      split.output !== undefined ||
      split.cacheRead !== undefined ||
      split.cacheWrite !== undefined)
  ) {
    return (split.input ?? 0) + (split.output ?? 0) + (split.cacheRead ?? 0) + (split.cacheWrite ?? 0)
  }
  return worker.tokens ?? 0
}

function workerCostOf(worker: SwarmWorkerState): number {
  const direct = worker.cost && worker.cost > 0 ? worker.cost : 0
  const nested = worker.usage?.cost && worker.usage.cost > 0 ? worker.usage.cost : 0
  return Math.max(direct, nested)
}

/**
 * Total tokens and cost across every Swarm worker instance in this conversation.
 *
 * Mirrors `lib/subagent-usage.ts`: keyed by `uid` (falling back to name) taking
 * the maximum cumulative reading per instance so re-spawning a worker under the
 * same name keeps the earlier instance's spend instead of dropping it.
 */
export function swarmTotals(
  items: readonly ThreadItem[],
  liveWorkers: readonly SwarmWorkerState[] = [],
  live = false
): SwarmTotals {
  const byInstance = new Map<string, { tokens: number; cost: number }>()
  const note = (worker: SwarmWorkerState): void => {
    const key = worker.uid ?? worker.name.trim().toLowerCase()
    if (!key) return
    const tokens = workerTokensOf(worker)
    const cost = workerCostOf(worker)
    const current = byInstance.get(key)
    if (!current) {
      byInstance.set(key, { tokens, cost })
      return
    }
    if (tokens > current.tokens || cost > current.cost) {
      byInstance.set(key, {
        tokens: Math.max(current.tokens, tokens),
        cost: Math.max(current.cost, cost)
      })
    }
  }
  for (const item of items) {
    if (item.kind !== 'tool' || !item.toolName.startsWith('swarm_')) continue
    const details = record(item.details)
    if (Array.isArray(details.workers)) {
      for (const entry of details.workers) {
        const worker = normalizeWorker(entry)
        if (worker) note(worker)
      }
    }
    if (Array.isArray(details.retired)) {
      for (const entry of details.retired) {
        const worker = normalizeWorker(entry)
        if (worker) note(worker)
      }
    }
  }
  if (live) {
    for (const worker of liveWorkers) note(worker)
  }
  let tokens = 0
  let cost = 0
  for (const entry of byInstance.values()) {
    tokens += entry.tokens
    cost += entry.cost
  }
  return { tokens, cost }
}

export function isSwarmWorking(worker: SwarmWorkerState): boolean {
  return worker.status === 'working' || worker.status === 'starting' || (worker.queued ?? 0) > 0
}

export interface SwarmSummary {
  total: number
  working: number
  idle: number
  failed: number
  stopped: number
  tokens: number
}

export function summarizeSwarm(workers: readonly SwarmWorkerState[]): SwarmSummary {
  let working = 0
  let idle = 0
  let failed = 0
  let stopped = 0
  let tokens = 0
  for (const worker of workers) {
    if (isSwarmWorking(worker)) working += 1
    else if (worker.status === 'failed') failed += 1
    else if (worker.status === 'stopped') stopped += 1
    else idle += 1
    tokens += worker.tokens ?? 0
  }
  return { total: workers.length, working, idle, failed, stopped, tokens }
}

/**
 * The one sentence at the top of the Swarm page.
 *
 * A live team says who is working. Failures only become the sentence when
 * nobody is. A closed mode with people still running says they are finishing.
 * Without a live roster the page is a snapshot, not a team that is idle.
 */
export function swarmSituation(
  summary: SwarmSummary,
  live: boolean,
  swarmMode: boolean
): { key: string; count?: number } {
  if (!live) return { key: 'No live connection. This is the last team snapshot.' }
  if (!swarmMode && summary.working > 0) {
    return { key: 'Swarm Mode is off. {count} workers are still finishing.', count: summary.working }
  }
  if (summary.working > 0) return { key: '{count} workers are working', count: summary.working }
  if (summary.failed > 0) return { key: '{count} failed, the team is waiting', count: summary.failed }
  return { key: 'The team is idle. More work can be assigned.' }
}

/** The second line of a roster row: what that worker is doing right now. */
export type SwarmRosterLine =
  | { kind: 'approval'; tool?: string }
  | { kind: 'tool'; tool: string }
  | { kind: 'activity'; text: string }
  | { kind: 'error'; text: string }
  | { kind: 'last'; text: string }
  | { kind: 'none' }

function flat(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim()
}

export function swarmRosterLine(worker: SwarmWorkerState, live: boolean): SwarmRosterLine {
  if (live && (worker.status === 'working' || worker.status === 'starting')) {
    if (worker.waitingApproval) {
      const tool = flat(worker.pendingApprovalTool || worker.toolName)
      return tool ? { kind: 'approval', tool } : { kind: 'approval' }
    }
    const tool = flat(worker.toolName)
    if (tool) return { kind: 'tool', tool }
    const activity = flat(worker.activity)
    if (activity && activity !== 'Starting' && activity !== 'Working') return { kind: 'activity', text: activity }
    const preview = swarmPreview(worker)
    if (preview) return { kind: 'activity', text: preview }
    if (worker.status === 'starting') return { kind: 'activity', text: 'Starting' }
    return { kind: 'none' }
  }
  const error = flat(worker.errorMessage)
  if ((worker.status === 'failed' || (worker.retired && worker.lastStatus === 'failed')) && error) {
    return { kind: 'error', text: error }
  }
  const task = flat(worker.task)
  if (task) return { kind: 'last', text: task }
  return { kind: 'none' }
}

/**
 * The roster the page lists.
 *
 * A live status entry wins. A saved roster wins after the process is gone.
 * When a session only kept the hand-overs, one row per worker still opens
 * those turns — and a worker a later disband retired keeps its final reading
 * instead of being re-synthesized as an idle row with no metrics.
 */
export function rosterForPage(
  liveWorkers: readonly SwarmWorkerState[],
  historyWorkers: readonly SwarmWorkerState[],
  assignments: readonly SwarmAssignment[],
  live: boolean,
  retired: readonly SwarmWorkerState[] = []
): SwarmWorkerState[] {
  if (live) return [...liveWorkers]
  if (historyWorkers.length) return [...historyWorkers]
  const retiredByName = new Map(
    retired.map((worker) => [worker.name.trim().toLowerCase(), worker])
  )
  const seen = new Set<string>()
  const synthesized: SwarmWorkerState[] = []
  for (const assignment of [...assignments].reverse()) {
    const name = assignment.worker.trim()
    const key = name.toLowerCase()
    if (!name || seen.has(key)) continue
    seen.add(key)
    const snapshot = retiredByName.get(key)
    synthesized.push(snapshot
      ? {
          ...snapshot,
          status: 'stopped',
          retired: true,
          ...(snapshot.lastStatus ? { lastStatus: snapshot.lastStatus } : {})
        }
      : { name, status: 'idle', task: assignment.task })
  }
  return synthesized
}

/** True while the lead's spawn call has not settled and the roster may still be empty. */
export function swarmSpawnPending(items: readonly ThreadItem[]): boolean {
  return items.some((item) =>
    item.kind === 'tool'
    && item.toolName === 'swarm_spawn'
    && (item.status === 'proposed' || item.status === 'running')
  )
}

/** A one-line preview: a live tail while working, the report once idle. */
export function swarmPreview(worker: SwarmWorkerState): string {
  if (worker.status === 'starting') return ''
  const candidates = worker.status === 'working'
    ? [worker.progressText, worker.toolName, worker.activity, worker.task]
    : [worker.errorMessage, worker.output, worker.task]
  for (const candidate of candidates) {
    const flatValue = (candidate ?? '').replace(/\s+/g, ' ').trim()
    if (flatValue) return flatValue
  }
  return ''
}
