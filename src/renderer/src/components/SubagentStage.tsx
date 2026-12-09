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
  // `subagentCallOf` is WeakMap-cached per ToolItem, so selecting the task
  // directly preserves object identity across parent text-delta frames.
  const task = useAppStore((state) => {
    const items = selection.sessionKey === activeKey
      ? state.items
      : state.threads[selection.sessionKey]?.items
    const direct = findSubagentTask(items, selection.taskId)
    if (direct) return direct
    // When Pi flushes a new draft to a JSONL session file, `threads[draft:...]`
    // is rekeyed while `state.items` keeps holding the active conversation.
    if (selection.sessionKey !== activeKey && !state.threads[selection.sessionKey]) {
      return findSubagentTask(state.items, selection.taskId)
    }
    return undefined
  })
  const resolvedSessionKey = useAppStore((state) => {
    if (selection.sessionKey === activeKey) return activeKey
    if (state.threads[selection.sessionKey]) return selection.sessionKey
    if (findSubagentTask(state.items, selection.taskId)) return activeKey
    return selection.sessionKey
  })
  // A reopened conversation carries the delegation rows without their child
  // transcripts. Opening the task asks for them, and the patched row makes the
  // transcript appear where the reader is looking. The selector returns the
  // items array itself (a stable reference) — a fresh object per store update
  // would re-render this component forever.
  const threadItems = useAppStore((state) => {
    if (selection.sessionKey === activeKey) return state.items
    const direct = state.threads[selection.sessionKey]?.items
    if (direct) return direct
    if (selection.sessionKey !== activeKey && !state.threads[selection.sessionKey]) {
      return state.items
    }
    return undefined
  })
  const parentTool = useMemo(
    () => subagentTaskTool(threadItems, selection.taskId),
    [threadItems, selection.taskId]
  )
  const parentToolCallId = parentTool?.toolCallId
  const parentTruncated = parentTool?.detailsTruncated === true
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
            ? () => void cancelSubagentTask(task.id, resolvedSessionKey || undefined)
            : undefined
        }
      />
    </div>
  )
}
