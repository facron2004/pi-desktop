import {
  isCumulativeTimingField,
  SESSION_TIMING_FIELDS,
  SESSION_TIMING_STORAGE_PREFIX,
  type SessionTimingBatch,
  type SessionTimingReadResult,
  type SessionTimingRecord,
  type SessionTimingSample
} from '@shared/session-timing'

export type { SessionTimingRecord } from '@shared/session-timing'

const STORAGE_PREFIX = SESSION_TIMING_STORAGE_PREFIX
const MODEL_TIMING_VERSION = 10
const SOFT_JOURNAL_COMPACT_SAMPLES = 64
const MAX_JOURNAL_SAMPLES = 128
/** Maximum persisted session-timing records retained in localStorage before sweeping old entries. */
export const MAX_STORED_TIMING_SESSIONS = 100
const STORAGE_SWEEP_THRESHOLD = 180
const SAMPLE_MARKER = ':sample:'
const JOURNAL_MARKER = ':journal:'
const TIMING_FIELDS = SESSION_TIMING_FIELDS
type TimingField = typeof TIMING_FIELDS[number]
/** The debounce for renderer→main sample mirroring; a turn records a handful. */
const MIRROR_DELAY_MS = 120

interface MemoryTimingEntry {
  record: SessionTimingRecord
  version: number
  journalCount: number
}

/**
 * Parsed records, kept in memory per Storage host for the conversations the
 * reader moves between.
 *
 * The usage line reads this record while the transcript streams, so a
 * `localStorage.getItem` and `JSON.parse` on every animation frame would be
 * repeated work for a value that only changes when a sample is recorded.
 */
const MEMORY_LIMIT = 40
const memoryByStorage = new WeakMap<Storage, Map<string, MemoryTimingEntry>>()

/**
 * One prompt's samples, summed across the runs that answered it.
 *
 * A Goal Mode turn spans several runs, and each settle records its own window
 * under the prompt (`user:<ordinal>:<timestamp>:<runId>`), so a lookup has to
 * add them rather than return the first. The timestamp map answers the one
 * case an ordinal cannot: a bounded transcript read from the middle of a long
 * session renumbers the prompts it can see.
 */
interface TurnTimingIndex {
  /** Summed duration per `<ordinal>:<timestamp>` turn. */
  byTurn: Map<string, number>
  /** Summed duration per timestamp when one turn owns it; null when several do. */
  byTimestamp: Map<string, number | null>
}
const userTimingIndexes = new WeakMap<Record<string, number>, TurnTimingIndex>()
const roundTimingIndexes = new WeakMap<Record<string, number>, TurnTimingIndex>()

/** One run's generation reading: its decode window and the tokens it produced. */
export interface GenerationRunSample {
  /** The run-keyed id's suffix; '' for an entry written before run ids existed. */
  runId: string
  windowMs?: number
  outputTokens?: number
}

interface GenerationBucket {
  windowMs?: number
  outputTokens?: number
}

interface GenerationIndex {
  outputs: Record<string, number>
  /** `<ordinal>:<timestamp>` → run suffix → its sample. */
  byTurn: Map<string, Map<string, GenerationBucket>>
  /** A timestamp owned by one turn, or null when several turns share it. */
  turnByTimestamp: Map<string, string | null>
}

/**
 * The generation journal read as per-run pairs.
 *
 * Keyed by the window map, because that is the record the usage bar holds;
 * a new output map (or a mutated window map) is a new index. Recording a
 * sample resets both through `resetTimingIndexes`.
 */
const generationIndexes = new WeakMap<Record<string, number>, GenerationIndex>()
const fieldRevisions = new WeakMap<Record<string, number>, number>()
const idleCompactions = new WeakMap<Storage, Map<string, number>>()
const storageSweepState = new WeakMap<Storage, { baseCount: number; lastLength: number }>()

/** Monotonic revision of one timing map so caches detect in-place sample inserts. */
export function timingFieldRevision(durations: Record<string, number> | undefined): number {
  return durations ? (fieldRevisions.get(durations) ?? 0) : 0
}

function bumpFieldRevision(durations: Record<string, number>): void {
  fieldRevisions.set(durations, (fieldRevisions.get(durations) ?? 0) + 1)
}

function entriesForStorage(store: Storage): Map<string, MemoryTimingEntry> {
  let map = memoryByStorage.get(store)
  if (!map) {
    map = new Map()
    memoryByStorage.set(store, map)
  }
  return map
}

/**
 * Records the main process knows that this origin's journal does not.
 *
 * `localStorage` is scoped to the page's origin, so a conversation measured by
 * the built app (`file://`) has no samples in a dev-server launch, and the
 * panel read "Not measured yet" for the one reading (TTFT) that has no
 * transcript fallback. Reads merge this map in; `syncSharedSessionTiming`
 * fills it from the main process at startup and mirrors every new sample back.
 */
const sharedRecords = new Map<string, SessionTimingRecord>()
let mirrorBatch: TimingMirrorBatch | null = null
let mirrorTimer: ReturnType<typeof setTimeout> | null = null

interface TimingMirrorBatch {
  samples: SessionTimingSample[]
  migrate: { from: string; to: string }[]
  forget: string[]
}

interface TimingBridge {
  read(modelTimingVersion?: number): Promise<SessionTimingReadResult>
  apply(batch: SessionTimingBatch): Promise<void>
}

function resetTimingIndexes(record: SessionTimingRecord): void {
  userTimingIndexes.delete(record.runDurationsMs)
  roundTimingIndexes.delete(record.runDurationsMs)
  userTimingIndexes.delete(record.generationWindowMs)
  roundTimingIndexes.delete(record.generationWindowMs)
  generationIndexes.delete(record.generationWindowMs)
}

/**
 * Add the samples `target` does not have.
 *
 * A per-message duration is written once; a generation sample is a cumulative
 * reading of one run, and a revived run settles again with a larger total, so
 * those two fields take the larger value instead of keeping the first one.
 */
