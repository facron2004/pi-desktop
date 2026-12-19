import { useEffect, useMemo } from 'react'
import { useAppStore } from '../store/useAppStore'
import {
  findSubagentTask,
  subagentTaskTool,
  type SubagentSelection
} from '../lib/subagents'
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
    const state = useAppStore.getState()
    const isDirectActive = selection.sessionKey === activeKey
    const directItems = isDirectActive
      ? state.items
      : state.threads[selection.sessionKey]?.items
    const directTask = findSubagentTask(directItems, selection.taskId)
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
          task: fallbackTask,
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
  const cancelSubagentTask = useAppStore((state) => state.cancelSubagentTask)

  if (!task) {
    return (
      <div className="subagent-stage subagent-stage--missing" role="status">
        <p>{t('This subagent is no longer part of this conversation')}</p>
        <button type="button" className="ghost-btn" onClick={onBack}>
          {t('Back')}
        </button>
      </div>
    )
  }
  const canStop =
    task.source !== 'swarm' &&
    (task.status === 'running' || task.status === 'queued')
  const targetSessionKey = resolvedSessionKey || selection.sessionKey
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
        target={{ task }}
        onBack={onBack}
        transcriptLoad={transcriptLoad}
        onCancel={
          canStop
            ? () => cancelSubagentTask(task.id, resolvedSessionKey || undefined)
            : undefined
        }
      />
    </div>
  )
}
