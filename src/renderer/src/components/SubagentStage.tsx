import { useEffect, useMemo } from 'react'
import { useAppStore } from '../store/useAppStore'
import {
  findSubagentTask,
  subagentTaskTool,
  type SubagentSelection,
  type SubagentTreeTask
} from '../lib/subagents'
import { isSwarmWorking, parseSwarmSnapshots, swarmAssignments, SWARM_STATUS_KEY } from '../lib/swarm'
import type { ThreadItem } from '../lib/thread'
import { useT } from '../lib/i18n'
import { SubagentConversation } from './SubagentConversation'
import '../styles/subagent-stage.css'

/**
 * One child transcript, opened in the conversation area.
 *
 * The main conversation is the index: a child is reached from the rail's
 * Subagents rows (its delegation row in the transcript names the same tasks),
 * and the title bar turns into `conversation › child` while it is open. This
 * component answers that view: it finds the task in the owning conversation —
 * which may be a background one — asks for the rest of a reopened transcript's
 * tool output, and hands the child to the same transcript renderer the right
 * panel used before, so the child reads with the conversation's own pieces.
 */
export function SubagentStage({ selection, onBack }: {
  selection: SubagentSelection
  onBack: () => void
}) {
  const t = useT()
  const activeKey = useAppStore((state) => state.activeSessionFile ?? state.draftId ?? '')
  // Tool calls and their details only change when tool revisions bump. Gating
  // on the tool revision instead of subscribing to `state.items` stops parent
  // streaming text deltas from re-rendering the child transcript at 60fps.
  const toolsRevision = useAppStore((state) =>
    selection.sessionKey === (state.activeSessionFile ?? state.draftId ?? '') ||
    !state.threads[selection.sessionKey]
      ? state.activeToolsRevision
      : state.threadsToolsRevision
  )
  const { task, resolvedSessionKey, parentTool } = useMemo(() => {
    const state = toolsRevision >= 0 ? useAppStore.getState() : useAppStore.getState()
    const reconcileSwarm = (
      items: readonly ThreadItem[] | undefined,
      found: SubagentTreeTask | undefined
    ): SubagentTreeTask | undefined => {
      if (!found || found.source !== 'swarm' || found.status !== 'dispatched' || !items?.length) {
        return found
      }
      return swarmAssignments(items).find((entry) => entry.id === found.id)?.result ?? found
    }
    const isDirectActive = selection.sessionKey === activeKey
    const directItems = isDirectActive
      ? state.items
      : state.threads[selection.sessionKey]?.items
    const directTask = reconcileSwarm(directItems, findSubagentTask(directItems, selection.taskId))
    if (directTask) {
      return {
        task: directTask,
        resolvedSessionKey: isDirectActive ? activeKey : selection.sessionKey,
        parentTool: subagentTaskTool(directItems, selection.taskId)
      }
    }
    // When Pi flushes a new draft to a JSONL session file, `threads[draft:...]`
    // is rekeyed while `state.items` keeps holding the active conversation.
    if (!isDirectActive && !state.threads[selection.sessionKey]) {
      const fallbackTask = findSubagentTask(state.items, selection.taskId)
      if (fallbackTask) {
        return {
          task: reconcileSwarm(state.items, fallbackTask),
          resolvedSessionKey: activeKey,
          parentTool: subagentTaskTool(state.items, selection.taskId)
        }
      }
    }
    return {
      task: undefined,
      resolvedSessionKey: selection.sessionKey,
      parentTool: subagentTaskTool(directItems, selection.taskId)
    }
  }, [selection.sessionKey, selection.taskId, activeKey, toolsRevision])
  const parentToolCallId = parentTool?.toolCallId
  const parentTruncated = parentTool?.detailsTruncated === true ||
    (task?.source === 'swarm' && parentTool?.resultTruncated === true)
  const loadToolOutput = useAppStore((state) => state.loadToolOutput)
  useEffect(() => {
    if (!parentTruncated || !parentToolCallId) return
    void loadToolOutput(resolvedSessionKey || selection.sessionKey, parentToolCallId)
  }, [parentTruncated, parentToolCallId, resolvedSessionKey, selection.sessionKey, loadToolOutput])
  const swarmRosterText = useAppStore((state) => {
    const currentKey = state.activeSessionFile ?? state.draftId ?? ''
    const statuses =
      selection.sessionKey === currentKey || !state.threads[selection.sessionKey]
        ? state.uiStatuses
        : state.threads[selection.sessionKey]?.uiStatuses
    return statuses?.find((entry) => entry.key === SWARM_STATUS_KEY)?.text
  })
  const liveWorker = useMemo(() => {
    if (task?.source !== 'swarm' || !swarmRosterText) return undefined
    const workerName = task.label?.trim().toLowerCase()
    if (!workerName) return undefined
    return parseSwarmSnapshots(swarmRosterText).find(
      (entry) => entry.name.trim().toLowerCase() === workerName
    )
  }, [task?.source, task?.label, swarmRosterText])
  const liveTaskMatches = useMemo(() => {
    if (!task || !liveWorker) return false
    return (
      !liveWorker.task ||
      liveWorker.task === task.task ||
      liveWorker.task.split(' · ').some((part) => part.trim() === task.task)
    )
  }, [task, liveWorker])
  const effectiveTask = useMemo(() => {
    if (!task || task.source !== 'swarm' || !liveWorker) return task
    const workerActive = isSwarmWorking(liveWorker)
    const taskMatches = liveTaskMatches
    if (workerActive) {
      const isLiveDispatch =
        task.status === 'running' ||
        ((task.status === 'queued' || task.status === 'dispatched') && taskMatches)
      if (!isLiveDispatch) return task
      const nextStatus = liveWorker.status === 'working' ? ('running' as const) : task.status
      const liveActivity = liveWorker.waitingApproval
        ? 'Waiting for approval'
        : liveWorker.activity ?? task.activity
      const liveTool = liveWorker.pendingApprovalTool ?? liveWorker.toolName ?? task.toolName
      return {
        ...task,
        status: nextStatus,
        ...(nextStatus === 'running' ? { finishedAt: undefined } : {}),
        model: liveWorker.model ?? task.model,
        activity: liveActivity,
        toolName: liveTool,
        progressText: liveWorker.progressText || task.progressText
      }
    }
    if (task.status !== 'dispatched' || liveWorker.finishedAt === undefined) return task
    if (!taskMatches) return task
    if (task.startedAt !== undefined && liveWorker.finishedAt < task.startedAt) return task
    const settledStatus: SubagentTreeTask['status'] | undefined =
      liveWorker.status === 'idle'
        ? 'completed'
        : liveWorker.status === 'failed'
          ? 'failed'
          : liveWorker.status === 'stopped'
            ? 'aborted'
            : undefined
    if (!settledStatus) return task
    return {
      ...task,
      status: settledStatus,
      finishedAt: liveWorker.finishedAt,
      model: liveWorker.model ?? task.model,
      output: settledStatus === 'completed' ? (liveWorker.output ?? task.output) : undefined,
      errorMessage: settledStatus === 'failed' ? (liveWorker.errorMessage ?? task.errorMessage) : undefined
    }
  }, [task, liveWorker, liveTaskMatches])
  const cancelSubagentTask = useAppStore((state) => state.cancelSubagentTask)
  const stopSwarmWorker = useAppStore((state) => state.stopSwarmWorker)

  if (!effectiveTask) {
    return (
      <div className="subagent-stage subagent-stage--missing" role="status">
        <p>{t('This subagent is no longer part of this conversation')}</p>
        <button type="button" className="ghost-btn" onClick={onBack}>
          {t('Back')}
        </button>
      </div>
    )
  }
  const targetSessionKey = resolvedSessionKey || selection.sessionKey
  const swarmWorkerName = effectiveTask.source === 'swarm' ? effectiveTask.label?.trim() || '' : ''
  const canStopSwarm =
    Boolean(swarmWorkerName) &&
    swarmRosterText !== undefined &&
    ((effectiveTask.status === 'running' || effectiveTask.status === 'queued') ||
      (effectiveTask.status === 'dispatched' &&
        Boolean(liveWorker && isSwarmWorking(liveWorker)) &&
        liveTaskMatches))
  const canStop =
    effectiveTask.source !== 'swarm' &&
    (effectiveTask.status === 'running' || effectiveTask.status === 'queued')
  const transcriptLoad =
    parentTool && (parentTool.resultLoading || parentTool.resultLoadFailed)
      ? {
          loading: parentTool.resultLoading,
          failed: parentTool.resultLoadFailed,
          onRetry: parentToolCallId
            ? () => void loadToolOutput(targetSessionKey, parentToolCallId, { retry: true })
            : undefined
        }
      : undefined
  return (
    <div className="subagent-stage">
      <SubagentConversation
        variant="main"
        target={{ task: effectiveTask }}
        onBack={onBack}
        transcriptLoad={transcriptLoad}
        onCancel={
          canStopSwarm
            ? () => stopSwarmWorker(swarmWorkerName, targetSessionKey || undefined)
            : canStop
              ? () => cancelSubagentTask(effectiveTask.id, resolvedSessionKey || undefined)
              : undefined
        }
      />
    </div>
  )
}