function mergeMissingSamples(target: SessionTimingRecord, source: SessionTimingRecord): boolean {
  let changed = false
  for (const field of TIMING_FIELDS) {
    const bucket = target[field]
    const cumulative = isCumulativeTimingField(field)
    for (const [id, duration] of Object.entries(source[field])) {
      if (!id) continue
      if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) continue
      if (Object.hasOwn(bucket, id)) {
        if (cumulative && duration > bucket[id]) {
          bucket[id] = duration
          changed = true
        }
        continue
      }
      bucket[id] = duration
      changed = true
    }
  }
  if (changed) {
    for (const field of TIMING_FIELDS) bumpFieldRevision(target[field])
    resetTimingIndexes(target)
  }
  return changed
}

function applySharedRecord(sessionKey: string, incoming: SessionTimingRecord): boolean {
  let shared = sharedRecords.get(sessionKey)
  if (!shared) {
    shared = recordOf(undefined)
    sharedRecords.set(sessionKey, shared)
  }
  let changed = mergeMissingSamples(shared, incoming)
  const store = storage()
  const entry = store ? entriesForStorage(store).get(sessionKey) : undefined
  if (entry && mergeMissingSamples(entry.record, incoming)) changed = true
  return changed
}

/**
 * Fold the shared store's records into this origin's view.
 *
 * Existing samples win: both sides describe the same measurement boundary, so
 * a conflicting id can only be the same reading written twice. The store is
 * aligned to this module's `MODEL_TIMING_VERSION` when it is read, so a record
 * from another boundary is never handed over to be stamped as current.
 */
export function hydrateSessionTiming(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false
  let changed = false
  for (const [sessionKey, raw] of Object.entries(snapshot as Record<string, unknown>)) {
    if (!sessionKey || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const incoming = recordOf({ ...(raw as Record<string, unknown>), modelTimingVersion: MODEL_TIMING_VERSION })
    if (!hasTimingSamples(incoming)) continue
    if (applySharedRecord(sessionKey, incoming)) changed = true
  }
  return changed
}

/** A `Storage` view over raw entries another origin saved. */
function importedStorage(entries: ReadonlyArray<readonly [string, string]>): Storage {
  const values = new Map<string, string>()
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length < 2) continue
    const [key, value] = entry
    if (typeof key === 'string' && typeof value === 'string') values.set(key, value)
  }
  // `key(index)` is called once per entry by the journal reader; rebuilding the
  // whole key list per call made a large origin import quadratic. The cache is
  // dropped on every mutation so the view stays a faithful `Storage`.
  let keys: string[] | null = null
  return {
    get length() {
      return values.size
    },
    key: (index: number) => {
      keys ??= [...values.keys()]
      return keys[index] ?? null
    },
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value)
      keys = null
    },
    removeItem: (key: string) => {
      if (values.delete(key)) keys = null
    },
    clear: () => {
      values.clear()
      keys = null
    }
  }
}

/**
 * Fold raw `localStorage` entries another origin saved (the built app's
 * `file://` records) through this module's own journal and version rules.
 */
export function importForeignSessionTiming(
  entries: ReadonlyArray<readonly [string, string]> | undefined | null
): boolean {
  if (!entries || entries.length === 0) return false
  const store = importedStorage(entries)
  let changed = false
  for (let index = 0; index < store.length; index += 1) {
    const key = store.key(index)
    if (!key || !isTimingBaseKey(key)) continue
    const raw = store.getItem(key)
    if (!raw) continue
    let sessionKey: string
    try {
      sessionKey = decodeURIComponent(key.slice(STORAGE_PREFIX.length))
    } catch {
      continue
    }
    if (!sessionKey) continue
    let record: SessionTimingRecord
    try {
      record = readStoredRecord(store, key, raw).record
    } catch {
      continue
    }
    if (!hasTimingSamples(record)) continue
    if (applySharedRecord(sessionKey, record)) changed = true
  }
  return changed
}

/** Every record this origin knows, for the shared store's backfill. */
export function exportSessionTimingSnapshot(): Record<string, SessionTimingRecord> {
  // A null prototype keeps a session key like `__proto__` an own property.
  const snapshot = Object.create(null) as Record<string, SessionTimingRecord>
  const store = storage()
  if (store) {
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index)
      if (!key || !isTimingBaseKey(key)) continue
      const raw = store.getItem(key)
      if (!raw) continue
      let sessionKey: string
      try {
        sessionKey = decodeURIComponent(key.slice(STORAGE_PREFIX.length))
      } catch {
        continue
      }
      if (!sessionKey || snapshot[sessionKey]) continue
      try {
        const record = readStoredRecord(store, key, raw).record
        if (hasTimingSamples(record)) snapshot[sessionKey] = record
      } catch {
        // One unreadable record must not cost the others.
      }
    }
    for (const [sessionKey, entry] of entriesForStorage(store)) {
      if (!hasTimingSamples(entry.record)) continue
      const target = snapshot[sessionKey] ?? recordOf(undefined)
      mergeMissingSamples(target, entry.record)
      snapshot[sessionKey] = target
    }
  }
  for (const [sessionKey, record] of sharedRecords) {
    if (!hasTimingSamples(record)) continue
    const target = snapshot[sessionKey] ?? recordOf(undefined)
    mergeMissingSamples(target, record)
    snapshot[sessionKey] = target
  }
  return snapshot
}

function timingBridge(): TimingBridge | undefined {
  if (typeof window === 'undefined') return undefined
  const pi = (window as unknown as { pi?: { sessionTiming?: TimingBridge } }).pi
  return pi?.sessionTiming
}

function queueTimingMirror(mutate: (batch: TimingMirrorBatch) => void): void {
  if (!timingBridge()) return
  if (!mirrorBatch) mirrorBatch = { samples: [], migrate: [], forget: [] }
  mutate(mirrorBatch)
  if (mirrorTimer !== null) return
  mirrorTimer = setTimeout(() => {
    mirrorTimer = null
    flushTimingMirror()
  }, MIRROR_DELAY_MS)
}

