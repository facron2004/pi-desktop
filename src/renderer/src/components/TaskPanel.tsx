import { memo, Suspense, useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { lazyDoor } from '../lib/lazy-door'
import { ChevronRight, FileDiff, Folder, GitBranch, GitCommitHorizontal, Network } from 'lucide-react'
import type { AppLanguage, InspectorRequest } from '@shared/types'
import { FileIcon } from './FileIcon'
import { SubagentAvatar } from './SubagentAvatar'
import { draftKeyOf, PROJECT_GIT_FRESH_MS, useAppStore } from '../store/useAppStore'
import { useGitLineCounts } from '../lib/use-git-line-counts'
import { basename } from '../lib/path'
import { extractPlan } from '../lib/plan'
import { fileChangeTools } from '../lib/change-tools'
import type { SubagentTreeTask } from '../lib/subagents'
import { deliverablesOfTurn, listSubagentTasks, summariseDiff, type Deliverable } from '../lib/task-panel'
import { openProducedFile } from '../lib/open-artifact'
import {
  TASK_STATE_LABEL,
  backgroundTasksAt,
  backgroundTasksTicking,
  signalStatusOf,
  taskRecordsOfThread,
  type TaskRecord,
  type TaskTarget
} from '../lib/task-registry'
import { formatElapsed } from '../lib/elapsed'
import { StatusSignal } from './StatusSignal'
import {
  SWARM_STATUS_KEY,
  parseSwarmSnapshots,
  rosterForPage,
  summarizeSwarm,
  swarmAssignments,
  swarmLanes,
  swarmRetired,
  swarmSpawnPending,
  swarmTeamSignal,
  swarmWorkerHistory,
  swarmWorkers
} from '../lib/swarm'
import { PullRequestStateGlyph, pullRequestStateLabel, useCreatedPullRequests } from './PullRequestChip'
import { pullRequestRepoOf, pullRequestStateOf } from '../lib/pull-request'
import { toolIconOf } from '../lib/tool-icons'
import { useNow } from '../hooks/useNow'
import { useT } from '../lib/i18n'
import '../styles/task-panel.css'

const CommitDialog = lazyDoor(() => import('./CommitDialog').then((m) => ({ default: m.CommitDialog })))
const CommitDetailDialog = lazyDoor(() =>
  import('./CommitDetailDialog').then((m) => ({ default: m.CommitDetailDialog }))
)
const CommitHistoryDialog = lazyDoor(() =>
  import('./CommitHistoryDialog').then((m) => ({ default: m.CommitHistoryDialog }))
)

/**
 * One section of the rail.
 *
 * The title carries no icon of its own and the caret sits on the right, the way
 * the same section reads in the reference app; the body folds open on a grid
 * row so the content keeps its height while it moves.
 */
const TaskSection = memo(function TaskSection({
  title,
  subtitle,
  meta,
  foldedMeta,
  action,
  defaultOpen = true,
  children
}: {
  title: string
  subtitle?: ReactNode
  meta?: ReactNode
  /** What the header still has to say while the body is folded away. */
  foldedMeta?: ReactNode
  action?: ReactNode
  defaultOpen?: boolean
  children: ReactNode
}) {
  const contentId = useId()
  const [open, setOpen] = useState(defaultOpen)

  return (
    <section className="task-panel__section" data-open={open || undefined}>
      <h2 className="task-panel__section-head">
        <button
          type="button"
          className="task-panel__section-toggle"
          aria-expanded={open}
          aria-controls={contentId}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="task-panel__section-title">{title}</span>
          <span className="task-panel__section-meta">
            {meta}
            {open ? null : foldedMeta}
            <ChevronRight
              size={14}
              className="task-panel__section-caret"
              data-open={open || undefined}
              aria-hidden="true"
            />
          </span>
        </button>
        {action}
      </h2>
      <div
        id={contentId}
        className="task-panel__section-body"
        data-open={open || undefined}
        aria-hidden={!open}
        // The collapsed body is only clipped, so without `inert` its buttons stay
        // in the tab order: Tab walks through invisible controls that are hidden
        // from assistive technology, i.e. focus stops that announce nothing.
        inert={!open || undefined}
      >
        <div className="task-panel__section-inner">
          {subtitle ? <p className="task-panel__section-subtitle">{subtitle}</p> : null}
          <div className="task-panel__section-content">{children}</div>
        </div>
      </div>
    </section>
  )
})

/** One background task: the shell's glyph, the command, its signal and its clock. */
const BackgroundTaskRow = memo(function BackgroundTaskRow({
  task,
  now,
  language,
  onOpenTask
}: {
  task: TaskRecord
  now: number
  language: AppLanguage
  onOpenTask: (target: TaskTarget) => void
}) {
  const t = useT()
  const Icon = toolIconOf(task.toolName, 'command')
  const stateLabel = t(TASK_STATE_LABEL[task.state])
  // One column, one units vocabulary: both readings are the run summary's
  // clock. A finished task shows the whole seconds it ran; the transcript's
  // tool rows keep the precise measurement.
  const time = task.state === 'running'
    ? task.startedAt !== undefined
      ? formatElapsed(Math.max(0, now - task.startedAt), language)
      : ''
    : task.durationMs !== undefined
      ? formatElapsed(task.durationMs, language)
      : ''
  const exit = task.state === 'failed' && task.exitCode !== undefined && task.exitCode !== 0
    ? `${t('exit')} ${task.exitCode}`
    : ''
  // The accessible name stays put while the command runs: a live elapsed clock
  // in an aria-label would rename the button every second and make a screen
  // reader repeat it. The tooltip keeps the clock for the pointer; a finished
  // row's duration is a fixed reading and belongs in the name.
  const reading = [task.command, stateLabel, exit]
  const description = [...reading, task.state === 'running' ? '' : time].filter(Boolean).join(' · ')
  const tip = [...reading, time].filter(Boolean).join(' · ')
  return (
    <li className="task-panel__task" data-status={signalStatusOf(task.state)}>
      <button
        type="button"
        className="task-panel__task-line task-panel__task-action"
        title={tip}
        aria-label={description}
        onClick={() => onOpenTask(task.target)}
      >
        {/* The glyph names the work; the signal names the state. */}
        <span className="task-panel__tile task-panel__tile--command" aria-hidden="true">
          <Icon size={12} strokeWidth={2.2} />
        </span>
        <span className="task-panel__task-label task-panel__task-label--command">{task.label}</span>
        {/* The signal slot is reserved on every row, so the label and clock
            columns stay put when the command ends. */}
        <span className="task-panel__task-state" aria-hidden="true">
          <StatusSignal />
        </span>
        {time ? <span className="task-panel__task-time">{time}</span> : null}
      </button>
    </li>
  )
})

const BackgroundTasksSection = memo(function BackgroundTasksSection({
  records,
  threadKey,
  language,
  onOpenTask
}: {
  records: readonly TaskRecord[]
  threadKey: string
  language: AppLanguage
  onOpenTask: (target: TaskTarget) => void
}) {
  const t = useT()
  // The clock ticks only while there is something to watch: a live task's
  // elapsed time, or a finished task's thirty-second stay. Once the last row
  // has gone the interval stops instead of re-rendering an empty section.
  const ticking = backgroundTasksTicking(records, Date.now())
  const now = useNow(1000, ticking)
  // The tick drives the elapsed clock, but a row leaves on the exact reading,
  // not on the last tick: otherwise the render that stops the clock could paint
  // one more frame of a task whose thirty seconds just ran out.
  const clock = Math.max(now, Date.now())
  const visible = backgroundTasksAt(records, clock)

  // The list is bounded, so a new command must not land out of sight below the
  // fold. It follows while the reader has not scrolled back up, and resets
  // cleanly when switching conversations.
  const listRef = useRef<HTMLUListElement>(null)
  const previousThreadRef = useRef(threadKey)
  const visibleCount = visible.length
  const latestVisibleId = visible[visible.length - 1]?.target.taskKey ?? null
  useEffect(() => {
    const list = listRef.current
    const threadChanged = previousThreadRef.current !== threadKey
    previousThreadRef.current = threadKey
    if (!list) return
    if (!threadChanged) {
      const fromBottom = list.scrollHeight - list.scrollTop - list.clientHeight
      if (fromBottom > 40) return
    }
    list.scrollTop = list.scrollHeight
  }, [visibleCount, latestVisibleId, threadKey])
  if (!visible.length) return null
  return (
    <TaskSection title={t('Background tasks')}>
      <ul className="task-panel__list task-panel__list--commands" ref={listRef}>
        {visible.map((task) => (
          <BackgroundTaskRow
            key={task.target.taskKey}
            task={task}
            now={clock}
            language={language}
            onOpenTask={onOpenTask}
          />
        ))}
      </ul>
    </TaskSection>
  )
})

const SUBAGENT_STATUS_LABEL: Record<SubagentTreeTask['status'], string> = {
  proposed: 'Not run',
  queued: 'Queued',
  running: 'Running',
  dispatched: 'Dispatched',
  completed: 'Completed',
  failed: 'Failed',
  aborted: 'Stopped',
  timed_out: 'Timed out'
}

const SubagentTaskRow = memo(function SubagentTaskRow({ task, onOpenTask }: {
  task: SubagentTreeTask
  onOpenTask: (taskId: string) => void
}) {
  const t = useT()
  const label = (task.label?.trim() || task.task).replace(/\s+/g, ' ').trim() || t('Subagent')
  const description = `${label} · ${t(SUBAGENT_STATUS_LABEL[task.status])}`
  return (
    <li className="task-panel__task" data-status={task.status}>
      <button
        type="button"
        className="task-panel__task-line task-panel__task-action"
        title={description}
        aria-label={description}
        onClick={() => onOpenTask(task.id)}
      >
        <span className="task-panel__tile task-panel__tile--subagent" aria-hidden="true">
          <SubagentAvatar task={task} />
        </span>
        <span className="task-panel__task-label">{label}</span>
      </button>
    </li>
  )
})

/**
 * Isolated Swarm team glance in the task rail so live roster updates do not
 * re-render the environment, background command, progress or deliverable rows.
 */
const SwarmTeamSection = memo(function SwarmTeamSection() {
  const t = useT()
  const activeToolsRevision = useAppStore((state) => state.activeToolsRevision)
  const rosterSource = useAppStore(
    (state) => state.uiStatuses.find((entry) => entry.key === SWARM_STATUS_KEY)?.text
  )
  const live = rosterSource !== undefined
  const history = useMemo(() => {
    const items = activeToolsRevision >= 0 ? useAppStore.getState().items : []
    return {
      workers: swarmWorkers(items),
      historyWorkers: swarmWorkerHistory(items),
      retired: swarmRetired(items),
      assignments: swarmAssignments(items),
      spawning: swarmSpawnPending(items)
    }
  }, [activeToolsRevision])
  const workers = useMemo(
    () =>
      rosterForPage(
        parseSwarmSnapshots(rosterSource),
        history.workers,
        history.assignments,
        live,
        history.retired
      ),
    [live, rosterSource, history]
  )
  const lanes = useMemo(
    () =>
      swarmLanes(workers, history.assignments, history.retired, {
        live,
        historyWorkers: history.historyWorkers
      }),
    [workers, history.assignments, history.retired, live, history.historyWorkers]
  )
  const openSwarm = useCallback(() => {
    window.dispatchEvent(
      new CustomEvent<InspectorRequest>('pi:open-inspector', { detail: { tab: 'swarm' } })
    )
  }, [])

  if (!lanes.length && !history.spawning) return null

  const laneWorkers = lanes.map((lane) => lane.worker)
  const summary = summarizeSwarm(laneWorkers)
  const signal = history.spawning && !lanes.length ? 'running' : swarmTeamSignal(summary, live)
  const statusText = history.spawning && !lanes.length
    ? t('Creating workers…')
    : live && summary.working > 0
      ? t('{count} working').replace('{count}', String(summary.working))
      : summary.failed > 0
        ? t('{count} failed').replace('{count}', String(summary.failed))
        : live
          ? t('Idle')
          : t('Snapshot')

  return (
    <TaskSection
      title={t('Swarm team')}
      meta={lanes.length > 0 ? <span className="task-panel__count">{lanes.length}</span> : undefined}
    >
      <div className="task-panel__rows">
        <button
          type="button"
          className="task-panel__row"
          data-status={signal}
          title={`${t('Open Swarm')} · ${statusText}`}
          aria-label={`${t('Open Swarm')} · ${statusText}`}
          onClick={openSwarm}
        >
          <Network size={16} strokeWidth={1.5} className="task-panel__row-icon" aria-hidden="true" />
          <span className="task-panel__row-label">{t('Open Swarm')}</span>
          <span className="task-panel__task-state" aria-hidden="true">
            <StatusSignal />
          </span>
          <span className="task-panel__count">{statusText}</span>
        </button>
      </div>
    </TaskSection>
  )
})

/** One file the run produced, as one row of the deliverables list. */
const DeliverableRow = memo(function DeliverableRow({
  file,
  onOpenFile
}: {
  file: Deliverable
  onOpenFile: (file: Deliverable) => void
}) {
  return (
    <li className="task-panel__tree-node">
      <button
        type="button"
        className="task-panel__file"
        title={file.path}
        onClick={() => onOpenFile(file)}
      >
        <span className="task-panel__tile">
          <FileIcon name={file.name} size={12} />
        </span>
        <span className="task-panel__file-name">{file.name}</span>
        {/* Only a name two files share has to say which one this row is. */}
        {file.dir ? <span className="task-panel__file-dir">{file.dir}/</span> : null}
      </button>
    </li>
  )
})

const DeliverablesSection = memo(function DeliverablesSection() {
  const t = useT()
  const tools = useAppStore((state) => fileChangeTools(state.items))
  const workspacePath = useAppStore((state) => state.workspace?.path)
  const deliverables = useMemo(() => deliverablesOfTurn(tools, workspacePath), [tools, workspacePath])
  const openFile = useCallback((file: Deliverable) => {
    openProducedFile(file.name, file.target ?? file.path)
  }, [])

  return (
    <TaskSection title={t('Deliverables')}>
      {deliverables.length > 0 ? (
        <ul className="task-panel__tree">
          {deliverables.map((file) => (
            <DeliverableRow key={file.path} file={file} onOpenFile={openFile} />
          ))}
        </ul>
      ) : (
        <p className="task-panel__empty">{t('No task artifacts in this conversation yet')}</p>
      )}
    </TaskSection>
  )
})

/** A step's rank cycles through this many hues (`--plan-step-*` in tokens). */
const PLAN_RANK_HUES = 6

/**
 * The plan renders from its own deferred view so streaming text does not
 * invalidate the Git, command, subagent or deliverable sections.
 */
const TaskProgressSection = memo(function TaskProgressSection() {
  const t = useT()
  // `extractPlan` caches unchanged checklists by identity and fast-paths
  // streaming deltas using `activeToolsRevision` so text deltas without
  // checklist changes skip transcript scans and re-renders.
  const rawPlan = useAppStore((state) => extractPlan(state.items, state.activeToolsRevision))
  const running = useAppStore((state) => state.isStreaming)
  const plan = useDeferredValue(rawPlan)

  return (
    <TaskSection
      title={t('Progress')}
      meta={
        plan ? <span className="task-panel__count">{plan.done}/{plan.total}</span> : undefined
      }
    >
      {!running && plan?.source === 'todo' && plan.done < plan.total ? (
        <p className="task-panel__empty">{t('Some steps are still unconfirmed')}</p>
      ) : null}
      {plan ? (
        <ul className="task-panel__list">
          {plan.entries.map((entry, index) => (
            <li
              key={`${index}-${entry.text}`}
              className="task-panel__check"
              data-rank={(index % PLAN_RANK_HUES) + 1}
              data-done={entry.done || undefined}
              data-active={(running && entry.active) || undefined}
            >
              <span className="task-panel__check-mark" aria-hidden="true">
                {index + 1}
              </span>
              <span className="task-panel__check-text">{entry.text}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="task-panel__empty">{t('No checklist in this conversation yet')}</p>
      )}
    </TaskSection>
  )
})

export const TaskPanel = memo(function TaskPanel({ onOpenTask, onOpenCommand }: {
  onOpenTask: (taskId: string) => void
  /** Open one command's target in the Commands page. */
  onOpenCommand: (target: TaskTarget) => void
}) {
  const t = useT()
  const activeToolsRevision = useAppStore((state) => state.activeToolsRevision)
  const threadKey = useAppStore((state) => draftKeyOf(state))
  const language = useAppStore((state) => state.settings.language ?? 'en')
  const git = useAppStore((state) => state.git)
  const gitReadAt = useAppStore((state) => state.gitReadAt)
  const workspacePath = useAppStore((state) => state.workspace?.path)
  // The section names its branch in the body, so while the body is folded away
  // the header still says which folder the environment belongs to.
  const workspaceFolder = workspacePath ? basename(workspacePath) : ''
  const settled = useAppStore((state) => state.run.settled)
  const runId = useAppStore((state) => state.run.runId)
  const outcome = useAppStore((state) => state.run.outcome)
  const refreshGit = useAppStore((state) => state.refreshGit)
  // The rail's diff badge shows ± line counts, which a background status read
  // skips: ask for them while a badge is on screen.
  useGitLineCounts()
  // The registry is the one projection of a shell call. It reads the untooled
  // items too, because an inline `!` command is a bash item, not a tool call;
  // the rail below shows only this conversation's agent shell work.
  const commands = useMemo(
    () =>
      taskRecordsOfThread(useAppStore.getState().items, {
        sessionKey: threadKey,
        settled,
        runId,
        outcome
      }),
    [activeToolsRevision, settled, runId, outcome, threadKey]
  )
  const subagents = useMemo(
    () => listSubagentTasks(useAppStore.getState().items),
    [activeToolsRevision]
  )
  const diff = useMemo(() => summariseDiff(git), [git])
  const created = useCreatedPullRequests(threadKey, workspacePath)

  const [refreshing, setRefreshing] = useState(false)
  const [commitOpen, setCommitOpen] = useState(false)
  const [commitHash, setCommitHash] = useState<string | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)

  const readGitStatus = useCallback(async (maxAgeMs?: number) => {
    setRefreshing(true)
    try {
      await refreshGit(maxAgeMs !== undefined ? { maxAgeMs } : undefined)
    } finally {
      setRefreshing(false)
    }
  }, [refreshGit])

  useEffect(() => {
    void readGitStatus(PROJECT_GIT_FRESH_MS)
  }, [readGitStatus, workspacePath])

  const branchLabel = git?.isRepo
    ? git.branch ?? `${t('Detached')} · ${git.head?.slice(0, 7) ?? ''}`
    : git?.isRepo === false
      ? t('No Git repository')
      : refreshing || gitReadAt === 0
        ? t('Reading Git status')
        : t('Git status is unavailable')

  // A clean working tree has nothing to count. A lone 0 next to "Changes"
  // reads as a pending change rather than as "no changes at all".
  const hasChanges = Boolean(
    diff && (diff.files > 0 || diff.added > 0 || diff.removed > 0)
  )
  const changeMeta = hasChanges && diff ? (
    diff.hasLineStats ? (
      <span className="task-panel__diff" aria-label={t('Changes')}>
        <span className="task-panel__diff-add">+{diff.added}</span>
        <span className="task-panel__diff-del">-{diff.removed}</span>
      </span>
    ) : (
      <span className="task-panel__count">{diff.files}</span>
    )
  ) : null

  const openChanges = useCallback(() => {
    window.dispatchEvent(
      new CustomEvent<InspectorRequest>('pi:open-inspector', { detail: { tab: 'changes' } })
    )
  }, [])

  return (
    <div className="task-panel">
      <div className="task-panel__scroll">
        <TaskSection
          title={t('Environment info')}
          subtitle={branchLabel}
          foldedMeta={
            workspaceFolder ? (
              <span className="task-panel__section-folder" title={workspacePath}>
                <Folder size={12} strokeWidth={1.5} aria-hidden="true" />
                <span className="task-panel__section-folder-name">{workspaceFolder}</span>
              </span>
            ) : undefined
          }
        >
          {git?.isRepo ? (
            <div className="task-panel__rows">
              <button
                type="button"
                className="task-panel__row"
                onClick={openChanges}
              >
                <FileDiff size={16} strokeWidth={1.5} className="task-panel__row-icon" aria-hidden="true" />
                <span className="task-panel__row-label">{t('Changes')}</span>
                {changeMeta}
              </button>
              <button
                type="button"
                className="task-panel__row"
                onClick={() => setCommitOpen(true)}
              >
                <GitCommitHorizontal
                  size={16}
                  strokeWidth={1.5}
                  className="task-panel__row-icon"
                  aria-hidden="true"
                />
                <span className="task-panel__row-label">{t('Commit or Push')}</span>
              </button>
              <button type="button" className="task-panel__row" onClick={() => setHistoryOpen(true)}>
                <GitBranch
                  size={16}
                  strokeWidth={1.5}
                  className="task-panel__row-icon"
                  aria-hidden="true"
                />
                <span className="task-panel__row-label">{t('Change graph')}</span>
              </button>
            </div>
          ) : null}
        </TaskSection>

        {created.length > 0 ? (
          <TaskSection title={t('Pull requests')} meta={<span className="task-panel__count">{created.length}</span>}>
            {created.map((pr) => {
              const state = pullRequestStateOf(pr)
              const repo = pullRequestRepoOf(pr.url)
              const stateLabel = state && pullRequestStateLabel(state, t)
              const label = [repo, '#' + pr.number, stateLabel, pr.title].filter(Boolean).join(' · ')
              return (
                <button
                  key={pr.url}
                  type="button"
                  className="task-panel__row task-panel__pr"
                  data-state={state}
                  title={label}
                  aria-label={label}
                  onClick={() => void window.pi.shell.openExternal(pr.url)}
                >
                  {state ? <PullRequestStateGlyph state={state} className="task-panel__row-icon" /> : null}
                  <span className="task-panel__row-label">{pr.title || repo}</span>
                  <span className="task-panel__pr-number">#{pr.number}</span>
                </button>
              )
            })}
          </TaskSection>
        ) : null}

        <BackgroundTasksSection
          records={commands}
          threadKey={threadKey}
          language={language}
          onOpenTask={onOpenCommand}
        />

        <SwarmTeamSection />

        {subagents.length > 0 ? (
          <TaskSection
            title={t('Subagents')}
            meta={<span className="task-panel__count">{subagents.length}</span>}
          >
            <ul className="task-panel__list">
              {subagents.map((task) => (
                <SubagentTaskRow key={task.id} task={task} onOpenTask={onOpenTask} />
              ))}
            </ul>
          </TaskSection>
        ) : null}

        <TaskProgressSection />

        <DeliverablesSection />
      </div>
      {commitOpen ? (
        <Suspense fallback={null}>
          <CommitDialog
            onClose={() => setCommitOpen(false)}
            onOpenCommit={(hash) => setCommitHash(hash)}
          />
        </Suspense>
      ) : null}
      {commitHash ? (
        <Suspense fallback={null}>
          <CommitDetailDialog hash={commitHash} onClose={() => setCommitHash(null)} />
        </Suspense>
      ) : null}
      {historyOpen ? (
        <Suspense fallback={null}>
          <CommitHistoryDialog onClose={() => setHistoryOpen(false)} />
        </Suspense>
      ) : null}
    </div>
  )
})
