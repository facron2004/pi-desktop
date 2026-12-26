import { isSideSessionKey, type ExtensionUiRequest, type SessionMeta } from '@shared/types'
import type { SessionThread } from '../store/useAppStore'
import { normalisePathKey, samePath } from './path'
import { sessionIndicator, type SessionIndicator } from './session-indicator'
import { changedThreadItemsFrom, type ThreadItem } from './thread'

/**
 * A conversation the reader can see in the sidebar, whether or not Pi has
 * written its JSONL file yet.
 *
 * `onDisk` is false for a conversation the store holds under a `draft:…` key,
 * or for one whose file Pi has assigned but not flushed. Those are real
 * conversations — a prompt is already in flight — and they must stay reachable
 * while they run, not appear only once the run settles.
 */
export interface ConversationRow extends SessionMeta {
  onDisk: boolean
}

/** The first prompt of a conversation, for the row's preview. */
export function conversationPreview(thread: SessionThread): string {
  for (const item of thread.items) {
    if (item.kind === 'user' && item.text.trim()) return item.text.trim().replace(/\s+/g, ' ').slice(0, 120)
  }
  return ''
}

interface LiveThreadSummary {
  items: ThreadItem[]
  preview: string
  earliestTimestamp: number
  latestTimestamp: number
  messageCount: number
}

interface LiveRowCacheEntry {
  row: ConversationRow
  summary: LiveThreadSummary
}

/** Summaries belong to a transcript snapshot; append-only changes update them from the tail. */
function summarizeThread(items: ThreadItem[], previous?: LiveThreadSummary): LiveThreadSummary {
  if (previous?.items === items) return previous

  if (
    previous &&
    items.length >= previous.items.length &&
    changedThreadItemsFrom(items, previous.items) !== undefined
  ) {
    // Reducer replacements preserve kind and timestamp; only the appended tail changes these totals.
    let { preview, earliestTimestamp, latestTimestamp, messageCount } = previous
    for (let index = previous.items.length; index < items.length; index += 1) {
      const item = items[index]
      if (!item) continue
      if (typeof item.timestamp === 'number') {
        if (item.timestamp > latestTimestamp) latestTimestamp = item.timestamp
        if (!earliestTimestamp || item.timestamp < earliestTimestamp) {
          earliestTimestamp = item.timestamp
        }
      }
      if (item.kind === 'user' || item.kind === 'assistant') messageCount += 1
      if (!preview && item.kind === 'user' && item.text.trim()) {
        preview = item.text.trim().replace(/\s+/g, ' ').slice(0, 120)
      }
    }
    return { items, preview, earliestTimestamp, latestTimestamp, messageCount }
  }

  let preview = ''
  let earliestTimestamp = 0
  let latestTimestamp = 0
  let messageCount = 0
  for (const item of items) {
    if (typeof item.timestamp === 'number') {
      if (item.timestamp > latestTimestamp) latestTimestamp = item.timestamp
      if (!earliestTimestamp || item.timestamp < earliestTimestamp) {
        earliestTimestamp = item.timestamp
      }
    }
    if (item.kind === 'user' || item.kind === 'assistant') {
      messageCount += 1
      if (!preview && item.kind === 'user' && item.text.trim()) {
        preview = item.text.trim().replace(/\s+/g, ' ').slice(0, 120)
      }
    }
  }
  return { items, preview, earliestTimestamp, latestTimestamp, messageCount }
}

/**
 * Does this conversation hold work the reader would be upset to lose?
 *
 * An abandoned empty chat is not a conversation: it is the blank composer the
 * reader is looking at, and the welcome screen already stands for it. A prompt
 * that is still on its way to Pi has no items yet but is definitely work, so
 * the run state counts too.
 */
function hasWork(thread: SessionThread): boolean {
  if (thread.items.length > 0) return true
  if (thread.isStreaming) return true
  if (thread.uiRequest || (thread.uiRequests && thread.uiRequests.length > 0)) return true
  if (thread.queue.steering.length > 0 || thread.queue.followUp.length > 0) return true
  return thread.run.phase !== 'idle' && !thread.run.settled
}

function sameList<T>(previous: readonly T[] | undefined, next: readonly T[]): boolean {
  if (!previous || previous.length !== next.length) return false
  for (let index = 0; index < next.length; index += 1) {
    if (previous[index] !== next[index]) return false
  }
  return true
}

