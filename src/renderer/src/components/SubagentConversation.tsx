import { AlertTriangle, ArrowLeft, Square } from 'lucide-react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SubagentTreeTask } from '../lib/subagents'
import { projectReusableItems } from '../lib/reuse-items'
import type { ThreadItem, UserItem } from '../lib/thread'
import { buildTurns, orphanToolsForTurn, type Turn } from '../lib/turns'
import { formatDuration } from '../lib/format'
import { useT } from '../lib/i18n'
import { errorText } from '../lib/ipc-error'
import { useAppStore } from '../store/useAppStore'
import { UserMessage } from './MessageItem'
import { ProcessTrail } from './ProcessTrail'
import { SubagentAvatar } from './SubagentAvatar'
import { BashCard } from './ToolCard'
import { AssistantMessage } from './conversation/AssistantMessage'
import { LogOutput } from './conversation/LogOutput'
import { StreamingText } from './conversation/StreamingText'
import { ThreadEnvStoreProvider } from './conversation/ThreadEnvContext'
import '../styles/subagent-conversation.css'

const STATUS_LABEL: Record<SubagentTreeTask['status'], string> = {
  proposed: 'Not run',
  queued: 'Queued',
  running: 'Running',
  dispatched: 'Dispatched',
  completed: 'Completed',
  failed: 'Failed',
  aborted: 'Stopped',
  timed_out: 'Timed out'
}

export interface SubagentConversationTarget {
  task: SubagentTreeTask
  sessionName?: string
}

export interface SubagentTranscriptLoadState {
  loading?: boolean
  failed?: boolean
  onRetry?: () => void
}

function useCopy() {
  const [copied, setCopied] = useState<string | null>(null)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])

  const copy = useCallback(async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(id)
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        setCopied((current) => (current === id ? null : current))
      }, 1600)
    } catch {
      /* clipboard may be unavailable */
    }
  }, [])

  return { copied, copy }
}

/**
 * One turn of the child transcript, drawn with the conversation's own pieces.
 *
 * The projection already matches the parent session (`buildTurns` over the
 * same items), so only the run chrome is missing here: the reply keeps the
 * column, with the same inline tool groups between commentary paragraphs.
 */
