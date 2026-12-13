import { memo, Suspense, useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { lazyDoor } from '../lib/lazy-door'
import { ChevronRight, FileDiff, GitBranch, GitCommitHorizontal, GitPullRequest } from 'lucide-react'
import type { AppLanguage, InspectorRequest } from '@shared/types'
import { FileIcon } from './FileIcon'
import { SubagentAvatar } from './SubagentAvatar'
import { draftKeyOf, PROJECT_GIT_FRESH_MS, useAppStore } from '../store/useAppStore'
import { useGitLineCounts } from '../lib/use-git-line-counts'
import { changedFilePaths } from '../lib/changes'
import { relativePath, resolveAgainst } from '../lib/path'
import { isImageName } from '../lib/files'
import { extractPlan } from '../lib/plan'
import type { SubagentTreeTask } from '../lib/subagents'
import { listDeliverables, listSubagentTasks, summariseDiff, type Deliverable } from '../lib/task-panel'
import {
  TASK_STATE_LABEL,
  recentTasks,
  signalStatusOf,
  taskRecordsOfThread,
  tasksAcrossThreads,
  visibleLiveTasks,
  type TaskRecord,
  type TaskTarget
} from '../lib/task-registry'
import { readCommandsRecentOpen, writeCommandsRecentOpen } from '../lib/view-state'
import { rowIndexAfterKey } from '../lib/row-nav'
import { formatElapsed } from '../lib/elapsed'
import { StatusSignal } from './StatusSignal'
import { pullRequestStateLabel, useVisiblePullRequest } from './PullRequestChip'
import { pullRequestStateOf } from '../lib/pull-request'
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
  action,
  defaultOpen = true,
  children
}: {
  title: string
  subtitle?: ReactNode
  meta?: ReactNode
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

/** How long a finished row keeps its "just finished" tint. */
const JUST_FINISHED_MS = 30_000

/** One command: the command, its shell glyph, its state word and its clock. */
const CommandTaskRow = memo(function CommandTaskRow({
  task,
  now,
  language,
  elsewhere = false,
  onOpenTask
}: {
  task: TaskRecord
  now: number
  language: AppLanguage
  elsewhere?: boolean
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
  const exit = task.state !== 'running' && task.exitCode !== undefined && task.exitCode !== 0
    ? `${t('exit')} ${task.exitCode}`
    : ''
  const session = elsewhere ? task.sessionName ?? '' : ''
  // The accessible name stays put while the command runs: a live elapsed clock
  // in an aria-label would rename the button every second and make a screen
  // reader repeat it. The tooltip keeps the clock for the pointer; a finished
  // row's duration is a fixed reading and belongs in the name.
  const reading = [task.command, stateLabel, exit]
  const description = [...reading, task.state === 'running' ? '' : time, session].filter(Boolean).join(' · ')
  const tip = [...reading, time, session].filter(Boolean).join(' · ')
  const justFinished =
    task.state !== 'running' &&
    task.finishedAt !== undefined &&
    now - task.finishedAt < JUST_FINISHED_MS
  return (
    <li
      className="task-panel__task"
      data-status={signalStatusOf(task.state)}
      data-state={task.state}
      data-just-finished={justFinished || undefined}
      data-elsewhere={elsewhere || undefined}
    >
      <button
        type="button"
        className="task-panel__task-line task-panel__task-action"
        title={tip}
        aria-label={description}
        data-command-row
        onClick={() => onOpenTask(task.target)}
      >
        {/* The glyph names the work; the signal is the lamp beside it. */}
        <span className="task-panel__tile task-panel__tile--command" aria-hidden="true">
          <Icon size={12} strokeWidth={2.2} />
        </span>
        <span className="task-panel__task-copy">
          <span className="task-panel__task-label task-panel__task-label--command">{task.label}</span>
          {session ? <span className="task-panel__task-session">{session}</span> : null}
        </span>
        {/* The signal slot is reserved on every row, so the label and clock
            columns stay put when the command ends. The signal itself is
            decoration: the state word beside it is what can be read. */}
        <span className="task-panel__task-state" aria-hidden="true">
          <StatusSignal />
        </span>
        <span className="task-panel__task-word">
          {stateLabel}
          {exit ? <span className="task-panel__task-exit"> · {exit}</span> : null}
        </span>
        {time ? <span className="task-panel__task-time">{time}</span> : null}
      </button>
    </li>
  )
})

/** Arrow keys walk one group's rows; the buttons stay Tab stops. */
function moveCommandFocus(event: KeyboardEvent<HTMLUListElement>): void {
  const rows = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>('[data-command-row]')
  )
  const index = rows.indexOf(document.activeElement as HTMLElement)
  const next = rowIndexAfterKey(event.key, index, rows.length)
  if (next === undefined) return
  event.preventDefault()
  rows[next]?.focus()
}

const CommandsSection = memo(function CommandsSection({
  records,
  elsewhere,
  threadKey,
  language,
  onOpenTask,
  onOpenCommands
}: {
  records: readonly TaskRecord[]
  elsewhere: readonly TaskRecord[]
  threadKey: string
  language: AppLanguage
  onOpenTask: (target: TaskTarget) => void
  onOpenCommands: () => void
}) {
  const t = useT()
  // The clock ticks while a command runs (its elapsed reading) and for half a
  // minute after one ends (the tint that says this row just changed). A settled
  // rail with old rows does not re-render at all.
  const live = records.filter((record) => record.state === 'running')
  const justEnded = records.some(
    (record) => record.finishedAt !== undefined && Date.now() - record.finishedAt < JUST_FINISHED_MS
  )
  const now = useNow(1000, live.length > 0 || justEnded)
  const clock = Math.max(now, Date.now())
  const visible = visibleLiveTasks(records, clock)
  const recent = useMemo(() => recentTasks(records), [records])
  // The fold is a view preference per conversation, like the transcript's own
  // folds; it is not task state and it does not live in a component that a tab
  // switch would unmount.
  const [recentOpen, setRecentOpen] = useState(() => readCommandsRecentOpen(threadKey) ?? true)

  useEffect(() => {
    setRecentOpen(readCommandsRecentOpen(threadKey) ?? true)
  }, [threadKey])

  const toggleRecent = useCallback(() => {
    setRecentOpen((value) => {
      const next = !value
      writeCommandsRecentOpen(threadKey, next)
      return next
    })
  }, [threadKey])

  // The list is bounded, so a new command must not land out of sight below the
  // fold. It follows while the reader has not scrolled back up, and resets
  // cleanly when switching conversations.
  const listRef = useRef<HTMLUListElement>(null)
  const previousThreadRef = useRef(threadKey)
  const visibleCount = visible.length
  const latestVisibleId = visible[visible.length - 1]?.itemId ?? null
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

  // A state change is announced by the state words; the seconds of a running
  // clock are not a reason to make a screen reader speak.
  const announcement = visible
    .map((task) => `${task.label} — ${t(TASK_STATE_LABEL[task.state])}`)
    .join('; ')

  return (
    <TaskSection
      title={t('Commands')}
      action={
        <button
          type="button"
          className="task-panel__section-action"
          aria-label={t('View all commands')}
          title={t('View all commands')}
          onClick={onOpenCommands}
        >
          {t('View all')}
        </button>
      }
    >
      <div className="task-panel__commands">
        <span className="sr-only" aria-live="polite">{announcement}</span>
        {visible.length > 0 ? (
          <ul
            className="task-panel__list task-panel__list--commands"
            ref={listRef}
            onKeyDown={moveCommandFocus}
          >
            {visible.map((task) => (
              <CommandTaskRow
                key={task.target.taskKey}
                task={task}
                now={clock}
                language={language}
                onOpenTask={onOpenTask}
              />
            ))}
          </ul>
        ) : (
          <p className="task-panel__empty">{t('No commands running in this conversation.')}</p>
        )}

        {recent.length > 0 ? (
          <div className="task-panel__recent">
            <button
              type="button"
              className="task-panel__group-head"
              aria-expanded={recentOpen}
              onClick={toggleRecent}
            >
              <ChevronRight
                size={12}
                className="task-panel__group-caret"
                data-open={recentOpen || undefined}
                aria-hidden="true"
              />
              <span>{t('Recent')}</span>
            </button>
            {recentOpen ? (
              <ul className="task-panel__list" onKeyDown={moveCommandFocus}>
                {recent.map((task) => (
                  <CommandTaskRow
                    key={task.target.taskKey}
                    task={task}
                    now={clock}
                    language={language}
                    onOpenTask={onOpenTask}
                  />
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {elsewhere.length > 0 ? (
          <div className="task-panel__elsewhere">
            <div className="task-panel__group-head task-panel__group-head--static">
              {t('Running elsewhere')}
            </div>
            <ul className="task-panel__list" onKeyDown={moveCommandFocus}>
              {elsewhere.map((task) => (
                <CommandTaskRow
                  key={`${task.target.sessionKey}:${task.target.taskKey}`}
                  task={task}
                  now={clock}
                  language={language}
                  elsewhere
                  onOpenTask={onOpenTask}
                />
              ))}
            </ul>
          </div>
        ) : null}
      </div>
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

export const TaskPanel = memo(function TaskPanel({ onOpenTask, onOpenCommand, onOpenCommands }: {
  onOpenTask: (taskId: string) => void
  /** Open one command's target in the Commands page. */
  onOpenCommand: (target: TaskTarget) => void
  /** Open the Commands page on its index. */
  onOpenCommands: () => void
}) {
  const t = useT()
  const activeToolsRevision = useAppStore((state) => state.activeToolsRevision)
  const threadsToolsRevision = useAppStore((state) => state.threadsToolsRevision)
  const threadKey = useAppStore((state) => draftKeyOf(state))
  const language = useAppStore((state) => state.settings.language ?? 'en')
  const git = useAppStore((state) => state.git)
  const gitReadAt = useAppStore((state) => state.gitReadAt)
  const workspacePath = useAppStore((state) => state.workspace?.path)
  const sessions = useAppStore((state) => state.sessions)
  const settled = useAppStore((state) => state.run.settled)
  const runId = useAppStore((state) => state.run.runId)
  const outcome = useAppStore((state) => state.run.outcome)
  const refreshGit = useAppStore((state) => state.refreshGit)
  // The rail's diff badge shows ± line counts, which a background status read
  // skips: ask for them while a badge is on screen.
  useGitLineCounts()
  const toolItems = useMemo(
    () => useAppStore.getState().items.filter((item) => item.kind === 'tool'),
    [activeToolsRevision]
  )
  // The registry is the one projection of a shell call. It reads the untooled
  // items too, because an inline `!` command is a bash item, not a tool call.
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
  const sessionNameOf = useCallback(
    (key: string) => {
      const meta = sessions.find((entry) => entry.file === key)
      const thread = useAppStore.getState().threads[key]
      const prompt = thread?.items.find((item) => item.kind === 'user')?.text
      const label = (meta?.name || meta?.preview || prompt || '').replace(/\s+/g, ' ').trim()
      if (label) return label.length > 60 ? `${label.slice(0, 59)}…` : label
      const file = key.split(/[\\/]/).pop() ?? key
      return file.replace(/\.jsonl$/i, '')
    },
    [sessions]
  )
  const elsewhere = useMemo(
    () =>
      tasksAcrossThreads(useAppStore.getState().threads, {
        currentKey: threadKey,
        nameOf: sessionNameOf
      }),
    [threadsToolsRevision, threadKey, sessionNameOf]
  )
  const subagents = useMemo(() => listSubagentTasks(toolItems), [toolItems])
  const deliverables = useMemo(() => {
    const files = changedFilePaths(toolItems).map((change) => {
      const relative = relativePath(workspacePath ?? '', change.path).replace(/\\/g, '/')
      return {
        path: relative,
        target: relative === change.path ? change.path : resolveAgainst(workspacePath, change.path)
      }
    })
    return listDeliverables(files)
  }, [toolItems, workspacePath])
  const diff = useMemo(() => summariseDiff(git), [git])
  const pullRequest = useVisiblePullRequest()
  const pullRequestState = pullRequest ? pullRequestStateOf(pullRequest) : undefined
  // The branch is the subtitle of this section; its pull request is the one
  // reading about that branch GitHub knows and git cannot. It is drawn only
  // when there is something to say, so a branch without a PR keeps the three
  // environment rows it always had.
  const pullRequestLabel =
    pullRequest && pullRequestState
      ? `${t('Pull request')} #${pullRequest.number} · ${pullRequestStateLabel(pullRequestState, t)}${
          pullRequest.title ? ` · ${pullRequest.title}` : ''
        }`
      : ''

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

  const openFile = useCallback((file: Deliverable) => {
    const target = file.target ?? file.path
    // A picture is not worth reading as text: the Images page draws it. The
    // request carries the path so the viewer selects this picture instead of
    // silently showing the first one it scanned.
    const detail: InspectorRequest = isImageName(file.name)
      ? { tab: 'images', image: target }
      : { tab: 'files', file: target }
    window.dispatchEvent(new CustomEvent<InspectorRequest>('pi:open-inspector', { detail }))
  }, [])

  return (
    <div className="task-panel">
      <div className="task-panel__scroll">
        <TaskSection title={t('Environment info')} subtitle={branchLabel}>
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
              {pullRequest && pullRequestState ? (
                <button
                  type="button"
                  className="task-panel__row task-panel__pr"
                  data-state={pullRequestState}
                  title={pullRequestLabel}
                  aria-label={pullRequestLabel}
                  onClick={() => {
                    void window.pi.shell.openExternal(pullRequest.url)
                  }}
                >
                  <GitPullRequest
                    size={16}
                    strokeWidth={1.5}
                    className="task-panel__row-icon"
                    aria-hidden="true"
                  />
                  <span className="task-panel__row-label">{t('Pull request')}</span>
                  <span className="task-panel__pr-meta">
                    <span className="task-panel__pr-number">#{pullRequest.number}</span>
                    <span className="task-panel__pr-state">
                      {pullRequestStateLabel(pullRequestState, t)}
                    </span>
                  </span>
                </button>
              ) : null}
            </div>
          ) : null}
        </TaskSection>

        <CommandsSection
          records={commands}
          elsewhere={elsewhere}
          threadKey={threadKey}
          language={language}
          onOpenTask={onOpenCommand}
          onOpenCommands={onOpenCommands}
        />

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
