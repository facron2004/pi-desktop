import type { ProjectIconColor, SessionMeta, Workspace } from '@shared/types'
import { basename, normalisePathKey, samePath } from './path'

/** A project: a folder Pi can run in. */
export interface Project<Session extends SessionMeta = SessionMeta> {
  path: string
  name: string
  /** The settings id, when the project is registered. */
  id?: string
  /** True when the project is in the settings and can be removed from there. */
  registered: boolean
  lastOpenedAt: number
  /**
   * When the folder joined the list. A project known only from sessions has
   * none, so a reader falls back to its oldest conversation.
   */
  createdAt?: number
  sessions: Session[]
  folders?: string[]
  /** The project's own trust choice; absent follows the Settings default. */
  trust?: boolean
  /** Emoji the project wears instead of the folder icon. */
  icon?: string
  /** Tint of the project icon. */
  iconColor?: ProjectIconColor
}

/**
 * Every project the user can work in.
 *
 * A project is either registered in the settings, or known because it has
 * conversations on disk. The second kind shows up in the sidebar so that a
 * conversation can always be found, and it is registered the first time it
 * is opened. A path in `hiddenPaths` is one the user already removed: its
 * conversations must not bring the row back. Registering the folder again
 * wins over that list.
 *
 * Paths are canonicalised by `normalisePathKey` so case, slashes or trailing
 * slashes never cause duplicate entries.
 */
export function collectProjects<Session extends SessionMeta>(
  workspaces: Workspace[],
  sessions: Session[],
  hiddenPaths: readonly string[] = [],
  projectOrder: readonly string[] = []
): Project<Session>[] {
  const hidden = new Set(hiddenPaths.map((path) => normalisePathKey(path)))
  const map = new Map<string, Project<Session>>()

  for (const item of workspaces) {
    if (!item?.path) continue
    const key = normalisePathKey(item.path)
    const customName = item.name?.trim()
    const existing = map.get(key)
    if (existing) {
      existing.registered = true
      existing.id = item.id || existing.id
      existing.lastOpenedAt = Math.max(existing.lastOpenedAt, item.lastOpenedAt || 0)
      if (item.createdAt) existing.createdAt = Math.min(existing.createdAt ?? item.createdAt, item.createdAt)
      if (customName && (!existing.name || existing.name === 'Unknown project')) {
        existing.name = customName
      }
      if (item.folders && item.folders.length > 0) {
        existing.folders = [...item.folders]
      }
      if (item.icon) existing.icon = item.icon
      if (item.iconColor) existing.iconColor = item.iconColor
      if (typeof item.trust === 'boolean') existing.trust = item.trust
    } else {
      map.set(key, {
        path: item.path,
        name: customName || basename(item.path) || 'Unknown project',
        id: item.id,
        registered: true,
        lastOpenedAt: item.lastOpenedAt || 0,
        createdAt: item.createdAt,
        sessions: [],
        folders: item.folders && item.folders.length > 0 ? [...item.folders] : [item.path],
        ...(typeof item.trust === 'boolean' ? { trust: item.trust } : {}),
        icon: item.icon,
        iconColor: item.iconColor
      })
    }
  }

  // Secondary folders of a multi-folder project belong to that parent project
  // unless another registered project owns the folder as its primary path.
  const folderMap = new Map<string, Project<Session>>()
  for (const [primaryKey, project] of map) {
    folderMap.set(primaryKey, project)
  }
  for (const project of map.values()) {
    for (const folder of project.folders ?? []) {
      const folderKey = normalisePathKey(folder)
      if (folderKey && !folderMap.has(folderKey)) {
        folderMap.set(folderKey, project)
      }
    }
  }

  const cwdKeys = new Map<string, string>()
  const cwdKeyOf = (cwd: string): string => {
    let key = cwdKeys.get(cwd)
    if (key === undefined) {
      key = normalisePathKey(cwd)
      cwdKeys.set(cwd, key)
    }
    return key
  }

  for (const session of sessions) {
    if (!session?.cwd) continue
    const key = cwdKeyOf(session.cwd)
    let project = map.get(key) ?? folderMap.get(key)
    if (!project) {
      if (hidden.has(key)) continue
      project = {
        path: session.cwd,
        name: basename(session.cwd) || 'Unknown project',
        registered: false,
        lastOpenedAt: 0,
        sessions: [],
        folders: [session.cwd]
      }
      map.set(key, project)
      folderMap.set(key, project)
    }
    project.sessions.push(session)
  }

  // A folder that was never registered has no start date of its own; its
  // oldest conversation is the honest stand-in, and better than an empty row.
  for (const project of map.values()) {
    if (project.createdAt) continue
    let earliest = 0
    for (const session of project.sessions) {
      const at = session.createdAt || session.updatedAt
      if (at && (!earliest || at < earliest)) earliest = at
    }
    if (earliest) project.createdAt = earliest
  }

  // `projectOrder` includes projects that are known only from sessions, so a
  // folder keeps its row when it is registered later. A folder the reader has
  // just *added* is placed first by `addWorkspace`; whatever is left here was
  // only ever discovered from someone else's session, so it joins at the end
  // instead of jumping above rows the reader arranged.
  const ordered: Project<Session>[] = []
  const placed = new Set<string>()
  for (const item of projectOrder) {
    const key = normalisePathKey(item)
    const project = map.get(key)
    if (!project || placed.has(key)) continue
    placed.add(key)
    ordered.push(project)
  }
  for (const [key, project] of map) {
    if (!placed.has(key)) ordered.push(project)
  }
  return ordered
}

