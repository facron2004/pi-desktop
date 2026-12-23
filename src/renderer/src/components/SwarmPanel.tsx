import { memo, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowRight, ChevronRight, CircleAlert, Network, Square } from 'lucide-react'
import type { AppLanguage } from '@shared/types'
import { formatClock, formatCost, formatTokens } from '../lib/format'
import { formatElapsed } from '../lib/elapsed'
import { useT } from '../lib/i18n'
import { rowIndexAfterKey } from '../lib/row-nav'
import { subagentTaskTool } from '../lib/subagents'
import {
  assignmentDisplayStatus,
  countAssignments,
  displayStatusOf,
  filterAssignments,
  filterWorkers,
  isSwarmWorking,
  parseSwarmSnapshots,
  rosterForPage,
  summarizeSwarm,
  swarmAssignments,
  swarmElapsedMs,
  swarmLanes,
  swarmRetired,
  swarmRosterLine,
  swarmSignalOf,
  swarmSituation,
  swarmSpawnPending,
  swarmTeamSignal,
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
import { useAppStore } from '../store/useAppStore'
import { ConfirmDialog } from './ConfirmDialog'
import { Markdown } from './Markdown'
import { StatusSignal } from './StatusSignal'
import { SubagentAvatar } from './SubagentAvatar'
import { SubagentConversation } from './SubagentConversation'
import '../styles/swarm-panel.css'

/**
 * Below this width the inspector replaces the board and focuses its own Back.
 * It is the stylesheet's board-replacement breakpoint (`@container (max-width:
 * 879px)`): the two are one decision, so change them together.
 */
const NARROW_PANEL = 880

const STATUS_LABEL: Record<SwarmDisplayStatus, string> = {
  starting: 'Starting',
  working: 'Working',
  queued: 'Queued',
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
  if (line.kind === 'tool') return t('Running {tool}').replace('{tool}', () => line.tool)
  if (line.kind === 'activity') return t(line.text)
  if (line.kind === 'error') return line.text
  if (line.kind === 'last') return t('Last: {task}').replace('{task}', () => line.text)
  return ''
}

function activityOf(line: SwarmRosterLine, t: (text: string) => string): string {
  if (line.kind === 'tool' || line.kind === 'activity' || line.kind === 'error') return rosterText(line, t)
  return ''
}

function durationOf(
  worker: SwarmWorkerState,
  status: SwarmDisplayStatus,
  now: number
): number | undefined {
  const end = status === 'working' || status === 'starting' ? now : worker.finishedAt
  if (worker.startedAt === undefined || end === undefined) return undefined
  return Math.max(0, end - worker.startedAt)
}

function taskIndexAfterKey(key: string, index: number, count: number): number | undefined {
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    return rowIndexAfterKey(key === 'ArrowLeft' ? 'ArrowUp' : 'ArrowDown', index, count)
  }
  return rowIndexAfterKey(key, index, count)
}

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

