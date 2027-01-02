import { unknownCacheInput } from '../shared/cache-usage'
import { contextSnapshot, savedContextMessages } from './session-context'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants, createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, stat, unlink, writeFile, type FileHandle } from 'node:fs/promises'
import type { Dirent, Stats } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { StringDecoder } from 'node:string_decoder'
import os from 'node:os'
import path from 'node:path'
import {
  GOAL_CONTINUE_CUSTOM_TYPE,
  MAX_SEARCH_QUERY_LENGTH,
  RUN_START_CUSTOM_TYPE,
  MAX_SIDE_CHAT_REFERENCES,
  MAX_SIDE_CHAT_SNIPPET_CHARS,
  SIDE_CHAT_DIR_NAME,
  SIDE_CHAT_META_ENTRY_TYPE,
  SIDE_CHAT_TURN_META_ENTRY_TYPE,
  TASK_MODE_STATUS_KEY,
  isSideSessionKey
} from '@shared/types'
import { isAgentMode, readGoalState } from '@shared/task-mode-state'
import type {
  AgentMessage,
  AggregatedUsageStats,
  DailyUsageStat,
  ModelUsageStat,
  PeriodUsage,
  SessionMeta,
  SessionSearchHit,
  SessionTaskMode,
  SideChatReference,
  TokenUsageMetrics,
  Usage
} from '@shared/types'
import { canonicalChildPath, canonicalKnownPath, canonicalSessionFile } from './pi/session-file'
import { isScratchSessionCwd } from './scratch-path'
import { normalizeAgentDirectory } from './workspace-files'

/** What the canonical-path cache holds, for diagnostics and the perf gate. */
export { getSessionPathCacheStats } from './pi/session-file'
import {
  EXTERNAL_CONTEXT_ENTRY,
  EXTERNAL_CONTEXT_CHECKED_ENTRY,
  EXTERNAL_CONTEXT_CLASSIFICATION_VERSION,
  EXTERNAL_CONTEXT_UNKNOWN_ENTRY,
  EXTERNAL_TOOL_OVERRIDE_ENTRY,
  LOCAL_TOOL_NAMES
} from './memory/policy'

/**
 * Bytes of one session a read may hold at once.
 *
 * A larger file is not dropped: its transcript is read from the tail, so the
 * newest conversation is still openable. Metadata comes from bounded windows
 * at both ends instead of the whole file.
 */
const MAX_SESSION_BYTES = 24 * 1024 * 1024
/** Maximum look-back when a trailing JSONL record consumes the whole tail window. */
const MAX_OVERSIZED_RECORD_SCAN_BYTES = 64 * 1024 * 1024
/** A long session's header and first prompt come from its head. */
const MAX_META_HEAD_BYTES = 2 * 1024 * 1024
/** Its newest name, model and timestamps come from its tail. */
const MAX_META_TAIL_BYTES = 1 * 1024 * 1024
/** How far back metadata may be looked for when the tail window misses it. */
const MAX_META_METADATA_SCAN_BYTES = 16 * 1024 * 1024
/**
 * Bytes of one session a direct search reads.
 *
 * A shorter session is scanned in place; a longer one is searched through its
 * index, so the cap no longer decides whether its content is reachable.
 */
const MAX_SEARCH_FILE_BYTES = 8 * 1024 * 1024
/**
 * A conversation this large is worth an extracted-text sidecar.
 *
 * The sidecar costs one pass over the conversation to build and then answers
 * every later query, on this launch and the next, from a fraction of the
 * bytes. A conversation under this size is cheaper to scan than to keep: the
 * parse is a few milliseconds, and a library of thousands of tiny chats would
 * otherwise fill — and prune — the sidecar folder on every query.
 *
 * The threshold used to be `MAX_SEARCH_FILE_BYTES`, which meant every
 * conversation between 256 KB and 8 MB was parsed from JSONL again on every
 * launch: on a real 156-conversation library the 48 files over 256 KB alone put
 * 243 MB back in front of every query.
 *
 * Lowering it further was measured and is not worth it: at 64 KB the library
 * had 126 sidecars instead of 48 and a launch's query went *up* (about 900 ms
 * against 700 ms), because one sidecar is five or six file operations and
 * parsing a 100 KB conversation is cheaper than loading a sidecar for it.
 */
const SEARCH_INDEX_MIN_SOURCE_BYTES = 256 * 1024
/**
 * Bytes of source and searchable text one full-text search may process.
 *
 * A cold build can read 64 MB of source; a cold reload can read one 64 MB
 * sidecar. Both share the remaining allowance with extracted-text scanning.
 * The newest sessions are searched first, so this bounds an expensive query
 * that finds no hits.
 */
const MAX_SEARCH_TOTAL_BYTES = 128 * 1024 * 1024
// Bound concurrent candidate metadata lookups during full-history search.
const MAX_CONCURRENT_SEARCH_CANDIDATE_READS = 16
/**
 * How many conversations one search scans at a time.
 *
 * The candidates are separate files and each one is a sidecar read plus a text
 * match, so a library of a hundred conversations used to pay a hundred
 * sequential reads before the first row appeared.
 */
const MAX_CONCURRENT_SEARCH_SCAN_WORKERS = 6
/**
 * A session longer than this is searched through a per-session index.
 *
 * Building the index costs one pass over the JSONL; every later keystroke
 * scans only the user/assistant text, which is a fraction of the file. The
 * index is stored under the app's data folder and updated by reading the
 * appended region, so a growing conversation does not replay its history.
 */
const MAX_INDEX_FILE_BYTES = 64 * 1024 * 1024
/**
 * Snapshots kept in memory, so a query does not re-read the index from disk.
 *
 * This used to be eight, which meant a library of a hundred conversations read
 * ninety-two sidecars again on every query — the first query's work was thrown
 * away one keystroke later. The byte budget below is the real bound (a snapshot
 * is the conversation's indexed tail window, not the whole file); the count only
 * mirrors the folder's own limit, so what the library holds can stay in memory.
 */
const MAX_CACHED_SEARCH_INDEXES = 512
/** A count cap alone lets eight large sessions retain over a gigabyte of text. */
const MAX_CACHED_SEARCH_INDEX_BYTES = 64 * 1024 * 1024
/** Persisted indexes are disposable; cap both their total size and file count. */
const MAX_SEARCH_INDEX_DISK_BYTES = 512 * 1024 * 1024
const MAX_SEARCH_INDEX_FILES = 512
/** A cold search never loads one index sidecar larger than the source scan window. */
const MAX_SEARCH_INDEX_FILE_BYTES = 64 * 1024 * 1024
const SEARCH_INDEX_SCAN_CHUNK_CHARS = 1024 * 1024
/** A changed shape must rebuild instead of being read as the old one. */
const SEARCH_INDEX_VERSION = 9
const SEARCH_INDEX_FILE_MAGIC = `pi-desktop-search-index-v${SEARCH_INDEX_VERSION}\n`
const SEARCH_INDEX_SOURCE_HEADER_BYTES = 4 * 1024
const LF = 0x0a
const CR = 0x0d
const CHUNK_SIZE = 64 * 1024
/**
 * Read size for session JSONL scans.
 *
 * 64 KB kept a large record split across many reads: every piece of a line that
 * crossed a boundary was held and then copied again by `Buffer.concat`, and each
 * piece was decoded on its own. Real conversations store tool results of about
 * 1 MB per line, so a 2 MB read keeps most records inside one buffer. The bytes
 * and the line boundaries are the same; only the number of reads changes.
 */
const JSONL_READ_CHUNK_SIZE = 2 * 1024 * 1024
/**
 * What the kept conversation metadata may cost.
 *
 * The bound is bytes, not entries. A listing walks every conversation, so a
 * count bound below a real library made every listing after the first read the
 * whole library again — 13.9 s for a second listing of 6 000 conversations,
 * against 190 ms for 1 500 under the old bound of 2 000 entries. One
 * conversation's metadata costs about 970 bytes with everything that keeps it,
 * so this holds a library of roughly 33 000.
 */
const MAX_SESSION_META_CACHE_BYTES = 32 * 1024 * 1024
/** What the append states that extend that metadata may cost. */
const MAX_SESSION_APPEND_STATE_BYTES = 8 * 1024 * 1024
const MAX_CONCURRENT_SESSION_META_READS = 12
/** Workspace folders listed at once; each folder still caps its own file reads. */
const MAX_CONCURRENT_WORKSPACE_DIRECTORIES = 4
/** The usage cache keeps per-message projections, so it is bounded by source bytes. */
const MAX_USAGE_CACHE_SOURCE_BYTES = 32 * 1024 * 1024
const MAX_CACHED_SESSION_MESSAGE_FILES = 12
const MAX_CACHED_SESSION_MESSAGE_BYTES = MAX_SESSION_BYTES
const TOOL_OUTPUT_TAIL_FIRST_BYTES = 4 * 1024 * 1024

interface SessionHeader {
  type: 'session'
  id: string
  timestamp?: string
  cwd?: string
}

// A clone/fork carries the original's tool outputs. Never infer ownership
// from those, from a renamed copy, or from a tail missing its header.
function originalSession(file: string, header: BaseEntry | null | undefined): boolean {
  return header?.type === 'session' && typeof header.id === 'string' && !!header.id &&
    !('parentSession' in header) && path.basename(file).endsWith('_' + header.id + '.jsonl')
}

interface BaseEntry {
  type: string
  id?: string
  parentId?: string | null
  timestamp?: string
}

interface TreeEntry extends BaseEntry {
  message?: AgentMessage
}

export interface SessionCacheEntry {
  identity: string
  mtime: number
  size: number
  meta: SessionMeta
}

/**
 * What an append needs to extend a conversation's metadata.
 *
 * The metadata scan reads the whole file because it wants the message count
 * and the branch shape. Pi appends a turn at a time, so the file is nearly
 * always the same conversation with a few records at the end — and those
 * records carry their own parents, so the chain says whether they continue the
 * branch the count was taken from or fork away from it.
 */
interface SessionAppendState {
  /** The file this state was taken from, by identity. */
  identity: string
  /** How many bytes the scan had read. */
  size: number
  /** The id of the branch's last entry: the one the next record hangs on. */
  leafId: string | undefined
  /** How many messages the branch holds. */
  messageCount: number
  /** The name the branch carries, if any. */
  name?: string
  /** The model the branch carries, if any. */
  model?: string
  /** The timestamp of the branch's last entry. */
  timestamp?: string
}

/** The last scan of each conversation, kept so an append can extend it. */
const sessionAppendStates = new Map<string, SessionAppendState>()
let sessionAppendStateBytes = 0
/** How many metadata reads took the append path, and how many read the file. */
let sessionMetaAppends = 0
let sessionMetaScans = 0
/** How many session files the layer opened, and how many `realpath` calls it made doing so. */
let sessionFileOpens = 0
let sessionPathVerifications = 0

interface SessionFileStats {
  size: number
  mtimeMs: number
  identity?: string
}

const sessionMetaCache = new Map<string, SessionCacheEntry>()
let sessionMetaCacheBytes = 0
/** Bumped whenever the kept metadata changes, so the index writes only real news. */
let sessionMetaRevision = 0
/**
 * Whether the index on disk no longer describes what this process knows.
 *
 * The revision alone cannot say: admitting a row from the index *was* written
 * there, while a parsed file was not. On a library larger than a few hundred
 * conversations the difference is a multi-megabyte write on every launch that
 * changed nothing, so the two are told apart — a restored row does not dirty the
 * index, a parsed one, a removal, a rename and an eviction do.
 */
let sessionIndexDirty = false

/**
 * A counter that moves whenever a conversation's metadata does.
 *
 * The phone's activity poll uses it as the cheap half of its cache signature: an
 * unchanged revision means the listing would answer what it answered last time.
 */
export function getSessionRevision(): number {
  return sessionMetaRevision
}
/** The budget in force; a test lowers it to watch an eviction happen. */
let sessionMetaCacheLimit = MAX_SESSION_META_CACHE_BYTES

/** What one kept conversation costs: its strings, a byte a character, and the slot. */
function sessionMetaEntryBytes(key: string, entry: SessionCacheEntry): number {
  const meta = entry.meta
  let bytes = 256 + key.length + entry.identity.length
  for (const value of [meta.id, meta.file, meta.cwd, meta.name, meta.preview, meta.model]) {
    if (typeof value === 'string') bytes += 32 + value.length
  }
  return bytes
}

function appendStateBytes(key: string, state: SessionAppendState): number {
  let bytes = 192 + key.length + state.identity.length + (state.leafId?.length ?? 0)
  for (const value of [state.name, state.model, state.timestamp]) {
    if (typeof value === 'string') bytes += 32 + value.length
  }
  return bytes
}

/** Drop one conversation's metadata, and what it cost. */
function forgetSessionMeta(key: string, restored = false): void {
  const cached = sessionMetaCache.get(key)
  if (cached) {
    sessionMetaCacheBytes -= sessionMetaEntryBytes(key, cached)
    sessionMetaRevision += 1
    // A row that the index already holds leaving the cache is news for the file
    // (there is one row fewer to write back); a restore that re-inserts the same
    // key is not.
    if (!restored) sessionIndexDirty = true
  }
  sessionMetaCache.delete(key)
}

/** Drop one conversation's append state, and what it cost. */
function forgetAppendState(key: string): void {
  const state = sessionAppendStates.get(key)
  if (state) sessionAppendStateBytes -= appendStateBytes(key, state)
  sessionAppendStates.delete(key)
}

/** Keep one append state, and make room for it by dropping the oldest ones. */
function recordAppendState(key: string, state: SessionAppendState): void {
  forgetAppendState(key)
  const bytes = appendStateBytes(key, state)
  while (sessionAppendStateBytes + bytes > MAX_SESSION_APPEND_STATE_BYTES && sessionAppendStates.size > 0) {
    const oldestKey = sessionAppendStates.keys().next().value
    if (oldestKey === undefined) break
    forgetAppendState(oldestKey)
  }
  sessionAppendStates.set(key, state)
  sessionAppendStateBytes += bytes
}
const inFlightReads = new Map<string, Promise<SessionMeta | null>>()
// Reuse messages parsed for the sidebar, while keeping memory bounded.
/**
 * What an append needs to extend a conversation's projection.
 *
 * The projection reads the whole file because it wants the active branch:
 * the records' parents say which of them the conversation is on. Pi appends a
 * turn at a time, so the file is nearly always the same conversation with a
 * few records at the end — and those records carry their own parents, so the
 * chain says whether they continue the branch or fork away from it.
 */
interface ConversationAppendState {
  /** The branch's last entry: the one the next record hangs on. */
  leafId: string | undefined
  /** Side-chat references waiting for the next user message. */
  pendingSideRefs: SideChatReference[] | undefined
  /** The index of the last user message without an assistant reply. */
  unansweredUserIndex: number
  /** The branch carries an external-context mark that could not be classified. */
  contextUnknown: boolean
}

const sessionMessagesCache = new Map<
  string,
  SessionConversationRead & {
    identity: string
    mtime: number
    size: number
    cacheBytes: number
    append?: ConversationAppendState
  }
>()
let sessionMessagesCacheBytes = 0
/** How many conversation reads took the append path, and how many read the file. */
let sessionConversationAppends = 0
let sessionConversationReads = 0

type RecordedUsage = Partial<Omit<Usage, 'cost'>> & { cost?: number | { total?: number } }

interface CachedFileUsage {
  identity: string
  mtime: number
  size: number
  sessionId: string
  parentSessionKey?: string
  timestamps: number[]
  metrics: Array<{
    entryKey?: string
    ts: number
    model: string
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    total: number
    cost: number
    messageCount: 0 | 1
  }>
}

const usageCache = new Map<string, CachedFileUsage>()
let usageCacheSourceBytes = 0

function deleteCachedUsage(key: string): void {
  deletePersistedUsage(key)
  forgetMemoryUsage(key)
}

/** Drop the in-memory copy only: the bound of that map says nothing about the index. */
function forgetMemoryUsage(key: string): void {
  const cached = usageCache.get(key)
  if (!cached) return
  usageCache.delete(key)
  usageCacheSourceBytes = Math.max(0, usageCacheSourceBytes - cached.size)
}

function cacheUsage(key: string, value: CachedFileUsage): void {
  deleteCachedUsage(key)
  if (value.size > MAX_USAGE_CACHE_SOURCE_BYTES) return
  while (usageCacheSourceBytes + value.size > MAX_USAGE_CACHE_SOURCE_BYTES) {
    const oldestKey = usageCache.keys().next().value
    if (oldestKey === undefined) break
    // Making room in memory must not throw away the reading the next launch
    // would have answered from: the two bounds measure different things.
    forgetMemoryUsage(oldestKey)
  }
  usageCache.set(key, value)
  usageCacheSourceBytes += value.size
}

export function getUsageCacheStats(): { entries: number; sourceBytes: number } {
  return { entries: usageCache.size, sourceBytes: usageCacheSourceBytes }
}

/**
 * The Usage page's per-file reading, remembered across launches.
 *
 * The totals read every conversation, and the in-memory cache is bounded by
 * the **source** bytes it came from, so a library of hundreds of megabytes
 * keeps almost none of it: the page cost about two seconds on a 251 MB library
 * every time it opened. The per-file reading is small even when the file is
 * large — one record per billed message, not per byte — and it is keyed by the
 * same identity, mtime and size every other cache here trusts, so it is kept
 * beside the app's data and re-validated against a single `lstat` a file.
 *
 * Entries are stored as tuples: the whole reading of the developer's real
 * library is about 4 800 records, and the tuple form is what keeps that file
 * under a megabyte instead of several.
 */
const MAX_USAGE_INDEX_BYTES = 32 * 1024 * 1024
/** A pathological conversation must not turn one entry into the whole index. */
const MAX_USAGE_INDEX_TIMESTAMPS_PER_FILE = 50_000
const MAX_USAGE_INDEX_METRICS_PER_FILE = 20_000
const USAGE_INDEX_SAVE_DELAY_MS = 2_000
let usageIndexFile: string | null = null
let usageIndexLoad: Promise<void> | null = null
/** Which index is in force: a read that finishes late must not replace a newer one. */
let usageIndexGeneration = 0
/** What the last launch's index holds, until this run validates an entry. */
let usageIndex = new Map<string, CachedFileUsage>()
let usageIndexTimer: ReturnType<typeof setTimeout> | undefined
let usageIndexRevision = 0
let usageIndexSavedRevision = -1

/** One persisted reading, as stored: [key, identity, mtime, size, sessionId, parent, timestamps, metrics]. */
type StoredUsageEntry = [
  string,
  string,
  number,
  number,
  string,
  string | undefined,
  number[],
  Array<[number, string, number, number, number, number, number, number, 0 | 1, string?]>
]

/** Point the Usage page's index at the app's own data folder; null turns it off. */
export function configureUsageIndex(file: string | null): void {
  usageIndexFile = file && file.trim() ? path.resolve(file.trim()) : null
  usageIndexLoad = null
  usageIndex = new Map()
  aggregatedUsageCache = null
  sessionInvalidationVersion += 1
  if (usageIndexTimer) {
    clearTimeout(usageIndexTimer)
    usageIndexTimer = undefined
  }
  usageIndexRevision += 1
  usageIndexSavedRevision = -1
  usageIndexGeneration += 1
  if (usageIndexFile) {
    usageIndexLoad = loadUsageIndex(usageIndexFile, usageIndexGeneration)
  }
}

/** What the persisted index holds, for diagnostics and tests. */
export function getUsageIndexStats(): { entries: number; bytes: number; loaded: boolean } {
  return { entries: usageIndex.size, bytes: usageIndexBytes(), loaded: usageIndexLoad !== null }
}

function usageIndexBytes(): number {
  return Buffer.byteLength(JSON.stringify(serializeUsageIndex()), 'utf8')
}

function serializeUsageIndex(): { version: 1; entries: StoredUsageEntry[] } {
  const entries: StoredUsageEntry[] = []
  for (const [key, value] of usageIndex) {
    if (value.timestamps.length > MAX_USAGE_INDEX_TIMESTAMPS_PER_FILE) continue
    if (value.metrics.length > MAX_USAGE_INDEX_METRICS_PER_FILE) continue
    entries.push([
      key,
      value.identity,
      value.mtime,
      value.size,
      value.sessionId,
      value.parentSessionKey,
      value.timestamps,
      value.metrics.map((metric) => [
        metric.ts,
        metric.model,
        metric.input,
        metric.output,
        metric.cacheRead,
        metric.cacheWrite,
        metric.total,
        metric.cost,
        metric.messageCount,
        metric.entryKey
      ])
    ])
  }
  return { version: 1, entries }
}

const finiteNonNegative = (value: unknown): number | null => {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

/** One stored reading, or null when the entry is not one this version reads. */
function readStoredUsageEntry(value: unknown): [string, CachedFileUsage] | null {
  if (!Array.isArray(value) || value.length !== 8) return null
  const [key, identity, mtime, size, sessionId, parentSessionKey, timestamps, metrics] = value as unknown[]
  if (typeof key !== 'string' || !path.isAbsolute(key) || !key.toLowerCase().endsWith('.jsonl')) return null
  if (typeof identity !== 'string' || typeof sessionId !== 'string' || !sessionId) return null
  const safeMtime = finiteNonNegative(mtime)
  const safeSize = finiteNonNegative(size)
  if (safeMtime === null || safeSize === null) return null
  if (!Array.isArray(timestamps) || timestamps.length > MAX_USAGE_INDEX_TIMESTAMPS_PER_FILE) return null
  if (!Array.isArray(metrics) || metrics.length > MAX_USAGE_INDEX_METRICS_PER_FILE) return null
  const safeTimestamps: number[] = []
  for (const timestamp of timestamps) {
    const parsed = finiteNonNegative(timestamp)
    if (parsed === null) return null
    safeTimestamps.push(parsed)
  }
  const safeMetrics: CachedFileUsage['metrics'] = []
  for (const entry of metrics) {
    if (!Array.isArray(entry) || entry.length < 9 || entry.length > 10) return null
    const [ts, model, input, output, cacheRead, cacheWrite, total, cost, messageCount, entryKey] = entry as unknown[]
    const numbers = [ts, input, output, cacheRead, cacheWrite, total, cost].map(finiteNonNegative)
    if (numbers.some((number) => number === null)) return null
    if (typeof model !== 'string' || model.length > 200) return null
    if (messageCount !== 0 && messageCount !== 1) return null
    if (entryKey !== undefined && (typeof entryKey !== 'string' || entryKey.length > 600)) return null
    safeMetrics.push({
      ts: numbers[0]!,
      model,
      input: numbers[1]!,
      output: numbers[2]!,
      cacheRead: numbers[3]!,
      cacheWrite: numbers[4]!,
      total: numbers[5]!,
      cost: numbers[6]!,
      messageCount,
      ...(entryKey === undefined ? {} : { entryKey })
    })
  }
  const parent = typeof parentSessionKey === 'string' && parentSessionKey ? parentSessionKey : undefined
  return [
    key,
    {
      identity,
      mtime: safeMtime,
      size: safeSize,
      sessionId,
      ...(parent ? { parentSessionKey: parent } : {}),
      timestamps: safeTimestamps,
      metrics: safeMetrics
    }
  ]
}

async function loadUsageIndex(file: string, generation: number): Promise<void> {
  let raw: string
  try {
    const stats = await stat(file)
    if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_USAGE_INDEX_BYTES) return
    raw = await readFile(file, 'utf8')
  } catch {
    // No index yet, or it is not ours to read: the page does the work again.
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return
  }
  if (!parsed || typeof parsed !== 'object') return
  const payload = parsed as { version?: unknown; entries?: unknown }
  if (payload.version !== 1 || !Array.isArray(payload.entries)) return
  const entries = new Map<string, CachedFileUsage>()
  for (const value of payload.entries) {
    const entry = readStoredUsageEntry(value)
    if (entry) entries.set(entry[0], entry[1])
  }
  // A reconfigure while this read was in flight owns the map now.
  if (generation !== usageIndexGeneration) return
  usageIndex = entries
}

/** The reading the last launch left for this file, if any. */
function persistedUsage(key: string): CachedFileUsage | undefined {
  return usageIndex.get(key)
}

/** Keep a reading for the next launch. */
function rememberPersistedUsage(key: string, value: CachedFileUsage): void {
  usageIndex.delete(key)
  usageIndex.set(key, value)
  usageIndexRevision += 1
}

function deletePersistedUsage(key: string): void {
  if (usageIndex.delete(key)) usageIndexRevision += 1
}

/** Wait for the configured index to be read before walking the library. */
async function awaitUsageIndex(): Promise<void> {
  if (usageIndexLoad) await usageIndexLoad
}

/** Schedule a write of the index; a burst of Usage opens writes once. */
function scheduleUsageIndexSave(): void {
  if (!usageIndexFile) return
  if (usageIndexTimer) clearTimeout(usageIndexTimer)
  const timer = setTimeout(() => {
    usageIndexTimer = undefined
    void saveUsageIndex()
  }, USAGE_INDEX_SAVE_DELAY_MS)
  // A pending write is not a reason for the process to stay alive.
  timer.unref?.()
  usageIndexTimer = timer
}

let usageIndexSaveInFlight: Promise<void> | null = null

function saveUsageIndex(): Promise<void> {
  const run = async (): Promise<void> => {
    while (true) {
      const file = usageIndexFile
      const generation = usageIndexGeneration
      if (!file) return
      const revision = usageIndexRevision
      if (revision === usageIndexSavedRevision) return
      const payload = JSON.stringify(serializeUsageIndex())
      if (Buffer.byteLength(payload, 'utf8') > MAX_USAGE_INDEX_BYTES) return
      const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
      try {
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(temp, payload, 'utf8')
        if (usageIndexFile !== file || usageIndexGeneration !== generation) {
          await unlink(temp).catch(() => {})
          continue
        }
        await rename(temp, file)
        if (usageIndexGeneration === generation) {
          usageIndexSavedRevision = revision
        }
      } catch {
        await unlink(temp).catch(() => {})
        // A failed write costs the next launch its warm page, not this one.
        if (usageIndexGeneration === generation) usageIndexSavedRevision = -1
        return
      }
      if (usageIndexRevision === revision && usageIndexGeneration === generation) return
    }
  }

  const chained = (usageIndexSaveInFlight ?? Promise.resolve()).then(run, run)
  usageIndexSaveInFlight = chained
  void chained.finally(() => {
    if (usageIndexSaveInFlight === chained) usageIndexSaveInFlight = null
  })
  return chained
}

/** Write the index now instead of waiting out the debounce (tests and shutdown). */
export async function flushUsageIndex(): Promise<void> {
  if (usageIndexTimer) {
    clearTimeout(usageIndexTimer)
    usageIndexTimer = undefined
  }
  await usageIndexLoad
  await saveUsageIndex()
}

/** One searchable message of a large session, with the lower-case copy kept for queries. */
interface SearchIndexEntry {
  id?: string
  role: 'user' | 'assistant'
  /** Ordinal among user/assistant messages scanned into this index window. */
  index: number
  /** Byte offsets in the session JSONL, used to drop entries outside the tail window. */
  startOffset: number
  endOffset: number
  text: string
  lower: string
}

interface SearchIndexSnapshot {
  version: number
  /** Canonical path the index was built for. */
  file: string
  /** Filesystem identity prevents a same-size replacement reusing this index. */
  identity: string
  sourceHeaderHash?: string
  sessionId: string
  cwd: string
  name?: string
  preview: string
  /** End offset of the last complete JSONL record indexed by this snapshot. */
  indexedSize: number
  /** File size this snapshot was checked against, including any incomplete tail. */
  sourceSize: number
  /** Start of the indexed tail window in the source JSONL. */
  indexedFrom: number
  mtime: number
  /** User/assistant messages counted so far, including ones with no text. */
  messageIndex: number
  /** Sidecar version on disk, which can lag behind this in-memory snapshot. */
  lastPersisted?: { at: number; sourceSize: number }
  entries: SearchIndexEntry[]
}

type SearchIndexHeader = Omit<SearchIndexSnapshot, 'entries' | 'messageIndex' | 'lastPersisted'> & {
  messageIndex?: number
}

class SearchIndexTooLargeError extends Error {}

interface SearchIndexLoad {
  snapshot: SearchIndexSnapshot | null
  /** Source JSONL bytes read to build or extend the index in this call. */
  sourceBytesRead: number
  /** Persisted index bytes loaded in this call. */
  indexBytesRead: number
}

/** Folder the index files live in; null means large sessions are not indexed. */
let searchIndexDir: string | null = null
const searchIndexCache = new Map<string, SearchIndexSnapshot>()
const searchIndexCacheWeights = new Map<string, number>()
let searchIndexCacheBytes = 0
/** Sidecar files opened for a query, so a warm cache can prove it read nothing. */
let searchIndexSidecarReads = 0
const inFlightSearchIndexes = new Map<string, {
  size: number
  mtime: number
  task: Promise<SearchIndexLoad>
  cancellation: { cancelled: boolean }
}>()
let searchIndexPruneQueue = Promise.resolve()
let autoPruneWritesSinceLastPrune = 0
let lastAutoPruneAt = 0
const activeSearchIndexTemps = new Set<string>()
/** An extension rewrites the whole sidecar, so it is persisted in batches. */
const SEARCH_INDEX_PERSIST_MIN_BYTES = 1 * 1024 * 1024
const SEARCH_INDEX_PERSIST_MIN_MS = 30_000

function removeCachedSearchIndex(indexPath: string): void {
  searchIndexCache.delete(indexPath)
  const weight = searchIndexCacheWeights.get(indexPath)
  if (weight !== undefined) searchIndexCacheBytes = Math.max(0, searchIndexCacheBytes - weight)
  searchIndexCacheWeights.delete(indexPath)
}

function clearSearchIndexCache(): void {
  searchIndexCache.clear()
  searchIndexCacheWeights.clear()
  searchIndexCacheBytes = 0
  autoPruneWritesSinceLastPrune = 0
}

function estimateSearchIndexMemory(snapshot: SearchIndexSnapshot): number {
  let bytes = 512 + (snapshot.file.length + snapshot.identity.length + (snapshot.sourceHeaderHash?.length ?? 0) +
    snapshot.sessionId.length + snapshot.cwd.length) * 2
  if (snapshot.name) bytes += snapshot.name.length * 2
  bytes += snapshot.preview.length * 2
  for (const entry of snapshot.entries) {
    // Two UTF-16 string copies plus a conservative allowance for the entry and
    // its array/map bookkeeping.
    bytes += 256 + (entry.text.length + entry.lower.length + (entry.id?.length ?? 0)) * 2
  }
  return bytes
}

function cacheSearchIndex(indexPath: string, snapshot: SearchIndexSnapshot): void {
  removeCachedSearchIndex(indexPath)
  const weight = estimateSearchIndexMemory(snapshot)
  if (weight > MAX_CACHED_SEARCH_INDEX_BYTES) return

  while (
    searchIndexCache.size >= MAX_CACHED_SEARCH_INDEXES ||
    searchIndexCacheBytes + weight > MAX_CACHED_SEARCH_INDEX_BYTES
  ) {
    const oldest = searchIndexCache.keys().next().value
    if (oldest === undefined) break
    removeCachedSearchIndex(oldest)
  }
  searchIndexCache.set(indexPath, snapshot)
  searchIndexCacheWeights.set(indexPath, weight)
  searchIndexCacheBytes += weight
}

/**
 * The snapshot this launch already loaded for a conversation, if the walk's
 * fresh metadata still matches it.
 *
 * A hit means the conversation needs no open: the walk read its identity and
 * modification time a moment ago, which is exactly what the snapshot was checked
 * against, so a query can be answered from memory.
 */
function cachedSearchSnapshot(
  file: string,
  identity: string,
  size: number,
  mtime: number
): SearchIndexSnapshot | null {
  const indexPath = searchIndexPath(file)
  if (!indexPath) return null
  const cached = searchIndexCache.get(indexPath)
  if (!cached || cached.identity !== identity || cached.sourceSize !== size || cached.mtime !== mtime) return null
  // Touch it the way a use does, so the entry that makes room is the oldest.
  cacheSearchIndex(indexPath, cached)
  return cached
}

/** Cache footprint and active index-build count for diagnostics and tests. */
export function getSessionSearchIndexCacheStats(): {
  entries: number
  estimatedBytes: number
  inFlight: number
  reads: number
} {
  return {
    entries: searchIndexCache.size,
    estimatedBytes: searchIndexCacheBytes,
    inFlight: inFlightSearchIndexes.size,
    reads: searchIndexSidecarReads
  }
}

async function pruneSearchIndexDirectory(dir: string, maxBytes: number): Promise<void> {
  await secureSearchIndexDirectory(dir)
  let names
  try {
    names = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }

  const files: Array<{ file: string; size: number; mtimeMs: number }> = []
  for (const entry of names) {
    if (!entry.isFile() || (!entry.name.endsWith('.json') && !entry.name.endsWith('.tmp'))) continue
    const file = path.join(dir, entry.name)
    // A live writer still needs its temporary file for the atomic rename.
    if (activeSearchIndexTemps.has(file)) continue
    try {
      const info = await stat(file)
      if (info.isFile()) files.push({ file, size: info.size, mtimeMs: info.mtimeMs })
    } catch {
      /* a sidecar that vanished during the scan is already gone */
    }
  }

  let totalBytes = files.reduce((total, file) => total + file.size, 0)
  let remainingFiles = files.length
  if (totalBytes <= maxBytes && remainingFiles <= MAX_SEARCH_INDEX_FILES) return
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.file.localeCompare(b.file))
  for (const file of files) {
    if (totalBytes <= maxBytes && remainingFiles <= MAX_SEARCH_INDEX_FILES) break
    try {
      await unlink(file.file)
      totalBytes -= file.size
      remainingFiles -= 1
      removeCachedSearchIndex(file.file)
    } catch {
      /* keep going; indexes are recoverable and pruning is best-effort */
    }
  }
}

/** Session text in an index is sensitive; keep existing sidecars owner-only. */
async function secureSearchIndexDirectory(dir: string): Promise<void> {
  if (process.platform === 'win32') return
  await chmod(dir, 0o700).catch(() => {})
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isFile() || (!entry.name.endsWith('.json') && !entry.name.endsWith('.tmp'))) continue
    await chmod(path.join(dir, entry.name), 0o600).catch(() => {})
  }
}

/** A cold query can race startup pruning, so secure the sidecar before reading it. */
async function secureSearchIndexFile(indexPath: string): Promise<boolean> {
  if (process.platform === 'win32') return true
  try {
    const info = await lstat(indexPath)
    if (!info.isFile()) return false
    if ((info.mode & 0o077) !== 0) await chmod(indexPath, 0o600)
    const secured = await stat(indexPath)
    return (secured.mode & 0o077) === 0
  } catch {
    return false
  }
}

/** Prune disposable sidecars; the optional limit keeps the policy testable. */
export async function pruneSessionSearchIndexFiles(
  maxBytes = MAX_SEARCH_INDEX_DISK_BYTES
): Promise<void> {
  const dir = searchIndexDir
  if (!dir) return
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : MAX_SEARCH_INDEX_DISK_BYTES
  const task = searchIndexPruneQueue.then(() => pruneSearchIndexDirectory(dir, limit))
  searchIndexPruneQueue = task.catch(() => {})
  await task
}

/**
 * Point the large-session index at a folder (the app's own data folder).
 * Passing null turns indexing off, which is also how tests isolate themselves.
 */
export function configureSessionSearchIndex(dir: string | null): void {
  searchIndexDir = dir && dir.trim() ? path.resolve(dir.trim()) : null
  clearSearchIndexCache()
  searchCandidatesCache = null
  sessionInvalidationVersion += 1
  for (const build of inFlightSearchIndexes.values()) build.cancellation.cancelled = true
  inFlightSearchIndexes.clear()
  searchIndexWarmGeneration += 1
  searchIndexWarmStarted = false
  if (searchIndexDir) void pruneSessionSearchIndexFiles()
}

/** How many conversations a launch warms, and how much source that may read. */
const MAX_WARMED_SEARCH_INDEX_FILES = 12
const MAX_WARMED_SEARCH_INDEX_SOURCE_BYTES = 24 * 1024 * 1024
/** Conversations one background page builds before it yields the process. */
const SEARCH_WARM_PAGE_FILES = 3
/** How long a background page waits before the next one (a gentle pace). */
const SEARCH_WARM_PAGE_DELAY_MS = 120
/**
 * How much work a page of small conversations may do before it closes.
 *
 * A conversation under the sidecar threshold is warmed as its extracted text, a
 * couple of milliseconds a file, so a page of them is bounded by the work it does
 * rather than by a count: 30 ms is a handful of conversations and still shorter
 * than the wait after it.
 */
const SEARCH_WARM_SMALL_PAGE_BUDGET_MS = 30
/** How many conversations the background pages cover after a launch. */
const MAX_BACKGROUND_WARMED_SEARCH_INDEX_FILES = 240
let searchIndexWarmGeneration = 0
let searchIndexWarmStarted = false

/**
 * Build the sidecars of the conversations a launch's first search is likely to
 * reach, in the background.
 *
 * A first content search used to build every sidecar it reached: on the
 * developer's library that is 812 ms of reading before the first row appears, and
 * the conversations had just been listed. The newest ones are warmed after the
 * listing has answered, so a search typed a moment later finds their snapshots in
 * memory and builds nothing. The warm is bounded (the newest handful, a source
 * budget) and yields between conversations, so it cannot become a launch-long
 * stall; a second call in the same launch does nothing.
 */
/**
 * Build one conversation's sidecar if it is missing or stale.
 *
 * The launch's warm and the background pages share this: both open the session
 * file through the verified gate, check the handle is still the named file, and
 * ask `ensureSearchIndex` to write the sidecar. Returns whether it built one.
 */
async function warmOneSearchIndex(
  file: string,
  sessionRoots: readonly string[],
  isCancelled: () => boolean
): Promise<'sidecar' | 'text' | ''> {
  try {
    const stats = await stat(file)
    if (!stats.isFile() || stats.size === 0) return ''
    // A conversation under the sidecar threshold is warmed into memory instead:
    // a sidecar for it is five or six file operations on every library walk
    // (measured to make the first query *slower*), while the text itself costs
    // one parse here and answers every query of this launch.
    if (stats.size <= SEARCH_INDEX_MIN_SOURCE_BYTES) {
      return (await warmOneSearchText(file, sessionRoots, isCancelled, stats)) ? 'text' : ''
    }
    const indexPath = searchIndexPath(file)
    if (!indexPath) return ''
    const identity = fileIdentity(stats)
    const cached = searchIndexCache.get(indexPath)
    if (
      cached &&
      cached.identity === identity &&
      cached.sourceSize === stats.size &&
      cached.mtime === stats.mtimeMs
    ) {
      return ''
    }
    const opened = await openSessionFile(file, sessionRoots)
    if (!opened) return ''
    try {
      if (isCancelled()) return ''
      const openedStats = await opened.handle.stat()
      const openedIdentity = fileIdentity(openedStats)
      const target = opened.target
      const sourceIsCurrent = async (): Promise<boolean> => {
        try {
          const named = await stat(target)
          return (
            named.isFile() &&
            named.nlink === 1 &&
            fileIdentity(named) === openedIdentity &&
            named.size === openedStats.size &&
            named.mtimeMs === openedStats.mtimeMs
          )
        } catch {
          return false
        }
      }
      await ensureSearchIndex(
        file,
        openedIdentity,
        openedStats.size,
        openedStats.mtimeMs,
        Math.max(openedStats.size, MAX_META_HEAD_BYTES) + MAX_SEARCH_INDEX_FILE_BYTES,
        opened.handle,
        sourceIsCurrent
      )
      return 'sidecar'
    } finally {
      await opened.handle.close().catch(() => {})
    }
  } catch {
    /* a sidecar that cannot be built is a query's problem, not the launch's */
    return ''
  }
}

/**
 * Keep a small conversation's searchable text, so the first query does not parse it.
 *
 * A library's conversations under the sidecar threshold are the ones a launch's
 * first search still reads: on the developer's 156-conversation library 108 of
 * them are under 256 KB (21 MB), and parsing them is most of the 700 ms the
 * first search takes. The parse itself is unavoidable — the text has to come
 * from the file — but it does not have to happen *while the reader waits for
 * results*: this does it in the launch's background warm, where it yields
 * between conversations, and a sidecar for such a file was measured to make the
 * query slower rather than faster (five or six file operations each).
 *
 * The text is kept under the same bound a query's own read is (`searchTextCache`,
 * byte-capped), and the entry it files belongs to the file's identity, mtime and
 * size — a conversation that grew is read again by the query that needs it.
 */
async function warmOneSearchText(
  file: string,
  sessionRoots: readonly string[],
  isCancelled: () => boolean,
  known?: Stats
): Promise<boolean> {
  try {
    const stats = known ?? (await stat(file))
    if (!stats.isFile() || stats.size === 0) return false
    if (stats.size > SEARCH_INDEX_MIN_SOURCE_BYTES) return false
    const walkedKey = searchTextKey(file)
    if (cachedSearchText(walkedKey, fileIdentity(stats), stats.mtimeMs, stats.size)) return false
    const opened = await openSessionFile(file, sessionRoots)
    if (!opened) return false
    try {
      if (isCancelled()) return false
      const openedStats = await opened.handle.stat()
      const identity = fileIdentity(openedStats)
      // The handle must still be the file the listing named: a file swapped in
      // between is read by the query that needs it, not kept as if it were this.
      if (identity !== fileIdentity(stats)) return false
      if (openedStats.size === 0 || openedStats.size > SEARCH_INDEX_MIN_SOURCE_BYTES) return false
      // File the text where the query will look for it. A search keys a
      // regular file by the folder it enumerated (`searchChildKey` of that
      // folder's real path), and the path this warm was handed need not be that
      // folder: an 8.3 temp alias, a junction, a differently-cased drive all
      // walk to the same file under a name `resolve` does not fold. Keying by
      // the walked path filed every entry where no query looked — the warm
      // counted its 108 conversations and the first search read all 108 again.
      // `openSessionFile` has already resolved this one.
      const key = searchTextKey(opened.target)
      if (key !== walkedKey) {
        const already = cachedSearchText(key, identity, openedStats.mtimeMs, openedStats.size)
        if (already) return false
      }
      searchTextWarmReads += 1
      const scanned = await searchSessionFile(
        file,
        openedStats.mtimeMs,
        '',
        '',
        0,
        0,
        MAX_SEARCH_FILE_BYTES,
        opened.handle,
        isCancelled,
        0,
        true
      )
      if (isCancelled() || !scanned.text) return false
      cacheSearchText(
        key,
        {
          ...scanned.text,
          file,
          target: opened.target,
          identity,
          mtime: openedStats.mtimeMs,
          size: openedStats.size,
          bytes: searchTextBytes(scanned.text)
        },
        NO_SEARCH_WALK_ORDER
      )
      return true
    } finally {
      await opened.handle.close().catch(() => {})
    }
  } catch {
    /* a conversation that cannot be warmed is a query's problem, not the launch's */
    return false
  }
}

export async function warmSessionSearchIndexes(
  metas: readonly { file?: unknown; updatedAt?: unknown }[],
  sessionRoots: readonly string[] = resolveSessionRoots()
): Promise<void> {
  if (searchIndexWarmStarted || !searchIndexDir) return
  searchIndexWarmStarted = true
  const generation = searchIndexWarmGeneration
  const candidates = metas
    .map((meta) => ({
      file: typeof meta.file === 'string' ? meta.file : '',
      updatedAt: typeof meta.updatedAt === 'number' ? meta.updatedAt : 0
    }))
    .filter((entry) => entry.file.endsWith('.jsonl') && !isSideSessionKey(entry.file))
    // Newest first: a search visits the newest conversations first and stops at
    // its hit ceiling, so those are the sidecars it needs.
    .sort((left, right) => right.updatedAt - left.updatedAt)
  const cancelled = () => generation !== searchIndexWarmGeneration
  let budget = MAX_WARMED_SEARCH_INDEX_SOURCE_BYTES
  let built = 0
  for (const entry of candidates) {
    if (cancelled() || built >= MAX_WARMED_SEARCH_INDEX_FILES) return
    try {
      const stats = await stat(entry.file)
      // A conversation larger than what is left of the budget is left to the
      // query: warming one 40 MB session would spend the whole allowance.
      if (!stats.isFile() || stats.size === 0) continue
      if (stats.size > budget) continue
      if (await warmOneSearchIndex(entry.file, sessionRoots, cancelled)) {
        built += 1
        budget -= stats.size
      }
    } catch {
      /* a sidecar that cannot be built is a query's problem, not the launch's */
    }
    await yieldToEventLoop()
  }
}

/**
 * Build the sidecars the launch's first page left behind, in small pages.
 *
 * The launch warms the newest conversations because a search visits those first;
 * a larger library still starts its first query paying a sidecar for every older
 * conversation (700 ms on the real 156-conversation library, against 12 ms when the
 * sidecars are there). This walks the rest while the app is idle — three
 * conversations, a wait, three more — so the first query after it reads sidecars
 * instead of sources. It stops when the list is done or the sidecar folder is
 * reconfigured, and its timers do not keep the process alive.
 */
export async function warmRemainingSessionSearchIndexes(
  metas: readonly { file?: unknown; updatedAt?: unknown }[],
  sessionRoots: readonly string[] = resolveSessionRoots()
): Promise<void> {
  if (!searchIndexDir) return
  const generation = searchIndexWarmGeneration
  const cancelled = () => generation !== searchIndexWarmGeneration
  const candidates = metas
    .map((meta) => ({
      file: typeof meta.file === 'string' ? meta.file : '',
      updatedAt: typeof meta.updatedAt === 'number' ? meta.updatedAt : 0
    }))
    .filter((entry) => entry.file.endsWith('.jsonl') && !isSideSessionKey(entry.file))
    .sort((left, right) => right.updatedAt - left.updatedAt)
  let built = 0
  // A page of large conversations is three sidecars, as it always was; a page of
  // small ones is a short budget of work. A small conversation is a couple of
  // milliseconds, so the old "three files, then a 120 ms wait" left a library's
  // small conversations cold for seconds — a search typed that soon after a
  // launch parsed the oldest half of them inside the reader's first query.
  let sidecarsInPage = 0
  let smallWorkMs = 0
  for (const entry of candidates) {
    if (cancelled() || built >= MAX_BACKGROUND_WARMED_SEARCH_INDEX_FILES) return
    const started = performance.now()
    const kind = await warmOneSearchIndex(entry.file, sessionRoots, cancelled)
    if (kind) built += 1
    if (kind === 'sidecar') sidecarsInPage += 1
    else if (kind === 'text') smallWorkMs += performance.now() - started
    await yieldToEventLoop()
    if (sidecarsInPage < SEARCH_WARM_PAGE_FILES && smallWorkMs < SEARCH_WARM_SMALL_PAGE_BUDGET_MS) {
      continue
    }
    sidecarsInPage = 0
    smallWorkMs = 0
    if (built >= MAX_BACKGROUND_WARMED_SEARCH_INDEX_FILES) return
    await pause(SEARCH_WARM_PAGE_DELAY_MS)
  }
}

/** Remove a session's index after any active writer has exited. */
export async function forgetSessionSearchIndex(file: string): Promise<void> {
  const indexPath = searchIndexPath(file)
  if (!indexPath) return
  removeCachedSearchIndex(indexPath)
  const inFlightPrefix = `${indexPath}\0`
  const pending: Promise<SearchIndexLoad>[] = []
  for (const [key, build] of inFlightSearchIndexes) {
    if (!key.startsWith(inFlightPrefix)) continue
    build.cancellation.cancelled = true
    pending.push(build.task)
  }
  await Promise.allSettled(pending)
  for (const [key, build] of inFlightSearchIndexes) {
    if (key.startsWith(inFlightPrefix) && build.cancellation.cancelled) {
      inFlightSearchIndexes.delete(key)
    }
  }
  await unlink(indexPath).catch(() => {})
}

function searchIndexPath(file: string): string | null {
  if (!searchIndexDir) return null
  const digest = createHash('sha1').update(canonicalSessionFile(file)).digest('hex')
  return path.join(searchIndexDir, `${digest}.json`)
}

function homeDir(): string {
  return os.homedir()
}

function fileIdentity(stats: Pick<Stats, 'dev' | 'ino'>): string {
  return `${stats.dev}:${stats.ino}`
}

/** Where Pi stores session files. Mirrors the CLI precedence rules. */
let cachedSessionRootSetting: { file: string; version: string; root: string } | undefined

function settingsFileVersionKey(file: string): string {
  try {
    const s = statSync(file, { bigint: true, throwIfNoEntry: false })
    return s ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : 'missing'
  } catch {
    return 'error'
  }
}

function resolveAgentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim()
  if (configured) {
    const normalized = normalizeAgentDirectory(configured)
    if (normalized) return normalized
  }
  return path.join(homeDir(), '.pi', 'agent')
}

export function resolveSessionRoot(customDir?: string): string {
  if (customDir && customDir.trim()) return path.resolve(customDir.trim())
  const fromEnv = process.env.PI_CODING_AGENT_SESSION_DIR
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim())

  const agentDir = resolveAgentDir()
  const settingsFile = path.join(agentDir, 'settings.json')
  const version = settingsFileVersionKey(settingsFile)
  if (
    cachedSessionRootSetting &&
    cachedSessionRootSetting.file === settingsFile &&
    cachedSessionRootSetting.version === version
  ) {
    return cachedSessionRootSetting.root
  }

  let root = path.join(agentDir, 'sessions')
  try {
    if (version !== 'missing' && existsSync(settingsFile)) {
      const raw = JSON.parse(readFileSync(settingsFile, 'utf8')) as { sessionDir?: string }
      if (raw.sessionDir && raw.sessionDir.trim()) {
        const trimmed = raw.sessionDir.trim()
        root = normalizeAgentDirectory(trimmed) ?? path.resolve(trimmed)
      }
    }
  } catch {
    /* fall through to the default location */
  }
  cachedSessionRootSetting = { file: settingsFile, version, root }
  return root
}

let configuredExternalSessionRoots: (() => readonly string[]) | undefined

/** Read custom chat folders configured in app settings. */
export function configureExternalSessionRoots(getRoots: () => readonly string[]): void {
  configuredExternalSessionRoots = getRoots
}

/** Current and previous custom chat folders plus Pi's configured root. */
export function resolveSessionRoots(customDir?: string): string[] {
  const rawRoots = [
    customDir?.trim(),
    ...(configuredExternalSessionRoots?.() ?? []),
    resolveSessionRoot()
  ]
  const seen = new Set<string>()
  const unique: string[] = []
  for (const item of rawRoots) {
    const trimmed = item?.trim()
    if (!trimmed) continue
    const resolved = path.resolve(trimmed)
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(resolved)
  }
  return unique
}

const SESSION_FILE_FLAGS = constants.O_NONBLOCK === undefined
  ? 'r'
  : constants.O_RDONLY | constants.O_NONBLOCK
const SESSION_FILE_WRITE_FLAGS = constants.O_RDWR | constants.O_APPEND |
  (constants.O_NONBLOCK ?? 0)

function isBelowDirectory(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
}

/** Open an IPC-supplied session file inside Pi's store, rejecting hard links that bypass containment. */
export async function openSessionFile(
  file: unknown,
  sessionRoot: string | readonly string[] = resolveSessionRoots(),
  writable = false,
  preResolvedRoot?: string
): Promise<{ target: string; handle: FileHandle } | null> {
  if (Array.isArray(sessionRoot)) {
    for (const root of sessionRoot) {
      const opened = await openSessionFile(file, root, writable)
      if (opened) return opened
    }
    return null
  }
  if (
    typeof file !== 'string' ||
    !file ||
    typeof sessionRoot !== 'string' ||
    !sessionRoot.trim() ||
    !path.isAbsolute(file) ||
    path.extname(file).toLowerCase() !== '.jsonl'
  ) {
    return null
  }
  const root = path.resolve(sessionRoot)
  const target = path.resolve(file)
  if (!isBelowDirectory(root, target)) return null
  let handle: FileHandle | undefined
  sessionFileOpens += 1
  try {
    const [realRoot, realTarget] = preResolvedRoot
      ? [preResolvedRoot, await realpath(target)]
      : await Promise.all([realpath(root), realpath(target)])
    sessionPathVerifications += preResolvedRoot ? 1 : 2
    if (
      !isBelowDirectory(realRoot, realTarget) ||
      path.extname(realTarget).toLowerCase() !== '.jsonl'
    ) return null
    const details = await stat(realTarget)
    if (!details.isFile() || details.nlink > 1) return null

    handle = await open(realTarget, writable ? SESSION_FILE_WRITE_FLAGS : SESSION_FILE_FLAGS)
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || opened.nlink > 1n) return null
    const currentTarget = await realpath(target)
    sessionPathVerifications += 1
    const currentRoot = preResolvedRoot ?? await realpath(root)
    if (preResolvedRoot === undefined) sessionPathVerifications += 1
    if (
      currentRoot !== realRoot ||
      currentTarget !== realTarget ||
      !isBelowDirectory(currentRoot, currentTarget)
    ) return null
    const named = await stat(currentTarget, { bigint: true })
    if (opened.dev !== named.dev || opened.ino !== named.ino || named.nlink > 1n) return null

    const result = { target: realTarget, handle }
    handle = undefined
    return result
  } catch {
    return null
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

/**
 * Open a session file the listing itself enumerated inside an already-verified folder.
 *
 * `openSessionFile` is the gate for a path that came from the renderer: it
 * resolves the root and the target twice and re-checks containment, and on a
 * cold listing that was most of the per-file cost (two `realpath`s a file,
 * measured). A listing has already resolved the folder it read and checked it
 * is below the root, and every name came from that folder's own `readdir`, so
 * containment is structural — what is left to prove is that the *entry* is a
 * single-link regular file and that it did not change between the look and the
 * open. `lstat` says the first, and the handle's own identity says the second:
 * a file swapped in after the `lstat` has a different inode and is refused.
 *
 * `linked` tells the caller its canonical key is not the one the walk computed:
 * a link leaves the folder proof behind, so the resolved target names the file.
 */
async function openVerifiedSessionFile(
  file: string,
  sessionRoot: string | readonly string[],
  preResolvedRoot?: string
): Promise<{ handle: FileHandle; target: string; linked: boolean } | null> {
  if (path.extname(file).toLowerCase() !== '.jsonl') return null
  sessionFileOpens += 1
  let details
  try {
    details = await lstat(file, { bigint: true })
  } catch {
    return null
  }
  if (details.isSymbolicLink()) {
    // A link inside a session folder is a shape only a person creates, and what
    // it points at is not something the walk proved: it goes through the full
    // gate, which resolves it and checks it is still below the root.
    const viaLink = await openSessionFile(file, sessionRoot, false, preResolvedRoot)
    return viaLink ? { ...viaLink, linked: true } : null
  }
  if (!details.isFile() || details.nlink > 1n) return null
  let handle: FileHandle | undefined
  try {
    handle = await open(file, SESSION_FILE_FLAGS)
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || opened.nlink > 1n) return null
    if (opened.dev !== details.dev || opened.ino !== details.ino) return null
    const result = { handle, target: file, linked: false }
    handle = undefined
    return result
  } catch {
    return null
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

/** Resolve a renderer-supplied path only after opening and verifying its file identity. */
export async function resolveSessionFilePath(
  file: unknown,
  sessionRoot: string | readonly string[] = resolveSessionRoots()
): Promise<string | null> {
  const opened = await openSessionFile(file, sessionRoot)
  if (!opened) return null
  await opened.handle.close().catch(() => {})
  return opened.target
}

/** Pi encodes the working directory as `--<path>--` with separators replaced. */
export function encodeWorkspaceDir(cwd: string): string {
  const normalized = path.resolve(cwd)
  return `--${normalized.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-')}--`
}

/**
 * Test whether two paths refer to the same filesystem location,
 * taking Windows case-insensitivity and separator differences into account.
 */
export function pathsEqual(a: string, b: string): boolean {
  if (a === b) return true
  const normA = path.resolve(a)
  const normB = path.resolve(b)
  if (normA === normB) return true
  if (process.platform === 'win32') {
    return normA.toLowerCase() === normB.toLowerCase()
  }
  return false
}

/**
 * Locate the targeted session directory for a given workspace `cwd`.
 * Prioritizes direct encoded match, then Windows drive casing flip,
 * realpath resolution, and case-insensitive top-level directory matching.
 * Returns null if no matching session directory exists.
 */
export async function findWorkspaceSessionDir(sessionRoot: string, cwd: string): Promise<string | null> {
  if (!cwd || !sessionRoot) return null
  try {
    const rootStat = await stat(sessionRoot)
    if (!rootStat.isDirectory()) return null
  } catch {
    return null
  }

  // 1. Primary candidate
  const directEncoded = encodeWorkspaceDir(cwd)
  const directPath = path.join(sessionRoot, directEncoded)
  try {
    const s = await stat(directPath)
    if (s.isDirectory()) return directPath
  } catch {
    /* miss */
  }

  // 2. Windows drive letter casing candidate (e.g. e: vs E:)
  const driveMatch = cwd.match(/^([a-zA-Z]):[\\/]/)
  if (driveMatch) {
    const drive = driveMatch[1]
    const flippedDrive = drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()
    const flippedCwd = flippedDrive + cwd.slice(1)
    const altEncoded = encodeWorkspaceDir(flippedCwd)
    const altPath = path.join(sessionRoot, altEncoded)
    try {
      const s = await stat(altPath)
      if (s.isDirectory()) return altPath
    } catch {
      /* miss */
    }
  }

  // 3. Symlink / junction resolution via realpath
  try {
    const realCwd = await realpath(cwd)
    if (realCwd !== cwd) {
      const realEncoded = encodeWorkspaceDir(realCwd)
      const realPath = path.join(sessionRoot, realEncoded)
      const s = await stat(realPath)
      if (s.isDirectory()) return realPath
    }
  } catch {
    /* miss */
  }

  // 4. Shallow case-insensitive scan of immediate subdirectory names under sessionRoot
  try {
    const directLower = directEncoded.toLowerCase()
    const entries = await readdir(sessionRoot, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.toLowerCase() === directLower) {
        return path.join(sessionRoot, entry.name)
      }
    }
  } catch {
    /* miss */
  }

  return null
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content) || content.length === 0) return ''
  let out = ''
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i]
    if (!block || typeof block !== 'object') continue
    const typed = block as { type?: string; text?: string; thinking?: string }
    const part =
      typed.type === 'text'
        ? (typed.text ?? '')
        : typed.type === 'thinking'
          ? (typed.thinking ?? '')
          : ''
    if (!part) continue
    out = out ? `${out}\n${part}` : part
  }
  return out
}

/**
 * The part of a message a search should look at.
 *
 * Reasoning blocks are left out: they are the model talking to itself, and a
 * hit there would send the user to a message that does not show the words.
 */
function searchableText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content) || content.length === 0) return ''
  let out = ''
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i]
    if (!block || typeof block !== 'object') continue
    const typed = block as { type?: string; text?: string }
    const part = typed.type === 'text' ? (typed.text ?? '') : ''
    if (!part) continue
    out = out ? `${out}\n${part}` : part
  }
  return out
}

/**
 * Streams lines from a JSONL file splitting strictly on LF (0x0A) with optional trailing CR (0x0D).
 * Complies with AGENTS.md: Never uses readline. Handles U+2028 / U+2029 correctly.
 */
export async function* readJsonlLines(
  file: string,
  maxBytes = MAX_SESSION_BYTES,
  startOffset = 0,
  skipPartialFirst = startOffset > 0,
  handle?: FileHandle
): AsyncGenerator<string, void, void> {
  for await (const record of readJsonlRecords(file, maxBytes, startOffset, skipPartialFirst, handle)) {
    yield record.line
  }
}

/**
 * Synchronous-per-chunk JSONL record scanner.
 *
 * Avoids allocating two async-generator Promises and a wrapper object per line
 * (which adds ~200,000 microtask hops on a 24 MB conversation). Each disk chunk
 * is still read asynchronously, and returning `false` from `onRecord` stops
 * immediately.
 */
const TOOL_RESULT_MARKER = Buffer.from('"message":{"role":"toolResult"')

/**
 * A tool result's metadata scan keeps only the record's type, id, parent and
 * timestamp, all of which sit in the ASCII header before the role. Decoding the
 * (often ~1 MB) output as UTF-8 and then dropping it is wasted work, and a
 * latin1 decode is a straight byte copy. JSON syntax is ASCII, so the latin1
 * text parses or fails exactly like the UTF-8 text; only the discarded output
 * differs. A header with a non-ASCII byte or a backslash escape keeps UTF-8.
 */
function decodeMetadataLine(lineBuf: Buffer, cheapToolResults: boolean): string {
  if (cheapToolResults && lineBuf.length > 4096) {
    const marker = lineBuf.subarray(0, 512).indexOf(TOOL_RESULT_MARKER)
    if (marker > 0) {
      let ascii = true
      for (let i = 0; i < marker; i += 1) {
        const byte = lineBuf[i]!
        if (byte >= 0x80 || byte === 0x5c) {
          ascii = false
          break
        }
      }
      if (ascii) return lineBuf.toString('latin1')
    }
  }
  return lineBuf.toString('utf8')
}

/**
 * Fast-path metadata extractor for large, terminated Pi message JSONL records
 * (`toolResult`, `bashExecution`, `system`, `assistant`).
 *
 * Metadata scans only need `{ type, id, parentId, timestamp }` plus `role` (and
 * `model` for `assistant`). Skipping full UTF-8 decoding and `JSON.parse` on
 * megabytes of tool output, thinking blocks, and system prompts avoids almost
 * all CPU and GC pressure during cold `listSessions`. Any record that is short,
 * unterminated, escaped, or does not match the anchored envelope falls back to
 * `JSON.parse`.
 */
const FAST_META_MESSAGE_PREFIX =
  /^\s*\{\s*"type"\s*:\s*"message"\s*,\s*"id"\s*:\s*"([^"\\]+)"\s*,\s*"parentId"\s*:\s*(?:"([^"\\]*)"|null)\s*,\s*"timestamp"\s*:\s*"([^"\\]+)"\s*,\s*"message"\s*:\s*\{\s*"role"\s*:\s*"(toolResult|bashExecution|system|assistant)"\s*[,}]/

const FAST_ASSISTANT_MODEL_TAIL = /,"model":"([^"\\]+)","usage":\{"input":/

function endsWithDoubleBrace(buf: Buffer): boolean {
  let i = buf.length - 1
  while (i >= 0) {
    const b = buf[i]!
    if (b === 0x20 || b === 0x09 || b === 0x0d) {
      i -= 1
      continue
    }
    break
  }
  return i >= 1 && buf[i] === 0x7d && buf[i - 1] === 0x7d
}

function tryExtractSlimMetaFromBuffer(
  lineBuf: Buffer,
  terminated: boolean
): (BaseEntry & Record<string, unknown>) | null {
  if (!terminated || lineBuf.length <= 512) return null
  if (!endsWithDoubleBrace(lineBuf)) return null
  const headEnd = Math.min(lineBuf.length, 384)
  const head = lineBuf.subarray(0, headEnd).toString('utf8')
  const match = FAST_META_MESSAGE_PREFIX.exec(head)
  if (!match) return null
  const id = match[1]!
  const parentId = match[2] !== undefined ? match[2] : null
  const timestamp = match[3]!
  const role = match[4]!
  if (role === 'toolResult' || role === 'bashExecution') {
    return { type: 'message', id, parentId, timestamp, message: { role } }
  }
  if (role === 'system') {
    return { type: 'message', id, parentId, timestamp }
  }
  // assistant: only needs `model` from the trailing metadata after `content`.
  const tailStart = Math.max(0, lineBuf.length - 2048)
  const tail = lineBuf.subarray(tailStart).toString('utf8')
  const modelMatch = FAST_ASSISTANT_MODEL_TAIL.exec(tail)
  if (!modelMatch) return null
  return { type: 'message', id, parentId, timestamp, message: { role: 'assistant', model: modelMatch[1]! } }
}

async function forEachJsonlBuffer(
  file: string,
  maxBytes: number,
  startOffset: number,
  skipPartialFirst: boolean,
  handle: FileHandle | undefined,
  onRecord: (lineBuf: Buffer, startOffset: number, endOffset: number, terminated: boolean) => boolean | void
): Promise<void> {
  const byteLimit = Math.floor(maxBytes)
  if (!Number.isFinite(byteLimit) || byteLimit <= 0) return

  let pendingChunks: Buffer[] = []
  let pendingLength = 0
  let bufferStartOffset = startOffset
  let skipPartial = skipPartialFirst
  let stopped = false

  const processChunk = (bufChunk: Buffer, copyTail: boolean): boolean => {
    let cursor = 0
    if (skipPartial) {
      const firstNewline = bufChunk.indexOf(LF)
      if (firstNewline === -1) {
        bufferStartOffset += bufChunk.length
        return true
      }
      cursor = firstNewline + 1
      bufferStartOffset += cursor
      skipPartial = false
    }

    while (cursor < bufChunk.length) {
      const newline = bufChunk.indexOf(LF, cursor)
      if (newline === -1) {
        const tail = bufChunk.subarray(cursor)
        pendingChunks.push(copyTail ? Buffer.from(tail) : tail)
        pendingLength += tail.length
        break
      }

      const current = bufChunk.subarray(cursor, newline)
      const recordStart = bufferStartOffset
      const recordEnd = recordStart + pendingLength + current.length + 1
      let lineBuf: Buffer
      if (pendingLength === 0) {
        lineBuf = current
      } else {
        const parts = current.length > 0 ? [...pendingChunks, current] : pendingChunks
        lineBuf = parts.length === 1
          ? parts[0]!
          : Buffer.concat(parts, pendingLength + current.length)
      }
      pendingChunks = []
      pendingLength = 0
      bufferStartOffset = recordEnd
      if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === CR) {
        lineBuf = lineBuf.subarray(0, lineBuf.length - 1)
      }
      if (onRecord(lineBuf, recordStart, recordEnd, true) === false) {
        stopped = true
        return false
      }
      cursor = newline + 1
    }
    return true
  }

  let stream: ReturnType<typeof createReadStream> | undefined
  try {
    if (handle) {
      let position = startOffset
      let remaining = byteLimit
      const readBuf = Buffer.allocUnsafe(Math.min(JSONL_READ_CHUNK_SIZE, remaining))
      while (remaining > 0) {
        const toRead = Math.min(readBuf.length, remaining)
        const { bytesRead } = await handle.read(readBuf, 0, toRead, position)
        if (bytesRead === 0) break
        position += bytesRead
        remaining -= bytesRead
        if (!processChunk(readBuf.subarray(0, bytesRead), true)) break
      }
    } else {
      const options = {
        highWaterMark: JSONL_READ_CHUNK_SIZE,
        ...(startOffset > 0 ? { start: startOffset } : {}),
        end: startOffset + byteLimit - 1
      }
      stream = createReadStream(file, options)
      for await (const chunk of stream) {
        const bufChunk = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
        if (!processChunk(bufChunk, false)) break
      }
    }

    if (!stopped && pendingLength > 0) {
      const lineBuf = pendingChunks.length === 1
        ? pendingChunks[0]!
        : Buffer.concat(pendingChunks, pendingLength)
      let finalLine = lineBuf
      if (finalLine.length > 0 && finalLine[finalLine.length - 1] === CR) {
        finalLine = finalLine.subarray(0, finalLine.length - 1)
      }
      onRecord(finalLine, bufferStartOffset, bufferStartOffset + pendingLength, false)
    }
  } catch {
    return
  } finally {
    stream?.destroy()
  }
}

async function forEachJsonlRecord(
  file: string,
  maxBytes: number,
  startOffset: number,
  skipPartialFirst: boolean,
  handle: FileHandle | undefined,
  onRecord: (line: string, startOffset: number, endOffset: number, terminated: boolean) => boolean | void,
  cheapToolResults = false
): Promise<void> {
  await forEachJsonlBuffer(file, maxBytes, startOffset, skipPartialFirst, handle, (lineBuf, recordStart, recordEnd, terminated) => {
    const decoded = decodeMetadataLine(lineBuf, cheapToolResults)
    const line = recordStart === 0 && decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded
    return onRecord(line, recordStart, recordEnd, terminated)
  })
}

async function forEachJsonlLine(
  file: string,
  maxBytes: number,
  startOffset: number,
  skipPartialFirst: boolean,
  handle: FileHandle | undefined,
  onLine: (line: string) => boolean | void,
  cheapToolResults = false
): Promise<void> {
  await forEachJsonlRecord(
    file,
    maxBytes,
    startOffset,
    skipPartialFirst,
    handle,
    (line) => onLine(line),
    cheapToolResults
  )
}

interface JsonlRecord {
  line: string
  startOffset: number
  endOffset: number
  terminated: boolean
}

async function* readJsonlRecords(
  file: string,
  maxBytes: number,
  startOffset: number,
  skipPartialFirst: boolean,
  handle?: FileHandle
): AsyncGenerator<JsonlRecord, void, void> {
  const byteLimit = Math.floor(maxBytes)
  if (!Number.isFinite(byteLimit) || byteLimit <= 0) return

  let stream: ReturnType<typeof createReadStream> | undefined
  let chunks: AsyncIterable<Buffer | string>
  try {
    const options = {
      highWaterMark: JSONL_READ_CHUNK_SIZE,
      ...(startOffset > 0 ? { start: startOffset } : {}),
      end: startOffset + byteLimit - 1
    }
    if (handle) {
      chunks = readHandleChunks(handle, startOffset, byteLimit)
    } else {
      stream = createReadStream(file, options)
      chunks = stream
    }
  } catch {
    return
  }

  let pendingChunks: Buffer[] = []
  let pendingLength = 0
  let bufferStartOffset = startOffset
  // A window that starts mid-file begins in the middle of a line; that
  // fragment is not a whole record, so skip through its newline first. An
  // append read starts exactly at a line boundary and must keep its first line.
  let skipPartial = skipPartialFirst

  try {
    for await (const chunk of chunks) {
      const bufChunk = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
      let cursor = 0
      if (skipPartial) {
        const firstNewline = bufChunk.indexOf(LF)
        if (firstNewline === -1) {
          bufferStartOffset += bufChunk.length
          continue
        }
        cursor = firstNewline + 1
        bufferStartOffset += cursor
        skipPartial = false
      }

      while (cursor < bufChunk.length) {
        const newline = bufChunk.indexOf(LF, cursor)
        if (newline === -1) {
          const tail = bufChunk.subarray(cursor)
          pendingChunks.push(tail)
          pendingLength += tail.length
          break
        }

        const current = bufChunk.subarray(cursor, newline)
        const recordStart = bufferStartOffset
        const recordEnd = recordStart + pendingLength + current.length + 1
        let lineBuf: Buffer
        if (pendingLength === 0) {
          lineBuf = current
        } else {
          const parts = current.length > 0 ? [...pendingChunks, current] : pendingChunks
          lineBuf = parts.length === 1
            ? parts[0]!
            : Buffer.concat(parts, pendingLength + current.length)
        }
        pendingChunks = []
        pendingLength = 0
        bufferStartOffset = recordEnd
        if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === CR) {
          lineBuf = lineBuf.subarray(0, lineBuf.length - 1)
        }
        const decoded = lineBuf.toString('utf8')
        yield {
          line: recordStart === 0 && decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded,
          startOffset: recordStart,
          endOffset: recordEnd,
          terminated: true
        }
        cursor = newline + 1
      }
    }

    if (pendingLength > 0) {
      const lineBuf = pendingChunks.length === 1
        ? pendingChunks[0]!
        : Buffer.concat(pendingChunks, pendingLength)
      let finalLine = lineBuf
      if (finalLine.length > 0 && finalLine[finalLine.length - 1] === CR) {
        finalLine = finalLine.subarray(0, finalLine.length - 1)
      }
      const decoded = finalLine.toString('utf8')
      yield {
        line: bufferStartOffset === 0 && decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded,
        startOffset: bufferStartOffset,
        endOffset: bufferStartOffset + pendingLength,
        terminated: false
      }
    }
  } catch {
    return
  } finally {
    stream?.destroy()
  }
}

async function* readHandleChunks(
  handle: FileHandle,
  startOffset: number,
  byteLimit: number
): AsyncGenerator<Buffer, void, void> {
  let position = startOffset
  let remaining = byteLimit
  while (remaining > 0) {
    const buffer = Buffer.allocUnsafe(Math.min(JSONL_READ_CHUNK_SIZE, remaining))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
    if (bytesRead === 0) return
    position += bytesRead
    remaining -= bytesRead
    yield buffer.subarray(0, bytesRead)
  }
}

/** Find the newline immediately before a bounded range, scanning backwards in small chunks. */
async function findPreviousNewline(
  file: string,
  beforeOffset: number,
  handle?: FileHandle
): Promise<number | null> {
  let ownedHandle: FileHandle | undefined
  try {
    const reader = handle ?? (ownedHandle = await open(file, 'r'))
    const floor = Math.max(0, beforeOffset - MAX_OVERSIZED_RECORD_SCAN_BYTES)
    let end = beforeOffset
    while (end > floor) {
      const start = Math.max(floor, end - CHUNK_SIZE)
      const buffer = Buffer.allocUnsafe(end - start)
      const { bytesRead } = await reader.read(buffer, 0, buffer.length, start)
      if (bytesRead !== buffer.length) return null
      const newline = buffer.lastIndexOf(LF)
      if (newline !== -1) return start + newline
      end = start
    }
  } catch {
    return null
  } finally {
    await ownedHandle?.close().catch(() => {})
  }
  return null
}

/** Monotonic counter bumped unconditionally on every `clearSessionCache` / `invalidateSessionCache`. */
let sessionInvalidationVersion = 0

export function clearSessionCache(): void {
  sessionInvalidationVersion += 1
  clearSavedSnapshot()
  sessionListSnapshot = null
  folderListingCache.clear()
  aggregatedUsageCache = null
  searchCandidatesCache = null
  sessionListDirFastHits = 0
  aggregatedUsageCacheHits = 0
  aggregatedUsageCacheMisses = 0
  searchCandidatesCacheHits = 0
  searchCandidatesCacheMisses = 0
  sessionMetaCache.clear()
  sessionMetaCacheBytes = 0
  sessionMetaRevision += 1
  sessionAppendStates.clear()
  sessionAppendStateBytes = 0
  sessionMetaAppends = 0
  sessionMetaScans = 0
  sessionFileOpens = 0
  sessionPathVerifications = 0
  sessionConversationAppends = 0
  sessionConversationReads = 0
  sessionMessagesCache.clear()
  hydratedSessionCache.clear()
  sessionMessagesCacheBytes = 0
  usageCache.clear()
  usageCacheSourceBytes = 0
  clearSearchIndexCache()
  searchTextCache.clear()
  searchTextCacheBytes = 0
  searchTextReads = 0
}

export function invalidateSessionCache(file?: string): void {
  sessionInvalidationVersion += 1
  clearSavedSnapshot()
  folderListingCache.clear()
  aggregatedUsageCache = null
  searchCandidatesCache = null
  if (file) {
    const key = canonicalSessionFile(file)
    sessionListSnapshot?.entries.delete(key)
    if (sessionListSnapshot) {
      sessionListSnapshot.dirStamps = undefined
      sessionListSnapshot.sorted = undefined
    }
    forgetSessionMeta(key)
    forgetAppendState(key)
    deleteCachedSessionMessages(key)
    deleteCachedUsage(key)
    dropCachedSearchText(searchTextKey(file))
  } else {
    sessionListSnapshot = null
    sessionMetaCache.clear()
    sessionMetaCacheBytes = 0
    sessionMetaRevision += 1
    sessionAppendStates.clear()
    sessionAppendStateBytes = 0
    sessionMessagesCache.clear()
    sessionMessagesCacheBytes = 0
    usageCache.clear()
    usageCacheSourceBytes = 0
    searchTextCache.clear()
    searchTextCacheBytes = 0
    searchTextReads = 0
  }
  // A conversation that was renamed or removed should not come back to the next
  // launch's index, even if its file is still readable.
  scheduleSessionIndexSnapshotSave()
  scheduleUsageIndexSave()
}

function deleteCachedSessionMessages(key: string): void {
  hydratedSessionCache.delete(key)
  const cached = sessionMessagesCache.get(key)
  if (!cached) return
  sessionMessagesCacheBytes -= cached.cacheBytes
  sessionMessagesCache.delete(key)
}

/**
 * An estimate of what one parsed record costs the main process.
 *
 * `JSON.parse` output is acyclic, so the walk never needs a depth cap: cutting
 * it off at a fixed depth made a subagent's child transcript — five containers
 * deep, at `details.results[].messages` — count as 64 bytes, and the cache then
 * held conversations it believed were tiny while they were tens of megabytes.
 * The explicit stack keeps the walk from recursing once per level, which a
 * crafted file could otherwise turn into a deep recursion. The estimate only
 * has to be right in the direction that keeps memory bounded.
 */
function estimateValueBytes(root: unknown): number {
  let total = 0
  const stack: unknown[] = [root]
  while (stack.length > 0) {
    const value = stack.pop()
    if (typeof value === 'string') {
      total += value.length
      continue
    }
    if (value === null || typeof value !== 'object') {
      total += 16
      continue
    }
    if (Array.isArray(value)) {
      total += 32
      for (let index = 0; index < value.length; index += 1) stack.push(value[index])
      continue
    }
    total += 64
    for (const [entryKey, entryValue] of Object.entries(value)) {
      total += entryKey.length
      stack.push(entryValue)
    }
  }
  return total
}

function cacheSessionMessages(
  file: string,
  fileStats: SessionFileStats,
  conversation: SessionConversationRead,
  append?: ConversationAppendState
): void {
  const key = canonicalSessionFile(file)
  deleteCachedSessionMessages(key)
  if (!fileStats.identity || !conversation.messages.length) return
  const cacheBytes = Math.max(1, estimateValueBytes(conversation.messages))
  if (cacheBytes > MAX_CACHED_SESSION_MESSAGE_BYTES) return

  while (
    sessionMessagesCache.size >= MAX_CACHED_SESSION_MESSAGE_FILES ||
    sessionMessagesCacheBytes + cacheBytes > MAX_CACHED_SESSION_MESSAGE_BYTES
  ) {
    const oldestKey = sessionMessagesCache.keys().next().value
    if (!oldestKey) break
    deleteCachedSessionMessages(oldestKey)
  }

  sessionMessagesCache.set(key, {
    ...conversation,
    identity: fileStats.identity,
    mtime: fileStats.mtimeMs,
    size: fileStats.size,
    cacheBytes,
    ...(append ? { append } : {})
  })
  sessionMessagesCacheBytes += cacheBytes
}

export function getSessionCacheSize(): number {
  return sessionMetaCache.size
}

/**
 * How the conversation metadata was read: extended from the records Pi
 * appended, or read from the file. For diagnostics and tests.
 */
export function getSessionMetaCacheStats(): {
  entries: number
  bytes: number
  appends: number
  scans: number
} {
  return {
    entries: sessionMetaCache.size,
    bytes: sessionMetaCacheBytes,
    appends: sessionMetaAppends,
    scans: sessionMetaScans
  }
}

/**
 * The metadata cache's byte budget, for tests and diagnostics.
 *
 * The real budget takes tens of thousands of conversations to fill, so a test
 * that has to watch an eviction lowers it. `null` restores the default.
 */
export function configureSessionMetaCache(options: { maxBytes?: number | null } = {}): void {
  if (options.maxBytes !== undefined) {
    sessionMetaCacheLimit = options.maxBytes ?? MAX_SESSION_META_CACHE_BYTES
  }
}

/**
 * The conversation index, remembered across launches.
 *
 * A listing walks every conversation, and on a cold process the parse is the
 * cost — 13.9 s for a library of 6 000 before the walk stopped re-resolving
 * paths, 2.8 s after. None of that work depends on *this* launch: the metadata
 * is keyed by the file's identity, mtime and size, and every listing re-checks
 * those before it trusts an entry. Keeping the index on disk therefore turns
 * the first listing of a launch into the warm shape — one `lstat` a
 * conversation, and a parse only for a file that changed — while a file that
 * moved, grew or vanished falls out through exactly the check that would have
 * noticed it in memory.
 *
 * The file is the app's own (`userData/session-index.json`), written beside a
 * temporary file and renamed over, so a crash mid-write leaves the previous
 * index intact. Its entries are shape-checked on the way in, but an entry is
 * only ever *used* when a listing asks for exactly its key — a key the walk
 * computed from a file it enumerated itself — and the file's identity, mtime
 * and size still match. An entry for anything else stays inert, and the parse
 * it would have saved happens as it always did.
 */
const MAX_SESSION_INDEX_SNAPSHOT_BYTES = 32 * 1024 * 1024
/** How long after a listing the index is written. */
const SESSION_INDEX_SAVE_DELAY_MS = 2_000
let sessionIndexSnapshotFile: string | null = null
let sessionIndexSnapshotLoad: Promise<void> | null = null
/** Which index is in force: a read that finishes late must not replace a newer one. */
let sessionIndexSnapshotGeneration = 0
/** What the last launch's index holds, until a listing asks for an entry. */
let sessionIndexSnapshot = new Map<string, SessionIndexEntry>()
let sessionIndexSnapshotTimer: ReturnType<typeof setTimeout> | undefined
let sessionIndexSnapshotSavedRevision = -1

/** What a listing found, in the form the index keeps between launches. */
interface SessionIndexEntry {
  key: string
  identity: string
  mtime: number
  size: number
  meta: SessionMeta
  /**
   * Where the branch ended when the metadata was taken.
   *
   * Without it, the first turn after a launch could not be extended from the
   * records Pi appends — the metadata was restored but not the point it was
   * taken from — and the conversation was parsed again (141 ms for an 8 MB
   * one). It is the same state the in-process cache keeps.
   */
  append?: SessionAppendState
}

/**
 * Point the conversation index at the app's own data folder; null turns it off.
 *
 * Reading starts here rather than at the first listing so the walk below it
 * begins with the index it is about to need.
 */
export function configureSessionIndexSnapshot(file: string | null): void {
  sessionIndexSnapshotFile = file && file.trim() ? path.resolve(file.trim()) : null
  sessionIndexSnapshotLoad = null
  sessionIndexSnapshot = new Map()
  if (sessionIndexSnapshotTimer) {
    clearTimeout(sessionIndexSnapshotTimer)
    sessionIndexSnapshotTimer = undefined
  }
  sessionIndexSnapshotSavedRevision = -1
  sessionIndexSnapshotGeneration += 1
  if (sessionIndexSnapshotFile) {
    sessionIndexSnapshotLoad = loadSessionIndexSnapshot(
      sessionIndexSnapshotFile,
      sessionIndexSnapshotGeneration
    )
  }
}

/** One stored conversation, or null when the entry is not one this version reads. */
function readSessionIndexEntry(value: unknown): SessionIndexEntry | null {
  if (!value || typeof value !== 'object') return null
  const entry = value as Record<string, unknown>
  if (typeof entry.key !== 'string' || typeof entry.identity !== 'string') return null
  if (!path.isAbsolute(entry.key) || !entry.key.toLowerCase().endsWith('.jsonl')) return null
  const mtime = Number(entry.mtime)
  const size = Number(entry.size)
  if (!Number.isFinite(mtime) || !Number.isFinite(size) || size < 0) return null
  const meta = readSessionIndexMeta(entry.meta)
  if (!meta) return null
  const append = readSessionIndexAppend(entry.append, entry.identity, size)
  return { key: entry.key, identity: entry.identity, mtime, size, meta, ...(append ? { append } : {}) }
}

/**
 * Validate a stored append point.
 *
 * It has to describe the same file at the same bytes as the metadata it travels
 * with: an append state that disagrees would make the next read continue a
 * branch that is not there.
 */
function readSessionIndexAppend(
  value: unknown,
  identity: string,
  size: number
): SessionAppendState | null {
  if (!value || typeof value !== 'object') return null
  const append = value as Record<string, unknown>
  if (append.identity !== identity || Number(append.size) !== size) return null
  const messageCount = Number(append.messageCount)
  if (!Number.isFinite(messageCount) || messageCount < 0) return null
  const leafId = typeof append.leafId === 'string' ? append.leafId : undefined
  const name = typeof append.name === 'string' && append.name ? append.name : undefined
  const model = typeof append.model === 'string' && append.model ? append.model : undefined
  const timestamp =
    typeof append.timestamp === 'string' && append.timestamp ? append.timestamp : undefined
  return {
    identity,
    size,
    leafId,
    messageCount,
    ...(name ? { name } : {}),
    ...(model ? { model } : {}),
    ...(timestamp ? { timestamp } : {})
  }
}

/** Validate one stored `SessionMeta`; a missing or foreign-shaped field drops it. */
function readSessionIndexMeta(value: unknown): SessionMeta | null {
  if (!value || typeof value !== 'object') return null
  const meta = value as Record<string, unknown>
  if (typeof meta.id !== 'string' || !meta.id) return null
  if (typeof meta.file !== 'string' || !path.isAbsolute(meta.file)) return null
  if (!meta.file.toLowerCase().endsWith('.jsonl')) return null
  const updatedAt = Number(meta.updatedAt)
  const messageCount = Number(meta.messageCount)
  if (!Number.isFinite(updatedAt) || !Number.isFinite(messageCount) || messageCount < 0) return null
  const createdAt = Number(meta.createdAt)
  return {
    id: meta.id,
    file: meta.file,
    cwd: typeof meta.cwd === 'string' ? meta.cwd : '',
    ...(typeof meta.name === 'string' && meta.name ? { name: meta.name } : {}),
    preview: typeof meta.preview === 'string' ? meta.preview : '',
    createdAt: Number.isFinite(createdAt) ? createdAt : 0,
    updatedAt,
    messageCount,
    ...(typeof meta.model === 'string' && meta.model ? { model: meta.model } : {})
  }
}

async function loadSessionIndexSnapshot(file: string, generation: number): Promise<void> {
  let raw: string
  try {
    const stats = await stat(file)
    if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_SESSION_INDEX_SNAPSHOT_BYTES) return
    raw = await readFile(file, 'utf8')
  } catch {
    // No index yet, or it is not ours to read: the walk starts cold.
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return
  }
  if (!parsed || typeof parsed !== 'object') return
  const payload = parsed as { version?: unknown; entries?: unknown }
  if (payload.version !== 1 || !Array.isArray(payload.entries)) return
  const entries = new Map<string, SessionIndexEntry>()
  for (const value of payload.entries) {
    const entry = readSessionIndexEntry(value)
    if (entry) entries.set(entry.key, entry)
  }
  // A reconfigure while this read was in flight owns the map now.
  if (generation !== sessionIndexSnapshotGeneration) return
  sessionIndexSnapshot = entries
}

/**
 * Answer one conversation from the saved index, if it still describes the file.
 *
 * The key came from a path this process enumerated, and the identity, mtime and
 * size come from the same `lstat` a cache hit uses: the index is admitted under
 * exactly the rule the in-memory cache is trusted under, so a file that changed
 * while the app was closed is read again and the entry bought nothing.
 */
async function admittedSessionIndexEntry(
  key: string,
  file: string,
  sessionRoot?: string | readonly string[],
  dirAlreadyVerified = false
): Promise<SessionMeta | null> {
  const entry = sessionIndexSnapshot.get(key)
  if (!entry) return null
  sessionIndexSnapshot.delete(key)
  const stats = await statCachedSessionFile(file, sessionRoot, dirAlreadyVerified)
  if (
    stats === null ||
    entry.identity !== fileIdentity(stats) ||
    entry.mtime !== stats.mtimeMs ||
    entry.size !== stats.size
  ) {
    return null
  }
  const meta: SessionMeta = { ...entry.meta, file }
  recordInCache(
    key,
    { identity: entry.identity, mtime: entry.mtime, size: entry.size, meta },
    // Written by the last launch: admitting it is not a change to write back.
    true
  )
  // The append point travels with the metadata: the first turn after a launch
  // then extends the conversation instead of reading it again.
  if (entry.append) recordAppendState(key, entry.append)
  return meta
}

/** Wait for the configured index to be read before walking the library. */
async function awaitSessionIndexSnapshot(): Promise<void> {
  if (sessionIndexSnapshotLoad) await sessionIndexSnapshotLoad
}

/** Schedule a write of the index; a run of listings writes once. */
function scheduleSessionIndexSnapshotSave(): void {
  if (!sessionIndexSnapshotFile) return
  if (sessionIndexSnapshotTimer) clearTimeout(sessionIndexSnapshotTimer)
  const timer = setTimeout(() => {
    sessionIndexSnapshotTimer = undefined
    void saveSessionIndexSnapshot()
  }, SESSION_INDEX_SAVE_DELAY_MS)
  // A pending write is not a reason for the process to stay alive.
  timer.unref?.()
  sessionIndexSnapshotTimer = timer
}

let sessionIndexSaveInFlight: Promise<void> | null = null

function saveSessionIndexSnapshot(): Promise<void> {
  const run = async (): Promise<void> => {
    while (true) {
      const file = sessionIndexSnapshotFile
      const generation = sessionIndexSnapshotGeneration
      if (!file) return
      const revision = sessionMetaRevision
      if (revision === sessionIndexSnapshotSavedRevision) return
      // The revision moved, but perhaps only because the index's own rows were
      // admitted back into the cache: the file already says exactly this.
      if (!sessionIndexDirty) return
      const entries: SessionIndexEntry[] = []
      for (const [key, entry] of sessionMetaCache) {
        const append = sessionAppendStates.get(key)
        entries.push({
          key,
          identity: entry.identity,
          mtime: entry.mtime,
          size: entry.size,
          meta: entry.meta,
          ...(append ? { append } : {})
        })
      }
      if (entries.length === 0) return
      const payload = JSON.stringify({ version: 1, entries })
      // The bound the load enforces is bytes; a title full of CJK is three a
      // character, so the payload is measured the same way it will be read.
      if (Buffer.byteLength(payload, 'utf8') > MAX_SESSION_INDEX_SNAPSHOT_BYTES) return
      const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
      try {
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(temp, payload, 'utf8')
        if (sessionIndexSnapshotFile !== file || sessionIndexSnapshotGeneration !== generation) {
          await unlink(temp).catch(() => {})
          continue
        }
        await rename(temp, file)
        if (sessionIndexSnapshotGeneration === generation) {
          sessionIndexSnapshotSavedRevision = revision
          // What is on disk matches what this process knows only if no new
          // mutations arrived during `writeFile`/`rename`.
          if (sessionMetaRevision === revision) {
            sessionIndexDirty = false
            return
          }
        } else {
          continue
        }
      } catch {
        await unlink(temp).catch(() => {})
        // A failed write costs the next launch its warm start, not this run.
        if (sessionIndexSnapshotGeneration === generation) {
          sessionIndexSnapshotSavedRevision = -1
        }
        return
      }
    }
  }

  const chained = (sessionIndexSaveInFlight ?? Promise.resolve()).then(run, run)
  sessionIndexSaveInFlight = chained
  void chained.finally(() => {
    if (sessionIndexSaveInFlight === chained) sessionIndexSaveInFlight = null
  })
  return chained
}

/** Write the index now instead of waiting out the debounce (tests and shutdown). */
export async function flushSessionIndexSnapshot(): Promise<void> {
  if (sessionIndexSnapshotTimer) {
    clearTimeout(sessionIndexSnapshotTimer)
    sessionIndexSnapshotTimer = undefined
  }
  await sessionIndexSnapshotLoad
  await saveSessionIndexSnapshot()
}

/**
 * How the conversation itself was read: extended from the records Pi appended,
 * or read from the file — and how much the kept copies are estimated to cost.
 * For diagnostics and tests.
 */
export function getSessionConversationCacheStats(): {
  entries: number
  appends: number
  reads: number
  bytes: number
} {
  return {
    entries: sessionMessagesCache.size,
    appends: sessionConversationAppends,
    reads: sessionConversationReads,
    bytes: sessionMessagesCacheBytes
  }
}

/**
 * What the session layer asked the filesystem to prove, for diagnostics and
 * the perf gate.
 *
 * A listing of a folder it has already resolved must not resolve a path again:
 * containment is structural there, and the file itself only needs one `lstat`
 * and the handle's own identity. These two counters make that a structural
 * assertion instead of a stopwatch — a machine's load cannot move a count.
 */
export function getSessionVerificationStats(): { fileOpens: number; pathVerifications: number } {
  return { fileOpens: sessionFileOpens, pathVerifications: sessionPathVerifications }
}

function recordInCache(key: string, entry: SessionCacheEntry, restored = false): void {
  forgetSessionMeta(key, restored)
  const bytes = sessionMetaEntryBytes(key, entry)
  while (sessionMetaCacheBytes + bytes > sessionMetaCacheLimit && sessionMetaCache.size > 0) {
    const oldestKey = sessionMetaCache.keys().next().value
    if (oldestKey === undefined) break
    forgetSessionMeta(oldestKey)
    // The append state belongs to the conversation it was taken from, and it
    // is only useful while that conversation is cached.
    forgetAppendState(oldestKey)
  }
  sessionMetaCache.set(key, entry)
  sessionMetaCacheBytes += bytes
  sessionMetaRevision += 1
  if (!restored) sessionIndexDirty = true
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** Wait between background pages; the timer never holds the process open. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Bound the sessions parsed at once across every caller.
 *
 * The per-directory workers below make the global listing faster, but a
 * medium session is held as parsed entries for its whole branch, so sixteen
 * 20 MB files at once would be a memory spike, not a speed-up. Opening and
 * stat-ing still run concurrently; only the parse waits for a slot.
 */
let activeMetaParses = 0
const metaParseWaiters: Array<() => void> = []

async function withMetaParseSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeMetaParses >= MAX_CONCURRENT_SESSION_META_READS) {
    await new Promise<void>((resolve) => metaParseWaiters.push(resolve))
  } else {
    activeMetaParses += 1
  }
  try {
    return await task()
  } finally {
    // Hand the slot straight to the next waiter, so a reader that resumed on
    // the same tick cannot push the count past the limit.
    const next = metaParseWaiters.shift()
    if (next) next()
    else activeMetaParses -= 1
  }
}

/**
 * Returns metadata for a session file from an already-verified open handle,
 * reusing the incremental (identity, mtime, size) LRU cache when valid.
 */
export async function getSessionMetaFromHandle(
  file: string,
  handle: FileHandle,
  knownStats?: Stats
): Promise<SessionMeta | null> {
  const key = canonicalSessionFile(file)
  const s = knownStats ?? await handle.stat()
  const identity = fileIdentity(s)
  const cached = sessionMetaCache.get(key)
  if (cached && cached.identity === identity && cached.mtime === s.mtimeMs && cached.size === s.size) {
    sessionMetaCache.delete(key)
    sessionMetaCache.set(key, cached)
    return cached.meta
  }

  const meta = await withMetaParseSlot(() =>
    parseSession(file, { size: s.size, mtimeMs: s.mtimeMs, identity }, handle, { cacheMessages: false })
  )
  if (meta) {
    recordInCache(key, {
      identity,
      mtime: s.mtimeMs,
      size: s.size,
      meta
    })
  } else {
    forgetSessionMeta(key)
  }
  return meta
}

/** Verify containment & regular single-link status using one `lstat` when directory is already verified. */
async function statCachedSessionFile(
  file: string,
  sessionRoot?: string | readonly string[],
  dirAlreadyVerified = false
): Promise<Stats | null> {
  if (path.extname(file).toLowerCase() !== '.jsonl') return null
  if (sessionRoot && !dirAlreadyVerified) {
    if (!path.isAbsolute(file)) return null
    const roots = Array.isArray(sessionRoot) ? sessionRoot : [sessionRoot]
    const target = path.resolve(file)
    try {
      const parentReal = await realpath(path.dirname(target))
      let inside = false
      for (const root of roots) {
        if (typeof root !== 'string' || !root.trim()) continue
        const rootReal = await realpath(path.resolve(root)).catch(() => null)
        if (rootReal && isBelowDirectory(rootReal, path.join(parentReal, path.basename(target)))) {
          inside = true
          break
        }
      }
      if (!inside) return null
    } catch {
      return null
    }
  }
  try {
    const s = await lstat(file)
    if (s.isSymbolicLink() || !s.isFile() || s.nlink > 1) return null
    return s
  } catch {
    return null
  }
}

/**
 * Returns metadata for a session file, reusing the incremental (mtime, size) cache
 * when valid and coalescing in-flight concurrent reads.
 *
 * `verifiedKey` is the canonical key of a file the caller enumerated itself,
 * inside a folder it already resolved and checked below the session root —
 * `listSessions` is the caller. It turns the two questions this function would
 * otherwise ask the filesystem — "what is this path's canonical spelling" and
 * "did this path escape the store" — into facts the walk already knows, which
 * is most of the per-file cost of a cold listing.
 */
export async function getSessionMeta(
  file: string,
  sessionRoot?: string | readonly string[],
  preResolvedRoot?: string,
  dirAlreadyVerified = false,
  verifiedKey?: string
): Promise<SessionMeta | null> {
  const verified = dirAlreadyVerified
  const key = verified ? verifiedKey ?? canonicalKnownPath(file) : canonicalSessionFile(file)
  const inFlightKey = sessionRoot ? `${key}\0${JSON.stringify(sessionRoot)}` : key
  const existing = inFlightReads.get(inFlightKey)
  if (existing) return existing

  const task = (async (): Promise<SessionMeta | null> => {
    const cached = sessionMetaCache.get(key)
    if (cached) {
      const fastStats = await statCachedSessionFile(file, sessionRoot, dirAlreadyVerified)
      if (
        fastStats &&
        cached.identity === fileIdentity(fastStats) &&
        cached.mtime === fastStats.mtimeMs &&
        cached.size === fastStats.size
      ) {
        sessionMetaCache.delete(key)
        sessionMetaCache.set(key, cached)
        return cached.meta
      }
    }

    // Nothing in memory: the index written by the last launch is asked first.
    // It is admitted under the same identity/mtime/size rule the cache is
    // trusted under, so a conversation that changed while the app was closed is
    // parsed again instead of coming back stale.
    const admitted = await admittedSessionIndexEntry(key, file, sessionRoot, dirAlreadyVerified)
    if (admitted) return admitted

    const verifiedOpen = verified
      ? await openVerifiedSessionFile(
          file,
          sessionRoot ?? resolveSessionRoots(),
          typeof sessionRoot === 'string' ? preResolvedRoot : undefined
        )
      : null
    const opened = verified
      ? verifiedOpen
      : sessionRoot
        ? await openSessionFile(file, sessionRoot, false, typeof sessionRoot === 'string' ? preResolvedRoot : undefined)
        : null
    if (!verified && sessionRoot && !opened) {
      forgetSessionMeta(key)
      return null
    }
    if (verified && !opened) {
      // A listing file that stopped being a single-link regular file between
      // the walk and the open is not this conversation any more.
      forgetSessionMeta(key)
      return null
    }
    try {
      const s = opened ? await opened.handle.stat() : await stat(file)
      const identity = fileIdentity(s)
      const latestCached = sessionMetaCache.get(key)
      if (latestCached && latestCached.identity === identity && latestCached.mtime === s.mtimeMs && latestCached.size === s.size) {
        sessionMetaCache.delete(key)
        sessionMetaCache.set(key, latestCached)
        return latestCached.meta
      }
      // The file grew: Pi appended a turn. When the appended records continue
      // the same branch, the metadata is extended instead of read again.
      if (latestCached && latestCached.identity === identity && s.size > latestCached.size) {
        const appended = await appendSessionMeta(key, file, latestCached, s, opened?.handle)
        if (appended) {
          sessionMetaAppends += 1
          recordInCache(key, { identity, mtime: s.mtimeMs, size: s.size, meta: appended })
          return appended
        }
      }

      sessionMetaScans += 1
      const meta = await withMetaParseSlot(() =>
        parseSession(file, { size: s.size, mtimeMs: s.mtimeMs, identity }, opened?.handle, {
          cacheMessages: false,
          key
        })
      )
      if (meta) {
        recordInCache(key, {
          identity,
          mtime: s.mtimeMs,
          size: s.size,
          meta
        })
      } else {
        forgetSessionMeta(key)
      }
      return meta
    } catch {
      forgetSessionMeta(key)
      return null
    } finally {
      if (opened) await opened.handle.close().catch(() => {})
    }
  })()

  inFlightReads.set(inFlightKey, task)
  try {
    return await task
  } finally {
    inFlightReads.delete(inFlightKey)
  }
}

function parseSessionTreeEntry(raw: string): TreeEntry | undefined {
  const line = raw.replace(/^\uFEFF/, '').trim()
  if (!line) return
  try {
    const parsed = JSON.parse(line) as TreeEntry
    if (parsed && typeof parsed === 'object' && parsed.type) return parsed
  } catch {
    /* a torn line is not a message */
  }
}

function activeBranchWithDiagnostics(
  lines: string[],
  leafId?: string,
  allowUnambiguousRecovery = true
): { branch: TreeEntry[]; historyTruncated: boolean } {
  const entries: TreeEntry[] = []
  let skippedCorruptLines = 0
  for (const raw of lines) {
    const trimmed = raw.replace(/^\uFEFF/, '').trim()
    if (!trimmed) continue
    const entry = parseSessionTreeEntry(trimmed)
    if (!entry) {
      skippedCorruptLines += 1
      continue
    }
    if (entry.type !== 'session') entries.push(entry)
  }
  return branchFromEntriesWithDiagnostics(entries, {
    leafId,
    skippedCorruptLines,
    allowUnambiguousRecovery
  })
}

/** The transcript cache deliberately includes pre-compaction history. Read
 * the active branch itself for the context inspector, on the verified handle. */
export async function readSavedContext(
  file: string,
  handle: FileHandle,
  options?: { stripImageData?: boolean }
) {
  const { size } = await handle.stat()
  const start = Math.max(0, size - MAX_SESSION_BYTES)
  const stripImageData = options?.stripImageData === true
  const entries: TreeEntry[] = []
  let skippedCorruptLines = 0
  let end = start
  await forEachJsonlBuffer(file, size - start, start, start > 0, handle, (lineBuf, _, offset) => {
    end = offset
    let sIdx = 0
    let eIdx = lineBuf.length
    if (eIdx >= 3 && lineBuf[0] === 0xef && lineBuf[1] === 0xbb && lineBuf[2] === 0xbf) sIdx = 3
    while (sIdx < eIdx && lineBuf[sIdx]! <= 0x20) sIdx += 1
    while (eIdx > sIdx && lineBuf[eIdx - 1]! <= 0x20) eIdx -= 1
    if (sIdx === eIdx) return
    const trimmedBuf = sIdx === 0 && eIdx === lineBuf.length ? lineBuf : lineBuf.subarray(sIdx, eIdx)
    const entry = stripImageData
      ? parseSavedContextTreeEntry(trimmedBuf)
      : parseSessionTreeEntry(trimmedBuf.toString('utf8').replace(/^\uFEFF/, '').trim())
    if (!entry) {
      skippedCorruptLines += 1
      return
    }
    if (entry.type !== 'session') entries.push(entry)
  })
  const { branch, historyTruncated } = branchFromEntriesWithDiagnostics(entries, {
    skippedCorruptLines,
    allowUnambiguousRecovery: false
  })
  return { messages: savedContextMessages(branch), partial: start > 0 || historyTruncated || end !== size }
}

// Keep only the last bounded inspector projection, never the source messages.
// The IPC handler still verifies and opens the file for every request.
let savedSnapshot: {
  file: string
  stamp: string
  value: ReturnType<typeof contextSnapshot>
  expiry: NodeJS.Timeout
} | undefined

function clearSavedSnapshot() {
  if (savedSnapshot) clearTimeout(savedSnapshot.expiry)
  savedSnapshot = undefined
}

export async function contextFileStamp(handle: FileHandle) {
  const s = await handle.stat({ bigint: true })
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
}

export async function readSavedContextSnapshot(
  file: string,
  handle: FileHandle
): Promise<{ snapshot: ReturnType<typeof contextSnapshot>; stamp: string }> {
  const version = sessionInvalidationVersion
  const stamp = await contextFileStamp(handle)
  if (savedSnapshot?.file === file && savedSnapshot.stamp === stamp) {
    return { snapshot: savedSnapshot.value, stamp }
  }
  const saved = await readSavedContext(file, handle, { stripImageData: true })
  const value = contextSnapshot(saved.messages, 'saved', saved.partial)
  // A short read, a broken chain or a write during the scan must never
  // turn a one-off partial result into the next visit's reading.
  if (!saved.partial && stamp === await contextFileStamp(handle) && version === sessionInvalidationVersion) {
    clearSavedSnapshot()
    const expiry = setTimeout(clearSavedSnapshot, 60_000)
    expiry.unref()
    savedSnapshot = { file, stamp, value, expiry }
  }
  return { snapshot: value, stamp }
}

function activeBranch(lines: string[], leafId?: string): TreeEntry[] {
  return activeBranchWithDiagnostics(lines, leafId).branch
}

/**
 * Active-branch entries, leaf first in the walk and then reversed into order.
 *
 * When unparseable JSONL lines broke the active parent chain, flag
 * `historyTruncated: true` so the UI warns the reader instead of silently
 * dropping earlier turns, and stitch unambiguous linear preceding history when
 * no alternate branch exists.
 */
function branchFromEntriesWithDiagnostics<T extends BaseEntry>(
  entries: T[],
  options: { leafId?: string; skippedCorruptLines?: number; allowUnambiguousRecovery?: boolean } = {}
): { branch: T[]; historyTruncated: boolean } {
  const { leafId, skippedCorruptLines = 0, allowUnambiguousRecovery = true } = options
  const parentIds = new Set<string>()
  const byId = new Map<string, T>()
  for (const entry of entries) {
    if (!entry.id) continue
    byId.set(entry.id, entry)
    if (entry.parentId) parentIds.add(entry.parentId)
  }
  let leaf = leafId ? byId.get(leafId) : undefined
  if (!leafId) {
    for (const entry of entries) {
      if (entry.id && !parentIds.has(entry.id)) leaf = entry
    }
    leaf ??= entries.at(-1)
  }
  const seen = new Set<string>()
  const walkFrom = (start: T | undefined): T[] => {
    const segment: T[] = []
    let cursor = start
    while (cursor && cursor.id && !seen.has(cursor.id)) {
      seen.add(cursor.id)
      segment.push(cursor)
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined
    }
    segment.reverse()
    return segment
  }
  const branch = walkFrom(leaf)

  let historyTruncated = false
  if (skippedCorruptLines > 0) {
    while (branch.length > 0) {
      const head = branch[0]!
      if (!head.parentId || byId.has(head.parentId)) break
      historyTruncated = true
      if (!allowUnambiguousRecovery) break
      const headIndex = entries.indexOf(head)
      if (headIndex <= 0) break
      const precedingLeaves: T[] = []
      for (let index = 0; index < headIndex; index += 1) {
        const candidate = entries[index]!
        if (!candidate.id || seen.has(candidate.id)) continue
        if (!parentIds.has(candidate.id)) precedingLeaves.push(candidate)
      }
      if (precedingLeaves.length !== 1) break
      const recovered = walkFrom(precedingLeaves[0])
      if (recovered.length === 0) break
      branch.unshift(...recovered)
    }
  }
  return { branch, historyTruncated }
}

/** Active-branch entries, leaf first in the walk and then reversed into order. */
function branchFromEntries(entries: TreeEntry[], leafId?: string): TreeEntry[] {
  return branchFromEntriesWithDiagnostics(entries, { leafId }).branch
}

async function readEarlierBranch(
  file: string,
  leafId: string,
  beforeOffset: number,
  handle: FileHandle | undefined,
  shouldStop?: () => boolean
): Promise<TreeEntry[]> {
  // Follow the saved parent, even when a long abandoned branch separates it
  // from the tail. Test one bounded window at a time.
  while (beforeOffset > 0 && !shouldStop?.()) {
    const start = Math.max(0, beforeOffset - MAX_SESSION_BYTES)
    // Include the preceding byte so a record starting exactly at start is kept.
    const readStart = Math.max(0, start - 1)
    const lines: string[] = []
    let firstRecordStart: number | undefined
    for await (const record of readJsonlRecords(file, beforeOffset - readStart, readStart, start > 0, handle)) {
      if (shouldStop?.()) return []
      if (!record.terminated) continue
      firstRecordStart ??= record.startOffset
      lines.push(record.line)
      if (lines.length % 256 === 0) await yieldToEventLoop()
    }
    const branch = activeBranch(lines, leafId)
    if (branch.length) return branch
    // The skipped partial record can be complete in the preceding window.
    beforeOffset = firstRecordStart ?? start
  }
  return []
}

function parseSideChatReferences(raw: unknown): SideChatReference[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const valid: SideChatReference[] = []
  for (const item of raw) {
    if (valid.length >= MAX_SIDE_CHAT_REFERENCES) break
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (typeof rec.id !== 'string' || !rec.id || typeof rec.sourceMainKey !== 'string' || !rec.sourceMainKey) {
      continue
    }
    const kind = rec.kind
    if (kind === 'selection') {
      const source = rec.source
      if (
        (source === 'user' || source === 'assistant' || source === 'tool' || source === 'thinking') &&
        typeof rec.snippet === 'string'
      ) {
        valid.push({
          id: rec.id,
          kind: 'selection',
          sourceMainKey: rec.sourceMainKey,
          ...(typeof rec.turnId === 'string' ? { turnId: rec.turnId } : {}),
          ...(typeof rec.messageId === 'string' ? { messageId: rec.messageId } : {}),
          source,
          snippet: rec.snippet.slice(0, MAX_SIDE_CHAT_SNIPPET_CHARS)
        })
      }
    } else if (kind === 'turn') {
      if (typeof rec.turnId === 'string' && typeof rec.turnOrdinal === 'number' && typeof rec.preview === 'string') {
        valid.push({
          id: rec.id,
          kind: 'turn',
          sourceMainKey: rec.sourceMainKey,
          turnId: rec.turnId,
          turnOrdinal: rec.turnOrdinal,
          ...(typeof rec.assistantMessageId === 'string' ? { assistantMessageId: rec.assistantMessageId } : {}),
          preview: rec.preview.slice(0, MAX_SIDE_CHAT_SNIPPET_CHARS)
        })
      }
    } else if (kind === 'tool') {
      const status = rec.status
      if (
        typeof rec.toolCallId === 'string' &&
        typeof rec.toolName === 'string' &&
        typeof rec.summary === 'string' &&
        (status === 'proposed' || status === 'running' || status === 'ok' || status === 'error' || status === 'aborted')
      ) {
        valid.push({
          id: rec.id,
          kind: 'tool',
          sourceMainKey: rec.sourceMainKey,
          ...(typeof rec.turnId === 'string' ? { turnId: rec.turnId } : {}),
          toolCallId: rec.toolCallId,
          toolName: rec.toolName,
          summary: rec.summary.slice(0, MAX_SIDE_CHAT_SNIPPET_CHARS),
          status
        })
      }
    } else if (kind === 'error') {
      if (typeof rec.message === 'string') {
        valid.push({
          id: rec.id,
          kind: 'error',
          sourceMainKey: rec.sourceMainKey,
          ...(typeof rec.turnId === 'string' ? { turnId: rec.turnId } : {}),
          ...(typeof rec.title === 'string' ? { title: rec.title } : {}),
          message: rec.message.slice(0, MAX_SIDE_CHAT_SNIPPET_CHARS)
        })
      }
    } else if (kind === 'file-diff') {
      if (typeof rec.filePath === 'string') {
        const range = rec.lineRange
        const lineRange =
          range &&
          typeof range === 'object' &&
          !Array.isArray(range) &&
          typeof (range as Record<string, unknown>).start === 'number' &&
          typeof (range as Record<string, unknown>).end === 'number'
            ? {
                start: (range as { start: number }).start,
                end: (range as { end: number }).end
              }
            : undefined
        valid.push({
          id: rec.id,
          kind: 'file-diff',
          sourceMainKey: rec.sourceMainKey,
          filePath: rec.filePath,
          ...(lineRange ? { lineRange } : {}),
          ...(typeof rec.snippet === 'string' ? { snippet: rec.snippet.slice(0, MAX_SIDE_CHAT_SNIPPET_CHARS) } : {})
        })
      }
    }
  }
  return valid.length > 0 ? valid : undefined
}

function hasUpcomingUserMessageBeforeAssistant(entries: BaseEntry[], fromIndex: number): boolean {
  for (let i = fromIndex + 1; i < entries.length; i += 1) {
    const candidate = entries[i]!
    if (
      candidate.type === 'custom' &&
      (candidate as BaseEntry & { customType?: unknown }).customType === SIDE_CHAT_TURN_META_ENTRY_TYPE
    ) {
      return false
    }
    if (candidate.type !== 'message') continue
    const msg = (candidate as BaseEntry & { message?: AgentMessage }).message
    if (!msg) continue
    if (msg.role === 'user') return true
    if (msg.role === 'assistant') return false
  }
  return false
}

/**
 * A branch projected into messages, with the state a later record needs.
 *
 * The side-chat references of a turn are written before the turn's prompt, so
 * they wait for the next user message; the index of the last user message
 * without an assistant reply says where a reference belongs when the turn
 * never asks anything. An append continues the projection, so it carries both.
 */
interface BranchProjection {
  messages: AgentMessage[]
  pendingSideRefs: SideChatReference[] | undefined
  unansweredUserIndex: number
}

function messagesFromBranch(
  entries: BaseEntry[],
  carry?: { messages?: AgentMessage[]; pendingSideRefs?: SideChatReference[]; unansweredUserIndex?: number }
): BranchProjection {
  const messages: AgentMessage[] = carry?.messages ? [...carry.messages] : []
  let pendingSideRefs: SideChatReference[] | undefined = carry?.pendingSideRefs
  let unansweredUserIndex = carry?.unansweredUserIndex ?? -1

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!
    if (entry.type === 'custom') {
      const custom = entry as BaseEntry & { customType?: unknown; data?: unknown }
      if (custom.customType === RUN_START_CUSTOM_TYPE) {
        // A run boundary, kept in the projection (not rendered) so hydration
        // can tell the prompt that opened this run from an interjection into
        // the previous one: on disk both follow a tool result.
        const stamp = custom.timestamp
        messages.push({
          role: 'custom',
          customType: RUN_START_CUSTOM_TYPE,
          content: '',
          timestamp: typeof stamp === 'number' ? stamp : Date.parse(String(stamp ?? '')) || Date.now()
        })
        continue
      }
      if (
        custom.customType === SIDE_CHAT_TURN_META_ENTRY_TYPE &&
        custom.data &&
        typeof custom.data === 'object'
      ) {
        const refs = parseSideChatReferences((custom.data as { references?: unknown }).references)
        if (refs) {
          if (hasUpcomingUserMessageBeforeAssistant(entries, index)) {
            pendingSideRefs = refs
          } else if (unansweredUserIndex >= 0 && !messages[unansweredUserIndex]?.sideRefs) {
            messages[unansweredUserIndex] = { ...messages[unansweredUserIndex]!, sideRefs: refs }
          } else {
            pendingSideRefs = refs
          }
        }
      }
      continue
    }
    if (entry.type === 'custom_message') {
      const custom = entry as BaseEntry & {
        customType?: unknown
        content?: AgentMessage['content']
        display?: unknown
        details?: unknown
      }
      if (custom.customType !== GOAL_CONTINUE_CUSTOM_TYPE) continue
      const timestamp = custom.timestamp
      messages.push({
        role: 'custom',
        customType: GOAL_CONTINUE_CUSTOM_TYPE,
        content: custom.content ?? '',
        display: typeof custom.display === 'boolean' ? custom.display : false,
        ...(custom.details !== undefined ? { details: custom.details } : {}),
        ...(custom.id ? { entryId: custom.id } : {}),
        timestamp: typeof timestamp === 'number' ? timestamp : Date.parse(String(timestamp ?? '')) || Date.now()
      })
      continue
    }
    if (entry.type !== 'message') continue
    const message = (entry as BaseEntry & { message?: AgentMessage }).message
    if (!message) continue
    const timestamp = message.timestamp
    const isUser = message.role === 'user'
    const attachedSideRefs = isUser ? pendingSideRefs ?? message.sideRefs : undefined
    if (isUser) pendingSideRefs = undefined
    messages.push({
      ...message,
      ...(isUser && typeof entry.id === 'string' ? { entryId: entry.id } : {}),
      ...(attachedSideRefs ? { sideRefs: attachedSideRefs } : {}),
      timestamp: typeof timestamp === 'number' ? timestamp : Date.parse(String(timestamp ?? '')) || Date.now()
    })
    if (isUser) {
      unansweredUserIndex = messages.length - 1
    } else if (message.role === 'assistant') {
      unansweredUserIndex = -1
    }
  }
  return { messages, pendingSideRefs, unansweredUserIndex }
}

function hasExternalContext(entries: BaseEntry[]): boolean {
  return entries.some((entry) => {
    const record = entry as BaseEntry & { customType?: unknown; data?: unknown }
    if (record.type === 'custom' && record.customType === EXTERNAL_CONTEXT_ENTRY) return true
    if (record.type !== 'custom' || record.customType !== EXTERNAL_TOOL_OVERRIDE_ENTRY) return false
    if (!record.data || typeof record.data !== 'object') return false
    const data = record.data as { toolName?: unknown; toolNames?: unknown }
    const names = Array.isArray(data.toolNames) ? data.toolNames : [data.toolName]
    return names.some((toolName) =>
      typeof toolName === 'string' &&
      (LOCAL_TOOL_NAMES as readonly string[]).includes(toolName)
    )
  })
}

function hasExternalContextChecked(entries: BaseEntry[]): boolean {
  const lastMessageIndex = entries.reduce(
    (last, entry, index) => entry.type === 'message' ? index : last,
    -1
  )
  return entries.some((entry, index) => {
    const record = entry as BaseEntry & { customType?: unknown; data?: unknown }
    const data = record.data as { version?: unknown } | undefined
    return record.type === 'custom' &&
      record.customType === EXTERNAL_CONTEXT_CHECKED_ENTRY &&
      data?.version === EXTERNAL_CONTEXT_CLASSIFICATION_VERSION &&
      index > lastMessageIndex
  })
}

function hasExternalContextUnknown(entries: BaseEntry[]): boolean {
  return entries.some((entry) => {
    const record = entry as BaseEntry & { customType?: unknown }
    return record.type === 'custom' && record.customType === EXTERNAL_CONTEXT_UNKNOWN_ENTRY
  })
}

function hasLocalToolCall(entries: BaseEntry[]): boolean {
  return entries.some((entry) => {
    if (entry.type !== 'message') return false
    const message = (entry as BaseEntry & { message?: { content?: unknown } }).message
    if (!Array.isArray(message?.content)) return false
    return message.content.some((block) => {
      if (!block || typeof block !== 'object') return false
      const call = block as { type?: unknown; name?: unknown }
      return call.type === 'toolCall' &&
        typeof call.name === 'string' &&
        (LOCAL_TOOL_NAMES as readonly string[]).includes(call.name)
    })
  })
}

/**
 * Messages on the active branch, without starting Pi.
 * Compaction and bookkeeping entries stay out; the leaf walk already follows
 * the branch Pi would show.
 */
export interface SessionConversationRead {
  messages: AgentMessage[]
  originalSession?: true
  externalContext: boolean
  contextChecked: boolean
  taskMode?: SessionTaskMode
  /** True when corrupt JSONL lines broke the active branch chain during parse. */
  historyTruncated?: boolean
}

export interface SessionConversationWindowRead extends SessionConversationRead {
  historyTruncated: boolean
}

export interface ReadSessionOptions {
  shouldStop?: () => boolean
  /**
   * Strip oversized base64 image payloads at the raw buffer level before JSON.parse.
   * Callers that only inspect text/metadata (memory extraction, prompt prediction)
   * skip decoding and parsing tens of megabytes of screenshots. Stripped reads
   * never write to the full-fidelity conversation cache.
   */
  stripImageData?: boolean
  /** Memory extraction needs private checkpoints omitted from the UI projection. */
  onGoalHistory?: (branch: readonly BaseEntry[]) => void
}

function taskModeFromBranch(branch: BaseEntry[]): SessionTaskMode | undefined {
  const entry = branch.findLast((item) =>
    item.type === 'custom' && (item as { customType?: unknown }).customType === TASK_MODE_STATUS_KEY
  )
  const data = (entry as { data?: unknown } | undefined)?.data
  if (!data || typeof data !== 'object') return
  const { mode, goal: savedGoal } = data as Record<string, unknown>
  const goal = readGoalState(savedGoal)
  return { mode: isAgentMode(mode) ? mode : 'default', ...(goal ? { goal } : {}) }
}

/**
 * A desktop bookkeeping record that continues the branch without changing it.
 *
 * These entries say what the agent was doing (a task mode, the external-context
 * classification) and never carry a message or a reference. Any other custom
 * entry — a side-chat reference, a rewind marker — has rules about the whole
 * conversation, so a file that grew by one is read again.
 */
function isAppendableBookkeepingEntry(entry: BaseEntry): boolean {
  if (entry.type !== 'custom') return false
  const customType = (entry as BaseEntry & { customType?: unknown }).customType
  return customType === EXTERNAL_CONTEXT_ENTRY ||
    customType === EXTERNAL_CONTEXT_CHECKED_ENTRY ||
    customType === EXTERNAL_CONTEXT_UNKNOWN_ENTRY ||
    customType === EXTERNAL_TOOL_OVERRIDE_ENTRY ||
    customType === TASK_MODE_STATUS_KEY
}

/**
 * The conversation state the appended records changed.
 *
 * The classification is a reading of the branch, so an unknown or checked mark
 * written at the end of the file has to move it exactly as a full read would:
 * a checked mark counts only when it follows the last message, and an unknown
 * mark or a local tool call clears it. The mode status is the newest one on the
 * branch, which is the last one appended (or the cached reading when none was).
 */
function appendedConversationState(
  cached: SessionConversationRead,
  state: ConversationAppendState,
  appended: BaseEntry[]
): {
  externalContext: boolean
  contextChecked: boolean
  contextUnknown: boolean
  taskMode?: SessionTaskMode
} {
  const lastMessageIndex = appended.reduce(
    (last, entry, index) => entry.type === 'message' ? index : last,
    -1
  )
  let checked = false
  let unknown = false
  for (let index = 0; index < appended.length; index += 1) {
    const entry = appended[index]!
    if (entry.type !== 'custom') continue
    const record = entry as BaseEntry & { customType?: unknown; data?: unknown }
    if (record.customType === EXTERNAL_CONTEXT_UNKNOWN_ENTRY) unknown = true
    if (record.customType !== EXTERNAL_CONTEXT_CHECKED_ENTRY) continue
    const data = record.data as { version?: unknown } | undefined
    if (index > lastMessageIndex && data?.version === EXTERNAL_CONTEXT_CLASSIFICATION_VERSION) {
      checked = true
    }
  }
  // An unclassifiable mark is cumulative: once the branch has one, a later
  // "checked" mark cannot turn the reading back on. Otherwise the old reading
  // stays true unless the appended records say otherwise — a local tool call is
  // what the classification was about, and a checked mark after the last
  // message settles it.
  const contextUnknown = state.contextUnknown || unknown
  const contextChecked = !contextUnknown &&
    (checked || (cached.contextChecked && !hasLocalToolCall(appended)))
  const taskModeEntry = appended.findLast(
    (entry) => entry.type === 'custom' &&
      (entry as BaseEntry & { customType?: unknown }).customType === TASK_MODE_STATUS_KEY
  )
  const taskMode = taskModeEntry ? taskModeFromBranch([taskModeEntry]) : cached.taskMode
  return {
    externalContext: cached.externalContext || hasExternalContext(appended),
    contextChecked,
    contextUnknown,
    ...(taskMode ? { taskMode } : {})
  }
}

/**
 * Extend a conversation's projection with the records Pi appended.
 *
 * The messages and the desktop's own bookkeeping are extended this way: the
 * bookkeeping continues the branch without changing a message, so a turn that
 * writes a mode status or a classification does not cost the whole file. A
 * record that carries a side-chat reference, a goal continuation or a rewind
 * marker has its own rules about the whole conversation, so a file that grew
 * by one is read again.
 */
async function appendConversation(
  file: string,
  cached: SessionConversationRead & {
    identity: string
    mtime: number
    size: number
    append?: ConversationAppendState
  },
  stats: Stats,
  handle?: FileHandle,
  shouldStop?: () => boolean
): Promise<{ conversation: SessionConversationRead; append: ConversationAppendState } | null> {
  const state = cached.append
  if (!state) return null
  if (cached.identity !== fileIdentity(stats)) return null
  const deltaBytes = stats.size - cached.size
  if (deltaBytes <= 0) return null

  const appended: BaseEntry[] = []
  const entries: BaseEntry[] = []
  let parent = state.leafId
  let appendAborted = false
  await forEachJsonlRecord(file, deltaBytes, cached.size, false, handle, (line) => {
    if (shouldStop?.()) {
      appendAborted = true
      return false
    }
    const entry = parseSessionTreeEntry(line)
    // A record the projection could not read ends the fast path.
    if (!entry) {
      appendAborted = true
      return false
    }
    // The chain has to continue the branch the projection was taken from: a
    // fork hangs its first record on an older entry, and the branch changes
    // with it.
    if ((entry.parentId ?? undefined) !== parent || !entry.id) {
      appendAborted = true
      return false
    }
    parent = entry.id
    if (entry.type === 'message') {
      entries.push(entry)
      appended.push(entry)
      return
    }
    if (!isAppendableBookkeepingEntry(entry)) {
      appendAborted = true
      return false
    }
    appended.push(entry)
  })
  if (appendAborted) return null
  if (!appended.length) return null

  const projection = messagesFromBranch(entries, {
    messages: cached.messages,
    pendingSideRefs: state.pendingSideRefs,
    unansweredUserIndex: state.unansweredUserIndex
  })
  const appendedState = appendedConversationState(cached, state, appended)
  const { contextUnknown, ...reading } = appendedState
  const conversation: SessionConversationRead = {
    messages: projection.messages,
    ...(cached.originalSession ? { originalSession: true } : {}),
    ...reading,
    ...(cached.historyTruncated ? { historyTruncated: true } : {})
  }
  return {
    conversation,
    append: {
      leafId: parent,
      pendingSideRefs: projection.pendingSideRefs,
      unansweredUserIndex: projection.unansweredUserIndex,
      contextUnknown
    }
  }
}

/** Active-branch messages plus Pi Desktop's persisted tool-source classification. */
export async function readSessionConversation(
  file: string,
  handle?: FileHandle,
  options?: ReadSessionOptions
): Promise<SessionConversationWindowRead> {
  let fileStats: Stats
  try {
    fileStats = handle ? await handle.stat() : await stat(file)
  } catch {
    deleteCachedSessionMessages(canonicalSessionFile(file))
    return { messages: [], externalContext: false, contextChecked: false, historyTruncated: false }
  }
  const identity = fileIdentity(fileStats)
  const key = canonicalSessionFile(file)
  const cached = sessionMessagesCache.get(key)
  if (
    cached && cached.identity === identity &&
    cached.mtime === fileStats.mtimeMs && cached.size === fileStats.size &&
    !(options?.onGoalHistory && cached.taskMode)
  ) {
    sessionMessagesCache.delete(key)
    sessionMessagesCache.set(key, cached)
    return {
      messages: cached.messages,
      externalContext: cached.externalContext,
      ...(cached.originalSession ? { originalSession: true as const } : {}),
      contextChecked: cached.contextChecked,
      ...(cached.taskMode ? { taskMode: cached.taskMode } : {}),
      historyTruncated: Boolean(cached.historyTruncated) || fileStats.size > MAX_SESSION_BYTES
    }
  }
  const stripImageData = options?.stripImageData === true
  if (!stripImageData && !options?.onGoalHistory) {
    if (fileStats.size > MAX_SESSION_BYTES) {
      deleteCachedSessionMessages(key)
    } else if (cached) {
      // The file grew: Pi appended a turn. When the appended records continue the
      // same branch, the projection is extended instead of read again. A file
      // over the reader's window cannot be extended: the window moves, and the
      // head of the conversation falls out of it.
      if (
        cached.identity === identity &&
        fileStats.size > cached.size &&
        fileStats.size <= MAX_SESSION_BYTES
      ) {
        const appended = await appendConversation(file, cached, fileStats, handle, options?.shouldStop)
        if (appended) {
          sessionConversationAppends += 1
          cacheSessionMessages(
            file,
            { size: fileStats.size, mtimeMs: fileStats.mtimeMs, identity },
            appended.conversation,
            appended.append
          )
          return {
            ...appended.conversation,
            historyTruncated: Boolean(appended.conversation.historyTruncated) || fileStats.size > MAX_SESSION_BYTES
          }
        }
      }
      deleteCachedSessionMessages(key)
    }
  }

  sessionConversationReads += 1
  // A conversation too long to hold at once still opens: the newest window of
  // the file carries the recent branch. The branch walk stops where the
  // window starts, so the transcript begins mid-history instead of refusing.
  const windowStart = fileStats.size > MAX_SESSION_BYTES
    ? fileStats.size - MAX_SESSION_BYTES
    : 0
  let firstRecordStart = windowStart
  let resolved: { branch: TreeEntry[]; historyTruncated: boolean }
  let firstHeaderEntry: TreeEntry | undefined

  if (stripImageData) {
    const entries: TreeEntry[] = []
    let skippedCorruptLines = 0
    let seenAny = false
    let stoppedDuringRead = false
    const consumeBuf = (lineBuf: Buffer, recordStart?: number): boolean | void => {
      if (options?.shouldStop?.()) {
        stoppedDuringRead = true
        return false
      }
      if (!seenAny && recordStart !== undefined) firstRecordStart = recordStart
      seenAny = true
      let sIdx = 0
      let eIdx = lineBuf.length
      if (eIdx >= 3 && lineBuf[0] === 0xef && lineBuf[1] === 0xbb && lineBuf[2] === 0xbf) sIdx = 3
      while (sIdx < eIdx && lineBuf[sIdx]! <= 0x20) sIdx += 1
      while (eIdx > sIdx && lineBuf[eIdx - 1]! <= 0x20) eIdx -= 1
      if (sIdx === eIdx) return
      const trimmedBuf = sIdx === 0 && eIdx === lineBuf.length ? lineBuf : lineBuf.subarray(sIdx, eIdx)
      const entry = parseSavedContextTreeEntry(trimmedBuf)
      if (!entry) {
        skippedCorruptLines += 1
        return
      }
      if (firstHeaderEntry === undefined && windowStart === 0 && !entries.length && skippedCorruptLines === 0) {
        firstHeaderEntry = entry
      }
      if (entry.type !== 'session') entries.push(entry)
    }
    await forEachJsonlBuffer(file, MAX_SESSION_BYTES, windowStart, windowStart > 0, handle, (lineBuf, recordStart) => {
      return consumeBuf(lineBuf, recordStart)
    })
    if (stoppedDuringRead) {
      return { messages: [], externalContext: false, contextChecked: false, historyTruncated: false }
    }
    if (!seenAny && windowStart > 0) {
      const previousNewline = await findPreviousNewline(file, windowStart, handle)
      if (previousNewline !== null) {
        const endOffset = previousNewline + 1
        const startOffset = Math.max(0, endOffset - MAX_SESSION_BYTES)
        entries.length = 0
        skippedCorruptLines = 0
        seenAny = false
        stoppedDuringRead = false
        await forEachJsonlBuffer(
          file,
          endOffset - startOffset,
          startOffset,
          startOffset > 0,
          handle,
          (lineBuf) => consumeBuf(lineBuf)
        )
        if (stoppedDuringRead) {
          return { messages: [], externalContext: false, contextChecked: false, historyTruncated: false }
        }
      }
    }
    if (!seenAny) {
      return {
        messages: [],
        externalContext: false,
        contextChecked: false,
        historyTruncated: windowStart > 0
      }
    }
    resolved = branchFromEntriesWithDiagnostics(entries, {
      skippedCorruptLines,
      allowUnambiguousRecovery: windowStart === 0
    })
  } else {
    const lines: string[] = []
    let stoppedDuringRead = false
    await forEachJsonlRecord(file, MAX_SESSION_BYTES, windowStart, windowStart > 0, handle, (line, recordStart) => {
      if (options?.shouldStop?.()) {
        stoppedDuringRead = true
        return false
      }
      if (!lines.length) firstRecordStart = recordStart
      lines.push(line)
    })
    if (stoppedDuringRead) {
      return { messages: [], externalContext: false, contextChecked: false, historyTruncated: false }
    }
    if (!lines.length && windowStart > 0) {
      // If one final record is larger than the tail window, the partial record
      // is correctly skipped but there are no later records to show. Fall back
      // to the newest bounded window before that record so the conversation is
      // still usable without loading the oversized result into memory.
      const previousNewline = await findPreviousNewline(file, windowStart, handle)
      if (previousNewline !== null) {
        const endOffset = previousNewline + 1
        const startOffset = Math.max(0, endOffset - MAX_SESSION_BYTES)
        lines.length = 0
        let stoppedFallback = false
        await forEachJsonlLine(
          file,
          endOffset - startOffset,
          startOffset,
          startOffset > 0,
          handle,
          (line) => {
            if (options?.shouldStop?.()) {
              stoppedFallback = true
              return false
            }
            lines.push(line)
          }
        )
        if (stoppedFallback) {
          return { messages: [], externalContext: false, contextChecked: false, historyTruncated: false }
        }
      }
    }
    if (!lines.length) {
      return {
        messages: [],
        externalContext: false,
        contextChecked: false,
        historyTruncated: windowStart > 0
      }
    }
    resolved = activeBranchWithDiagnostics(lines, undefined, windowStart === 0)
    if (windowStart === 0) firstHeaderEntry = parseSessionTreeEntry(lines[0])
  }

  let branch = resolved.branch
  let projection = messagesFromBranch(branch)
  let messages = projection.messages
  const missingParent = branch[0]?.parentId
  if (!messages.length && windowStart > 0 && missingParent) {
    const earlier = await readEarlierBranch(file, missingParent, firstRecordStart, handle, options?.shouldStop)
    branch = [...earlier, ...branch]
    projection = messagesFromBranch(branch)
    messages = projection.messages
  }
  const externalContext = hasExternalContext(branch)
  const contextChecked = !hasExternalContextUnknown(branch) && (
    hasExternalContextChecked(branch) || (fileStats.size <= MAX_SESSION_BYTES && !hasLocalToolCall(branch))
  )
  const taskMode = taskModeFromBranch(branch)
  const historyTruncated = windowStart > 0 || resolved.historyTruncated
  if (taskMode && !historyTruncated) options?.onGoalHistory?.(branch)
  const conversation = {
    messages,
    ...(windowStart === 0 && originalSession(file, firstHeaderEntry)
      ? { originalSession: true as const } : {}),
    externalContext,
    contextChecked,
    ...(taskMode ? { taskMode } : {}),
    ...(resolved.historyTruncated ? { historyTruncated: true } : {})
  }
  if (!stripImageData) {
    cacheSessionMessages(
      file,
      { size: fileStats.size, mtimeMs: fileStats.mtimeMs, identity },
      conversation,
      {
        leafId: branch[branch.length - 1]?.id,
        pendingSideRefs: projection.pendingSideRefs,
        unansweredUserIndex: projection.unansweredUserIndex,
        contextUnknown: hasExternalContextUnknown(branch)
      }
    )
  }
  return { ...conversation, historyTruncated }
}

/**
 * How much of one tool output a hydration carries.
 *
 * A conversation's recorded tool output is most of its bytes — on the real
 * library it is 98–99 % of a 23 MB hydration payload — and the transcript only
 * shows it when the reader opens that row. The bridge therefore carries a
 * preview (enough for the first page) and the reader fetches the rest when the
 * row is expanded; the session file is the source, `readToolOutput` reads it.
 */
const HYDRATED_TOOL_OUTPUT_CHARS = 16 * 1024
/** A screenshot smaller than this is cheap enough to carry; a bigger one is fetched. */
const HYDRATED_TOOL_IMAGE_CHARS = 16 * 1024
const HYDRATED_IMAGE_SENTINEL = '__pi_hydrated_image_clipped__'
const BUF_HYDRATED_IMAGE_SENTINEL = Buffer.from(HYDRATED_IMAGE_SENTINEL)
const BUF_DATA_KEY = Buffer.from('"data":"')
const BUF_CONTENT_IMG_PREFIX = Buffer.from('{"type":"image",')
const BUF_DETAILS_IMG_PREFIX = Buffer.from('"image":{')
/** One fetch of a tool output is bounded, so a runaway result cannot stall the bridge. */
const MAX_TOOL_OUTPUT_CHARS = 8 * 1024 * 1024
/** The details a fetch may carry back, in bytes of JSON. */
const MAX_TOOL_DETAILS_BYTES = 8 * 1024 * 1024

export interface TruncatedToolOutput {
  toolCallId: string
  /** How many characters the full result holds. */
  chars: number
  /** An image (a `computer` screenshot) was left out of the bridge copy. */
  image?: boolean
  /** The tool's details were shortened too — a subagent's child transcripts. */
  details?: boolean
}

/**
 * Shorten one tool result for the bridge: the text becomes a preview, a
 * screenshot is left out, and a subagent's child transcripts are dropped.
 *
 * A `computer` result stores one screenshot twice — once as an image block the
 * transcript never draws, once as `details.image` the row shows — and a
 * `subagent` result carries every child run's transcript in
 * `details.results[].messages`; together that is most of a large conversation's
 * bytes. All of it is fetched back when the reader opens the row (or the
 * subagent task).
 */
function clippedToolOutput(
  content: unknown,
  details: unknown,
  limit: number,
  allowSentinel = false
): { content: unknown; details: unknown; chars: number; image: boolean; detailsClipped: boolean } | null {
  const text = extractText(content)
  let image = false
  let nextContent: unknown = content
  if (Array.isArray(content)) {
    let remaining = limit
    const blocks: unknown[] = []
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      const typed = block as { type?: string; text?: string }
      if (typed.type === 'image') {
        // The transcript draws a tool image from `details`, never from here.
        image = true
        continue
      }
      if (typed.type !== 'text' || typeof typed.text !== 'string') {
        blocks.push(block)
        continue
      }
      if (remaining <= 0) continue
      const clipped = typed.text.slice(0, remaining)
      remaining -= clipped.length
      blocks.push(clipped.length === typed.text.length ? block : { ...typed, text: clipped })
    }
    nextContent = blocks
  } else if (typeof content === 'string' && content.length > limit) {
    nextContent = content.slice(0, limit)
  }

  let nextDetails = details
  let detailsClipped = false
  if (details && typeof details === 'object') {
    const carried = (details as { image?: { data?: unknown } }).image
    if (carried && typeof carried.data === 'string' && (carried.data.length > HYDRATED_TOOL_IMAGE_CHARS || (allowSentinel && carried.data === HYDRATED_IMAGE_SENTINEL))) {
      nextDetails = { ...(details as object), image: { ...carried, data: '' } }
      image = true
    }
    const results = (nextDetails as { results?: unknown }).results
    if (Array.isArray(results)) {
      let dropped = false
      const trimmed = results.map((result) => {
        if (!result || typeof result !== 'object') return result
        const child = result as { messages?: unknown }
        if (!Array.isArray(child.messages) || child.messages.length === 0) return result
        dropped = true
        return { ...(result as object), messages: [] }
      })
      if (dropped) {
        nextDetails = { ...(nextDetails as object), results: trimmed }
        detailsClipped = true
      }
    }
  }

  if (text.length <= limit && !image && !detailsClipped) return null
  return { content: nextContent, details: nextDetails, chars: text.length, image, detailsClipped }
}

/**
 * Keep a preview of every long tool output in a hydration payload.
 *
 * The full text is not lost: it is still in the session file, and the renderer
 * asks for it with `readToolOutput` when the reader expands the row. Nothing
 * here touches the live event stream — that is the conversation's truth — only
 * the copy a reopened conversation is hydrated with.
 */
export function truncateHydratedToolOutputs(
  messages: AgentMessage[],
  previewChars = HYDRATED_TOOL_OUTPUT_CHARS,
  allowSentinel = false
): { messages: AgentMessage[]; truncated: TruncatedToolOutput[] } {
  const truncated: TruncatedToolOutput[] = []
  const result = messages.map((message) => {
    if (message.role !== 'toolResult') return message
    const toolCallId = (message as { toolCallId?: unknown }).toolCallId
    if (typeof toolCallId !== 'string' || !toolCallId) return message
    const details = (message as { details?: unknown }).details
    const clipped = clippedToolOutput(message.content, details, previewChars, allowSentinel)
    if (!clipped) return message
    truncated.push({
      toolCallId,
      chars: clipped.chars,
      ...(clipped.image ? { image: true } : {}),
      ...(clipped.detailsClipped ? { details: true } : {})
    })
    return { ...message, content: clipped.content, details: clipped.details } as AgentMessage
  })
  return { messages: result, truncated }
}

export interface HydratedSessionConversationRead {
  messages: AgentMessage[]
  originalSession?: true
  historyTruncated: boolean
  taskMode?: SessionConversationWindowRead['taskMode']
  toolOutputsTruncated?: TruncatedToolOutput[]
}

interface HydratedSessionCacheEntry {
  mtime: number
  size: number
  identity: string
  result: HydratedSessionConversationRead
}

const hydratedSessionCache = new Map<string, HydratedSessionCacheEntry>()

function isAsciiRange(buf: Buffer, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (buf[i]! >= 0x80) return false
  }
  return true
}

/**
 * Strip oversized base64 image payloads from a `toolResult` JSONL buffer
 * before UTF-8 decoding and `JSON.parse` during bridge hydration.
 *
 * In real screenshot-heavy sessions, base64 image strings are 85-95% of the
 * 24 MB hydration window and are immediately discarded by
 * `truncateHydratedToolOutputs`. Replacing them with a short sentinel before
 * decoding avoids megabytes of string allocation and JSON parsing, while
 * post-parse verification guarantees 100% equivalence (falling back to full
 * `JSON.parse` on any unexpected structure).
 */
function findOversizedImageDataRanges(lineBuf: Buffer): { start: number; end: number; kind: 'content' | 'details' }[] {
  const ranges: { start: number; end: number; kind: 'content' | 'details' }[] = []
  let pos = 0
  while ((pos = lineBuf.indexOf(BUF_DATA_KEY, pos)) !== -1) {
    let kind: 'content' | 'details' | null = null
    if (
      pos >= BUF_CONTENT_IMG_PREFIX.length &&
      lineBuf.compare(BUF_CONTENT_IMG_PREFIX, 0, BUF_CONTENT_IMG_PREFIX.length, pos - BUF_CONTENT_IMG_PREFIX.length, pos) === 0
    ) {
      kind = 'content'
    } else if (
      pos >= BUF_DETAILS_IMG_PREFIX.length &&
      (pos === BUF_DETAILS_IMG_PREFIX.length || lineBuf[pos - BUF_DETAILS_IMG_PREFIX.length - 1] !== 0x5c) &&
      lineBuf.compare(BUF_DETAILS_IMG_PREFIX, 0, BUF_DETAILS_IMG_PREFIX.length, pos - BUF_DETAILS_IMG_PREFIX.length, pos) === 0
    ) {
      kind = 'details'
    }
    const valStart = pos + BUF_DATA_KEY.length
    const valEnd = lineBuf.indexOf(0x22, valStart)
    if (valEnd === -1) break
    if (kind !== null) {
      const len = valEnd - valStart
      if (len > HYDRATED_TOOL_IMAGE_CHARS) {
        const bs = lineBuf.indexOf(0x5c, valStart)
        if (
          (bs === -1 || bs >= valEnd) &&
          (kind === 'content' || isAsciiRange(lineBuf, valStart, valEnd))
        ) {
          ranges.push({ start: valStart, end: valEnd, kind })
        }
      }
    }
    pos = valEnd + 1
  }
  return ranges
}

function replaceImageDataRanges(
  lineBuf: Buffer,
  ranges: { start: number; end: number; kind: 'content' | 'details' }[]
): { compact: Buffer; contentStripped: number; detailsStripped: number } | null {
  let contentStripped = 0
  let detailsStripped = 0
  const parts: Buffer[] = []
  let cursor = 0
  let totalLen = 0
  for (const r of ranges) {
    if (r.start > cursor) {
      const slice = lineBuf.subarray(cursor, r.start)
      if (slice.indexOf(BUF_HYDRATED_IMAGE_SENTINEL) !== -1) return null
      parts.push(slice)
      totalLen += slice.length
    }
    parts.push(BUF_HYDRATED_IMAGE_SENTINEL)
    totalLen += BUF_HYDRATED_IMAGE_SENTINEL.length
    if (r.kind === 'content') contentStripped += 1
    else detailsStripped += 1
    cursor = r.end
  }
  if (cursor < lineBuf.length) {
    const tail = lineBuf.subarray(cursor)
    if (tail.indexOf(BUF_HYDRATED_IMAGE_SENTINEL) !== -1) return null
    parts.push(tail)
    totalLen += tail.length
  }
  return { compact: Buffer.concat(parts, totalLen), contentStripped, detailsStripped }
}

/**
 * Strip oversized base64 image payloads from a JSONL buffer before UTF-8
 * decoding and JSON.parse for the context inspector (contextSnapshot and
 * contextMessageRecords), which never inspect image binary data or tool
 * details. Verifies exact sentinel placement and falls back to full parsing on
 * any unexpected structure.
 */
function parseSavedContextTreeEntry(lineBuf: Buffer): TreeEntry | undefined {
  if (lineBuf.length > HYDRATED_TOOL_IMAGE_CHARS && lineBuf.indexOf(BUF_DATA_KEY) !== -1) {
    const ranges = findOversizedImageDataRanges(lineBuf)
    if (ranges.length > 0) {
      const replaced = replaceImageDataRanges(lineBuf, ranges)
      if (replaced) {
        const raw = replaced.compact.toString('utf8').replace(/^\uFEFF/, '').trim()
        const entry = parseSessionTreeEntry(raw)
        if (entry?.type === 'message') {
          const msg = (entry as BaseEntry & { message?: { content?: unknown; details?: { image?: { data?: unknown } } } }).message
          if (msg) {
            let matchedContent = 0
            if (Array.isArray(msg.content)) {
              for (const b of msg.content) {
                if (b && typeof b === 'object' && (b as { type?: unknown; data?: unknown }).type === 'image' && (b as { data?: unknown }).data === HYDRATED_IMAGE_SENTINEL) {
                  matchedContent += 1
                }
              }
            }
            const matchedDetails = msg.details?.image?.data === HYDRATED_IMAGE_SENTINEL ? 1 : 0
            if (matchedContent === replaced.contentStripped && matchedDetails === replaced.detailsStripped) {
              if (matchedContent > 0 && Array.isArray(msg.content)) {
                for (const b of msg.content) {
                  if (b && typeof b === 'object' && (b as { type?: unknown; data?: unknown }).type === 'image' && (b as { data?: unknown }).data === HYDRATED_IMAGE_SENTINEL) {
                    (b as { data?: unknown }).data = ''
                  }
                }
              }
              if (matchedDetails === 1 && msg.details?.image) {
                msg.details.image.data = ''
              }
              return entry
            }
          }
        }
      }
    }
  }
  return parseSessionTreeEntry(lineBuf.toString('utf8').replace(/^\uFEFF/, '').trim())
}

function parseHydratedTreeEntry(lineBuf: Buffer, isStartOfFile: boolean): TreeEntry | undefined {
  if (
    lineBuf.length > HYDRATED_TOOL_IMAGE_CHARS &&
    lineBuf.indexOf(BUF_TOOL_RESULT_ROLE) !== -1
  ) {
    const ranges = findOversizedImageDataRanges(lineBuf)
    if (ranges.length > 0) {
      let contentStripped = 0
      let detailsStripped = 0
      let hasSentinelCollision = false
      const parts: Buffer[] = []
      let cursor = 0
      let totalLen = 0
      for (const r of ranges) {
        if (r.start > cursor) {
          const slice = lineBuf.subarray(cursor, r.start)
          if (slice.indexOf(BUF_HYDRATED_IMAGE_SENTINEL) !== -1) { hasSentinelCollision = true; break }
          parts.push(slice)
          totalLen += slice.length
        }
        parts.push(BUF_HYDRATED_IMAGE_SENTINEL)
        totalLen += BUF_HYDRATED_IMAGE_SENTINEL.length
        if (r.kind === 'content') contentStripped += 1
        else detailsStripped += 1
        cursor = r.end
      }
      if (!hasSentinelCollision) {
        if (cursor < lineBuf.length) {
          const tail = lineBuf.subarray(cursor)
          if (tail.indexOf(BUF_HYDRATED_IMAGE_SENTINEL) !== -1) hasSentinelCollision = true
          parts.push(tail)
          totalLen += tail.length
        }
      }
      if (!hasSentinelCollision) {
        const compact = Buffer.concat(parts, totalLen)
        let raw = compact.toString('utf8')
        if (isStartOfFile && raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
        const entry = parseSessionTreeEntry(raw)
        if (entry?.type === 'message') {
          const msg = (entry as BaseEntry & { message?: { role?: string; content?: unknown; details?: { image?: { data?: unknown } } } }).message
          if (msg?.role === 'toolResult') {
            let matchedContent = 0
            if (Array.isArray(msg.content)) {
              for (const b of msg.content) {
                if (b && typeof b === 'object' && (b as { type?: unknown; data?: unknown }).type === 'image' && (b as { data?: unknown }).data === HYDRATED_IMAGE_SENTINEL) {
                  matchedContent += 1
                }
              }
            }
            const matchedDetails = msg.details?.image?.data === HYDRATED_IMAGE_SENTINEL ? 1 : 0
            if (matchedContent === contentStripped && matchedDetails === detailsStripped) {
              return entry
            }
          }
        }
      }
    }
  }
  let raw = lineBuf.toString('utf8')
  if (isStartOfFile && raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
  return parseSessionTreeEntry(raw)
}
/**
 * Read and hydrate a session conversation for the renderer bridge.
 *
 * Equivalent to `readSessionConversation` followed by
 * `truncateHydratedToolOutputs`, but strips oversized base64 image payloads at
 * the raw Buffer layer before UTF-8 decoding and `JSON.parse` on cold reads.
 */
export async function readHydratedSessionConversation(
  file: string,
  handle?: FileHandle,
  options?: ReadSessionOptions
): Promise<HydratedSessionConversationRead> {
  let fileStats: Stats
  try {
    fileStats = handle ? await handle.stat() : await stat(file)
  } catch {
    deleteCachedSessionMessages(canonicalSessionFile(file))
    return { messages: [], historyTruncated: false }
  }
  const identity = fileIdentity(fileStats)
  const key = canonicalSessionFile(file)
  const cachedHydrated = hydratedSessionCache.get(key)
  if (
    cachedHydrated && cachedHydrated.identity === identity &&
    cachedHydrated.mtime === fileStats.mtimeMs && cachedHydrated.size === fileStats.size
  ) {
    hydratedSessionCache.delete(key)
    hydratedSessionCache.set(key, cachedHydrated)
    return cachedHydrated.result
  }
  const cachedFull = sessionMessagesCache.get(key)
  if (
    cachedFull && cachedFull.identity === identity &&
    cachedFull.mtime === fileStats.mtimeMs && cachedFull.size === fileStats.size
  ) {
    sessionMessagesCache.delete(key)
    sessionMessagesCache.set(key, cachedFull)
    const hydrated = truncateHydratedToolOutputs(cachedFull.messages)
    const result: HydratedSessionConversationRead = {
      messages: hydrated.messages,
      ...(cachedFull.originalSession ? { originalSession: true as const } : {}),
      historyTruncated: Boolean(cachedFull.historyTruncated) || fileStats.size > MAX_SESSION_BYTES,
      ...(cachedFull.taskMode ? { taskMode: cachedFull.taskMode } : {}),
      ...(hydrated.truncated.length > 0 ? { toolOutputsTruncated: hydrated.truncated } : {})
    }
    hydratedSessionCache.set(key, { mtime: fileStats.mtimeMs, size: fileStats.size, identity, result })
    if (hydratedSessionCache.size > MAX_CACHED_SESSION_MESSAGE_FILES) {
      const oldest = hydratedSessionCache.keys().next().value
      if (oldest !== undefined) hydratedSessionCache.delete(oldest)
    }
    return result
  }

  sessionConversationReads += 1
  const windowStart = fileStats.size > MAX_SESSION_BYTES ? fileStats.size - MAX_SESSION_BYTES : 0
  let firstRecordStart = windowStart
  let recordCount = 0
  let firstEntry: TreeEntry | undefined
  const entries: TreeEntry[] = []
  let skippedCorruptLines = 0
  const ingestBuf = (lineBuf: Buffer, recordStart: number): void => {
    const isFirst = recordCount === 0
    if (isFirst) firstRecordStart = recordStart
    recordCount += 1
    let start = 0
    let end = lineBuf.length
    if (recordStart === 0 && end >= 3 && lineBuf[0] === 0xef && lineBuf[1] === 0xbb && lineBuf[2] === 0xbf) {
      start = 3
    }
    while (start < end && lineBuf[start]! <= 0x20) start += 1
    while (end > start && lineBuf[end - 1]! <= 0x20) end -= 1
    if (start === end) return
    const trimmedBuf = start === 0 && end === lineBuf.length ? lineBuf : lineBuf.subarray(start, end)
    const entry = parseHydratedTreeEntry(trimmedBuf, recordStart === 0 && start === 0)
    if (isFirst) firstEntry = entry
    if (!entry) {
      skippedCorruptLines += 1
      return
    }
    if (entry.type !== 'session') entries.push(entry)
  }
  let stoppedDuringRead = false
  await forEachJsonlBuffer(file, MAX_SESSION_BYTES, windowStart, windowStart > 0, handle, (lineBuf, recordStart) => {
    if (options?.shouldStop?.()) {
      stoppedDuringRead = true
      return false
    }
    ingestBuf(lineBuf, recordStart)
  })
  if (stoppedDuringRead) {
    return { messages: [], historyTruncated: false }
  }
  if (recordCount === 0 && windowStart > 0) {
    const previousNewline = await findPreviousNewline(file, windowStart, handle)
    if (previousNewline !== null) {
      const endOffset = previousNewline + 1
      const startOffset = Math.max(0, endOffset - MAX_SESSION_BYTES)
      let stoppedFallback = false
      await forEachJsonlBuffer(
        file,
        endOffset - startOffset,
        startOffset,
        startOffset > 0,
        handle,
        (lineBuf, recordStart) => {
          if (options?.shouldStop?.()) {
            stoppedFallback = true
            return false
          }
          ingestBuf(lineBuf, recordStart)
        }
      )
      if (stoppedFallback) {
        return { messages: [], historyTruncated: false }
      }
    }
  }
  if (recordCount === 0) {
    return { messages: [], historyTruncated: windowStart > 0 }
  }
  const resolved = branchFromEntriesWithDiagnostics(entries, {
    skippedCorruptLines,
    allowUnambiguousRecovery: windowStart === 0
  })
  let branch = resolved.branch
  let projection = messagesFromBranch(branch)
  let messages = projection.messages
  const missingParent = branch[0]?.parentId
  if (!messages.length && windowStart > 0 && missingParent) {
    entries.length = 0
    const earlier = await readEarlierBranch(file, missingParent, firstRecordStart, handle, options?.shouldStop)
    branch = [...earlier, ...branch]
    projection = messagesFromBranch(branch)
    messages = projection.messages
  }
  const taskMode = taskModeFromBranch(branch)
  const historyTruncated = windowStart > 0 || resolved.historyTruncated
  const hydrated = truncateHydratedToolOutputs(messages, HYDRATED_TOOL_OUTPUT_CHARS, true)
  const result: HydratedSessionConversationRead = {
    messages: hydrated.messages,
    ...(windowStart === 0 && originalSession(file, firstEntry) ? { originalSession: true as const } : {}),
    historyTruncated,
    ...(taskMode ? { taskMode } : {}),
    ...(hydrated.truncated.length > 0 ? { toolOutputsTruncated: hydrated.truncated } : {})
  }
  hydratedSessionCache.set(key, { mtime: fileStats.mtimeMs, size: fileStats.size, identity, result })
  if (hydratedSessionCache.size > MAX_CACHED_SESSION_MESSAGE_FILES) {
    const oldest = hydratedSessionCache.keys().next().value
    if (oldest !== undefined) hydratedSessionCache.delete(oldest)
  }
  return result
}

/** How many times a conversation file was physically passed over. */
let toolOutputScans = 0

/** How many tool-output reads were asked for (one per row, or one per batch). */
let toolOutputCalls = 0

/**
 * What the tool-output doors did: `calls` counts requests (one per row that
 * opens on its own, one per batch), `scans` counts the physical passes over a
 * file — a batch that falls back from the tail window to the head of a large
 * file costs two. For diagnostics and the perf gate.
 */
export function getToolOutputStats(): { calls: number; scans: number } {
  return { calls: toolOutputCalls, scans: toolOutputScans }
}

export interface ToolOutputRecord {
  text: string
  totalChars: number
  details?: unknown
}

/**
 * Read several tool results' full text (and their details) back from one
 * session file, in one scan.
 *
 * Used when a reader opens rows whose hydrated copy was a preview. The path
 * comes from the renderer, so it goes through the full gate; a combined prefilter
 * skips records that cannot name any wanted id before it parses anything, and
 * the scan stops once every id is found.
 */
export async function readToolOutputs(
  file: string,
  toolCallIds: readonly string[],
  sessionRoots: readonly string[] = resolveSessionRoots()
): Promise<Record<string, ToolOutputRecord>> {
  const wanted = new Set(
    toolCallIds.filter(
      (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200
    )
  )
  if (wanted.size === 0) return {}
  toolOutputCalls += 1
  const opened = await openSessionFile(file, sessionRoots)
  if (!opened) return {}
  try {
    const stats = await opened.handle.stat()
    // Pre-filter raw UTF-8 line buffers before decoding or parsing JSON so
    // megabytes of non-matching records are skipped without string allocation.
    const remaining = new Map<string, Buffer[]>()
    for (const id of wanted) {
      const literal = Buffer.from(id, 'utf8')
      const jsonEscaped = JSON.stringify(id).slice(1, -1)
      remaining.set(
        id,
        jsonEscaped !== id ? [literal, Buffer.from(jsonEscaped, 'utf8')] : [literal]
      )
    }
    const found = new Map<string, ToolOutputRecord>()
    const scanRange = async (startOffset: number, byteLimit: number): Promise<void> => {
      // Counted per physical pass: a batch that has to fall back to the head of
      // a large file costs two, and the perf gate must see that.
      toolOutputScans += 1
      await forEachJsonlBuffer(opened.target, byteLimit, startOffset, false, opened.handle, (lineBuf) => {
        if (lineBuf.length === 0) return
        if (
          remaining.size > 1 &&
          lineBuf.indexOf(BUF_TOOL_RESULT_ROLE) === -1 &&
          lineBuf.indexOf(BUF_BACKSLASH_U) === -1
        ) {
          return
        }
        let matched = false
        for (const needles of remaining.values()) {
          for (const needle of needles) {
            if (lineBuf.indexOf(needle) !== -1) {
              matched = true
              break
            }
          }
          if (matched) break
        }
        if (!matched) return
        let raw = lineBuf.toString('utf8')
        if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
        try {
          const record = JSON.parse(raw) as {
            type?: string
            message?: { role?: string; toolCallId?: string; content?: unknown; details?: unknown }
          }
          if (record?.type !== 'message' || record.message?.role !== 'toolResult') return
          const id = record.message.toolCallId
          if (typeof id !== 'string' || !remaining.has(id)) return
          const text = extractText(record.message.content)
          const details = record.message.details
          const carried =
            details !== undefined && Buffer.byteLength(JSON.stringify(details), 'utf8') <= MAX_TOOL_DETAILS_BYTES
              ? details
              : undefined
          found.set(id, {
            text: text.slice(0, MAX_TOOL_OUTPUT_CHARS),
            totalChars: text.length,
            ...(carried === undefined ? {} : { details: carried })
          })
          remaining.delete(id)
          if (remaining.size === 0) return false
        } catch {
          /* a torn line is not the result */
        }
        return
      })
    }

    // Recent tool rows live near the tail, so scan a newline-aligned tail window
    // first and only read the earlier bytes for ids that were not found there.
    let splitOffset: number | null = null
    if (stats.size > TOOL_OUTPUT_TAIL_FIRST_BYTES) {
      const nl = await findPreviousNewline(
        opened.target,
        stats.size - TOOL_OUTPUT_TAIL_FIRST_BYTES,
        opened.handle
      )
      if (nl !== null) splitOffset = nl + 1
    }
    if (splitOffset !== null && splitOffset < stats.size) {
      await scanRange(splitOffset, stats.size - splitOffset)
      if (found.size < wanted.size && splitOffset > 0) {
        await scanRange(0, splitOffset)
      }
    } else {
      await scanRange(0, stats.size)
    }
    return Object.fromEntries(found)
  } catch {
    return {}
  } finally {
    await opened.handle.close().catch(() => {})
  }
}

/**
 * Read one tool result's full text (and its details, for a screenshot) back
 * from a session file.
 *
 * The single-row door; a row that opens on its own uses it, and the batching
 * door above is the same read for several rows.
 */
export async function readToolOutput(
  file: string,
  toolCallId: string,
  sessionRoots: readonly string[] = resolveSessionRoots()
): Promise<ToolOutputRecord | null> {
  if (typeof toolCallId !== 'string' || !toolCallId || toolCallId.length > 200) return null
  const found = await readToolOutputs(file, [toolCallId], sessionRoots)
  return found[toolCallId] ?? null
}

export async function readSessionMessages(
  file: string,
  handle?: FileHandle,
  options?: ReadSessionOptions
): Promise<AgentMessage[]> {
  return (await readSessionConversation(file, handle, options)).messages
}

/**
 * Read up to the head window (`MAX_META_HEAD_BYTES`) for auto-title generation,
 * reusing `sessionMessagesCache` on cache hits without evicting live threads.
 */
export async function readSessionHeadMessages(file: string, handle?: FileHandle): Promise<AgentMessage[]> {
  let fileStats: Stats
  try {
    fileStats = handle ? await handle.stat() : await stat(file)
  } catch {
    return []
  }
  const key = canonicalSessionFile(file)
  const identity = fileIdentity(fileStats)
  const cached = sessionMessagesCache.get(key)
  if (
    cached && cached.identity === identity &&
    cached.mtime === fileStats.mtimeMs && cached.size === fileStats.size &&
    !cached.historyTruncated && fileStats.size <= MAX_SESSION_BYTES
  ) {
    return cached.messages
  }

  const lines: string[] = []
  let sawUser = false
  let sawAssistant = false
  for await (const line of readJsonlLines(file, MAX_META_HEAD_BYTES, 0, false, handle)) {
    lines.push(line)
    if (lines.length % 256 === 0) await yieldToEventLoop()
    // Once we have the header + first user + first assistant reply on a young
    // file, stop early unless the file already fits easily in memory.
    if (!sawAssistant && line.includes('"role"')) {
      try {
        const record = JSON.parse(line) as { type?: string; message?: { role?: string } }
        if (record.type === 'message') {
          if (record.message?.role === 'user') sawUser = true
          else if (sawUser && record.message?.role === 'assistant') sawAssistant = true
        }
      } catch {
        /* ignore malformed line */
      }
    }
    if (sawUser && sawAssistant && fileStats.size > MAX_META_HEAD_BYTES) break
  }
  if (!lines.length) return []
  const branch = activeBranch(lines)
  const messages = messagesFromBranch(branch).messages
  if (messages.length > 0) return messages
  // If head lines didn't form a single connected leaf branch (e.g. truncated fork),
  // extract linear message records cleanly.
  const linear: AgentMessage[] = []
  for (const raw of lines) {
    try {
      const parsed = JSON.parse(raw) as TreeEntry
      if (parsed?.type === 'message' && parsed.message) linear.push(parsed.message)
    } catch {
      /* ignore malformed line */
    }
  }
  return linear
}

/**
 * Name a cold session by appending one `session_info` entry, the same record
 * Pi writes. The caller holds the writer lock, and the pathname must still
 * identify the open file when the title is appended.
 */
export async function appendSessionName(
  file: string,
  name: string,
  handle?: FileHandle,
  onlyIfUnnamed = false
): Promise<boolean> {
  const sanitized = name.replace(/[\r\n]+/g, ' ').trim()
  if (!sanitized) return false
  const writer = handle ?? await open(file, SESSION_FILE_WRITE_FLAGS).catch(() => null)
  if (!writer) return false
  try {
    const fileStats = await writer.stat({ bigint: true }).catch(() => null)
    if (!fileStats?.isFile() || fileStats.size === 0n) return false
    if (onlyIfUnnamed) {
      const meta = await getSessionMetaFromHandle(file, writer)
      if (!meta || meta.name) return false
    }
    const size = Number(fileStats.size)
    const byte = Buffer.allocUnsafe(1)
    const maxBytes = Math.min(size, MAX_SESSION_BYTES)
    let windowBytes = size > MAX_SESSION_BYTES ? MAX_META_TAIL_BYTES : maxBytes
    let leaf: TreeEntry | undefined
    let separator = ''
    while (true) {
      const start = size - windowBytes
      if (start > 0 && (await writer.read(byte, 0, 1, start - 1)).bytesRead !== 1) return false
      const lines: string[] = []
      let last: JsonlRecord | undefined
      for await (const record of readJsonlRecords(file, windowBytes, start, start > 0 && byte[0] !== LF, writer)) {
        lines.push(record.line)
        last = record
      }
      if (last?.endOffset === size) {
        separator = last.terminated ? '' : '\n'
        leaf = activeBranch(lines).at(-1)
        if (leaf) break
        if (start === 0) {
          // A header-only session can be named without a parent entry.
          try {
            if (JSON.parse(lines.find(line => line.trim())?.trim() ?? 'null')?.type !== 'session') return false
          } catch {
            return false
          }
          break
        }
      }
      // A torn line or a blank line is not the leaf. Expand until the tail
      // contains a valid entry, or leave a file beyond the read budget alone.
      if (windowBytes === maxBytes) return false
      windowBytes = Math.min(maxBytes, windowBytes * 2)
    }

    const entry = {
      type: 'session_info',
      id: randomBytes(4).toString('hex'),
      parentId: leaf?.id ?? null,
      timestamp: new Date().toISOString(),
      name: sanitized
    }
    const current = await lstat(file, { bigint: true }).catch(() => null)
    if (
      !current?.isFile() || current.nlink > 1n ||
      current.dev !== fileStats.dev || current.ino !== fileStats.ino ||
      current.size !== fileStats.size || current.mtimeNs !== fileStats.mtimeNs || current.ctimeNs !== fileStats.ctimeNs
    ) return false
    await writer.appendFile(`${separator}${JSON.stringify(entry)}\n`, 'utf8')
    invalidateSessionCache(file)
    return true
  } finally {
    if (!handle) await writer.close().catch(() => {})
  }
}

/**
 * Metadata for a session too long to parse whole.
 *
 * The header and the opening prompt sit at the top; renames, the newest model
 * and the timestamp sit at the bottom. Reading both ends keeps a long
 * conversation visible in the sidebar and the archive list. If the visible
 * branch was rewound, follow its saved parents before reporting its metadata.
 * `messageCount` counts the messages in the windows we inspected.
 */
export async function parseLargeSessionMeta(
  file: string,
  size: number,
  mtimeMs: number,
  handle?: FileHandle
): Promise<SessionMeta | null> {
  let name: string | undefined
  let preview = ''
  let model: string | undefined
  let messageCount = 0
  let lastTimestamp = ''

  const scan = (record: TreeEntry): void => {
    if (record.type === 'session_info') {
      const value = (record as unknown as { name?: string }).name
      if (value) name = value
      return
    }
    if (record.type === 'model_change') {
      const change = record as unknown as { provider?: string; modelId?: string }
      if (change.modelId) model = change.provider ? `${change.provider}/${change.modelId}` : change.modelId
      return
    }
    if (record.type !== 'message' || !record.message) return
    const message = record.message
    if (message.role === 'user') {
      messageCount += 1
      if (!preview) preview = extractText(message.content).trim()
    } else if (message.role === 'assistant') {
      messageCount += 1
      if (!model && message.model) model = message.model
    } else if (message.role === 'toolResult' || message.role === 'bashExecution') {
      messageCount += 1
    }
    const stamp = (record as { timestamp?: unknown }).timestamp
    if (typeof stamp === 'string') lastTimestamp = stamp
  }

  // Only session_info and model_change records matter to this pass; scanning
  // messages again would count them twice.
  const scanMetadata = (raw: string): void => {
    const line = raw.trim()
    if (!line || (!line.includes('"session_info"') && !line.includes('"model_change"'))) return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    const record = parsed as BaseEntry
    if (record.type === 'session_info') {
      const value = (record as unknown as { name?: string }).name
      if (value) name = value
      return
    }
    if (record.type === 'model_change') {
      const change = record as unknown as { provider?: string; modelId?: string }
      if (change.modelId) model = change.provider ? `${change.provider}/${change.modelId}` : change.modelId
    }
  }

  const head: TreeEntry[] = []
  let sessionHeader: SessionHeader | undefined
  await forEachJsonlBuffer(file, MAX_META_HEAD_BYTES, 0, false, handle, (lineBuf, recordStart, _recordEnd, terminated) => {
    const slimFast = tryExtractSlimMetaFromBuffer(lineBuf, terminated)
    if (slimFast) {
      head.push(slimFast as unknown as TreeEntry)
      return
    }
    const decoded = decodeMetadataLine(lineBuf, true)
    const line = recordStart === 0 && decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded
    const entry = parseSessionTreeEntry(line)
    if (entry?.type === 'session') sessionHeader ??= entry as unknown as SessionHeader
    else if (entry) head.push(entry)
  })
  if (!sessionHeader) return null
  // Only read the tail when it does not overlap the head, so a small file
  // (tests, an unusually compact session) is not counted twice.
  const tail: TreeEntry[] = []
  const tailStart = Math.max(0, size - MAX_META_TAIL_BYTES)
  let firstTailOffset = tailStart
  if (tailStart > MAX_META_HEAD_BYTES) {
    await forEachJsonlBuffer(file, MAX_META_TAIL_BYTES + 1, tailStart - 1, true, handle, (lineBuf, recordStart, _recordEnd, terminated) => {
      const slimFast = tryExtractSlimMetaFromBuffer(lineBuf, terminated)
      const entry = slimFast
        ? (slimFast as unknown as TreeEntry)
        : parseSessionTreeEntry(decodeMetadataLine(lineBuf, true))
      if (!entry || entry.type === 'session') return
      if (!tail.length) firstTailOffset = recordStart
      tail.push(entry)
    })
  }

  const isRewindMarker = (entry: TreeEntry): boolean => {
    const customType = (entry as { customType?: unknown }).customType
    return entry.type === 'custom' && (customType === 'pi-desktop-rewind' || customType === 'pi-desktop-undo-rewind')
  }
  const activeTail = tail.some(isRewindMarker) ? branchFromEntries(tail) : []
  if (activeTail.some(isRewindMarker)) {
    const parentId = activeTail[0]?.parentId
    let prefix = parentId ? branchFromEntries(head, parentId) : []
    if (parentId && !prefix.length) {
      prefix = await readEarlierBranch(file, parentId, firstTailOffset, handle)
    }
    for (const entry of prefix) scan(entry)
    for (const entry of activeTail) scan(entry)
  } else {
    for (const entry of head) scan(entry)
    for (const entry of tail) scan(entry)
  }
  // Pi appends a rename as the *last* record, and a model switch can land
  // anywhere: a fixed 1 MB tail misses both in a long conversation (a real
  // 29.6 MB session has its only session_info 21.5 MB before EOF). Read
  // backwards in growing windows, metadata records only, until both are found
  // or the head window is reached.
  let scannedFrom = tailStart > MAX_META_HEAD_BYTES ? tailStart : MAX_META_HEAD_BYTES
  let window = MAX_META_TAIL_BYTES
  while ((!name || !model) && window < MAX_META_METADATA_SCAN_BYTES && scannedFrom > MAX_META_HEAD_BYTES) {
    window *= 2
    const start = Math.max(MAX_META_HEAD_BYTES, size - window)
    if (start >= scannedFrom) break
    for await (const line of readJsonlLines(file, scannedFrom - start, start, true, handle)) scanMetadata(line)
    scannedFrom = start
  }

  return {
    id: sessionHeader.id,
    file,
    cwd: sessionHeader.cwd ?? '',
    name,
    preview: preview.replace(/\s+/g, ' ').slice(0, 120),
    // The header is the first line Pi writes and it is never rewritten, so its
    // timestamp is the conversation's start. `updatedAt` cannot stand in for
    // it: a resumed session moves that one forward on every message.
    createdAt: Date.parse(sessionHeader.timestamp ?? '') || 0,
    updatedAt: Math.max(Date.parse(lastTimestamp) || 0, mtimeMs),
    messageCount,
    model
  }
}

export async function parseSession(
  file: string,
  fileStats?: SessionFileStats,
  handle?: FileHandle,
  options: { cacheMessages?: boolean; key?: string } = {}
): Promise<SessionMeta | null> {
  // A caller that verified this path already holds its canonical key; asking
  // for it again is synchronous disk work (`canonicalSessionFile`), and a cold
  // listing would pay it once per conversation.
  const key = options.key ?? canonicalSessionFile(file)
  let stats = fileStats
  if (!stats) {
    try {
      const s = await stat(file)
      stats = { size: s.size, mtimeMs: s.mtimeMs, identity: fileIdentity(s) }
    } catch {
      return null
    }
  }
  if (!stats.identity) {
    try {
      const s = handle ? await handle.stat() : await stat(file)
      stats = { ...stats, identity: fileIdentity(s) }
    } catch {
      /* parsing can still return metadata, but its messages will not be cached */
    }
  }
  if (stats.size > MAX_SESSION_BYTES) {
    return await parseLargeSessionMeta(file, stats.size, stats.mtimeMs, handle)
  }

  let header: SessionHeader | null = null
  const cacheMessages = options.cacheMessages === true
  const entries: BaseEntry[] = []
  let lastEntryTimestamp: string | undefined
  let skippedCorruptLines = 0

  await forEachJsonlBuffer(file, MAX_SESSION_BYTES, 0, false, handle, (lineBuf, recordStart, _recordEnd, terminated) => {
    if (!cacheMessages) {
      const slimFast = tryExtractSlimMetaFromBuffer(lineBuf, terminated)
      if (slimFast) {
        if (slimFast.timestamp) lastEntryTimestamp = slimFast.timestamp
        entries.push(slimFast)
        return
      }
    }
    const decoded = decodeMetadataLine(lineBuf, !cacheMessages)
    const raw = recordStart === 0 && decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded
    const line = raw.trim()
    if (!line) return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      skippedCorruptLines += 1
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    const record = parsed as BaseEntry & {
      name?: string
      provider?: string
      modelId?: string
      message?: { role?: string; content?: unknown; model?: string }
    }
    if (!header && record.type === 'session') {
      header = record as unknown as SessionHeader
      return
    }
    if (record.timestamp) lastEntryTimestamp = record.timestamp
    if (cacheMessages) {
      entries.push(record)
      return
    }

    // Metadata scans only inspect branch shape, session name, model changes,
    // message count, and the first user preview. Shedding bulky tool arguments
    // and tool output immediately avoids holding megabytes of JSON in memory.
    const slim: BaseEntry & Record<string, unknown> = {
      type: record.type,
      id: record.id,
      parentId: record.parentId,
      timestamp: record.timestamp
    }
    if (record.type === 'session_info') {
      if (record.name) slim.name = record.name
    } else if (record.type === 'model_change') {
      if (record.provider) slim.provider = record.provider
      if (record.modelId) slim.modelId = record.modelId
    } else if (record.type === 'message' && record.message) {
      const msg = record.message
      const role = msg.role
      if (role === 'user') {
        slim.message = { role, content: extractText(msg.content).trim() }
      } else if (role === 'assistant') {
        slim.message = msg.model ? { role, model: msg.model } : { role }
      } else if (role === 'toolResult' || role === 'bashExecution') {
        slim.message = { role }
      }
    }
    entries.push(slim)
  })

  const sessionHeader = header as SessionHeader | null
  if (!sessionHeader) return null

  const { branch, historyTruncated: truncatedByCorruption } = branchFromEntriesWithDiagnostics(entries, {
    skippedCorruptLines,
    allowUnambiguousRecovery: true
  })
  // Decouple background metadata scans (listSessions, startupScan) from
  // evicting active conversations out of the 12-entry sessionMessagesCache.
  if (cacheMessages) {
    if (stats.size <= MAX_SESSION_BYTES) {
      const externalContext = hasExternalContext(branch)
      const contextChecked = !hasExternalContextUnknown(branch) && (
        hasExternalContextChecked(branch) || !hasLocalToolCall(branch)
      )
      const taskMode = taskModeFromBranch(branch)
      const projection = messagesFromBranch(branch)
      cacheSessionMessages(
        file,
        stats,
        {
          messages: projection.messages,
          externalContext,
          ...(originalSession(file, sessionHeader) ? { originalSession: true } : {}),
          contextChecked,
          ...(taskMode ? { taskMode } : {}),
          ...(truncatedByCorruption ? { historyTruncated: true } : {})
        },
        {
          leafId: branch[branch.length - 1]?.id,
          pendingSideRefs: projection.pendingSideRefs,
          unansweredUserIndex: projection.unansweredUserIndex,
          contextUnknown: hasExternalContextUnknown(branch)
        }
      )
    } else {
      deleteCachedSessionMessages(key)
    }
  }

  let name: string | undefined
  let preview = ''
  let messageCount = 0
  let model: string | undefined

  for (const entry of branch) {
    if (entry.type === 'session_info') {
      const value = (entry as unknown as { name?: string }).name
      if (value) name = value
      continue
    }
    if (entry.type === 'model_change') {
      const change = entry as unknown as { provider?: string; modelId?: string }
      // The provider is part of the identity. Keeping only the id makes the
      // same model name on two providers indistinguishable, and a later restore
      // has nothing to pass to `--model`.
      if (change.modelId) model = change.provider ? `${change.provider}/${change.modelId}` : change.modelId
      continue
    }
    if (entry.type !== 'message') continue
    const message = (entry as unknown as { message?: { role?: string; content?: unknown } }).message
    if (!message) continue
    if (message.role === 'user') {
      messageCount += 1
      if (!preview) {
        preview = typeof message.content === 'string'
          ? message.content
          : extractText(message.content).trim()
      }
    } else if (message.role === 'assistant') {
      messageCount += 1
      if (!model) {
        const value = (entry as unknown as { message?: { model?: string } }).message?.model
        if (value) model = value
      }
    } else if (message.role === 'toolResult' || message.role === 'bashExecution') {
      messageCount += 1
    }
  }

  // A fork copies the entries of the original branch, so their timestamps are
  // old. The file itself was just written, and that is what the sidebar has
  // to sort by.
  const entryTime = Date.parse(lastEntryTimestamp ?? entries[entries.length - 1]?.timestamp ?? sessionHeader.timestamp ?? '') || 0
  const updatedAt = Math.max(entryTime, stats.mtimeMs)

  // Where the branch ended and what it counted: the next scan can extend this
  // with the records Pi appends instead of reading the file again.
  recordAppendState(key, {
    identity: stats.identity ?? '',
    size: stats.size,
    leafId: branch[branch.length - 1]?.id,
    messageCount,
    name,
    model,
    timestamp: lastEntryTimestamp
  })

  return {
    id: sessionHeader.id,
    file,
    cwd: sessionHeader.cwd ?? '',
    name,
    preview: preview.replace(/\s+/g, ' ').slice(0, 120),
    createdAt: Date.parse(sessionHeader.timestamp ?? '') || 0,
    updatedAt,
    messageCount,
    model
  }
}

/**
 * Extend a conversation's metadata with the records Pi appended.
 *
 * The metadata scan reads the whole file because it wants the message count
 * and the branch shape. Pi appends a turn at a time, so the file is nearly
 * always the same conversation with a few records at the end — and those
 * records carry their own parents, so the chain says whether they continue the
 * branch the count was taken from or fork away from it. A fork, a rewritten
 * file or a record that cannot be read ends the fast path, and the file is
 * read whole again.
 */
async function appendSessionMeta(
  key: string,
  file: string,
  cached: SessionCacheEntry,
  stats: Stats,
  handle?: FileHandle
): Promise<SessionMeta | null> {
  const state = sessionAppendStates.get(key)
  if (!state) return null
  if (state.identity !== cached.identity || state.size !== cached.size) return null
  const deltaBytes = stats.size - state.size
  if (deltaBytes <= 0) return null

  let parent = state.leafId
  let messageCount = state.messageCount
  let name = state.name
  let model = state.model
  let timestamp = state.timestamp
  let preview = cached.meta.preview

  for await (const raw of readJsonlLines(file, deltaBytes, state.size, false, handle)) {
    const line = raw.replace(/^\uFEFF/, '').trim()
    if (!line) continue
    let record: (BaseEntry & {
      name?: string
      provider?: string
      modelId?: string
      message?: { role?: string; content?: unknown; model?: string }
    }) | null
    try {
      record = JSON.parse(line) as NonNullable<typeof record>
    } catch {
      // A record the scan could not read ends the fast path.
      return null
    }
    if (!record || typeof record !== 'object') continue
    // Every record with an id continues the chain, whatever its type: Pi's
    // bookkeeping (a task-mode status, a rename, an external-context mark)
    // sits between messages, and a reader that only advanced through the
    // records it counts would see the next message hang on an entry it
    // skipped. The chain still has to continue the branch the count was taken
    // from: a fork hangs its first record on an older entry, and the branch
    // changes with it.
    if (record.id) {
      if ((record.parentId ?? undefined) !== parent) return null
      parent = record.id
    }
    if (record.type !== 'message' && record.type !== 'session_info' && record.type !== 'model_change') continue
    if (!record.id) return null
    if (record.timestamp) timestamp = record.timestamp
    if (record.type === 'session_info') {
      if (record.name) name = record.name
      continue
    }
    if (record.type === 'model_change') {
      if (record.modelId) model = record.provider ? `${record.provider}/${record.modelId}` : record.modelId
      continue
    }
    const message = record.message
    if (!message) continue
    const role = message.role
    if (role === 'user' || role === 'assistant' || role === 'toolResult' || role === 'bashExecution') {
      messageCount += 1
    }
    if (role === 'user' && !preview) {
      const text = extractText(message.content).trim()
      if (text) preview = text.replace(/\s+/g, ' ').slice(0, 120)
    }
    if (role === 'assistant' && !model && message.model) model = message.model
  }

  const entryTime = Date.parse(timestamp ?? '') || 0
  const updatedAt = Math.max(entryTime, stats.mtimeMs)
  recordAppendState(key, {
    identity: state.identity,
    size: stats.size,
    leafId: parent,
    messageCount,
    name,
    model,
    timestamp
  })
  return {
    ...cached.meta,
    name,
    preview,
    model,
    updatedAt,
    messageCount
  }
}

/** One conversation a listing found, with the canonical key it was read under. */
interface ListedSession {
  meta: SessionMeta
  key: string
}

/** A file the walk found, and whether the directory entry is a link. */
interface ListedFile {
  file: string
  link: boolean
}

/** The part of a `Dirent` the walk reads: the name, and whether it is a link. */
interface SessionDirectoryEntry {
  name: string
  isSymbolicLink(): boolean
}

/** Turn directory entries into the files a listing reads, keeping the link flag. */
function listedFiles(dir: string, entries: readonly SessionDirectoryEntry[]): ListedFile[] {
  return entries
    .filter((entry) => entry.name.endsWith('.jsonl'))
    .map((entry) => ({ file: path.join(dir, entry.name), link: entry.isSymbolicLink() }))
}

/** A directory's stat stamp, used to detect adds/deletes/renames without readdir. */
interface DirStatStamp {
  path: string
  mtimeNs: bigint
  ctimeNs: bigint
  ino: bigint
}

/**
 * A file modified recently enough that an in-place append could still be
 * happening without changing its parent directory's mtime.
 */
interface RecentFileStamp {
  file: string
  root: string
  dirVerified: boolean
  identity: string
  mtime: number
  size: number
}

/**
 * Guard against writes landing within the same filesystem timestamp tick right
 * after a directory was enumerated (Windows NTFS timer quantum is ~15.6 ms).
 */
const DIR_STAT_RACY_MS = 25
/** Re-stat files modified within this window on validated aggregate/search cache hits. */
const RECENT_FILE_RECHECK_WINDOW_MS = 60_000
/** Maximum number of directories kept in `folderListingCache`. */
const MAX_FOLDER_LISTING_CACHE = 2_000

async function statDirStamp(dirPath: string): Promise<DirStatStamp | null> {
  try {
    const s = await stat(dirPath, { bigint: true })
    if (!s.isDirectory()) return null
    return { path: dirPath, mtimeNs: s.mtimeNs, ctimeNs: s.ctimeNs, ino: s.ino }
  } catch {
    return null
  }
}

function isDirStampRacy(stamp: DirStatStamp, nowMs: number): boolean {
  const mtimeMs = Number(stamp.mtimeNs / 1_000_000n)
  return nowMs - mtimeMs < DIR_STAT_RACY_MS
}

async function areDirStampsCurrent(stamps: readonly DirStatStamp[]): Promise<boolean> {
  if (stamps.length === 0) return true
  const checks = await Promise.all(
    stamps.map(async (expected) => {
      try {
        const s = await stat(expected.path, { bigint: true })
        return (
          s.isDirectory() &&
          s.mtimeNs === expected.mtimeNs &&
          s.ctimeNs === expected.ctimeNs &&
          s.ino === expected.ino
        )
      } catch {
        return false
      }
    })
  )
  return checks.every(Boolean)
}

async function areRecentFilesCurrent(files: readonly RecentFileStamp[]): Promise<boolean> {
  if (files.length === 0) return true
  let next = 0
  let valid = true
  const worker = async () => {
    while (valid && next < files.length) {
      const entry = files[next++]!
      const s = await statCachedSessionFile(entry.file, entry.root, entry.dirVerified)
      if (!s || fileIdentity(s) !== entry.identity || s.mtimeMs !== entry.mtime || s.size !== entry.size) {
        valid = false
        return
      }
    }
  }
  const workers = Math.min(16, files.length)
  await Promise.all(Array.from({ length: workers }, () => worker()))
  return valid
}

interface CachedFolderListing {
  stamp: DirStatStamp
  files: ListedFile[]
}

const folderListingCache = new Map<string, CachedFolderListing>()

async function readListedFilesCached(dirPath: string): Promise<ListedFile[]> {
  const stamp = await statDirStamp(dirPath)
  const cached = stamp ? folderListingCache.get(dirPath) : undefined
  if (
    stamp &&
    cached &&
    cached.stamp.mtimeNs === stamp.mtimeNs &&
    cached.stamp.ctimeNs === stamp.ctimeNs &&
    cached.stamp.ino === stamp.ino
  ) {
    folderListingCache.delete(dirPath)
    folderListingCache.set(dirPath, cached)
    return cached.files
  }
  const entries = await readdir(dirPath, { withFileTypes: true })
  const files = listedFiles(dirPath, entries)
  const hasLinks = files.some((entry) => entry.link)
  if (stamp && !hasLinks && !isDirStampRacy(stamp, Date.now())) {
    folderListingCache.delete(dirPath)
    if (folderListingCache.size >= MAX_FOLDER_LISTING_CACHE) {
      const oldest = folderListingCache.keys().next().value
      if (oldest !== undefined) folderListingCache.delete(oldest)
    }
    folderListingCache.set(dirPath, { stamp, files })
  } else {
    folderListingCache.delete(dirPath)
  }
  return files
}

/** Origin proof for a conversation stored in `SessionListSnapshot`. */
interface SessionListEntryOrigin {
  root: string
  realRoot: string
  dirVerified: boolean
}

/** Per-walk metadata captured during a global listing to enable stat-validated delta refreshes. */
interface GlobalWalkMetadata {
  dirStamps: DirStatStamp[]
  hasRacyDir: boolean
  entryOrigins: Map<string, SessionListEntryOrigin>
}

function listScratchKey(hideScratch: boolean, scratchKeep: readonly string[]): string {
  if (!hideScratch) return '0'
  if (scratchKeep.length === 0) return '1'
  const normalized = scratchKeep
    .map((keep) => {
      const resolved = path.resolve(keep)
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved
    })
    .sort()
  return `1\0${normalized.join('\0')}`
}

/**
 * What a listing keeps between refreshes.
 *
 * The sidebar refreshes the conversation list after every settled turn, and a
 * full walk is one `lstat` a conversation: 0.69 s on a library of 6 000. The
 * answer only changes for the conversations that changed, so the last listing
 * is kept and a refresh that **says which file changed** re-reads that one and
 * verifies the directory stat stamps (falling back to a full folder enumeration
 * whenever any folder changed, was racy, or held symlinks). A full walk still
 * happens: at the launch, whenever the caller does not say what changed (a
 * rename, a delete, a project switch), and on a timer below so a conversation
 * another Pi process appended to cannot stay stale for long.
 */
interface SessionListSnapshot {
  /** The roots the snapshot describes; a different root set always lists fully. */
  rootsKey: string
  /** Scratch-filter signature so a different filter forces a re-walk. */
  scratchKey: string
  /** When the last full walk happened — the staleness bound below is measured from it. */
  sweptAt: number
  entries: Map<string, SessionMeta>
  /** Directory stat stamps collected during the walk; undefined disables the stat-only shortcut. */
  dirStamps?: DirStatStamp[]
  /** True if any directory was modified within the racy guard, a root was missing, or links existed. */
  hasRacyDir?: boolean
  /** Verified origin of each entry so a fast-path refresh can re-read only changed files. */
  entryOrigins?: Map<string, SessionListEntryOrigin>
  /** Exact path -> canonical key index so changed hints avoid redundant canonicalization. */
  fileToKey?: Map<string, string>
  /** Entries cached in descending `updatedAt` order for non-delta incremental callers. */
  sorted?: SessionMeta[]
}
/** How long a kept listing may serve unchanged conversations before a full walk. */
const SESSION_LIST_FULL_SWEEP_MS = 60_000
let sessionListSnapshot: SessionListSnapshot | null = null
/** How many conversations a listing read, and how many it answered from the snapshot. */
let sessionListMetaChecks = 0
let sessionListReused = 0
/** Folder enumerations a listing ran, for the instruments and the gate. */
let sessionListScans = 0
/** How many incremental refreshes validated directories by stat without re-reading every folder. */
let sessionListDirFastHits = 0
/**
 * Session folders whose canonical path had to be resolved with a `realpath`.
 *
 * A folder whose name came from the root's own `readdir` and whose entry is a
 * real directory is below the root by construction; only a link needs the
 * resolution. A listing of real folders therefore reads **0** — a count, not a
 * time, which is what the gate holds (`session-list`).
 */
let sessionListFolderRealpaths = 0

/** What the kept listing holds, for diagnostics and the perf gate. */
export function getSessionListStats(): {
  entries: number
  sweptAt: number
  metaChecks: number
  reused: number
  scans: number
  folderRealpaths: number
  dirFastHits: number
} {
  return {
    entries: sessionListSnapshot?.entries.size ?? 0,
    sweptAt: sessionListSnapshot?.sweptAt ?? 0,
    metaChecks: sessionListMetaChecks,
    reused: sessionListReused,
    scans: sessionListScans,
    folderRealpaths: sessionListFolderRealpaths,
    dirFastHits: sessionListDirFastHits
  }
}

/** One walk's share of the snapshot: what to trust, what changed, what it saw. */
interface SessionListReuse {
  entries: Map<string, SessionMeta>
  dirty: Set<string>
  seen: Set<string>
}

/** What a refresh changed, for a caller that already holds the list. */
export interface SessionListDelta {
  /** Rows that were read again: new conversations, and the one that grew. */
  changed: SessionMeta[]
  /** Files that are no longer part of the library (the row has to go). */
  removed: string[]
  /** How many rows the listing holds, so a caller can notice a stale count. */
  total: number
}

/**
 * The answer a `delta: true` request actually produced.
 *
 * The listing answers a delta only while the kept listing can serve the hint:
 * a launch with no snapshot yet, a project-scoped listing and a library whose
 * snapshot went stale all have nothing to diff, so they answer every row
 * instead. A caller that assumed the delta would read `changed` off an array;
 * this puts the two shapes back into one before anything maps them.
 */
export function normalizeSessionListAnswer(
  listed: SessionMeta[] | SessionListDelta
): SessionMeta[] | SessionListDelta {
  if (Array.isArray(listed)) return listed
  return { changed: listed.changed, removed: listed.removed, total: listed.total }
}

/**
 * List every session Pi has on disk, optionally restricted to one working
 * directory. Results are sorted by most recent activity first.
 *
 * `options.changed` is the caller telling the listing which conversation files
 * it knows changed (the one a turn just settled in). That is the difference
 * between a refresh and a walk: the rest of the library is answered from the
 * last listing, validated by the staleness bound above. A caller that cannot
 * name what changed omits it and gets a full walk, which is also what a launch
 * and a project switch do.
 *
 * `options.reuse` lets a caller that cannot name what changed — the phone's
 * read routes, which list a project (or every project) after each settled
 * turn — answer from that same kept listing within the same staleness bound.
 * The folder enumeration still runs, so a conversation another Pi process
 * added or deleted is found; an *append* is discovered by the next walk the
 * bound bounds. A caller that must see such an append at once (a launch, a
 * rename, a delete, a project switch) leaves the flag off and pays the walk.
 */
export async function listSessions(
  cwd: string | undefined,
  customRoot: string | undefined,
  options: {
    changed?: readonly string[]
    reuse?: boolean
    delta: true
    hideScratch?: boolean
    scratchKeep?: readonly string[]
  }
): Promise<SessionListDelta>
export async function listSessions(
  cwd?: string,
  customRoot?: string,
  options?: {
    changed?: readonly string[]
    reuse?: boolean
    hideScratch?: boolean
    scratchKeep?: readonly string[]
  }
): Promise<SessionMeta[]>
export async function listSessions(
  cwd?: string,
  customRoot?: string,
  options: {
    changed?: readonly string[]
    reuse?: boolean
    delta?: boolean
    hideScratch?: boolean
    scratchKeep?: readonly string[]
  } = {}
): Promise<SessionMeta[] | SessionListDelta> {
  // The index written by an earlier launch is what makes the first listing of
  // this one warm; it is awaited here rather than at start-up so a caller that
  // never lists (a headless command) never pays for it.
  await awaitSessionIndexSnapshot()
  const roots = resolveSessionRoots(customRoot)
  const rootsKey = roots.join('\0')
  const global = cwd === undefined || cwd.trim() === ''
  const hideScratch = options.hideScratch === true
  const scratchKeep = options.scratchKeep ?? []
  const scratchKey = listScratchKey(hideScratch, scratchKeep)
  const snapshot = sessionListSnapshot
  const incremental =
    ((global && options.changed !== undefined) || options.reuse === true) &&
    snapshot !== null &&
    snapshot.rootsKey === rootsKey &&
    Date.now() - snapshot.sweptAt < SESSION_LIST_FULL_SWEEP_MS
  const wantDelta = options.delta === true

  // Fast path for a settled turn's global incremental refresh: verify every
  // root and workspace directory's `(mtimeNs, ctimeNs, ino)` in parallel. When
  // no directory gained, lost, or renamed a file, only the hinted `changed`
  // files are re-read — avoiding `readdir`, a 6 000-entry Map copy, and a full
  // sort on every turn.
  if (
    incremental &&
    global &&
    snapshot &&
    snapshot.scratchKey === scratchKey &&
    !snapshot.hasRacyDir &&
    snapshot.dirStamps !== undefined &&
    snapshot.entryOrigins !== undefined &&
    snapshot.fileToKey !== undefined
  ) {
    const rawChanged = (options.changed ?? []).filter(
      (file): file is string => typeof file === 'string' && path.isAbsolute(file)
    )
    const fastKeys: string[] = []
    const fastKeySet = new Set<string>()
    let canUseFastPath = true
    for (const file of rawChanged) {
      const lookup =
        snapshot.fileToKey.get(file) ??
        snapshot.fileToKey.get(path.resolve(file)) ??
        canonicalSessionFile(file)
      if (!snapshot.entries.has(lookup) || !snapshot.entryOrigins.has(lookup)) {
        canUseFastPath = false
        break
      }
      if (!fastKeySet.has(lookup)) {
        fastKeySet.add(lookup)
        fastKeys.push(lookup)
      }
    }
    if (canUseFastPath && (await areDirStampsCurrent(snapshot.dirStamps))) {
      const fastFresh = new Map<string, SessionMeta>()
      let fastOk = true
      for (const key of fastKeys) {
        const existing = snapshot.entries.get(key)
        const origin = snapshot.entryOrigins.get(key)
        if (!existing || !origin) {
          fastOk = false
          break
        }
        sessionListMetaChecks += 1
        const meta = await getSessionMeta(
          existing.file,
          origin.root,
          origin.realRoot,
          origin.dirVerified,
          origin.dirVerified ? key : undefined
        )
        if (
          meta === null ||
          isSideSessionKey(meta.file) ||
          (hideScratch &&
            isScratchSessionCwd(meta.cwd) &&
            !scratchKeep.some((keep) => pathsEqual(keep, meta.cwd)))
        ) {
          fastOk = false
          break
        }
        fastFresh.set(key, meta)
      }
      if (fastOk) {
        sessionListScans += 1
        sessionListDirFastHits += 1
        const current = sessionListSnapshot
        const activeSnapshot = current && current.rootsKey === rootsKey ? current : snapshot
        const fastChanged: SessionMeta[] = []
        for (const [key, meta] of fastFresh) {
          const fresher = activeSnapshot.entries.get(key)
          const chosen = fresher && fresher.updatedAt > meta.updatedAt ? fresher : meta
          fastChanged.push(chosen)
          activeSnapshot.entries.set(key, chosen)
          if (activeSnapshot.fileToKey) {
            activeSnapshot.fileToKey.set(chosen.file, key)
            activeSnapshot.fileToKey.set(path.resolve(chosen.file), key)
          }
          if (activeSnapshot.sorted) {
            const idx = activeSnapshot.sorted.findIndex((row) => row.file === chosen.file)
            if (idx !== -1) activeSnapshot.sorted.splice(idx, 1)
            let insertAt = 0
            while (
              insertAt < activeSnapshot.sorted.length &&
              activeSnapshot.sorted[insertAt]!.updatedAt > chosen.updatedAt
            ) {
              insertAt += 1
            }
            activeSnapshot.sorted.splice(insertAt, 0, chosen)
          }
        }
        sessionListReused += Math.max(0, activeSnapshot.entries.size - fastKeys.length)
        scheduleSessionIndexSnapshotSave()
        if (wantDelta) {
          return {
            changed: fastChanged,
            removed: [],
            total: activeSnapshot.entries.size
          }
        }
        if (!activeSnapshot.sorted) {
          activeSnapshot.sorted = [...activeSnapshot.entries.values()].sort(
            (a, b) => b.updatedAt - a.updatedAt
          )
        }
        return [...activeSnapshot.sorted]
      }
    }
  }

  const reuse: SessionListReuse | undefined = incremental && snapshot
    ? {
        entries: snapshot.entries,
        dirty: new Set(
          (options.changed ?? [])
            .filter((file): file is string => typeof file === 'string' && path.isAbsolute(file))
            .map((file) => snapshot.fileToKey?.get(file) ?? snapshot.fileToKey?.get(path.resolve(file)) ?? canonicalSessionFile(file))
        ),
        seen: new Set<string>()
      }
    : undefined

  const sessions = new Map<string, SessionMeta>()
  // A delta answer is built while the walk runs: the rows it read again are the
  // changed ones, and the rows the merge drops are the removed ones.
  const fresh = new Map<string, SessionMeta>()
  const onFresh = wantDelta ? (meta: SessionMeta) => fresh.set(canonicalSessionFile(meta.file), meta) : undefined
  const removed: string[] = []
  const walkMeta: GlobalWalkMetadata | undefined = global
    ? { dirStamps: [], hasRacyDir: false, entryOrigins: new Map() }
    : undefined
  sessionListScans += 1
  for (const root of roots) {
    for (const session of await listSessionsInRoot(
      cwd,
      root,
      reuse,
      onFresh,
      hideScratch,
      scratchKeep,
      walkMeta
    )) {
      sessions.set(session.key, session.meta)
    }
  }
  const buildFileToKey = (map: Map<string, SessionMeta>): Map<string, string> => {
    const lookup = new Map<string, string>()
    for (const [key, meta] of map) {
      lookup.set(meta.file, key)
      const resolved = path.resolve(meta.file)
      if (resolved !== meta.file) lookup.set(resolved, key)
    }
    return lookup
  }
  if (global) {
    if (reuse && snapshot) {
      // Two listings can overlap (a settle's refresh and a rename's walk). This
      // one merges into whatever the snapshot holds *now*, not the one it read
      // from: a row the other listing already read more recently must not be
      // rolled back to the older metadata.
      const current = sessionListSnapshot
      if (current && current.rootsKey === rootsKey) {
        // The rows this walk did not see are gone (or the roots moved): a
        // disappeared conversation must not survive as a kept row.
        const entries = new Map<string, SessionMeta>()
        for (const [key, meta] of current.entries) {
          if (reuse.seen.has(key)) entries.set(key, meta)
          else if (wantDelta) removed.push(meta.file)
        }
        for (const [key, meta] of sessions) {
          const fresher = current.entries.get(key)
          entries.set(key, fresher && fresher.updatedAt > meta.updatedAt ? fresher : meta)
        }
        sessionListSnapshot = {
          rootsKey,
          scratchKey,
          sweptAt: current.sweptAt,
          entries,
          dirStamps: walkMeta?.dirStamps,
          hasRacyDir: walkMeta?.hasRacyDir,
          entryOrigins: walkMeta?.entryOrigins,
          fileToKey: buildFileToKey(entries)
        }
      }
    } else {
      const entries = new Map(sessions)
      sessionListSnapshot = {
        rootsKey,
        scratchKey,
        sweptAt: Date.now(),
        entries,
        dirStamps: walkMeta?.dirStamps,
        hasRacyDir: walkMeta?.hasRacyDir,
        entryOrigins: walkMeta?.entryOrigins,
        fileToKey: buildFileToKey(entries)
      }
    }
  }
  scheduleSessionIndexSnapshotSave()
  // A delta describes the global listing a caller already holds; a project
  // listing with `reuse` still answers the whole project.
  if (wantDelta && incremental && global) {
    return {
      changed: [...fresh.values()],
      removed,
      total: sessions.size
    }
  }
  const results = [...sessions.values()]
  results.sort((a, b) => b.updatedAt - a.updatedAt)
  if (global && sessionListSnapshot && sessionListSnapshot.rootsKey === rootsKey) {
    sessionListSnapshot.sorted = [...results]
  }
  return results
}

/**
 * List several projects' conversations in one pass.
 *
 * The phone's `/api/home` and `/api/activity` need every registered project at
 * once — twenty-four at the cap — and each one used to call `listSessions(cwd)`
 * in turn. Every one of those calls repeats the listing's fixed work: the
 * sessions root's own `stat`, `realpath` and `readdir`, the folder resolution,
 * and the folder's `realpath`. Measured on the gate's fixture (24 projects of
 * 60 conversations, everything warm): **508–545 ms** for the loop, against
 * **151–183 ms** for this one call.
 *
 * Rows are answered from the kept listing under the same staleness bound as
 * `listSessions`, and each project's folder is still enumerated, so a
 * conversation another Pi process added or deleted is found. The snapshot is
 * not written: this listing saw only the projects it was asked for, and a merge
 * would treat every other project's rows as gone. A caller that has to refresh
 * the snapshot runs the global listing.
 */
export async function listSessionsForProjects(
  cwds: readonly string[],
  customRoot?: string,
  options: { reuse?: boolean } = {}
): Promise<SessionMeta[]> {
  const wanted = [
    ...new Set(
      cwds
        .filter((cwd): cwd is string => typeof cwd === 'string' && cwd.trim() !== '')
        .map((cwd) => path.resolve(cwd))
    )
  ]
  if (wanted.length === 0) return []
  await awaitSessionIndexSnapshot()
  const roots = resolveSessionRoots(customRoot)
  const rootsKey = roots.join('\0')
  const snapshot = sessionListSnapshot
  const incremental =
    options.reuse === true &&
    snapshot !== null &&
    snapshot.rootsKey === rootsKey &&
    Date.now() - snapshot.sweptAt < SESSION_LIST_FULL_SWEEP_MS
  const reuse: SessionListReuse | undefined =
    incremental && snapshot
      ? { entries: snapshot.entries, dirty: new Set(), seen: new Set() }
      : undefined

  const sessions = new Map<string, SessionMeta>()
  sessionListScans += 1
  for (const root of roots) {
    for (const session of await listProjectsInRoot(wanted, root, reuse)) {
      sessions.set(session.key, session.meta)
    }
  }
  const results = [...sessions.values()]
  results.sort((a, b) => b.updatedAt - a.updatedAt)
  scheduleSessionIndexSnapshotSave()
  return results
}

/**
 * One root's conversations for several project folders.
 *
 * The root is resolved and enumerated once; each project's folder is resolved
 * and read with the same worker pool the global listing gives its project
 * folders, because these reads are latency-bound and the route awaits all of
 * them before it can answer.
 */
async function listProjectsInRoot(
  cwds: readonly string[],
  root: string,
  reuse?: SessionListReuse
): Promise<ListedSession[]> {
  let realRoot: string
  try {
    const rootStat = await stat(root)
    if (!rootStat.isDirectory()) return []
    realRoot = await realpath(root)
  } catch {
    return []
  }

  // Direct `.jsonl` files in the root belong to a flat custom session directory
  // (`--session-dir`, `PI_CODING_AGENT_SESSION_DIR`): they are read once and
  // bucketed by the working directory their session record names, not once per
  // project. The same read proves which root names are real directories, so a
  // project's folder costs no filesystem call of its own.
  let directMetas: ListedSession[] = []
  let realDirs = new Map<string, string>()
  try {
    const entries = await readdir(root, { withFileTypes: true })
    realDirs = realDirectoryNames(entries)
    const directFiles = listedFiles(root, entries.filter((e) => e.isFile() || e.isSymbolicLink()))
    if (directFiles.length > 0) {
      directMetas = await readListedMetas(directFiles, {
        root,
        realRoot,
        dirVerified: true,
        realDir: realRoot,
        reuse
      })
    }
  } catch {
    directMetas = []
  }

  const perProject: ListedSession[][] = new Array(cwds.length)
  let next = 0
  const worker = async () => {
    while (next < cwds.length) {
      const index = next++
      const cwd = cwds[index]!
      const listed: ListedSession[] = []
      for (const entry of directMetas) {
        if (pathsEqual(entry.meta.cwd, cwd)) listed.push(entry)
      }
      const targetDir = await findWorkspaceSessionDir(root, cwd)
      if (targetDir) {
        try {
          const identity = await sessionFolderIdentity(realRoot, targetDir, realDirs)
          const files =
            reuse && identity.verified
              ? await readListedFilesCached(targetDir)
              : listedFiles(targetDir, await readdir(targetDir, { withFileTypes: true }))
          if (files.length > 0) {
            listed.push(
              ...(await readListedMetas(files, {
                root,
                realRoot,
                expectedCwd: cwd,
                dirVerified: identity.verified,
                realDir: identity.verified ? identity.real : undefined,
                reuse
              }))
            )
          }
        } catch {
          /* a folder that cannot be read contributes no rows */
        }
      }
      perProject[index] = listed
    }
  }
  const workerCount = Math.min(MAX_CONCURRENT_WORKSPACE_DIRECTORIES, cwds.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))

  const results: ListedSession[] = []
  const seen = new Set<string>()
  for (const metas of perProject) {
    for (const entry of metas) {
      if (seen.has(entry.key)) continue
      seen.add(entry.key)
      results.push(entry)
    }
  }
  return results
}

/**
 * Read the metadata of the files a folder enumerated.
 *
 * `options.expectedCwd` keeps a folder's rows to the project that asked (a
 * folder whose sessions were recorded under another working directory is not
 * that project's listing), and `options.reuse` answers a row from the kept
 * listing without opening it — the folder enumeration already ran, so the file
 * list itself is the proof the row still exists.
 *
 * The folder has been resolved and checked below the root below; `dirVerified`
 * says so, and every name came from that folder's own `readdir`.
 */
async function readListedMetas(
  files: readonly ListedFile[],
  options: {
    root: string
    realRoot: string
    expectedCwd?: string
    dirVerified?: boolean
    realDir?: string
    reuse?: SessionListReuse
    onFresh?: (meta: SessionMeta) => void
    /** The reader's library: sessions recorded in the OS temp folder stay out. */
    skipScratch?: boolean
    /** Cwds the reader chose (registered workspaces, the chats folder) that stay in. */
    scratchKeep?: readonly string[]
  }
): Promise<ListedSession[]> {
  const {
    root,
    realRoot,
    expectedCwd,
    dirVerified = false,
    realDir,
    reuse,
    onFresh,
    skipScratch = false,
    scratchKeep = []
  } = options
  // The folder's canonical form is resolved once: every file in it is a child of
  // that path, and `canonicalKnownPath` on each child would resolve, parse and
  // normalise the whole path again (54 ms for a 6 000-file listing).
  const canonicalDir = realDir !== undefined ? canonicalKnownPath(realDir) : undefined
  // One file is one conversation. A link and its target share a canonical key
  // — the link's key is the resolved target — so the listing collapses them
  // to one row, and the real file has to be the name it keeps: `readdir`
  // order would otherwise decide, and a row could point at the link on one
  // listing and at the target on the next.
  const ordered = files.some((entry) => entry.link)
    ? [...files.filter((entry) => !entry.link), ...files.filter((entry) => entry.link)]
    : files
  const listed: (ListedSession | null)[] = new Array(ordered.length).fill(null)
  let next = 0
  const worker = async () => {
    while (next < ordered.length) {
      const index = next++
      const entry = ordered[index]!
      // The folder was resolved and checked below the root, and every name
      // came from its own `readdir`: the canonical key of `canonicalDir/name`
      // is the name, written the way `canonicalSessionFile` would write it. No
      // `realpath` is needed to know that, and no per-file path formatting
      // either — the folder's canonical form was computed once above. A link is
      // the exception — the walk proved the folder, not what the link points
      // at — so it keeps the full gate, and its key is resolved the slow way,
      // exactly as it was before.
      const key =
        dirVerified && canonicalDir !== undefined && !entry.link
          ? canonicalChildPath(canonicalDir, path.basename(entry.file))
          : undefined
      const fast = key !== undefined
      const kept =
        reuse && key !== undefined && !reuse.dirty.has(key) ? reuse.entries.get(key) : undefined
      let meta: SessionMeta | null
      if (kept) {
        // Untouched since the last listing: no `lstat`, no open, no parse.
        sessionListReused += 1
        meta = kept
      } else {
        sessionListMetaChecks += 1
        meta = await getSessionMeta(entry.file, root, realRoot, fast, key)
      }
      if (
        meta === null ||
        isSideSessionKey(meta.file) ||
        (expectedCwd && !pathsEqual(meta.cwd, expectedCwd)) ||
        // A session recorded in the OS temp folder is a harness fixture or
        // Pi's own runtime, never a project the reader opened; the library
        // leaves it out — unless its folder is one the reader chose
        // (`scratchKeep`: a registered workspace, a projectless chat). The
        // check sits before `reuse.seen` and `onFresh`, so a kept listing
        // drops the row and a delta reports it as removed.
        (skipScratch &&
          isScratchSessionCwd(meta.cwd) &&
          !scratchKeep.some((keep) => pathsEqual(keep, meta.cwd)))
      ) continue
      if (!kept) onFresh?.(meta)
      if (key !== undefined && reuse) reuse.seen.add(key)
      listed[index] = { meta, key: key ?? canonicalSessionFile(meta.file) }
    }
  }
  const workerCount = Math.min(MAX_CONCURRENT_SESSION_META_READS, ordered.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return listed.filter((entry): entry is ListedSession => entry !== null)
}

/**
 * The canonical path of a session folder, and whether the walk may trust it.
 *
 * A folder whose name came from the session root's own `readdir` and whose
 * dirent said `isDirectory()` (a link is not one) is a real directory below the
 * root by construction: no `realpath` is needed to know that. `knownRealDirs`
 * carries exactly those names, so the ordinary folder costs no filesystem call
 * at all; on Windows a `realpath` opens the folder
 * (`GetFinalPathNameByHandle`), which made it the most expensive call a listing
 * used to make once per project. A link (or an entry that is not a directory)
 * keeps the full check — the root's proof says nothing about what a link points
 * at — so it is resolved and compared against the root.
 */
async function sessionFolderIdentity(
  realRoot: string,
  dirPath: string,
  knownRealDirs?: ReadonlyMap<string, string>
): Promise<{ verified: boolean; real: string | undefined }> {
  if (knownRealDirs) {
    const name = knownRealDirs.get(foldDirName(path.basename(dirPath)))
    if (name !== undefined) return { verified: true, real: path.join(realRoot, name) }
  }
  try {
    const stats = await lstat(dirPath)
    if (stats.isDirectory() && !stats.isSymbolicLink()) {
      return { verified: true, real: path.join(realRoot, path.basename(dirPath)) }
    }
  } catch {
    return { verified: false, real: undefined }
  }
  sessionListFolderRealpaths += 1
  try {
    const real = await realpath(dirPath)
    return { verified: isBelowDirectory(realRoot, real), real }
  } catch {
    return { verified: false, real: undefined }
  }
}

/**
 * A folder name's lookup key.
 *
 * Case is folded only where the filesystem folds it: on a case-sensitive volume
 * `Chats` and `chats` are two folders, and folding would let one prove the other.
 */
function foldDirName(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name
}

/** The root's real directories by lookup name, from its own `readdir`. */
function realDirectoryNames(
  entries: readonly { name: string; isDirectory(): boolean }[]
): Map<string, string> {
  const dirs = new Map<string, string>()
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name !== SIDE_CHAT_DIR_NAME) {
      dirs.set(foldDirName(entry.name), entry.name)
    }
  }
  return dirs
}

async function listSessionsInRoot(
  cwd: string | undefined,
  root: string,
  reuse?: SessionListReuse,
  onFresh?: (meta: SessionMeta) => void,
  skipScratch = false,
  scratchKeep: readonly string[] = [],
  walkMeta?: GlobalWalkMetadata
): Promise<ListedSession[]> {
  let realRoot: string
  try {
    const rootStat = await stat(root, { bigint: true })
    if (!rootStat.isDirectory()) {
      if (walkMeta) walkMeta.hasRacyDir = true
      return []
    }
    if (walkMeta) {
      const rootStamp: DirStatStamp = {
        path: root,
        mtimeNs: rootStat.mtimeNs,
        ctimeNs: rootStat.ctimeNs,
        ino: rootStat.ino
      }
      walkMeta.dirStamps.push(rootStamp)
      if (isDirStampRacy(rootStamp, Date.now())) walkMeta.hasRacyDir = true
    }
    realRoot = await realpath(root)
  } catch {
    if (walkMeta) walkMeta.hasRacyDir = true
    return []
  }

  const results: ListedSession[] = []
  const readMetas = async (
    files: readonly ListedFile[],
    expectedCwd?: string,
    dirVerified = false,
    realDir?: string
  ): Promise<ListedSession[]> => {
    if (walkMeta && files.some((entry) => entry.link)) walkMeta.hasRacyDir = true
    const metas = await readListedMetas(files, {
      root,
      realRoot,
      expectedCwd,
      dirVerified,
      realDir,
      reuse,
      onFresh,
      skipScratch,
      scratchKeep
    })
    if (walkMeta) {
      for (const item of metas) {
        walkMeta.entryOrigins.set(item.key, { root, realRoot, dirVerified })
      }
    }
    return metas
  }

  if (cwd && cwd.trim()) {
    // Targeted workspace directory resolution (R3), plus direct `.jsonl` files
    // in `root` for flat custom session directories (`--session-dir`,
    // `PI_CODING_AGENT_SESSION_DIR`, or Pi's `settings.json:sessionDir`).
    const seen = new Set<string>()
    const appendMetas = (metas: ListedSession[]) => {
      for (const entry of metas) {
        if (seen.has(entry.key)) continue
        seen.add(entry.key)
        results.push(entry)
      }
    }

    // The root's own entries are read first: the dirents prove which names are
    // real directories (a link is not `isDirectory()`), so the project's folder
    // needs no `stat` or `realpath` of its own, and the flat `.jsonl` files
    // sitting in the root come from the same read.
    const rootEntries = await readdir(root, { withFileTypes: true }).catch(() => [])
    const realDirs = realDirectoryNames(rootEntries)

    const targetDir = await findWorkspaceSessionDir(root, cwd)
    if (targetDir) {
      let files: ListedFile[]
      let dirVerified = false
      let dirReal: string | undefined
      try {
        const identity = await sessionFolderIdentity(realRoot, targetDir, realDirs)
        dirVerified = identity.verified
        dirReal = identity.verified ? identity.real : undefined
        files =
          reuse && dirVerified
            ? await readListedFilesCached(targetDir)
            : listedFiles(targetDir, await readdir(targetDir, { withFileTypes: true }))
      } catch {
        files = []
      }
      if (files.length > 0) appendMetas(await readMetas(files, cwd, dirVerified, dirReal))
    }

    const directFiles = listedFiles(
      root,
      rootEntries.filter((entry) => entry.isFile() || entry.isSymbolicLink())
    )
    if (directFiles.length > 0) appendMetas(await readMetas(directFiles, cwd, true, realRoot))
  } else {
    // Global listing across all workspaces. Directories are independent, so
    // they are read with a small worker pool instead of one after another: a
    // cold start pays this scan before the sidebar can paint, and a user with
    // many projects used to wait for the sum of every folder's reads.
    let workspaceDirs: string[]
    let directFiles: ListedFile[]
    try {
      const entries = await readdir(root, { withFileTypes: true })
      if (walkMeta && entries.some((e) => e.isSymbolicLink())) walkMeta.hasRacyDir = true
      workspaceDirs = entries
        .filter((e) => e.isDirectory() && e.name !== SIDE_CHAT_DIR_NAME)
        .map((e) => e.name)
      directFiles = listedFiles(root, entries.filter((e) => e.isFile() || e.isSymbolicLink()))
    } catch {
      if (walkMeta) walkMeta.hasRacyDir = true
      return []
    }

    const readDirectory = async (dir: string): Promise<ListedSession[]> => {
      const dirPath = path.join(root, dir)
      let files: ListedFile[]
      try {
        if (walkMeta) {
          const stamp = await statDirStamp(dirPath)
          if (stamp) {
            walkMeta.dirStamps.push(stamp)
            if (isDirStampRacy(stamp, Date.now())) walkMeta.hasRacyDir = true
          } else {
            walkMeta.hasRacyDir = true
          }
        }
        // The name came from the root's own `readdir` and its dirent said
        // `isDirectory()` — a link is not one — so the folder is a real
        // directory below the root by construction: it is enumerated without a
        // `stat` or a `realpath` of its own. (On Windows a `realpath` opens the
        // folder, and it was the most expensive call a warm listing made once
        // per project.)
        files = listedFiles(dirPath, await readdir(dirPath, { withFileTypes: true }))
      } catch {
        if (walkMeta) walkMeta.hasRacyDir = true
        return []
      }
      return await readMetas(files, undefined, true, path.join(realRoot, dir))
    }

    const perDirectory: ListedSession[][] = new Array(workspaceDirs.length)
    let nextDirectory = 0
    const directoryWorker = async () => {
      while (nextDirectory < workspaceDirs.length) {
        const index = nextDirectory++
        perDirectory[index] = await readDirectory(workspaceDirs[index]!)
      }
    }
    const directoryWorkers = Math.min(MAX_CONCURRENT_WORKSPACE_DIRECTORIES, workspaceDirs.length)
    await Promise.all([
      ...Array.from({ length: directoryWorkers }, () => directoryWorker()),
      directFiles.length > 0
        ? readMetas(directFiles, undefined, true, realRoot).then((metas) => {
            results.push(...metas)
          })
        : Promise.resolve()
    ])
    for (const metas of perDirectory) results.push(...metas)
  }

  return results
}

interface SearchCandidate {
  file: string
  key: string
  mtime: number
  size: number
  identity: string
  target: string
  root: string
  realRoot: string
}

interface SearchCandidatesCacheEntry {
  rootsKey: string
  metaRevision: number
  invalidationVersion: number
  cachedAt: number
  dirs: DirStatStamp[]
  recentFiles: RecentFileStamp[]
  candidates: SearchCandidate[]
}

/**
 * Validated candidate list reused across rapid search keystrokes.
 *
 * Every hit still verifies `sourceIsCurrent()` before being returned, and the
 * candidate list is only reused when every directory's `(mtimeNs, ctimeNs, ino)`
 * and every recently modified file's `(identity, mtime, size)` are unchanged.
 */
const SEARCH_CANDIDATES_CACHE_TTL_MS = 15_000
let searchCandidatesCache: SearchCandidatesCacheEntry | null = null
let searchCandidatesCacheHits = 0
let searchCandidatesCacheMisses = 0

export function getSearchCandidatesCacheStats(): { hits: number; misses: number; entries: number } {
  return {
    hits: searchCandidatesCacheHits,
    misses: searchCandidatesCacheMisses,
    entries: searchCandidatesCache?.candidates.length ?? 0
  }
}

/**
 * Child key matching `searchTextKey(path.join(realFolder, name))` without
 * running `path.resolve` on every file inside an already-resolved folder.
 */
function searchChildKey(folderKey: string, name: string): string {
  const child = process.platform === 'win32' ? name.toLowerCase() : name
  return folderKey.endsWith(path.sep) ? `${folderKey}${child}` : `${folderKey}${path.sep}${child}`
}

/**
 * Search the text of every conversation on disk.
 *
 * The sidebar can only filter the conversations it has loaded; this walks the
 * session folder so a run can be found by something that was said in it, long
 * after it scrolled out of the list. The newest files are read first, and the
 * search stops once it has enough hits or has spent its byte budget.
 */
export async function searchSessions(
  query: string,
  limit = 30,
  options: {
    budgetBytes?: number
    shouldStop?: () => boolean
    sessionRoots?: readonly string[]
    includeFile?: (file: string) => boolean
  } = {}
): Promise<SessionSearchHit[]> {
  if (typeof query !== 'string' || query.length > MAX_SEARCH_QUERY_LENGTH) return []
  const needle = query.trim()
  if (needle.length < 2) return []
  const needleLower = needle.toLowerCase()
  const ceiling = Math.min(Math.max(limit, 1), 100)
  const budget = Math.max(0, options.budgetBytes ?? MAX_SEARCH_TOTAL_BYTES)
  const shouldStop = () => options.shouldStop?.() === true
  if (shouldStop()) return []
  type Candidate = SearchCandidate
  type Folder = { folder: string; realFolder: string; folderKey: string; names: string[] }
  const roots = options.sessionRoots ?? resolveSessionRoots()
  const rootsKey = roots.join('\0')
  let candidates: Candidate[] | undefined

  const cachedCandidates = searchCandidatesCache
  if (
    cachedCandidates !== null &&
    cachedCandidates.rootsKey === rootsKey &&
    cachedCandidates.metaRevision === sessionMetaRevision &&
    cachedCandidates.invalidationVersion === sessionInvalidationVersion &&
    Date.now() - cachedCandidates.cachedAt < SEARCH_CANDIDATES_CACHE_TTL_MS
  ) {
    const [dirsOk, recentOk] = await Promise.all([
      areDirStampsCurrent(cachedCandidates.dirs),
      areRecentFilesCurrent(cachedCandidates.recentFiles)
    ])
    if (shouldStop()) return []
    if (
      dirsOk &&
      recentOk &&
      cachedCandidates.invalidationVersion === sessionInvalidationVersion
    ) {
      searchCandidatesCacheHits += 1
      candidates = options.includeFile
        ? cachedCandidates.candidates.filter((candidate) => options.includeFile!(candidate.file))
        : cachedCandidates.candidates
    }
  }

  if (!candidates) {
    searchCandidatesCacheMisses += 1
    const startMetaRev = sessionMetaRevision
    const startInvalidationVer = sessionInvalidationVersion
    const walkDirs: DirStatStamp[] = []
    const walkRecentFiles: RecentFileStamp[] = []
    let hasRacyDir = false
    let hasLinks = false
    let hadMissingRoot = false
    const nowMs = Date.now()
    const candidatesByFile = new Map<string, Candidate>()
    for (const root of roots) {
      if (shouldStop()) return []
      let realRoot: string
      try {
        const rootStat = await stat(root, { bigint: true })
        if (!rootStat.isDirectory()) {
          hadMissingRoot = true
          continue
        }
        const rootStamp: DirStatStamp = {
          path: root,
          mtimeNs: rootStat.mtimeNs,
          ctimeNs: rootStat.ctimeNs,
          ino: rootStat.ino
        }
        walkDirs.push(rootStamp)
        if (isDirStampRacy(rootStamp, nowMs)) hasRacyDir = true
        realRoot = await realpath(root)
      } catch {
        hadMissingRoot = true
        continue
      }

      let workspaceDirs: string[]
      let directFiles: string[]
      try {
        const entries = await readdir(root, { withFileTypes: true })
        if (entries.some((entry) => entry.isSymbolicLink())) hasLinks = true
        workspaceDirs = entries
          .filter((entry) => entry.isDirectory() && entry.name !== SIDE_CHAT_DIR_NAME)
          .map((entry) => entry.name)
        directFiles = entries
          .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.jsonl'))
          .map((entry) => entry.name)
      } catch {
        hasRacyDir = true
        continue
      }

      const collectCandidates = async (folders: Folder[]): Promise<boolean> => {
        // Share one pool across small projects. Reserve result positions before
        // awaiting I/O so ties and aliases follow enumeration order.
        const results: (Candidate | undefined)[] = []
        let nextFolder = 0
        let nextFile = 0
        const indexCandidates = async () => {
          while (nextFolder < folders.length && !shouldStop()) {
            const { folder, realFolder, folderKey, names } = folders[nextFolder]
            const name = names[nextFile++]
            if (name === undefined) {
              nextFolder += 1
              nextFile = 0
              continue
            }
            if (!name.endsWith('.jsonl')) continue
            const file = path.join(folder, name)
            if (isSideSessionKey(file)) continue
            if (options.includeFile && !options.includeFile(file)) continue
            const position = results.length
            results.push(undefined)
            let metadata: { mtime: number; size: number; identity: string } | undefined
            let target = path.join(realFolder, name)
            let isLink = false
            try {
              // Ranking needs metadata only. The selected file is reopened and
              // fully verified through openSessionFile before any content read.
              const entry = await lstat(file)
              let details = entry
              if (entry.isSymbolicLink()) {
                isLink = true
                hasLinks = true
                const resolvedTarget = await realpath(file)
                if (!isBelowDirectory(realRoot, resolvedTarget) || path.extname(resolvedTarget).toLowerCase() !== '.jsonl') continue
                target = resolvedTarget
                details = await stat(resolvedTarget)
              }
              if (!details.isFile() || details.nlink > 1 || details.size === 0) continue
              // The identity is what tells the kept text apart from another file
              // that took its place, so it is read here rather than after the
              // open that the cache may make unnecessary.
              metadata = { mtime: details.mtimeMs, size: details.size, identity: fileIdentity(details) }
              if (!isLink && nowMs - details.mtimeMs < RECENT_FILE_RECHECK_WINDOW_MS) {
                walkRecentFiles.push({
                  file,
                  root,
                  dirVerified: true,
                  identity: metadata.identity,
                  mtime: metadata.mtime,
                  size: metadata.size
                })
              }
            } catch {
              /* a file that vanished is not a search result */
              continue
            }
            if (!metadata) continue
            const canonical = isLink ? searchTextKey(target) : searchChildKey(folderKey, name)
            results[position] = { file, key: canonical, ...metadata, root, realRoot, target }
          }
        }
        const count = folders.reduce((sum, entry) => sum + entry.names.length, 0)
        const workers = Math.min(MAX_CONCURRENT_SEARCH_CANDIDATE_READS, count)
        await Promise.all(Array.from({ length: workers }, () => indexCandidates()))
        if (shouldStop()) return false
        for (const candidate of results) {
          if (candidate) candidatesByFile.set(candidate.key, candidate)
        }
        return true
      }

      if (
        directFiles.length > 0 &&
        !(await collectCandidates([
          { folder: root, realFolder: realRoot, folderKey: searchTextKey(realRoot), names: directFiles }
        ]))
      ) {
        return []
      }

      // Workspace names came from the root's own `readdir` with `isDirectory()`
      // (a link is not one), so each folder is a real directory below `realRoot`
      // without a per-folder `realpath`.
      const readFolder = async (dir: string) => {
        const folder = path.join(root, dir)
        const realFolder = path.join(realRoot, dir)
        try {
          const stamp = await statDirStamp(folder)
          if (stamp) {
            walkDirs.push(stamp)
            if (isDirStampRacy(stamp, nowMs)) hasRacyDir = true
          } else {
            hasRacyDir = true
          }
          if (shouldStop()) return
          return { folder, realFolder, folderKey: searchTextKey(realFolder), names: await readdir(folder) }
        } catch {
          hasRacyDir = true
          return
        }
      }
      const batchSize = MAX_CONCURRENT_SEARCH_CANDIDATE_READS
      for (let start = 0; start < workspaceDirs.length; start += batchSize) {
        if (shouldStop()) return []
        const folders = await Promise.all(workspaceDirs.slice(start, start + batchSize).map(readFolder))
        if (!(await collectCandidates(folders.filter((entry) => entry !== undefined)))) return []
      }
    }
    candidates = [...candidatesByFile.values()]
    if (shouldStop()) return []
    candidates.sort((a, b) => b.mtime - a.mtime)
    if (
      !options.includeFile &&
      !hasRacyDir &&
      !hasLinks &&
      !hadMissingRoot &&
      sessionMetaRevision === startMetaRev &&
      sessionInvalidationVersion === startInvalidationVer
    ) {
      searchCandidatesCache = {
        rootsKey,
        metaRevision: startMetaRev,
        invalidationVersion: startInvalidationVer,
        cachedAt: Date.now(),
        dirs: walkDirs,
        recentFiles: walkRecentFiles,
        candidates
      }
    }
  }
  // Building a sidecar costs a full parse, and the folder keeps a bounded
  // number of them. A library with more indexable conversations than the
  // folder holds would rebuild the same ones on every query — the scan is the
  // cheaper answer for that library, and the same one it had before.
  const indexedCandidates = searchIndexDir
    ? candidates.filter((candidate) => candidate.size > SEARCH_INDEX_MIN_SOURCE_BYTES).length
    : 0
  const indexFits = indexedCandidates > 0 && indexedCandidates <= MAX_SEARCH_INDEX_FILES
  // The order the walk visits the conversations in, so the cache can give up
  // the entry the walk needs last instead of the next one it has not reached.
  const candidateOrder = new Map<string, number>()
  candidates.forEach((candidate, index) => candidateOrder.set(candidate.key, index))

  let matches: { hits: SessionSearchHit[]; sourceIsCurrent: () => Promise<boolean> }[] = []
  let hitCount = 0
  const confirmedHits = async (): Promise<SessionSearchHit[]> => {
    // An open handle can still read a deleted or replaced file. Recheck the
    // names before returning so even an early hit must still have a source.
    const current: typeof matches = []
    const hits: SessionSearchHit[] = []
    for (let start = 0; start < matches.length; start += MAX_CONCURRENT_SEARCH_CANDIDATE_READS) {
      if (shouldStop()) return []
      const batch = matches.slice(start, start + MAX_CONCURRENT_SEARCH_CANDIDATE_READS)
      const valid = await Promise.all(batch.map((match) => match.sourceIsCurrent()))
      for (const [index, match] of batch.entries()) {
        if (!valid[index]) continue
        current.push(match)
        hits.push(...match.hits)
      }
    }
    matches = current
    hitCount = hits.length
    return shouldStop() ? [] : hits.slice(0, ceiling)
  }
  // The candidates are independent reads of different files, so they are scanned
  // by a small pool instead of one after another: a library of a hundred
  // conversations used to pay a hundred sequential sidecar reads before the first
  // row appeared. The order the hits are *reported* in is still the walk's
  // (newest first); the pool only decides how many files are in flight.
  interface CandidateScan {
    hits: SessionSearchHit[]
    bytes: number
    sourceIsCurrent?: () => Promise<boolean>
  }
  const scanResults: Array<CandidateScan | undefined> = new Array(candidates.length)
  let nextCandidate = 0
  let scannedHits = 0
  let bytesRead = 0

  const scanCandidate = async (
    candidate: (typeof candidates)[number],
    maxHits: number,
    maxBytes: number
  ): Promise<CandidateScan> => {
    let used = 0
    // The kept text of a conversation that has not changed answers the query
    // without opening the file: the open is six file operations, and a search of
    // a whole library pays them once per conversation.
    const cached = cachedSearchText(candidate.key, candidate.identity, candidate.mtime, candidate.size)
    if (cached) {
      const fileHits = matchCachedSearchText(cached, needle, needleLower, needle.length, maxHits)
      if (fileHits.length === 0) return { hits: [], bytes: 0 }
      return {
        hits: fileHits,
        bytes: 0,
        sourceIsCurrent: async (): Promise<boolean> => {
          try {
            if (await realpath(candidate.file) !== cached.target) return false
            const named = await stat(cached.target)
            return named.isFile() && named.nlink === 1 && fileIdentity(named) === cached.identity
          } catch {
            return false
          }
        }
      }
    }
    // A snapshot this launch already loaded answers without opening the
    // conversation at all: the walk's lstat is the identity the snapshot was
    // checked against, so the open would only re-prove the same path and file.
    const snapshot = cachedSearchSnapshot(candidate.file, candidate.identity, candidate.size, candidate.mtime)
    if (snapshot) {
      const matched = await matchSearchIndexSnapshot(
        snapshot,
        candidate.file,
        candidate.mtime,
        needle,
        needleLower,
        needle.length,
        maxHits,
        maxBytes,
        shouldStop
      )
      if (shouldStop()) return { hits: [], bytes: 0 }
      if (matched.hits.length === 0) return { hits: [], bytes: matched.scanned }
      return {
        hits: matched.hits,
        bytes: matched.scanned,
        sourceIsCurrent: async (): Promise<boolean> => {
          try {
            if (await realpath(candidate.file) !== candidate.target) return false
            const named = await stat(candidate.target)
            return named.isFile() && named.nlink === 1 && fileIdentity(named) === candidate.identity
          } catch {
            return false
          }
        }
      }
    }
    // Every candidate came from a folder this walk resolved and checked below the
    // root, so a regular file inside it takes the fast gate; a link leaves it and
    // is resolved through the full one.
    const opened = await openVerifiedSessionFile(candidate.file, candidate.root, candidate.realRoot)
    if (!opened) return { hits: [], bytes: 0 }
    // The walk already knows the real path of a file it enumerated: the fast
    // gate's target is that path, and only a link has to be resolved.
    const targetPath = opened.linked ? opened.target : candidate.target
    try {
      if (shouldStop()) return { hits: [], bytes: used }
      const stats = await opened.handle.stat()
      if (maxBytes <= used) return { hits: [], bytes: used }
      const identity = fileIdentity(stats)
      const sourceIsCurrent = async (): Promise<boolean> => {
        try {
          if (await realpath(candidate.file) !== targetPath) return false
          const named = await stat(targetPath)
          return named.isFile() && named.nlink === 1 && fileIdentity(named) === identity
        } catch {
          return false
        }
      }
      let fileHits: SessionSearchHit[] | undefined
      // A conversation worth a sidecar is searched through it: the first query
      // pays for one pass over the file, and later queries — on this launch and
      // the next — scan only the extracted message text. Without an index folder
      // (tests) or when the folder cannot hold the library, the direct scan
      // remains.
      if (stats.size > SEARCH_INDEX_MIN_SOURCE_BYTES && indexFits) {
        const indexed = await searchIndexedSession(
          candidate.file,
          identity,
          stats.mtimeMs,
          stats.size,
          needle,
          needleLower,
          needle.length,
          maxHits,
          maxBytes - used,
          opened.handle,
          shouldStop,
          sourceIsCurrent
        )
        used += indexed.workBytes
        if (shouldStop()) return { hits: [], bytes: used }
        if (indexed.usedIndex) fileHits = indexed.hits
      }
      // An index attempt may already have spent part of the budget reading its
      // sidecar. Charge the direct fallback against the remainder, never the
      // stale amount from before that attempt.
      if (!fileHits) {
        const directRemaining = maxBytes - used
        if (directRemaining <= 0) return { hits: [], bytes: used }
        const readLimit = Math.min(stats.size, MAX_SEARCH_FILE_BYTES, directRemaining)
        used += readLimit
        // When the budget does not cover the whole file, search what the reader
        // said most recently: reading the first few percent of a 40 MB session can
        // never find yesterday's words.
        const startOffset = stats.size > readLimit ? stats.size - readLimit : 0
        searchTextReads += 1
        const scanned = await searchSessionFile(
          candidate.file,
          stats.mtimeMs,
          needle,
          needleLower,
          needle.length,
          maxHits,
          readLimit,
          opened.handle,
          shouldStop,
          startOffset
        )
        fileHits = scanned.hits
        // The text of a conversation read whole is kept, so the next search of the
        // same library matches against it instead of reading the file again.
        if (scanned.text && startOffset === 0 && readLimit >= stats.size) {
          cacheSearchText(candidate.key, {
            ...scanned.text,
            file: candidate.file,
            target: targetPath,
            identity,
            mtime: stats.mtimeMs,
            size: stats.size,
            bytes: searchTextBytes(scanned.text)
          }, candidateOrder)
        }
        if (shouldStop()) return { hits: [], bytes: used }
      }
      if (fileHits.length === 0) return { hits: [], bytes: used }
      return { hits: fileHits, bytes: used, sourceIsCurrent }
    } finally {
      await opened.handle.close().catch(() => {})
    }
  }

  let activeScans = 0
  let drainScans = false
  let predictHits = true
  const scanWorker = async (): Promise<void> => {
    while (!drainScans && !shouldStop()) {
      const remaining = budget - bytesRead
      const maxHits = ceiling - scannedHits
      if (nextCandidate >= candidates.length || maxHits <= 0 || remaining <= 0) return
      // Start with up to two hits per file, then use the latest read.
      // Drain the pool together so a miss can restore full concurrency.
      if (predictHits && activeScans * 2 >= maxHits) {
        drainScans = true
        return
      }
      // A direct scan can consume up to one file window. Don't let several
      // workers spend the same final window, or skip part of a newer file
      // while another worker might still return unused bytes.
      if (activeScans > 0 && (activeScans + 1) * MAX_SEARCH_FILE_BYTES > remaining) return
      const index = nextCandidate++
      activeScans += 1
      const result = await scanCandidate(candidates[index]!, maxHits, remaining)
      activeScans -= 1
      if (shouldStop()) return
      scanResults[index] = result
      bytesRead += result.bytes
      scannedHits += result.hits.length
      predictHits = result.hits.length === 2
    }
  }
  const scanWorkers = Math.min(MAX_CONCURRENT_SEARCH_SCAN_WORKERS, candidates.length)
  do {
    drainScans = false
    await Promise.all(Array.from({ length: scanWorkers }, () => scanWorker()))
    // If all outstanding reads fell short, the next wave must be able to
    // search sparse older history without a single-worker bottleneck.
    predictHits = false
  } while (drainScans && scannedHits < ceiling && nextCandidate < candidates.length && !shouldStop())
  if (shouldStop()) return []
  // Report in the walk's order, so the newest conversation is still first; the
  // ceiling trims whatever the pool scanned past it.
  for (const result of scanResults) {
    if (!result || result.hits.length === 0 || !result.sourceIsCurrent) continue
    matches.push({ hits: result.hits, sourceIsCurrent: result.sourceIsCurrent })
    hitCount += result.hits.length
    if (hitCount >= ceiling) {
      const hits = await confirmedHits()
      if (hits.length >= ceiling || shouldStop()) return hits
    }
  }
  return confirmedHits()
}

/** The text a hit shows around the match, flattened to one line. */
function snippetAround(
  text: string,
  at: number,
  needleLength: number
): { snippet: string; matchStart: number; matchLength: number } {
  const windowStart = Math.max(0, at - 70)
  const windowEnd = Math.min(text.length, at + needleLength + 90)
  const prefix = text.slice(windowStart, at).replace(/\s+/g, ' ')
  const matched = text.slice(at, at + needleLength).replace(/\s+/g, ' ')
  const suffix = text.slice(at + needleLength, windowEnd).replace(/\s+/g, ' ')
  return { snippet: `${prefix}${matched}${suffix}`, matchStart: prefix.length, matchLength: matched.length }
}

/**
 * Offset of the query in the original text.
 *
 * The scan runs on the lower-cased copy, and folding can change a string's
 * length — `İ` becomes `i` plus U+0307 — so an offset taken from the copy can
 * point one character early in the original. The snippet then highlights the
 * wrong characters and the in-thread jump, which matches the snippet against
 * the message, cannot find the message. The common fold keeps the cheap
 * `indexOf`; only a length-changing one pays for a regex on the original.
 */
function indexOfOriginal(text: string, needle: string, needleLower: string): number {
  const folded = text.toLowerCase()
  const at = folded.indexOf(needleLower)
  if (at < 0 || folded.length === text.length) return at
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(escaped, 'iu').exec(text)
  return match?.index ?? -1
}

/** One message the search can look at, with the lower-case copy it matches against. */
interface SearchableMessage {
  /** The message's place in the conversation, counting user and assistant messages. */
  index: number
  role: 'user' | 'assistant'
  text: string
  lower: string
}

/** What a search keeps of a conversation. */
interface SearchText {
  sessionId: string
  name?: string
  preview: string
  cwd: string
  messages: SearchableMessage[]
}

/** A conversation's kept text, with the file it was read from. */
interface CachedSearchText extends SearchText {
  file: string
  target: string
  identity: string
  mtime: number
  size: number
  bytes: number
}

/**
 * The searchable text of the conversations a search has read.
 *
 * A query that matches nothing walks the whole library, and every walk used
 * to read and parse every file again. The text is kept here instead, bounded
 * by its own size, so the next search of the same library matches against
 * what is already in memory. An entry belongs to the file it was read from: a
 * file that grew, moved or was replaced is read again.
 */
const searchTextCache = new Map<string, CachedSearchText>()
let searchTextCacheBytes = 0
/** How many conversations the search has read from disk since the cache was cleared. */
let searchTextReads = 0
/** How many conversations the launch's warm has read into that cache. */
let searchTextWarmReads = 0
/** How much searchable text the search keeps, counting the text and its lower-case copy. */
const MAX_CACHED_SEARCH_TEXT_BYTES = 64 * 1024 * 1024
/** A warm has no walk order to evict by: the oldest entry goes first. */
const NO_SEARCH_WALK_ORDER = new Map<string, number>()

/**
 * The key a conversation's kept text is filed under.
 *
 * It is the resolved path, not the canonical one: `canonicalSessionFile`
 * resolves the path on disk, and the search must not pay for that on every
 * file it walks.
 */
function searchTextKey(file: string): string {
  const absolute = path.resolve(file)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function searchTextBytes(text: SearchText): number {
  let bytes = 256
  for (const message of text.messages) bytes += 64 + (message.text.length + message.lower.length) * 2
  return bytes
}

function dropCachedSearchText(key: string): void {
  const cached = searchTextCache.get(key)
  if (!cached) return
  searchTextCacheBytes = Math.max(0, searchTextCacheBytes - cached.bytes)
  searchTextCache.delete(key)
}

/** The kept text of a file that has not changed since it was read. */
function cachedSearchText(
  key: string,
  identity: string,
  mtime: number,
  size: number
): CachedSearchText | undefined {
  const cached = searchTextCache.get(key)
  if (!cached) return undefined
  if (cached.identity !== identity || cached.mtime !== mtime || cached.size !== size) {
    dropCachedSearchText(key)
    return undefined
  }
  // An entry this walk has reached moves behind the ones it has not: the
  // walk gives up what it does not need first, so the entries it still has to
  // reach are the last ones it loses.
  searchTextCache.delete(key)
  searchTextCache.set(key, cached)
  return cached
}

/**
 * Keep the text of a conversation, and make room for it.
 *
 * A search walks the library in the same order every time, so the entry that
 * is evicted has to be the one the walk will need last. Evicting the oldest
 * entry instead would evict the next file the walk has not reached yet, and
 * every file would miss in turn: the search would read the whole library
 * again, one conversation at a time.
 */
function cacheSearchText(key: string, entry: CachedSearchText, order: Map<string, number>): void {
  dropCachedSearchText(key)
  if (entry.bytes > MAX_CACHED_SEARCH_TEXT_BYTES) return
  while (
    searchTextCacheBytes + entry.bytes > MAX_CACHED_SEARCH_TEXT_BYTES &&
    searchTextCache.size > 0
  ) {
    const victim = searchTextVictim(order)
    if (victim === undefined) break
    dropCachedSearchText(victim)
  }
  searchTextCache.set(key, entry)
  searchTextCacheBytes += entry.bytes
}

/** The entry to make room for: one this walk will not need, else the one it needs last. */
function searchTextVictim(order: Map<string, number>): string | undefined {
  let victim: string | undefined
  let victimOrder = -1
  for (const candidate of searchTextCache.keys()) {
    const index = order.get(candidate)
    if (index === undefined) return candidate
    if (index > victimOrder) {
      victim = candidate
      victimOrder = index
    }
  }
  return victim
}

/**
 * Cache footprint of the search's kept text, and how many conversations the
 * search has read from disk, for diagnostics and tests.
 */
export function getSessionSearchTextCacheStats(): {
  entries: number
  estimatedBytes: number
  reads: number
  warmed: number
} {
  return {
    entries: searchTextCache.size,
    estimatedBytes: searchTextCacheBytes,
    reads: searchTextReads,
    warmed: searchTextWarmReads
  }
}

/**
 * Where the needle sits in a message, and the snippet around it.
 *
 * The match runs against the lower-cased copy, and folding can change a
 * string's length — `İ` becomes `i` plus U+0307 — so an offset taken from the
 * copy can point one character early in the original. The common fold keeps
 * the cheap `indexOf`; only a length-changing one pays for a regex on the
 * original, and a hit whose offset the regex cannot recover is not a hit:
 * the snippet would highlight the wrong characters, and the jump that matches
 * the snippet against the message would not find the message.
 */
function matchSearchMessage(
  message: SearchableMessage,
  needle: string,
  needleLower: string,
  needleLength: number
): { snippet: string; matchStart: number; matchLength: number } | undefined {
  let at = message.lower.indexOf(needleLower)
  if (at === -1) return undefined
  if (message.lower.length !== message.text.length) {
    const original = indexOfOriginal(message.text, needle, needleLower)
    if (original < 0) return undefined
    at = original
  }
  return snippetAround(message.text, at, needleLength)
}

/** Match a query against a conversation's kept text, without reading the file. */
function matchCachedSearchText(
  cached: CachedSearchText,
  needle: string,
  needleLower: string,
  needleLength: number,
  remaining: number
): SessionSearchHit[] {
  const hits: SessionSearchHit[] = []
  const seenSnippets = new Set<string>()
  for (const message of cached.messages) {
    const match = matchSearchMessage(message, needle, needleLower, needleLength)
    if (!match) continue
    if (seenSnippets.has(match.snippet)) continue
    seenSnippets.add(match.snippet)
    hits.push({
      file: cached.file,
      sessionId: cached.sessionId,
      name: cached.name,
      preview: cached.preview,
      cwd: cached.cwd,
      updatedAt: cached.mtime,
      role: message.role,
      snippet: match.snippet,
      matchStart: match.matchStart,
      matchLength: match.matchLength,
      messageIndex: message.index
    })
    // Two rows from one conversation say enough about why it matched.
    if (hits.length >= Math.min(remaining, 2)) break
  }
  return hits
}

/**
 * Anchored prefix guard that skips large non-searchable `toolResult` /
 * `bashExecution` JSONL lines before `JSON.parse`.
 *
 * Only runs on lines longer than 512 bytes whose prefix has no `\u` escape.
 * Because `toolResult` payloads routinely contain the literal strings `"user"`
 * or `"assistant"` inside source code or logs, checking the anchored top-level
 * record envelope avoids parsing megabytes of unsearchable tool output.
 */
const BUF_MESSAGE_KEY = Buffer.from('"message"')
const BUF_USAGE_KEY = Buffer.from('"usage"')
const BUF_SESSION_PREFIX = Buffer.from('"session')
const BUF_SESSION_INFO = Buffer.from('"session_info"')
const BUF_USER_ROLE = Buffer.from('"user"')
const BUF_ASSISTANT_ROLE = Buffer.from('"assistant"')
const BUF_TOOL_RESULT_ROLE = Buffer.from('"toolResult"')
const BUF_BACKSLASH_U = Buffer.from('\\u')

const FAST_SKIPPABLE_SEARCH_MESSAGE_PREFIX =
  /^\s*\{\s*"type"\s*:\s*"message"\s*,\s*(?:"(?:id|parentId|timestamp)"\s*:\s*(?:"[^"\\]*"|null|\d+)\s*,\s*)*"message"\s*:\s*\{\s*"role"\s*:\s*"(?:toolResult|bashExecution|system)"\s*[,}]/

function isLargeSkippableToolMessage(raw: string): boolean {
  if (raw.length <= 512) return false
  const head = raw.slice(0, 512)
  if (head.includes('\\u')) return false
  return FAST_SKIPPABLE_SEARCH_MESSAGE_PREFIX.test(head)
}

function isLargeSkippableSearchMessageBuf(lineBuf: Buffer): boolean {
  if (lineBuf.length <= 512) return false
  const head = lineBuf.subarray(0, 512)
  if (head.indexOf(BUF_BACKSLASH_U) !== -1) return false
  return FAST_SKIPPABLE_SEARCH_MESSAGE_PREFIX.test(head.toString('utf8'))
}

/**
 * Read one session file and collect the matching messages of any branch.
 *
 * The searchable text of the messages comes back when the file was read whole,
 * so the caller can keep it: the next search of the same library matches
 * against that instead of reading and parsing the file again.
 */
async function searchSessionFile(
  file: string,
  mtime: number,
  needle: string,
  needleLower: string,
  needleLength: number,
  remaining: number,
  maxBytes: number = MAX_SEARCH_FILE_BYTES,
  handle?: FileHandle,
  shouldStop: () => boolean = () => false,
  startOffset = 0,
  /**
   * Read the whole text and match nothing.
   *
   * A warm wants a conversation's searchable text and no rows, so the hit cap —
   * which stops collecting after two rows to keep a query cheap — must not apply,
   * and the match itself is skipped. Everything else (the JSONL reading, the
   * `searchableText` extraction, the metadata) is the same code a query runs, so
   * a warmed conversation is searched exactly like a freshly read one.
   */
  collectOnly = false
): Promise<{ hits: SessionSearchHit[]; text: SearchText | null }> {
  let sessionId = path.basename(file, '.jsonl')
  let cwd = ''
  let name: string | undefined
  let preview = ''

  const hits: SessionSearchHit[] = []
  // One file can match on both branches of a conversation, or on the same
  // words in two messages; a handful of rows per conversation is enough to
  // recognise it, so identical snippets are dropped and the list stays short.
  const seenSnippets = new Set<string>()
  let messageIndex = 0
  const messages: SearchableMessage[] = []
  // The text is only worth keeping when the whole file was read: a scan that
  // stopped early holds a part of the conversation, and a later search must
  // not mistake that for all of it.
  let readWholeFile = startOffset === 0

  // Two rows from one conversation say enough about why it matched.
  const maxHits = collectOnly ? Number.POSITIVE_INFINITY : Math.min(remaining, 2)

  await forEachJsonlBuffer(file, maxBytes, startOffset, startOffset > 0, handle, (lineBuf, recordStart) => {
    if (shouldStop()) {
      readWholeFile = false
      return false
    }
    if (lineBuf.length === 0) return
    if (isLargeSkippableSearchMessageBuf(lineBuf)) return
    if (hits.length >= maxHits) {
      // Message records after the hit cap are skipped, so `messages` is no
      // longer the full conversation and must not populate the search cache.
      readWholeFile = false
      // Pi appends `session_info` renames at the end of a JSONL file. Keep
      // scanning cheaply for tail renames without parsing message records.
      if (lineBuf.indexOf(BUF_SESSION_INFO) === -1 && lineBuf.indexOf(BUF_BACKSLASH_U) === -1) return
      const decoded = lineBuf.toString('utf8')
      const line = (recordStart === 0 && decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded).trim()
      if (!line) return
      let record: Record<string, unknown>
      try {
        record = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }
      if (record && typeof record === 'object' && record.type === 'session_info') {
        if (typeof record.name === 'string' && record.name.trim()) name = record.name.trim()
      }
      return
    }
    // Skip toolResult, bashExecution, custom, compaction, etc. before decoding or JSON.parse.
    if (
      lineBuf.indexOf(BUF_SESSION_PREFIX) === -1 &&
      lineBuf.indexOf(BUF_USER_ROLE) === -1 &&
      lineBuf.indexOf(BUF_ASSISTANT_ROLE) === -1 &&
      lineBuf.indexOf(BUF_BACKSLASH_U) === -1
    ) return
    const decoded = lineBuf.toString('utf8')
    const line = (recordStart === 0 && decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded).trim()
    if (!line) return
    let record: Record<string, unknown>
    try {
      record = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    if (!record || typeof record !== 'object') return

    if (record.type === 'session') {
      if (typeof record.id === 'string') sessionId = record.id
      if (typeof record.cwd === 'string') cwd = record.cwd
      return
    }
    if (record.type === 'session_info') {
      if (typeof record.name === 'string' && record.name.trim()) name = record.name.trim()
      return
    }
    if (record.type !== 'message') return

    const message = record.message as { role?: string; content?: unknown } | undefined
    if (!message) return
    if (message.role === 'user' || message.role === 'assistant') messageIndex += 1
    if (message.role !== 'user' && message.role !== 'assistant') return

    const text = searchableText(message.content)
    if (!text) return
    if (!preview && message.role === 'user') preview = text.replace(/\s+/g, ' ').slice(0, 120)

    const searchable: SearchableMessage = {
      index: messageIndex,
      role: message.role,
      text,
      lower: text.toLowerCase()
    }
    messages.push(searchable)
    if (collectOnly) return
    const match = matchSearchMessage(searchable, needle, needleLower, needleLength)
    if (!match) return
    if (seenSnippets.has(match.snippet)) return
    seenSnippets.add(match.snippet)
    hits.push({
      file,
      sessionId,
      name,
      preview,
      cwd,
      updatedAt: mtime,
      role: message.role,
      snippet: match.snippet,
      matchStart: match.matchStart,
      matchLength: match.matchLength,
      messageIndex
    })
  })
  // When a large-file direct fallback starts past byte 0, the scan skipped the
  // session header (`sessionId`, `cwd`), first prompt (`preview`), and any
  // earlier `session_info`. Hydrate them from the head of the same verified
  // handle so hits stay grouped under their project with the real title.
  if (hits.length > 0 && startOffset > 0 && !shouldStop()) {
    const headBytes = Math.min(startOffset, MAX_META_HEAD_BYTES)
    let headName: string | undefined
    let headPreview = ''
    for await (const raw of readJsonlLines(file, headBytes, 0, false, handle)) {
      if (shouldStop()) break
      if (isLargeSkippableToolMessage(raw)) continue
      const line = raw.trim()
      if (!line) continue
      if (
        !line.includes('"session') &&
        !line.includes('"user"') &&
        !line.includes('\\u')
      ) continue
      let record: Record<string, unknown>
      try {
        record = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (!record || typeof record !== 'object') continue
      if (record.type === 'session') {
        if (typeof record.id === 'string') sessionId = record.id
        if (typeof record.cwd === 'string') cwd = record.cwd
        continue
      }
      if (record.type === 'session_info') {
        if (typeof record.name === 'string' && record.name.trim()) headName = record.name.trim()
        continue
      }
      if (!headPreview && record.type === 'message') {
        const message = record.message as { role?: string; content?: unknown } | undefined
        if (message?.role === 'user') {
          const text = searchableText(message.content)
          if (text) headPreview = text.replace(/\s+/g, ' ').slice(0, 120)
        }
      }
      // If a tail rename already supersedes head `session_info` records, stop
      // once the header and first prompt are recovered.
      if (cwd && headPreview && name) break
    }
    name ??= headName
    if (headPreview) preview = headPreview
  }
  // Apply session-wide metadata recovered from the full scan (and head pass)
  // to every hit so tail renames and head `cwd`/`preview` always win.
  return {
    hits: hits.map((hit) => ({
      ...hit,
      sessionId,
      name: name ?? hit.name,
      preview: preview || hit.preview,
      cwd: cwd || hit.cwd
    })),
    text: readWholeFile && messages.length ? { sessionId, name, preview, cwd, messages } : null
  }
}

interface SearchIndexScan {
  sessionId: string
  cwd: string
  sourceHeaderHash?: string
  name?: string
  preview: string
  messageIndex: number
  entries: SearchIndexEntry[]
}

/**
 * Fold one JSONL record into the index.
 *
 * `knownIds` is passed while extending: a file that grew during the previous
 * read makes the append start before bytes that were already indexed, and the
 * ids keep those records from being counted twice.
 */
function scanIndexRecord(
  raw: string,
  state: SearchIndexScan,
  startOffset: number,
  endOffset: number,
  knownIds?: Set<string>
): void {
  if (isLargeSkippableToolMessage(raw)) return
  const line = raw.trim()
  if (!line) return
  let record: Record<string, unknown>
  try {
    record = JSON.parse(line) as Record<string, unknown>
  } catch {
    return
  }
  if (!record || typeof record !== 'object') return

  if (record.type === 'session') {
    if (startOffset === 0 && endOffset <= SEARCH_INDEX_SOURCE_HEADER_BYTES) {
      state.sourceHeaderHash = createHash('sha256').update(raw).digest('hex')
    }
    if (typeof record.id === 'string') state.sessionId = record.id
    if (typeof record.cwd === 'string') state.cwd = record.cwd
    return
  }
  if (record.type === 'session_info') {
    const value = record.name
    if (typeof value === 'string' && value.trim()) state.name = value.trim()
    return
  }
  if (record.type !== 'message' || !record.message) return

  const message = record.message as { role?: string; content?: unknown }
  if (message.role !== 'user' && message.role !== 'assistant') return
  const id = typeof record.id === 'string' ? record.id : undefined
  if (id && knownIds?.has(id)) return

  state.messageIndex += 1
  const text = searchableText(message.content)
  if (!text) return
  if (!state.preview && message.role === 'user') {
    state.preview = text.replace(/\s+/g, ' ').slice(0, 120)
  }
  state.entries.push({
    id,
    role: message.role,
    index: state.messageIndex,
    startOffset,
    endOffset,
    text,
    lower: text.toLowerCase()
  })
  if (id) knownIds?.add(id)
}

async function readSearchIndexFile(
  indexPath: string,
  maxReadBytes: number
): Promise<{ snapshot: SearchIndexSnapshot | null; indexBytesRead: number; skipped: boolean }> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  let indexBytesRead = 0
  try {
    if (!(await secureSearchIndexFile(indexPath))) {
      return { snapshot: null, indexBytesRead: 0, skipped: false }
    }
    handle = await open(indexPath, 'r')
    searchIndexSidecarReads += 1
    const stats = await handle.stat()
    if (!stats.isFile()) return { snapshot: null, indexBytesRead: 0, skipped: false }
    if (stats.size > MAX_SEARCH_INDEX_FILE_BYTES) {
      await handle.close()
      handle = undefined
      await unlink(indexPath).catch(() => {})
      return { snapshot: null, indexBytesRead: 0, skipped: false }
    }
    if (stats.size >= maxReadBytes) return { snapshot: null, indexBytesRead: 0, skipped: true }

    const magic = Buffer.from(SEARCH_INDEX_FILE_MAGIC)
    const foundMagic = Buffer.alloc(magic.length)
    let position = 0
    while (position < foundMagic.length) {
      const { bytesRead } = await handle.read(foundMagic, position, foundMagic.length - position, position)
      if (bytesRead === 0) break
      position += bytesRead
      indexBytesRead += bytesRead
    }
    if (position !== magic.length || !foundMagic.equals(magic)) {
      return { snapshot: null, indexBytesRead, skipped: false }
    }

    let header: SearchIndexHeader | undefined
    const entries: SearchIndexEntry[] = []
    const parseLine = (line: string): boolean => {
      if (!header) {
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          return false
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
        const value = parsed as Record<string, unknown>
        if (
          value.version !== SEARCH_INDEX_VERSION ||
          typeof value.identity !== 'string' ||
          typeof value.indexedSize !== 'number' ||
          typeof value.sourceSize !== 'number' ||
          typeof value.indexedFrom !== 'number' ||
          typeof value.mtime !== 'number' ||
          value.indexedFrom < 0 ||
          value.indexedFrom > value.indexedSize ||
          value.sourceSize < value.indexedSize
        ) return false
        header = {
          version: SEARCH_INDEX_VERSION,
          file: typeof value.file === 'string' ? value.file : '',
          identity: value.identity,
          sourceHeaderHash: typeof value.sourceHeaderHash === 'string' ? value.sourceHeaderHash : undefined,
          sessionId: typeof value.sessionId === 'string' ? value.sessionId : '',
          cwd: typeof value.cwd === 'string' ? value.cwd : '',
          name: typeof value.name === 'string' ? value.name : undefined,
          preview: typeof value.preview === 'string' ? value.preview : '',
          indexedSize: value.indexedSize,
          sourceSize: value.sourceSize,
          indexedFrom: value.indexedFrom,
          mtime: value.mtime,
          messageIndex: typeof value.messageIndex === 'number' ? value.messageIndex : undefined
        }
        return true
      }

      let raw: unknown
      try {
        raw = JSON.parse(line)
      } catch {
        return false
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return true
      const entry = raw as Partial<SearchIndexEntry>
      if (
        (entry.role !== 'user' && entry.role !== 'assistant') ||
        typeof entry.text !== 'string' ||
        typeof entry.lower !== 'string' ||
        typeof entry.index !== 'number' ||
        typeof entry.startOffset !== 'number' ||
        typeof entry.endOffset !== 'number' ||
        entry.startOffset < header.indexedFrom ||
        entry.endOffset < entry.startOffset ||
        entry.endOffset > header.indexedSize
      ) {
        return true
      }
      entries.push({
        id: typeof entry.id === 'string' ? entry.id : undefined,
        role: entry.role,
        index: entry.index,
        startOffset: entry.startOffset,
        endOffset: entry.endOffset,
        text: entry.text,
        lower: entry.lower
      })
      return true
    }

    const decoder = new StringDecoder('utf8')
    const pendingParts: string[] = []
    let lastYieldAt = performance.now()
    const maybeYield = async (): Promise<void> => {
      const now = performance.now()
      if (now - lastYieldAt >= 4) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        lastYieldAt = performance.now()
      }
    }
    const consumeText = async (text: string): Promise<boolean> => {
      let cursor = 0
      while (true) {
        const newline = text.indexOf('\n', cursor)
        if (newline < 0) break
        pendingParts.push(text.slice(cursor, newline))
        const line = pendingParts.join('')
        pendingParts.length = 0
        if (!parseLine(line)) return false
        cursor = newline + 1
        await maybeYield()
      }
      if (cursor < text.length) pendingParts.push(text.slice(cursor))
      return true
    }

    const buffer = Buffer.allocUnsafe(CHUNK_SIZE)
    position = magic.length
    while (position < stats.size) {
      const length = Math.min(buffer.length, stats.size - position)
      const { bytesRead } = await handle.read(buffer, 0, length, position)
      if (bytesRead === 0) break
      position += bytesRead
      indexBytesRead += bytesRead
      if (!(await consumeText(decoder.write(buffer.subarray(0, bytesRead))))) {
        return { snapshot: null, indexBytesRead, skipped: false }
      }
      await maybeYield()
    }
    const finalText = decoder.end()
    if (!(await consumeText(finalText))) return { snapshot: null, indexBytesRead, skipped: false }
    if (pendingParts.length > 0 && !parseLine(pendingParts.join(''))) {
      return { snapshot: null, indexBytesRead, skipped: false }
    }
    if (position !== stats.size || !header) {
      return { snapshot: null, indexBytesRead, skipped: false }
    }

    const lastIndex = entries.length ? entries[entries.length - 1].index : 0
    return {
      snapshot: {
        ...header,
        messageIndex: header.messageIndex ?? lastIndex,
        lastPersisted: { at: stats.mtimeMs, sourceSize: header.sourceSize },
        entries
      },
      indexBytesRead,
      skipped: false
    }
  } catch {
    return { snapshot: null, indexBytesRead, skipped: false }
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

class SearchIndexBuildCancelledError extends Error {}

async function writeSearchIndexFile(
  indexPath: string,
  snapshot: SearchIndexSnapshot,
  isCurrent: () => boolean
): Promise<boolean> {
  if (!isCurrent()) return false
  if (estimateSearchIndexMemory(snapshot) > MAX_SEARCH_INDEX_FILE_BYTES) {
    if (isCurrent()) await unlink(indexPath).catch(() => {})
    return false
  }
  const temp = `${indexPath}.${randomBytes(4).toString('hex')}.tmp`
  activeSearchIndexTemps.add(temp)
  let handle: FileHandle | undefined
  try {
    const directory = path.dirname(indexPath)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') await chmod(directory, 0o700).catch(() => {})
    handle = await open(temp, 'wx', 0o600)
    let writtenBytes = 0
    let batchBytes = 0
    let batch: string[] = []
    const assertCurrent = () => {
      if (!isCurrent()) throw new SearchIndexBuildCancelledError()
    }
    const flush = async () => {
      if (batchBytes === 0) return
      assertCurrent()
      const data = Buffer.from(batch.join(''))
      let offset = 0
      while (offset < data.length) {
        const { bytesWritten } = await handle!.write(data, offset, data.length - offset, null)
        if (bytesWritten === 0) throw new Error('Could not write the search index.')
        offset += bytesWritten
      }
      writtenBytes += data.length
      batch = []
      batchBytes = 0
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    const queueLine = async (line: string) => {
      assertCurrent()
      const lineBytes = Buffer.byteLength(line, 'utf8')
      if (writtenBytes + batchBytes + lineBytes > MAX_SEARCH_INDEX_FILE_BYTES) {
        throw new SearchIndexTooLargeError()
      }
      batch.push(line)
      batchBytes += lineBytes
      if (batchBytes >= CHUNK_SIZE) await flush()
    }

    const { entries, lastPersisted: _lastPersisted, ...header } = snapshot
    await queueLine(SEARCH_INDEX_FILE_MAGIC)
    await queueLine(`${JSON.stringify(header)}\n`)
    for (const entry of entries) {
      await queueLine(`${JSON.stringify(entry)}\n`)
    }
    await flush()
    await handle.close()
    handle = undefined
    assertCurrent()
    await rename(temp, indexPath)
    autoPruneWritesSinceLastPrune += 1
    const now = Date.now()
    if (autoPruneWritesSinceLastPrune >= 16 || now - lastAutoPruneAt >= 15_000) {
      autoPruneWritesSinceLastPrune = 0
      lastAutoPruneAt = now
      await pruneSessionSearchIndexFiles().catch(() => {})
    }
    return true
  } catch (error) {
    if (handle) await handle.close().catch(() => {})
    // An index is an optimization: a read-only or full folder must not fail a search.
    await unlink(temp).catch(() => {})
    if (error instanceof SearchIndexTooLargeError && isCurrent()) await unlink(indexPath).catch(() => {})
    return false
  } finally {
    activeSearchIndexTemps.delete(temp)
  }
}

/** Pi rewrites the session header in place when migrating a legacy file. */
async function searchIndexSourceHeaderHash(handle: FileHandle, length: number): Promise<string | undefined> {
  const buffer = Buffer.alloc(length)
  let read = 0
  while (read < length) {
    const { bytesRead } = await handle.read(buffer, read, length - read, read)
    if (bytesRead === 0) break
    read += bytesRead
  }
  const prefix = buffer.subarray(0, read)
  const end = prefix.indexOf(LF)
  if (end < 0) return undefined
  const line = prefix.toString('utf8', 0, prefix[end - 1] === CR ? end - 1 : end)
  return createHash('sha256').update(line).digest('hex')
}

/**
 * Bring a snapshot with a verified source header up to the last complete record.
 *
 * A same-size snapshot is already current. A snapshot that only trails the
 * file is extended from its last complete JSONL boundary. A missing, foreign,
 * truncated or far-behind one is rebuilt from the newest window. An
 * unterminated tail is left for the next read, so an append that completes it
 * is parsed as one record instead of starting in the middle of the JSON.
 */
async function updateSearchIndex(
  file: string,
  indexPath: string,
  base: SearchIndexSnapshot | null,
  identity: string,
  size: number,
  mtime: number,
  indexBytesRead: number,
  handle: FileHandle,
  isCurrent: () => boolean
): Promise<SearchIndexLoad> {
  const canonical = canonicalSessionFile(file)
  if (base && base.identity === identity && base.sourceSize === size && base.mtime === mtime) {
    return { snapshot: base, sourceBytesRead: 0, indexBytesRead }
  }

  let state: SearchIndexScan
  let readBytes: number
  let indexedFrom: number
  let indexedSize = 0
  let lastPersisted: SearchIndexSnapshot['lastPersisted']
  if (
    base &&
    base.file === canonical &&
    base.identity === identity &&
    base.indexedSize < size &&
    size - base.indexedSize <= MAX_INDEX_FILE_BYTES
  ) {
    state = {
      sessionId: base.sessionId || path.basename(file, '.jsonl'),
      cwd: base.cwd,
      sourceHeaderHash: base.sourceHeaderHash,
      name: base.name,
      preview: base.preview,
      messageIndex: base.messageIndex,
      entries: base.entries.slice()
    }
    indexedFrom = base.indexedFrom
    indexedSize = base.indexedSize
    lastPersisted = base.lastPersisted
    const knownIds = new Set<string>()
    for (const entry of base.entries) if (entry.id) knownIds.add(entry.id)
    await forEachJsonlRecord(
      file,
      size - base.indexedSize,
      base.indexedSize,
      false,
      handle,
      (line, startOff, endOff, terminated) => {
        if (!terminated) return false
        scanIndexRecord(line, state, startOff, endOff, knownIds)
        indexedSize = endOff
      }
    )
    readBytes = size - base.indexedSize
    const windowStart = Math.max(0, size - MAX_INDEX_FILE_BYTES)
    if (windowStart > indexedFrom) {
      state.entries = state.entries.filter((entry) => entry.startOffset >= windowStart)
      indexedFrom = windowStart
    }
  } else {
    const windowStart = size > MAX_INDEX_FILE_BYTES ? size - MAX_INDEX_FILE_BYTES : 0
    indexedFrom = windowStart
    state = {
      sessionId: path.basename(file, '.jsonl'),
      cwd: '',
      preview: '',
      messageIndex: 0,
      entries: []
    }
    await forEachJsonlRecord(
      file,
      // Bound the read by the size this snapshot is recorded against: a file
      // still being written would otherwise index past it, and the sidecar is
      // rejected by its own reader (sourceSize < indexedSize) forever.
      size - windowStart,
      windowStart,
      windowStart > 0,
      handle,
      (line, startOff, endOff, terminated) => {
        if (!terminated) return false
        scanIndexRecord(line, state, startOff, endOff)
        indexedSize = endOff
      }
    )
    // The scan already sees the metadata unless its window starts past the
    // header. Search covers all branches, so no extra branch walk is needed.
    const headBytes = searchIndexHeadReadBytes(size)
    if (headBytes > 0) {
      const head: SearchIndexScan = {
        sessionId: state.sessionId, cwd: '', preview: '', messageIndex: 0, entries: []
      }
      await forEachJsonlRecord(file, headBytes, 0, false, handle, (line, startOff, endOff, terminated) => {
        if (!terminated) return false
        scanIndexRecord(line, head, startOff, endOff)
      })
      state.sessionId = head.sessionId
      state.cwd = head.cwd || state.cwd
      state.sourceHeaderHash = head.sourceHeaderHash
      state.name ??= head.name
      state.preview = head.preview || state.preview
    }
    if (indexedSize === 0) indexedFrom = 0
    readBytes = size - windowStart + headBytes
  }

  const snapshot: SearchIndexSnapshot = {
    version: SEARCH_INDEX_VERSION,
    file: canonical,
    identity,
    ...state,
    indexedSize,
    sourceSize: size,
    indexedFrom,
    mtime,
    lastPersisted
  }
  // A session still being written changes on every keystroke. Rewriting the
  // whole sidecar for a few appended records put megabytes of JSON on the main
  // thread per keypress, and the read side is budgeted while this write was not.
  // The in-memory snapshot stays authoritative; a cold load extends the older
  // sidecar by the delta it is missing.
  const persisted = snapshot.lastPersisted
  const now = Date.now()
  const worthPersisting = !persisted ||
    size - persisted.sourceSize >= SEARCH_INDEX_PERSIST_MIN_BYTES ||
    now - persisted.at >= SEARCH_INDEX_PERSIST_MIN_MS
  if (worthPersisting && await writeSearchIndexFile(indexPath, snapshot, isCurrent)) {
    snapshot.lastPersisted = { at: Date.now(), sourceSize: size }
  }
  return { snapshot, sourceBytesRead: readBytes, indexBytesRead }
}

async function ensureSearchIndex(
  file: string,
  identity: string,
  size: number,
  mtime: number,
  maxWorkBytes: number,
  handle: FileHandle,
  sourceIsCurrent: () => Promise<boolean>
): Promise<SearchIndexLoad> {
  const indexPath = searchIndexPath(file)
  if (!indexPath) return { snapshot: null, sourceBytesRead: 0, indexBytesRead: 0 }
  const inFlightKey = `${indexPath}\0${identity}`
  while (true) {
    const cached = searchIndexCache.get(indexPath)
    if (cached && cached.identity === identity && cached.sourceSize === size && cached.mtime === mtime) {
      searchIndexCache.delete(indexPath)
      searchIndexCache.set(indexPath, cached)
      return { snapshot: cached, sourceBytesRead: 0, indexBytesRead: 0 }
    }

    const pending = inFlightSearchIndexes.get(inFlightKey)
    if (pending) {
      const load = await pending.task
      if (pending.cancellation.cancelled) return { ...load, snapshot: null }
      if (pending.size === size && pending.mtime === mtime) return load
      // A newer file version arrived during the build. Wait for the old writer
      // to finish, then rebuild or extend its snapshot against this version.
      if (inFlightSearchIndexes.get(inFlightKey) === pending) {
        inFlightSearchIndexes.delete(inFlightKey)
      }
      continue
    }

    const cancellation = { cancelled: false }
    const task = (async (): Promise<SearchIndexLoad> => {
      // Deletion may have forgotten the index while the scan still held the
      // file open, before this build was registered for cancellation.
      if (!(await sourceIsCurrent())) return { snapshot: null, sourceBytesRead: 0, indexBytesRead: 0 }
      if (cancellation.cancelled) return { snapshot: null, sourceBytesRead: 0, indexBytesRead: 0 }
      const cachedAppend = cached?.file === canonicalSessionFile(file) &&
        cached.identity === identity &&
        cached.indexedSize < size &&
        size - cached.indexedSize <= MAX_INDEX_FILE_BYTES
        ? cached
        : null
      const stored = cachedAppend ? null : await readSearchIndexFile(indexPath, maxWorkBytes)
      const indexBytesRead = stored?.indexBytesRead ?? 0
      if (cancellation.cancelled || stored?.skipped) {
        return { snapshot: null, sourceBytesRead: 0, indexBytesRead }
      }
      const storedSnapshot = stored?.snapshot?.identity === identity ? stored.snapshot : null
      const candidate = cachedAppend ?? storedSnapshot
      let base: SearchIndexSnapshot | null = null
      let headerBytes = 0
      if (candidate?.sourceHeaderHash) {
        headerBytes = Math.min(size, SEARCH_INDEX_SOURCE_HEADER_BYTES)
        if (headerBytes + indexBytesRead >= maxWorkBytes) {
          return { snapshot: null, sourceBytesRead: 0, indexBytesRead }
        }
        const sourceHeaderHash = await searchIndexSourceHeaderHash(handle, headerBytes)
        if (cancellation.cancelled) return { snapshot: null, sourceBytesRead: headerBytes, indexBytesRead }
        if (sourceHeaderHash === candidate.sourceHeaderHash) base = candidate
      }
      const sourceBytesEstimate = estimatedSearchIndexSourceReadBytes(file, identity, size, mtime, base)
      if (headerBytes + indexBytesRead + sourceBytesEstimate >= maxWorkBytes) {
        return { snapshot: null, sourceBytesRead: headerBytes, indexBytesRead }
      }
      const load = await updateSearchIndex(
        file,
        indexPath,
        base,
        identity,
        size,
        mtime,
        indexBytesRead,
        handle,
        () => !cancellation.cancelled
      )
      return { ...load, sourceBytesRead: load.sourceBytesRead + headerBytes }
    })()
    const build = { size, mtime, task, cancellation }
    inFlightSearchIndexes.set(inFlightKey, build)
    try {
      const load = await task
      if (!cancellation.cancelled && load.snapshot) {
        cacheSearchIndex(indexPath, load.snapshot)
      }
      if (cancellation.cancelled) return { ...load, snapshot: null }
      return load
    } finally {
      if (inFlightSearchIndexes.get(inFlightKey) === build && !cancellation.cancelled) {
        inFlightSearchIndexes.delete(inFlightKey)
      }
    }
  }
}

function estimatedSearchIndexSourceReadBytes(
  file: string,
  identity: string,
  size: number,
  mtime: number,
  base: SearchIndexSnapshot | null
): number {
  if (base && base.identity === identity && base.sourceSize === size && base.mtime === mtime) return 0
  if (
    base &&
    base.file === canonicalSessionFile(file) &&
    base.identity === identity &&
    base.indexedSize < size &&
    size - base.indexedSize <= MAX_INDEX_FILE_BYTES
  ) {
    return size - base.indexedSize
  }
  return Math.min(size, MAX_INDEX_FILE_BYTES) + searchIndexHeadReadBytes(size)
}

/** Extra source bytes for metadata when the index cannot start at the header. */
function searchIndexHeadReadBytes(size: number): number {
  return size > MAX_INDEX_FILE_BYTES ? MAX_META_HEAD_BYTES : 0
}

/** Search a large session through its index; the first call builds it. */
async function searchIndexedSession(
  file: string,
  identity: string,
  mtime: number,
  size: number,
  needle: string,
  needleLower: string,
  needleLength: number,
  remaining: number,
  maxWorkBytes: number,
  handle: FileHandle,
  shouldStop: () => boolean,
  sourceIsCurrent: () => Promise<boolean>
): Promise<{ hits: SessionSearchHit[]; workBytes: number; usedIndex: boolean }> {
  const load = await ensureSearchIndex(file, identity, size, mtime, maxWorkBytes, handle, sourceIsCurrent)
  const loadedBytes = load.sourceBytesRead + load.indexBytesRead
  if (shouldStop()) {
    return { hits: [], workBytes: loadedBytes, usedIndex: Boolean(load.snapshot) }
  }
  if (!load.snapshot) {
    return { hits: [], workBytes: loadedBytes, usedIndex: false }
  }
  if (loadedBytes >= maxWorkBytes) {
    return { hits: [], workBytes: loadedBytes, usedIndex: false }
  }
  const snapshot = load.snapshot
  const matched = await matchSearchIndexSnapshot(
    snapshot,
    file,
    mtime,
    needle,
    needleLower,
    needleLength,
    remaining,
    Math.max(0, maxWorkBytes - loadedBytes),
    shouldStop
  )
  return { hits: matched.hits, workBytes: loadedBytes + matched.scanned, usedIndex: true }
}

/**
 * Match a needle against one snapshot's indexed messages.
 *
 * Split out of `searchIndexedSession` because a snapshot this launch already
 * loaded is answered without opening the conversation at all: the walk's own
 * lstat is the identity the snapshot was checked against, so the open would
 * only re-prove the same path and the same file.
 */
async function matchSearchIndexSnapshot(
  snapshot: SearchIndexSnapshot,
  file: string,
  mtime: number,
  needle: string,
  needleLower: string,
  needleLength: number,
  remaining: number,
  scanBudget: number,
  shouldStop: () => boolean
): Promise<{ hits: SessionSearchHit[]; scanned: number }> {
  const hits: SessionSearchHit[] = []
  const seenSnippets = new Set<string>()
  let scanned = 0
  for (const entry of snapshot.entries) {
    if (shouldStop()) return { hits: [], scanned }
    const remainingScan = scanBudget - scanned
    if (remainingScan <= 0) break
    const entryBytes = Math.min(entry.lower.length, remainingScan)
    const match = await findSearchIndexMatch(entry.lower, needleLower, entryBytes, shouldStop)
    scanned += match.scanned
    if (match.cancelled) return { hits: [], scanned }
    let at = match.at
    if (at !== -1 && entry.lower.length !== entry.text.length) {
      const original = indexOfOriginal(entry.text, needle, needleLower)
      if (original >= 0) at = original
    }
    if (at === -1) {
      if (entryBytes < entry.lower.length || !match.complete) break
      continue
    }
    const snippet = snippetAround(entry.text, at, needleLength)
    if (seenSnippets.has(snippet.snippet)) continue
    seenSnippets.add(snippet.snippet)
    hits.push({
      file,
      sessionId: snapshot.sessionId || path.basename(file, '.jsonl'),
      name: snapshot.name,
      preview: snapshot.preview,
      cwd: snapshot.cwd,
      updatedAt: mtime,
      role: entry.role,
      snippet: snippet.snippet,
      matchStart: snippet.matchStart,
      matchLength: snippet.matchLength,
      messageIndex: entry.index
    })
    // Two rows from one conversation say enough about why it matched.
    if (hits.length >= Math.min(remaining, 2)) break
    if (entryBytes < entry.lower.length) break
  }
  return { hits, scanned }
}

/** Search cached text in bounded chunks so a large conversation cannot block the main process. */
async function findSearchIndexMatch(
  text: string,
  needle: string,
  maxChars: number,
  shouldStop: () => boolean
): Promise<{ at: number; scanned: number; cancelled: boolean; complete: boolean }> {
  const limit = Math.min(text.length, Math.max(0, maxChars))
  const overlap = Math.max(0, needle.length - 1)
  let start = 0
  let scanned = 0
  let searchedTo = 0

  while (start < limit && scanned < maxChars) {
    if (shouldStop()) return { at: -1, scanned, cancelled: true, complete: false }
    const nextCoverage = Math.min(limit, start + Math.min(SEARCH_INDEX_SCAN_CHUNK_CHARS, maxChars - scanned))
    const end = Math.min(limit, nextCoverage + overlap)
    const reachedLimit = end >= limit
    const coveredTo = reachedLimit ? limit : nextCoverage
    const at = text.slice(start, end).indexOf(needle)
    scanned += coveredTo - start
    searchedTo = coveredTo
    if (at !== -1) return { at: start + at, scanned, cancelled: false, complete: true }
    if (reachedLimit) break
    start = coveredTo
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  return {
    at: -1,
    scanned,
    cancelled: shouldStop(),
    complete: searchedTo >= limit
  }
}

function emptyMetrics(): TokenUsageMetrics {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0
  }
}

function emptyPeriod(period: 'today' | 'week' | 'month' | 'allTime'): PeriodUsage {
  return {
    period,
    tokens: emptyMetrics(),
    conversationsCount: 0,
    messageCount: 0
  }
}

interface AggregatedUsageCacheEntry {
  rootsKey: string
  dayKey: string
  metaRevision: number
  invalidationVersion: number
  usageRevision: number
  cachedAt: number
  dirs: DirStatStamp[]
  recentFiles: RecentFileStamp[]
  result: AggregatedUsageStats
}

/** How long a validated Usage page aggregate may be served without re-statting settled files. */
const AGGREGATED_USAGE_CACHE_TTL_MS = 30_000
/** Parallel `lstat` workers for warm usage validation; cold JSONL parses still use `withMetaParseSlot`. */
const MAX_CONCURRENT_USAGE_STAT_WORKERS = 16
let aggregatedUsageCache: AggregatedUsageCacheEntry | null = null
let aggregatedUsageCacheHits = 0
let aggregatedUsageCacheMisses = 0

export function getAggregatedUsageCacheStats(): { hits: number; misses: number; cached: boolean } {
  return {
    hits: aggregatedUsageCacheHits,
    misses: aggregatedUsageCacheMisses,
    cached: aggregatedUsageCache !== null
  }
}

/**
 * Aggregate token usage and conversation records across all sessions on disk
 * for Today, This Week, This Month, and All-Time.
 */
export async function getAggregatedUsage(customRoot?: string): Promise<AggregatedUsageStats> {
  // The index the last launch wrote is what keeps this page from reading the
  // whole library again; it is awaited here so the walk below starts with it.
  await awaitUsageIndex()
  const now = new Date()
  const nowMs = now.getTime()
  const dayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
  const roots = resolveSessionRoots(customRoot)
  const rootsKey = roots.join('\0')

  const cachedAggregate = aggregatedUsageCache
  if (
    cachedAggregate !== null &&
    cachedAggregate.rootsKey === rootsKey &&
    cachedAggregate.dayKey === dayKey &&
    cachedAggregate.metaRevision === sessionMetaRevision &&
    cachedAggregate.invalidationVersion === sessionInvalidationVersion &&
    cachedAggregate.usageRevision === usageIndexRevision &&
    nowMs - cachedAggregate.cachedAt < AGGREGATED_USAGE_CACHE_TTL_MS
  ) {
    const [dirsOk, recentOk] = await Promise.all([
      areDirStampsCurrent(cachedAggregate.dirs),
      areRecentFilesCurrent(cachedAggregate.recentFiles)
    ])
    if (
      dirsOk &&
      recentOk &&
      cachedAggregate.invalidationVersion === sessionInvalidationVersion
    ) {
      aggregatedUsageCacheHits += 1
      return { ...cachedAggregate.result, updatedAt: Date.now() }
    }
  }
  aggregatedUsageCacheMisses += 1
  const startMetaRev = sessionMetaRevision
  const startInvalidationVer = sessionInvalidationVersion
  const walkDirs: DirStatStamp[] = []
  const walkRecentFiles: RecentFileStamp[] = []
  let hasRacyDir = false
  let hasLinks = false
  let hadMissingRoot = false

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const day = now.getDay()
  const diffToMonday = day === 0 ? 6 : day - 1
  const startOfWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() - diffToMonday).getTime()
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime()

  const today = emptyPeriod('today')
  const week = emptyPeriod('week')
  const month = emptyPeriod('month')
  const allTime = emptyPeriod('allTime')

  const activeInToday = new Set<string>()
  const activeInWeek = new Set<string>()
  const activeInMonth = new Set<string>()
  const activeInAllTime = new Set<string>()

  const modelStats = new Map<string, ModelUsageStat>()

  const createDailyBuckets = (count: number) => {
    const buckets = new Map<
      string,
      {
        totalTokens: number
        input: number
        output: number
        cacheRead: number
        cacheWrite: number
        unknownCacheInput?: number
        cost: number
        conversations: Set<string>
        messageCount: number
      }
    >()
    for (let i = count - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      buckets.set(key, {
        totalTokens: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        conversations: new Set(),
        messageCount: 0
      })
    }
    return buckets
  }
  const recentDaysMap = createDailyBuckets(7)
  const heatmapDaysMap = createDailyBuckets(365)
  const toDailyStats = (days: typeof recentDaysMap): DailyUsageStat[] =>
    Array.from(days.entries()).map(([date, d]) => ({
      date,
      totalTokens: d.totalTokens,
      conversationsCount: d.conversations.size,
      messageCount: d.messageCount,
      input: d.input,
      output: d.output,
      ...(d.unknownCacheInput ? { unknownCacheInput: d.unknownCacheInput } : {}),
      cacheRead: d.cacheRead,
      cacheWrite: d.cacheWrite,
      cost: d.cost
    }))

  const recordActivity = (sessionId: string, ts: number) => {
    if (ts >= startOfToday) activeInToday.add(sessionId)
    if (ts >= startOfWeek) activeInWeek.add(sessionId)
    if (ts >= startOfMonth) activeInMonth.add(sessionId)
  }

  type UsageMetric = CachedFileUsage['metrics'][number]
  const recordMetric = (sessionId: string, m: UsageMetric, includeUsage = true) => {
    const unknown = unknownCacheInput(m.model, m)
    const addMetrics = (target: PeriodUsage) => {
      if (unknown) target.tokens.unknownCacheInput = (target.tokens.unknownCacheInput ?? 0) + unknown
      target.tokens.input += m.input
      target.tokens.output += m.output
      target.tokens.cacheRead += m.cacheRead
      target.tokens.cacheWrite += m.cacheWrite
      target.tokens.totalTokens += m.total
      target.tokens.cost += m.cost
      target.messageCount += m.messageCount
    }

    if (includeUsage) {
      addMetrics(allTime)
      if (m.ts >= startOfMonth) addMetrics(month)
      if (m.ts >= startOfWeek) addMetrics(week)
      if (m.ts >= startOfToday) addMetrics(today)

      const modelName = m.model
      const existingModel = modelStats.get(modelName) || {
        model: modelName,
        totalTokens: 0,
        input: 0,
        output: 0,
        messageCount: 0,
        cost: 0
      }
      existingModel.totalTokens += m.total
      existingModel.input += m.input
      existingModel.output += m.output
      existingModel.messageCount += m.messageCount
      existingModel.cost += m.cost
      modelStats.set(modelName, existingModel)
    }

    if (m.ts > 0) {
      const d = new Date(m.ts)
      const dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      for (const days of [recentDaysMap, heatmapDaysMap]) {
        const dayBucket = days.get(dateKey)
        if (dayBucket) {
          dayBucket.conversations.add(sessionId)
          if (!includeUsage) continue
          dayBucket.totalTokens += m.total
          dayBucket.input += m.input
          dayBucket.output += m.output
          if (unknown) dayBucket.unknownCacheInput = (dayBucket.unknownCacheInput ?? 0) + unknown
          dayBucket.cacheRead += m.cacheRead
          dayBucket.cacheWrite += m.cacheWrite
          dayBucket.cost += m.cost
          dayBucket.messageCount += m.messageCount
        }
      }
    }
  }

  // Forks and files copied between session roots can share billing entries.
  // Defer collisions until the session IDs and fork links are known so an
  // unrelated session with the same record still counts its own usage.
  const usageParents = new Map<string, string>()
  const usageSessionIds = new Map<string, string>()
  const firstUsageSource = new Map<string, string>()
  const repeatedUsage: Array<{ entryKey: string; fileKey: string; sessionId: string; metric: UsageMetric }> = []
  const collectMetric = (fileKey: string, sessionId: string, metric: UsageMetric) => {
    const { entryKey } = metric
    if (entryKey) {
      if (firstUsageSource.has(entryKey)) {
        repeatedUsage.push({ entryKey, fileKey, sessionId, metric })
        return
      }
      firstUsageSource.set(entryKey, fileKey)
    }
    recordMetric(sessionId, metric)
  }

  const applyUsageData = (fileKey: string, data: CachedFileUsage) => {
    if (data.parentSessionKey) usageParents.set(fileKey, data.parentSessionKey)
    usageSessionIds.set(fileKey, data.sessionId)
    activeInAllTime.add(data.sessionId)
    for (const ts of data.timestamps) recordActivity(data.sessionId, ts)
    for (const metric of data.metrics) collectMetric(fileKey, data.sessionId, metric)
  }

  const seenUsageFiles = new Set<string>()
  /** Every key this walk produced or opened, so an index entry for a file that is gone is dropped. */
  const visitedUsageKeys = new Set<string>()
  /** The roots this walk actually read; an index entry outside them is not pruned. */
  const walkedRootPrefixes: string[] = []
  const usageTasks: Array<{
    fullPath: string
    root: string
    realRoot: string
    dirVerified: boolean
    key: string
  }> = []

  for (const root of roots) {
    let realRoot: string
    try {
      const rootStat = await stat(root, { bigint: true })
      if (!rootStat.isDirectory()) {
        hadMissingRoot = true
        continue
      }
      const rootStamp: DirStatStamp = {
        path: root,
        mtimeNs: rootStat.mtimeNs,
        ctimeNs: rootStat.ctimeNs,
        ino: rootStat.ino
      }
      walkDirs.push(rootStamp)
      if (isDirStampRacy(rootStamp, nowMs)) hasRacyDir = true
      realRoot = await realpath(root)
    } catch {
      hadMissingRoot = true
      continue
    }
    const canonicalRoot = canonicalKnownPath(realRoot)
    walkedRootPrefixes.push(`${canonicalRoot}/`)

    let workspaceDirs: string[] = []
    let directFiles: Array<{ name: string; link: boolean }>
    try {
      const entries = await readdir(root, { withFileTypes: true })
      if (entries.some((entry) => entry.isSymbolicLink())) hasLinks = true
      workspaceDirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
      directFiles = entries
        .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.jsonl'))
        .map((entry) => ({ name: entry.name, link: entry.isSymbolicLink() }))
    } catch {
      hasRacyDir = true
      workspaceDirs = []
      directFiles = []
    }

    /**
     * Queue one conversation.
     *
     * The folder was already resolved and checked below the root, so the key is
     * built from the folder's cached canonical form plus the child name — the
     * same spelling `canonicalSessionFile` would produce, without per-file
     * `lstat`/`realpath` or path re-normalization. A link falls back to the
     * full resolving gate.
     */
    const pushUsageFile = (
      dirPath: string,
      canonicalDir: string | undefined,
      file: string,
      dirVerified: boolean,
      link = false
    ) => {
      if (!file.endsWith('.jsonl')) return
      const fullPath = path.join(dirPath, file)
      const verifiedFile = dirVerified && !link
      const key =
        verifiedFile && canonicalDir !== undefined
          ? canonicalChildPath(canonicalDir, file)
          : canonicalSessionFile(fullPath)
      if (seenUsageFiles.has(key)) return
      seenUsageFiles.add(key)
      visitedUsageKeys.add(key)
      usageTasks.push({
        fullPath,
        root,
        realRoot,
        dirVerified: verifiedFile,
        key
      })
    }

    const queueDirEntries = (
      dirPath: string,
      canonicalDir: string | undefined,
      entries: readonly { name: string; isFile(): boolean; isSymbolicLink(): boolean }[],
      dirVerified: boolean
    ) => {
      const regulars: string[] = []
      const links: string[] = []
      for (const entry of entries) {
        if (!entry.name.endsWith('.jsonl')) continue
        if (entry.isSymbolicLink()) {
          hasLinks = true
          links.push(entry.name)
        } else if (entry.isFile()) {
          regulars.push(entry.name)
        }
      }
      for (const name of regulars) pushUsageFile(dirPath, canonicalDir, name, dirVerified, false)
      for (const name of links) pushUsageFile(dirPath, canonicalDir, name, false, true)
    }

    const orderedDirect = directFiles.some((entry) => entry.link)
      ? [...directFiles.filter((entry) => !entry.link), ...directFiles.filter((entry) => entry.link)]
      : directFiles
    for (const file of orderedDirect) pushUsageFile(root, canonicalRoot, file.name, true, file.link)

    let nextWorkspaceDir = 0
    const dirWorker = async () => {
      while (nextWorkspaceDir < workspaceDirs.length) {
        const dir = workspaceDirs[nextWorkspaceDir++]!
        const dirPath = path.join(root, dir)
        // `workspaceDirs` came from `root`'s `readdir({ withFileTypes: true })`
        // with `entry.isDirectory()` (which is false for symlinks), so `dirPath`
        // is already proven to be a real directory directly below `realRoot`.
        const dirReal = path.join(realRoot, dir)
        let dirEntries: Dirent[]
        try {
          const stamp = await statDirStamp(dirPath)
          if (stamp) {
            walkDirs.push(stamp)
            if (isDirStampRacy(stamp, nowMs)) hasRacyDir = true
          } else {
            hasRacyDir = true
          }
          dirEntries = await readdir(dirPath, { withFileTypes: true })
        } catch {
          hasRacyDir = true
          continue
        }
        if (dir === SIDE_CHAT_DIR_NAME) {
          for (const subEntry of dirEntries) {
            const subPath = path.join(dirPath, subEntry.name)
            try {
              if (subEntry.isDirectory()) {
                const subStamp = await statDirStamp(subPath)
                if (subStamp) {
                  walkDirs.push(subStamp)
                  if (isDirStampRacy(subStamp, nowMs)) hasRacyDir = true
                } else {
                  hasRacyDir = true
                }
                const subReal = path.join(dirReal, subEntry.name)
                const subCanonical = canonicalKnownPath(subReal)
                const subEntries = await readdir(subPath, { withFileTypes: true })
                queueDirEntries(subPath, subCanonical, subEntries, true)
              } else if (subEntry.isSymbolicLink()) {
                hasLinks = true
                const [subEntries, subReal] = await Promise.all([
                  readdir(subPath, { withFileTypes: true }),
                  realpath(subPath)
                ])
                const subVerified = isBelowDirectory(realRoot, subReal)
                const subCanonical = subVerified ? canonicalKnownPath(subReal) : undefined
                queueDirEntries(subPath, subCanonical, subEntries, subVerified)
              }
            } catch {
              hasRacyDir = true
              continue
            }
          }
          continue
        }
        const canonicalDir = canonicalKnownPath(dirReal)
        queueDirEntries(dirPath, canonicalDir, dirEntries, true)
      }
    }
    const dirWorkers = Math.min(MAX_CONCURRENT_WORKSPACE_DIRECTORIES, workspaceDirs.length)
    await Promise.all(Array.from({ length: dirWorkers }, () => dirWorker()))
  }

  const hasUnescapedUsageKeyBuf = (buf: Buffer): boolean => {
    let pos = 0
    while (pos < buf.length) {
      const idx = buf.indexOf(BUF_USAGE_KEY, pos)
      if (idx === -1) return false
      if (idx === 0 || buf[idx - 1] !== 0x5c) {
        let after = idx + BUF_USAGE_KEY.length
        while (after < buf.length && (buf[after] === 0x20 || buf[after] === 0x09)) after += 1
        if (after < buf.length && buf[after] === 0x3a) return true
      }
      pos = idx + BUF_USAGE_KEY.length
    }
    return false
  }

  const tryExtractMessageTimestampFastBuf = (buf: Buffer): number | undefined => {
    let end = buf.length - 1
    while (end >= 0 && (buf[end] === 0x20 || buf[end] === 0x09 || buf[end] === 0x0d)) end -= 1
    if (end < 1 || buf[end] !== 0x7d) return undefined
    const head = buf.subarray(0, Math.min(buf.length, 1024)).toString('utf8')
    if (!/^\s*\{/.test(head)) return undefined
    const messageIdx = head.search(/"message"\s*:\s*\{/)
    if (messageIdx < 0) return undefined
    const prefix = head.slice(0, messageIdx)
    if (!/"type"\s*:\s*"message"/.test(prefix)) return undefined

    const entryTsMatch = prefix.match(/"timestamp"\s*:\s*"([^"]+)"/)
    if (entryTsMatch) {
      const parsed = Date.parse(entryTsMatch[1]!)
      if (parsed > 0) return parsed
    }

    const tail = buf.subarray(Math.max(0, buf.length - 512)).toString('utf8')
    const msgNumTs = tail.match(/"timestamp"\s*:\s*(\d+)\s*\}\s*\}\s*$/)
    if (msgNumTs) {
      const parsed = Number(msgNumTs[1])
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
    return undefined
  }

  const tryParseAssistantUsageFastBuf = (
    buf: Buffer,
    terminated: boolean
  ): {
    type: 'message'
    id: string
    timestamp: string
    message: {
      role: 'assistant'
      timestamp?: string | number
      model?: string
      responseModel?: string
      usage?: RecordedUsage
    }
  } | null => {
    if (!terminated || buf.length <= 512 || !endsWithDoubleBrace(buf)) return null
    const head = buf.subarray(0, Math.min(buf.length, 384)).toString('utf8')
    const match = FAST_META_MESSAGE_PREFIX.exec(head)
    if (!match || match[4] !== 'assistant') return null
    const tailStart = Math.max(0, buf.length - 4096)
    const tail = buf.subarray(tailStart).toString('utf8').trimEnd()
    if (!tail.endsWith('}}')) return null
    let anchor = tail.lastIndexOf('],"api":"')
    if (anchor === -1) anchor = tail.lastIndexOf('],"provider":"')
    if (anchor === -1) anchor = tail.lastIndexOf('],"model":"')
    if (anchor === -1) anchor = tail.lastIndexOf('],"usage":{')
    if (anchor === -1) return null
    const msgJson = '{"role":"assistant",' + tail.slice(anchor + 2, tail.length - 1)
    try {
      const parsedMsg = JSON.parse(msgJson) as {
        role?: string
        timestamp?: string | number
        model?: string
        responseModel?: string
        usage?: RecordedUsage
      }
      if (!parsedMsg || typeof parsedMsg !== 'object') return null
      return {
        type: 'message',
        id: match[1]!,
        timestamp: match[3]!,
        message: {
          role: 'assistant',
          timestamp: parsedMsg.timestamp,
          model: parsedMsg.model,
          responseModel: parsedMsg.responseModel,
          usage: parsedMsg.usage
        }
      }
    } catch {
      return null
    }
  }

  const tryExtractMessageTimestampFast = (raw: string): number | undefined => {
    const head = raw.slice(0, 1024)
    if (!/^\s*\{/.test(head)) return undefined
    if (!raw.trimEnd().endsWith('}')) return undefined
    const messageIdx = head.search(/"message"\s*:\s*\{/)
    if (messageIdx < 0) return undefined
    const prefix = head.slice(0, messageIdx)
    if (!/"type"\s*:\s*"message"/.test(prefix)) return undefined

    const entryTsMatch = prefix.match(/"timestamp"\s*:\s*"([^"]+)"/)
    if (entryTsMatch) {
      const parsed = Date.parse(entryTsMatch[1]!)
      if (parsed > 0) return parsed
    }

    const tail = raw.slice(-512)
    const msgNumTs = tail.match(/"timestamp"\s*:\s*(\d+)\s*\}\s*\}\s*$/)
    if (msgNumTs) {
      const parsed = Number(msgNumTs[1])
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
    const msgStrTs = tail.match(/"timestamp"\s*:\s*"([^"]+)"\s*\}\s*\}\s*$/)
    if (msgStrTs) {
      const parsed = Date.parse(msgStrTs[1]!)
      if (parsed > 0) return parsed
    }
    return undefined
  }

  let nextTask = 0
  const usageWorker = async () => {
    while (nextTask < usageTasks.length) {
      const task = usageTasks[nextTask++]!
      const { fullPath, root, realRoot, dirVerified, key } = task

      // The reading this run kept, or the one the last launch left: either is
      // admitted only when one `lstat` still matches the identity, mtime and
      // size it was taken from.
      const cached = usageCache.get(key) ?? persistedUsage(key)
      if (cached) {
        const fastStats = await statCachedSessionFile(fullPath, root, dirVerified)
        if (
          fastStats &&
          cached.identity === fileIdentity(fastStats) &&
          cached.mtime === fastStats.mtimeMs &&
          cached.size === fastStats.size
        ) {
          if (usageCache.has(key)) {
            usageCache.delete(key)
            usageCache.set(key, cached)
          }
          if (dirVerified && nowMs - fastStats.mtimeMs < RECENT_FILE_RECHECK_WINDOW_MS) {
            walkRecentFiles.push({
              file: fullPath,
              root,
              dirVerified: true,
              identity: cached.identity,
              mtime: fastStats.mtimeMs,
              size: fastStats.size
            })
          }
          applyUsageData(key, cached)
          continue
        }
      }

      // The walk proved the folder it read, so a regular file inside it takes
      // the same fast gate the listing uses; a link still goes through the
      // full one. Bound cold file opens/parses to `withMetaParseSlot` while
      // letting warm `lstat` checks run at full `MAX_CONCURRENT_USAGE_STAT_WORKERS`.
      await withMetaParseSlot(async () => {
        const opened = dirVerified
          ? await openVerifiedSessionFile(fullPath, root, realRoot)
          : await openSessionFile(fullPath, root, false, realRoot)
        if (!opened) return
        // The walk's own key is the canonical one for a regular file it
        // enumerated; only a link has to be resolved to name its target.
        const linked = 'linked' in opened && opened.linked === true
        if (linked) hasLinks = true
        const targetKey = dirVerified && !linked ? key : canonicalSessionFile(opened.target)
        visitedUsageKeys.add(targetKey)
        if (targetKey !== key) usageParents.set(key, targetKey)
        if (targetKey !== key && seenUsageFiles.has(targetKey)) {
          await opened.handle.close().catch(() => {})
          return
        }
        seenUsageFiles.add(targetKey)

        let usageData = usageCache.get(targetKey) ?? (targetKey === key ? cached : undefined)
        try {
          const s = await opened.handle.stat()
          if (!s.isFile()) {
            deleteCachedUsage(targetKey)
            return
          }

          const identity = fileIdentity(s)
          if (dirVerified && !linked && nowMs - s.mtimeMs < RECENT_FILE_RECHECK_WINDOW_MS) {
            walkRecentFiles.push({
              file: fullPath,
              root,
              dirVerified: true,
              identity,
              mtime: s.mtimeMs,
              size: s.size
            })
          }
          const cacheable = s.size <= MAX_USAGE_CACHE_SOURCE_BYTES
          if (
            cacheable &&
            usageData?.identity === identity &&
            usageData.mtime === s.mtimeMs &&
            usageData.size === s.size
          ) {
            usageCache.delete(targetKey)
            usageCache.set(targetKey, usageData)
          } else {
            deleteCachedUsage(targetKey)
            usageData = undefined
            // Collected for any size of file, because the reading is what is
            // kept — but bounded, so a pathological conversation cannot turn one
            // entry into the whole index. Past a cap the rest is aggregated in
            // place and the file is simply not kept.
            const timestamps: number[] = []
            const metrics: CachedFileUsage['metrics'] = []
            let complete = true
            const collectTimestamp = (timestamp: number) => {
              if (timestamps.length < MAX_USAGE_INDEX_TIMESTAMPS_PER_FILE) timestamps.push(timestamp)
              else {
                complete = false
                recordActivity(sessionId, timestamp)
              }
            }
            const collectUsageMetric = (metric: UsageMetric) => {
              if (metrics.length < MAX_USAGE_INDEX_METRICS_PER_FILE) metrics.push(metric)
              else {
                complete = false
                collectMetric(targetKey, sessionId, metric)
              }
            }
            let scannedLines = 0
            let parentSessionKey: string | undefined
            let sessionId = `file:${targetKey}`

            await forEachJsonlBuffer(opened.target, s.size, 0, false, opened.handle, (lineBuf, recordStart, _recordEnd, terminated) => {
              scannedLines += 1
              if (lineBuf.length === 0) return
              const mayBeSessionHeader = scannedLines === 1 && lineBuf.length <= MAX_META_HEAD_BYTES
              let fastRecord: {
                type?: string
                id?: string
                parentSession?: string
                timestamp?: string
                usage?: RecordedUsage
                model?: string
                message?: {
                  role?: string
                  timestamp?: string | number
                  model?: string
                  responseModel?: string
                  usage?: RecordedUsage
                }
              } | null = null
              if (!mayBeSessionHeader) {
                const mayBeMessage = lineBuf.indexOf(BUF_MESSAGE_KEY) !== -1
                const hasUsageBytes = lineBuf.indexOf(BUF_USAGE_KEY) !== -1
                if (!mayBeMessage && !hasUsageBytes) return
                const hasRealUsage = hasUsageBytes && hasUnescapedUsageKeyBuf(lineBuf)
                if (!mayBeMessage && !hasRealUsage) return
                if (mayBeMessage && lineBuf.length > 512 && !hasRealUsage && terminated) {
                  const fastTs = tryExtractMessageTimestampFastBuf(lineBuf)
                  if (fastTs !== undefined) {
                    collectTimestamp(fastTs)
                    return
                  }
                }
                if (mayBeMessage && hasRealUsage) {
                  fastRecord = tryParseAssistantUsageFastBuf(lineBuf, terminated)
                }
              }
              try {
                let record = fastRecord
                if (!record) {
                  const decoded = lineBuf.toString('utf8')
                  const raw = recordStart === 0 && decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded
                  if (!mayBeSessionHeader && raw.length > 2048 && !raw.includes('"usage"')) {
                    const fastTs = tryExtractMessageTimestampFast(raw)
                    if (fastTs !== undefined) {
                      collectTimestamp(fastTs)
                      return
                    }
                  }
                  record = JSON.parse(mayBeSessionHeader ? raw.trim() : raw) as NonNullable<typeof fastRecord>
                }

                if (mayBeSessionHeader && record.type === 'session') {
                  if (typeof record.id === 'string' && record.id) sessionId = `session:${record.id}`
                  const parent = record.parentSession
                  if (typeof parent === 'string' && path.isAbsolute(parent) && path.extname(parent).toLowerCase() === '.jsonl') {
                    // A parent path is only a comparison key, even if it is no
                    // longer present in the configured session folders.
                    parentSessionKey = canonicalSessionFile(parent)
                    usageParents.set(targetKey, parentSessionKey)
                  }
                  return
                }

                // Pi also reports usage for tools and summaries, and can write
                // standalone records for background work such as cache warming.
                const msg = record.type === 'message' ? record.message : undefined
                const isAssistant = msg?.role === 'assistant'
                const isSummary = record.type === 'compaction' || record.type === 'branch_summary'
                const u = record.type === 'usage' || isSummary
                  ? record.usage
                  : isAssistant || msg?.role === 'toolResult' ? msg?.usage : undefined
                if (!msg && !u) return
                const ts =
                  Date.parse(record.timestamp ?? '') ||
                  (typeof msg?.timestamp === 'number'
                    ? msg.timestamp
                    : Date.parse(String(msg?.timestamp ?? ''))) ||
                  0

                if (ts > 0) collectTimestamp(ts)

                if (u && typeof u === 'object' && !Array.isArray(u)) {
                  // A truncated or hand-edited record can carry a negative, a
                  // fraction or Infinity; one such value used to poison every
                  // total on the Usage page (and stays cached per file).
                  const amount = (value: unknown): number =>
                    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
                  const input = amount(u.input)
                  const output = amount(u.output)
                  const cacheRead = amount(u.cacheRead)
                  const cacheWrite = amount(u.cacheWrite)
                  const reportedTotal = amount(u.totalTokens)
                  const total = reportedTotal > 0 ? reportedTotal : input + output + cacheRead + cacheWrite
                  const cost =
                    typeof u.cost === 'number'
                      ? amount(u.cost)
                      : amount(u.cost?.total)
                  const recordedModel = isAssistant
                    ? msg.responseModel ?? msg.model
                    : record.type === 'usage' ? record.model : 'Tools/summaries'
                  const model = typeof recordedModel === 'string' && recordedModel ? recordedModel : 'Unknown'
                  const entryKey = typeof record.id === 'string' && record.id && ts > 0
                    ? JSON.stringify([record.id, ts, record.type, msg?.role, model, input, output, cacheRead, cacheWrite, total, cost])
                    : undefined

                  collectUsageMetric({
                    entryKey,
                    ts,
                    model,
                    input,
                    output,
                    cacheRead,
                    cacheWrite,
                    total,
                    cost,
                    messageCount: isAssistant ? 1 : 0
                  })
                }
              } catch {
                // ignore malformed line
              }
            })

            if (complete) {
              const reading: CachedFileUsage = {
                identity,
                mtime: s.mtimeMs,
                size: s.size,
                sessionId,
                ...(parentSessionKey ? { parentSessionKey } : {}),
                timestamps,
                metrics
              }
              if (cacheable) cacheUsage(targetKey, reading)
              rememberPersistedUsage(targetKey, reading)
              usageData = reading
            } else {
              // The reading is incomplete, so it must not be kept: what the cap
              // cut off was aggregated as it was read.
              for (const timestamp of timestamps) recordActivity(sessionId, timestamp)
              for (const metric of metrics) collectMetric(targetKey, sessionId, metric)
              usageSessionIds.set(targetKey, sessionId)
              activeInAllTime.add(sessionId)
            }
          }
        } catch {
          return
        } finally {
          await opened.handle.close().catch(() => {})
        }

        if (usageData) applyUsageData(targetKey, usageData)
      })
    }
  }
  const usageWorkers = Math.min(MAX_CONCURRENT_USAGE_STAT_WORKERS, usageTasks.length)
  await Promise.all(Array.from({ length: usageWorkers }, () => usageWorker()))

  // The walk read every conversation under the roots it resolved, so an index
  // entry for one that is gone (or unreadable) is dropped instead of being
  // carried into a launch that will never ask for it.
  for (const key of [...usageIndex.keys()]) {
    if (visitedUsageKeys.has(key)) continue
    if (walkedRootPrefixes.some((prefix) => key.startsWith(prefix))) deletePersistedUsage(key)
  }
  scheduleUsageIndexSave()

  if (repeatedUsage.length) {
    const representatives = new Map<string, string>()
    const familyOf = (key: string): string => {
      let parent = representatives.get(key)
      while (parent) {
        const ancestor = representatives.get(parent)
        if (ancestor) representatives.set(key, ancestor)
        key = parent
        parent = ancestor
      }
      return key
    }
    const joinFamilies = (file: string, parent: string) => {
      const fileFamily = familyOf(file)
      const parentFamily = familyOf(parent)
      if (fileFamily !== parentFamily) representatives.set(fileFamily, parentFamily)
    }
    for (const [file, parent] of usageParents) joinFamilies(file, parent)
    for (const [file, id] of usageSessionIds) joinFamilies(file, id)
    const countedFamilies = new Map<string, Set<string>>()
    for (const { entryKey, fileKey, sessionId, metric } of repeatedUsage) {
      let counted = countedFamilies.get(entryKey)
      if (!counted) {
        counted = new Set([familyOf(firstUsageSource.get(entryKey)!)])
        countedFamilies.set(entryKey, counted)
      }
      const family = familyOf(fileKey)
      recordMetric(sessionId, metric, !counted.has(family))
      counted.add(family)
    }
  }

  today.conversationsCount = activeInToday.size
  week.conversationsCount = activeInWeek.size
  month.conversationsCount = activeInMonth.size
  allTime.conversationsCount = activeInAllTime.size

  const byModel = Array.from(modelStats.values()).sort((a, b) => b.totalTokens - a.totalTokens)
  const result: AggregatedUsageStats = {
    today,
    week,
    month,
    allTime,
    byModel,
    recentDays: toDailyStats(recentDaysMap),
    heatmapDays: toDailyStats(heatmapDaysMap),
    updatedAt: Date.now()
  }
  if (
    !hasRacyDir &&
    !hasLinks &&
    !hadMissingRoot &&
    sessionMetaRevision === startMetaRev &&
    sessionInvalidationVersion === startInvalidationVer
  ) {
    aggregatedUsageCache = {
      rootsKey,
      dayKey,
      metaRevision: startMetaRev,
      invalidationVersion: startInvalidationVer,
      usageRevision: usageIndexRevision,
      cachedAt: Date.now(),
      dirs: walkDirs,
      recentFiles: walkRecentFiles,
      result
    }
  }
  return result
}

/**
 * Recover Side Chat `.jsonl` files bound to `parentSessionKey` by scanning
 * `pi-desktop-side-chat` custom entries inside `_side-chats/<workspaceDir>/`.
 * Used as a zero-token self-healing fallback if `<userData>/side-chats.json`
 * was removed externally.
 */
export async function findSideChatFilesForParent(
  parentSessionKey: string,
  cwd: string,
  sessionRoots: readonly string[] = resolveSessionRoots(),
  parentSessionId?: string
): Promise<string[]> {
  if (!parentSessionKey || parentSessionKey.startsWith('draft:')) return []
  const canonParent = canonicalSessionFile(parentSessionKey)
  const matches: Array<{ file: string; mtimeMs: number }> = []
  const seen = new Set<string>()
  const encodedDir = cwd ? encodeWorkspaceDir(cwd) : ''

  for (const root of sessionRoots) {
    let realRoot: string
    try {
      const rootStat = await stat(root)
      if (!rootStat.isDirectory()) continue
      realRoot = await realpath(root)
    } catch {
      continue
    }
    const sideBase = path.join(root, SIDE_CHAT_DIR_NAME)
    let candidateDirs: string[] = []
    if (encodedDir) {
      candidateDirs.push(path.join(sideBase, encodedDir))
      const driveMatch = cwd.match(/^([a-zA-Z]):[\\/]/)
      if (driveMatch) {
        const drive = driveMatch[1]!
        const flipped = (drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()) + cwd.slice(1)
        candidateDirs.push(path.join(sideBase, encodeWorkspaceDir(flipped)))
      }
    } else {
      try {
        const subEntries = await readdir(sideBase, { withFileTypes: true })
        candidateDirs = subEntries.filter((e) => e.isDirectory()).map((e) => path.join(sideBase, e.name))
      } catch {
        continue
      }
    }

    for (const dir of candidateDirs) {
      let names: string[]
      try {
        names = await readdir(dir)
      } catch {
        continue
      }
      for (const name of names) {
        if (!name.endsWith('.jsonl')) continue
        const candidatePath = path.join(dir, name)
        const opened = await openSessionFile(candidatePath, root, false, realRoot)
        if (!opened) continue
        try {
          const canonSide = canonicalSessionFile(opened.target)
          if (seen.has(canonSide)) continue
          const fileStats = await opened.handle.stat()
          let matched = false
          let linesChecked = 0
          for await (const rawLine of readJsonlLines(opened.target, MAX_META_HEAD_BYTES, 0, false, opened.handle)) {
            linesChecked += 1
            if (linesChecked > 64) break
            if (!rawLine.includes(SIDE_CHAT_META_ENTRY_TYPE)) continue
            try {
              const parsed = JSON.parse(rawLine) as {
                type?: unknown
                customType?: unknown
                data?: { parentSessionKey?: unknown; parentSessionId?: unknown }
              }
              if (parsed.type !== 'custom' || parsed.customType !== SIDE_CHAT_META_ENTRY_TYPE || !parsed.data) {
                continue
              }
              const entryParentKey =
                typeof parsed.data.parentSessionKey === 'string' ? parsed.data.parentSessionKey : ''
              const entryParentId =
                typeof parsed.data.parentSessionId === 'string' ? parsed.data.parentSessionId : ''
              if (
                (entryParentKey && canonicalSessionFile(entryParentKey) === canonParent) ||
                (parentSessionId && entryParentId && entryParentId === parentSessionId)
              ) {
                matched = true
                break
              }
            } catch {
              /* ignore malformed line */
            }
          }
          if (matched) {
            seen.add(canonSide)
            matches.push({ file: opened.target, mtimeMs: fileStats.mtimeMs })
          }
        } finally {
          await opened.handle.close().catch(() => {})
        }
      }
    }
  }

  matches.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return matches.map((m) => m.file)
}
