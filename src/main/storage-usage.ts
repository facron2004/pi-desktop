import type { Dirent } from 'node:fs'
import { lstat, opendir, readFile, readdir, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { SIDE_CHAT_DIR_NAME } from '@shared/side-chat'
import type {
  StorageAreaReport,
  StorageCleanupId,
  StorageCleanupResult,
  StorageReport
} from '@shared/types'

/**
 * The storage page's numbers.
 *
 * Everything here measures the app's own folders and the Pi session roots the
 * sidebar already reads; nothing walks the reader's projects, and nothing reads
 * a file's contents. The scan is asynchronous and bounded, so a library with
 * tens of thousands of sidecar files cannot hold the main process for seconds
 * on the page's first paint.
 *
 * A cleanup is a whitelist of rebuildable stores, never a path from the
 * renderer. Sessions, `chats/`, memories and the settings files are user data;
 * they are measured, but no cleanup action touches them.
 */
export interface StorageUsagePaths {
  userData: string
  sessionRoots: readonly string[]
  logsDir: string
  /** Defaults to `<userData>/pi-cli`. */
  piCliDir?: string
  /** Defaults to `<userData>/updates`. */
  updatesDir?: string
}

interface Totals {
  bytes: number
  files: number
  truncated: boolean
}

/** A hard ceiling for the generic walks (CLI trees are the largest). */
const MAX_WALK_FILES = 200_000
const MAX_WALK_DEPTH = 10
/** The session walk is its own budget: every conversation is one file. */
const MAX_SESSION_FILES = 200_000
/** Installer staging older than this cannot be a live download. */
const STALE_DOWNLOAD_MS = 60 * 60_000

/** Search and usage sidecars live at the data folder's root. */
const SIDECAR_FILES = [
  'session-index.json',
  'usage-index.json',
  'marketplace-catalog.json',
  'marketplace-cache.json'
] as const

/** Small state files. They are user data and are never cleaned here. */
const STATE_FILES = [
  'settings.json',
  'hooks.json',
  'scheduled-tasks.json',
  'side-chats.json',
  'remote-access.json',
  'im-channels.json',
  'im-inbound-seen.json',
  'window-state.json',
  'update-state.json',
  'data-imports.json',
  'windows-hide-child-processes.cjs'
] as const

function emptyTotals(): Totals {
  return { bytes: 0, files: 0, truncated: false }
}

function addTotals(target: Totals, addition: Totals): void {
  target.bytes += addition.bytes
  target.files += addition.files
  target.truncated = target.truncated || addition.truncated
}

function fileKey(file: string): string {
  const resolved = path.resolve(file)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

async function addFile(
  file: string,
  totals: Totals,
  seen?: Set<string>,
  cap = MAX_SESSION_FILES
): Promise<void> {
  if (totals.files >= cap) {
    totals.truncated = true
    return
  }
  if (seen) {
    const key = fileKey(file)
    if (seen.has(key)) return
    seen.add(key)
  }
  try {
    const stats = await lstat(file)
    if (!stats.isFile()) return
    totals.bytes += stats.size
    totals.files += 1
  } catch {
    /* A file that vanished or cannot be read is not counted. */
  }
}

/** Recursive, symlink-free size walk with an entry cap. */
async function walkDirectory(
  directory: string,
  totals: Totals,
  depth = 0,
  cap = MAX_WALK_FILES
): Promise<void> {
  if (depth > MAX_WALK_DEPTH || totals.files >= cap) {
    // A deeper tree is a floor, not a complete reading; say so rather than
    // printing it as exact.
    totals.truncated = true
    return
  }
  let directoryHandle
  try {
    directoryHandle = await opendir(directory)
  } catch {
    return
  }
  for await (const entry of directoryHandle) {
    if (totals.files >= cap) {
      totals.truncated = true
      break
    }
    // The linter's own walk refuses a directory link for the same reason: a
    // fixture can point one at the filesystem root.
    if (entry.isSymbolicLink()) continue
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      await walkDirectory(full, totals, depth + 1, cap)
    } else if (entry.isFile()) {
      await addFile(full, totals, undefined, cap)
    }
  }
}

/**
 * Pi's layout: `<root>/<encoded-cwd>/*.jsonl`, direct files for a flat custom
 * session directory, and side chats under `_side-chats`.
 */
async function measureSessionRoot(
  root: string,
  side: boolean,
  totals: Totals,
  seen?: Set<string>
): Promise<void> {
  if (!side) {
    let directoryHandle
    try {
      directoryHandle = await opendir(root)
    } catch {
      return
    }
    for await (const entry of directoryHandle) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(root, entry.name)
      if (entry.isFile()) {
        if (entry.name.endsWith('.jsonl')) await addFile(full, totals, seen)
        continue
      }
      if (!entry.isDirectory() || entry.name === SIDE_CHAT_DIR_NAME) continue
      let childHandle
      try {
        childHandle = await opendir(full)
      } catch {
        continue
      }
      for await (const child of childHandle) {
        if (child.isSymbolicLink() || !child.isFile() || !child.name.endsWith('.jsonl')) continue
        await addFile(path.join(full, child.name), totals, seen)
      }
    }
    return
  }

  const sideRoot = path.join(root, SIDE_CHAT_DIR_NAME)
  const walkSide = async (directory: string, depth: number): Promise<void> => {
    if (depth > 3) {
      totals.truncated = true
      return
    }
    let directoryHandle
    try {
      directoryHandle = await opendir(directory)
    } catch {
      return
    }
    for await (const entry of directoryHandle) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) await walkSide(full, depth + 1)
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) await addFile(full, totals, seen)
    }
  }
  await walkSide(sideRoot, 0)
}

