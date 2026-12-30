import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  isCumulativeTimingField,
  SESSION_TIMING_FIELDS,
  type SessionTimingBatch,
  type SessionTimingRecord,
  type SessionTimingSample
} from '@shared/session-timing'

/**
 * The union of every renderer origin's session timing samples.
 *
 * `localStorage` is scoped to the page's origin, so the dev server
 * (`http://localhost:5173`) and the built app (`file://`) never see each
 * other's records. TTFT is the one reading with no transcript fallback, so a
 * conversation measured under one mode showed "Not measured yet" after a
 * launch in the other; this file is what both modes read and write.
 *
 * It is a cache of measurements, not conversation data: an unreadable file is
 * started over rather than failing a launch, and the renderer's own journal
 * remains the crash-safe copy of each origin's samples.
 */
const TIMING_FILE_VERSION = 1
/** Keep the shared store bounded the way the renderer bounds one origin. */
const MAX_SHARED_SESSIONS = 200
const SAVE_DEBOUNCE_MS = 200
const MAX_SESSION_KEY_LENGTH = 4096
/**
 * How large the batch journal may get before it is folded into the payload.
 *
 * The journal holds a couple of hundred bytes per answer; folding it means
 * rewriting the whole file (2.8 MB on a mature profile), so the cap is generous
 * — a few thousand answers — and quitting folds it anyway.
 */
const MAX_JOURNAL_BYTES = 256 * 1024
/**
 * Entries kept per field per session in the shared union.
 *
 * The renderer keeps `MAX_JOURNAL_SAMPLES` (128) per session, so anything beyond
 * that in the union is served to nobody: it is transferred over the bridge at
 * every launch (the union on this machine had 59 324 entries — 2.8 MB — of which
 * the renderer could use at most a tenth) and parsed on both sides. The newest
 * entries are the ones kept, and a chat's own journal remains the full record.
 */
const MAX_SHARED_SESSION_ENTRIES = 128
const MAX_BATCH_ENTRIES = 10_000

interface StoredTimingRecord extends SessionTimingRecord {
  updatedAt?: number
}

interface SharedSession {
  record: SessionTimingRecord
  updatedAt: number
}

interface TimingFileShape {
  version?: unknown
  /** The `MODEL_TIMING_VERSION` whose boundary every record was measured under. */
  timingVersion?: unknown
  fileOriginSeeded?: unknown
  sessions?: unknown
}

