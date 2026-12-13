import { constants, type BigIntStats } from 'node:fs'
import { open, realpath, stat, type FileHandle } from 'node:fs/promises'
import path from 'node:path'

interface OpenedFile {
  target: string
  handle: FileHandle
  /** Initial snapshot for a bounded read that rechecks the same handle afterwards. */
  stats: BigIntStats
}

const READ_FILE_FLAGS = constants.O_NONBLOCK === undefined
  ? 'r'
  : constants.O_RDONLY | constants.O_NONBLOCK

export function isPathWithin(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return relative === '' || (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  )
}

/** Resolve both workspace and target while rejecting lexical and symlink escapes. */
export async function resolveWorkspaceLocation(
  root: string,
  file: string,
  preResolvedRoot?: string
): Promise<{ root: string; target: string } | null> {
  if (!root || typeof file !== 'string') return null
  const lexicalRoot = path.resolve(root)
  const lexicalTarget = path.resolve(lexicalRoot, file)
  if (!isPathWithin(lexicalRoot, lexicalTarget)) return null
  try {
    const [realRoot, realTarget] = preResolvedRoot
      ? [preResolvedRoot, await realpath(lexicalTarget)]
      : await Promise.all([realpath(lexicalRoot), realpath(lexicalTarget)])
    return isPathWithin(realRoot, realTarget) ? { root: realRoot, target: realTarget } : null
  } catch {
    return null
  }
}

/** Resolve a workspace path and reject links whose real target escapes it. */
export async function resolveWorkspacePath(root: string, file: string): Promise<string | null> {
  return (await resolveWorkspaceLocation(root, file))?.target ?? null
}

/**
 * A Windows device name is not a file, wherever a drive path puts it: opening
 * `C:\anything\CON` opens the console, and a read from it can block the main
 * process. `COM1.txt` is the same device as `COM1`.
 */
const WINDOWS_DEVICE_NAME = /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9]|LPT[1-9])$/i

/**
 * Open a file the reader named by its own absolute path, outside every
 * registered project.
 *
 * Pi writes extensions under the user's home and helper files under the app's
 * data folder, and a conversation's file link may point at one of them; the
 * reader asked to see that file, so the workspace gate — which is about what a
 * *project* contains — has nothing to say about it. The read is still the same
 * bounded read from the opened handle, and nothing here executes the file.
 *
 * The refusals are the devices: a Windows device name (`CON`, `NUL`, `COM1` …)
 * is not a file, and a UNC path is a network share whose open can hang the main
 * process. Only a drive-letter path is read there.
 */
export async function openExternalFile(
  file: string
): Promise<OpenedFile | null> {
  if (typeof file !== 'string' || !file || !path.isAbsolute(file)) return null
  const target = path.resolve(file)
  if (process.platform === 'win32') {
    if (!/^[a-zA-Z]:[\\/]/.test(target)) return null
    const name = path.win32.basename(target).split('.')[0].trim()
    if (WINDOWS_DEVICE_NAME.test(name)) return null
  }

  let handle: FileHandle | undefined
  try {
    handle = await open(target, READ_FILE_FLAGS)
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile()) return null
    const result = { target, handle, stats: opened }
    handle = undefined
    return result
  } catch {
    return null
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

/** Open a contained workspace file and reject hard links that cannot be confined. */
export async function openWorkspaceFile(
  root: string,
  file: string,
  preResolvedRoot?: string
): Promise<OpenedFile | null> {
  const location = await resolveWorkspaceLocation(root, file, preResolvedRoot)
  if (!location) return null

  let handle: FileHandle | undefined
  try {
    handle = await open(location.target, READ_FILE_FLAGS)
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || opened.nlink > 1n) return null

    const current = await resolveWorkspaceLocation(root, file, location.root)
    if (!current || current.root !== location.root || current.target !== location.target) return null
    const named = await stat(current.target, { bigint: true })
    if (opened.dev !== named.dev || opened.ino !== named.ino || named.nlink > 1n) return null

    const result = { target: location.target, handle, stats: opened }
    handle = undefined
    return result
  } catch {
    return null
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}