async function resolvedRoots(roots: readonly string[]): Promise<string[]> {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const root of roots) {
    if (!root?.trim()) continue
    let resolved = path.resolve(root)
    // A junction or symlink alias of the same folder is one root, not two.
    try {
      resolved = await realpath(resolved)
    } catch {
      /* a missing root keeps its lexical path */
    }
    const key = fileKey(resolved)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(resolved)
  }
  return unique
}

async function measurePath(target: string): Promise<Totals> {
  const totals = emptyTotals()
  try {
    const stats = await lstat(target)
    if (stats.isSymbolicLink()) return totals
    if (stats.isFile()) {
      totals.bytes = stats.size
      totals.files = 1
      return totals
    }
    if (stats.isDirectory()) await walkDirectory(target, totals)
  } catch {
    /* missing path: zero */
  }
  return totals
}

export async function readStorageUsage(input: StorageUsagePaths): Promise<StorageReport> {
  const userData = path.resolve(input.userData)
  const piCliDir = input.piCliDir ? path.resolve(input.piCliDir) : path.join(userData, 'pi-cli')
  const updatesDir = input.updatesDir ? path.resolve(input.updatesDir) : path.join(userData, 'updates')
  const roots = await resolvedRoots(input.sessionRoots)

  const conversationTotals = emptyTotals()
  const sideTotals = emptyTotals()
  const conversationParts: NonNullable<StorageAreaReport['parts']> = []
  // Nested roots (a previous external chat folder inside the current one, or a
  // flat custom session directory) can reach the same file twice; one file is
  // one conversation on the page as it is in the sidebar.
  const seenFiles = new Set<string>()
  for (const root of roots) {
    const part = emptyTotals()
    await measureSessionRoot(root, false, part, seenFiles)
    addTotals(conversationTotals, part)
    conversationParts.push({ path: root, bytes: part.bytes, files: part.files })
    const side = emptyTotals()
    await measureSessionRoot(root, true, side, seenFiles)
    addTotals(sideTotals, side)
  }

  const chats = emptyTotals()
  await walkDirectory(path.join(userData, 'chats'), chats)
  const memories = emptyTotals()
  await walkDirectory(path.join(userData, 'memories'), memories)

  const indexes = emptyTotals()
  await walkDirectory(path.join(userData, 'session-search-index'), indexes)
  for (const name of SIDECAR_FILES) await addFile(path.join(userData, name), indexes)

  const updates = emptyTotals()
  await walkDirectory(updatesDir, updates)
  const cli = emptyTotals()
  await walkDirectory(piCliDir, cli)
  const logs = emptyTotals()
  await walkDirectory(path.resolve(input.logsDir), logs)

  const state = emptyTotals()
  for (const name of STATE_FILES) await addFile(path.join(userData, name), state)
  await walkDirectory(path.join(userData, 'cwd-gate'), state)

  const areas: StorageAreaReport[] = [
    {
      id: 'conversations',
      bytes: conversationTotals.bytes,
      files: conversationTotals.files,
      paths: roots,
      parts: conversationParts,
      truncated: conversationTotals.truncated || undefined
    },
    {
      id: 'sideChats',
      bytes: sideTotals.bytes,
      files: sideTotals.files,
      paths: roots.map((root) => path.join(root, SIDE_CHAT_DIR_NAME)),
      truncated: sideTotals.truncated || undefined
    },
    {
      id: 'chats',
      bytes: chats.bytes,
      files: chats.files,
      paths: [path.join(userData, 'chats')],
      truncated: chats.truncated || undefined
    },
    {
      id: 'memories',
      bytes: memories.bytes,
      files: memories.files,
      paths: [path.join(userData, 'memories')],
      truncated: memories.truncated || undefined
    },
    {
      id: 'indexes',
      bytes: indexes.bytes,
      files: indexes.files,
      paths: [
        path.join(userData, 'session-search-index'),
        ...SIDECAR_FILES.map((name) => path.join(userData, name))
      ],
      truncated: indexes.truncated || undefined
    },
    {
      id: 'updates',
      bytes: updates.bytes,
      files: updates.files,
      paths: [updatesDir],
      truncated: updates.truncated || undefined
    },
    {
      id: 'cli',
      bytes: cli.bytes,
      files: cli.files,
      paths: [piCliDir],
      truncated: cli.truncated || undefined
    },
    {
      id: 'logs',
      bytes: logs.bytes,
      files: logs.files,
      paths: [path.resolve(input.logsDir)],
      truncated: logs.truncated || undefined
    },
    {
      id: 'state',
      bytes: state.bytes,
      files: state.files,
      paths: [...STATE_FILES.map((name) => path.join(userData, name)), path.join(userData, 'cwd-gate')],
      truncated: state.truncated || undefined
    }
  ]

  const userBytes = areas
    .filter((area) => ['conversations', 'sideChats', 'chats', 'memories', 'state'].includes(area.id))
    .reduce((sum, area) => sum + area.bytes, 0)
  const rebuildableBytes = areas
    .filter((area) => ['indexes', 'updates', 'cli', 'logs'].includes(area.id))
    .reduce((sum, area) => sum + area.bytes, 0)

  return {
    areas,
    totalBytes: areas.reduce((sum, area) => sum + area.bytes, 0),
    userBytes,
    rebuildableBytes,
    scannedAt: Date.now(),
    truncated: areas.some((area) => area.truncated === true)
  }
}