/** Send whatever the mirror has queued; exposed for tests. */
export function flushTimingMirror(): void {
  if (mirrorTimer !== null) {
    clearTimeout(mirrorTimer)
    mirrorTimer = null
  }
  const batch = mirrorBatch
  mirrorBatch = null
  if (!batch) return
  if (batch.samples.length === 0 && batch.migrate.length === 0 && batch.forget.length === 0) return
  const bridge = timingBridge()
  if (!bridge) return
  try {
    // Every batch carries the boundary it was measured under, so the store can
    // start over after a version bump instead of merging untrustworthy ids.
    void Promise.resolve(bridge.apply({ ...batch, modelTimingVersion: MODEL_TIMING_VERSION })).catch(() => {})
  } catch {
    // Mirroring is best effort; the origin's own journal is the record.
  }
}

/**
 * Pull the shared timing records from the main process and push this origin's
 * records back.
 *
 * The pull is what makes a reading survive a launch-mode change; the push is
 * the backfill that carries this origin's existing records into the shared
 * store. No bridge (tests, an older preload) is not an error.
 */
export async function syncSharedSessionTiming(): Promise<boolean> {
  const bridge = timingBridge()
  if (!bridge || typeof bridge.read !== 'function' || typeof bridge.apply !== 'function') return false
  try {
    const result = await bridge.read(MODEL_TIMING_VERSION)
    if (!result || typeof result !== 'object') return false
    let changed = false
    const handedOver = Array.isArray(result.foreignEntries)
    if (handedOver) {
      if (importForeignSessionTiming(result.foreignEntries as [string, string][])) changed = true
    }
    if (hydrateSessionTiming(result.sessions)) changed = true
    const snapshot = exportSessionTimingSnapshot()
    const batch: SessionTimingBatch = { modelTimingVersion: MODEL_TIMING_VERSION }
    if (Object.keys(snapshot).length > 0) batch.merge = snapshot
    // The one-shot import is consumed only once its records were handed back;
    // a push that never landed leaves it for the next launch.
    if (handedOver) batch.confirmOriginImport = true
    if (batch.merge || batch.confirmOriginImport) {
      try {
        await bridge.apply(batch)
      } catch {
        // The pull already landed, so the merge is real even when the push is
        // not; `changed` must survive it or the usage line keeps stale text.
      }
    }
    return changed
  } catch {
    return false
  }
}

/** Test seam: drop the shared records and any queued mirror write. */
export function resetSharedSessionTimingForTests(): void {
  sharedRecords.clear()
  if (mirrorTimer !== null) {
    clearTimeout(mirrorTimer)
    mirrorTimer = null
  }
  mirrorBatch = null
}

// A closing renderer sends its last queued samples before it goes away; the
// origin's journal stays the crash-safe copy either way.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', flushTimingMirror)
}

function cancelIdleCompaction(store: Storage, key: string): void {
  const handles = idleCompactions.get(store)
  const handle = handles?.get(key)
  if (handle === undefined) return
  handles?.delete(key)
  if (typeof cancelIdleCallback === 'function') cancelIdleCallback(handle)
}

function scheduleIdleCompaction(
  store: Storage,
  sessionKey: string,
  key: string,
  entry: MemoryTimingEntry
): void {
  if (typeof requestIdleCallback !== 'function') return
  let handles = idleCompactions.get(store)
  if (handles?.has(key)) return
  if (!handles) {
    handles = new Map()
    idleCompactions.set(store, handles)
  }
  const handle = requestIdleCallback(() => {
    idleCompactions.get(store)?.delete(key)
    const current = entriesForStorage(store).get(sessionKey)
    if (!current || current !== entry || current.journalCount === 0) return
    try {
      compactJournal(store, key, current.record, current.journalCount)
      current.journalCount = 0
    } catch {
      // Compaction is best effort; recording remains crash-safe in the journal.
    }
  })
  handles.set(key, handle)
}

function rememberEntry(store: Storage, sessionKey: string, entry: MemoryTimingEntry): void {
  const entries = entriesForStorage(store)
  if (entries.size >= MEMORY_LIMIT && !entries.has(sessionKey)) {
    const oldest = entries.keys().next().value
    if (oldest !== undefined) entries.delete(oldest)
  }
  entries.set(sessionKey, entry)
}

/** Use an elapsed-time clock for durations; wall-clock changes must not affect them. */
export function monotonicNow(): number {
  const clock = globalThis.performance
  return typeof clock?.now === 'function' ? clock.now() : Date.now()
}

function storage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