const EMPTY_ROWS: ConversationRow[] = []
let lastLiveRows: ConversationRow[] = EMPTY_ROWS
const EMPTY_PATHS: string[] = []
let lastStreamingPaths: string[] = EMPTY_PATHS

/**
 * The sidebar's list: the conversations on disk, plus the ones the store
 * already knows about that disk does not cover yet.
 *
 * The sidebar is built from `sessions`, which is read from the session folder.
 * Pi only writes a JSONL once the first prompt reaches it, and the list is
 * re-read when a run settles — so a conversation that is just starting, or one
 * waiting behind another run in the same folder, is absent from the sidebar
 * for exactly the window in which the reader is looking for it. Two new
 * conversations created seconds apart both landed in that window and both
 * disappeared.
 *
 * A conversation that is on disk is listed once, from the disk row: those are
 * the rows with a name, a real timestamp and a stable file path. A live row
 * only exists for a key the disk list does not already cover, so the handover
 * from `draft:…` (or an unflushed path) to the disk row is a rename of the same
 * row, not a duplicate.
 */
const liveRowCache = new Map<string, LiveRowCacheEntry>()

interface SessionIndex {
  byPath: ReadonlyMap<string, SessionMeta>
  position: ReadonlyMap<string, number>
}

const sessionPathCache = new WeakMap<readonly SessionMeta[], SessionIndex>()
const pathKeys = new WeakMap<SessionMeta, string>()

// A session delta replaces the array but keeps every unchanged row.
export function sessionPathKey(row: SessionMeta): string {
  let key = pathKeys.get(row)
  if (key === undefined) {
    key = normalisePathKey(row.file)
    pathKeys.set(row, key)
  }
  return key
}

// Display paths tolerate different separators and casing. Store keys are
// exact, and their positions preserve the disk list's order in the tray.
export function sessionIndex(sessions: readonly SessionMeta[]): SessionIndex {
  const cached = sessionPathCache.get(sessions)
  if (cached) return cached
  const byPath = new Map<string, SessionMeta>()
  const position = new Map<string, number>()
  let index = 0
  for (const session of sessions) {
    const file = session.file
    const key = sessionPathKey(session)
    if (!byPath.has(key)) byPath.set(key, session)
    if (!position.has(file)) position.set(file, index)
    index++
  }
  const result = { byPath, position }
  sessionPathCache.set(sessions, result)
  return result
}

export function sessionByPath(sessions: readonly SessionMeta[], file: string): SessionMeta | undefined {
  const { byPath, position } = sessionIndex(sessions)
  // With no aliases an exact match is also the first normalized match.
  if (byPath.size === position.size) {
    const index = position.get(file)
    if (index !== undefined) return sessions[index]
  }
  return byPath.get(normalisePathKey(file))
}

/** Jump target for a conversation holding the workspace, including an unflushed draft. */
export function findSessionMeta(
  sessionKey: string,
  sessions: readonly SessionMeta[],
  threads: Readonly<Record<string, SessionThread>>,
  fallbackCwd?: string
): SessionMeta | undefined {
  const disk = sessionByPath(sessions, sessionKey)
  if (disk) return disk
  const thread = threads[sessionKey]
  if (!thread) return undefined
  return {
    id: thread.piState?.sessionId ?? sessionKey,
    file: sessionKey,
    cwd: thread.status.cwd ?? fallbackCwd ?? '',
    createdAt: thread.run.startedAt || 0,
    updatedAt: thread.run.startedAt || 0,
    messageCount: thread.items.length,
    preview: thread.piState?.sessionName ?? ''
  }
}

export function sessionByFile(sessions: readonly SessionMeta[], file: string): SessionMeta | undefined {
  const index = sessionIndex(sessions).position.get(file)
  return index === undefined ? undefined : sessions[index]
}

/**
 * Live conversations currently in memory that disk does not cover yet.
 * Returns stable object references when attributes are unchanged, preventing
 * spurious re-renders during active streaming.
 */