const SubagentTurn = memo(function SubagentTurn({
  turn,
  prompt,
  liveTail,
  onCopy,
  copied
}: {
  turn: Turn
  /** The task text, when truncation left the turn without its own prompt. */
  prompt?: UserItem | null
  liveTail: boolean
  onCopy: (id: string, text: string) => void
  copied: string | null
}) {
  const toolMap = useMemo(
    () => new Map(turn.tools.map((tool) => [tool.toolCallId, tool])),
    [turn.tools]
  )
  // A call the resumed transcript no longer links to an assistant block still
  // needs a row; it is drawn at its own position, like the parent thread does.
  const orphanTools = orphanToolsForTurn(turn)

  return (
    <section className="turn" data-live={liveTail ? 'true' : undefined}>
      {turn.user || prompt ? (
        <UserMessage item={(turn.user ?? prompt)!} onCopy={onCopy} copied={copied} />
      ) : null}

      {turn.assistants.length > 0 ||
      turn.tools.length > 0 ||
      turn.notices.length > 0 ||
      turn.bash.length > 0 ? (
        <div className="assistant">
          <div className="assistant__body">
            <AssistantMessage
              turn={turn}
              toolMap={toolMap}
              liveTail={liveTail}
              processOpen
              notices={turn.notices}
            />

            {turn.bash.map((item) => (
              <BashCard key={item.id} item={item} />
            ))}

            {orphanTools.length > 0 ? (
              <ProcessTrail key="process-orphans" tools={orphanTools} live={liveTail} />
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  )
})

/**
 * The child conversation behind one subagent row.
 *
 * The subagent process is isolated, so its transcript is carried in the tool
 * result details. Projecting it through `itemsFromMessages` and `buildTurns`
 * and rendering it with the conversation's own message components keeps the
 * child's bubbles, commentary, folds and tool rows identical to a normal
 * session instead of inventing a second transcript style.
 */
export function SubagentConversation({
  target,
  onBack,
  onCancel,
  transcriptLoad,
  variant = 'panel'
}: {
  target: SubagentConversationTarget
  onBack: () => void
  onCancel?: () => void | Promise<void>
  /** Loading and retry state when fetching a truncated reopened child transcript. */
  transcriptLoad?: SubagentTranscriptLoadState
  /**
   * `main` is the conversation area's reading of a child: the title bar's
   * breadcrumb already names the child and carries the way back, so the panel's
   * own back button and identity line are not drawn a second time. The status,
   * the clock and Stop stay — they are the live reading, not the label.
   */
  variant?: 'panel' | 'main'
}) {
  const t = useT()
  const task = target.task
  // A live child's snapshot is re-parsed by every update, so `task.messages` is
  // a new array each time even when its content is unchanged. The projection is
  // therefore given a namespace: equal messages keep equal ids, and the rows that
  // did not change are given back the object they had — which is also what lets
  // `buildTurns` reuse their turns instead of rebuilding the whole child
  // transcript for one message (an O(n²) render over a child run).
  const previousItems = useRef<ThreadItem[]>([])
  const items = useMemo(
    () => projectReusableItems(task.messages ?? [], previousItems.current, `subagent-${task.id}`),
    [task.id, task.messages]
  )
  useEffect(() => {
    previousItems.current = items
  }, [items])
  const turns = useMemo(() => buildTurns(items), [items])
  const hasUserMessage = items.some((item) => item.kind === 'user')
  const { copied, copy } = useCopy()
  const active = task.status === 'running' || task.status === 'queued'
  const canStop = Boolean(onCancel) && (active || (task.source === 'swarm' && task.status === 'dispatched'))
  const [stopping, setStopping] = useState(false)
  const [now, setNow] = useState(Date.now)

  useEffect(() => {
    setStopping(false)
  }, [task.id])

  const stopTask = () => {
    if (stopping || !onCancel) return
    setStopping(true)
    void Promise.resolve(onCancel())
      .catch((cause: unknown) => {
        useAppStore.getState().showToast(t(errorText(cause)), 'error')
      })
      .finally(() => setStopping(false))
  }

  useEffect(() => {
    if (!active || task.finishedAt !== undefined) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active, task.finishedAt])

  const duration = task.startedAt === undefined
    ? undefined
    : Math.max(0, (task.finishedAt ?? now) - task.startedAt)
  const liveTail = task.status === 'running'
  const liveProgress = liveTail ? task.progressText : undefined
  const activityText = task.activity?.trim()
  const toolText = task.toolName?.trim()
  const liveActivity = liveTail
    ? activityText === 'Waiting for approval'
      ? toolText
        ? `${t('Waiting for approval')} · ${toolText}`
        : t('Waiting for approval')
      : toolText
        ? t('Running {tool}').replace('{tool}', () => toolText)
        : activityText && activityText !== 'Starting' && activityText !== 'Working'
          ? t(activityText)
          : undefined
    : undefined
  const threadKey = `subagent:${task.id}`
  // Truncation can drop the child's own prompt. The task text is the one copy
  // of it left, and it belongs in the same bubble a recorded prompt would use.
  const taskPrompt = useMemo<UserItem | null>(() => hasUserMessage ? null : {
    id: 'subagent-task',
    kind: 'user',
    text: task.task,
    images: [],
    timestamp: task.startedAt ?? Date.now(),
    order: -1
  }, [hasUserMessage, task.startedAt, task.task])
  const liveCommentary = items[items.length - 1]?.kind === 'tool'

  return (
    <div className="subagent-conversation" data-variant={variant}>
      <div className="subagent-conversation__head">
        {variant === 'main' ? null : (
          <button type="button" className="ghost-btn subagent-conversation__back" onClick={onBack}>
            <ArrowLeft size={13} />
            {t('Back')}
          </button>
        )}
        {variant === 'main' ? null : (
          <span className="subagent-conversation__identity">
            <SubagentAvatar task={task} size={22} />
            <strong title={task.task}>{task.label || task.task}</strong>
          </span>
        )}
        <span className="subagent-conversation__meta">
          <span data-status={task.status}>{t(STATUS_LABEL[task.status])}</span>
          {duration !== undefined ? <span>{formatDuration(duration)}</span> : null}
          {canStop ? (
            <button
              type="button"
              className="subagent-conversation__stop"
              title={t(stopping ? 'Stopping…' : 'Stop')}
              aria-label={t(stopping ? 'Stopping…' : 'Stop')}
              aria-busy={stopping || undefined}
              disabled={stopping}
              onClick={stopTask}
            >
              <Square size={10} aria-hidden="true" />
              {stopping ? t('Stopping…') : t('Stop')}
            </button>
          ) : null}
        </span>
      </div>
      <div className="subagent-conversation__body">
        <ThreadEnvStoreProvider threadKey={threadKey} workspacePath={task.cwd || undefined}>
          {task.messagesTruncated ? (
            <div className="subagent-conversation__truncated">{t('Earlier messages are omitted to keep this transcript responsive.')}</div>
          ) : null}
          {turns.length ? turns.map((turn, index) => (
            <SubagentTurn
              key={turn.id}
              turn={turn}
              prompt={index === 0 ? taskPrompt : undefined}
              liveTail={liveTail && index === turns.length - 1}
              onCopy={copy}
              copied={copied}
            />
          )) : taskPrompt ? (
            <section className="turn">
              <UserMessage item={taskPrompt} onCopy={copy} copied={copied} />
            </section>
          ) : null}
          {liveActivity ? (
            <div className="subagent-conversation__truncated" role="status">
              {liveActivity}
            </div>
          ) : null}
          {liveProgress ? (
            <div className="assistant">
              <div className="assistant__body">
                <StreamingText text={liveProgress} streaming commentary={liveCommentary} />
              </div>
            </div>
          ) : null}
          {transcriptLoad?.loading ? (
            <div className="subagent-conversation__truncated" role="status">
              {t('Loading the full output…')}
            </div>
          ) : transcriptLoad?.failed ? (
            <div className="subagent-conversation__error" role="alert">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{t('The full output could not be loaded.')}</span>
              {transcriptLoad.onRetry ? (
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={transcriptLoad.onRetry}
                >
                  {t('Try again')}
                </button>
              ) : null}
            </div>
          ) : null}
          {turns.length === 0 && !liveProgress && !liveActivity ? (
            task.output ? (
              <LogOutput text={task.output} />
            ) : !task.errorMessage && !transcriptLoad?.loading && !transcriptLoad?.failed ? (
              <div className="subagent-conversation__empty" role="status">
                {active ? t('Waiting for output…') : t('No output yet')}
              </div>
            ) : null
          ) : null}
          {task.errorMessage ? (
            <div className="subagent-conversation__error" role="alert">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{t(task.errorMessage)}</span>
            </div>
          ) : null}
        </ThreadEnvStoreProvider>
      </div>
    </div>
  )
}
