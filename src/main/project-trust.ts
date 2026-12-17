import type { AppSettings, Workspace } from '@shared/types'
import { folderKey } from './folder-key'

/**
 * The project-trust choice for one folder.
 *
 * Pi's `--approve` / `--no-approve` decides whether project-local extensions and
 * settings (`<project>/.pi/...`) are loaded, and it is a decision about **one
 * working directory**. The app used to keep a single choice in Settings, so
 * trusting one project trusted every project. A workspace may now carry its own
 * `trust`, written by the New/Edit project dialog; absent means the reader has
 * not answered for that project and the Settings default applies.
 *
 * A folder that matches no project (a projectless chat, a session opened from an
 * external folder) follows the default too: the reader never chose a project for
 * it, so there is nothing narrower to honour.
 */
export function workspaceForCwd(
  workspaces: readonly Workspace[],
  cwd: string | undefined
): Workspace | undefined {
  if (!cwd || !cwd.trim()) return undefined
  const wanted = folderKey(cwd)
  // A folder is normally claimed once. A settings file that names it twice —
  // one project's primary folder, another project's secondary one — must answer
  // with the same project every time, so the primary claim is the owner; array
  // order would otherwise decide, and `dedupeWorkspaces` keeps a duplicate's
  // original position.
  const primary = workspaces.find(
    (workspace) => Boolean(workspace.path && workspace.path.trim()) && folderKey(workspace.path) === wanted
  )
  if (primary) return primary
  return workspaces.find((workspace) => {
    const folders = workspace.folders ?? []
    return folders.some(
      (folder) => typeof folder === 'string' && Boolean(folder.trim()) && folderKey(folder) === wanted
    )
  })
}

export function effectiveTrust(
  settings: Pick<AppSettings, 'workspaces' | 'trustProject'>,
  cwd: string | undefined
): boolean {
  const workspace = workspaceForCwd(settings.workspaces, cwd)
  if (workspace && typeof workspace.trust === 'boolean') return workspace.trust
  return settings.trustProject === true
}
