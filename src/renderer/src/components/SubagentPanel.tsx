import { memo, useEffect, useMemo } from 'react'
import { useAppStore } from '../store/useAppStore'
import { conversationRows } from '../lib/live-sessions'
import { isDelegationTool, subagentCallOf, type SubagentTreeTask } from '../lib/subagents'
import type { ThreadItem } from '../lib/thread'
import { SubagentConversation } from './SubagentConversation'
import { SubagentTree } from './SubagentTree'

export interface SubagentSelection {
  sessionKey: string
  taskId: string
}

export function SubagentOverview({
  onSelectTask,
  sessionKey
}: {
  onSelectTask: (selection: SubagentSelection) => void
  sessionKey?: string
}) {
  const sessions = useAppStore((state) => state.sessions)
  const threadsMetaVersion = useAppStore((state) => state.threadsMetaVersion)
  const threadsToolsRevision = useAppStore((state) => state.threadsToolsRevision)
  const workspacePath = useAppStore((state) => state.workspace?.path)
  const selectSession = useAppStore((state) => state.selectSession)
  const cancelSubagentTask = useAppStore((state) => state.cancelSubagentTask)
  // Subscribe only to metadata + tool revisions rather than the whole `threads`
  // map so 60fps text deltas in any conversation do not rebuild the tree.
  const { threads, listed } = useMemo(() => {
    const currentThreads = useAppStore.getState().threads
    const rows = conversationRows(sessions, currentThreads, workspacePath)
    return {
      threads: currentThreads,
      listed: sessionKey === undefined ? rows : rows.filter((session) => session.file === sessionKey)
    }
  }, [sessions, workspacePath, threadsMetaVersion, threadsToolsRevision, sessionKey])

  const tree = (
    <SubagentTree
      sessions={listed}
      threads={threads}
      onSelect={(session) => void selectSession(session)}
      onOpenTask={(task, session) => onSelectTask({ sessionKey: session.file, taskId: task.id })}
      onCancelTask={(taskId, session) => void cancelSubagentTask(taskId, session.file)}
      showEmpty={sessionKey === undefined}
    />
  )
  return sessionKey === undefined ? <div className="subagent-panel">{tree}</div> : tree
}

function findTaskInItems(
  items: readonly ThreadItem[] | undefined,
  taskId: string
): SubagentTreeTask | undefined {
  if (!items) return undefined
  for (const item of items) {
    if (item.kind !== 'tool' || !isDelegationTool(item.toolName)) continue
    const match = subagentCallOf(item).tasks.find((task) => task.id === taskId)
    if (match) return match
  }
  return undefined
}

/** The delegation tool row whose task this is, when its detail was previewed. */
function findParentTool(
  items: readonly ThreadItem[] | undefined,
  taskId: string
): { toolCallId: string; detailsTruncated: boolean } | undefined {
  if (!items) return undefined
  for (const item of items) {
    if (item.kind !== 'tool' || !item.toolCallId || !isDelegationTool(item.toolName)) continue
    if (!subagentCallOf(item).tasks.some((task) => task.id === taskId)) continue
    return { toolCallId: item.toolCallId, detailsTruncated: item.detailsTruncated === true }
  }
  return undefined
}

function SubagentDetail({
  selected,
  onSelectTask
}: {
  selected: SubagentSelection
  onSelectTask: (selection: SubagentSelection | null) => void
}) {
  const cancelSubagentTask = useAppStore((state) => state.cancelSubagentTask)
  // `subagentCallOf` is WeakMap-cached per ToolItem, so selecting the task
  // directly preserves object identity across parent text-delta frames.
  const selectedTask = useAppStore((state) => {
    const activeKey = state.activeSessionFile ?? state.draftId ?? ''
    const items = selected.sessionKey === activeKey
      ? state.items
      : state.threads[selected.sessionKey]?.items
    const direct = findTaskInItems(items, selected.taskId)
    if (direct) return direct
    // When Pi flushes a new draft to a JSONL session file, `threads[draft:...]`
    // is rekeyed while `state.items` keeps holding the active conversation.
    if (selected.sessionKey !== activeKey && !state.threads[selected.sessionKey]) {
      return findTaskInItems(state.items, selected.taskId)
    }
    return undefined
  })
  const resolvedSessionKey = useAppStore((state) => {
    const activeKey = state.activeSessionFile ?? state.draftId ?? ''
    if (selected.sessionKey === activeKey) return activeKey
    if (state.threads[selected.sessionKey]) return selected.sessionKey
    if (findTaskInItems(state.items, selected.taskId)) return activeKey
    return selected.sessionKey
  })
  // A reopened conversation carries the delegation rows without their child
  // transcripts. Opening the task asks for them, and the patched row makes the
  // transcript appear where the reader is looking. The selector returns the
  // items array itself (a stable reference) — a fresh object per store update
  // would re-render this component forever.
  const loadToolOutput = useAppStore((state) => state.loadToolOutput)
  const threadItems = useAppStore((state) => {
    const activeKey = state.activeSessionFile ?? state.draftId ?? ''
    return selected.sessionKey === activeKey
      ? state.items
      : state.threads[selected.sessionKey]?.items
  })
  const parentTool = useMemo(
    () => findParentTool(threadItems, selected.taskId),
    [threadItems, selected.taskId]
  )
  const parentToolCallId = parentTool?.toolCallId
  const parentTruncated = parentTool?.detailsTruncated === true
  useEffect(() => {
    if (!parentTruncated || !parentToolCallId) return
    void loadToolOutput(resolvedSessionKey || selected.sessionKey, parentToolCallId)
  }, [parentTruncated, parentToolCallId, resolvedSessionKey, selected.sessionKey, loadToolOutput])

  if (selectedTask) {
    const canStop =
      selectedTask.source !== 'swarm' &&
      (selectedTask.status === 'running' || selectedTask.status === 'queued')
    return (
      <SubagentConversation
        target={{ task: selectedTask }}
        onBack={() => onSelectTask(null)}
        onCancel={
          canStop
            ? () => void cancelSubagentTask(selectedTask.id, resolvedSessionKey || undefined)
            : undefined
        }
      />
    )
  }
  return <SubagentOverview onSelectTask={onSelectTask} />
}

/**
 * The right panel's subagent page.
 *
 * The tree itself only projects the subagent tool calls already in each
 * conversation thread; this page simply gives it a permanent home beside the
 * conversation instead of mixing it into the project list.
 */
export const SubagentPanel = memo(function SubagentPanel({ selected, onSelectTask }: {
  selected: SubagentSelection | null
  onSelectTask: (selection: SubagentSelection | null) => void
}) {
  if (selected) {
    return <SubagentDetail selected={selected} onSelectTask={onSelectTask} />
  }
  return <SubagentOverview onSelectTask={onSelectTask} />
})
