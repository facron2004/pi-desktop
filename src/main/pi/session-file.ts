import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'

/**
 * Canonical paths, remembered for the life of the process.
 *
 * `listSessions` asks for the identity of every JSONL on every refresh, and a
 * miss is synchronous disk work — `lstatSync`, then `realpathSync.native` — on
 * the main thread. A session file does not move, so the answer is kept.
 *
 * The bound is what the kept paths **cost**, not how many there are. A count
 * bound below a real library is not a bound at all: a listing walks every
 * conversation, so a walk larger than the bound evicts the entries the next
 * walk needs first, and every listing after the first paid a full round of
 * synchronous disk work — 8.2 s for a second pass over 6 000 paths, against
 * 15 ms for the same pass under the old bound of 5 000.
 */
const CANONICAL_CACHE_BYTES = 16 * 1024 * 1024
const PATH_IDENTITY_CACHE_BYTES = 8 * 1024 * 1024

/** How many times a path was not remembered and had to be resolved. */
let canonicalMisses = 0
/** How many resolutions blocked the main thread on `lstatSync`/`realpathSync`. */
let syncResolutions = 0
/** How often a path was formatted with `canonicalKnownPath` (a listing's per-file key). */
let knownPathCalls = 0

interface CachedPathIdentity {
  dev: bigint
  ino: bigint
  ctimeNs: bigint
  mtimeNs: bigint
  canonical: string
}

/** A map kept under a byte budget; the oldest entry is the first one dropped. */
interface ByteBoundedCache<K, V> {
  entries: Map<K, V>
  bytes: number
  limit: number
  sizeOf: (key: K, value: V) => number
}

/** One byte a character for the strings V8 keeps as one-byte, plus the slot. */
function pathBytes(key: string, value: string): number {
  return 96 + key.length + value.length
}

function identityBytes(key: string, value: CachedPathIdentity): number {
  return 160 + key.length + value.canonical.length
}

const canonicalCache: ByteBoundedCache<string, string> = {
  entries: new Map(),
  bytes: 0,
  limit: CANONICAL_CACHE_BYTES,
  sizeOf: pathBytes
}

const pathIdentityCache: ByteBoundedCache<string, CachedPathIdentity> = {
  entries: new Map(),
  bytes: 0,
  limit: PATH_IDENTITY_CACHE_BYTES,
  sizeOf: identityBytes
}

/** Keep an entry, and make room for it by dropping the oldest ones. */
function rememberBounded<K, V>(cache: ByteBoundedCache<K, V>, key: K, value: V): void {
  const previous = cache.entries.get(key)
  if (previous !== undefined) {
    cache.bytes -= cache.sizeOf(key, previous)
    cache.entries.delete(key)
  }
  const size = cache.sizeOf(key, value)
  while (cache.bytes + size > cache.limit && cache.entries.size > 0) {
    const oldestKey = cache.entries.keys().next().value
    if (oldestKey === undefined) break
    const oldest = cache.entries.get(oldestKey)
    if (oldest !== undefined) cache.bytes -= cache.sizeOf(oldestKey, oldest)
    cache.entries.delete(oldestKey)
  }
  cache.entries.set(key, value)
  cache.bytes += size
}

/**
 * Identity of one session JSONL file.
 *
 * Windows accepts both slash directions and treats paths as case-insensitive.
 * Two strings that name the same file must take one writer lock.
 */
export function canonicalSessionFile(file: string): string {
  const absolute = path.resolve(file)
  // A case-insensitive key merges two spellings of one file on Windows, where
  // both would resolve to the same canonical value anyway.
  const cacheKey = process.platform === 'win32' ? absolute.toLowerCase() : absolute
  const cached = canonicalCache.entries.get(cacheKey)
  if (cached !== undefined) {
    // True LRU promotion so active conversations stay hot.
    canonicalCache.entries.delete(cacheKey)
    canonicalCache.entries.set(cacheKey, cached)
    return cached
  }

  canonicalMisses += 1
  const { canonical, cacheableCanonicalFile } = resolveCanonicalPath(absolute)
  if (cacheableCanonicalFile) {
    rememberBounded(canonicalCache, cacheKey, canonical)
  }
  return canonical
}

/** What the path caches hold, how often a path had to be resolved, and how often that blocked. */
export function getSessionPathCacheStats(): {
  entries: number
  bytes: number
  misses: number
  syncResolutions: number
  knownPathCalls: number
} {
  return {
    entries: canonicalCache.entries.size,
    bytes: canonicalCache.bytes,
    misses: canonicalMisses,
    syncResolutions,
    knownPathCalls
  }
}

