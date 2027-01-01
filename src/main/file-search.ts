/**
 * The project's files, for the `@` menu, the file tree and the text search.
 *
 * A query walks the workspace: one `opendir` per directory and one check per entry,
 * which the developer's machine pays about 100–300 ms for on a project of a few
 * thousand files. The composer asks once per keystroke (debounced), so typing
 * `@comp` used to walk the project five times, and the text search walked it again
 * for every query although it had just listed the same tree.
 *
 * One walk lives here (`walkProjectFiles`), and a walk that reached the end of the
 * tree is kept for a few seconds: the queries after it are answered in memory, and
 * the text search starts from the same list instead of reading the directories
 * again. Nothing here is authoritative — it is a list of names for a picker, and
 * the text search still opens every file through the verified gate — so a file that
 * appeared in the last few seconds may be missing until the reading expires. A
 * project large enough to hit the entry cap is never kept; it walks every time, the
 * way it always did.
 */
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import type { FileEntry, FileSearchResult } from '@shared/types'

const MAX_SEARCH_DEPTH = 12
/** The most entries one walk reads before it calls the list truncated. */
const MAX_PROJECT_SEARCH_ENTRIES = 50_000
const MAX_SEARCH_RESULTS = 200
/** How many matches get a `stat` at once for their size. */
const SEARCH_STAT_CONCURRENCY = 16
/** How many directories a workspace walk opens at once. */
const WALK_DIR_CONCURRENCY = 8
/** How long a complete walk answers queries in memory. */
const FILE_WALK_TTL_MS = 15_000
/** Directories a project picker never lists. */
const SEARCH_SKIP_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.next',
  '.nuxt',
  '.svelte-kit',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  '.idea',
  '.gradle',
  '.dart_tool',
  'Pods',
  '.mypy_cache',
  '.pytest_cache'
])

/** One file of the project, as a walk reports it. */
export interface ProjectFile {
  name: string
  full: string
  /** The path relative to the project, lowercased and with `/` separators. */
  relative: string
}

export interface WalkOptions {
  /** Stop after this many entries (the caller's own scan budget). */
  maxEntries?: number
  /** True once a newer query (or a closed window) makes this walk moot. */
  superseded?: () => boolean
  /** Answer from the kept list when it is young (a text search does). */
  preferKept?: boolean
  /** Keep a walk that reached the end of the tree for the queries after it. */
  keep?: boolean
}

export interface WalkResult {
  /** The walk stopped before the end of the tree (a cap, a stop, an error). */
  truncated: boolean
  /** The walk reached the end of the tree and was not stopped early. */
  complete: boolean
  /** Entries reported to the callback. */
  entries: number
}

/** How the file search has spent its time, for the instruments and the gate. */
export interface FileSearchStats {
  /** Walks that read the disk. */
  walks: number
  /** Queries answered from a kept walk. */
  reused: number
  /** Entries the last kept walk holds. */
  cachedEntries: number
}

let walks = 0
let reused = 0

export function getFileSearchStats(): FileSearchStats {
  return { walks, reused, cachedEntries: walkCache?.entries.length ?? 0 }
}

interface WalkCache {
  root: string
  at: number
  entries: ProjectFile[]
}

let walkCache: WalkCache | null = null
let walkExpiry: NodeJS.Timeout | undefined
let walkGeneration = 0

function dropWalk(): void {
  clearTimeout(walkExpiry)
  walkExpiry = undefined
  walkCache = null
}

/** Forget the kept walk: a rename, a delete or a project switch changes the list. */
export function invalidateFileSearchWalk(): void {
  walkGeneration += 1
  dropWalk()
}

/** The entries of a walk that is still young, or null. */
function keptEntries(root: string): ProjectFile[] | null {
  const base = path.resolve(root)
  if (!walkCache || walkCache.root !== base) return null
  if (Date.now() - walkCache.at >= FILE_WALK_TTL_MS) {
    dropWalk()
    return null
  }
  return walkCache.entries
}

