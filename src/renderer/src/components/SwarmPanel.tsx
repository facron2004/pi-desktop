import { memo, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  ArrowRight,
  ChevronRight,
  CircleAlert,
  Copy,
  FileDiff,
  FolderOpen,
  GitBranch,
  MessageSquare,
  Network,
  Search,
  ShieldAlert,
  Square,
  X
} from 'lucide-react'
import type { AppLanguage, InspectorRequest } from '@shared/types'
import { lazyDoor } from '../lib/lazy-door'
import { formatClock, formatCost, formatTokens } from '../lib/format'
import { formatElapsed } from '../lib/elapsed'
import { useT } from '../lib/i18n'
import { rowIndexAfterKey } from '../lib/row-nav'
import { subagentTaskTool } from '../lib/subagents'
import {
  assignmentDisplayStatus,
  assignmentMatchesQuery,
  countAssignments,
  displayStatusOf,
  filterAssignments,
  filterWorkers,
  isSwarmWorking,
  isWorkerFailed,
  laneMatchesQuery,
  parseSwarmStatus,
  projectSwarmAssignments,
  rosterForPage,
  summarizeSwarm,
  swarmAssignments,
  swarmBacklog,
  swarmElapsedBounds,
  swarmLanes,
  swarmRetired,
  swarmRosterLine,
  swarmSignalOf,
  swarmSituation,
  swarmSpawnPending,
  swarmTeam,
  swarmTeamSignal,
  swarmTotals,
  swarmWorkerHistory,
  swarmWorkers,
  SWARM_STATUS_KEY,
  type SwarmAssignment,
  type SwarmAssignmentFilter,
  type SwarmAssignmentStatus,
  type SwarmDisplayStatus,
  type SwarmLane,
  type SwarmRosterLine,
  type SwarmWorkerFilter,
  type SwarmWorkerState
} from '../lib/swarm'
import { errorText } from '../lib/ipc-error'
import { useNow } from '../hooks/useNow'
import { useAppStore } from '../store/useAppStore'
import { ConfirmDialog } from './ConfirmDialog'
import { Markdown } from './Markdown'
import { StatusSignal } from './StatusSignal'
import { SubagentAvatar } from './SubagentAvatar'
import { SubagentConversation } from './SubagentConversation'
import '../styles/swarm-panel.css'

const CommitDetailDialog = lazyDoor(() =>
  import('./CommitDetailDialog').then((module) => ({ default: module.CommitDetailDialog }))
)

/**
 * Below this width the inspector replaces the board and focuses its own Back.
 * It is the stylesheet's board-replacement breakpoint (`@container (max-width:
 * 879px)`): the two are one decision, so change them together.
 */
const NARROW_PANEL = 880

/** Maximum hand-over cards drawn per lane before offering an inline expansion toggle. */
const LANE_TASK_LIMIT = 6

const STATUS_LABEL: Record<SwarmDisplayStatus, string> = {
  starting: 'Starting',
  working: 'Working',
  queued: 'Queued',
  approval: 'Waiting for approval',
  idle: 'Idle',
  failed: 'Failed',
  stopped: 'Stopped',
  history: 'Snapshot'
}

const ASSIGNMENT_LABEL: Record<SwarmAssignmentStatus, string> = {
  proposed: 'Not run',
  queued: 'Queued',
  running: 'Running',
  dispatched: 'Dispatched',
  completed: 'Completed',
  failed: 'Failed',
  aborted: 'Stopped',
  timed_out: 'Timed out',
  snapshot: 'Snapshot'
}

function focusComposer() {
  window.dispatchEvent(new Event('pi:focus-composer'))
}

function rosterText(line: SwarmRosterLine, t: (text: string) => string): string {
  if (line.kind === 'approval') {
    return line.tool ? `${t('Waiting for approval')} · ${line.tool}` : t('Waiting for approval')
  }
  if (line.kind === 'tool') return t('Running {tool}').replace('{tool}', () => line.tool)
  if (line.kind === 'activity') return t(line.text)
  if (line.kind === 'error') return line.text
  if (line.kind === 'last') return t('Last: {task}').replace('{task}', () => line.text)
  return ''
}

function activityOf(line: SwarmRosterLine, t: (text: string) => string): string {
  if (
    line.kind === 'approval' ||
    line.kind === 'tool' ||
    line.kind === 'activity' ||
    line.kind === 'error'
  ) {
    return rosterText(line, t)
  }
  return ''
}

function taskIndexAfterKey(key: string, index: number, count: number): number | undefined {
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    return rowIndexAfterKey(key === 'ArrowLeft' ? 'ArrowUp' : 'ArrowDown', index, count)
  }
  return rowIndexAfterKey(key, index, count)
}

function moveTaskGrid(event: KeyboardEvent<HTMLUListElement>) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
  const blocks = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.swarm__task')]
  const index = blocks.indexOf(document.activeElement as HTMLButtonElement)
  if (index < 0) return
  const next = taskIndexAfterKey(event.key, index, blocks.length)
  if (next === undefined) return
  event.preventDefault()
  blocks[next]?.focus()
}

function leadFollowUpPrompt(worker: SwarmWorkerState, failed: boolean): string {
  const branchNote = worker.branch ? ` (${worker.branch})` : ''
  if (worker.conflict) {
    return `Resolve the merge conflict in worker ${worker.name}${branchNote} and retry merge. `
  }
  if (failed) {
    const error = worker.errorMessage?.replace(/\s+/g, ' ').trim().slice(0, 140)
    return `Worker ${worker.name}${branchNote} failed${error ? ` (${error})` : ''}. Please investigate and recover: `
  }
  return `Follow up with worker ${worker.name}${branchNote}: `
}

/**
 * Isolated 1 Hz elapsed clock.
 *
 * Keeping `useNow` inside this leaf stops an active worker from re-rendering
 * every sibling lane, every task card and the inspector's Markdown report once
 * a second.
 */
const ElapsedTick = memo(function ElapsedTick({
  startedAt,
  finishedAt,
  ticking,
  language,
  fallback = '—'
}: {
  startedAt?: number
  finishedAt?: number
  ticking: boolean
  language: AppLanguage
  fallback?: string
}) {
  const active = ticking && startedAt !== undefined
  const now = useNow(1000, active)
  if (startedAt === undefined) return <>{fallback}</>
  const end = active ? Math.max(now, Date.now()) : finishedAt
  if (end === undefined) return <>{fallback}</>
  return <>{formatElapsed(Math.max(0, end - startedAt), language)}</>
})

function StopButton({
  name,
  stoppingThis,
  stopPending,
  onStop
}: {
  name: string
  stoppingThis: boolean
  stopPending: boolean
  onStop: () => void
}) {
  const t = useT()
  return (
    <button
      type="button"
      className="swarm__stop"
      title={t(stoppingThis ? 'Stopping…' : 'Stop this worker')}
      aria-label={stoppingThis ? t('Stopping…') : t('Stop {name}').replace('{name}', () => name)}
      aria-busy={stoppingThis || undefined}
      disabled={stopPending}
      onClick={onStop}
    >
      <Square size={10} aria-hidden="true" />
      {t(stoppingThis ? 'Stopping…' : 'Stop')}
    </button>
  )
}

