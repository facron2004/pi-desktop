import path from 'node:path'

/**
 * One spelling for a folder, so two names for the same directory compare equal.
 *
 * Settings has kept this rule since projects were added (a trailing separator
 * and the drive letter's case were enough to list a folder twice). The trust
 * lookup needs the same rule: it has to answer for the folder a Pi process will
 * run in, and a project registered as `C:\Work` must still match a session cwd
 * of `c:/work`.
 */
export function folderKey(value: string): string {
  const resolved = path.resolve(value).replace(/[/\\]+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}