/** Walk the project, one file at a time, from the kept list when one is young. */
export async function walkProjectFiles(
  root: string,
  onFile: (file: ProjectFile) => Promise<boolean> | boolean,
  options: WalkOptions = {}
): Promise<WalkResult> {
  if (!root) return { truncated: false, complete: false, entries: 0 }
  const base = path.resolve(root)
  const superseded = () => options.superseded?.() === true
  const maxEntries = options.maxEntries ?? MAX_PROJECT_SEARCH_ENTRIES
  let reported = 0

  if (options.preferKept) {
    const kept = keptEntries(base)
    if (kept) {
      reused += 1
      const truncated = kept.length > maxEntries
      const end = Math.min(kept.length, Math.max(0, Math.trunc(maxEntries)))
      for (let index = 0; index < end; index += 1) {
        if (superseded()) return { truncated: false, complete: false, entries: reported }
        reported += 1
        const more = onFile(kept[index]!)
        if ((typeof more === 'boolean' ? more : await more) === false) {
          return { truncated: true, complete: false, entries: reported }
        }
      }
      return { truncated, complete: !truncated, entries: reported }
    }
  }
  if (superseded()) return { truncated: false, complete: false, entries: 0 }

  walks += 1
  const generation = walkGeneration
  const collected: ProjectFile[] = []
  const pendingDirs: Array<{ dir: string; depth: number }> = [{ dir: base, depth: 0 }]
  let stopped = false
  let truncated = false
  let inFlight = 0
  let finished = false
  return await new Promise<WalkResult>((resolve) => {
    const finish = (): void => {
      if (finished) return
      finished = true
      const complete = !truncated && !stopped && collected.length === reported
      if (options.keep && complete && generation === walkGeneration) {
        dropWalk()
        walkCache = { root: base, at: Date.now(), entries: collected }
        // Release the paths even if the picker never opens again. Expiring
        // the old list must not invalidate a newer walk still in progress.
        walkExpiry = setTimeout(dropWalk, FILE_WALK_TTL_MS)
        walkExpiry.unref()
      }
      resolve({ truncated: truncated || stopped, complete, entries: reported })
    }
    const scanDir = async (dir: string, depth: number): Promise<void> => {
      if (stopped) return
      if (reported >= maxEntries) {
        truncated = true
        stopped = true
        return
      }
      if (depth > MAX_SEARCH_DEPTH) {
        truncated = true
        return
      }
      if (superseded()) {
        stopped = true
        return
      }
      let entries
      try {
        // One readdir reads the whole directory in a single request, where
        // opendir asks again for every entry (about a third of the walk on
        // Windows, measured on this repository of about 15,000 folders).
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        truncated = true
        return
      }
      try {
        // Each name comes directly from this directory. Resolve the common
        // prefixes once, preserving the actual case for filesystem access.
        const prefix = dir.endsWith(path.sep) ? dir : dir + path.sep
        const relativeDir = path.relative(base, dir).replace(/\\/g, '/').toLowerCase()
        const searchPrefix = relativeDir ? relativeDir + '/' : ''
        for (const entry of entries) {
          if (stopped) break
          if (superseded()) {
            stopped = true
            break
          }
          if (reported >= maxEntries) {
            truncated = true
            stopped = true
            break
          }
          if (entry.isDirectory()) {
            if (SEARCH_SKIP_DIRS.has(entry.name)) continue
            pendingDirs.push({ dir: prefix + entry.name, depth: depth + 1 })
            pump()
            continue
          }
          if (!entry.isFile()) continue
          reported += 1
          const file: ProjectFile = {
            name: entry.name,
            full: prefix + entry.name,
            relative: searchPrefix + entry.name.replace(/\\/g, '/').toLowerCase()
          }
          if (options.keep) collected.push(file)
          const more = onFile(file)
          if ((typeof more === 'boolean' ? more : await more) === false) {
            stopped = true
            break
          }
        }
      } catch {
        truncated = true
      }
    }
    const pump = (): void => {
      while (!stopped && inFlight < WALK_DIR_CONCURRENCY && pendingDirs.length > 0) {
        const next = pendingDirs.pop()!
        inFlight += 1
        void scanDir(next.dir, next.depth).finally(() => {
          inFlight -= 1
          if (!stopped && pendingDirs.length > 0) pump()
          else if (inFlight === 0) finish()
        })
      }
      if (inFlight === 0 && (stopped || pendingDirs.length === 0)) finish()
    }
    pump()
  })
}