const LaneRow = memo(function LaneRow({
  lane,
  live,
  referenceDate,
  language,
  selected,
  detailId,
  searchActive,
  stopPending,
  stoppingThis,
  setRowRef,
  onSelectLane,
  onStopWorker,
  onOpenTask
}: {
  lane: SwarmLane
  live: boolean
  referenceDate: Date
  language: AppLanguage
  selected: boolean
  detailId: string
  searchActive: boolean
  stopPending: boolean
  stoppingThis: boolean
  setRowRef: (key: string, element: HTMLButtonElement | null) => void
  onSelectLane: (key: string) => void
  onStopWorker: (name: string) => void | Promise<void>
  onOpenTask: (assignment: SwarmAssignment, element: HTMLElement, laneKey: string) => void
}) {
  const t = useT()
  const [showAllTasks, setShowAllTasks] = useState(false)
  const worker = lane.worker
  const status = displayStatusOf(worker, live)
  const failed = isWorkerFailed(worker, live)
  const busy = live && !lane.retired && isSwarmWorking(worker)
  const ticking = live && !lane.retired && (status === 'working' || status === 'starting' || status === 'approval')
  const line = swarmRosterLine(worker, live)
  const activity = activityOf(line, t)
  const signal = lane.retired
    ? (failed ? 'error' : swarmSignalOf('stopped'))
    : worker.conflict
      ? 'error'
      : swarmSignalOf(status)
  const missing = '—'

  const hiddenCount =
    !searchActive && !showAllTasks && lane.assignments.length > LANE_TASK_LIMIT
      ? lane.assignments.length - LANE_TASK_LIMIT
      : 0
  const visibleAssignments = hiddenCount > 0
    ? lane.assignments.slice(-LANE_TASK_LIMIT)
    : lane.assignments

  return (
    <li
      className="swarm__worker"
      data-status={failed ? 'failed' : status}
      data-selected={selected || undefined}
      data-retired={lane.retired || undefined}
      data-conflict={worker.conflict || undefined}
    >
      <div className="swarm__lane-head">
        <button
          ref={(element) => setRowRef(lane.key, element)}
          type="button"
          className="swarm__worker-toggle"
          aria-pressed={selected}
          aria-controls={selected ? detailId : undefined}
          onClick={() => onSelectLane(lane.key)}
        >
          <span className="swarm__worker-identity">
            <span className="swarm__lane-signal" data-status={signal}>
              <StatusSignal />
            </span>
            <span className="swarm__avatar">
              <SubagentAvatar workerName={worker.name} size={22} />
            </span>
            <span className="swarm__identity">
              <span className="swarm__worker-name" title={worker.name}>{worker.name}</span>
              {worker.role ? <span className="swarm__worker-role" title={worker.role}>{worker.role}</span> : null}
            </span>
          </span>
          <span className="swarm__worker-facts">
            <span
              className="swarm__badge"
              data-status={failed ? 'failed' : status === 'approval' ? 'warn' : undefined}
            >
              {lane.retired
                ? (failed ? `${t('Retired')} · ${t('Failed')}` : t('Retired'))
                : t(STATUS_LABEL[status])}
            </span>
            {worker.conflict ? (
              <span className="swarm__pill" data-tone="danger">{t('Conflict')}</span>
            ) : worker.unmerged ? (
              <span className="swarm__pill" data-tone="warn">{t('Unmerged')}</span>
            ) : null}
            {worker.readOnly ? (
              <span className="swarm__pill">{t('Read-only')}</span>
            ) : null}
            {live && !lane.retired && worker.queued ? (
              <span className="swarm__queue">{t('{count} queued').replace('{count}', String(worker.queued))}</span>
            ) : null}
            {worker.diffStat && (worker.diffStat.files > 0 || worker.diffStat.insertions > 0 || worker.diffStat.deletions > 0) ? (
              <span className="swarm__metric swarm__diff-stat">
                <span className="swarm__diff-add">+{worker.diffStat.insertions}</span>
                {' '}
                <span className="swarm__diff-del">-{worker.diffStat.deletions}</span>
              </span>
            ) : null}
            <span className="swarm__metric" title={t('Tokens')}>{formatTokens(worker.tokens)}</span>
            <span className="swarm__metric" title={t('Elapsed')}>
              <ElapsedTick
                startedAt={worker.startedAt}
                finishedAt={worker.finishedAt}
                ticking={ticking}
                language={language}
                fallback={missing}
              />
            </span>
            <span className="swarm__metric" title={t('Turns')}>
              {worker.turns !== undefined ? t('{count} turns').replace('{count}', String(worker.turns)) : missing}
            </span>
          </span>
        </button>
        {busy ? (
          <StopButton
            name={worker.name}
            stoppingThis={stoppingThis}
            stopPending={stopPending}
            onStop={() => void onStopWorker(worker.name)}
          />
        ) : null}
      </div>
      <div className="swarm__lane-tasks">
        {activity ? (
          <p
            className="swarm__lane-activity"
            data-status={line.kind === 'error' ? 'failed' : line.kind === 'approval' ? 'warn' : undefined}
            title={activity}
          >
            {activity}
          </p>
        ) : null}
        {lane.assignments.length ? (
          <>
            {hiddenCount > 0 || (showAllTasks && !searchActive && lane.assignments.length > LANE_TASK_LIMIT) ? (
              <button
                type="button"
                className="swarm__lane-more"
                aria-expanded={showAllTasks}
                onClick={() => setShowAllTasks((current) => !current)}
              >
                {showAllTasks
                  ? t('Show fewer')
                  : t('Show {count} earlier').replace('{count}', String(hiddenCount))}
              </button>
            ) : null}
            <ul
              className="swarm__lane-blocks"
              aria-label={t('Tasks for {name}').replace('{name}', () => worker.name)}
              onKeyDown={moveTaskGrid}
            >
              {visibleAssignments.map((assignment) => {
                const display = assignmentDisplayStatus(assignment.status, live)
                const clock = assignment.at !== undefined ? formatClock(assignment.at, referenceDate, language) : ''
                const label = `${assignment.task} · ${t(ASSIGNMENT_LABEL[display])}${clock ? ` · ${clock}` : ''}`
                return (
                  <li key={assignment.id}>
                    <button
                      type="button"
                      className="swarm__task"
                      data-status={display}
                      title={label}
                      aria-label={label}
                      onClick={(event) => onOpenTask(assignment, event.currentTarget, lane.key)}
                    >
                      <span className="swarm__task-text">{assignment.task}</span>
                      <span className="swarm__task-meta">
                        <span className="swarm__task-status" data-status={display}>{t(ASSIGNMENT_LABEL[display])}</span>
                        {clock ? <span className="swarm__task-clock">{clock}</span> : null}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </>
        ) : <p className="swarm__lane-empty">{t('No tasks yet')}</p>}
      </div>
    </li>
  )
})

function OutputBlock({ text, label }: { text: string; label: string }) {
  const ref = useRef<HTMLPreElement>(null)
  const stick = useRef(true)
  useEffect(() => {
    const node = ref.current
    if (!node || !stick.current) return
    node.scrollTop = node.scrollHeight
  }, [text])
  return (
    <pre
      ref={ref}
      className="swarm__worker-output"
      tabIndex={0}
      aria-label={label}
      onScroll={(event) => {
        const node = event.currentTarget
        stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24
      }}
    >{text}</pre>
  )
}

const TURN_FILTERS: { value: SwarmAssignmentFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'done', label: 'Done' },
  { value: 'failed', label: 'Failed' }
]

const WorkerInspector = memo(function WorkerInspector({
  lane,
  live,
  isLiveWorker,
  narrow,
  referenceDate,
  language,
  detailId,
  detailNameId,
  stopPending,
  stoppingThis,
  disbandPending,
  disbandingThis,
  backRef,
  onBack,
  onStop,
  onDisband,
  onAskLead,
  onInspectCommit,
  onOpen
}: {
  lane: SwarmLane
  live: boolean
  isLiveWorker: boolean
  narrow: boolean
  referenceDate: Date
  language: AppLanguage
  detailId: string
  detailNameId: string
  stopPending: boolean
  stoppingThis: boolean
  disbandPending: boolean
  disbandingThis: boolean
  backRef: (element: HTMLButtonElement | null) => void
  onBack: () => void
  onStop: (name: string) => void | Promise<void>
  onDisband: (name: string) => void | Promise<void>
  onAskLead: (worker: SwarmWorkerState, failed: boolean) => void
  onInspectCommit: (hash: string) => void
  onOpen: (assignment: SwarmAssignment, element: HTMLElement) => void
}) {
  const t = useT()
  const worker = lane.worker
  const status = displayStatusOf(worker, live)
  const failed = isWorkerFailed(worker, live)
  const busy = live && !lane.retired && isSwarmWorking(worker)
  const ticking = live && !lane.retired && (status === 'working' || status === 'starting' || status === 'approval')
  const canDisband = live && isLiveWorker && !lane.retired && !busy
  const line = swarmRosterLine(worker, live)
  const activity = activityOf(line, t)
  const model = worker.model?.split('/').pop()
  const [turnFilter, setTurnFilter] = useState<SwarmAssignmentFilter>('all')
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const copyTimer = useRef<number | null>(null)
  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
  }, [])
  // Newest first: the report the reader is most likely to want is the last one.
  const turns = useMemo(() => [...lane.assignments].reverse(), [lane.assignments])
  const visibleTurns = useMemo(() => filterAssignments(turns, turnFilter, live), [turns, turnFilter, live])
  const turnCounts: Record<SwarmAssignmentFilter, number> = useMemo(() => ({
    all: turns.length,
    active: filterAssignments(turns, 'active', live).length,
    done: filterAssignments(turns, 'done', live).length,
    failed: filterAssignments(turns, 'failed', live).length
  }), [turns, live])
  const report = busy ? worker.progressText : worker.output
  const task = worker.task ?? turns[0]?.task

  const leave = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    onBack()
  }

  const moveTurns = (event: KeyboardEvent<HTMLUListElement>) => {
    const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.swarm__turn')]
    const index = rows.indexOf(document.activeElement as HTMLButtonElement)
    if (index < 0) return
    const next = rowIndexAfterKey(event.key, index, rows.length)
    if (next === undefined) return
    event.preventDefault()
    rows[next]?.focus()
  }

  const copyValue = (key: string, value: string | undefined) => {
    if (!value) return
    void navigator.clipboard.writeText(value).then(
      () => {
        setCopiedKey(key)
        if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
        copyTimer.current = window.setTimeout(() => setCopiedKey(null), 1600)
      },
      (cause: unknown) => useAppStore.getState().showToast(t(errorText(cause)), 'warning')
    )
  }

  const openFile = (filePath: string) => {
    const isAbsolute = /^([a-zA-Z]:[\\/]|\/|\\)/.test(filePath)
    const target =
      !isAbsolute &&
      live &&
      !lane.retired &&
      worker.worktree &&
      (worker.unmerged === true || busy)
        ? `${worker.worktree.replace(/[\\/]+$/, '')}/${filePath.replace(/^[\\/]+/, '')}`
        : filePath
    window.dispatchEvent(
      new CustomEvent<InspectorRequest>('pi:open-inspector', {
        detail: { tab: 'files', file: target }
      })
    )
  }

  const followUpLabel = worker.conflict
    ? t('Resolve conflict')
    : failed
      ? t('Ask lead')
      : t('Follow up')

  return (
    <section
      id={detailId}
      className="swarm__inspector"
      aria-labelledby={detailNameId}
      onKeyDown={leave}
    >
      <header className="swarm__inspector-head">
        <button ref={backRef} type="button" className="swarm__back" onClick={onBack}>
          {t(narrow ? 'Back' : 'Close')}
        </button>
        <SubagentAvatar workerName={worker.name} size={20} />
        <h3 id={detailNameId} title={worker.name}>{worker.name}</h3>
        <span
          className="swarm__badge"
          data-status={failed ? 'failed' : status === 'approval' ? 'warn' : undefined}
        >
          {lane.retired
            ? (failed ? `${t('Retired')} · ${t('Failed')}` : t('Retired'))
            : t(STATUS_LABEL[status])}
        </span>
        {busy ? (
          <StopButton
            name={worker.name}
            stoppingThis={stoppingThis}
            stopPending={stopPending}
            onStop={() => void onStop(worker.name)}
          />
        ) : null}
      </header>
      <div className="swarm__inspector-body">
        {worker.role ? <p className="swarm__detail-role">{worker.role}</p> : null}
        <div className="swarm__actions">
          <button
            type="button"
            className="swarm__action"
            onClick={() => onAskLead(worker, failed)}
          >
            <MessageSquare size={12} aria-hidden="true" />
            <span>{followUpLabel}</span>
          </button>
          {canDisband ? (
            <button
              type="button"
              className="swarm__action swarm__action--danger"
              disabled={stopPending || disbandPending}
              aria-busy={disbandingThis || undefined}
              onClick={() => void onDisband(worker.name)}
            >
              {t(disbandingThis ? 'Disbanding…' : 'Disband')}
            </button>
          ) : null}
        </div>
        <section className="swarm__brief">
          <h4>{t('Task')}</h4>
          <p>{task ?? t('No task yet')}</p>
        </section>
        {live && worker.waitingApproval ? (
          <p className="swarm__approval-note" role="status">
            <ShieldAlert size={13} aria-hidden="true" />
            <span>
              {t('Waiting for approval')}
              {worker.pendingApprovalTool ? ` · ${worker.pendingApprovalTool}` : ''}
            </span>
          </p>
        ) : null}
        {activity ? (
          <p
            className="swarm__lane-activity"
            data-status={line.kind === 'error' ? 'failed' : line.kind === 'approval' ? 'warn' : undefined}
            title={activity}
          >
            {activity}
          </p>
        ) : null}
        {worker.errorMessage ? <p className="swarm__worker-error">{worker.errorMessage}</p> : null}
        <dl className="swarm__facts">
          <div>
            <dt>{t('Turns')}</dt>
            <dd>{worker.turns ?? '—'}</dd>
          </div>
          <div>
            <dt>{t('Tokens')}</dt>
            <dd>{formatTokens(worker.tokens)}</dd>
          </div>
          <div>
            <dt>{t('Elapsed')}</dt>
            <dd>
              <ElapsedTick
                startedAt={worker.startedAt}
                finishedAt={worker.finishedAt}
                ticking={ticking}
                language={language}
              />
            </dd>
          </div>
          {worker.contextTokens !== undefined ? (
            <div>
              <dt>{t('Context')}</dt>
              <dd>{formatTokens(worker.contextTokens)}</dd>
            </div>
          ) : null}
          {model ? (
            <div>
              <dt>{t('Model')}</dt>
              <dd title={worker.model}>{model}</dd>
            </div>
          ) : null}
          {worker.thinking ? (
            <div>
              <dt>{t('Thinking')}</dt>
              <dd>{t(worker.thinking.charAt(0).toUpperCase() + worker.thinking.slice(1))}</dd>
            </div>
          ) : null}
          {worker.cost ? (
            <div>
              <dt>{t('Cost')}</dt>
              <dd>{formatCost(worker.cost)}</dd>
            </div>
          ) : null}
          {live && !lane.retired && worker.queued ? (
            <div>
              <dt>{t('Queued')}</dt>
              <dd>{worker.queued}</dd>
            </div>
          ) : null}
        </dl>
        {worker.usage ? (
          <section className="swarm__usage">
            <h4>{t('Token usage')}</h4>
            <dl className="swarm__usage-grid">
              <div>
                <dt>{t('Input')}</dt>
                <dd>{formatTokens(worker.usage.input)}</dd>
              </div>
              <div>
                <dt>{t('Cache read')}</dt>
                <dd>{formatTokens(worker.usage.cacheRead)}</dd>
              </div>
              <div>
                <dt>{t('Cache write')}</dt>
                <dd>{formatTokens(worker.usage.cacheWrite)}</dd>
              </div>
              <div>
                <dt>{t('Output')}</dt>
                <dd>{formatTokens(worker.usage.output)}</dd>
              </div>
            </dl>
          </section>
        ) : null}
        {worker.branch || worker.worktree || worker.commit ? (
          <div className="swarm__checkout-bar">
            <p className="swarm__checkout" title={worker.worktree ?? worker.branch}>
              {worker.branch ? <code>{worker.branch}</code> : null}
              {worker.commit ? (
                <>
                  {worker.branch ? ' · ' : null}
                  <button
                    type="button"
                    className="swarm__commit-link"
                    title={t('Inspect commit {hash}').replace('{hash}', () => worker.commit ?? '')}
                    onClick={() => worker.commit && onInspectCommit(worker.commit)}
                  >
                    <code>{worker.commit.slice(0, 8)}</code>
                  </button>
                </>
              ) : null}
              {worker.orchestrator ? <> → <code>{worker.orchestrator}</code></> : null}
            </p>
            <div className="swarm__checkout-actions">
              {worker.conflict ? <span className="swarm__pill" data-tone="danger">{t('Conflict')}</span> : null}
              {worker.unmerged ? <span className="swarm__pill" data-tone="warn">{t('Unmerged')}</span> : null}
              {worker.readOnly ? <span className="swarm__pill">{t('Read-only')}</span> : null}
              {worker.diffStat && (worker.diffStat.files > 0 || worker.diffStat.insertions > 0 || worker.diffStat.deletions > 0) ? (
                <span className="swarm__metric swarm__diff-stat">
                  <span className="swarm__diff-add">+{worker.diffStat.insertions}</span>
                  {' '}
                  <span className="swarm__diff-del">-{worker.diffStat.deletions}</span>
                  {worker.diffStat.files > 0 ? ` · ${worker.diffStat.files} ${t(worker.diffStat.files === 1 ? 'file' : 'files')}` : ''}
                </span>
              ) : null}
              {worker.branch ? (
                <button
                  type="button"
                  className="swarm__copy"
                  title={t('Copy branch')}
                  onClick={() => copyValue('branch', worker.branch)}
                >
                  <Copy size={11} aria-hidden="true" />
                  <span>{t(copiedKey === 'branch' ? 'Copied' : 'Copy branch')}</span>
                </button>
              ) : null}
              {worker.commit ? (
                <button
                  type="button"
                  className="swarm__copy"
                  title={t('Copy commit')}
                  onClick={() => copyValue('commit', worker.commit)}
                >
                  <Copy size={11} aria-hidden="true" />
                  <span>{t(copiedKey === 'commit' ? 'Copied' : 'Copy commit')}</span>
                </button>
              ) : null}
              {worker.worktree ? (
                <button
                  type="button"
                  className="swarm__copy"
                  title={worker.worktree}
                  onClick={() => worker.worktree && void window.pi.fs.reveal(worker.worktree)}
                >
                  <FolderOpen size={11} aria-hidden="true" />
                  <span>{t('Reveal worktree')}</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
        {worker.ownedPaths?.length ? (
          <section className="swarm__chips-section">
            <h4>{t('Owned paths')}</h4>
            <ul className="swarm__chips">
              {worker.ownedPaths.map((entry) => (
                <li key={entry}><code>{entry}</code></li>
              ))}
            </ul>
          </section>
        ) : null}
        {worker.blockedBy?.length ? (
          <section className="swarm__chips-section">
            <h4>{t('Blocked by')}</h4>
            <ul className="swarm__chips">
              {worker.blockedBy.map((entry) => (
                <li key={entry}><code>{entry}</code></li>
              ))}
            </ul>
          </section>
        ) : null}
        {worker.recentTools?.length ? (
          <section className="swarm__telemetry">
            <h4>{t('Recent tools')}</h4>
            <ul className="swarm__recent-tools">
              {worker.recentTools.map((tool, index) => (
                <li key={`${tool.name}-${tool.at ?? index}`} data-status={tool.status}>
                  <code>{tool.name}</code>
                  {tool.summary ? <span title={tool.summary}>{tool.summary}</span> : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {worker.filesChanged?.length ? (
          <section className="swarm__telemetry">
            <h4>{t('Files changed')}</h4>
            <ul className="swarm__files">
              {worker.filesChanged.map((filePath) => (
                <li key={filePath}>
                  <button
                    type="button"
                    className="swarm__file-link"
                    title={filePath}
                    onClick={() => openFile(filePath)}
                  >
                    <code>{filePath}</code>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {worker.recycled && !busy ? (
          <p className="swarm__detail-role">{t('The process was released. The next task starts it again.')}</p>
        ) : null}
        <section className="swarm__report">
          <div className="swarm__report-head">
            <h4>{t(busy ? 'Live worker output' : 'Worker report')}</h4>
            {!busy && worker.output ? (
              <button type="button" className="swarm__copy" onClick={() => copyValue('report', worker.output)}>
                {t(copiedKey === 'report' ? 'Copied' : 'Copy')}
              </button>
            ) : null}
          </div>
          {report ? (
            busy ? (
              <OutputBlock text={report} label={t('Live worker output')} />
            ) : (
              <div className="swarm__report-body">
                <Markdown>{report}</Markdown>
              </div>
            )
          ) : (
            <p className="swarm__note">{t(busy ? 'Waiting for output…' : 'No output yet')}</p>
          )}
          {!busy && worker.outputTruncated ? <p className="swarm__note">{t('Output truncated')}</p> : null}
        </section>
        <section className="swarm__work">
          <div className="swarm__work-head">
            <h4>{t('Tasks for {name}').replace('{name}', () => worker.name)}</h4>
            {turns.length ? (
              <div className="swarm__turn-filters" role="group" aria-label={t('Filter dispatches')}>
                {TURN_FILTERS.map((entry) => (
                  <button
                    key={entry.value}
                    type="button"
                    className="swarm__turn-filter"
                    aria-pressed={turnFilter === entry.value}
                    onClick={() => setTurnFilter(entry.value)}
                  >
                    {t(entry.label)}<span>{turnCounts[entry.value]}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          {visibleTurns.length ? (
            <ul className="swarm__turns" onKeyDown={moveTurns}>
              {visibleTurns.map((assignment) => {
                const display = assignmentDisplayStatus(assignment.status, live)
                const clock = assignment.at !== undefined ? formatClock(assignment.at, referenceDate, language) : ''
                return (
                  <li key={assignment.id}>
                    <button
                      type="button"
                      className="swarm__turn"
                      data-status={display}
                      onClick={(event) => onOpen(assignment, event.currentTarget)}
                    >
                      <span className="swarm__turn-copy">
                        <strong>{assignment.task}</strong>
                        <span>
                          {t(ASSIGNMENT_LABEL[display])}
                          {clock ? ` · ${clock}` : ''}
                        </span>
                      </span>
                      <span className="swarm__turn-open">{t('View this turn')}</span>
                      <ChevronRight size={14} aria-hidden="true" />
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="swarm__note">
              {turns.length ? t('Nothing in this filter') : t('No tasks yet')}
            </p>
          )}
        </section>
      </div>
    </section>
  )
})

function SwarmSession({ sessionKey }: { sessionKey: string | undefined }) {
  const t = useT()
  const titleId = useId()
  const detailId = useId()
  const detailNameId = useId()
  const backlogHeadingId = useId()
  const language = useAppStore((state) => state.settings.language ?? 'en')
  const swarmMode = useAppStore((state) => state.agentMode === 'swarm')
  const isStreaming = useAppStore((state) => state.isStreaming)
  const setAgentMode = useAppStore((state) => state.setAgentMode)
  const stopSwarmWorker = useAppStore((state) => state.stopSwarmWorker)
  const disbandSwarmWorker = useAppStore((state) => state.disbandSwarmWorker)
  const insertIntoComposer = useAppStore((state) => state.insertIntoComposer)
  const activeToolsRevision = useAppStore((state) => state.activeToolsRevision)
  const rosterSource = useAppStore((state) => state.uiStatuses.find((entry) => entry.key === SWARM_STATUS_KEY)?.text)
  const live = rosterSource !== undefined
  const liveStatus = useMemo(() => parseSwarmStatus(rosterSource), [rosterSource])
  const liveWorkerKeys = useMemo(
    () => new Set(liveStatus.workers.map((worker) => worker.name.trim().toLowerCase())),
    [liveStatus.workers]
  )
  const snapshot = useMemo(() => {
    const items = activeToolsRevision >= 0 ? useAppStore.getState().items : []
    return {
      items,
      workers: swarmWorkers(items),
      historyWorkers: swarmWorkerHistory(items),
      retired: swarmRetired(items),
      assignments: swarmAssignments(items),
      spawning: swarmSpawnPending(items)
    }
  }, [activeToolsRevision])
  const workers = useMemo(
    () => rosterForPage(
      liveStatus.workers,
      snapshot.workers,
      snapshot.assignments,
      live,
      snapshot.retired
    ),
    [live, liveStatus.workers, snapshot.workers, snapshot.assignments, snapshot.retired]
  )
  const assignments = useMemo(
    () => projectSwarmAssignments(snapshot.assignments, workers, live),
    [snapshot.assignments, workers, live]
  )
  const lanes = useMemo(
    () => swarmLanes(workers, assignments, snapshot.retired, {
      live,
      historyWorkers: snapshot.historyWorkers
    }),
    [workers, assignments, snapshot.retired, live, snapshot.historyWorkers]
  )
  const backlog = useMemo(() => swarmBacklog(assignments), [assignments])
  const team = useMemo(
    () => swarmTeam(snapshot.items, rosterSource),
    [snapshot.items, rosterSource]
  )
  const laneWorkers = useMemo(() => lanes.map((lane) => lane.worker), [lanes])
  const summary = useMemo(() => summarizeSwarm(laneWorkers), [laneWorkers])
  const situation = swarmSituation(summary, live, swarmMode)
  const teamSignal = swarmTeamSignal(summary, live)
  const assignmentCounts = useMemo(
    () => countAssignments(assignments, live),
    [assignments, live]
  )
  const totals = useMemo(
    () => swarmTotals(snapshot.items, liveStatus.workers, live),
    [snapshot.items, liveStatus.workers, live]
  )
  const elapsedBounds = useMemo(
    () => swarmElapsedBounds(laneWorkers, live, assignments),
    [laneWorkers, live, assignments]
  )
  const todayKey = new Date().toDateString()
  const referenceDate = useMemo(() => new Date(todayKey), [todayKey])

  const [filter, setFilter] = useState<SwarmWorkerFilter>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const searchInputRef = useRef<HTMLInputElement>(null)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [inspectCommit, setInspectCommit] = useState<string | null>(null)
  const [narrow, setNarrow] = useState(false)
  const narrowRef = useRef(narrow)
  narrowRef.current = narrow
  const trigger = useRef<HTMLElement | null>(null)
  const rowRefs = useRef(new Map<string, HTMLButtonElement | null>())
  const backRef = useRef<HTMLButtonElement | null>(null)
  const stopAllRef = useRef<HTMLButtonElement | null>(null)
  const readerRef = useRef<HTMLDivElement | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const [confirmStopAll, setConfirmStopAll] = useState(false)
  const [stoppingName, setStoppingName] = useState<string | null>(null)
  const [disbandingName, setDisbandingName] = useState<string | null>(null)
  const stopPending = stoppingName !== null
  const disbandPending = disbandingName !== null
  const working = live && summary.working > 0
  const hasData = workers.length > 0 || snapshot.assignments.length > 0 || snapshot.retired.length > 0
  const selectedLane = useMemo(
    () => lanes.find((lane) => lane.key === selectedKey) ?? null,
    [lanes, selectedKey]
  )
  const selected = useMemo(
    () => assignments.find((assignment) => assignment.id === selectedId),
    [assignments, selectedId]
  )
  const loadToolOutput = useAppStore((state) => state.loadToolOutput)
  const parent = useMemo(() => selected
    ? subagentTaskTool(snapshot.items, selected.id)
    : undefined, [selected, snapshot.items])
  const truncatedCall = (parent?.detailsTruncated || parent?.resultTruncated) ? parent.toolCallId : undefined
  useEffect(() => {
    if (sessionKey && truncatedCall) void loadToolOutput(sessionKey, truncatedCall)
  }, [sessionKey, truncatedCall, loadToolOutput])

  const searchActive = searchQuery.trim().length > 0
  const rows = useMemo(() => {
    const visible = new Set(filterWorkers(laneWorkers, live, filter).map((worker) => worker.name.trim().toLowerCase()))
    return lanes.filter((lane) => visible.has(lane.key) && (!searchActive || laneMatchesQuery(lane, searchQuery)))
  }, [lanes, laneWorkers, live, filter, searchActive, searchQuery])
  const visibleBacklog = useMemo(() => {
    if (filter !== 'all' && filter !== 'active') return []
    return searchActive
      ? backlog.filter((entry) => assignmentMatchesQuery(entry, searchQuery))
      : backlog
  }, [backlog, filter, searchActive, searchQuery])
  const counts = useMemo(() => ({
    all: laneWorkers.length,
    active: filterWorkers(laneWorkers, live, 'active').length,
    idle: filterWorkers(laneWorkers, live, 'idle').length,
    failed: filterWorkers(laneWorkers, live, 'failed').length
  }), [laneWorkers, live])
  const filters: { value: SwarmWorkerFilter; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'active', label: 'At work' },
    { value: 'idle', label: 'Idle' },
    { value: 'failed', label: 'Failed' }
  ]
  const conflictLanes = useMemo(
    () => lanes.filter((lane) => lane.worker.conflict === true),
    [lanes]
  )
  const approvalLanes = useMemo(
    () => (live ? lanes.filter((lane) => !lane.retired && lane.worker.waitingApproval === true) : []),
    [lanes, live]
  )
  const failedLanes = useMemo(
    () => lanes.filter((lane) => isWorkerFailed(lane.worker, live)),
    [lanes, live]
  )
  const unmergedCount = team?.unmergedCount ?? lanes.filter((lane) => lane.worker.unmerged === true).length
  const conflictCount = team?.conflictCount ?? conflictLanes.length
  const showGitStrip = Boolean(team)
  const canReviewOrchestratorDiff = Boolean(
    team?.mode === 'git' &&
    team.orchestratorHead &&
    team.orchestratorHead !== team.base
  )

  const readings: { key: string; label: string; value?: string; tone?: string; elapsed?: boolean }[] = []
  if (assignmentCounts.total > 0) {
    readings.push({
      key: 'done',
      label: 'Done',
      value: `${assignmentCounts.completed}/${assignmentCounts.total}`
    })
  }
  if (assignmentCounts.active > 0) {
    readings.push({ key: 'running', label: 'Running', value: String(assignmentCounts.active) })
  }
  if (assignmentCounts.queued > 0) {
    readings.push({ key: 'queued', label: 'Queued', value: String(assignmentCounts.queued) })
  }
  if (assignmentCounts.failed > 0) {
    readings.push({ key: 'failed', label: 'Failed', value: String(assignmentCounts.failed), tone: 'danger' })
  }
  if (totals.tokens > 0) {
    readings.push({ key: 'tokens', label: 'Tokens', value: formatTokens(totals.tokens) })
  }
  if (totals.cost > 0) {
    readings.push({ key: 'cost', label: 'Cost', value: formatCost(totals.cost) })
  }
  if (elapsedBounds !== undefined) {
    readings.push({ key: 'elapsed', label: 'Elapsed', elapsed: true })
  }

  useEffect(() => {
    // The stop-all question cannot be answered once nothing is working; it
    // must not return by itself later when the lead dispatches again.
    if (!working && stoppingName !== '*') setConfirmStopAll(false)
  }, [working, stoppingName])

  useEffect(() => {
    if (!hasData) return
    const node = rootRef.current
    if (!node) return
    const measure = () => {
      if (node.clientWidth === 0) return
      setNarrow(node.clientWidth < NARROW_PANEL)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasData])

  useEffect(() => {
    if (selectedKey && !lanes.some((lane) => lane.key === selectedKey)) setSelectedKey(null)
  }, [lanes, selectedKey])

  useEffect(() => {
    if (!selectedId) return
    const frame = requestAnimationFrame(() => readerRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [selectedId])

  const setRowRef = useCallback((key: string, element: HTMLButtonElement | null) => {
    rowRefs.current.set(key, element)
  }, [])

  const setBackRef = useCallback((element: HTMLButtonElement | null) => {
    backRef.current = element
  }, [])

  const selectLane = useCallback((key: string) => {
    setSelectedKey((current) => {
      const next = current === key ? null : key
      if (next && narrowRef.current) requestAnimationFrame(() => backRef.current?.focus())
      return next
    })
  }, [])

  const openLane = useCallback((key: string) => {
    setSelectedKey(key)
    if (narrowRef.current) requestAnimationFrame(() => backRef.current?.focus())
    else requestAnimationFrame(() => rowRefs.current.get(key)?.scrollIntoView({ block: 'nearest' }))
  }, [])

  const closeDetail = useCallback(() => {
    setSelectedKey((key) => {
      requestAnimationFrame(() => {
        const row = key ? rowRefs.current.get(key) : null
        if (row && row.getClientRects().length) row.focus()
        // The filter may have hidden the lane while its dossier was open; the
        // Back button is gone with the dossier, so the panel itself takes the
        // keyboard instead of dropping it to <body>.
        else rootRef.current?.focus()
      })
      return null
    })
  }, [])

  const openTurn = useCallback((assignment: SwarmAssignment, element: HTMLElement, laneKey?: string) => {
    trigger.current = element
    if (laneKey) setSelectedKey(laneKey)
    setSelectedId(assignment.id)
  }, [])

  const closeReader = useCallback(() => {
    setSelectedId(null)
    requestAnimationFrame(() => {
      const target = trigger.current
      if (target && target.getClientRects().length) target.focus()
      else if (backRef.current) backRef.current.focus()
      else rootRef.current?.focus()
    })
  }, [])

  const leaveReader = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    closeReader()
  }

  const stop = useCallback(async (name: string) => {
    if (!live || stopPending) return
    setStoppingName(name)
    let accepted = false
    try {
      await stopSwarmWorker(name, sessionKey)
      accepted = true
    } catch (cause) {
      useAppStore.getState().showToast(t(errorText(cause)), 'warning')
    } finally {
      setStoppingName(null)
    }
    // The stop control unmounts once the worker leaves "working"; moving the
    // keyboard first keeps it from falling to <body> (or from staying on a
    // button that is about to disappear). Restore only when the keyboard was
    // actually there: a slow stop must not pull the caret out of the composer.
    if (!accepted) return
    requestAnimationFrame(() => {
      if (name === '*') return
      const active = document.activeElement
      const lost = active === document.body
        || (active instanceof HTMLElement && active.classList.contains('swarm__stop'))
      if (!lost) return
      const key = name.trim().toLowerCase()
      const lane = rowRefs.current.get(key)
      if (lane && lane.getClientRects().length) lane.focus()
      else if (backRef.current?.getClientRects().length) backRef.current.focus()
      else rootRef.current?.focus()
    })
  }, [live, stopPending, stopSwarmWorker, sessionKey, t])

  const disband = useCallback(async (name: string) => {
    if (!live || stopPending || disbandPending) return
    setDisbandingName(name)
    let accepted = false
    try {
      accepted = await disbandSwarmWorker(name, sessionKey)
    } catch (cause) {
      useAppStore.getState().showToast(t(errorText(cause)), 'warning')
    } finally {
      setDisbandingName(null)
    }
    if (!accepted) return
    requestAnimationFrame(() => {
      const active = document.activeElement
      const lost = active === document.body
        || (active instanceof HTMLElement && active.classList.contains('swarm__action--danger'))
      if (!lost) return
      if (backRef.current?.getClientRects().length) backRef.current.focus()
      else rootRef.current?.focus()
    })
  }, [live, stopPending, disbandPending, disbandSwarmWorker, sessionKey, t])

  const askLead = useCallback((worker: SwarmWorkerState, failed: boolean) => {
    insertIntoComposer(leadFollowUpPrompt(worker, failed), 'append', sessionKey)
    focusComposer()
  }, [insertIntoComposer, sessionKey])

  const openCommit = useCallback((hash: string) => {
    setInspectCommit(hash)
  }, [])

  const move = (event: KeyboardEvent<HTMLUListElement>) => {
    const keys = rows.map((lane) => lane.key)
    const index = keys.findIndex((key) => rowRefs.current.get(key) === document.activeElement)
    if (index < 0) return
    const next = rowIndexAfterKey(event.key, index, keys.length)
    if (next === undefined) return
    event.preventDefault()
    rowRefs.current.get(keys[next])?.focus()
  }

  if (!lanes.length && !backlog.length) {
    return (
      <div className="swarm swarm--empty">
        <Network size={24} aria-hidden="true" />
        <h2>{t(snapshot.spawning ? 'Creating workers…' : 'No workers in this conversation')}</h2>
        {snapshot.spawning ? (
          <p>{t('The lead is creating the team. Workers will show up here.')}</p>
        ) : (
          <>
            <ol className="swarm__steps">
              <li data-done={swarmMode || undefined}>{t('Turn on Swarm Mode')}</li>
              <li>{t('Describe the goal in the composer')}</li>
              <li>{t('In a regular folder, workers edit the project files directly.')}</li>
              <li>{t('In a Git repository, workers use separate worktrees and changes are checked before integration.')}</li>
            </ol>
            <button
              type="button"
              className="btn"
              disabled={!swarmMode && isStreaming}
              title={!swarmMode && isStreaming ? t('Stop the current run before changing modes') : undefined}
              onClick={() => {
                if (!swarmMode) void setAgentMode('swarm')
                focusComposer()
              }}
            >
              {t(swarmMode ? 'Describe the work' : 'Use Swarm Mode')}
              <ArrowRight size={14} aria-hidden="true" />
            </button>
          </>
        )}
      </div>
    )
  }

  const situationText = situation.count === undefined
    ? t(situation.key)
    : t(situation.key).replace('{count}', String(situation.count))

  return (
    <>
      <div
        ref={rootRef}
        tabIndex={-1}
        className="swarm"
        data-selected={selectedLane ? true : undefined}
        data-narrow={narrow || undefined}
      >
        <header className="swarm__head">
          <div className="swarm__title-row">
            <span className="swarm__live" data-status={teamSignal}>
              <StatusSignal />
              <span>{t(live ? 'Live' : 'Snapshot')}</span>
            </span>
            <p className="swarm__situation" id={titleId} role="status">{situationText}</p>
            <span className="swarm__spacer" />
            {working ? (
              <button
                ref={stopAllRef}
                type="button"
                className="swarm__stop swarm__stop-all"
                disabled={stopPending}
                aria-busy={stoppingName === '*' || undefined}
                onClick={() => setConfirmStopAll(true)}
              >
                {t(stoppingName === '*' ? 'Stopping…' : 'Stop all')}
              </button>
            ) : null}
          </div>
          <div className="swarm__meta-row">
            {readings.length ? (
              <dl className="swarm__readings">
                {readings.map((reading) => (
                  <div key={reading.key} className="swarm__reading" data-tone={reading.tone}>
                    <dt>{t(reading.label)}</dt>
                    <dd>
                      {reading.elapsed && elapsedBounds ? (
                        <ElapsedTick
                          startedAt={elapsedBounds.start}
                          finishedAt={elapsedBounds.end}
                          ticking={elapsedBounds.ticking}
                          language={language}
                        />
                      ) : reading.value}
                    </dd>
                  </div>
                ))}
              </dl>
            ) : null}
            <div className="swarm__controls">
              <div className="swarm__search">
                <Search size={12} aria-hidden="true" />
                <input
                  ref={searchInputRef}
                  type="search"
                  className="swarm__search-input"
                  value={searchQuery}
                  placeholder={t('Search workers or tasks')}
                  aria-label={t('Search workers or tasks')}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                    if (event.key !== 'Escape' || !searchQuery) return
                    event.preventDefault()
                    event.stopPropagation()
                    setSearchQuery('')
                  }}
                />
                {searchQuery ? (
                  <button
                    type="button"
                    className="swarm__search-clear"
                    aria-label={t('Clear search')}
                    title={t('Clear search')}
                    onClick={() => setSearchQuery('')}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
              <div className="swarm__filters" role="group" aria-label={t('Filter workers')}>
                {filters.map((entry) => (
                  <button
                    key={entry.value}
                    type="button"
                    className="swarm__filter"
                    aria-pressed={filter === entry.value}
                    onClick={() => setFilter(entry.value)}
                  >
                    {t(entry.label)}<span>{counts[entry.value]}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
          {showGitStrip && team ? (
            <div className="swarm__git-bar">
              <span className="swarm__git-mode">
                {team.mode === 'folder' ? (
                  <FolderOpen size={12} aria-hidden="true" />
                ) : (
                  <GitBranch size={12} aria-hidden="true" />
                )}
                <span>{t(team.mode === 'folder' ? 'Shared folder' : 'Git worktrees')}</span>
              </span>
              {team.targetLabel ? (
                <span className="swarm__git-item">
                  <span>{t('Base')}</span>
                  <code>{team.targetLabel}</code>
                </span>
              ) : team.base ? (
                <span className="swarm__git-item">
                  <span>{t('Base')}</span>
                  <code>{team.base.slice(0, 8)}</code>
                </span>
              ) : null}
              {team.orchestratorHead ? (
                <span className="swarm__git-item">
                  <span>{t('Orchestrator')}</span>
                  <code>{team.orchestratorHead.slice(0, 8)}</code>
                </span>
              ) : null}
              {unmergedCount > 0 ? (
                <span className="swarm__pill" data-tone="warn">
                  {t('{count} unmerged').replace('{count}', String(unmergedCount))}
                </span>
              ) : null}
              {conflictCount > 0 ? (
                <span className="swarm__pill" data-tone="danger">
                  {t(conflictCount === 1 ? '{count} conflict' : '{count} conflicts').replace('{count}', String(conflictCount))}
                </span>
              ) : null}
              {team.integratedHead && team.integratedHead === team.orchestratorHead ? (
                <span className="swarm__pill" data-tone="success">{t('Integrated')}</span>
              ) : null}
              {canReviewOrchestratorDiff && team.orchestratorHead ? (
                <button
                  type="button"
                  className="swarm__git-review"
                  title={t('Inspect commit {hash}').replace('{hash}', () => team.orchestratorHead ?? '')}
                  onClick={() => team.orchestratorHead && openCommit(team.orchestratorHead)}
                >
                  <FileDiff size={12} aria-hidden="true" />
                  <span>{t('Latest merge')}</span>
                </button>
              ) : null}
            </div>
          ) : null}
          {assignmentCounts.total > 0 ? (
            <div className="swarm__progress" aria-hidden="true">
              {assignmentCounts.completed > 0 ? <span data-tone="completed" style={{ flexGrow: assignmentCounts.completed }} /> : null}
              {assignmentCounts.active > 0 ? <span data-tone="active" style={{ flexGrow: assignmentCounts.active }} /> : null}
              {assignmentCounts.queued > 0 ? <span data-tone="queued" style={{ flexGrow: assignmentCounts.queued }} /> : null}
              {assignmentCounts.failed > 0 ? <span data-tone="failed" style={{ flexGrow: assignmentCounts.failed }} /> : null}
            </div>
          ) : null}
          {conflictLanes.length > 0 || approvalLanes.length > 0 || failedLanes.length > 0 ? (
            <div
              className="swarm__alerts"
              role="group"
              aria-label={t(conflictLanes.length === 0 && approvalLanes.length === 0 ? 'Failed workers' : 'Team alerts')}
            >
              {conflictLanes.map((lane) => (
                <button
                  key={`conflict:${lane.key}`}
                  type="button"
                  className="swarm__alert"
                  title={lane.worker.errorMessage ?? t('Conflict')}
                  onClick={() => {
                    setFilter('all')
                    setSearchQuery('')
                    openLane(lane.key)
                  }}
                >
                  <CircleAlert size={13} aria-hidden="true" />
                  <strong>{lane.worker.name}</strong>
                  <span>{t('Conflict')}{lane.worker.branch ? ` · ${lane.worker.branch}` : ''}</span>
                </button>
              ))}
              {approvalLanes.map((lane) => (
                <button
                  key={`approval:${lane.key}`}
                  type="button"
                  className="swarm__alert"
                  data-tone="warn"
                  title={lane.worker.pendingApprovalTool ?? t('Waiting for approval')}
                  onClick={() => {
                    setFilter('all')
                    setSearchQuery('')
                    openLane(lane.key)
                  }}
                >
                  <ShieldAlert size={13} aria-hidden="true" />
                  <strong>{lane.worker.name}</strong>
                  <span>
                    {t('Waiting for approval')}
                    {lane.worker.pendingApprovalTool ? ` · ${lane.worker.pendingApprovalTool}` : ''}
                  </span>
                </button>
              ))}
              {failedLanes
                .filter((lane) => !lane.worker.conflict)
                .map((lane) => (
                  <button
                    key={lane.key}
                    type="button"
                    className="swarm__alert"
                    title={lane.worker.errorMessage ?? t(STATUS_LABEL.failed)}
                    onClick={() => {
                      setFilter('all')
                      setSearchQuery('')
                      openLane(lane.key)
                    }}
                  >
                    <CircleAlert size={13} aria-hidden="true" />
                    <strong>{lane.worker.name}</strong>
                    {lane.worker.errorMessage ? <span>{lane.worker.errorMessage}</span> : null}
                  </button>
                ))}
            </div>
          ) : null}
          {live && (team?.mode === 'folder' || laneWorkers.some((worker) => worker.sharedFolder)) ? (
            <p className="swarm__notice">{t('Shared folder. Edits take effect immediately and remain when workers stop.')}</p>
          ) : null}
          {live && !swarmMode && summary.working === 0 ? (
            <p className="swarm__notice">{t('Swarm Mode is off. Workers are idle.')}</p>
          ) : null}
        </header>
        {selected ? (
          <div
            ref={readerRef}
            tabIndex={-1}
            className="swarm__reader"
            role="region"
            aria-label={selected.task}
            onKeyDown={leaveReader}
          >
            <SubagentConversation
              target={{ task: !live && selected.status === 'running' ? { ...selected.result, status: 'dispatched' } : selected.result }}
              transcriptLoad={parent && sessionKey && truncatedCall ? {
                loading: parent.resultLoading,
                failed: parent.resultLoadFailed,
                onRetry: () => void loadToolOutput(sessionKey, truncatedCall, { retry: true })
              } : undefined}
              onBack={closeReader}
            />
          </div>
        ) : (
          <div className="swarm__stage">
            <div className="swarm__board">
              {rows.length ? (
                <ul className="swarm__lanes" aria-label={t('Workers')} onKeyDown={move}>
                  {rows.map((lane) => (
                    <LaneRow
                      key={lane.key}
                      lane={lane}
                      live={live}
                      referenceDate={referenceDate}
                      language={language}
                      selected={selectedKey === lane.key}
                      detailId={detailId}
                      searchActive={searchActive}
                      stopPending={stopPending}
                      stoppingThis={stoppingName === '*' || stoppingName === lane.worker.name}
                      setRowRef={setRowRef}
                      onSelectLane={selectLane}
                      onStopWorker={stop}
                      onOpenTask={openTurn}
                    />
                  ))}
                </ul>
              ) : visibleBacklog.length === 0 ? (
                <p className="swarm__notice">
                  {t(searchActive ? 'No workers or tasks match this search' : 'Nothing in this filter')}
                </p>
              ) : null}
              {visibleBacklog.length > 0 ? (
                <section className="swarm__backlog" aria-labelledby={backlogHeadingId}>
                  <div className="swarm__backlog-head">
                    <h3 id={backlogHeadingId}>{t('Shared backlog')}</h3>
                    <span>{visibleBacklog.length}</span>
                  </div>
                  <ul className="swarm__lane-blocks" onKeyDown={moveTaskGrid}>
                    {visibleBacklog.map((assignment) => {
                      const display = assignmentDisplayStatus(assignment.status, live)
                      const clock = assignment.at !== undefined ? formatClock(assignment.at, referenceDate, language) : ''
                      const label = `${assignment.task} · ${t(ASSIGNMENT_LABEL[display])}${clock ? ` · ${clock}` : ''}`
                      return (
                        <li key={assignment.id}>
                          <button
                            type="button"
                            className="swarm__task"
                            data-status={display}
                            title={label}
                            aria-label={label}
                            onClick={(event) => openTurn(assignment, event.currentTarget)}
                          >
                            <span className="swarm__task-text">{assignment.task}</span>
                            <span className="swarm__task-meta">
                              <span className="swarm__task-status" data-status={display}>{t(ASSIGNMENT_LABEL[display])}</span>
                              {clock ? <span className="swarm__task-clock">{clock}</span> : null}
                            </span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </section>
              ) : null}
            </div>
            {selectedLane ? (
              <WorkerInspector
                key={selectedLane.key}
                lane={selectedLane}
                live={live}
                isLiveWorker={liveWorkerKeys.has(selectedLane.key)}
                narrow={narrow}
                referenceDate={referenceDate}
                language={language}
                detailId={detailId}
                detailNameId={detailNameId}
                stopPending={stopPending}
                stoppingThis={stoppingName === '*' || stoppingName === selectedLane.worker.name}
                disbandPending={disbandPending}
                disbandingThis={disbandingName === selectedLane.worker.name}
                backRef={setBackRef}
                onBack={closeDetail}
                onStop={stop}
                onDisband={disband}
                onAskLead={askLead}
                onInspectCommit={openCommit}
                onOpen={openTurn}
              />
            ) : null}
          </div>
        )}
        {confirmStopAll && (working || stoppingName === '*') ? (
          <ConfirmDialog
            title={t('Stop all active workers?')}
            body={t('Their current and queued tasks will be cancelled. Reports already returned remain available.')}
            confirmLabel={stoppingName === '*' ? 'Stopping…' : 'Stop all'}
            confirmBusy={stoppingName === '*'}
            tone="danger"
            onCancel={() => {
              if (stoppingName !== '*') setConfirmStopAll(false)
            }}
            onConfirm={async () => {
              try {
                await stop('*')
              } finally {
                setConfirmStopAll(false)
                requestAnimationFrame(() => {
                  const active = document.activeElement
                  const onStopAll = active instanceof HTMLElement
                    && (active === stopAllRef.current || active.classList.contains('swarm__stop'))
                  // The dialog hands the keyboard back to the button that
                  // opened it; that button unmounts with the stopped roster, so
                  // a keyboard still there (or already lost) moves somewhere
                  // real. A reader who focused elsewhere keeps their place.
                  if (active !== document.body && !onStopAll) return
                  const rowButtons = [...(rootRef.current?.querySelectorAll<HTMLButtonElement>('.swarm__worker-toggle') ?? [])]
                  const firstRow = rowButtons.find((row) => row.getClientRects().length > 0)
                  if (firstRow) firstRow.focus()
                  else if (backRef.current?.getClientRects().length) backRef.current.focus()
                  else rootRef.current?.focus()
                })
              }
            }}
          />
        ) : null}
        {inspectCommit ? (
          <Suspense fallback={null}>
            <CommitDetailDialog hash={inspectCommit} onClose={() => setInspectCommit(null)} />
          </Suspense>
        ) : null}
      </div>
    </>
  )
}

/** The current conversation's worker team and the selected worker's report. */
export const SwarmPanel = memo(function SwarmPanel() {
  const sessionKey = useAppStore((state) => state.activeSessionFile ?? state.draftId)
  const clientKey = useAppStore((state) => state.clientKey)
  return <SwarmSession key={clientKey || sessionKey || 'empty'} sessionKey={sessionKey} />
})