let cleanupRunning = false

async function removePath(target: string, skipped: string[]): Promise<Totals> {
  const before = await measurePath(target)
  try {
    await rm(target, { recursive: true, force: true })
  } catch {
    // A file another process holds is left for the next attempt. It is not a
    // failure of the cleanup as a whole, so the page still paints a fresh report.
    skipped.push(target)
  }
  // Windows can delete most of a tree and then throw on one locked entry; the
  // difference between the two readings is what was really freed.
  const after = await measurePath(target)
  return {
    bytes: Math.max(0, before.bytes - after.bytes),
    files: Math.max(0, before.files - after.files),
    truncated: before.truncated || after.truncated
  }
}

async function removeStaleDownloads(directory: string, skipped: string[]): Promise<Totals> {
  const totals = emptyTotals()
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return totals
  }
  const cutoff = Date.now() - STALE_DOWNLOAD_MS
  for (const entry of entries) {
    if (!entry.name.startsWith('download-')) continue
    const full = path.join(directory, entry.name)
    try {
      // On Windows a streaming write into `installer.exe` does not bump the
      // staging folder's mtime; the file's own mtime is what says the download
      // is still alive. This mirrors `clearStaleDownloads` in the updater.
      let newest = (await lstat(full)).mtimeMs
      try {
        newest = Math.max(newest, (await lstat(path.join(full, 'installer.exe'))).mtimeMs)
      } catch {
        /* the staging folder may not have created the file yet */
      }
      if (newest > cutoff) continue
    } catch {
      continue
    }
    addTotals(totals, await removePath(full, skipped))
  }
  return totals
}

