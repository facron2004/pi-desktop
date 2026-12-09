import { memo, Suspense, useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { lazyDoor } from '../lib/lazy-door'
import { Ban, Check, ChevronRight, CircleAlert, FileDiff, GitBranch, GitCommitHorizontal } from 'lucide-react'
import type { InspectorRequest } from '@shared/types'
import { FileIcon } from './FileIcon'
import { SubagentAvatar } from './SubagentAvatar'
import { draftKeyOf, PROJECT_GIT_FRESH_MS, useAppStore } from '../store/useAppStore'
import { useGitLineCounts } from '../lib/use-git-line-counts'
import { changedFilePaths } from '../lib/changes'
import { relativePath, resolveAgainst } from '../lib/path'
import { isImageName } from '../lib/files'
import { extractPlan } from '../lib/plan'
import type { SubagentTreeTask } from '../lib/subagents'
import {
  listBackgroundCommands,
  listDeliverables,
  listSubagentTasks,
  summariseDiff,
  type BackgroundCommand,
  type Deliverable
} from '../lib/task-panel'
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

/** The word a background command's state wears, in its mark's label and tooltip. */
const BACKGROUND_COMMAND_LABEL: Record<BackgroundCommand['status'], string> = {
  running: 'Running',
  ok: 'Completed',
  error: 'Failed',
  aborted: 'Stopped'
}

const BackgroundTasksSection = memo(function BackgroundTasksSection({ commands, threadKey, onOpenCommand }: {
  commands: readonly BackgroundCommand[]
  threadKey: string
  onOpenCommand: (toolId: string) => void
}) {
  const t = useT()
  const [now, setNow] = useState(Date.now)
  const next = commands.reduce((earliest, { visibleAt }) =>
    visibleAt > now ? Math.min(earliest, visibleAt) : earliest, Infinity
  )
  useEffect(() => {
    if (next === Infinity) return
    const timer = window.setTimeout(() => setNow(Math.max(next, Date.now())), Math.max(0, next - Date.now()))
    return () => window.clearTimeout(timer)
  }, [next])

  const visible = commands.filter(({ visibleAt }) => visibleAt <= now)
  // The list is bounded, so a new command must not land out of sight below the
  // fold. It follows while the reader has not scrolled back up, including once
  // the 60-row finished window fills (`latestVisibleId` keeps advancing), and
  // resets cleanly when switching conversations.
  const listRef = useRef<HTMLUListElement>(null)
  const previousThreadRef = useRef(threadKey)
  const visibleCount = visible.length
  const latestVisibleId = visible[visible.length - 1]?.id ?? null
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
    <TaskSection title={t('Background tasks')} meta={<span className="task-panel__count">{visible.length}</span>}>
      <ul className="task-panel__list task-panel__list--commands" ref={listRef}>
      {visible.map(({ id, command, label, status }) => {
          const description = `${command} · ${t(BACKGROUND_COMMAND_LABEL[status])}`
          return (
          <li key={id} className="task-panel__task" data-status={status}>
            {/* The row is the conversation's record of the command, so its
                state is the mark it wears: a live dot while it runs, then the
                outcome — the list used to drop the row the moment it ended. */}
            <button
              type="button"
              className="task-panel__task-line task-panel__task-action"
              title={description}
              aria-label={`${label} · ${t(BACKGROUND_COMMAND_LABEL[status])}`}
              onClick={() => onOpenCommand(id)}
            >
              <span className="task-panel__task-label">{label}</span>
              {status === 'running' ? (
                <span className="task-panel__dot" role="img" aria-label={t('Running')} />
              ) : (
                <span
                  className="task-panel__task-state"
                  role="img"
                  aria-label={t(BACKGROUND_COMMAND_LABEL[status])}
                >
                  {status === 'ok' ? (
                    <Check size={12} aria-hidden="true" />
                  ) : status === 'error' ? (
                    <CircleAlert size={12} aria-hidden="true" />
                  ) : (
                    <Ban size={12} aria-hidden="true" />
                  )}
                </span>
              )}
            </button>
          </li>
          )
        })}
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

export const TaskPanel = memo(function TaskPanel({ onOpenTask }: {
  onOpenTask: (taskId: string) => void
}) {
  const t = useT()
  const activeToolsRevision = useAppStore((state) => state.activeToolsRevision)
  const threadKey = useAppStore((state) => draftKeyOf(state))
  const git = useAppStore((state) => state.git)
  const workspacePath = useAppStore((state) => state.workspace?.path)
  const refreshGit = useAppStore((state) => state.refreshGit)
  // The rail's diff badge shows ± line counts, which a background status read
  // skips: ask for them while a badge is on screen.
  useGitLineCounts()
  const toolItems = useMemo(
    () => useAppStore.getState().items.filter((item) => item.kind === 'tool'),
    [activeToolsRevision]
  )
  const backgroundCommands = useMemo(() => listBackgroundCommands(toolItems), [toolItems])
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
      : refreshing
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

  const openCommand = useCallback((toolId: string) => {
    window.dispatchEvent(new CustomEvent('pi:reveal-tool-call', { detail: { toolId } }))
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
            </div>
          ) : null}
        </TaskSection>

        <BackgroundTasksSection
          commands={backgroundCommands}
          threadKey={threadKey}
          onOpenCommand={openCommand}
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
