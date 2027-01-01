/**
 * Searching what is *inside* the project's files.
 *
 * The `@` menu finds files by name (`file-search.ts`); this finds a needle in
 * their contents, and it is the expensive half of the same idea: every query
 * used to open every candidate through the workspace gate, read up to 512 KB of
 * it and fold the whole thing to lower case, and then throw all of that away.
 * Typing one more character paid the whole project again — 1.6–1.8 s on a
 * 59 MB checkout, once per paused keystroke.
 *
 * What the reader types next is not an unrelated question, so the text a file
 * gave is kept: `readTextCache` holds the content and its folded copy under the
 * file's own identity (`dev`, `ino`, `size`, `mtimeNs`), and a query that finds
 * the same identity does not open the file at all. The identity is read with a
 * `stat`, which is what makes a hit *safe* — it proves the bytes are the ones
 * that were read before — and a file that changed under the app re-reads.
 *
 * The cache is bounded by what it costs, not by how many files it remembers
 * (64 MB of the two strings against a 64 MB scan budget), and it is filled only
 * after the workspace gate has read the file: a path the gate refuses is never
 * remembered, so the fast path can never become a way around it.
 *
 *   src/main/text-search.ts
 */
import { stat, realpath } from 'node:fs/promises'
import type { BigIntStats } from 'node:fs'
import path from 'node:path'
import type { TextSearchHit } from '@shared/types'
import { walkProjectFiles } from './file-search'
import { readBoundedHandle, MAX_FILE_BYTES } from './file-text'
import {
  openWorkspaceFile,
  type DeniedExternalChecker
} from './workspace-files'

/** Bound the file count and bytes read by a whole-project text search. */
const MAX_TEXT_SEARCH_SCAN_ENTRIES = 10_000
const MAX_TEXT_SEARCH_SCAN_BYTES = 64 * 1024 * 1024
/** How many matches of one file a text search reports. */
const MAX_TEXT_HITS_PER_FILE = 3
/** Characters of a line shown around a text match. */
const TEXT_PREVIEW_MAX = 64
const TEXT_PREVIEW_LEAD = 12
/** How many files one batch reads at once; they are separate files. */
const TEXT_SEARCH_CONCURRENCY = 12
/**
 * What the kept text may cost.
 *
 * A kept file is charged its folded copy only (two bytes a character), which is
 * about 32 MB of source — and the whole of a 19 MB checkout, where the first
 * shape (content *and* fold, four bytes a character) could only hold four
 * fifths of it and re-read the rest on every query.
 */
const MAX_CACHED_TEXT_BYTES = 64 * 1024 * 1024

/**
 * ...and how many files it may remember, because a skipped file keeps no text:
 * its entry costs bytes nowhere, so the byte budget alone would let a project of
 * pictures and fonts remember every one of them. One walk reports at most
 * `MAX_TEXT_SEARCH_SCAN_ENTRIES` files, which is what this bounds.
 */
const MAX_CACHED_TEXT_ENTRIES = 10_000

/**
 * One file's answer to "does this say *that*".
 *
 * Only the folded text is kept. A needle that is not in it is not in the file,
 * and that is the expensive question — a search that finds nothing reads every
 * file, and a search that matches stops early. A file whose kept text *does*
 * contain the needle is read again, because the previews the reader sees come
 * from the file's own bytes; that is at most the handful of files that matched.
 */
interface CachedText {
  /**
   * The folded text, or `''` for a file with nothing searchable in it — a
   * picture, a font, an empty file. Both are a negative answer.
   */
  folded: string
  /** Why this file is skipped without reading it, when it is. */
  skip?: 'too-big' | 'not-file'
  bytes: number
  /** The path this text was read through; the walk's order is keyed by it. */
  path: string
}