export function liveConversationRows(
  sessions: readonly SessionMeta[],
  threads: Readonly<Record<string, SessionThread>>,
  workspacePath: string | undefined,
  /** The folder a projectless chat runs in; it is not a project. */
  projectlessRoot?: string
): ConversationRow[] {
  const live: ConversationRow[] = []
  const activeKeys = new Set<string>()

  for (const [key, thread] of Object.entries(threads)) {
    if (isSideSessionKey(key)) continue
    if (sessionByPath(sessions, key)) continue
    if (!hasWork(thread)) continue
    activeKeys.add(key)
    const draft = key.startsWith('draft:')
    const id = thread.piState?.sessionId ?? key
    const rawCwd = thread.status.cwd ?? (draft ? workspacePath ?? '' : '')
    // A chat with no project runs in the app's own chats folder. Carrying that
    // cwd put a project named after it above the reader's real folders, so the
    // row says "no project" instead.
    const cwd = rawCwd && projectlessRoot && samePath(rawCwd, projectlessRoot) ? '' : rawCwd
    const name = thread.piState?.sessionName
    const cached = liveRowCache.get(key)
    const summary = summarizeThread(thread.items, cached?.summary)
    const preview = summary.preview
    const updatedAt = summary.latestTimestamp || thread.run.startedAt || 0
    // A conversation Pi has not written yet still has a start: its first
    // stamped item, or the moment its run began when nothing has arrived.
    const createdAt = summary.earliestTimestamp || thread.run.startedAt || 0
    const messageCount = summary.messageCount
    const model = thread.piState?.model ? `${thread.piState.model.provider}/${thread.piState.model.id}` : undefined

    if (
      cached?.row.id === id &&
      cached.row.file === key &&
      cached.row.cwd === cwd &&
      cached.row.name === name &&
      cached.row.preview === preview &&
      cached.row.createdAt === createdAt &&
      cached.row.updatedAt === updatedAt &&
      cached.row.messageCount === messageCount &&
      cached.row.model === model
    ) {
      liveRowCache.set(key, { row: cached.row, summary })
      live.push(cached.row)
    } else {
      const nextRow: ConversationRow = {
        id,
        file: key,
        cwd,
        name,
        preview,
        createdAt,
        updatedAt,
        messageCount,
        model,
        onDisk: false
      }
      liveRowCache.set(key, { row: nextRow, summary })
      live.push(nextRow)
    }
  }

  for (const key of liveRowCache.keys()) {
    if (!activeKeys.has(key)) liveRowCache.delete(key)
  }

  live.sort((a, b) => b.updatedAt - a.updatedAt)
  if (live.length === 0) return EMPTY_ROWS
  if (sameList(lastLiveRows, live)) return lastLiveRows
  lastLiveRows = live
  return live
}

const diskRowCache = new WeakMap<SessionMeta, ConversationRow>()

/**
 * Wrap a disk `SessionMeta` as a `ConversationRow` with stable object identity
 * while the underlying `SessionMeta` reference is unchanged across incremental deltas.
 */
export function toDiskConversationRow(session: SessionMeta): ConversationRow {
  const cached = diskRowCache.get(session)
  if (cached) return cached
  const row: ConversationRow = { ...session, onDisk: true }
  diskRowCache.set(session, row)
  return row
}

export function diskConversationRows(sessions: readonly SessionMeta[]): ConversationRow[] {
  const rows: ConversationRow[] = []
  for (const session of sessions) {
    if (!isSideSessionKey(session.file)) rows.push(toDiskConversationRow(session))
  }
  return rows
}

export function conversationRows(
  sessions: readonly SessionMeta[],
  threads: Readonly<Record<string, SessionThread>>,
  workspacePath: string | undefined,
  projectlessRoot?: string
): ConversationRow[] {
  const live = liveConversationRows(sessions, threads, workspacePath, projectlessRoot)
  const disk = diskConversationRows(sessions)
  return [...live, ...disk]
}

/** Project paths with active conversations, using the cached session path index. */
export function streamingProjectPaths(
  sessions: readonly SessionMeta[],
  threads: Readonly<Record<string, SessionThread>>,
  draftId: string | undefined,
  workspacePath: string | undefined
): string[] {
  const seen = new Set<string>()
  for (const [file, thread] of Object.entries(threads)) {
    if (isSideSessionKey(file)) continue
    if (!thread.isStreaming) continue
    const cwd =
      thread.status.cwd ||
      sessionByPath(sessions, file)?.cwd ||
      (file === draftId || file.startsWith('draft:') ? workspacePath : undefined)
    if (cwd) seen.add(normalisePathKey(cwd))
  }
  if (seen.size === 0) return EMPTY_PATHS
  const paths = [...seen]
  if (sameList(lastStreamingPaths, paths)) return lastStreamingPaths
  lastStreamingPaths = paths
  return paths
}