async function removeOldCliVersions(directory: string, skipped: string[]): Promise<Totals> {
  const totals = emptyTotals()
  let active = ''
  const recordFile = path.join(directory, 'current.json')
  let recordExists = true
  try {
    await lstat(recordFile)
  } catch {
    recordExists = false
  }
  if (recordExists) {
    let version = ''
    try {
      const record = JSON.parse(await readFile(recordFile, 'utf8')) as { version?: unknown }
      if (typeof record.version === 'string') version = record.version.trim()
    } catch {
      // An existing record we cannot read is not proof that the copies are
      // unreachable. Deleting them would break the promise that the active
      // version stays, so this cleanup keeps everything until the record can
      // be read again.
      skipped.push(recordFile)
      return totals
    }
    if (!version) {
      skipped.push(recordFile)
      return totals
    }
    active = version
  }
  let entries
  try {
    entries = await readdir(path.join(directory, 'installed'), { withFileTypes: true })
  } catch {
    return totals
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name === active) continue
    addTotals(totals, await removePath(path.join(directory, 'installed', entry.name), skipped))
  }
  // The atomic record write can leave a sibling behind if it was killed.
  try {
    const names = await readdir(directory)
    for (const name of names) {
      if (name.startsWith('current.json.') && name.endsWith('.tmp')) {
        addTotals(totals, await removePath(path.join(directory, name), skipped))
      }
    }
  } catch {
    /* nothing left to sweep */
  }
  return totals
}

export async function cleanupStorage(
  id: StorageCleanupId,
  input: StorageUsagePaths
): Promise<StorageCleanupResult> {
  if (cleanupRunning) throw new Error('A cleanup is already running.')
  cleanupRunning = true
  try {
    const userData = path.resolve(input.userData)
    const updatesDir = input.updatesDir ? path.resolve(input.updatesDir) : path.join(userData, 'updates')
    const piCliDir = input.piCliDir ? path.resolve(input.piCliDir) : path.join(userData, 'pi-cli')
    const logsDir = path.resolve(input.logsDir)
    const skipped: string[] = []
    const freed = emptyTotals()

    if (id === 'indexes') {
      addTotals(freed, await removePath(path.join(userData, 'session-search-index'), skipped))
      for (const name of SIDECAR_FILES) {
        const file = path.join(userData, name)
        try {
          await lstat(file)
        } catch {
          continue
        }
        addTotals(freed, await removePath(file, skipped))
      }
    } else if (id === 'updates') {
      for (const name of ['installer.exe', 'installer.json']) {
        const file = path.join(updatesDir, name)
        try {
          await lstat(file)
        } catch {
          continue
        }
        addTotals(freed, await removePath(file, skipped))
      }
      addTotals(freed, await removeStaleDownloads(updatesDir, skipped))
    } else if (id === 'cli') {
      addTotals(freed, await removeOldCliVersions(piCliDir, skipped))
    } else if (id === 'logs') {
      let entries: Dirent[] = []
      try {
        entries = await readdir(logsDir, { withFileTypes: true })
      } catch {
        entries = []
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue
        addTotals(freed, await removePath(path.join(logsDir, entry.name), skipped))
      }
    } else {
      throw new Error('Unknown storage category.')
    }

    return {
      freedBytes: freed.bytes,
      freedFiles: freed.files,
      skipped,
      report: await readStorageUsage(input)
    }
  } finally {
    cleanupRunning = false
  }
}