/** Least recently used first: the map's insertion order is the eviction order. */
const cachedText = new Map<string, CachedText>()
/** Latest identity key currently cached for each file path, so edits evict stale versions immediately. */
const pathToKey = new Map<string, string>()
/** Last known walk order per project root, so mid-walk evictions never thrash upcoming files. */
const walkOrderByRoot = new Map<string, Map<string, number>>()
const MAX_TRACKED_WALK_ROOTS = 4
let cachedTextBytes = 0
let maxCachedTextBytes = MAX_CACHED_TEXT_BYTES
let maxCachedTextEntries = MAX_CACHED_TEXT_ENTRIES

let queries = 0
let filesOpened = 0
let filesFolded = 0
let cacheHits = 0

export interface TextSearchStats {
  /** Queries the module ran. */
  queries: number
  /** Files whose contents were actually read off disk. */
  filesOpened: number
  /** Files whose text was folded to lower case (a read, not a hit). */
  filesFolded: number
  /** Files answered from the kept text without opening them. */
  cacheHits: number
  cacheEntries: number
  cacheBytes: number
}

export function getTextSearchStats(): TextSearchStats {
  return { queries, filesOpened, filesFolded, cacheHits, cacheEntries: cachedText.size, cacheBytes: cachedTextBytes }
}

/** Forget every kept file. The instruments and the tests need a cold start. */
export function resetTextSearchCache(limits?: { maxBytes?: number; maxEntries?: number }): void {
  cachedText.clear()
  pathToKey.clear()
  walkOrderByRoot.clear()
  cachedTextBytes = 0
  maxCachedTextBytes = limits?.maxBytes ?? MAX_CACHED_TEXT_BYTES
  maxCachedTextEntries = limits?.maxEntries ?? MAX_CACHED_TEXT_ENTRIES
  queries = 0
  filesOpened = 0
  filesFolded = 0
  cacheHits = 0
}