function storageKey(sessionKey: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(sessionKey)}`
}

function legacySamplePrefix(key: string): string {
  return `${key}${SAMPLE_MARKER}`
}

function journalPrefix(key: string): string {
  return `${key}${JOURNAL_MARKER}`
}

function journalCountKey(key: string): string {
  return `${journalPrefix(key)}count`
}

function journalSampleKey(key: string, index: number): string {
  return `${journalPrefix(key)}${index}`
}

function compactJournal(store: Storage, key: string, record: SessionTimingRecord, count: number): void {
  writeRecord(store, key, record)
  for (let index = 0; index < count; index += 1) {
    store.removeItem(journalSampleKey(key, index))
  }
  store.removeItem(journalCountKey(key))
}

function removeSampleRecords(store: Storage, key: string): void {
  const legacyPrefix = legacySamplePrefix(key)
  const journalKeyPrefix = journalPrefix(key)
  for (let index = store.length - 1; index >= 0; index -= 1) {
    const candidate = store.key(index)
    if (candidate?.startsWith(legacyPrefix) || candidate?.startsWith(journalKeyPrefix)) {
      store.removeItem(candidate)
    }
  }
}

function applySample(record: SessionTimingRecord, value: string | null): void {
  if (value === null) return
  let sample: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(value)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    sample = parsed as Record<string, unknown>
  } catch {
    return
  }
  const field = sample.field
  const id = sample.id
  const duration = sample.duration
  if (
    typeof field !== 'string' || !TIMING_FIELDS.includes(field as TimingField) ||
    typeof id !== 'string' || !id || typeof duration !== 'number' ||
    !Number.isFinite(duration) || duration < 0
  ) return
  const timingField = field as TimingField
  if (!Object.hasOwn(record[timingField], id)) record[timingField][id] = duration
}

function readJournalSamples(store: Storage, key: string, record: SessionTimingRecord): number {
  const rawCount = store.getItem(journalCountKey(key))
  const count = rawCount === null ? 0 : Number(rawCount)
  let index = 0
  const maxPossibleCount = Math.max(0, store.length - 2)
  const boundedCount = Number.isSafeInteger(count) && count >= 0 && count <= maxPossibleCount ? count : 0
  for (; index < boundedCount; index += 1) {
    applySample(record, store.getItem(journalSampleKey(key, index)))
  }
  // A sample is written before its count. If the app exits between those two
  // writes, recover the contiguous trailing sample instead of losing it.
  while (index < store.length) {
    const value = store.getItem(journalSampleKey(key, index))
    if (value === null) break
    applySample(record, value)
    index += 1
  }
  return index
}

function readLegacySamples(store: Storage, key: string, record: SessionTimingRecord): void {
  const prefix = legacySamplePrefix(key)
  for (let index = 0; index < store.length; index += 1) {
    const candidate = store.key(index)
    if (!candidate?.startsWith(prefix)) continue
    const sample = candidate.slice(prefix.length)
    const separator = sample.indexOf(':')
    if (separator < 0) continue
    const field = sample.slice(0, separator)
    if (!TIMING_FIELDS.includes(field as TimingField)) continue
    let id: string
    try {
      id = decodeURIComponent(sample.slice(separator + 1))
    } catch {
      continue
    }
    if (!id) continue
    const text = store.getItem(candidate)
    if (text === null) continue
    const duration = Number(text)
    if (!Number.isFinite(duration) || duration < 0) continue
    const timingField = field as TimingField
    if (record[timingField][id] === undefined) record[timingField][id] = duration
  }
}


function durationsOf(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const durations: Record<string, number> = {}
  for (const [id, duration] of Object.entries(value)) {
    if (id && typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) {
      durations[id] = duration
    }
  }
  return durations
}

function recordOf(value: unknown): SessionTimingRecord {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  // Version 1 measured model time against the wall clock. Version 2 switched
  // model timing to a monotonic clock, but TTFT, run, generation and fallback
  // tool durations still used Date.now until version 4. Their source cannot
  // be distinguished from Pi-reported tool durations, so all pre-v4 samples
  // in those fields are dropped rather than carried forward.
  // Versions 5 and 6 measure turn/request timing to the first content delta.
  // Version 7 measures run-start to first text, so older samples are dropped.
  // Versions 8 and 9 keep the same measurements; v8 used enumerated keys and
  // v9 uses a per-session indexed journal. Versions 7-9 still started the
  // clock at agent_start, so a run's tool calls and retries ended up inside
  // its TTFT (4m29s for a first token). Version 10 measures one model request
  // at a time, so every pre-v10 TTFT sample is dropped as untrustworthy.
  const version = typeof raw.modelTimingVersion === 'number' ? raw.modelTimingVersion : 1
  return {
    modelDurationsMs: version >= 2 ? durationsOf(raw.modelDurationsMs) : {},
    ttftDurationsMs: version >= 10 ? durationsOf(raw.ttftDurationsMs) : {},
    toolDurationsMs: version >= 4 ? durationsOf(raw.toolDurationsMs) : {},
    runDurationsMs: version >= 4 ? durationsOf(raw.runDurationsMs) : {},
    generationWindowMs: version >= 4 ? durationsOf(raw.generationWindowMs) : {},
    // An additive field: records written before it existed simply have none,
    // and nothing they do carry is invalidated by its absence.
    generationOutputTokens: durationsOf(raw.generationOutputTokens)
  }
}


function isTimingBaseKey(key: string): boolean {
  return (
    key.startsWith(STORAGE_PREFIX) &&
    !key.includes(JOURNAL_MARKER) &&
    !key.includes(SAMPLE_MARKER)
  )
}

/**
 * Evict excess per-session timing records from localStorage so long-lived
 * profiles do not exhaust browser storage quota. Active in-memory sessions
 * (and an optional protected storage key) are kept first.
 */
export function pruneSessionTimingStorage(
  maxSessions = MAX_STORED_TIMING_SESSIONS,
  protectKey?: string,
  store = storage()
): number {
  if (!store || typeof store.key !== 'function') return 0
  const baseKeys: string[] = []
  const companionsByBase = new Map<string, string[]>()
  for (let index = 0; index < store.length; index += 1) {
    const candidate = store.key(index)
    if (!candidate || !candidate.startsWith(STORAGE_PREFIX)) continue
    const journalIndex = candidate.indexOf(JOURNAL_MARKER, STORAGE_PREFIX.length)
    const sampleIndex = candidate.indexOf(SAMPLE_MARKER, STORAGE_PREFIX.length)
    const subIndex =
      journalIndex >= 0 && sampleIndex >= 0
        ? Math.min(journalIndex, sampleIndex)
        : Math.max(journalIndex, sampleIndex)
    if (subIndex >= 0) {
      const base = candidate.slice(0, subIndex)
      let list = companionsByBase.get(base)
      if (!list) {
        list = []
        companionsByBase.set(base, list)
      }
      list.push(candidate)
    } else {
      baseKeys.push(candidate)
    }
  }
  const limit = Math.max(1, maxSessions)
  if (baseKeys.length <= limit) {
    if (limit === MAX_STORED_TIMING_SESSIONS) {
      storageSweepState.set(store, { baseCount: baseKeys.length, lastLength: store.length })
    }
    return 0
  }

  const hotKeys = new Set<string>()
  if (protectKey) hotKeys.add(protectKey)
  for (const sessionKey of entriesForStorage(store).keys()) {
    try {
      hotKeys.add(storageKey(sessionKey))
    } catch {
      /* ignore */
    }
  }

  let excess = baseKeys.length - limit
  let removed = 0
  const evict = (base: string) => {
    cancelIdleCompaction(store, base)
    store.removeItem(base)
    const companions = companionsByBase.get(base)
    if (companions) {
      for (const subkey of companions) store.removeItem(subkey)
    }
    removed += 1
    excess -= 1
  }

  for (const base of baseKeys) {
    if (excess <= 0) break
    if (!hotKeys.has(base)) evict(base)
  }
  for (const base of baseKeys) {
    if (excess <= 0) break
    if (base !== protectKey) evict(base)
  }
  if (limit === MAX_STORED_TIMING_SESSIONS) {
    storageSweepState.set(store, { baseCount: baseKeys.length - removed, lastLength: store.length })
  }
  return removed
}

function writeRecord(store: Storage, key: string, record: SessionTimingRecord): void {
  const state = storageSweepState.get(store)
  if (state && store.getItem(key) === null) state.baseCount += 1
  if (store.length > STORAGE_SWEEP_THRESHOLD) {
    if (
      !state ||
      state.baseCount >= MAX_STORED_TIMING_SESSIONS ||
      store.length > state.lastLength + MAX_JOURNAL_SAMPLES
    ) {
      try {
        pruneSessionTimingStorage(MAX_STORED_TIMING_SESSIONS, key, store)
      } catch {
        /* ignore sweep failures */
      }
    }
  }
  const payload = JSON.stringify({ ...record, modelTimingVersion: MODEL_TIMING_VERSION })
  try {
    store.setItem(key, payload)
  } catch (error) {
    if (pruneSessionTimingStorage(Math.min(20, MAX_STORED_TIMING_SESSIONS), key, store) > 0) {
      store.setItem(key, payload)
      return
    }
    throw error
  }
}

function parseStoredPayload(raw: string | null): { parsed: unknown; version: number } {
  if (!raw) return { parsed: undefined, version: 1 }
  try {
    const parsed = JSON.parse(raw) as unknown
    const version =
      parsed && typeof parsed === 'object' && typeof (parsed as { modelTimingVersion?: unknown }).modelTimingVersion === 'number'
        ? (parsed as { modelTimingVersion: number }).modelTimingVersion
        : 1
    return { parsed, version }
  } catch {
    return { parsed: undefined, version: 1 }
  }
}

function readStoredRecord(
  store: Storage,
  key: string,
  raw: string | null
): { record: SessionTimingRecord; version: number; journalCount: number } {
  const { parsed, version } = parseStoredPayload(raw)
  const record = recordOf(parsed)

  let journalCount = 0
  if (!raw) return { record, version, journalCount }
  try {
    // v9 already wrote the indexed journal, so its samples have to be folded
    // into the snapshot before they can be discarded with the upgrade.
    if (version >= 9) journalCount = readJournalSamples(store, key, record)
    else if (version >= 8) readLegacySamples(store, key, record)
    if (version < MODEL_TIMING_VERSION) record.ttftDurationsMs = {}
  } catch {
    // A readable snapshot remains useful if the browser cannot enumerate keys.
  }
  return { record, version, journalCount }
}

function readTimingEntry(store: Storage, sessionKey: string): MemoryTimingEntry {
  const cached = entriesForStorage(store).get(sessionKey)
  if (cached) return cached
  let record: SessionTimingRecord
  let version = 1
  let journalCount = 0
  try {
    const key = storageKey(sessionKey)
    const raw = store.getItem(key)
    const loaded = readStoredRecord(store, key, raw)
    record = loaded.record
    version = loaded.version
    journalCount = loaded.journalCount
  } catch {
    record = recordOf(undefined)
  }
  // The shared store may hold samples this origin's journal never saw (a
  // measurement made by the built app while the dev server was the launch
  // mode). They join the record before it is cached, so every read sees them.
  const shared = sharedRecords.get(sessionKey)
  if (shared) mergeMissingSamples(record, shared)
  const entry: MemoryTimingEntry = { record, version, journalCount }
  rememberEntry(store, sessionKey, entry)
  return entry
}

function cloneTimingRecord(record: SessionTimingRecord): SessionTimingRecord {
  return {
    modelDurationsMs: { ...record.modelDurationsMs },
    ttftDurationsMs: { ...record.ttftDurationsMs },
    toolDurationsMs: { ...record.toolDurationsMs },
    runDurationsMs: { ...record.runDurationsMs },
    generationWindowMs: { ...record.generationWindowMs },
    generationOutputTokens: { ...record.generationOutputTokens }
  }
}

export function readSessionTiming(sessionKey: string | undefined): SessionTimingRecord {
  if (!sessionKey) return recordOf(undefined)
  const store = storage()
  if (!store) {
    // This origin's journal is unavailable, but the shared union may still
    // hold the reading; the usage line must not read "Not measured yet" just
    // because the journal could not be opened.
    const shared = sharedRecords.get(sessionKey)
    return shared ? cloneTimingRecord(shared) : recordOf(undefined)
  }
  return readTimingEntry(store, sessionKey).record
}

function recordDuration(
  sessionKey: string | undefined,
  field: TimingField,
  id: string | undefined,
  durationMs: number
): void {
  if (!sessionKey || !id || !Number.isFinite(durationMs) || durationMs < 0) return
  const store = storage()
  const entry = store ? readTimingEntry(store, sessionKey) : undefined
  if (entry && Object.hasOwn(entry.record[field], id)) return
  // Mirror the sample to the shared store: the journal below is the crash-safe
  // copy for this origin, the shared file is what another launch mode reads.
  // The mirror needs only the bridge, so an unavailable `localStorage` does
  // not take the shared copy down with it.
  const sample: SessionTimingSample = { sessionKey, field, id, duration: durationMs }
  queueTimingMirror((batch) => {
    batch.samples.push(sample)
  })
  if (!store || !entry) return
  const record = entry.record
  record[field][id] = durationMs
  bumpFieldRevision(record[field])
  if (field === 'runDurationsMs' || field === 'generationWindowMs') {
    userTimingIndexes.delete(record[field])
    roundTimingIndexes.delete(record[field])
  }
  if (field === 'generationWindowMs' || field === 'generationOutputTokens') {
    generationIndexes.delete(record.generationWindowMs)
  }
  try {
    const key = storageKey(sessionKey)
    if (entry.version < MODEL_TIMING_VERSION) {
      // Fold legacy samples into the snapshot once. Later samples use the
      // indexed journal so recording a duration does not rewrite history.
      // The v9 journal is folded too, then removed: its TTFT entries are the
      // run-level readings version 10 replaces.
      cancelIdleCompaction(store, key)
      writeRecord(store, key, record)
      if (entry.version >= 8) removeSampleRecords(store, key)
      entry.version = MODEL_TIMING_VERSION
      entry.journalCount = 0
    } else {
      const index = entry.journalCount
      store.setItem(journalSampleKey(key, index), JSON.stringify({ field, id, duration: durationMs }))
      const nextCount = index + 1
      entry.journalCount = nextCount
      store.setItem(journalCountKey(key), String(nextCount))
      if (nextCount >= MAX_JOURNAL_SAMPLES) {
        cancelIdleCompaction(store, key)
        compactJournal(store, key, record, nextCount)
        entry.journalCount = 0
      } else if (nextCount >= SOFT_JOURNAL_COMPACT_SAMPLES) {
        scheduleIdleCompaction(store, sessionKey, key, entry)
      }
    }
  } catch {
    // A timing sample must never interrupt a conversation if storage is full.
  }
}

export function recordModelDuration(
  sessionKey: string | undefined,
  turnId: string | undefined,
  durationMs: number,
  messageTimestamp?: number
): void {
  recordDuration(sessionKey, 'modelDurationsMs', turnId, durationMs)
  if (typeof messageTimestamp === 'number' && Number.isFinite(messageTimestamp)) {
    const messageId = turnId
      ? `assistant:${messageTimestamp}:${turnId}`
      : `assistant:${messageTimestamp}`
    recordDuration(sessionKey, 'modelDurationsMs', messageId, durationMs)
  }
}

export function recordTtftDuration(
  sessionKey: string | undefined,
  runId: string | undefined,
  durationMs: number
): void {
  recordDuration(sessionKey, 'ttftDurationsMs', runId, durationMs)
}

export function recordToolDuration(
  sessionKey: string | undefined,
  toolCallId: string | undefined,
  durationMs: number
): void {
  recordDuration(sessionKey, 'toolDurationsMs', toolCallId, durationMs)
}

export function recordRunDuration(
  sessionKey: string | undefined,
  userTimestamp: number | undefined,
  durationMs: number,
  userOrdinal?: number
): void {
  recordDuration(
    sessionKey,
    'runDurationsMs',
    indexedTimingKey('user:', userTimestamp, userOrdinal, ''),
    durationMs
  )
}

export function recordRoundDuration(
  sessionKey: string | undefined,
  roundTimestamp: number | undefined,
  durationMs: number,
  roundOrdinal?: number
): void {
  recordDuration(
    sessionKey,
    'runDurationsMs',
    indexedTimingKey('round:', roundTimestamp, roundOrdinal, 'round:'),
    durationMs
  )
}

/**
 * Record one run's generation reading: the decode window, and the output
 * tokens it produced.
 *
 * Both live under the same id: the prompt's turn (`user:<ordinal>:<timestamp>`)
 * with the run appended (`:<runId>`). A Goal Mode turn runs several times, and
 * `recordDuration` never overwrites an id: writing only the prompt's key kept
 * the first round's window and silently dropped the rest. The token count is
 * stored beside the window because a turn can also hold answers from a run
 * that never settled (a stop, a failure, a crash); without it the whole turn's
 * tokens had to be divided by the windows of the runs that did settle, which
 * is the 1,449 tok/s reading a resumed goal produced. A turn is only ever
 * paired run by run, so an unmeasured run contributes nothing.
 */
export function recordGenerationWindow(
  sessionKey: string | undefined,
  userTimestamp: number | undefined,
  durationMs: number,
  outputTokens: number,
  userOrdinal?: number,
  runId?: string
): void {
  const base = indexedTimingKey('user:', userTimestamp, userOrdinal, '')
  if (!base) return
  const id = runId && typeof userOrdinal === 'number' ? `${base}:${runId}` : base
  if (raiseGenerationSample(sessionKey, id, durationMs, outputTokens)) return
  recordDuration(sessionKey, 'generationWindowMs', id, durationMs)
  recordDuration(sessionKey, 'generationOutputTokens', id, outputTokens)
}

/**
 * Raise an existing run's reading to a later, larger one.
 *
 * A run that settles, receives a late event and settles again (the revived run
 * in `lib/run-revival.ts`) reports its generation cumulative — the second
 * settle's `generationMs` already contains the first one, and so does its
 * output. Write-once would keep the shorter reading and the reopened turn
 * would divide the late answer's tokens by a clock that stopped before it. The
 * snapshot is rewritten because the journal only ever appends; its old sample
 * for this id is folded in and removed, and `readStoredRecord` lets the
 * snapshot's value win.
 */
function raiseGenerationSample(
  sessionKey: string | undefined,
  id: string,
  durationMs: number,
  outputTokens: number
): boolean {
  if (!sessionKey) return false
  if (!Number.isFinite(durationMs) || durationMs < 0) return false
  if (!Number.isFinite(outputTokens) || outputTokens < 0) return false
  const store = storage()
  if (!store) return false
  const entry = readTimingEntry(store, sessionKey)
  const record = entry.record
  const existingWindow = record.generationWindowMs[id]
  const existingOutput = record.generationOutputTokens[id]
  if (existingWindow === undefined && existingOutput === undefined) return false
  const windowMs = Math.max(existingWindow ?? 0, durationMs)
  const output = Math.max(existingOutput ?? 0, outputTokens)
  if (windowMs === existingWindow && output === existingOutput) return true
  record.generationWindowMs[id] = windowMs
  record.generationOutputTokens[id] = output
  bumpFieldRevision(record.generationWindowMs)
  bumpFieldRevision(record.generationOutputTokens)
  userTimingIndexes.delete(record.generationWindowMs)
  roundTimingIndexes.delete(record.generationWindowMs)
  generationIndexes.delete(record.generationWindowMs)
  // The shared store keeps the first sample of an id; a raised one needs to
  // say so, or another launch mode divides the late answer by the old clock.
  queueTimingMirror((batch) => {
    batch.samples.push(
      { sessionKey, field: 'generationWindowMs', id, duration: windowMs, raise: true },
      { sessionKey, field: 'generationOutputTokens', id, duration: output, raise: true }
    )
  })
  try {
    const key = storageKey(sessionKey)
    cancelIdleCompaction(store, key)
    writeRecord(store, key, record)
    removeSampleRecords(store, key)
    entry.version = MODEL_TIMING_VERSION
    entry.journalCount = 0
  } catch {
    // The in-memory record is already correct; a full storage must not fail a
    // settle. The old snapshot simply keeps the shorter reading.
  }
  return true
}

function indexedTimingKey(
  prefix: string,
  timestamp: number | undefined,
  ordinal: number | undefined,
  fallbackPrefix: string
): string | undefined {
  if (timestamp === undefined) return undefined
  if (typeof ordinal === 'number' && Number.isInteger(ordinal) && ordinal >= 0) {
    return `${prefix}${ordinal}:${timestamp}`
  }
  return `${fallbackPrefix}${timestamp}`
}

/**
 * The generation samples of one turn, one per run.
 *
 * A pair exists only where both the window and the run's output tokens were
 * recorded under the same id, so a turn that spans a stopped or crashed run
 * can never divide that run's tokens by another run's clock. Window entries
 * without a token count are the records written before tokens were stored
 * beside them; the caller sums those separately.
 *
 * A bounded-tail transcript renumbers the prompts, so a turn is found by its
 * timestamp when that timestamp occurs once in the loaded transcript. A
 * timestamp several turns share stays unresolved unless the ordinal matches.
 */
export function userGenerationRuns(
  windows: Record<string, number>,
  outputs: Record<string, number>,
  userTimestamp: number | undefined,
  userOrdinal: number | undefined,
  timestampOccurrences: number
): GenerationRunSample[] {
  if (userTimestamp === undefined) return []
  const index = generationIndex(windows, outputs)
  const hasOrdinal = typeof userOrdinal === 'number' && Number.isInteger(userOrdinal) && userOrdinal >= 0
  const exact = hasOrdinal ? `${userOrdinal}:${userTimestamp}` : undefined
  let turn = exact !== undefined && index.byTurn.has(exact) ? exact : undefined
  if (turn === undefined) {
    if (timestampOccurrences !== 1) return []
    const owner = index.turnByTimestamp.get(String(userTimestamp))
    if (owner === null) return []
    if (owner === undefined) {
      // A record written before ordinals existed is keyed by the timestamp alone.
      const legacy = windows[String(userTimestamp)]
      return legacy === undefined ? [] : [{ runId: '', windowMs: legacy }]
    }
    turn = owner
  }
  const runs = index.byTurn.get(turn)
  if (!runs) return []
  return [...runs.entries()].map(([runId, bucket]) => ({
    runId,
    ...(bucket.windowMs !== undefined ? { windowMs: bucket.windowMs } : {}),
    ...(bucket.outputTokens !== undefined ? { outputTokens: bucket.outputTokens } : {})
  }))
}

/**
 * Windows and output tokens indexed per turn and run.
 *
 * Keyed by the window map (the record the usage bar holds); a different output
 * map is a new index. Recording a generation sample resets it.
 */
function generationIndex(
  windows: Record<string, number>,
  outputs: Record<string, number>
): GenerationIndex {
  const cached = generationIndexes.get(windows)
  if (cached && cached.outputs === outputs) return cached
  const byTurn = new Map<string, Map<string, GenerationBucket>>()
  const turnByTimestamp = new Map<string, string | null>()
  const add = (key: string, field: 'windowMs' | 'outputTokens', value: number): void => {
    const match = /^user:(\d+):(\d+)(?::(.*))?$/.exec(key)
    if (!match) return
    const turn = `${match[1]}:${match[2]}`
    const runId = match[3] ?? ''
    let runs = byTurn.get(turn)
    if (!runs) {
      runs = new Map()
      byTurn.set(turn, runs)
    }
    const bucket = runs.get(runId) ?? {}
    bucket[field] = value
    runs.set(runId, bucket)
    const timestamp = match[2]
    const owner = turnByTimestamp.get(timestamp)
    if (owner === undefined) turnByTimestamp.set(timestamp, turn)
    else if (owner !== turn) turnByTimestamp.set(timestamp, null)
  }
  for (const [key, value] of Object.entries(windows)) add(key, 'windowMs', value)
  for (const [key, value] of Object.entries(outputs)) add(key, 'outputTokens', value)
  const index: GenerationIndex = { outputs, byTurn, turnByTimestamp }
  generationIndexes.set(windows, index)
  return index
}

/** Prefer collision-safe samples and fall back to records written by older versions. */
export function userTimingDuration(
  durations: Record<string, number>,
  userTimestamp: number | undefined,
  userOrdinal: number | undefined,
  timestampOccurrences: number
): number | undefined {
  return indexedTimingDuration(
    userTimingIndexes,
    'user:',
    '',
    durations,
    userTimestamp,
    userOrdinal,
    timestampOccurrences
  )
}

/** Look up a Goal Mode continuation round's recorded duration by ordinal and timestamp. */
export function roundTimingDuration(
  durations: Record<string, number>,
  roundTimestamp: number | undefined,
  roundOrdinal: number | undefined,
  timestampOccurrences: number
): number | undefined {
  return indexedTimingDuration(
    roundTimingIndexes,
    'round:',
    'round:',
    durations,
    roundTimestamp,
    roundOrdinal,
    timestampOccurrences
  )
}

function indexedTimingDuration(
  indexes: WeakMap<Record<string, number>, TurnTimingIndex>,
  prefix: string,
  fallbackPrefix: string,
  durations: Record<string, number>,
  timestamp: number | undefined,
  ordinal: number | undefined,
  timestampOccurrences: number
): number | undefined {
  if (timestamp === undefined) return undefined
  const hasOrdinal = typeof ordinal === 'number' && Number.isInteger(ordinal) && ordinal >= 0
  const index = turnTimingIndex(indexes, prefix, durations)
  if (hasOrdinal) {
    const exact = index.byTurn.get(`${ordinal}:${timestamp}`)
    if (exact !== undefined) return exact
  } else {
    const legacy = durations[`${fallbackPrefix}${timestamp}`]
    if (legacy !== undefined) return legacy
  }
  if (timestampOccurrences !== 1) return undefined

  const indexed = index.byTimestamp.get(String(timestamp))
  if (indexed === null) return undefined
  if (indexed !== undefined) return indexed
  // A record written before ordinals existed is keyed by the timestamp alone.
  return durations[`${fallbackPrefix}${timestamp}`]
}

/**
 * Long session transcripts are read from a bounded tail, so their visible
 * ordinals can change after reopening. Recover a single matching sample
 * by timestamp only when that timestamp occurs once in the loaded transcript.
 * Colliding timestamps remain unresolved unless their ordinal matches exactly.
 *
 * Keys are `<prefix><ordinal>:<timestamp>` with an optional `:<runId>` suffix;
 * every entry of one turn is added, because a turn can span several runs.
 */
function turnTimingIndex(
  indexes: WeakMap<Record<string, number>, TurnTimingIndex>,
  prefix: string,
  durations: Record<string, number>
): TurnTimingIndex {
  const cached = indexes.get(durations)
  if (cached) return cached

  const byTurn = new Map<string, number>()
  const turnByTimestamp = new Map<string, string | null>()
  for (const [key, duration] of Object.entries(durations)) {
    if (!key.startsWith(prefix)) continue
    const match = /^(\d+):(\d+)(?::.*)?$/.exec(key.slice(prefix.length))
    if (!match) continue
    const turn = `${match[1]}:${match[2]}`
    byTurn.set(turn, (byTurn.get(turn) ?? 0) + duration)
    const timestamp = match[2]
    const owner = turnByTimestamp.get(timestamp)
    if (owner === undefined) turnByTimestamp.set(timestamp, turn)
    else if (owner !== turn) turnByTimestamp.set(timestamp, null)
  }
  const byTimestamp = new Map<string, number | null>()
  for (const [timestamp, owner] of turnByTimestamp) {
    byTimestamp.set(timestamp, owner === null ? null : (byTurn.get(owner) ?? null))
  }
  const index: TurnTimingIndex = { byTurn, byTimestamp }
  indexes.set(durations, index)
  return index
}

/** Drop the samples of a conversation the user deleted. */
export function forgetSessionTiming(sessionKey: string | undefined): void {
  if (!sessionKey) return
  // The shared copy needs only the bridge; forgetting it must not depend on
  // this origin's `localStorage` being readable.
  sharedRecords.delete(sessionKey)
  queueTimingMirror((batch) => {
    batch.forget.push(sessionKey)
  })
  const store = storage()
  if (!store) return
  let key: string
  try {
    key = storageKey(sessionKey)
  } catch {
    return
  }
  entriesForStorage(store).delete(sessionKey)
  cancelIdleCompaction(store, key)
  try {
    store.removeItem(key)
    removeSampleRecords(store, key)
  } catch {
    // A disabled storage is not a reason to fail the deletion.
  }
}

function hasTimingSamples(record: SessionTimingRecord | undefined): boolean {
  if (!record) return false
  return Boolean(
    Object.keys(record.modelDurationsMs).length ||
      Object.keys(record.ttftDurationsMs).length ||
      Object.keys(record.toolDurationsMs).length ||
      Object.keys(record.runDurationsMs).length ||
      Object.keys(record.generationWindowMs).length ||
      Object.keys(record.generationOutputTokens).length
  )
}

export function migrateSessionTiming(from: string, to: string): void {
  if (!from || !to || from === to) return
  // The shared store may hold the draft's samples from another launch; move
  // them to the file's key there too, whether or not this origin copied any.
  // Only the bridge is needed, so an unavailable `localStorage` does not skip
  // the move where it matters most (the draft was measured by the other mode).
  queueTimingMirror((batch) => {
    batch.migrate.push({ from, to })
  })
  const sharedSource = sharedRecords.get(from)
  if (sharedSource) {
    const sharedTarget = sharedRecords.get(to) ?? recordOf(undefined)
    mergeMissingSamples(sharedTarget, sharedSource)
    sharedRecords.set(to, sharedTarget)
    sharedRecords.delete(from)
  }
  const store = storage()
  if (!store) return
  migrateLocalSessionTiming(store, from, to)
}

function migrateLocalSessionTiming(store: Storage, from: string, to: string): void {
  const entries = entriesForStorage(store)
  try {
    const sourceKey = storageKey(from)
    // Brand-new drafts rarely record timing samples before promotion; avoid a
    // full `localStorage.key()` enumeration when there is nothing to move.
    const cachedSource = entries.get(from)?.record
    if (
      !hasTimingSamples(cachedSource) &&
      store.getItem(sourceKey) === null &&
      store.getItem(journalCountKey(sourceKey)) === null &&
      store.getItem(journalSampleKey(sourceKey, 0)) === null
    ) {
      entries.delete(from)
      cancelIdleCompaction(store, sourceKey)
      return
    }
    const targetKey = storageKey(to)
    cancelIdleCompaction(store, sourceKey)
    cancelIdleCompaction(store, targetKey)
    const source = readSessionTiming(from)
    const target = readSessionTiming(to)
    const merged: SessionTimingRecord = {
      modelDurationsMs: { ...source.modelDurationsMs, ...target.modelDurationsMs },
      ttftDurationsMs: { ...source.ttftDurationsMs, ...target.ttftDurationsMs },
      toolDurationsMs: { ...source.toolDurationsMs, ...target.toolDurationsMs },
      runDurationsMs: { ...source.runDurationsMs, ...target.runDurationsMs },
      generationWindowMs: { ...source.generationWindowMs, ...target.generationWindowMs },
      generationOutputTokens: { ...source.generationOutputTokens, ...target.generationOutputTokens }
    }
    if (hasTimingSamples(merged)) {
      writeRecord(store, targetKey, merged)
      removeSampleRecords(store, targetKey)
      rememberEntry(store, to, { record: merged, version: MODEL_TIMING_VERSION, journalCount: 0 })
    } else {
      entries.delete(to)
    }
    store.removeItem(sourceKey)
    removeSampleRecords(store, sourceKey)
    entries.delete(from)
  } catch {
    // Migration is best effort; it does not affect the Pi session itself.
  }
}
