import { randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { lstat, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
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

/**
 * How many file stats may be in flight at once.
 *
 * One `lstat` costs about a millisecond on a real profile (antivirus, a roaming
 * folder), and the CLI tree is sixteen thousand files: walking it one stat at a
 * time kept the page on "Measuring…" for seventeen seconds, against five with a
 * bounded pool. The pool is deliberately larger than libuv's four threads — the
 * extra waiters are what keep the threads fed.
 */
const FILE_STAT_CONCURRENCY = 64

/** A tiny semaphore: run `task` now, or as soon as a slot frees up. */
function createLimiter(size: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0
  let head = 0
  const waiters: Array<() => void> = []
  return async function limited<T>(task: () => Promise<T>): Promise<T> {
    if (active < size) active += 1
    else {
      await new Promise<void>((resolve) => {
        waiters.push(() => {
          active += 1
          resolve()
        })
      })
    }
    try {
      return await task()
    } finally {
      active -= 1
      if (head < waiters.length) {
        const next = waiters[head++]!
        if (head === waiters.length) {
          waiters.length = 0
          head = 0
        } else if (head >= 1024 && head * 2 >= waiters.length) {
          waiters.splice(0, head)
          head = 0
        }
        next()
      }
    }
  }
}

const limitFileStat = createLimiter(FILE_STAT_CONCURRENCY)

/** The CLI area's persisted reading, beside the other sidecars. */
const CLI_CACHE_FILE = 'storage-cli-cache.json'

/** Search, usage and marketplace sidecars live at the data folder's root. */
const SIDECAR_FILES = [
  'session-index.json',
  'usage-index.json',
  'marketplace-catalog.json',
  'marketplace-cache.json',
  // The shop's npm-derived index (megabytes, rebuilt daily). It is a cache:
  // the next open rebuilds it from the index URL.
  'npm-catalog.json',
  // The details sheet's npm answer, kept beside the catalog pages. A build that
  // does not write it counts nothing; a rebuildable cache must be listed here
  // or it is invisible to both the report and the cleanup.
  'marketplace-details.json',
  // The CLI area's persisted reading (see `readStorageUsage`); tiny, and the
  // next measurement rewrites it.
  CLI_CACHE_FILE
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
  // The cross-origin timing union: losing it cannot be re-measured for a
  // conversation that already ran, so it is user data, not a cache.
  'session-timing.json',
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
    // Stats run in parallel now, so the cap is checked again after the wait:
    // the count itself stays the ceiling, not the ceiling plus a pool.
    if (totals.files >= cap) {
      totals.truncated = true
      return
    }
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
  let entries: Dirent[]
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return
  }
  const pending: Promise<void>[] = []
  for (const entry of entries) {
    if (totals.files >= cap) {
      totals.truncated = true
      break
    }
    // The linter's own walk refuses a directory link for the same reason: a
    // fixture can point one at the filesystem root.
    if (entry.isSymbolicLink()) continue
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      pending.push(walkDirectory(full, totals, depth + 1, cap))
    } else if (entry.isFile()) {
      pending.push(limitFileStat(() => addFile(full, totals, undefined, cap)))
    }
  }
  await Promise.all(pending)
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
    let entries: Dirent[]
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch {
      return
    }
    const pending: Promise<void>[] = []
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(root, entry.name)
      if (entry.isFile()) {
        if (entry.name.endsWith('.jsonl')) {
          pending.push(limitFileStat(() => addFile(full, totals, seen)))
        }
        continue
      }
      if (!entry.isDirectory() || entry.name === SIDE_CHAT_DIR_NAME) continue
      pending.push(
        (async () => {
          let children: Dirent[]
          try {
            children = await readdir(full, { withFileTypes: true })
          } catch {
            return
          }
          const childPending: Promise<void>[] = []
          for (const child of children) {
            if (child.isSymbolicLink() || !child.isFile() || !child.name.endsWith('.jsonl')) continue
            childPending.push(limitFileStat(() => addFile(path.join(full, child.name), totals, seen)))
          }
          await Promise.all(childPending)
        })()
      )
    }
    await Promise.all(pending)
    return
  }

  const sideRoot = path.join(root, SIDE_CHAT_DIR_NAME)
  const walkSide = async (directory: string, depth: number): Promise<void> => {
    if (depth > 3) {
      totals.truncated = true
      return
    }
    let entries: Dirent[]
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    const pending: Promise<void>[] = []
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) pending.push(walkSide(full, depth + 1))
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        pending.push(limitFileStat(() => addFile(full, totals, seen)))
      }
    }
    await Promise.all(pending)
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

/**
 * The Pi CLI tree, remembered until something about it changes.
 *
 * The overlay is an npm tree of sixteen thousand files, and walking it is
 * almost the whole cost of the page (about five seconds of stats on a real
 * profile, against a few hundred milliseconds for every other area). It changes
 * only when a version folder appears or disappears, when one is written into
 * directly — its own folder mtime moves — or when the active-version record
 * changes, so the reading is kept under that signature and the walk is paid
 * once per change instead of once per open.
 */
let cliCache: { signature: string; totals: Totals } | null = null

/** The CLI cache on disk, so the first open after a restart is fast too. */
interface PersistedCliCache {
  version: 1
  signature: string
  totals: Totals
}

