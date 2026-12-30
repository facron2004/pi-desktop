import { constants, realpathSync, type BigIntStats } from 'node:fs'
import { open, realpath, stat, type FileHandle } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export interface OpenedFile {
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
const WINDOWS_DEVICE_NAME = /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9]|LPT[0-9])$/i

/**
 * The plain path a link's target spells.
 *
 * `readlink` reports a junction's target in the `\\?\` namespace
 * (`\\?\E:\dir`) and a UNC one in `\\?\UNC\server\share` form. The shape
 * guard compares real paths, so the namespace prefix is dropped first — an
 * unstripped `\\?\UNC\…` would not even look like a share to it.
 */
export function withoutWindowsNamespacePrefix(value: string): string {
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`
  if (value.startsWith('\\\\?\\')) return value.slice(4)
  if (value.startsWith('\\??\\')) return value.slice(4)
  return value
}

/**
 * Is this a Windows path shape that must not reach the filesystem at all?
 *
 * A device name, an alternate data stream and a UNC share are not files a
 * reader can see, and resolving or opening one can block the main process (a
 * share that never answers) or reach a device. The shape is judged before any
 * `stat`/`realpath`, not after one has already run.
 */
export function isBlockedWindowsExternalPath(candidate: string): boolean {
  if (!/^[a-zA-Z]:[\\/]/.test(candidate)) return true
  if (candidate.slice(2).includes(':')) return true
  const segments = candidate.slice(3).split(/[\\/]+/)
  for (const segment of segments) {
    if (!segment) continue
    const stem = segment.split('.')[0].trim()
    if (WINDOWS_DEVICE_NAME.test(stem)) return true
  }
  return false
}

/**
 * The files whose bytes are credentials, never something the viewer shows.
 *
 * `auth.json` holds provider keys, `models.json` and its desktop sidecar hold
 * provider endpoints and keys, and `mcp.json` holds MCP server commands with
 * their environment (which carries keys); `im-channels.json` and
 * `remote-access.json` hold bot and pairing secrets. The agent folders are
 * Pi's default under the user's home and the one `PI_CODING_AGENT_DIR` names,
 * normalized the way Pi normalizes it (`normalizeAgentDirectory`); the app's
 * own folder is handed in by the main process, which is the one that can ask
 * Electron where it is.
 */
const DENIED_AGENT_FILES = ['auth.json', 'models.json', 'models.desktop.json', 'mcp.json']
const DENIED_APP_FILES = ['im-channels.json', 'remote-access.json']

/**
 * A store's whole name family: the exact names above and the copies the app
 * itself writes beside one — `auth.json.<uuid>.tmp` while a provider store is
 * saved, `im-channels.json.corrupt-<stamp>` when an unreadable file is set
 * aside. Those copies carry the same secrets and are different files, so the
 * identity check cannot see them; the folder and the name are what say so.
 */
const AGENT_STORE_NAME = /^(?:auth|models|models\.desktop|mcp)\.json(?:\..+)?$/i
const APP_STORE_NAME = /^(?:im-channels|remote-access)\.json(?:\..+)?$/i
const ANY_STORE_NAME = /^(?:auth|models|models\.desktop|mcp|im-channels|remote-access)\.json(?:\..+)?$/i

/** A folder spelling to compare by, with the same case rule as `workspacePathKey`. */
function pathKey(target: string): string {
  const resolved = path.resolve(target).replace(/[/\\]+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Git Bash, MSYS, Cygwin and WSL drive paths, read as Pi's `normalizeWindowsShellPath` reads them. */
function normalizeWindowsShellPath(candidate: string): string {
  if (!candidate.startsWith('/') || candidate.startsWith('//') || candidate.includes('\\')) return candidate
  const match = candidate.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i)
  if (!match) return candidate
  const suffix = match[2]?.replaceAll('/', '\\')
  return `${match[1].toUpperCase()}:\\${suffix ?? ''}`
}

/** The spaces Pi's `normalizePath` rewrites before a tool opens a path. */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g

/**
 * The path the file viewer (and any other read of a path the conversation
 * named) should use for the string Pi reported.
 *
 * Pi's tools normalize a path before resolving it (`normalizePath` /
 * `resolveToCwd` in the agent), and the app must read what Pi wrote:
 *
 * - a leading `@` is the file-reference marker and is dropped;
 * - `~` and `~/…` name the home folder, and a `file://` URL is its path;
 * - unicode spaces are read as plain spaces (Pi rewrites them before opening);
 * - on Windows a Git Bash/MSYS/Cygwin/WSL spelling (`/e/tmp/x`, `/mnt/e/x`)
 *   names `E:\tmp\x`, and a rooted path with no drive (`/tmp/x`) was resolved
 *   by Pi against the session's own folder, so it names
 *   `<project drive>:\tmp\x`. Reading it through the app process's launch
 *   folder instead only works while the app happens to start on that drive,
 *   which is how a file the agent just wrote would report "could not be read".
 *
 * A relative path is left alone: it is not a file the reader named, and the
 * workspace door already resolves it against the project.
 */
export function normalizeViewerPath(file: string, workspaceRoot: string): string | null {
  if (typeof file !== 'string') return null
  let candidate = file.replace(UNICODE_SPACES, ' ')
  if (candidate.startsWith('@')) candidate = candidate.slice(1)
  if (candidate.trim() === '') return null
  const home = os.homedir()
  if (candidate === '~') {
    candidate = home
  } else if (candidate.startsWith('~/') || (process.platform === 'win32' && candidate.startsWith('~\\'))) {
    candidate = path.join(home, candidate.slice(2))
  }
  if (/^file:\/\//.test(candidate)) {
    try {
      candidate = fileURLToPath(candidate)
    } catch {
      return null
    }
  }
  if (process.platform !== 'win32') return candidate
  const shellPath = normalizeWindowsShellPath(candidate)
  // Rooted without a drive (and not a UNC share): resolve against the folder
  // Pi ran in, the project the conversation belongs to.
  if (/^[\\/](?![\\/])/.test(shellPath) && !/^[a-zA-Z]:/.test(shellPath)) {
    return path.resolve(workspaceRoot || process.cwd(), shellPath)
  }
  return shellPath
}

/**
 * The absolute folder a configured agent directory names.
 *
 * `PI_CODING_AGENT_DIR` is resolved by Pi through its own `normalizePath`
 * (`getAgentDir` → `expandTildePath`): `~` is the home folder, a Git Bash or
 * WSL drive path is a Windows path, and a `file://` URL is a path. This
 * mirrors those shapes locally rather than importing the agent bundle into
 * the main process. A relative value is the shape a static list cannot cover
 * — Pi resolves it against each conversation's working folder — so it comes
 * back `null`, and `isDeniedStorePath` matches its path suffix instead.
 */
export function normalizeAgentDirectory(value: string): string | null {
  let candidate = value
  if (process.platform === 'win32') candidate = normalizeWindowsShellPath(candidate)
  if (candidate === '~') {
    candidate = os.homedir()
  } else if (candidate.startsWith('~/') || (process.platform === 'win32' && candidate.startsWith('~\\'))) {
    candidate = path.join(os.homedir(), candidate.slice(2))
  }
  if (/^file:\/\//.test(candidate)) {
    try {
      candidate = fileURLToPath(candidate)
    } catch {
      return null
    }
  }
  return path.isAbsolute(candidate) ? path.resolve(candidate) : null
}

function configuredAgentDirectory(): string | null {
  const configured = process.env.PI_CODING_AGENT_DIR
  return configured ? normalizeAgentDirectory(configured) : null
}

/** The agent folders Pi reads: its default and an absolute configured one. */
function agentDirectories(): string[] {
  const directories = [path.resolve(os.homedir(), '.pi', 'agent')]
  const configured = configuredAgentDirectory()
  if (configured) directories.push(configured)
  return directories
}

/**
 * The folder segments a relative `PI_CODING_AGENT_DIR` names.
 *
 * Pi joins the value onto its process's working folder, which here is a
 * conversation's project — unknown to a static list. Whatever that folder is,
 * the store sits under `<…>/<value>/`, so any path ending in those segments is
 * treated as the store. A value carrying `.`/`..` cannot be judged that way
 * and is left unmatched rather than guessed.
 */
function relativeAgentDirectorySegments(): string[] | null {
  const configured = process.env.PI_CODING_AGENT_DIR
  if (!configured || configuredAgentDirectory()) return null
  const segments = configured.split(/[\\/]+/).filter(Boolean)
  return segments.length > 0 && segments.every((segment) => segment !== '.' && segment !== '..')
    ? segments
    : null
}

function samePathName(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/** Does this folder end with the folder segments of a relative agent directory? */
function endsWithFolderSegments(directory: string, segments: readonly string[]): boolean {
  const parts = path.resolve(directory).split(path.sep)
  if (parts.length < segments.length) return false
  const offset = parts.length - segments.length
  return segments.every((segment, index) => samePathName(parts[offset + index], segment))
}

interface DeniedStoreDirectory {
  dir: string
  key: string
  name: RegExp
}

function deniedStoreDirectories(extraDeniedFiles: readonly string[]): DeniedStoreDirectory[] {
  const directories: DeniedStoreDirectory[] = []
  const seen = new Set<string>()
  const add = (dir: string, name: RegExp): void => {
    if (!dir) return
    const key = pathKey(dir)
    const id = `${key}\u0000${name.source}`
    if (seen.has(id)) return
    seen.add(id)
    directories.push({ dir: path.resolve(dir), key, name })
  }
  for (const dir of agentDirectories()) add(dir, AGENT_STORE_NAME)
  const configuredUserData = process.env.PI_DESKTOP_USER_DATA?.trim()
  if (configuredUserData) add(path.resolve(configuredUserData), APP_STORE_NAME)
  // The production app folder reaches this list through the main process,
  // which names the stores it can ask Electron for; their parent is the folder.
  for (const file of extraDeniedFiles) {
    if (file) add(path.dirname(path.resolve(file)), APP_STORE_NAME)
  }
  return directories
}

function defaultDeniedExternalFiles(): string[] {
  const denied = new Set<string>()
  for (const dir of agentDirectories()) {
    for (const name of DENIED_AGENT_FILES) denied.add(path.resolve(dir, name))
  }
  const configuredUserData = process.env.PI_DESKTOP_USER_DATA?.trim()
  if (configuredUserData) {
    const userData = path.resolve(configuredUserData)
    for (const name of DENIED_APP_FILES) denied.add(path.join(userData, name))
  }
  return [...denied]
}

/**
 * Does this resolved path name a credential store?
 *
 * The exact stores are only half of it: the app writes its own copies of
 * `im-channels.json` and `auth.json` under a temporary or quarantine name
 * beside the original, and those carry the same bytes. The rule is therefore
 * the folder plus the name's family, not one spelling. Pass a path that has
 * been `realpath`ed, so a link cannot borrow a harmless name.
 */
export function isDeniedStorePath(target: string, extraDeniedFiles: readonly string[] = []): boolean {
  if (!path.isAbsolute(target)) return false
  const name = path.basename(target)
  if (!ANY_STORE_NAME.test(name)) return false
  const directory = path.dirname(target)
  const directoryKeys = new Set<string>([pathKey(directory)])
  try {
    directoryKeys.add(pathKey((realpathSync.native ?? realpathSync)(directory)))
  } catch {
    /* a missing parent directory simply has no realpath alias */
  }
  const realDirCache = new Map<string, string | null>()
  const realDirectoryKey = (dir: string): string | null => {
    if (realDirCache.has(dir)) return realDirCache.get(dir) ?? null
    try {
      const key = pathKey((realpathSync.native ?? realpathSync)(dir))
      realDirCache.set(dir, key)
      return key
    } catch {
      realDirCache.set(dir, null)
      return null
    }
  }
  for (const entry of deniedStoreDirectories(extraDeniedFiles)) {
    if (!entry.name.test(name)) continue
    if (directoryKeys.has(entry.key)) return true
    const realKey = realDirectoryKey(entry.dir)
    if (realKey && directoryKeys.has(realKey)) return true
  }
  const relative = relativeAgentDirectorySegments()
  if (relative && AGENT_STORE_NAME.test(name)) {
    for (const key of directoryKeys) {
      if (endsWithFolderSegments(key, relative)) return true
    }
  }
  return false
}

async function isDeniedStorePathAsync(
  target: string,
  extraDeniedFiles: readonly string[] = []
): Promise<boolean> {
  if (!path.isAbsolute(target)) return false
  const name = path.basename(target)
  if (!ANY_STORE_NAME.test(name)) return false
  const directory = path.dirname(target)
  const directoryKeys = new Set<string>([pathKey(directory)])
  try {
    directoryKeys.add(pathKey(await realpath(directory)))
  } catch {
    /* a missing parent directory simply has no realpath alias */
  }
  const entries = deniedStoreDirectories(extraDeniedFiles).filter((entry) => entry.name.test(name))
  for (const entry of entries) {
    if (directoryKeys.has(entry.key)) return true
  }
  const uniqueDirs = [...new Set(entries.map((entry) => entry.dir))]
  const resolvedDirs = await Promise.all(
    uniqueDirs.map(async (dir) => {
      try {
        return pathKey(await realpath(dir))
      } catch {
        return null
      }
    })
  )
  for (const realKey of resolvedDirs) {
    if (realKey && directoryKeys.has(realKey)) return true
  }
  const relative = relativeAgentDirectorySegments()
  if (relative && AGENT_STORE_NAME.test(name)) {
    for (const key of directoryKeys) {
      if (endsWithFolderSegments(key, relative)) return true
    }
  }
  return false
}

/**
 * Precomputed secret-store matcher for multi-file scans (such as workspace text
 * search), avoiding per-file `stat` storms and repeated path normalization.
 */
export interface DeniedExternalChecker {
  isDenied(targetPath: string, stats?: { dev: bigint; ino: bigint }): boolean
}

/**
 * Snapshot the credential-store directories and file identities once for a
 * batch scan. Every call to `checker.isDenied` is synchronous with zero disk I/O.
 */
export async function createDeniedExternalChecker(
  extraDeniedFiles: readonly string[] = []
): Promise<DeniedExternalChecker> {
  const storeDirs = deniedStoreDirectories(extraDeniedFiles)
  const relative = relativeAgentDirectorySegments()
  const directoryMatchers = new Map<string, RegExp[]>()
  const addMatcher = (key: string, pattern: RegExp): void => {
    const existing = directoryMatchers.get(key)
    if (!existing) {
      directoryMatchers.set(key, [pattern])
      return
    }
    if (!existing.includes(pattern)) existing.push(pattern)
  }
  for (const entry of storeDirs) addMatcher(entry.key, entry.name)

  // Also resolve realpaths of unique store directories once so symlinked/junctioned
  // agent or app-data directories match `realpath`-resolved target paths.
  const uniqueDirs = [...new Set(storeDirs.map((entry) => entry.dir))]
  const candidates = [...new Set([...defaultDeniedExternalFiles(), ...extraDeniedFiles].filter(Boolean))]
  const deniedIdentities = new Set<string>()

  await Promise.all([
    ...uniqueDirs.map(async (dir) => {
      try {
        const realDir = await realpath(dir)
        const realKey = pathKey(realDir)
        for (const entry of storeDirs) {
          if (entry.dir === dir) addMatcher(realKey, entry.name)
        }
      } catch {
        /* a missing store directory simply has no realpath alias */
      }
    }),
    ...candidates.map(async (candidate) => {
      try {
        const denied = await stat(candidate, { bigint: true })
        deniedIdentities.add(`${denied.dev}:${denied.ino}`)
      } catch {
        /* a missing secret store is not a denial */
      }
    })
  ])

  return {
    isDenied(targetPath: string, stats?: { dev: bigint; ino: bigint }): boolean {
      if (stats && deniedIdentities.size > 0 && deniedIdentities.has(`${stats.dev}:${stats.ino}`)) {
        return true
      }
      if (!targetPath || !path.isAbsolute(targetPath)) return false
      const name = path.basename(targetPath)
      if (!ANY_STORE_NAME.test(name)) return false
      const directory = path.dirname(targetPath)
      const patterns = directoryMatchers.get(pathKey(directory))
      if (patterns && patterns.some((pattern) => pattern.test(name))) return true
      return Boolean(relative && AGENT_STORE_NAME.test(name) && endsWithFolderSegments(directory, relative))
    }
  }
}

/**
 * Is the file that was just opened one of the secret stores?
 *
 * The test is the opened handle's identity, not a path spelling. `realpath`
 * ran before the open, so a link swapped in between would make a string
 * comparison judge the path that used to be there. Every candidate is
 * `stat`ed now and compared by `dev`/`ino`: a hard link, a symlink or a
 * differently-cased spelling of `auth.json` is the same file, and a candidate
 * that does not exist is simply not a match. Nothing is read from the handle.
 */
export async function isDeniedExternalHandle(
  opened: BigIntStats,
  extraDeniedFiles: readonly string[] = []
): Promise<boolean> {
  const candidates = [...new Set([...defaultDeniedExternalFiles(), ...extraDeniedFiles].filter(Boolean))]
  if (candidates.length === 0) return false
  const results = await Promise.all(
    candidates.map((candidate) => stat(candidate, { bigint: true }).catch(() => null))
  )
  return results.some((denied) => denied !== null && denied.dev === opened.dev && denied.ino === opened.ino)
}

/**
 * Is the opened file a credential store, or one of the app's own copies of
 * one?
 *
 * The identity check catches a link or a hard link to an exact store; the
 * path check catches the copies, which are different files. Every read door
 * runs this: `readFileForViewer`, the Files page's text search, and
 * `openExternalFile` itself.
 */
export async function isDeniedExternalFile(
  target: string,
  opened: BigIntStats,
  extraDeniedFiles: readonly string[] = []
): Promise<boolean> {
  if (await isDeniedStorePathAsync(target, extraDeniedFiles)) return true
  return isDeniedExternalHandle(opened, extraDeniedFiles)
}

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
 * The refusals are the devices, symlink redirections to unsafe targets, and
 * the credential stores (`auth.json`, `models.json`, `models.desktop.json`,
 * `mcp.json`, `im-channels.json`, `remote-access.json`, and the app's own
 * temporary or quarantine copies of them): a Windows device name (`CON`,
 * `NUL`, `COM0`–`COM9`, `LPT0`–`LPT9`) is not a file, alternate data streams
 * and UNC shares can hang or escape the local disk, and credentials must
 * never be exposed through the file viewer.
 */
export async function openExternalFile(
  file: string,
  deniedFiles: readonly string[] = []
): Promise<OpenedFile | null> {
  if (typeof file !== 'string' || !file || !path.isAbsolute(file)) return null
  const target = path.resolve(file)
  if (process.platform === 'win32' && isBlockedWindowsExternalPath(target)) return null

  let realTarget: string
  try {
    realTarget = await realpath(target)
  } catch {
    return null
  }
  if (process.platform === 'win32' && isBlockedWindowsExternalPath(realTarget)) return null

  let handle: FileHandle | undefined
  try {
    handle = await open(realTarget, READ_FILE_FLAGS)
    const opened = await handle.stat({ bigint: true })
    // The identity of the opened file decides the refusal: a secret store is
    // refused by `dev`/`ino` (so a hard link or a link swapped in after
    // `realpath` cannot pass), and the identity re-stat below proves the
    // handle is the file the resolved name names. A file with more than one
    // name is still that file — the external door makes no containment claim,
    // unlike the workspace gate — so a second link does not hide it from the
    // reader who asked for it by its own absolute path.
    if (!opened.isFile()) return null
    if (await isDeniedExternalFile(realTarget, opened, deniedFiles)) return null
    const named = await stat(realTarget, { bigint: true })
    if (opened.dev !== named.dev || opened.ino !== named.ino) return null
    const result = { target: realTarget, handle, stats: opened }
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