/**
 * Keep the order `collectProjects` returned.
 *
 * `collectProjects` already applies `settings.projectOrder`, which includes
 * session-only projects; `activePath` is unused on purpose — the open project
 * is marked, not moved.
 */
export function sortProjects<Session extends SessionMeta>(
  projects: Project<Session>[],
  activePath?: string
): Project<Session>[] {
  void activePath
  return [...projects]
}

/**
 * Migrate a project's sidebar order entry in place when its primary folder
 * changes, deduplicating if the promoted folder already appeared elsewhere.
 */
export function migrateProjectOrder(
  order: readonly string[],
  oldPath: string,
  newPath: string
): string[] {
  if (samePath(oldPath, newPath)) return [...order]
  if (!order.some((item) => samePath(item, oldPath))) return [...order]
  const next: string[] = []
  let replaced = false
  for (const item of order) {
    if (samePath(item, oldPath)) {
      if (!replaced) {
        next.push(newPath)
        replaced = true
      }
      continue
    }
    if (samePath(item, newPath)) continue
    next.push(item)
  }
  return next
}

/** Lightweight project identity without per-session array allocations (for Launcher). */
export interface ProjectDescriptor {
  path: string
  name: string
}

const sessionCwdsCache = new WeakMap<readonly SessionMeta[], ReadonlyMap<string, string>>()

/** Unique canonical project folders present in `sessions`, cached per array identity. */
export function sessionCwdMap(sessions: readonly SessionMeta[]): ReadonlyMap<string, string> {
  const cached = sessionCwdsCache.get(sessions)
  if (cached) return cached
  const map = new Map<string, string>()
  const rawSeen = new Set<string>()
  for (const session of sessions) {
    const cwd = session?.cwd
    if (!cwd || rawSeen.has(cwd)) continue
    rawSeen.add(cwd)
    const key = normalisePathKey(cwd)
    if (key && !map.has(key)) map.set(key, cwd)
  }
  sessionCwdsCache.set(sessions, map)
  return map
}

/**
 * Project names and paths in `collectProjects` order without copying all
 * session rows into project arrays. Used by the command launcher.
 */
export function collectProjectDescriptors(
  workspaces: readonly Workspace[],
  sessions: readonly SessionMeta[],
  hiddenPaths: readonly string[] = [],
  projectOrder: readonly string[] = []
): ProjectDescriptor[] {
  const hidden = new Set(hiddenPaths.map((path) => normalisePathKey(path)))
  const map = new Map<string, ProjectDescriptor & { folders: string[] }>()

  for (const item of workspaces) {
    if (!item?.path) continue
    const key = normalisePathKey(item.path)
    const customName = item.name?.trim()
    const existing = map.get(key)
    if (existing) {
      if (customName && (!existing.name || existing.name === 'Unknown project')) {
        existing.name = customName
      }
      if (item.folders && item.folders.length > 0) {
        existing.folders = [...item.folders]
      }
    } else {
      map.set(key, {
        path: item.path,
        name: customName || basename(item.path) || 'Unknown project',
        folders: item.folders && item.folders.length > 0 ? [...item.folders] : [item.path]
      })
    }
  }

  const folderKeys = new Set<string>(map.keys())
  for (const project of map.values()) {
    for (const folder of project.folders) {
      const folderKey = normalisePathKey(folder)
      if (folderKey) folderKeys.add(folderKey)
    }
  }

  for (const [key, cwd] of sessionCwdMap(sessions)) {
    if (map.has(key) || folderKeys.has(key) || hidden.has(key)) continue
    map.set(key, {
      path: cwd,
      name: basename(cwd) || 'Unknown project',
      folders: [cwd]
    })
    folderKeys.add(key)
  }

  const ordered: ProjectDescriptor[] = []
  const placed = new Set<string>()
  for (const item of projectOrder) {
    const key = normalisePathKey(item)
    const project = map.get(key)
    if (!project || placed.has(key)) continue
    placed.add(key)
    ordered.push({ path: project.path, name: project.name })
  }
  for (const [key, project] of map) {
    if (!placed.has(key)) ordered.push({ path: project.path, name: project.name })
  }
  return ordered
}