async function readPersistedCli(file: string, signature: string): Promise<Totals | null> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as Partial<PersistedCliCache>
    const totals = value?.totals
    if (value?.version !== 1 || value.signature !== signature || !totals) return null
    if (
      typeof totals.bytes !== 'number' ||
      typeof totals.files !== 'number' ||
      typeof totals.truncated !== 'boolean'
    ) {
      return null
    }
    return { bytes: totals.bytes, files: totals.files, truncated: totals.truncated }
  } catch {
    return null
  }
}

async function writePersistedCli(file: string, signature: string, totals: Totals): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    const value: PersistedCliCache = { version: 1, signature, totals }
    await writeFile(temporary, `${JSON.stringify(value)}\n`, 'utf8')
    await rename(temporary, file)
  } catch {
    await rm(temporary, { force: true }).catch(() => {})
    /* a cache that cannot be written costs the next launch a walk, not a page */
  }
}

async function cliSignature(directory: string): Promise<string> {
  try {
    const root = await readdir(directory, { withFileTypes: true })
    const names = root.map((entry) => entry.name).sort()
    const installed = await readdir(path.join(directory, 'installed'), {
      withFileTypes: true
    }).catch(() => [])
    const [versions, current] = await Promise.all([
      Promise.all(
        installed
          .filter((entry) => entry.isDirectory())
          .map(async (entry) => {
            try {
              const stats = await lstat(path.join(directory, 'installed', entry.name))
              return `${entry.name}@${stats.mtimeMs}`
            } catch {
              /* vanished between the listing and the stat */
              return null
            }
          })
      ).then((items) => items.filter((item): item is string => item !== null)),
      lstat(path.join(directory, 'current.json'))
        .then((stats) => `${stats.size}@${stats.mtimeMs}`)
        .catch(() => '')
    ])
    // The path is part of the key: two folders can share a listing, and a test
    // profile's timestamps must not answer for the reader's own overlay.
    return JSON.stringify({ directory: path.resolve(directory), names, versions: versions.sort(), current })
  } catch {
    return ''
  }
}

/** Tests only: forget the measured CLI tree between fixtures. */
export function resetStorageUsageCachesForTests(): void {
  cliCache = null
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
  const measureSessions = async (): Promise<void> => {
    for (const root of roots) {
      const part = emptyTotals()
      await measureSessionRoot(root, false, part, seenFiles)
      addTotals(conversationTotals, part)
      conversationParts.push({ path: root, bytes: part.bytes, files: part.files })
      const side = emptyTotals()
      await measureSessionRoot(root, true, side, seenFiles)
      addTotals(sideTotals, side)
    }
  }

  // The areas do not overlap and share nothing, so they are measured together:
  // the CLI tree is the one long walk, and the rest finish while it runs rather
  // than one after another. Each area keeps its own totals, so the caps and the
  // report below are unaffected.
  const chats = emptyTotals()
  const memories = emptyTotals()
  const indexes = emptyTotals()
  const updates = emptyTotals()
  const cli = emptyTotals()
  const logs = emptyTotals()
  const state = emptyTotals()
  // The CLI overlay is the long walk; reuse its last reading while the tree's
  // own signature is unchanged — in memory, then on disk for the first open
  // after a restart. Everything else is cheap enough to measure.
  const measureCli = async (): Promise<void> => {
    const cliKey = await cliSignature(piCliDir)
    const cliCacheFile = path.join(userData, CLI_CACHE_FILE)
    let cachedCli = cliKey && cliCache?.signature === cliKey ? cliCache.totals : null
    if (!cachedCli && cliKey) {
      cachedCli = await readPersistedCli(cliCacheFile, cliKey)
      if (cachedCli) cliCache = { signature: cliKey, totals: cachedCli }
    }
    if (cachedCli) {
      Object.assign(cli, cachedCli)
      return
    }
    await walkDirectory(piCliDir, cli)
    if (!cliKey) return
    const totals = { ...cli }
    cliCache = { signature: cliKey, totals }
    await writePersistedCli(cliCacheFile, cliKey, totals)
  }

  await Promise.all([
    measureSessions(),
    walkDirectory(path.join(userData, 'chats'), chats),
    walkDirectory(path.join(userData, 'memories'), memories),
    Promise.all([
      walkDirectory(path.join(userData, 'session-search-index'), indexes),
      ...SIDECAR_FILES.map((name) => limitFileStat(() => addFile(path.join(userData, name), indexes)))
    ]),
    walkDirectory(updatesDir, updates),
    measureCli(),
    walkDirectory(path.resolve(input.logsDir), logs),
    Promise.all([
      walkDirectory(path.join(userData, 'cwd-gate'), state),
      ...STATE_FILES.map((name) => limitFileStat(() => addFile(path.join(userData, name), state)))
    ])
  ])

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
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      recordExists = false
    } else {
      // Any non-ENOENT stat error (e.g. Windows EACCES/EPERM/EBUSY) cannot
      // prove the record is absent; keep every installed copy intact.
      skipped.push(recordFile)
      return totals
    }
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
      // Partial deletes deep inside `installed/<ver>/node_modules` leave the
      // version folder's mtime unchanged on Windows NTFS; always re-measure.
      cliCache = null
      await rm(path.join(userData, CLI_CACHE_FILE), { force: true }).catch(() => {})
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
