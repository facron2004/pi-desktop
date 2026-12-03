/**
 * The project's file list, for the composer's `@` menu and the file tree.
 *
 * A query walks the workspace: one `opendir` per directory and one check per
 * entry, which the developer's machine pays about 100–300 ms for on a project of a
 * few thousand files. The composer asks once per keystroke (debounced), so typing
 * `@comp` used to walk the project five times.
 *
 * A walk that reached the end of the tree is therefore kept for a few seconds and
 * the queries after it are answered in memory. Nothing here is authoritative — it
 * is a list of names for a picker — so a file that appeared in the last few
 * seconds may be missing until the reading expires; a project large enough to hit
 * the entry cap is never kept, and keeps walking the way it always did.
 */
import { opendir, stat } from 'node:fs/promises'
import path from 'node:path'
import type { FileEntry, FileSearchResult } from '@shared/types'

const MAX_SEARCH_DEPTH = 12
/** The most entries one walk reads before it calls the list truncated. */
const MAX_PROJECT_SEARCH_ENTRIES = 50_000
const MAX_SEARCH_RESULTS = 200
/** How many matches get a `stat` at once for their size. */
const SEARCH_STAT_CONCURRENCY = 8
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

export interface FileSearchOptions {
  limit?: number
  /** True once a newer query (or a closed window) makes this walk moot. */
  superseded?: () => boolean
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

interface WalkEntry {
  name: string
  full: string
  relative: string
}

interface WalkCache {
  root: string
  at: number
  entries: WalkEntry[]
}

let walkCache: WalkCache | null = null

/** Forget the kept walk: a rename, a delete or a project switch changes the list. */
export function invalidateFileSearchWalk(): void {
  walkCache = null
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
  const base = path.resolve(root)
  const superseded = () => options.superseded?.() === true

  const kept = walkCache && walkCache.root === base && Date.now() - walkCache.at < FILE_WALK_TTL_MS
    ? walkCache
    : null
  if (kept) {
    reused += 1
    const matched = kept.entries.filter((entry) => entry.relative.includes(needle))
    return await toResult(matched, ceiling, matched.length > ceiling)
  }
  if (superseded()) return { entries: [], truncated: false }

  walks += 1
  const collected: WalkEntry[] = []
  const matched: WalkEntry[] = []
  let scannedEntries = 0
  let truncated = false
  let stopWalk = false
  // An empty query is the `@` list itself: it walks the whole tree so the walk can
  // be kept for the queries typed after it. A narrowed query stops at its ceiling,
  // which is the fast case for a project too large to enumerate.
  const keepWalk = needle === ''

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (matched.length >= ceiling && !keepWalk) {
      truncated = true
      stopWalk = true
      return
    }
    if (depth > MAX_SEARCH_DEPTH) {
      truncated = true
      return
    }
    if (superseded()) return
    let directory
    try {
      directory = await opendir(dir)
    } catch {
      truncated = true
      return
    }
    try {
      for await (const entry of directory) {
        if (superseded()) return
        if (scannedEntries >= MAX_PROJECT_SEARCH_ENTRIES) {
          truncated = true
          stopWalk = true
          return
        }
        scannedEntries += 1
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (SEARCH_SKIP_DIRS.has(entry.name)) continue
          await walk(full, depth + 1)
          if (stopWalk || superseded()) return
          continue
        }
        if (!entry.isFile()) continue
        // The path is searched, not only the name, so "renderer" finds the files
        // of the renderer and "readme" finds the README in a folder.
        const relative = path.relative(base, full).replace(/\\/g, '/').toLowerCase()
        if (keepWalk) collected.push({ name: entry.name, full, relative })
        if (!relative.includes(needle)) continue
        matched.push({ name: entry.name, full, relative })
        if (matched.length >= ceiling && !keepWalk) {
          truncated = true
          stopWalk = true
          return
        }
      }
    } catch {
      truncated = true
    }
  }

  await walk(base, 0)
  if (superseded()) return { entries: [], truncated: false }
  if (keepWalk) {
    // The whole tree was read: keep it for the queries that follow, unless the cap
    // stopped the walk short (that list is a part of a project, not the project).
    if (!truncated) walkCache = { root: base, at: Date.now(), entries: collected }
    return await toResult(matched, ceiling, truncated)
  }
  return await toResult(matched, ceiling, truncated)
}

/** The matches, with the size the picker shows, in path order. */
async function toResult(matched: WalkEntry[], ceiling: number, truncated: boolean): Promise<FileSearchResult> {
  const chosen = matched.slice(0, ceiling)
  const results: FileEntry[] = []
  for (let start = 0; start < chosen.length; start += SEARCH_STAT_CONCURRENCY) {
    const page = chosen.slice(start, start + SEARCH_STAT_CONCURRENCY)
    const sizes = await Promise.all(
      page.map(async (entry) => {
        try {
          return (await stat(entry.full)).size
        } catch {
          return undefined
        }
      })
    )
    for (let index = 0; index < page.length; index += 1) {
      results.push({ name: page[index]!.name, path: page[index]!.full, kind: 'file', size: sizes[index] })
    }
  }
  // The walk follows the disk, which has no order of its own.
  results.sort((left, right) => left.path.localeCompare(right.path))
  return { entries: results, truncated: truncated || matched.length > ceiling }
}