function LaneRow({
  lane,
  live,
  now,
  language,
  selected,
  stopPending,
  stoppingThis,
  toggleRef,
  onSelect,
  onStop,
  onOpenTask
}: {
  lane: SwarmLane
  live: boolean
  now: number
  language: AppLanguage
  selected: boolean
  stopPending: boolean
  stoppingThis: boolean
  toggleRef: (element: HTMLButtonElement | null) => void
  onSelect: () => void
  onStop: () => void
  onOpenTask: (assignment: SwarmAssignment, element: HTMLElement) => void
}) {
  const t = useT()
  const worker = lane.worker
  const status = displayStatusOf(worker, live)
  const busy = live && !lane.retired && isSwarmWorking(worker)
  const duration = durationOf(worker, status, now)
  const line = swarmRosterLine(worker, live)
  const activity = activityOf(line, t)
  const signal = swarmSignalOf(lane.retired ? 'stopped' : status)
  const missing = '—'

  const moveTasks = (event: KeyboardEvent<HTMLUListElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    const blocks = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.swarm__task')]
    const index = blocks.indexOf(document.activeElement as HTMLButtonElement)
    if (index < 0) return
    const next = taskIndexAfterKey(event.key, index, blocks.length)
    if (next === undefined) return
    event.preventDefault()
    blocks[next]?.focus()
  }

  return (
    <li
      className="swarm__worker"
      data-status={status}
      data-selected={selected || undefined}
      data-retired={lane.retired || undefined}
    >
      <div className="swarm__lane-head">
        <button
          ref={toggleRef}
          type="button"
          className="swarm__worker-toggle"
          aria-pressed={selected}
          aria-controls={selected ? 'swarm-worker-detail' : undefined}
          onClick={onSelect}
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
            <span className="swarm__badge" data-status={status === 'failed' ? 'failed' : undefined}>
              {lane.retired ? t('Retired') : t(STATUS_LABEL[status])}
            </span>
            {live && !lane.retired && worker.queued ? (
              <span className="swarm__queue">{t('{count} queued').replace('{count}', String(worker.queued))}</span>
            ) : null}
            <span className="swarm__metric" title={t('Tokens')}>{formatTokens(worker.tokens)}</span>
            <span className="swarm__metric" title={t('Elapsed')}>
              {duration !== undefined ? formatElapsed(duration, language) : missing}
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
            onStop={onStop}
          />
        ) : null}
      </div>
      <div className="swarm__lane-tasks">
        {activity ? (
          <p className="swarm__lane-activity" data-status={line.kind === 'error' ? 'failed' : undefined} title={activity}>
            {activity}
          </p>
        ) : null}
        {lane.assignments.length ? (
          <ul
            className="swarm__lane-blocks"
            aria-label={t('Tasks for {name}').replace('{name}', () => worker.name)}
            onKeyDown={moveTasks}
          >
            {lane.assignments.map((assignment) => {
              const display = assignmentDisplayStatus(assignment.status, live)
              const clock = assignment.at !== undefined ? formatClock(assignment.at, new Date(now), language) : ''
              const label = `${assignment.task} · ${t(ASSIGNMENT_LABEL[display])}${clock ? ` · ${clock}` : ''}`
              return (
                <li key={assignment.id}>
                  <button
                    type="button"
                    className="swarm__task"
                    data-status={display}
                    title={label}
                    aria-label={label}
                    onClick={(event) => onOpenTask(assignment, event.currentTarget)}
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
        ) : <p className="swarm__lane-empty">{t('No tasks yet')}</p>}
      </div>
    </li>
  )
}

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

function WorkerInspector({
  lane,
  live,
  now,
  language,
  stopPending,
  stoppingThis,
  backRef,
  onBack,
  onStop,
  onOpen
}: {
  lane: SwarmLane
  live: boolean
  now: number
  language: AppLanguage
  stopPending: boolean
  stoppingThis: boolean
  backRef: (element: HTMLButtonElement | null) => void
  onBack: () => void
  onStop: () => void
  onOpen: (assignment: SwarmAssignment, element: HTMLElement) => void
}) {
  const t = useT()
  const worker = lane.worker
  const status = displayStatusOf(worker, live)
  const busy = live && !lane.retired && isSwarmWorking(worker)
  const duration = durationOf(worker, status, now)
  const line = swarmRosterLine(worker, live)
  const activity = activityOf(line, t)
  const model = worker.model?.split('/').pop()
  const [turnFilter, setTurnFilter] = useState<SwarmAssignmentFilter>('all')
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<number | null>(null)
  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
  }, [])
  // Newest first: the report the reader is most likely to want is the last one.
  const turns = [...lane.assignments].reverse()
  const visibleTurns = filterAssignments(turns, turnFilter, live)
  const turnCounts: Record<SwarmAssignmentFilter, number> = {
    all: turns.length,
    active: filterAssignments(turns, 'active', live).length,
    done: filterAssignments(turns, 'done', live).length,
    failed: filterAssignments(turns, 'failed', live).length
  }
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

  const copy = () => {
    if (!worker.output) return
    void navigator.clipboard.writeText(worker.output).then(
      () => {
        setCopied(true)
        if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
        copyTimer.current = window.setTimeout(() => setCopied(false), 1600)
      },
      (cause: unknown) => useAppStore.getState().showToast(t(errorText(cause)), 'warning')
    )
  }

  return (
    <section
      id="swarm-worker-detail"
      className="swarm__inspector"
      aria-labelledby="swarm-detail-name"
      onKeyDown={leave}
    >
      <header className="swarm__inspector-head">
        <button ref={backRef} type="button" className="swarm__back" onClick={onBack}>
          {t('Back')}
        </button>
        <SubagentAvatar workerName={worker.name} size={20} />
        <h3 id="swarm-detail-name" title={worker.name}>{worker.name}</h3>
        <span className="swarm__badge" data-status={status === 'failed' ? 'failed' : undefined}>
          {lane.retired ? t('Retired') : t(STATUS_LABEL[status])}
        </span>
        {busy ? (
          <StopButton
            name={worker.name}
            stoppingThis={stoppingThis}
            stopPending={stopPending}
            onStop={onStop}
          />
        ) : null}
      </header>
      <div className="swarm__inspector-body">
        {worker.role ? <p className="swarm__detail-role">{worker.role}</p> : null}
        <section className="swarm__brief">
          <h4>{t('Task')}</h4>
          <p>{task ?? t('No task yet')}</p>
        </section>
        {activity ? (
          <p className="swarm__lane-activity" data-status={line.kind === 'error' ? 'failed' : undefined} title={activity}>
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
            <dd>{duration !== undefined ? formatElapsed(duration, language) : '—'}</dd>
          </div>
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
        {worker.branch ? (
          <p className="swarm__checkout" title={worker.worktree}>
            <code>{worker.branch}</code>
            {worker.commit ? <code title={worker.commit}> · {worker.commit.slice(0, 8)}</code> : null}
            {worker.orchestrator ? <> → <code>{worker.orchestrator}</code></> : null}
          </p>
        ) : null}
        {worker.recycled && !busy ? (
          <p className="swarm__detail-role">{t('The process was released. The next task starts it again.')}</p>
        ) : null}
        <section className="swarm__report">
          <div className="swarm__report-head">
            <h4>{t(busy ? 'Live worker output' : 'Worker report')}</h4>
            {!busy && worker.output ? (
              <button type="button" className="swarm__copy" onClick={copy}>
                {t(copied ? 'Copied' : 'Copy')}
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
                const clock = assignment.at !== undefined ? formatClock(assignment.at, new Date(now), language) : ''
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
}

function SwarmSession({ sessionKey }: { sessionKey: string | undefined }) {
  const t = useT()
  const titleId = useId()
  const language = useAppStore((state) => state.settings.language ?? 'en')
  const swarmMode = useAppStore((state) => state.agentMode === 'swarm')
  const isStreaming = useAppStore((state) => state.isStreaming)
  const setAgentMode = useAppStore((state) => state.setAgentMode)
  const stopSwarmWorker = useAppStore((state) => state.stopSwarmWorker)
  const activeToolsRevision = useAppStore((state) => state.activeToolsRevision)
  const rosterSource = useAppStore((state) => state.uiStatuses.find((entry) => entry.key === SWARM_STATUS_KEY)?.text)
  const live = rosterSource !== undefined
  const snapshot = useMemo(() => {
    const items = useAppStore.getState().items
    return {
      workers: swarmWorkers(items),
      retired: swarmRetired(items),
      assignments: swarmAssignments(items),
      spawning: swarmSpawnPending(items)
    }
  }, [activeToolsRevision])
  const workers = useMemo(
    () => rosterForPage(
      parseSwarmSnapshots(rosterSource),
      snapshot.workers,
      snapshot.assignments,
      live,
      snapshot.retired
    ),
    [live, rosterSource, snapshot.workers, snapshot.assignments, snapshot.retired]
  )
  const lanes = useMemo(
    () => swarmLanes(workers, snapshot.assignments, snapshot.retired),
    [workers, snapshot.assignments, snapshot.retired]
  )
  const laneWorkers = useMemo(() => lanes.map((lane) => lane.worker), [lanes])
  const summary = useMemo(() => summarizeSwarm(laneWorkers), [laneWorkers])
  const situation = swarmSituation(summary, live, swarmMode)
  const teamSignal = swarmTeamSignal(summary, live)
  const assignmentCounts = useMemo(
    () => countAssignments(snapshot.assignments, live),
    [snapshot.assignments, live]
  )
  const [filter, setFilter] = useState<SwarmWorkerFilter>('all')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [narrow, setNarrow] = useState(false)
  const trigger = useRef<HTMLElement | null>(null)
  const rowRefs = useRef(new Map<string, HTMLButtonElement | null>())
  const backRef = useRef<HTMLButtonElement | null>(null)
  const stopAllRef = useRef<HTMLButtonElement | null>(null)
  const readerRef = useRef<HTMLDivElement | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const [confirmStopAll, setConfirmStopAll] = useState(false)
  const [stoppingName, setStoppingName] = useState<string | null>(null)
  const stopPending = stoppingName !== null
  const [now, setNow] = useState(Date.now)
  const working = live && summary.working > 0
  const hasData = workers.length > 0 || snapshot.assignments.length > 0 || snapshot.retired.length > 0
  const selectedLane = lanes.find((lane) => lane.key === selectedKey) ?? null
  const selected = snapshot.assignments.find((assignment) => assignment.id === selectedId)
  const loadToolOutput = useAppStore((state) => state.loadToolOutput)
  const parent = useMemo(() => selected
    ? subagentTaskTool(useAppStore.getState().items, selected.id)
    : undefined, [selected])
  const truncatedCall = parent?.resultTruncated ? parent.toolCallId : undefined
  useEffect(() => {
    if (sessionKey && truncatedCall) void loadToolOutput(sessionKey, truncatedCall)
  }, [sessionKey, truncatedCall, loadToolOutput])
  const tokenTotal = useMemo(
    () => lanes.reduce((total, lane) => total + (lane.worker.tokens ?? 0), 0),
    [lanes]
  )
  const elapsed = swarmElapsedMs(laneWorkers, now, live, snapshot.assignments)
  const rows = useMemo(() => {
    const visible = new Set(filterWorkers(laneWorkers, live, filter).map((worker) => worker.name.trim().toLowerCase()))
    return lanes.filter((lane) => visible.has(lane.key))
  }, [lanes, laneWorkers, live, filter])
  const counts = {
    all: laneWorkers.length,
    active: filterWorkers(laneWorkers, live, 'active').length,
    idle: filterWorkers(laneWorkers, live, 'idle').length,
    failed: filterWorkers(laneWorkers, live, 'failed').length
  }
  const filters: { value: SwarmWorkerFilter; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'active', label: 'At work' },
    { value: 'idle', label: 'Idle' },
    { value: 'failed', label: 'Failed' }
  ]
  const failedLanes = lanes.filter((lane) => displayStatusOf(lane.worker, live) === 'failed')
  const readings: { key: string; label: string; value: string; tone?: string }[] = []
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
  if (tokenTotal > 0) {
    readings.push({ key: 'tokens', label: 'Tokens', value: formatTokens(tokenTotal) })
  }
  if (elapsed !== undefined) {
    readings.push({ key: 'elapsed', label: 'Elapsed', value: formatElapsed(elapsed, language) })
  }

  useEffect(() => {
    if (!working) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [working])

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

  function selectLane(key: string) {
    setSelectedKey((current) => {
      const next = current === key ? null : key
      if (next && narrow) requestAnimationFrame(() => backRef.current?.focus())
      return next
    })
  }

  function openLane(key: string) {
    setSelectedKey(key)
    if (narrow) requestAnimationFrame(() => backRef.current?.focus())
    else requestAnimationFrame(() => rowRefs.current.get(key)?.scrollIntoView({ block: 'nearest' }))
  }

  function closeDetail() {
    const key = selectedKey
    setSelectedKey(null)
    requestAnimationFrame(() => {
      const row = key ? rowRefs.current.get(key) : null
      if (row && row.getClientRects().length) row.focus()
      // The filter may have hidden the lane while its dossier was open; the
      // Back button is gone with the dossier, so the panel itself takes the
      // keyboard instead of dropping it to <body>.
      else rootRef.current?.focus()
    })
  }

  function openTurn(assignment: SwarmAssignment, element: HTMLElement, laneKey?: string) {
    trigger.current = element
    if (laneKey) setSelectedKey(laneKey)
    setSelectedId(assignment.id)
  }

  function closeReader() {
    const key = selectedKey
    setSelectedId(null)
    requestAnimationFrame(() => {
      const target = trigger.current
      if (target && target.getClientRects().length) target.focus()
      else if (backRef.current) backRef.current.focus()
      else if (key) rowRefs.current.get(key)?.focus()
    })
  }

  const leaveReader = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    closeReader()
  }

  async function stop(name: string) {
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
  }

  const move = (event: KeyboardEvent<HTMLUListElement>) => {
    const keys = rows.map((lane) => lane.key)
    const index = keys.findIndex((key) => rowRefs.current.get(key) === document.activeElement)
    if (index < 0) return
    const next = rowIndexAfterKey(event.key, index, keys.length)
    if (next === undefined) return
    event.preventDefault()
    rowRefs.current.get(keys[next])?.focus()
  }

  if (!lanes.length) {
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
                    <dd>{reading.value}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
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
          {assignmentCounts.total > 0 ? (
            <div className="swarm__progress" aria-hidden="true">
              {assignmentCounts.completed > 0 ? <span data-tone="completed" style={{ flexGrow: assignmentCounts.completed }} /> : null}
              {assignmentCounts.active > 0 ? <span data-tone="active" style={{ flexGrow: assignmentCounts.active }} /> : null}
              {assignmentCounts.queued > 0 ? <span data-tone="queued" style={{ flexGrow: assignmentCounts.queued }} /> : null}
              {assignmentCounts.failed > 0 ? <span data-tone="failed" style={{ flexGrow: assignmentCounts.failed }} /> : null}
            </div>
          ) : null}
          {failedLanes.length ? (
            <div className="swarm__alerts" role="group" aria-label={t('Failed workers')}>
              {failedLanes.map((lane) => (
                <button
                  key={lane.key}
                  type="button"
                  className="swarm__alert"
                  title={lane.worker.errorMessage ?? t(STATUS_LABEL.failed)}
                  onClick={() => {
                    setFilter('all')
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
          {live && laneWorkers.some((worker) => worker.sharedFolder) ? (
            <p className="swarm__notice">{t('Shared folder. Edits take effect immediately and remain when workers stop.')}</p>
          ) : null}
          {live && !swarmMode && summary.working === 0 ? (
            <p className="swarm__notice">{t('Swarm Mode is off. Workers can finish their current tasks.')}</p>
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
                <ul className="swarm__lanes" aria-labelledby={titleId} onKeyDown={move}>
                  {rows.map((lane) => (
                    <LaneRow
                      key={lane.key}
                      lane={lane}
                      live={live}
                      now={now}
                      language={language}
                      selected={selectedKey === lane.key}
                      stopPending={stopPending}
                      stoppingThis={stoppingName === '*' || stoppingName === lane.worker.name}
                      toggleRef={(element) => rowRefs.current.set(lane.key, element)}
                      onSelect={() => selectLane(lane.key)}
                      onStop={() => void stop(lane.worker.name)}
                      onOpenTask={(assignment, element) => openTurn(assignment, element, lane.key)}
                    />
                  ))}
                </ul>
              ) : <p className="swarm__notice">{t('Nothing in this filter')}</p>}
            </div>
            {selectedLane ? (
              <WorkerInspector
                key={selectedLane.key}
                lane={selectedLane}
                live={live}
                now={now}
                language={language}
                stopPending={stopPending}
                stoppingThis={stoppingName === '*' || stoppingName === selectedLane.worker.name}
                backRef={(element) => { backRef.current = element }}
                onBack={closeDetail}
                onStop={() => void stop(selectedLane.worker.name)}
                onOpen={(assignment, element) => openTurn(assignment, element)}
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
                  const rows = [...(rootRef.current?.querySelectorAll<HTMLButtonElement>('.swarm__worker-toggle') ?? [])]
                  const firstRow = rows.find((row) => row.getClientRects().length > 0)
                  if (firstRow) firstRow.focus()
                  else if (backRef.current?.getClientRects().length) backRef.current.focus()
                  else rootRef.current?.focus()
                })
              }
            }}
          />
        ) : null}
      </div>
    </>
  )
}

/** The current conversation's worker team and the selected worker's report. */
export const SwarmPanel = memo(function SwarmPanel() {
  const sessionKey = useAppStore((state) => state.activeSessionFile ?? state.draftId)
  return <SwarmSession key={sessionKey} sessionKey={sessionKey} />
})