/**
 * Overlay a small set of live (in-memory/draft) sessions onto a precomputed
 * disk project list without re-collecting all disk sessions.
 */
export function overlayProjectsWithLiveSessions<Session extends SessionMeta>(
  baseProjects: readonly Project<Session>[],
  liveSessions: readonly Session[],
  hiddenPaths: readonly string[] = [],
  projectOrder: readonly string[] = []
): Project<Session>[] {
  if (liveSessions.length === 0) return baseProjects as Project<Session>[]

  const hidden = hiddenPaths.length > 0 ? new Set(hiddenPaths.map((path) => normalisePathKey(path))) : null
  const primaryKeys: string[] = new Array(baseProjects.length)
  const folderToPrimary = new Map<string, string>()

  for (let index = 0; index < baseProjects.length; index += 1) {
    const primaryKey = normalisePathKey(baseProjects[index].path)
    primaryKeys[index] = primaryKey
    folderToPrimary.set(primaryKey, primaryKey)
  }
  for (let index = 0; index < baseProjects.length; index += 1) {
    const folders = baseProjects[index].folders
    if (!folders || folders.length <= 1) continue
    const primaryKey = primaryKeys[index]
    for (const folder of folders) {
      const folderKey = normalisePathKey(folder)
      if (folderKey && !folderToPrimary.has(folderKey)) {
        folderToPrimary.set(folderKey, primaryKey)
      }
    }
  }

  const extraByPrimary = new Map<string, Session[]>()
  const addedProjects = new Map<string, Project<Session>>()

  for (const session of liveSessions) {
    if (!session?.cwd) continue
    const key = normalisePathKey(session.cwd)
    const existingPrimary = folderToPrimary.get(key)
    if (existingPrimary !== undefined) {
      let list = extraByPrimary.get(existingPrimary)
      if (!list) {
        list = []
        extraByPrimary.set(existingPrimary, list)
      }
      list.push(session)
      continue
    }
    if (hidden?.has(key)) continue
    let added = addedProjects.get(key)
    if (!added) {
      added = {
        path: session.cwd,
        name: basename(session.cwd) || 'Unknown project',
        registered: false,
        lastOpenedAt: 0,
        sessions: [],
        folders: [session.cwd]
      }
      addedProjects.set(key, added)
    }
    added.sessions.push(session)
  }

  if (extraByPrimary.size === 0 && addedProjects.size === 0) {
    return baseProjects as Project<Session>[]
  }

  if (addedProjects.size === 0) {
    return baseProjects.map((project, index) => {
      const extra = extraByPrimary.get(primaryKeys[index])
      if (!extra) return project
      const mergedSessions = [...extra, ...project.sessions]
      let createdAt = project.createdAt
      if (!project.registered) {
        for (const session of extra) {
          const at = session.createdAt || session.updatedAt
          if (at && (!createdAt || at < createdAt)) createdAt = at
        }
      }
      return {
        ...project,
        sessions: mergedSessions,
        ...(createdAt !== undefined ? { createdAt } : {})
      }
    })
  }

  const map = new Map<string, Project<Session>>()
  for (let index = 0; index < baseProjects.length; index += 1) {
    const project = baseProjects[index]
    const primaryKey = primaryKeys[index]
    const extra = extraByPrimary.get(primaryKey)
    if (!extra) {
      map.set(primaryKey, project)
      continue
    }
    const mergedSessions = [...extra, ...project.sessions]
    let createdAt = project.createdAt
    if (!project.registered) {
      for (const session of extra) {
        const at = session.createdAt || session.updatedAt
        if (at && (!createdAt || at < createdAt)) createdAt = at
      }
    }
    map.set(primaryKey, {
      ...project,
      sessions: mergedSessions,
      ...(createdAt !== undefined ? { createdAt } : {})
    })
  }

  for (const [key, added] of addedProjects) {
    let earliest = 0
    for (const session of added.sessions) {
      const at = session.createdAt || session.updatedAt
      if (at && (!earliest || at < earliest)) earliest = at
    }
    if (earliest) added.createdAt = earliest
    map.set(key, added)
  }

  const ordered: Project<Session>[] = []
  const placed = new Set<string>()
  for (const item of projectOrder) {
    const key = normalisePathKey(item)
    const project = map.get(key)
    if (!project || placed.has(key)) continue
    placed.add(key)
    ordered.push(project)
  }
  for (const [key, project] of map) {
    if (!placed.has(key)) ordered.push(project)
  }
  return ordered
}
