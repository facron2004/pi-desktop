import { isSideSessionKey, type SidebarArchiveFilter, type SidebarSortBy, type SessionMeta } from '@shared/types'
import { archiveSessionKey } from '@shared/session-archive'
import { basename, normalisePathKey, samePath } from './path'
import { sessionByPath } from './live-sessions'
import { sessionIndicator } from './session-indicator'

/** The newest activity a project has, from its own metadata or its conversations. */
function latestActivity(project: { lastOpenedAt: number; sessions: SessionMeta[] }): number {
  let latest = project.lastOpenedAt || 0
  for (const session of project.sessions) {
    const at = session.updatedAt || session.createdAt || 0
    if (at > latest) latest = at
  }
  return latest
}

const ARCHIVE_KEY_CACHE_LIMIT = 16_384
const archiveKeyStringCache = new Map<string, string>()

function canonicalArchiveKey(file: string): string {
  const cached = archiveKeyStringCache.get(file)
  if (cached !== undefined) return cached
  const key = archiveSessionKey(file)
  if (archiveKeyStringCache.size >= ARCHIVE_KEY_CACHE_LIMIT) archiveKeyStringCache.clear()
  archiveKeyStringCache.set(file, key)
  return key
}

const archiveKeyCache = new WeakMap<SessionMeta, { file: string; key: string }>()

function archiveKeyOf(session: SessionMeta): string {
  const cached = archiveKeyCache.get(session)
  if (cached && cached.file === session.file) return cached.key
  const key = canonicalArchiveKey(session.file)
  archiveKeyCache.set(session, { file: session.file, key })
  return key
}

/**
 * Hide archived conversations (the default), show them alongside everything
 * else, or show only them. A session file is archived by path, not by project,
 * so the same rule covers registered and session-only projects.
 */
export function filterByArchive<Session extends SessionMeta>(
  sessions: readonly Session[],
  archived: ReadonlySet<string>,
  mode: SidebarArchiveFilter
): Session[] {
  if (mode === 'all') return sessions.slice()
  if (sessions.length === 0) return []
  if (archived.size === 0) return mode === 'archived' ? [] : sessions.slice()
  // Settings keeps the original spelling; compare canonicalised keys on both
  // sides so a backslash or drive-letter difference cannot hide an archive.
  const archivedKeys = new Set<string>()
  for (const entry of archived) archivedKeys.add(canonicalArchiveKey(entry))
  const wantArchived = mode === 'archived'
  return sessions.filter((session) => archivedKeys.has(archiveKeyOf(session)) === wantArchived)
}

/**
 * Sort projects and the conversations inside them. `manual` keeps the order
 * `collectProjects` produced from `settings.projectOrder`; `updated` puts the
 * most recently active project first and its newest conversation on top.
 */
export function sortByMode<
  Session extends SessionMeta,
  Project extends { lastOpenedAt: number; sessions: Session[] }
>(projects: readonly Project[], mode: SidebarSortBy): Project[] {
  if (mode === 'manual') return [...projects]
  const decorated = projects.map((project) => {
    const sessions = [...project.sessions].sort((a, b) =>
      (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0)
    )
    const cloned = { ...project, sessions } as Project
    return { project: cloned, latest: latestActivity(cloned) }
  })
  decorated.sort(
    (a, b) => b.latest - a.latest || a.project.sessions.length - b.project.sessions.length
  )
  return decorated.map((entry) => entry.project)
}

/**
 * Depth of each project in the workspace tree. A project nested under another
 * project's folder is one level deeper; unrelated folders stay at the root, so
 * the tree is derived from the paths the reader already has, not new metadata.
 */
export function projectDepths<Project extends { path: string }>(
  projects: readonly Project[]
): Map<string, number> {
  const keys = projects.map((project) => normalisePathKey(project.path))
  const depths = new Map<string, number>()
  const counts = new Map<string, number>()
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  for (const key of counts.keys()) {
    let depth = 0
    // Only prefixes ending at a separator can be parent projects.
    for (let i = key.indexOf('/', 1); i !== -1; i = key.indexOf('/', i + 1)) {
      depth += counts.get(key.slice(0, i)) ?? 0
    }
    depths.set(key, depth)
  }
  return depths
}

/** One flat list: every conversation in the order it was last touched. */
export function flatSessions<Session extends SessionMeta>(sessions: readonly Session[]): Session[] {
  return [...sessions].sort((a, b) =>
    (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0)
  )
}

/**
 * The rows a long column mounts.
 *
 * The flat list has no project fold, so it used to mount every conversation.
 * Each row subscribes to the store, and a library of thousands then did that
 * work for every conversation on every frame the transcript moved. The head
 * of the list is what fits on screen. A conversation the reader is in, or one
 * that is waiting for them, stays mounted even when it sits past that head,
 * in the same way a project list keeps the active chat above "Show more".
 */
export function windowSessions<Session>(
  sessions: readonly Session[],
  limit: number,
  keep: (session: Session) => boolean = () => false
): { rows: readonly Session[]; hidden: number } {
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : sessions.length
  if (sessions.length <= cap) return { rows: sessions, hidden: 0 }
  const extra: Session[] = []
  for (let index = cap; index < sessions.length; index += 1) {
    const session = sessions[index]
    if (keep(session)) extra.push(session)
  }
  const rows = extra.length === 0 ? sessions.slice(0, cap) : [...sessions.slice(0, cap), ...extra]
  return { rows, hidden: sessions.length - cap - extra.length }
}

