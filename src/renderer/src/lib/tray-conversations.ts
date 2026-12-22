import { isSideSessionKey, type SessionMeta, type TrayConversation } from '@shared/types'
import type { SessionThread } from '../store/useAppStore'
import { liveConversationRows, sessionIndex, sessionPathKey } from './live-sessions'

/** Keep the tray menu short: three running and three recent conversations. */
const MAX_RUNNING = 3
const MAX_RECENT = 3
/** A menu label must stay on one line. */
const MAX_TITLE = 48

function titleOf(row: SessionMeta): string {
  const oneLine = (row.name || row.preview || '').replace(/\s+/g, ' ').trim()
  if (!oneLine) return '(new chat)'
  return oneLine.length > MAX_TITLE ? `${oneLine.slice(0, MAX_TITLE - 1)}…` : oneLine
}

interface TrayGroups {
  running: TrayConversation[]
  recent: TrayConversation[]
}

/**
 * Build the two conversation sections of the tray menu.
 *
 * The list is the same projection the sidebar uses — disk sessions plus live
 * threads Pi has not written yet — so a chat that just started is reachable
 * from the tray during exactly the window it is missing from disk. Each row is
 * keyed by its thread key, which is what the store uses to open a conversation.
 * As in `conversationRows`, live drafts precede the disk rows in both groups.
 */
export function trayConversationGroups(
  sessions: readonly SessionMeta[],
  threads: Readonly<Record<string, SessionThread>>,
  workspacePath: string | undefined
): TrayGroups {
  const running: TrayConversation[] = []
  const recent: TrayConversation[] = []
  const seen = new Set<string>()

  function add(row: SessionMeta): void {
    const key = sessionPathKey(row)
    if (seen.has(key)) return
    seen.add(key)
    const isStreaming = Boolean(threads[row.file]?.isStreaming)
    const group = isStreaming ? running : recent
    if (group.length < (isStreaming ? MAX_RUNNING : MAX_RECENT)) {
      group.push({ key: row.file, title: titleOf(row), isStreaming })
    }
  }

  for (const row of liveConversationRows(sessions, threads, workspacePath)) add(row)

  // A running chat can be the oldest on disk. Look up just the live keys
  // and restore their disk order, keeping the first spelling of each path.
  if (running.length < MAX_RUNNING) {
    const { position, byPath } = sessionIndex(sessions)
    const active: number[] = []
    for (const [file, thread] of Object.entries(threads)) {
      if (!thread.isStreaming || isSideSessionKey(file)) continue
      const index = position.get(file)
      if (index === undefined) continue
      const row = sessions[index]
      if (byPath.get(sessionPathKey(row)) === row) active.push(index)
    }
    active.sort((a, b) => a - b)
    for (const index of active) {
      if (running.length === MAX_RUNNING) break
      add(sessions[index])
    }
  }

  for (const row of sessions) {
    if (recent.length === MAX_RECENT) break
    if (!isSideSessionKey(row.file)) add(row)
  }

  return { running, recent }
}

/** Flat list in the order the menu shows it: running first, then recent. */
export function trayConversations(
  sessions: readonly SessionMeta[],
  threads: Readonly<Record<string, SessionThread>>,
  workspacePath: string | undefined
): TrayConversation[] {
  const { running, recent } = trayConversationGroups(sessions, threads, workspacePath)
  return [...running, ...recent]
}