function rootOrderKey(root: string): string {
  const resolved = path.resolve(root)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isInsideRoot(root: string, file: string): boolean {
  // Asked once per cached file for every eviction while the cache is full, so
  // the common case avoids path.relative, which resolves both paths. Walked
  // paths are absolute and built from the resolved root: a path under the
  // root's own prefix is inside it. Anything else keeps the exact test.
  if (file === root) return true
  if (!file.includes('..') && !root.includes('..')) {
    const prefix = root.endsWith(path.sep) ? root : root + path.sep
    const fold = process.platform === 'win32'
    const head = file.slice(0, prefix.length)
    if (file.length > prefix.length && (fold ? head.toLowerCase() === prefix.toLowerCase() : head === prefix)) {
      return true
    }
  }
  const rel = path.relative(root, file)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}

function rememberWalkOrder(rootKey: string, order: Map<string, number>): void {
  walkOrderByRoot.delete(rootKey)
  walkOrderByRoot.set(rootKey, order)
  while (walkOrderByRoot.size > MAX_TRACKED_WALK_ROOTS) {
    const oldest = walkOrderByRoot.keys().next().value
    if (oldest === undefined) break
    walkOrderByRoot.delete(oldest)
  }
}

function deleteCachedEntry(key: string): void {
  const existing = cachedText.get(key)
  if (!existing) return
  cachedText.delete(key)
  cachedTextBytes -= existing.bytes
  if (pathToKey.get(existing.path) === key) pathToKey.delete(existing.path)
}

/**
 * A file's identity, as the operating system reports it.
 *
 * `dev` and `ino` say *which* file, `size` and `mtimeNs` say *which version* —
 * the same tuple the transcript mirror and the session caches key on. A file
 * rewritten in place without its mtime moving is the one case this cannot see,
 * and it is the same assumption every other cache in this app makes.
 */
function textIdentity(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}`
}

function recallText(key: string): CachedText | undefined {
  const entry = cachedText.get(key)
  if (!entry) return undefined
  // Re-inserted so the map's order stays "least recently used first".
  cachedText.delete(key)
  cachedText.set(key, entry)
  return entry
}

/**
 * The entry to make room for.
 *
 * A text search walks the project in the same order every time, so the entry
 * that has to go is one this walk will not need. Evicting the oldest instead
 * would evict the file the walk reaches next: every file would then miss in
 * turn and the cache would re-read the whole project one file at a time — which
 * is exactly the shape it was built to remove (measured on a 59 MB checkout:
 * 5 hits of 1 479 files). An entry whose path is not in this walk's order is
 * gone; otherwise the one the walk will reach last.
 *
 * This is the policy `sessions.ts` uses for the conversation search's text, and
 * for the same reason.
 */
function evictionVictim(
  order: Map<string, number>,
  previousOrder: Map<string, number> | undefined,
  activeRoot: string
): string | undefined {
  let victim: string | undefined
  let victimOrder = -1
  let lastUnknownInRoot: string | undefined
  for (const [key, entry] of cachedText) {
    if (!isInsideRoot(activeRoot, entry.path)) return key
    const index = order.get(entry.path) ?? previousOrder?.get(entry.path)
    if (index === undefined) {
      // Never pick the LRU head for an unvisited file under the active root:
      // keep walking so we fall back to the MRU tail only if needed.
      lastUnknownInRoot = key
      continue
    }
    if (index > victimOrder) {
      victim = key
      victimOrder = index
    }
  }
  // When a prior walk recorded this root's order, an entry absent from both
  // `order` and `previousOrder` is no longer part of the walk (e.g., deleted),
  // so evict its tail first; otherwise evict the farthest file in the walk.
  if (previousOrder && lastUnknownInRoot !== undefined) return lastUnknownInRoot
  return victim ?? lastUnknownInRoot
}

/**
 * Drop entries until `bytes` more fit, under both the byte and the entry bound.
 *
 * Superseded versions of `file` are evicted before choosing any other victim so
 * editing an early file never leaves a dead version pinned in the cache.
 */
function makeRoom(
  key: string,
  file: string,
  bytes: number,
  order: Map<string, number>,
  previousOrder: Map<string, number> | undefined,
  activeRoot: string
): void {
  deleteCachedEntry(key)
  const previousKeyForPath = pathToKey.get(file)
  if (previousKeyForPath && previousKeyForPath !== key) {
    deleteCachedEntry(previousKeyForPath)
  }
  while (
    (cachedTextBytes + bytes > maxCachedTextBytes || cachedText.size >= maxCachedTextEntries) &&
    cachedText.size > 0
  ) {
    const victim = evictionVictim(order, previousOrder, activeRoot)
    if (victim === undefined || victim === key) break
    deleteCachedEntry(victim)
  }
}

function rememberText(
  key: string,
  file: string,
  folded: string,
  order: Map<string, number>,
  previousOrder: Map<string, number> | undefined,
  activeRoot: string
): void {
  const bytes = folded.length * 2
  const previousKeyForPath = pathToKey.get(file)
  if (previousKeyForPath && previousKeyForPath !== key) {
    deleteCachedEntry(previousKeyForPath)
  }
  if (bytes > maxCachedTextBytes) return
  makeRoom(key, file, bytes, order, previousOrder, activeRoot)
  cachedText.set(key, { folded, bytes, path: file })
  pathToKey.set(file, key)
  cachedTextBytes += bytes
}

/**
 * Remember that a file is skipped without reading it.
 *
 * A file over the read cap, or something that is not a regular file, is a
 * stable answer for as long as its identity holds — and in a project with
 * pictures, fonts and build output those files were otherwise walked into on
 * every query: opened through the gate, read, decoded, found to be textless and
 * thrown away. Their entries cost nothing (they have no text to keep).
 */
function rememberSkip(
  key: string,
  file: string,
  skip: 'too-big' | 'not-file',
  order: Map<string, number>,
  previousOrder: Map<string, number> | undefined,
  activeRoot: string
): void {
  makeRoom(key, file, 0, order, previousOrder, activeRoot)
  cachedText.set(key, { folded: '', skip, bytes: 0, path: file })
  pathToKey.set(file, key)
}

/**
 * Map a lower-cased query match back to its UTF-16 start and length in `raw`.
 *
 * Common lines keep the cheap `indexOf` with zero extra allocations. When a
 * Unicode case fold changes string length (e.g. `İ` -> `i\u0307`), walk code
 * points once so highlights and offsets never shift or drop the hit.
 */
export function findTextMatchInLine(
  raw: string,
  needle: string
): { start: number; length: number } | null {
  if (!needle) return null
  const folded = raw.toLowerCase()
  const at = folded.indexOf(needle)
  if (at === -1) return null
  return originalMatch(raw, folded.length, at, needle.length)
}

function originalMatch(raw: string, foldedLength: number, at: number, length: number) {
  if (foldedLength === raw.length) return { start: at, length }
  const foldedEnd = at + length
  let foldedPos = 0
  let start = -1
  let end = -1
  for (let i = 0; i < raw.length; ) {
    const codePoint = raw.codePointAt(i)!
    const step = codePoint > 0xffff ? 2 : 1
    const width = codePoint < 128 ? 1 : raw.slice(i, i + step).toLowerCase().length
    const pieceStart = foldedPos
    const pieceEnd = foldedPos + width
    if (start === -1 && pieceEnd > at) start = i
    if (pieceStart < foldedEnd && pieceEnd >= foldedEnd) {
      end = i + step
      break
    }
    foldedPos = pieceEnd
    i += step
  }
  if (start === -1 || end === -1 || end <= start) return null
  return { start, length: end - start }
}

/**
 * The hits of `needle` in one file's text, at most `perFile` of them.
 *
 * The text and its folded copy are both given: a caller that read the file
 * folds it once, and a caller answered from the cache already has both.
 */
function matchesInText(
  file: string,
  content: string,
  folded: string,
  needle: string,
  perFile: number
): TextSearchHit[] {
  let nextMatch = folded.indexOf(needle)
  if (nextMatch < 0) return []

  // Case folding can expand a character but never adds a line break. Walk
  // both sets of line boundaries only when their offsets can differ.
  const stableOffsets = folded.length === content.length
  const hits: TextSearchHit[] = []
  let lineStart = 0
  let foldedStart = 0
  let lineNumber = 1
  while (lineStart <= content.length) {
    if (hits.length >= perFile) break
    let newline = content.indexOf('\n', lineStart)
    let foldedNewline = stableOffsets ? newline : folded.indexOf('\n', foldedStart)
    while (newline !== -1 && foldedNewline < nextMatch) {
      lineStart = newline + 1
      foldedStart = foldedNewline + 1
      lineNumber += 1
      newline = content.indexOf('\n', lineStart)
      foldedNewline = stableOffsets ? newline : folded.indexOf('\n', foldedStart)
    }
    const lineEnd = newline === -1 ? content.length : newline
    // Windows line endings keep the \r; leaving it in would end the preview
    // with a stray character.
    const line = content.slice(lineStart, lineEnd)
    const raw = line.endsWith('\r') ? line.slice(0, -1) : line
    const foldedEnd = (foldedNewline === -1 ? folded.length : foldedNewline) - (line.length - raw.length)
    const match = nextMatch + needle.length <= foldedEnd
      ? originalMatch(raw, foldedEnd - foldedStart, nextMatch - foldedStart, needle.length)
      : null
    if (match) {
      // The preview drops the indentation of the line, so the match offset moves
      // with it. The offsets that go back to the renderer point into the preview.
      const trimmed = raw.trim()
      if (trimmed) {
        const offset = match.start - (raw.length - raw.trimStart().length)
        if (offset >= 0 && offset + match.length <= trimmed.length) {
          const from = offset > TEXT_PREVIEW_LEAD ? offset - TEXT_PREVIEW_LEAD : 0
          let to = Math.min(trimmed.length, from + TEXT_PREVIEW_MAX)
          // A match longer than the window keeps its length; the row then shortens
          // the rest with an ellipsis of its own.
          if (offset + match.length > to) to = Math.min(trimmed.length, offset + match.length)
          const prefix = from > 0 ? '…' : ''
          const suffix = to < trimmed.length ? '…' : ''
          const body = trimmed.slice(from, to)

          hits.push({
            path: file,
            line: lineNumber,
            column: match.start + 1,
            preview: `${prefix}${body}${suffix}`,
            matchStart: prefix.length + (offset - from),
            matchLength: match.length
          })
        }
      }
    }
    if (newline === -1 || hits.length >= perFile) break
    lineStart = newline + 1
    lineNumber += 1
    foldedStart = foldedNewline + 1
    nextMatch = folded.indexOf(needle, foldedStart)
    if (nextMatch < 0) break
  }
  return hits
}

interface FileScan {
  hits: TextSearchHit[]
  bytesRead: number
  budgetExceeded: boolean
  incomplete: boolean
}

/**
 * Find up to three matches of `needle` in one text file.
 *
 * A session or a lock file can match almost every line, and past a handful of
 * rows per file the list stops being readable — the search moves on instead.
 * A NUL byte means the file is binary, and a preview of its bytes is not
 * something the reader could use, so it is not a result.
 */
async function searchFileText(
  root: string,
  file: string,
  needle: string,
  remainingHits: number,
  remainingBytes: number,
  preResolvedRoot: string | undefined,
  superseded: () => boolean,
  deniedChecker: DeniedExternalChecker,
  order: Map<string, number>,
  previousOrder: Map<string, number> | undefined
): Promise<FileScan> {
  const perFile = Math.min(remainingHits, MAX_TEXT_HITS_PER_FILE)
  if (perFile <= 0 || remainingBytes <= 0) {
    return { hits: [], bytesRead: 0, budgetExceeded: remainingBytes <= 0, incomplete: false }
  }

  // The fast path: the same file, unchanged, whose folded text a query already
  // read. One `stat` answers "are these still the bytes that were read?" — and
  // only a file the gate once let through can be in here at all. Nothing is
  // probed while the cache is empty, so the first query of a launch costs
  // exactly what it always did.
  if (cachedText.size > 0) {
    const probe = await stat(file, { bigint: true }).catch(() => null)
    if (probe?.isFile()) {
      const probeKey = textIdentity(probe)
      const previousKeyForPath = pathToKey.get(file)
      if (previousKeyForPath && previousKeyForPath !== probeKey) {
        deleteCachedEntry(previousKeyForPath)
      }
      const kept = recallText(probeKey)
      // The identity says "the same bytes"; the path says "the same file where
      // it was read". Today's walk reports a link as neither a file nor a
      // directory, so it never yields one and this can only matter if that
      // changes — but a cache keyed by identity alone would then decide a
      // question the gate never let through, and one string compare is a cheap
      // way to make sure the gate is never skipped by an alias.
      if (kept && kept.path === file) {
        // A file that was skipped before is skipped again without the gate: its
        // identity says it is still the same picture, font or oversized file.
        if (kept.skip) {
          if (superseded()) return { hits: [], bytesRead: 0, budgetExceeded: false, incomplete: false }
          cacheHits += 1
          return {
            hits: [],
            bytesRead: 0,
            budgetExceeded: false,
            incomplete: kept.skip === 'too-big'
          }
        }
        // A needle that is not in the kept text is not in the file, and that is
        // the whole answer — no read, no content, no allocation. A file that
        // *does* contain it falls through to the read, because its previews are
        // made from its own bytes; that is at most the files that matched.
        if (kept.folded.indexOf(needle) < 0) {
          if (superseded()) return { hits: [], bytesRead: 0, budgetExceeded: false, incomplete: false }
          cacheHits += 1
          return {
            hits: [],
            bytesRead: Math.min(kept.folded.length, remainingBytes),
            budgetExceeded: false,
            incomplete: false
          }
        }
      }
    }
  }

  const opened = await openWorkspaceFile(root, file, preResolvedRoot)
  if (!opened) return { hits: [], bytesRead: 0, budgetExceeded: false, incomplete: true }
  filesOpened += 1
  let content: string
  let bytesRead = 0
  try {
    // The search is a second reader of the same workspace files, so it obeys
    // the viewer's rule: a project that is itself an agent or app-data folder
    // must not expose the credential stores (or the app's own copies of them)
    // in its result previews. The caller reports the skip as incomplete.
    const denied = deniedChecker.isDenied(opened.target, opened.stats)
    if (denied) {
      return { hits: [], bytesRead: 0, budgetExceeded: false, incomplete: true }
    }
    const stats = opened.stats
    if (!stats.isFile() || stats.size === 0n) {
      // An empty file, or something that stopped being a regular file: nothing
      // to search, and nothing that a later query has to read again.
      rememberSkip(textIdentity(stats), file, 'not-file', order, previousOrder, root)
      return { hits: [], bytesRead: 0, budgetExceeded: false, incomplete: false }
    }
    if (stats.size > BigInt(MAX_FILE_BYTES)) {
      rememberSkip(textIdentity(stats), file, 'too-big', order, previousOrder, root)
      return { hits: [], bytesRead: 0, budgetExceeded: false, incomplete: true }
    }
    if (stats.size > BigInt(remainingBytes)) {
      return { hits: [], bytesRead: 0, budgetExceeded: true, incomplete: false }
    }
    if (superseded()) return { hits: [], bytesRead, budgetExceeded: false, incomplete: false }
    const result = await readBoundedHandle(
      opened.handle,
      Math.min(MAX_FILE_BYTES, remainingBytes),
      (totalRead) => {
        bytesRead = totalRead
      },
      stats,
      'search'
    )
    // A file past the read cap is skipped rather than half-read: a hit in the
    // part that was never read would be a result the user cannot find.
    if (result?.size && result.size > remainingBytes) {
      return { hits: [], bytesRead, budgetExceeded: true, incomplete: false }
    }
    if (!result) {
      return { hits: [], bytesRead, budgetExceeded: false, incomplete: true }
    }
    if (result.size === 0) {
      return { hits: [], bytesRead, budgetExceeded: false, incomplete: false }
    }
    if (result.truncated) {
      // The file may have changed during the read. Charge the actual bytes
      // consumed before scanning on or reporting the incomplete result.
      return { hits: [], bytesRead, budgetExceeded: false, incomplete: true }
    }
    content = result.content
  } catch {
    return { hits: [], bytesRead: 0, budgetExceeded: false, incomplete: true }
  } finally {
    await opened.handle.close().catch(() => {})
  }
  if (superseded()) {
    return { hits: [], bytesRead, budgetExceeded: false, incomplete: false }
  }
  if (!content) {
    // The file decoded to no text — a picture, a font, a binary blob. That is a
    // negative answer, and it stays one while the file's identity does, which is
    // what keeps the next query from opening it again.
    rememberText(textIdentity(opened.stats), file, '', order, previousOrder, root)
    return { hits: [], bytesRead, budgetExceeded: false, incomplete: false }
  }
  const folded = content.toLowerCase()
  filesFolded += 1
  // Kept only now: the text the gate read is the text the next query reuses.
  // `stats` is the identity the open was made against, so a file that moved
  // between the read and this line is simply not kept.
  rememberText(textIdentity(opened.stats), file, folded, order, previousOrder, root)
  return { hits: matchesInText(file, content, folded, needle, perFile), bytesRead, budgetExceeded: false, incomplete: false }
}

export interface TextSearchRequest {
  /** The project's folder. */
  root: string
  /** The query as typed; it is trimmed and lower-cased here. */
  query: string
  /** The most hits to report. */
  ceiling: number
  /** True once a newer query (or a closed window) makes this one moot. */
  superseded: () => boolean
  /** The secret-store check the whole batch shares (it snapshots the stores once). */
  deniedChecker: DeniedExternalChecker
}

export interface TextSearchOutcome {
  hits: TextSearchHit[]
  truncated: boolean
}

/**
 * Search a project's files for one needle.
 *
 * The walk is the one the `@` menu already made (it is kept for a young tree),
 * so the query pays for the files' contents and not for finding them; what it
 * does not pay for twice is those contents, which `searchFileText` remembers.
 */
export async function searchWorkspaceText(request: TextSearchRequest): Promise<TextSearchOutcome> {
  const needle = request.query.trim().toLowerCase()
  if (!needle) return { hits: [], truncated: false }
  queries += 1
  const base = path.resolve(request.root)
  const rootKey = rootOrderKey(base)
  const previousOrder = walkOrderByRoot.get(rootKey)
  const realRoot = await realpath(request.root).catch(() => undefined)
  const deniedChecker = request.deniedChecker
  const ceiling = request.ceiling
  const superseded = request.superseded
  const hits: TextSearchHit[] = []
  /**
   * This walk's order, by path. The cache needs it to know which of its entries
   * the walk has already passed and which it still has to reach.
   */
  const order = new Map<string, number>()
  let scannedBytes = 0
  let truncated = false
  let stopWalk = false
  let pendingFiles: string[] = []

  const flushPending = async (): Promise<void> => {
    if (pendingFiles.length === 0 || stopWalk || superseded()) {
      pendingFiles = []
      return
    }
    const batch = pendingFiles
    pendingFiles = []
    for (let offset = 0; offset < batch.length;) {
      if (superseded() || stopWalk) return
      const remainingHits = ceiling - hits.length
      const remainingBytes = MAX_TEXT_SEARCH_SCAN_BYTES - scannedBytes
      // Reserve the worst case for each reader. Only the last reader can
      // receive less than a full file's allowance, and then it runs alone.
      const width = Math.max(1, Math.min(
        Math.floor(remainingHits / MAX_TEXT_HITS_PER_FILE),
        Math.floor(remainingBytes / MAX_FILE_BYTES),
        batch.length - offset
      ))
      const results = await Promise.all(
        batch.slice(offset, offset + width).map(file =>
          searchFileText(
            base,
            file,
            needle,
            remainingHits,
            remainingBytes,
            realRoot,
            superseded,
            deniedChecker,
            order,
            previousOrder
          )
        )
      )
      offset += width
      for (const result of results) {
        if (result.budgetExceeded) {
          truncated = true
          stopWalk = true
          return
        }
        if (result.incomplete) truncated = true
        scannedBytes += result.bytesRead
        if (result.hits.length) hits.push(...result.hits)
        if (hits.length >= ceiling) {
          truncated = true
          stopWalk = true
          return
        }
      }
    }
  }

  // Several directory iterators can call onFile concurrently. They must
  // finish charging one batch before the next reserves the same budget.
  let activeBatch: Promise<void> | undefined
  const queueFile = (file: string): boolean | Promise<boolean> => {
    if (stopWalk || superseded()) return false
    if (activeBatch) return activeBatch.then(() => queueFile(file))
    if (!order.has(file)) order.set(file, order.size)
    pendingFiles.push(file)
    if (pendingFiles.length < TEXT_SEARCH_CONCURRENCY) return true
    activeBatch = flushPending().finally(() => { activeBatch = undefined })
    return activeBatch.then(() => !stopWalk && !superseded())
  }

  // The directories are read by the shared walk (`file-search.ts`), from the list
  // the `@` menu just walked when one is young: a text search then pays for the
  // files' contents, not for walking the project again. Every file is still
  // opened through the verified gate by `searchFileText`.
  const walked = await walkProjectFiles(
    base,
    file => queueFile(file.full),
    {
      maxEntries: MAX_TEXT_SEARCH_SCAN_ENTRIES,
      superseded,
      preferKept: true,
      keep: true
    }
  )
  await flushPending()
  if (!superseded() && order.size > 0) {
    if (!stopWalk && !walked.truncated) {
      rememberWalkOrder(rootKey, order)
    } else if (!previousOrder) {
      rememberWalkOrder(rootKey, order)
    } else {
      const merged = new Map(order)
      let nextIndex = merged.size
      for (const [file] of previousOrder) {
        if (merged.size >= MAX_TEXT_SEARCH_SCAN_ENTRIES) break
        if (!merged.has(file)) merged.set(file, nextIndex++)
      }
      rememberWalkOrder(rootKey, merged)
    }
  }
  if (superseded()) return { hits: [], truncated: false }
  if (walked.truncated) truncated = true
  hits.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line)
  return { hits: hits.slice(0, ceiling), truncated }
}