export interface PendingUiSession {
  sessionKey: string
  request: ExtensionUiRequest
  count: number
  title?: string
  cwd?: string
}

/** List every conversation currently blocked on one or more extension UI dialogs. */
export function listPendingUiSessions(
  threads: Readonly<Record<string, SessionThread>>,
  sessions: readonly SessionMeta[] = []
): PendingUiSession[] {
  const pending: PendingUiSession[] = []
  for (const [sessionKey, thread] of Object.entries(threads)) {
    const queue = thread.uiRequests?.length
      ? thread.uiRequests
      : thread.uiRequest
        ? [thread.uiRequest]
        : []
    if (queue.length === 0) continue
    const disk = sessionByPath(sessions, sessionKey)
    const title =
      disk?.name ||
      disk?.preview ||
      thread.piState?.sessionName ||
      conversationPreview(thread) ||
      undefined
    pending.push({
      sessionKey,
      request: queue[0],
      count: queue.length,
      title,
      cwd: disk?.cwd || thread.status.cwd
    })
  }
  return pending
}

/**
 * The name the title bar shows for the conversation on screen.
 *
 * The sidebar draws a row from disk sessions plus live threads, so a chat Pi
 * has not flushed to the session folder yet still has a name there. The title
 * bar used to read only `sessions`, which made it fall back to the project name
 * for exactly that window — the two places then disagreed. Resolve the active
 * row the same way the sidebar does, including Pi's own name on a live thread
 * (a hot `set_session_name` can precede the disk list).
 */
export function activeConversationTitle(
  sessions: readonly SessionMeta[],
  threads: Readonly<Record<string, SessionThread>>,
  activeKey: string | undefined
): string {
  if (!activeKey) return ''
  const disk = sessionByPath(sessions, activeKey)
  if (disk) return disk.name || disk.preview || ''
  const activeThread = threads[activeKey]
  if (activeThread) {
    if (!hasWork(activeThread)) return ''
    return activeThread.piState?.sessionName || conversationPreview(activeThread) || ''
  }
  const key = normalisePathKey(activeKey)
  for (const [threadKey, thread] of Object.entries(threads)) {
    if (normalisePathKey(threadKey) !== key) continue
    if (!hasWork(thread)) return ''
    return thread.piState?.sessionName || conversationPreview(thread) || ''
  }
  return ''
}

/** Update a cached conversation's Pi name even when that conversation is in the background. */
export function updateThreadSessionName(
  threads: Record<string, SessionThread>,
  file: string,
  name: string
): Record<string, SessionThread> {
  const key = normalisePathKey(file)
  let next: Record<string, SessionThread> | undefined
  for (const [threadKey, thread] of Object.entries(threads)) {
    if (normalisePathKey(threadKey) !== key || !thread.piState || thread.piState.sessionName === name) continue
    next ??= { ...threads }
    next[threadKey] = {
      ...thread,
      piState: { ...thread.piState, sessionName: name },
      version: thread.version + 1
    }
  }
  return next ?? threads
}

export interface LauncherSessionEntry {
  session: ConversationRow
  indicator: SessionIndicator
  rank: number
}

const LAUNCHER_ATTENTION_RANK: Record<SessionIndicator, number> = {
  'needs-input': 4,
  running: 3,
  error: 2,
  unread: 1,
  idle: 0
}

/**
 * Select active/attention conversations and up to `recentLimit` recent idle
 * conversations for the command launcher without cloning or sorting all
 * sessions on disk.
 *
 * `sessions` is already newest-first by `updatedAt`, so attention rows are
 * resolved in O(|liveRows| + |threads| + |sessionNotices|) via `sessionIndex`,
 * and recent idle rows exit early as soon as `recentLimit` candidates are found.
 */
