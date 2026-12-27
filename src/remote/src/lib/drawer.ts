/**
 * The conversation drawer's projection: projects, and the conversations under
 * them, in the desktop sidebar's order.
 *
 * The phone holds the library `/api/home` answered — a page per project, and a
 * project the answer cut at its cap is read in full when the drawer opens or
 * searches it — so the drawer is a projection of that state, never a second
 * read per keystroke. The rules:
 *
 * - a project always keeps the order the desktop sent (`projectOrder`), because
 *   that is the order the reader arranged;
 * - a project's conversations are newest first, the way the home rows were;
 * - a query narrows the list locally: a project whose own name matches keeps
 *   all of its conversations, a project that only has matching conversations
 *   keeps those, and a project with neither is not drawn at all.
 *
 * `composeTarget` and `defaultExpandedProjects` are the other two decisions the
 * drawer and the home composer share, kept here so both are testable without a
 * DOM.
 */
import type { RemoteActivityRun, RemoteSession, RemoteWorkspace } from '@shared/types'

export interface DrawerProject {
  workspace: RemoteWorkspace
  sessions: RemoteSession[]
}

function sessionMatches(session: RemoteSession, needle: string): boolean {
  return (
    (session.name ?? '').toLowerCase().includes(needle) ||
    (session.preview ?? '').toLowerCase().includes(needle) ||
    (session.model ?? '').toLowerCase().includes(needle)
  )
}

const sortedSessionsCache = new WeakMap<RemoteSession[], RemoteSession[]>()

function sortedSessionsOf(list: RemoteSession[] | undefined): RemoteSession[] {
  if (!list || list.length === 0) return []
  const cached = sortedSessionsCache.get(list)
  if (cached) return cached
  const sorted = [...list].sort((left, right) => right.updatedAt - left.updatedAt)
  sortedSessionsCache.set(list, sorted)
  return sorted
}

export function drawerProjects(
  workspaces: RemoteWorkspace[],
  sessions: Record<string, RemoteSession[]>,
  query = ''
): DrawerProject[] {
  const needle = query.trim().toLowerCase()
  const projects: DrawerProject[] = []
  for (const workspace of workspaces) {
    const rows = sortedSessionsOf(sessions[workspace.id])
    if (!needle) {
      projects.push({ workspace, sessions: rows })
      continue
    }
    if (workspace.name.toLowerCase().includes(needle)) {
      projects.push({ workspace, sessions: rows })
      continue
    }
    const matched = rows.filter((session) => sessionMatches(session, needle))
    if (matched.length > 0) projects.push({ workspace, sessions: matched })
  }
  return projects
}

/**
 * The project a new conversation starts in.
 *
 * The reader's remembered choice when it still exists, otherwise the first
 * project — never a guess that writes the fallback back into the preference, so
 * a project that reappears later is the one the composer returns to.
 */
export function composeTarget(
  workspaces: RemoteWorkspace[],
  preferredId: string
): RemoteWorkspace | undefined {
  if (workspaces.length === 0) return undefined
  return workspaces.find((workspace) => workspace.id === preferredId) ?? workspaces[0]
}

/**
 * The projects a freshly opened drawer shows unfolded.
 *
 * Work in progress is the reason a reader opens the drawer, so every project
 * with a run is open, and the composer's own project is open because it is the
 * one the reader is starting in. Everything else stays folded: a library of
 * twenty projects should not be a wall of conversations.
 */
export function defaultExpandedProjects(
  runs: RemoteActivityRun[],
  targetId: string
): string[] {
  const open = new Set<string>()
  for (const run of runs) open.add(run.workspaceId)
  if (targetId) open.add(targetId)
  return [...open]
}
