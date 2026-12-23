/**
 * A reload reattaches to Pi's live run without restarting its clock.
 *
 * Pi runs in the main process; a renderer reload (the crash recovery's
 * `loadRenderer()`, a dev HMR rebuild, a reload the reader asked for) leaves
 * the agent working while the store that timed it is gone. The first event
 * afterwards used to reopen the run at `now`, so a 20-minute turn re-read
 * "Working 12s", and the usage line paired the whole turn's tokens with a
 * window that began at the reload — 180,820 tok/s on a real turn. The start is
 * a client fact, kept per conversation in `sessionStorage` (it survives the
 * reload of the same window and dies with the window); these pin the record,
 * the restored monotonic clock, and the wiring that writes, moves and clears it.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  RUN_CLOCK_KEY,
  forgetRunStart,
  migrateRunStart,
  recallRunStart,
  rememberRunStart,
  withRememberedRunStart
} from '../src/renderer/src/lib/run-clock'

const store = readFileSync(
  path.resolve(process.cwd(), 'src/renderer/src/store/useAppStore.ts'),
  'utf8'
)
const metrics = readFileSync(
  path.resolve(process.cwd(), 'src/renderer/src/lib/session-metrics.ts'),
  'utf8'
)

function fakeStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value)
    },
    removeItem: (key: string) => {
      values.delete(key)
    },
    values
  }
}

const session = 'C:\\Users\\me\\.pi\\agent\\sessions\\--E--Program-AI Benchmark--\\s.jsonl'

test('a run start round-trips through the window’s own storage', () => {
  const storage = fakeStorage()
  assert.equal(recallRunStart(session, storage), undefined, 'a fresh window saw no run')
  rememberRunStart(session, 1_700_000_000_000, storage)
  assert.equal(recallRunStart(session, storage), 1_700_000_000_000)
  assert.ok(storage.values.has(RUN_CLOCK_KEY), 'the record has one fixed key')
  forgetRunStart(session, storage)
  assert.equal(recallRunStart(session, storage), undefined)
  assert.equal(storage.values.has(RUN_CLOCK_KEY), false, 'an empty map leaves no record behind')
})

test('a record that cannot be trusted is not a run start', () => {
  const storage = fakeStorage({
    [RUN_CLOCK_KEY]: JSON.stringify({ [session]: 'soon', good: 5, zero: 0, bad: -1 })
  })
  assert.equal(recallRunStart(session, storage), undefined)
  assert.equal(recallRunStart('good', storage), 5)
  assert.equal(recallRunStart('zero', storage), undefined)
  assert.equal(recallRunStart('bad', storage), undefined)
  // A storage that refuses every call costs only the reading after a reload.
  const broken = {
    getItem: () => {
      throw new Error('denied')
    },
    setItem: () => {
      throw new Error('quota')
    },
    removeItem: () => {
      throw new Error('denied')
    }
  }
  rememberRunStart(session, 5, broken)
  assert.equal(recallRunStart(session, broken), undefined)
  assert.equal(withRememberedRunStart({ settled: false }, session, 1, 1, broken).startedAt, undefined)
})

test('the map is bounded, and the oldest start gives way', () => {
  const storage = fakeStorage()
  for (let index = 1; index <= 85; index += 1) rememberRunStart(`conversation-${index}`, index, storage)
  const oldest = recallRunStart('conversation-1', storage)
  assert.equal(oldest, undefined)
  assert.equal(recallRunStart('conversation-85', storage), 85)
})

test('a draft’s start belongs to the file it becomes', () => {
  const storage = fakeStorage()
  rememberRunStart('draft:abc', 1_000, storage)
  migrateRunStart('draft:abc', session, storage)
  assert.equal(recallRunStart('draft:abc', storage), undefined)
  assert.equal(recallRunStart(session, storage), 1_000)
  // Both keys already carrying a clock keeps the earlier — the true start.
  const both = fakeStorage()
  rememberRunStart('draft:abc', 2_000, both)
  rememberRunStart(session, 1_500, both)
  migrateRunStart('draft:abc', session, both)
  assert.equal(recallRunStart(session, both), 1_500)
})

test('a remembered start becomes this document’s monotonic clock', () => {
  const storage = fakeStorage()
  rememberRunStart(session, 1_000_000, storage)
  // The reader has been waiting 90 seconds when the reload happens.
  const run = withRememberedRunStart({ settled: false }, session, 1_090_000, 5_000, storage)
  assert.equal(run.startedAt, 1_000_000)
  assert.equal(run.startedMonotonicAt, 5_000 - 90_000, 'the age is subtracted, so the counter does not restart')
  // A run that already has a clock keeps it: the record is only a fallback.
  const measured = withRememberedRunStart(
    { settled: false, startedAt: 1_000_000, startedMonotonicAt: 42 },
    session,
    1_090_000,
    5_000,
    storage
  )
  assert.equal(measured.startedMonotonicAt, 42)
  // No record is no clock — never the moment of the reattach.
  const unknown = withRememberedRunStart({ settled: false }, 'elsewhere', 1_090_000, 5_000, storage)
  assert.equal(unknown.startedAt, undefined)
  assert.equal(unknown.startedMonotonicAt, undefined)
})

test('the store records a start where a run opens one, and clears it at the settle', () => {
  assert.match(
    store,
    /const mintsRun = \(!before\.runId && !before\.attached\) \|\|\s*before\.phase === 'idle' \|\| before\.settled/,
    'a run met in flight must not be re-minted with a fresh clock'
  )
  assert.match(store, /if \(mintsRun\) rememberRunStart\(threadKey\(canonicalKey\), startedAt\)/)
  assert.match(store, /if \(mintsRun\) rememberRunStart\(threadKey\(owner \?\? viewKeyOf\(get\(\)\) \?\? ''\), startedAt\)/)
  assert.match(store, /rememberRunStart\(threadKey\(timingKey\), now\)/, 'a goal round opens its own clock')
  assert.match(store, /forgetRunStart\(threadKey\(contextSessionKey \|\| settledKey \|\| viewKeyOf\(state\)\)\)/)
  assert.match(store, /migrateRunStart\(from, to\)/)
  assert.match(store, /forgetRunStart\(key\)/)
})

test('a reload reattaches the live run Pi is still doing, with no invented clock', () => {
  assert.match(
    store,
    /if \(state\?\.isStreaming === true\) \{/,
    'Pi\'s own state is the truth about a run this store has none of'
  )
  assert.match(store, /settled\.settled && settled\.outcome === undefined && settled\.durationMs === undefined/)
  assert.match(store, /withRememberedRunStart\(attachedBase, threadKey\(owner\)\)/)
  assert.match(store, /attached: true/)
  assert.match(store, /bindSet\(set, get, owner\)\(\{ isStreaming: true, run: attached \}\)/)
  // A restore reads Pi's state when its process is hot, so the adoption runs
  // at once rather than at the next event (which can be minutes away).
  assert.match(store, /const restoredKey = threadKey\(draftKeyOf\(get\(\)\)\)/)
  assert.match(store, /if \(await window\.pi\.runtime\.has\(restoredKey\)\)/)
  assert.match(store, /await get\(\)\.refreshState\(restoredKey, \{ allowRekey: false \}\)/)
})

test('a partial run window is never paired with the whole turn', () => {
  assert.match(
    metrics,
    /const partialLiveRun = run\.settled === false && run\.runId === undefined/,
    'the run the store met mid-flight has no id and no complete window'
  )
  assert.match(metrics, /!partialLiveRun && runWindowMs > 0/)
  assert.match(metrics, /paired === 0 && !partialLiveRun && legacyJournalMs > 0/)
  assert.match(store, /if \(generatedMs > 0 && state\.run\.runId !== undefined\)/)
})