function emptyRecord(): SessionTimingRecord {
  return {
    modelDurationsMs: {},
    ttftDurationsMs: {},
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: {},
    generationOutputTokens: {}
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeDurations(value: unknown): Record<string, number> {
  const durations: Record<string, number> = {}
  if (!isPlainObject(value)) return durations
  for (const [id, duration] of Object.entries(value)) {
    if (id && typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) {
      durations[id] = duration
    }
  }
  return durations
}

function sanitizeRecord(
  value: unknown,
  fallbackUpdatedAt: number
): SharedSession | undefined {
  if (!isPlainObject(value)) return undefined
  const record = emptyRecord()
  let hasSamples = false
  for (const field of SESSION_TIMING_FIELDS) {
    record[field] = sanitizeDurations(value[field])
    if (Object.keys(record[field]).length > 0) hasSamples = true
  }
  if (!hasSamples) return undefined
  trimRecord(record)
  const updatedAt =
    typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt)
      ? value.updatedAt
      : fallbackUpdatedAt
  return { record, updatedAt }
}

function cloneRecord(record: SessionTimingRecord): SessionTimingRecord {
  const copy = emptyRecord()
  for (const field of SESSION_TIMING_FIELDS) copy[field] = { ...record[field] }
  return copy
}

/**
 * Drop a record's oldest entries down to the union's cap, per field.
 *
 * Object keys keep insertion order, so the first keys are the ones recorded
 * first — the newest are the ones a reader can still scroll to, and the ones the
 * renderer would keep. Deleting from the front is what keeps a long chat's union
 * entry bounded without touching its own journal.
 */
function trimRecord(record: SessionTimingRecord): boolean {
  let trimmed = false
  for (const field of SESSION_TIMING_FIELDS) {
    const values = record[field]
    const keys = Object.keys(values)
    const excess = keys.length - MAX_SHARED_SESSION_ENTRIES
    if (excess <= 0) continue
    for (let index = 0; index < excess; index += 1) delete values[keys[index]]
    trimmed = true
  }
  return trimmed
}

/**
 * Add the ids `target` does not have yet.
 *
 * A generation sample is a cumulative reading of one run; a revived run
 * settles again with a larger total, so those fields take the larger value
 * instead of keeping the first one.
 */
function mergeMissingSamples(target: SessionTimingRecord, source: SessionTimingRecord): boolean {
  let changed = false
  for (const field of SESSION_TIMING_FIELDS) {
    const bucket = target[field]
    const cumulative = isCumulativeTimingField(field)
    for (const [id, duration] of Object.entries(source[field])) {
      if (!id) continue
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
  return changed
}

function isValidSample(value: unknown): value is SessionTimingSample {
  if (!isPlainObject(value)) return false
  const sample = value as Partial<SessionTimingSample>
  return (
    typeof sample.sessionKey === 'string' &&
    sample.sessionKey.length > 0 &&
    sample.sessionKey.length <= MAX_SESSION_KEY_LENGTH &&
    typeof sample.field === 'string' &&
    (SESSION_TIMING_FIELDS as readonly string[]).includes(sample.field) &&
    typeof sample.id === 'string' &&
    sample.id.length > 0 &&
    typeof sample.duration === 'number' &&
    Number.isFinite(sample.duration) &&
    sample.duration >= 0
  )
}

export class SessionTimingStore {
  private readonly sessions = new Map<string, SharedSession>()
  private fileOriginSeeded = false
  /** The renderer's `MODEL_TIMING_VERSION` this union was written under. */
  private timingVersion: number | null = null
  private loaded = false
  private loading: Promise<void> | null = null
  private dirty = false
  private saveTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * Bumped whenever a writer starts. A save whose generation moved on must not
   * rename its (now older) payload over the newer one.
   */
  private saveGeneration = 0
  /** Bumped on every in-memory state mutation so saves detect concurrent changes. */
  private mutationGeneration = 0
  /** Single in-flight async save chain so journal appends and whole rewrites never race. */
  private inFlightSave: Promise<void> | null = null
  /** Saves whose write is still in flight; the quit flush must cover them. */
  private activeSaves = 0
  /** True while `applyBatch` is running so nested mutations do not force whole writes. */
  private applyingBatch = false
  /**
   * The renderer batches applied since the file was last written whole.
   *
   * This file reaches 2.8 MB after a few thousand answers, and every answer used
   * to rewrite all of it: `payload()` stringified every session — one of them
   * alone is 280 KB of `modelDurationsMs` — two hundred milliseconds after each
   * batch. A batch is a couple of hundred bytes, so it is appended to a journal
   * beside the file and replayed by `readFromDisk`; the whole payload is written
   * when the journal passes its cap, when the file's header changes, and at quit.
   */
  private pendingBatches: Record<string, unknown>[] = []
  /** Set when the file's header (not just a session) changed. */
  private needsWholeWrite = false
  /** Bytes in the journal, so its cap is a number rather than a listing. */
  private journalBytes = 0
  /** Set while the journal is being replayed: those batches are already logged. */
  private replaying = false

  constructor(private readonly file: string) {}

  /**
   * The batches applied since the last whole write, one JSON per line.
   *
   * It sits beside the file rather than inside it: a session's record can be
   * hundreds of kilobytes, a batch is a couple of hundred bytes, and only the
   * batch is new. `readFromDisk` applies the journal after the payload, so the
   * pair is always a superset of what the last launch knew.
   */
  private get journalPath(): string {
    return `${this.file}.journal`
  }

  /** Read the file once; a missing or corrupt file starts the store empty. */
  load(): Promise<void> {
    if (this.loaded) return Promise.resolve()
    if (this.loading) return this.loading
    this.loading = this.readFromDisk().finally(() => {
      this.loading = null
    })
    // A process killed between write and rename leaves a complete temp copy
    // behind; sweep the old ones (the folder is created on the first save).
    void this.sweepStaleTemps()
    return this.loading
  }

  private async readFromDisk(): Promise<void> {
    try {
      const text = await readFile(this.file, 'utf8')
      const parsed: unknown = JSON.parse(text)
      if (isPlainObject(parsed)) {
        const file = parsed as TimingFileShape
        this.fileOriginSeeded = file.fileOriginSeeded === true
        this.timingVersion =
          typeof file.timingVersion === 'number' &&
          Number.isSafeInteger(file.timingVersion) &&
          file.timingVersion > 0
            ? file.timingVersion
            : null
        if (isPlainObject(file.sessions)) {
          for (const [sessionKey, raw] of Object.entries(file.sessions)) {
            if (!sessionKey || sessionKey.length > MAX_SESSION_KEY_LENGTH) continue
            const entry = sanitizeRecord(raw, 0)
            if (entry) this.sessions.set(sessionKey, entry)
          }
        }
        this.trim()
      }
    } catch {
      // A missing file is the first launch; an unreadable one is a cache we
      // can rebuild from the origins' own journals.
    } finally {
      await this.replayJournal()
      this.loaded = true
    }
  }

  /**
   * Apply the batches the last runs logged beside the payload.
   *
   * They go through `applyBatch`, so a journal line means exactly what the
   * renderer's batch meant. A torn last line (a crash mid-append) is not a
   * batch: it is skipped, and every earlier line still applies.
   */
  private async replayJournal(): Promise<void> {
    let text: string
    try {
      text = await readFile(this.journalPath, 'utf8')
    } catch {
      return
    }
    this.journalBytes = Buffer.byteLength(text, 'utf8')
    this.replaying = true
    try {
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        this.applyBatch(parsed)
      }
    } finally {
      this.replaying = false
    }
    // Applied: the journal is part of `sessions` now, and the next save appends
    // to it rather than folding it in.
    this.pendingBatches = []
    this.dirty = false
  }

  /** True once the built app's `file://` records have been offered to this store. */
  get seededFromFileOrigin(): boolean {
    return this.fileOriginSeeded
  }

  markFileOriginSeeded(): void {
    if (this.fileOriginSeeded) return
    this.fileOriginSeeded = true
    this.mutationGeneration += 1
    // A header field, not a session: the journal cannot carry it.
    this.needsWholeWrite = true
    this.scheduleSave()
  }

  /**
   * Declare the measurement boundary this union is written under.
   *
   * The renderer's journal drops the samples a `MODEL_TIMING_VERSION` bump
   * invalidated; a union that predates the bump cannot be judged by the new
   * rules, so it is started over. Each origin then re-backfills from its own
   * migrated journal, and the `file://` hand-off is offered again so the built
   * app's raw entries are folded under the new rules too.
   */
  alignTimingVersion(version: unknown): void {
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version <= 0) return
    if (this.timingVersion === version) return
    if (this.timingVersion !== null || this.sessions.size > 0) {
      this.sessions.clear()
      this.fileOriginSeeded = false
    }
    this.timingVersion = version
    this.mutationGeneration += 1
    // The whole union was started over; the file must say so.
    this.needsWholeWrite = true
    this.pendingBatches = []
    this.scheduleSave()
  }

  snapshot(): Record<string, SessionTimingRecord> {
    // A null prototype keeps a session key like `__proto__` an own property
    // instead of hitting the setter and disappearing from the reply.
    const snapshot = Object.create(null) as Record<string, SessionTimingRecord>
    for (const [sessionKey, entry] of this.sessions) {
      snapshot[sessionKey] = cloneRecord(entry.record)
    }
    return snapshot
  }

  /** Merge whole records (a backfill, or another origin's parsed records). */
  mergeRecords(records: unknown): boolean {
    if (!isPlainObject(records)) return false
    let changed = false
    for (const [sessionKey, raw] of Object.entries(records)) {
      if (!sessionKey || sessionKey.length > MAX_SESSION_KEY_LENGTH) continue
      const incoming = sanitizeRecord(raw, Date.now())
      if (!incoming) continue
      const current = this.sessions.get(sessionKey)
      if (!current) {
        this.sessions.set(sessionKey, incoming)
        changed = true
        continue
      }
      if (mergeMissingSamples(current.record, incoming.record)) {
        current.updatedAt = Date.now()
        changed = true
      }
    }
    if (changed) {
      this.mutationGeneration += 1
      if (!this.applyingBatch && !this.replaying) this.needsWholeWrite = true
      this.trim()
      this.scheduleSave()
    }
    return changed
  }

  applySample(sample: SessionTimingSample): boolean {
    if (!isValidSample(sample)) return false
    const current = this.sessions.get(sample.sessionKey)
    const entry = current ?? { record: emptyRecord(), updatedAt: 0 }
    if (Object.hasOwn(entry.record[sample.field], sample.id)) {
      // A per-message sample is kept as first written; a cumulative reading a
      // revived run settled again may raise the stored value.
      if (sample.raise !== true || sample.duration <= entry.record[sample.field][sample.id]) {
        return false
      }
    }
    entry.record[sample.field][sample.id] = sample.duration
    entry.updatedAt = Date.now()
    this.sessions.set(sample.sessionKey, entry)
    this.mutationGeneration += 1
    if (!this.applyingBatch && !this.replaying) this.needsWholeWrite = true
    this.trim()
    this.scheduleSave()
    return true
  }

  /** A draft became its session file: move the draft's samples onto the file. */
  migrate(from: string, to: string): boolean {
    if (!from || !to || from === to) return false
    if (from.length > MAX_SESSION_KEY_LENGTH || to.length > MAX_SESSION_KEY_LENGTH) return false
    const source = this.sessions.get(from)
    if (!source) return false
    const target = this.sessions.get(to)
    if (!target) {
      this.sessions.delete(from)
      this.sessions.set(to, { record: source.record, updatedAt: Date.now() })
    } else {
      mergeMissingSamples(target.record, source.record)
      target.updatedAt = Date.now()
      this.sessions.delete(from)
    }
    this.mutationGeneration += 1
    if (!this.applyingBatch && !this.replaying) this.needsWholeWrite = true
    this.scheduleSave()
    return true
  }

  forget(sessionKey: string): boolean {
    if (!sessionKey || !this.sessions.delete(sessionKey)) return false
    this.mutationGeneration += 1
    if (!this.applyingBatch && !this.replaying) this.needsWholeWrite = true
    this.scheduleSave()
    return true
  }

  /** Apply one renderer batch; every part is optional and validated. */
  applyBatch(batch: unknown): void {
    if (!isPlainObject(batch)) return
    const previousApplying = this.applyingBatch
    this.applyingBatch = true
    try {
      // Kept as the journal line this batch will become: replaying it on load runs
      // exactly this code, so a journal entry cannot drift from what it applies.
      if (!this.replaying) {
        this.pendingBatches.push(batch as Record<string, unknown>)
        this.mutationGeneration += 1
      }
      const value = batch as SessionTimingBatch
      // A batch from another measurement boundary must not merge into this one;
      // the store starts over before the batch's (current-version) samples land.
      if (typeof value.modelTimingVersion === 'number') {
        this.alignTimingVersion(value.modelTimingVersion)
      }
      const touched = new Set<string>()
      if (isPlainObject(value.merge)) for (const key of Object.keys(value.merge)) touched.add(key)
      let changed = this.mergeRecords(value.merge)
      if (Array.isArray(value.samples)) {
        for (const sample of value.samples.slice(0, MAX_BATCH_ENTRIES)) {
          if (this.applySample(sample)) changed = true
          if (isPlainObject(sample) && typeof sample.sessionKey === 'string') touched.add(sample.sessionKey)
        }
      }
      if (Array.isArray(value.migrate)) {
        for (const move of value.migrate.slice(0, MAX_BATCH_ENTRIES)) {
          if (!isPlainObject(move)) continue
          const from = typeof move.from === 'string' ? move.from : ''
          const to = typeof move.to === 'string' ? move.to : ''
          if (this.migrate(from, to)) changed = true
        }
      }
      if (Array.isArray(value.forget)) {
        for (const key of value.forget.slice(0, MAX_BATCH_ENTRIES)) {
          if (typeof key === 'string' && this.forget(key)) changed = true
        }
      }
      // The renderer has folded the one-shot `file://` hand-off, so it must not
      // be offered again; a reply that never came back leaves the flag unset.
      if (value.confirmOriginImport === true) this.markFileOriginSeeded()
      // Trim what this batch touched, not the whole union: a chat that reaches the
      // cap keeps its newest entries and stops growing, so the file and the launch's
      // transfer stay bounded by 145 × 6 × 128 rather than by the answers ever given.
      for (const sessionKey of touched) {
        const entry = this.sessions.get(sessionKey)
        if (entry) trimRecord(entry.record)
      }
      if (changed) this.scheduleSave()
    } finally {
      this.applyingBatch = previousApplying
    }
  }

  private trim(): void {
    if (this.sessions.size <= MAX_SHARED_SESSIONS) return
    const oldest = [...this.sessions.entries()]
      .sort((left, right) => left[1].updatedAt - right[1].updatedAt)
      .slice(0, this.sessions.size - MAX_SHARED_SESSIONS)
    for (const [sessionKey] of oldest) this.sessions.delete(sessionKey)
  }

  private payload(): string {
    const sessions = Object.create(null) as Record<string, StoredTimingRecord>
    for (const [sessionKey, entry] of this.sessions) {
      sessions[sessionKey] = {
        modelDurationsMs: entry.record.modelDurationsMs,
        ttftDurationsMs: entry.record.ttftDurationsMs,
        toolDurationsMs: entry.record.toolDurationsMs,
        runDurationsMs: entry.record.runDurationsMs,
        generationWindowMs: entry.record.generationWindowMs,
        generationOutputTokens: entry.record.generationOutputTokens,
        updatedAt: entry.updatedAt
      }
    }
    return JSON.stringify({
      version: TIMING_FILE_VERSION,
      timingVersion: this.timingVersion,
      fileOriginSeeded: this.fileOriginSeeded,
      sessions
    })
  }

  private scheduleSave(): void {
    this.dirty = true
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.save()
    }, SAVE_DEBOUNCE_MS)
    // The app's own event loop keeps the timer alive; it must not keep the
    // process alive on its own after every window is gone.
    ;(this.saveTimer as unknown as { unref?: () => void }).unref?.()
  }

  /** Drop only the exact prefix of `pendingBatches` that was actually flushed. */
  private dropFlushedBatches(flushed: readonly Record<string, unknown>[]): void {
    let count = 0
    while (count < flushed.length && this.pendingBatches[count] === flushed[count]) {
      count += 1
    }
    if (count > 0) this.pendingBatches.splice(0, count)
  }

  async save(): Promise<void> {
    while (this.inFlightSave) {
      await this.inFlightSave
    }
    if (!this.dirty) return
    const run: Promise<void> = (async (): Promise<void> => {
      while (this.dirty) {
        const ok = await this.saveOnce()
        if (!ok) break
      }
    })().finally(() => {
      if (this.inFlightSave === run) this.inFlightSave = null
    })
    this.inFlightSave = run
    await run
  }

  private async saveOnce(): Promise<boolean> {
    if (!this.dirty) return true
    // A batch is a journal line, not a payload: append it and leave the file
    // alone until the header changes, the journal passes its cap, or quit.
    if (!this.needsWholeWrite && this.pendingBatches.length > 0) {
      const flushed = this.pendingBatches.slice()
      const lines = flushed.map((batch) => JSON.stringify(batch)).join('\n') + '\n'
      const bytes = Buffer.byteLength(lines, 'utf8')
      if (this.journalBytes + bytes <= MAX_JOURNAL_BYTES) {
        this.dirty = false
        this.activeSaves += 1
        const generation = ++this.saveGeneration
        try {
          await mkdir(path.dirname(this.file), { recursive: true })
          await appendFile(this.journalPath, lines, 'utf8')
          if (generation === this.saveGeneration) {
            this.journalBytes += bytes
            this.dropFlushedBatches(flushed)
          }
          return true
        } catch {
          // A journal that cannot be appended falls back to the whole write.
          this.dirty = true
        } finally {
          this.activeSaves -= 1
        }
      }
    }
    this.dirty = false
    this.activeSaves += 1
    const generation = ++this.saveGeneration
    const mutationBefore = this.mutationGeneration
    const flushed = this.pendingBatches.slice()
    const payload = this.payload()
    // Each write gets its own temp path: a debounced save can still be in
    // flight when the quit path flushes, and two writers sharing one temp file
    // can rename a half-written payload into place.
    const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    try {
      await mkdir(path.dirname(this.file), { recursive: true })
      await writeFile(temp, payload, 'utf8')
      if (generation !== this.saveGeneration) {
        // A newer writer owns the file now; this payload is older than it.
        await rm(temp, { force: true })
        return true
      }
      await rename(temp, this.file)
      if (generation !== this.saveGeneration) return true
      if (this.mutationGeneration === mutationBefore) {
        // No mutations arrived while this write ran: the payload holds the
        // whole state and the journal is safe to unlink.
        this.pendingBatches = []
        this.needsWholeWrite = false
        this.journalBytes = 0
        await rm(this.journalPath, { force: true })
      } else {
        // Concurrent mutations landed during writeFile/rename: preserve any
        // new batches, keep needsWholeWrite/journal intact, and loop to flush.
        this.dropFlushedBatches(flushed)
        this.dirty = true
      }
      return true
    } catch {
      // A cache that cannot be written is rebuilt from the origins' journals.
      this.dirty = true
      await rm(temp, { force: true }).catch(() => {})
      return false
    } finally {
      this.activeSaves -= 1
    }
  }

  /** Write through synchronously at quit, when the debounce has not fired. */
  flushSync(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    // A save that cleared `dirty` and is still writing holds the current
    // state; quitting must not wait for its write or the file can miss it.
    if (!this.dirty && this.activeSaves === 0) return
    this.dirty = false
    // An in-flight async save must not rename its older payload over this one.
    this.saveGeneration += 1
    const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    try {
      mkdirSync(path.dirname(this.file), { recursive: true })
      writeFileSync(temp, this.payload(), 'utf8')
      renameSync(temp, this.file)
      // Quit folds the journal into the payload, so it must not be replayed
      // against the next launch's file.
      this.pendingBatches = []
      this.needsWholeWrite = false
      this.journalBytes = 0
      rmSync(this.journalPath, { force: true })
    } catch {
      this.dirty = true
      try {
        rmSync(temp, { force: true })
      } catch {
        // The temp file is a cache too; a failed cleanup is not fatal.
      }
    }
  }

  /**
   * Remove temp copies a killed process left between write and rename.
   *
   * The age guard keeps it away from a write another instance started a moment
   * ago; a cache file that cannot be swept is not worth a log line.
   */
  private async sweepStaleTemps(): Promise<void> {
    const maxAgeMs = 60 * 60 * 1000
    try {
      const dir = path.dirname(this.file)
      const prefix = `${path.basename(this.file)}.`
      for (const name of await readdir(dir)) {
        if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue
        const full = path.join(dir, name)
        try {
          const info = await stat(full)
          if (Date.now() - info.mtimeMs > maxAgeMs) await rm(full, { force: true })
        } catch {
          // It moved under us (another instance); leave it alone.
        }
      }
    } catch {
      // The folder may not exist yet.
    }
  }
}

let configuredStore: SessionTimingStore | null = null

/** The test/launch seam: configuring replaces the store the IPC handlers use. */
export function configureSessionTimingStore(file: string): SessionTimingStore {
  configuredStore = new SessionTimingStore(file)
  return configuredStore
}

/** Called from the quit path; a no-op when nothing is armed. */
export function flushSessionTimingStoreSync(): void {
  configuredStore?.flushSync()
}
