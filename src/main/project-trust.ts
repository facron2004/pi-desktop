import { realpathSync } from 'node:fs'
import path from 'node:path'
import type { AppSettings, Workspace } from '@shared/types'
import { folderKey } from './folder-key'
import { isBlockedWindowsExternalPath } from './workspace-files'

/**
 * Resolve symlinks/junctions (and Windows `subst` drives via `realpathSync.native`)
 * before comparing folder keys, while refusing to touch UNC/device paths.
 */
function canonicalFolderKey(value: string): string {
  const trimmed = value.trim()
  if (!trimmed || /^(?:\\\\|\/\/)/.test(trimmed)) return folderKey(value)
  if (process.platform === 'win32' && isBlockedWindowsExternalPath(path.resolve(trimmed))) {
    return folderKey(value)
  }
  try {
    const resolveReal = realpathSync.native ?? realpathSync
    return folderKey(resolveReal(trimmed))
  } catch {
    return folderKey(value)
  }
}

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
  const lexicalPrimary = workspaces.find(
    (workspace) => Boolean(workspace.path && workspace.path.trim()) && folderKey(workspace.path) === wanted
  )
  if (lexicalPrimary) return lexicalPrimary

  // Match symlink/junction-resolved paths (`resolveRuntimeCwd` passes `realpath`
  // while settings may store the link spelling, or vice versa). Primary claims
  // still outrank secondary claims across realpath aliases.
  const realWanted = canonicalFolderKey(cwd)
  const realPrimary = workspaces.find(
    (workspace) =>
      Boolean(workspace.path && workspace.path.trim()) && canonicalFolderKey(workspace.path) === realWanted
  )
  if (realPrimary) return realPrimary

  const lexicalSecondary = workspaces.find((workspace) => {
    const folders = workspace.folders ?? []
    return folders.some(
      (folder) => typeof folder === 'string' && Boolean(folder.trim()) && folderKey(folder) === wanted
    )
  })
  if (lexicalSecondary) return lexicalSecondary

  return workspaces.find((workspace) => {
    const folders = workspace.folders ?? []
    return folders.some(
      (folder) => typeof folder === 'string' && Boolean(folder.trim()) && canonicalFolderKey(folder) === realWanted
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