/** Archived conversations from one project folder. */
export interface ArchivedProjectGroup<Session> {
  /** The project folder, normalised; '' for chats with no folder of their own. */
  key: string
  name: string
  sessions: Session[]
}

/**
 * Group archived conversations by the project they belong to.
 *
 * The flat list is one newest-first column with no project rows, which is what
 * makes it quick to scan — but an archived conversation is exactly the row whose
 * folder is not obvious from its surroundings, so those are grouped under their
 * project instead of sitting unlabelled in the column. Groups keep the caller's
 * project order (a reader who arranged their projects expects it to hold);
 * folders that order does not name, and chats with no folder at all, come last,
 * newest activity first, with the projectless chat group closing the list.
 */
export function groupArchivedByProject<Session extends SessionMeta>(
  sessions: readonly Session[],
  options: {
    /** Display name for a project folder; the folder's own name is the fallback. */
    projectName?: (path: string) => string | undefined
    /** Heading for archived chats that were never opened in a folder. */
    projectlessName: string
    /** Project order to honour, as the sidebar's project rows have it. */
    order?: readonly string[]
  }
): ArchivedProjectGroup<Session>[] {
  const orderRank = new Map<string, number>()
  for (const [index, path] of (options.order ?? []).entries()) {
    const key = normalisePathKey(path)
    if (!orderRank.has(key)) orderRank.set(key, index)
  }
  const groups = new Map<string, ArchivedProjectGroup<Session>>()
  const cwdKeyCache = new Map<string, string>()
  for (const session of sessions) {
    const finished = session.cwd
    let key = ''
    if (finished) {
      const cachedKey = cwdKeyCache.get(finished)
      if (cachedKey !== undefined) {
        key = cachedKey
      } else {
        key = normalisePathKey(finished)
        cwdKeyCache.set(finished, key)
      }
    }
    let group = groups.get(key)
    if (!group) {
      const named = finished ? options.projectName?.(finished) : undefined
      group = {
        key,
        name: key ? (named || basename(finished ?? '')) : options.projectlessName,
        sessions: []
      }
      groups.set(key, group)
    }
    group.sessions.push(session)
  }
  const decorated = [...groups.values()].map((group) => {
    group.sessions.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
    const newest = group.sessions[0] ? (group.sessions[0].updatedAt || group.sessions[0].createdAt || 0) : 0
    const rank = orderRank.get(group.key) ?? Number.POSITIVE_INFINITY
    return {
      group,
      newest,
      rank
    }
  })
  decorated.sort((left, right) => {
    // Chats with no folder are their own block and always close the list.
    if (left.group.key === '') return right.group.key === '' ? 0 : 1
    if (right.group.key === '') return -1
    if (left.rank !== right.rank) return left.rank - right.rank
    return right.newest - left.newest || left.group.name.localeCompare(right.group.name)
  })
  return decorated.map((entry) => entry.group)
}

export interface AttentionThreadLike {
  isStreaming: boolean
  notice?: 'error' | 'unread'
  uiRequest?: unknown
  uiRequests?: readonly unknown[]
  status: { cwd?: string }
}

/**
 * Compact signature of every non-idle conversation and its owning project.
 *
 * Uses `sessionByPath` (WeakMap-indexed on `sessions`) instead of rebuilding a
 * full `cwdByFile` map over all 6,000 sessions on every `threadsMetaVersion`
 * or `sessionNotices` change.
 */
export function buildAttentionSignature(
  sessions: readonly SessionMeta[],
  threads: Readonly<Record<string, AttentionThreadLike>>,
  workspacePath: string | undefined,
  sessionNotices: Readonly<Record<string, 'error' | 'unread'>>,
  archivedFiles: ReadonlySet<string>,
  projectlessRoot?: string
): string {
  // A projectless chat's folder is not a project, so it can carry no project
  // mark. Without this a live chat with no project painted one on a "chats"
  // folder the reader never made.
  const withoutProjectless = (value: string | undefined): string | undefined =>
    value && projectlessRoot && samePath(value, projectlessRoot) ? undefined : value
  const hasArchived = archivedFiles.size > 0
  const rows: string[] = []
  const seen = new Set<string>()
  for (const [key, thread] of Object.entries(threads)) {
    if (isSideSessionKey(key)) continue
    if (hasArchived && archivedFiles.has(archiveSessionKey(key))) continue
    const needsInput = Boolean(thread.uiRequest || thread.uiRequests?.length)
    const indicator = sessionIndicator({
      isStreaming: thread.isStreaming,
      notice: thread.notice,
      needsInput
    })
    if (indicator === 'idle') continue
    seen.add(key)
    const cwd = withoutProjectless(
      thread.status.cwd ||
        sessionByPath(sessions, key)?.cwd ||
        (key.startsWith('draft:') ? workspacePath : undefined)
    )
    const cwdKey = cwd ? normalisePathKey(cwd) : ''
    rows.push(`${key}\u0000${indicator}\u0000${cwdKey}`)
  }
  // A mark that outlived its thread (the app restarted before the reader
  // opened the conversation) still has to reach the row and its project.
  for (const [file, notice] of Object.entries(sessionNotices)) {
    if (seen.has(file)) continue
    if (isSideSessionKey(file)) continue
    if (hasArchived && archivedFiles.has(archiveSessionKey(file))) continue
    const cwd = withoutProjectless(sessionByPath(sessions, file)?.cwd)
    rows.push(`${file}\u0000${notice}\u0000${cwd ? normalisePathKey(cwd) : ''}`)
  }
  if (rows.length === 0) return ''
  rows.sort()
  return rows.join('\u0001')
}