export interface FileSearchOptions {
  limit?: number
  /** True once a newer query (or a closed window) makes this walk moot. */
  superseded?: () => boolean
}

/** A directory listing for the picker: names under `root`, filtered by `query`. */
export async function searchWorkspaceFiles(
  root: string,
  query: string,
  options: FileSearchOptions = {}
): Promise<FileSearchResult> {
  if (!root) return { entries: [], truncated: false }
  const needle = typeof query === 'string' ? query.trim().toLowerCase().replace(/\\/g, '/') : ''
  // A zero limit is a cancellation record: the caller only wanted to supersede a
  // walk, which the sequence in `ipc.ts` already did.
  if (options.limit === 0) return { entries: [], truncated: false }
  const requestedLimit = Number.isFinite(options.limit) ? Math.trunc(options.limit as number) : MAX_SEARCH_RESULTS
  const ceiling = Math.min(Math.max(requestedLimit, 1), MAX_SEARCH_RESULTS)
  // Any walk that reaches the end of the tree (including narrowed queries whose
  // matches fit within `ceiling`) is kept so subsequent keystrokes answer from
  // memory. Narrowed queries that overflow `ceiling` still stop early so huge
  // trees stay responsive and are never partially cached.
  const allFiles = needle === ''
  const matched: ProjectFile[] = []
  const kept = keptEntries(root)
  if (kept) {
    reused += 1
    if (options.superseded?.()) return { entries: [], truncated: false }
    // The list is already complete. Only look one match beyond the visible
    // page, without copying the list or scheduling a promise for every path.
    for (const file of kept) {
      if (!allFiles && !file.relative.includes(needle)) continue
      if (matched.length === ceiling) return toResult(matched, true, options.superseded)
      matched.push(file)
    }
    return toResult(matched, false, options.superseded)
  }
  let overflow = false
  const walk = await walkProjectFiles(
    root,
    (file) => {
      if (!file.relative.includes(needle)) return true
      if (matched.length < ceiling) matched.push(file)
      else overflow = true
      // Stopping once we pass the ceiling lets exact-ceiling queries finish and cache.
      return allFiles || !overflow
    },
    {
      superseded: options.superseded,
      keep: true
    }
  )
  if (options.superseded?.() === true) return { entries: [], truncated: false }
  return toResult(matched, walk.truncated || overflow, options.superseded)
}

/** The matches, with the size the picker shows, in path order. */
async function toResult(chosen: ProjectFile[], truncated: boolean, superseded?: () => boolean): Promise<FileSearchResult> {
  const read = async (entry: ProjectFile): Promise<FileEntry> => {
    let size: number | undefined
    try {
      size = (await stat(entry.full)).size
    } catch {
      size = undefined
    }
    return { name: entry.name, path: entry.full, kind: 'file', size }
  }
  let results: FileEntry[]
  let cancelled = false
  if (chosen.length <= SEARCH_STAT_CONCURRENCY) {
    // The composer's usual twelve matches fit in a single batch.
    results = await Promise.all(chosen.map(read))
  } else {
    // Refill a slot as soon as its file is sized instead of waiting for the
    // slowest file of a batch. Each worker writes its own index.
    const sized: FileEntry[] = new Array(chosen.length)
    results = sized
    let next = 0
    const worker = async (): Promise<void> => {
      while (next < chosen.length && !cancelled) {
        if (superseded?.()) {
          cancelled = true
          return
        }
        const index = next++
        sized[index] = await read(chosen[index]!)
      }
    }
    try {
      await Promise.all(Array.from({ length: SEARCH_STAT_CONCURRENCY }, worker))
    } catch (error) {
      cancelled = true
      throw error
    }
  }
  if (cancelled || (chosen.length > 0 && superseded?.())) return { entries: [], truncated: false }
  // The walk follows the disk, which has no order of its own.
  results.sort((left, right) => left.path.localeCompare(right.path))
  return { entries: results, truncated }
}
