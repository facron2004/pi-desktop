import { monotonicNow } from './session-timing'

/**
 * When a conversation's live run began, so a reload can keep counting.
 *
 * Pi lives in the main process: a renderer reload (the crash recovery's
 * `loadRenderer()`, a dev HMR rebuild, a reload the reader asked for) leaves
 * the agent working while the store that timed it is gone. The first event
 * that arrives afterwards used to revive a run with no history, and the live
 * summary invented its start at that moment — a 20-minute turn re-read
 * "Working 12s" and the usage line paired the whole turn's tokens with a
 * window that began at the reload (180,820 tok/s on a real turn). The start is
 * a client fact, so it is kept in `sessionStorage` beside the place a reload
 * returns to: it survives the reload of the same window and dies with it.
 */
type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export const RUN_CLOCK_KEY = 'pi-desktop.run-clock.v1'

/** Conversations remembered at once; the oldest start gives way. */
const MAX_RUN_CLOCKS = 80

function defaultStorage(): StorageLike | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    return null
  }
}

function readAll(storage: StorageLike): Record<string, number> {
  try {
    const raw = storage.getItem(RUN_CLOCK_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const clocks: Record<string, number> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key) continue
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue
      clocks[key] = value
    }
    return clocks
  } catch {
    return {}
  }
}

function writeAll(storage: StorageLike, clocks: Record<string, number>): void {
  try {
    const entries = Object.entries(clocks)
    if (entries.length === 0) {
      storage.removeItem(RUN_CLOCK_KEY)
      return
    }
    if (entries.length > MAX_RUN_CLOCKS) {
      // The map is bounded so a long-lived window does not accumulate one
      // record per conversation it ever visited. The oldest start goes first:
      // a run that began longest ago is the least likely to still be live.
      entries.sort((a, b) => b[1] - a[1])
      for (const [key] of entries.slice(MAX_RUN_CLOCKS)) delete clocks[key]
    }
    storage.setItem(RUN_CLOCK_KEY, JSON.stringify(clocks))
  } catch {
    /* a full or unavailable storage costs only the reading after a reload */
  }
}

function normalKey(key: string | undefined): string {
  return typeof key === 'string' ? key.trim() : ''
}

/** Record the wall clock at which `key`'s run began. */
export function rememberRunStart(
  key: string | undefined,
  startedAt: number,
  storage: StorageLike | null = defaultStorage()
): void {
  const sessionKey = normalKey(key)
  if (!storage || !sessionKey) return
  if (!Number.isFinite(startedAt) || startedAt <= 0) return
  const clocks = readAll(storage)
  if (clocks[sessionKey] === startedAt) return
  clocks[sessionKey] = startedAt
  writeAll(storage, clocks)
}

/** The recorded start of `key`'s run, or undefined when this window never saw one. */
export function recallRunStart(
  key: string | undefined,
  storage: StorageLike | null = defaultStorage()
): number | undefined {
  const sessionKey = normalKey(key)
  if (!storage || !sessionKey) return undefined
  const startedAt = readAll(storage)[sessionKey]
  return typeof startedAt === 'number' ? startedAt : undefined
}

/** The conversation is gone (or its run's start is): forget its clock. */
export function forgetRunStart(
  key: string | undefined,
  storage: StorageLike | null = defaultStorage()
): void {
  const sessionKey = normalKey(key)
  if (!storage || !sessionKey) return
  const clocks = readAll(storage)
  if (!(sessionKey in clocks)) return
  delete clocks[sessionKey]
  writeAll(storage, clocks)
}

/** A draft became its session file: the run's start belongs to the same conversation. */
export function migrateRunStart(
  from: string | undefined,
  to: string | undefined,
  storage: StorageLike | null = defaultStorage()
): void {
  const source = normalKey(from)
  const target = normalKey(to)
  if (!storage || !source || !target || source === target) return
  const clocks = readAll(storage)
  const startedAt = clocks[source]
  if (startedAt === undefined) return
  delete clocks[source]
  // The earlier start is the true one if both keys already carry a clock (a
  // draft resumed after its file was written once).
  clocks[target] = clocks[target] === undefined ? startedAt : Math.min(clocks[target], startedAt)
  writeAll(storage, clocks)
}

/**
 * Give a run met mid-flight the clock this window remembers for it.
 *
 * A run that a reload reattached to has no `startedMonotonicAt` (that clock is
 * the page's own and died with the old document), so the wall clock start is
 * turned back into a monotonic one by subtracting the age it reports. A run
 * with no recorded start keeps no clock at all: the live summary then says it
 * is working without inventing a moment it began.
 */
export function withRememberedRunStart<T extends { startedAt?: number; startedMonotonicAt?: number }>(
  run: T,
  key: string | undefined,
  now: number = Date.now(),
  monotonic: number = monotonicNow(),
  storage: StorageLike | null = defaultStorage()
): T {
  if (run.startedAt !== undefined || run.startedMonotonicAt !== undefined) return run
  const startedAt = recallRunStart(key, storage)
  if (startedAt === undefined) return run
  return {
    ...run,
    startedAt,
    startedMonotonicAt: monotonic - Math.max(0, now - startedAt)
  }
}