export function selectLauncherSessions(options: {
  sessions: readonly SessionMeta[]
  liveRows: readonly ConversationRow[]
  threads: Readonly<
    Record<
      string,
      {
        isStreaming?: boolean
        notice?: 'error' | 'unread'
        uiRequest?: unknown
        uiRequests?: readonly unknown[]
      }
    >
  >
  sessionNotices: Readonly<Record<string, 'error' | 'unread'>>
  activeKey: string | undefined
  archivedSessions?: readonly string[]
  sideParentByKey: Readonly<Record<string, string>>
  recentLimit?: number
}): { attention: LauncherSessionEntry[]; recent: LauncherSessionEntry[] } {
  const {
    sessions,
    liveRows,
    threads,
    sessionNotices,
    activeKey,
    archivedSessions,
    sideParentByKey,
    recentLimit = 5
  } = options

  const archived = archivedSessions && archivedSessions.length > 0 ? new Set(archivedSessions) : null
  const seen = new Set<string>()
  const attention: LauncherSessionEntry[] = []
  const idleLive: LauncherSessionEntry[] = []

  const isExcluded = (file: string | undefined): file is undefined =>
    !file ||
    file === activeKey ||
    seen.has(file) ||
    isSideSessionKey(file) ||
    file in sideParentByKey

  // 1. Live (in-memory/unflushed) rows — typically 0..5 items.
  for (const row of liveRows) {
    if (isExcluded(row.file)) continue
    seen.add(row.file)
    const thread = threads[row.file]
    const indicator = sessionIndicator({
      isStreaming: Boolean(thread?.isStreaming),
      notice: thread?.notice ?? sessionNotices[row.file],
      needsInput: Boolean(thread?.uiRequest || thread?.uiRequests?.length)
    })
    const rank = LAUNCHER_ATTENTION_RANK[indicator]
    if (rank > 0) {
      attention.push({ session: row, indicator, rank })
    } else if (!archived?.has(row.file)) {
      idleLive.push({ session: row, indicator: 'idle', rank: 0 })
    }
  }

  // 2. Attention rows on disk: only threads or persisted notices can be non-idle.
  const { position } = sessionIndex(sessions)
  const diskRowFor = (file: string): ConversationRow | undefined => {
    const index = position.get(file)
    if (index === undefined) return undefined
    const meta = sessions[index]
    return meta ? { ...meta, onDisk: true } : undefined
  }

  for (const [key, thread] of Object.entries(threads)) {
    if (isExcluded(key)) continue
    const indicator = sessionIndicator({
      isStreaming: Boolean(thread?.isStreaming),
      notice: thread?.notice ?? sessionNotices[key],
      needsInput: Boolean(thread?.uiRequest || thread?.uiRequests?.length)
    })
    const rank = LAUNCHER_ATTENTION_RANK[indicator]
    if (rank === 0) continue
    const row = diskRowFor(key)
    if (!row) continue
    seen.add(key)
    attention.push({ session: row, indicator, rank })
  }

  for (const [key, notice] of Object.entries(sessionNotices)) {
    if (isExcluded(key)) continue
    const indicator = sessionIndicator({
      isStreaming: false,
      notice,
      needsInput: false
    })
    const rank = LAUNCHER_ATTENTION_RANK[indicator]
    if (rank === 0) continue
    const row = diskRowFor(key)
    if (!row) continue
    seen.add(key)
    attention.push({ session: row, indicator, rank })
  }

  attention.sort((a, b) => b.rank - a.rank || b.session.updatedAt - a.session.updatedAt)

  // 3. Top `recentLimit` idle conversations: early-exit scan from newest-first disk list.
  const recentCandidates: LauncherSessionEntry[] = [...idleLive]
  let diskIdleAdded = 0
  for (let index = 0; index < sessions.length && diskIdleAdded < recentLimit; index += 1) {
    const meta = sessions[index]
    if (!meta || isExcluded(meta.file)) continue
    if (archived?.has(meta.file)) continue
    seen.add(meta.file)
    recentCandidates.push({
      session: { ...meta, onDisk: true },
      indicator: 'idle',
      rank: 0
    })
    diskIdleAdded += 1
  }

  if (idleLive.length > 0 && recentCandidates.length > 1) {
    recentCandidates.sort((a, b) => b.session.updatedAt - a.session.updatedAt)
  }

  return {
    attention,
    recent: recentCandidates.length > recentLimit ? recentCandidates.slice(0, recentLimit) : recentCandidates
  }
}
