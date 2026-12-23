/**
 * Client-observed timing samples for one Pi conversation.
 *
 * The renderer measures these; Pi's transcript only carries per-message
 * durations, so TTFT in particular has no fallback once its sample is gone.
 * The renderer keeps a per-conversation journal in `localStorage`, which
 * Chromium scopes to the page's origin — the Vite dev server and the built
 * app are different origins, so the main process keeps the union of every
 * origin's records in one file and the renderer syncs it at startup.
 */
export const SESSION_TIMING_STORAGE_PREFIX = 'pi-desktop:session-timing:v1:'

export interface SessionTimingRecord {
  modelDurationsMs: Record<string, number>
  /** Prompt-to-first-text TTFT keyed by the client-minted run id. */
  ttftDurationsMs: Record<string, number>
  toolDurationsMs: Record<string, number>
  /** Keyed by user ordinal and timestamp; unique samples recover across transcript tails. */
  runDurationsMs: Record<string, number>
  /** Generation windows use the same stable timestamp fallback for restored TPS. */
  generationWindowMs: Record<string, number>
  /**
   * Output tokens a run produced beside its generation window.
   *
   * Stored under the same id as `generationWindowMs`, so a turn that spans
   * several runs can pair each run's tokens with the window measured for them.
   * A run that never settled (stopped, failed, crashed) has neither entry and
   * contributes nothing; dividing a whole turn's tokens by the windows of the
   * runs that did settle is how a resumed goal reads several times its speed.
   */
  generationOutputTokens: Record<string, number>
}

export const SESSION_TIMING_FIELDS = [
  'modelDurationsMs',
  'ttftDurationsMs',
  'toolDurationsMs',
  'runDurationsMs',
  'generationWindowMs',
  'generationOutputTokens'
] as const satisfies readonly (keyof SessionTimingRecord)[]

export type SessionTimingField = (typeof SESSION_TIMING_FIELDS)[number]

/**
 * Fields whose sample is a cumulative reading of one run.
 *
 * A revived run settles again with a larger total for the same id, so these
 * merge by taking the larger value instead of keeping the first one.
 */
export const SESSION_TIMING_CUMULATIVE_FIELDS = [
  'generationWindowMs',
  'generationOutputTokens'
] as const

export function isCumulativeTimingField(field: SessionTimingField): boolean {
  return (SESSION_TIMING_CUMULATIVE_FIELDS as readonly string[]).includes(field)
}

/** One sample as the renderer records and the shared store merges it. */
export interface SessionTimingSample {
  sessionKey: string
  field: SessionTimingField
  id: string
  /** Milliseconds, except `generationOutputTokens`, where it is a token count. */
  duration: number
  /**
   * A cumulative reading that grew.
   *
   * The shared store keeps the first sample of an id, which is right for a
   * per-message duration and wrong for a revived run's cumulative window: this
   * asks the store to raise the stored value when the new one is larger.
   */
  raise?: boolean
}

/**
 * One renderer→main update. Samples are appended in batches; whole records
 * (backfill and imported origins) and the rare migrate/forget operations ride
 * the same call so one conversation's writes stay in order.
 */
export interface SessionTimingBatch {
  /** Whole records to merge into the shared store. Existing ids win. */
  merge?: Record<string, Partial<SessionTimingRecord>>
  samples?: SessionTimingSample[]
  /** A draft became its session file: move the draft's samples onto the file. */
  migrate?: { from: string; to: string }[]
  /** A conversation was deleted: drop its samples. */
  forget?: string[]
  /**
   * The sender's `MODEL_TIMING_VERSION`.
   *
   * Both renderer origins are the same build, but the file on disk may have
   * been written by an older one (the user updated the app). A measurement
   * boundary cannot be carried across a version bump — the journal's own
   * version rules drop the samples that boundary invalidated — so the shared
   * store starts over instead of merging samples it cannot judge.
   */
  modelTimingVersion?: number
  /**
   * The renderer folded the foreign `file://` entries it was handed.
   *
   * Only this confirmation consumes the one-shot origin import: a reply lost
   * to a reload must not leave the built app's records unimported forever.
   */
  confirmOriginImport?: boolean
}

export interface SessionTimingReadResult {
  /** The shared store's records, keyed by conversation session key. */
  sessions: Record<string, Partial<SessionTimingRecord>>
  /**
   * Raw `localStorage` entries the built app saved under the `file://` origin.
   *
   * Chromium keys `localStorage` by origin, so a launch from the Vite dev
   * server cannot read what a `loadFile` run stored. The main process reads
   * those entries once through a hidden `file://` page and hands them over so
   * the renderer folds them with its own journal and version rules.
   */
  foreignEntries?: [string, string][]
}