/**
 * The canonical key of a file directly inside a directory whose canonical form
 * is already known.
 *
 * `canonicalKnownPath` resolves, parses and normalises the whole path on every
 * call — 54 ms for the 6 000 files of one listing on the instrument's machine.
 * A listing enumerates the files of a folder it has already resolved, so the
 * folder's canonical form is computed **once** and each child is one join and a
 * case fold: the same string `canonicalKnownPath` would return for the same
 * file, at a fortieth of the cost. `tests/sessions-cache.test.ts` compares the
 * two on filesystem roots, ordinary folders and names whose case differs.
 */
export function canonicalChildPath(canonicalDir: string, name: string): string {
  const base = canonicalDir.endsWith('/') ? canonicalDir : `${canonicalDir}/`
  const combined = `${base}${name}`
  return process.platform === 'win32' ? combined.toLowerCase() : combined
}

/**
 * The canonical spelling of a path that is already known to be real.
 *
 * `canonicalPath` answers the same question by asking the filesystem — one
 * `lstatSync`, and a `realpathSync.native` when the answer is not remembered.
 * A caller that enumerated the file through a directory it already resolved
 * (`listSessions` verifies each folder below the session root before reading
 * it) already knows the answer, so this is the formatting half of
 * `canonicalPath` without the disk half: same separators, same root handling,
 * same case folding. Every cache in this module is keyed by a path in this
 * form, so the two spellings have to agree exactly.
 */
function formatCanonicalKnownPath(file: string): string {
  const resolved = path.resolve(file)
  const slashNormalized = resolved.replace(/\\/g, '/')
  const normalizedRoot = path.parse(resolved).root.replace(/\\/g, '/')
  // Preserve filesystem roots. Trimming the separator turns `/` into an empty
  // key and `C:/` into drive-relative `C:`, so the root no longer overlaps its
  // child directories in CwdGate.
  const isRoot = process.platform === 'win32'
    ? slashNormalized.toLowerCase() === normalizedRoot.toLowerCase()
    : slashNormalized === normalizedRoot
  const normalized = isRoot ? slashNormalized : slashNormalized.replace(/\/$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function canonicalKnownPath(file: string): string {
  knownPathCalls += 1
  return formatCanonicalKnownPath(file)
}

function resolveCanonicalPath(file: string): { canonical: string; cacheableCanonicalFile: boolean } {
  const absolute = path.resolve(file)
  const cacheKey = process.platform === 'win32' ? absolute.toLowerCase() : absolute
  let stat: ReturnType<typeof lstatSync> | undefined
  syncResolutions += 1
  try {
    stat = lstatSync(absolute, { bigint: true, throwIfNoEntry: false })
  } catch {
    stat = undefined
  }
  // Never serve cached paths for missing entries, symlinks/junctions, or hard-linked files
  // so replaced symlinks/directories resolve immediately.
  const isRegularSingleLinkFile = Boolean(stat && stat.isFile() && !stat.isSymbolicLink() && stat.nlink <= 1n)
  const cacheable = Boolean(stat && !stat.isSymbolicLink() && (stat.isDirectory() || stat.nlink <= 1n))
  const expectedKnown = formatCanonicalKnownPath(absolute)
  if (cacheable && stat) {
    const hit = pathIdentityCache.entries.get(cacheKey)
    if (
      hit &&
      hit.dev === stat.dev &&
      hit.ino === stat.ino &&
      hit.ctimeNs === stat.ctimeNs &&
      hit.mtimeNs === stat.mtimeNs
    ) {
      pathIdentityCache.entries.delete(cacheKey)
      pathIdentityCache.entries.set(cacheKey, hit)
      return {
        canonical: hit.canonical,
        cacheableCanonicalFile: isRegularSingleLinkFile && hit.canonical === expectedKnown
      }
    }
  }

  let resolved = absolute
  let resolvedLive = false
  try {
    resolved = realpathSync.native(resolved)
    resolvedLive = true
  } catch {
    // A draft's file may not exist yet, but its directory can be a junction.
    try { resolved = path.join(realpathSync.native(path.dirname(resolved)), path.basename(resolved)) } catch { /* use the resolved path */ }
  }
  const canonical = canonicalKnownPath(resolved)

  if (cacheable && stat && resolvedLive) {
    rememberBounded(pathIdentityCache, cacheKey, {
      dev: stat.dev,
      ino: stat.ino,
      ctimeNs: stat.ctimeNs,
      mtimeNs: stat.mtimeNs,
      canonical
    })
  }
  return {
    canonical,
    cacheableCanonicalFile: isRegularSingleLinkFile && resolvedLive && canonical === expectedKnown
  }
}

/** Resolve a live filesystem path without caching a possibly stale symlink identity. */
export function canonicalPath(file: string): string {
  return resolveCanonicalPath(file).canonical
}
