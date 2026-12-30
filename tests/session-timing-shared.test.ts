import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { app, BrowserWindow } from 'electron'
import { SessionTimingStore } from '../src/main/session-timing'
import { readFileOriginTimingEntries } from '../src/main/session-timing-origin'
import {
  exportSessionTimingSnapshot,
  flushTimingMirror,
  forgetSessionTiming,
  hydrateSessionTiming,
  importForeignSessionTiming,
  migrateSessionTiming,
  readSessionTiming,
  recordTtftDuration,
  resetSharedSessionTimingForTests,
  syncSharedSessionTiming
} from '../src/renderer/src/lib/session-timing'

const STORAGE_PREFIX = 'pi-desktop:session-timing:v1:'
const encode = (sessionKey: string) => `${STORAGE_PREFIX}${encodeURIComponent(sessionKey)}`

interface FakePi {
  sessionTiming?: {
    read: () => Promise<unknown>
    apply: (batch: unknown) => Promise<void>
  }
}

function installBrowser(pi?: FakePi['sessionTiming']): () => void {
  const values = new Map<string, string>()
  const localStorage = {
    get length() {
      return values.size
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value)
    },
    removeItem: (key: string) => {
      values.delete(key)
    }
  }
  const original = (globalThis as unknown as { window?: unknown }).window
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage, ...(pi ? { pi: { sessionTiming: pi } } : {}) }
  })
  resetSharedSessionTimingForTests()
  return () => {
    resetSharedSessionTimingForTests()
    if (original === undefined) delete (globalThis as unknown as { window?: unknown }).window
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: original })
  }
}

function freshTimingFile(): { file: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-desktop-session-timing-'))
  return {
    file: path.join(dir, 'session-timing.json'),
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  }
}

test('a revived run\'s cumulative generation sample raises the shared value', async () => {
  const { file, cleanup } = freshTimingFile()
  const sessionKey = 'C:/sessions/goal.jsonl'
  const id = 'user:0:1000:run-a'
  const store = new SessionTimingStore(file)
  try {
    await store.load()
    store.applySample({ sessionKey, field: 'generationWindowMs', id, duration: 1_000 })
    store.applySample({ sessionKey, field: 'generationOutputTokens', id, duration: 100 })
    store.applySample({ sessionKey, field: 'modelDurationsMs', id, duration: 800 })
    // A per-message duration keeps the first sample it was given.
    store.applySample({ sessionKey, field: 'modelDurationsMs', id, duration: 9_999 })

    // A revived run settles again with its cumulative reading.
    store.applySample({ sessionKey, field: 'generationWindowMs', id, duration: 1_800, raise: true })
    store.applySample({ sessionKey, field: 'generationOutputTokens', id, duration: 170, raise: true })
    // A stale smaller reading never shrinks it.
    store.applySample({ sessionKey, field: 'generationWindowMs', id, duration: 1_200, raise: true })

    const record = store.snapshot()[sessionKey]
    assert.equal(record.generationWindowMs[id], 1_800)
    assert.equal(record.generationOutputTokens[id], 170)
    assert.equal(record.modelDurationsMs[id], 800)

    // A whole-record merge follows the same rule for the cumulative fields.
    store.mergeRecords({
      [sessionKey]: {
        generationWindowMs: { [id]: 2_400 },
        generationOutputTokens: { [id]: 210 }
      }
    })
    const merged = store.snapshot()[sessionKey]
    assert.equal(merged.generationWindowMs[id], 2_400)
    assert.equal(merged.generationOutputTokens[id], 210)
  } finally {
    store.flushSync()
    cleanup()
  }
})

test('hydrating a raised sample updates a value this origin saw earlier', () => {
  const restore = installBrowser()
  try {
    const id = 'user:0:1000:run-a'
    hydrateSessionTiming({
      raised: {
        generationWindowMs: { [id]: 1_000 },
        generationOutputTokens: { [id]: 100 }
      }
    })
    assert.equal(readSessionTiming('raised').generationWindowMs[id], 1_000)
    hydrateSessionTiming({
      raised: {
        generationWindowMs: { [id]: 1_800 },
        generationOutputTokens: { [id]: 170 }
      }
    })
    assert.equal(readSessionTiming('raised').generationWindowMs[id], 1_800)
    assert.equal(readSessionTiming('raised').generationOutputTokens[id], 170)
  } finally {
    forgetSessionTiming('raised')
    restore()
  }
})

test('the shared store merges, moves, forgets and reloads across launches', async () => {
  const { file, cleanup } = freshTimingFile()
  try {
    const store = new SessionTimingStore(file)
    await store.load()
    assert.deepEqual({ ...store.snapshot() }, {})

    // A sample is written once; a repeated id does not overwrite it.
    store.applySample({ sessionKey: 'C:/sessions/a.jsonl', field: 'ttftDurationsMs', id: 'run-1', duration: 250 })
    store.applySample({ sessionKey: 'C:/sessions/a.jsonl', field: 'ttftDurationsMs', id: 'run-1', duration: 9_999 })
    // Whole records come from a renderer backfill; existing ids win.
    store.mergeRecords({
      'C:/sessions/b.jsonl': {
        modelDurationsMs: { 'turn-1': 800 },
        ttftDurationsMs: { 'run-2': 400 }
      }
    })
    // A draft becomes its session file.
    store.applySample({ sessionKey: 'draft:one', field: 'ttftDurationsMs', id: 'run-3', duration: 120 })
    store.migrate('draft:one', 'C:/sessions/c.jsonl')
    store.forget('C:/sessions/missing.jsonl')
    store.applyBatch({ samples: [{ sessionKey: '', field: 'ttftDurationsMs', id: 'x', duration: 1 }] })

    const snapshot = store.snapshot()
    assert.deepEqual(snapshot['C:/sessions/a.jsonl'].ttftDurationsMs, { 'run-1': 250 })
    assert.deepEqual(snapshot['C:/sessions/b.jsonl'].ttftDurationsMs, { 'run-2': 400 })
    assert.deepEqual(snapshot['C:/sessions/c.jsonl'].ttftDurationsMs, { 'run-3': 120 })
    assert.equal(snapshot['draft:one'], undefined)

    // The snapshot is a copy: a caller cannot mutate the store through it.
    snapshot['C:/sessions/a.jsonl'].ttftDurationsMs['run-1'] = 1
    assert.equal(store.snapshot()['C:/sessions/a.jsonl'].ttftDurationsMs['run-1'], 250)

    store.forget('C:/sessions/b.jsonl')
    store.flushSync()

    const reloaded = new SessionTimingStore(file)
    await reloaded.load()
    const loaded = reloaded.snapshot()
    assert.equal(loaded['C:/sessions/a.jsonl'].ttftDurationsMs['run-1'], 250)
    assert.equal(loaded['C:/sessions/b.jsonl'], undefined)
    assert.equal(loaded['C:/sessions/c.jsonl'].ttftDurationsMs['run-3'], 120)
  } finally {
    cleanup()
  }
})

test('an unreadable shared file starts empty instead of failing', async () => {
  const { file, cleanup } = freshTimingFile()
  try {
    writeFileSync(file, '{"version":1,"sessions":{"broken":', 'utf8')
    const store = new SessionTimingStore(file)
    await store.load()
    assert.deepEqual({ ...store.snapshot() }, {})
  } finally {
    cleanup()
  }
})

test('the shared store stays bounded and validates its batches', async () => {
  const { file, cleanup } = freshTimingFile()
  try {
    const store = new SessionTimingStore(file)
    await store.load()
    for (let index = 0; index < 205; index += 1) {
      store.applySample({
        sessionKey: `C:/sessions/${index}.jsonl`,
        field: 'ttftDurationsMs',
        id: 'run',
        duration: index
      })
    }
    assert.equal(Object.keys(store.snapshot()).length, 200)
    assert.equal(store.snapshot()['C:/sessions/4.jsonl'], undefined, 'the oldest records were trimmed')
    assert.ok(store.snapshot()['C:/sessions/204.jsonl'])

    store.applyBatch({ samples: [{ sessionKey: 'C:/sessions/204.jsonl', field: 'ttftDurationsMs', id: 'run2', duration: -1 }] })
    store.applyBatch({ migrate: [{ from: '', to: '' }] })
    store.applyBatch(null)
    assert.equal(store.snapshot()['C:/sessions/204.jsonl'].ttftDurationsMs.run2, undefined)
    // A dead store must not fire its debounce into a folder the fixture has
    // already removed.
    store.flushSync()
  } finally {
    cleanup()
  }
})

test('the built app records are parsed with this module journal and version rules', () => {
  const restore = installBrowser()
  try {
    const foreignKey = 'C:/sessions/foreign.jsonl'
    const key = encode(foreignKey)
    const base = JSON.stringify({
      modelTimingVersion: 10,
      modelDurationsMs: {},
      ttftDurationsMs: { 'run-1': 650 },
      toolDurationsMs: {},
      runDurationsMs: {},
      generationWindowMs: {}
    })
    const journal = JSON.stringify({ field: 'ttftDurationsMs', id: 'run-2', duration: 300 })
    assert.equal(
      importForeignSessionTiming([
        [key, base],
        [`${key}:journal:count`, '1'],
        [`${key}:journal:0`, journal]
      ]),
      true
    )
    assert.deepEqual(readSessionTiming(foreignKey).ttftDurationsMs, { 'run-1': 650, 'run-2': 300 })

    // A pre-v10 record keeps its other samples and drops the TTFT it measured
    // with the old run-level boundary.
    const legacyKey = 'C:/sessions/legacy.jsonl'
    const legacyStorageKey = encode(legacyKey)
    const legacyBase = JSON.stringify({
      modelTimingVersion: 9,
      modelDurationsMs: { 'turn-1': 500 },
      ttftDurationsMs: { stale: 269_388 },
      toolDurationsMs: {},
      runDurationsMs: {},
      generationWindowMs: {}
    })
    importForeignSessionTiming([
      [legacyStorageKey, legacyBase],
      [`${legacyStorageKey}:journal:count`, '1'],
      [
        `${legacyStorageKey}:journal:0`,
        JSON.stringify({ field: 'ttftDurationsMs', id: 'run-2', duration: 549_650 })
      ]
    ])
    const legacy = readSessionTiming(legacyKey)
    assert.deepEqual(legacy.ttftDurationsMs, {})
    assert.deepEqual(legacy.modelDurationsMs, { 'turn-1': 500 })
  } finally {
    restore()
  }
})

test('hydration joins records a panel may already have read', () => {
  const restore = installBrowser()
  try {
    const sessionKey = 'C:/sessions/reopened.jsonl'
    // The panel reads the conversation before the sync lands: the record is
    // cached empty, and the merge has to reach that cached instance.
    assert.deepEqual(readSessionTiming(sessionKey).ttftDurationsMs, {})
    assert.equal(
      hydrateSessionTiming({
        [sessionKey]: { ttftDurationsMs: { 'run-1': 250 } }
      }),
      true
    )
    assert.deepEqual(readSessionTiming(sessionKey).ttftDurationsMs, { 'run-1': 250 })
    // A second sync only adds what is missing; a local reading wins.
    recordTtftDuration(sessionKey, 'run-1', 111)
    hydrateSessionTiming({ [sessionKey]: { ttftDurationsMs: { 'run-1': 999, 'run-2': 320 } } })
    assert.deepEqual(readSessionTiming(sessionKey).ttftDurationsMs, { 'run-1': 250, 'run-2': 320 })
  } finally {
    restore()
  }
})

test('samples recorded in this origin are mirrored, and the origin exports them', () => {
  const applied: Array<{ samples?: unknown[]; migrate?: unknown[]; forget?: unknown[] }> = []
  const restore = installBrowser({
    read: async () => ({ sessions: {} }),
    apply: async (batch) => {
      applied.push(batch as { samples?: unknown[]; migrate?: unknown[]; forget?: unknown[] })
    }
  })
  try {
    const sessionKey = 'C:/sessions/live.jsonl'
    recordTtftDuration(sessionKey, 'run-1', 250)
    flushTimingMirror()
    assert.deepEqual(applied.at(-1)?.samples, [
      { sessionKey, field: 'ttftDurationsMs', id: 'run-1', duration: 250 }
    ])

    // The backfill carries what the origin's journal holds.
    const snapshot = exportSessionTimingSnapshot()
    assert.deepEqual(snapshot[sessionKey].ttftDurationsMs, { 'run-1': 250 })

    migrateSessionTiming('draft:2', 'C:/sessions/promoted.jsonl')
    flushTimingMirror()
    assert.deepEqual(applied.at(-1)?.migrate, [{ from: 'draft:2', to: 'C:/sessions/promoted.jsonl' }])

    forgetSessionTiming(sessionKey)
    flushTimingMirror()
    assert.deepEqual(applied.at(-1)?.forget, [sessionKey])
    assert.deepEqual(exportSessionTimingSnapshot()[sessionKey], undefined)
  } finally {
    restore()
  }
})

test('the startup sync reads the shared store and backfills it', async () => {
  const foreignKey = 'C:/sessions/foreign.jsonl'
  const key = encode(foreignKey)
  const foreignEntry = JSON.stringify({
    modelTimingVersion: 10,
    modelDurationsMs: {},
    ttftDurationsMs: { 'run-foreign': 700 },
    toolDurationsMs: {},
    runDurationsMs: {},
    generationWindowMs: {}
  })
  const applied: Array<{ merge?: Record<string, unknown> }> = []
  const restore = installBrowser({
    read: async () => ({
      sessions: {
        'C:/sessions/shared.jsonl': { ttftDurationsMs: { 'run-shared': 420 } }
      },
      foreignEntries: [[key, foreignEntry]]
    }),
    apply: async (batch) => {
      applied.push(batch as { merge?: Record<string, unknown> })
    }
  })
  try {
    const changed = await syncSharedSessionTiming()
    assert.equal(changed, true)
    assert.deepEqual(readSessionTiming('C:/sessions/shared.jsonl').ttftDurationsMs, {
      'run-shared': 420
    })
    assert.deepEqual(readSessionTiming(foreignKey).ttftDurationsMs, { 'run-foreign': 700 })
    // Both were pushed back so the other launch mode can read them next time.
    const backfill = applied.at(-1)?.merge ?? {}
    assert.ok(backfill['C:/sessions/shared.jsonl'])
    assert.ok(backfill[foreignKey])
    // The batch names its boundary and confirms the one-shot import, so the
    // store can align and stop offering the file-origin entries.
    const batch = applied.at(-1) as { modelTimingVersion?: number; confirmOriginImport?: boolean }
    assert.equal(batch.modelTimingVersion, 10)
    assert.equal(batch.confirmOriginImport, true)
  } finally {
    restore()
  }
})

test('a failed backfill does not turn a landed merge into a failure', async () => {
  const restore = installBrowser({
    read: async () => ({
      sessions: { 'C:/sessions/merged.jsonl': { ttftDurationsMs: { 'run-1': 380 } } }
    }),
    apply: async () => {
      throw new Error('the push failed')
    }
  })
  try {
    const changed = await syncSharedSessionTiming()
    assert.equal(changed, true)
    assert.deepEqual(readSessionTiming('C:/sessions/merged.jsonl').ttftDurationsMs, { 'run-1': 380 })
  } finally {
    restore()
  }
})

test('a model timing version change starts the shared union over', async () => {
  const { file, cleanup } = freshTimingFile()
  try {
    const store = new SessionTimingStore(file)
    await store.load()
    store.alignTimingVersion(10)
    store.applySample({ sessionKey: 'C:/sessions/a.jsonl', field: 'ttftDurationsMs', id: 'run-1', duration: 250 })
    store.markFileOriginSeeded()
    store.flushSync()

    const reloaded = new SessionTimingStore(file)
    await reloaded.load()
    assert.equal(reloaded.seededFromFileOrigin, true)
    assert.ok(reloaded.snapshot()['C:/sessions/a.jsonl'], 'the file carries the union and its version')

    // The same boundary keeps everything.
    reloaded.alignTimingVersion(10)
    assert.ok(reloaded.snapshot()['C:/sessions/a.jsonl'])

    // A batch from a new boundary drops the old union before its own records
    // and samples land — the ordering every real mirror batch takes.
    reloaded.applyBatch({
      modelTimingVersion: 11,
      merge: { 'C:/sessions/m.jsonl': { modelDurationsMs: { 'turn-1': 500 } } },
      samples: [{ sessionKey: 'C:/sessions/b.jsonl', field: 'ttftDurationsMs', id: 'run-2', duration: 90 }]
    })
    assert.equal(reloaded.seededFromFileOrigin, false)
    assert.equal(reloaded.snapshot()['C:/sessions/a.jsonl'], undefined)
    assert.ok(reloaded.snapshot()['C:/sessions/b.jsonl'])
    assert.ok(reloaded.snapshot()['C:/sessions/m.jsonl'])

    // A confirmation consumes the one-shot import; the flag is persisted.
    reloaded.applyBatch({ modelTimingVersion: 11, confirmOriginImport: true })
    reloaded.flushSync()
    const persisted = new SessionTimingStore(file)
    await persisted.load()
    assert.equal(persisted.seededFromFileOrigin, true)
  } finally {
    cleanup()
  }
})

test('a launch without the bridge (tests, an older preload) is not an error', async () => {
  const restore = installBrowser()
  try {
    assert.equal(await syncSharedSessionTiming(), false)
  } finally {
    restore()
  }
})

/**
 * A batch is a journal line, not a rewrite of the whole union.
 *
 * On a profile with a few thousand answers the shared file is 2.8 MB — one
 * session alone carries 280 KB of model durations — and every answer used to
 * rewrite all of it two hundred milliseconds after the batch. The batch goes to a
 * journal beside the payload, a restart applies it after the payload, and quit
 * folds it in.
 */
test('a batch is appended to a journal, and a restart applies it after the payload', async () => {
  const { file, cleanup } = freshTimingFile()
  try {
    const store = new SessionTimingStore(file)
    await store.load()
    store.applyBatch({
      samples: [{ sessionKey: 'C:/a.jsonl', field: 'ttftDurationsMs', id: 'run-1', duration: 900 }]
    })
    await store.save()
    assert.equal(existsSync(file), false, 'a batch rewrote the whole payload')
    assert.ok(existsSync(`${file}.journal`), 'the batch was not journalled')

    // A restart reads the payload (none yet) and then the journal.
    const restarted = new SessionTimingStore(file)
    await restarted.load()
    assert.deepEqual(restarted.snapshot()['C:/a.jsonl']?.ttftDurationsMs, { 'run-1': 900 })

    // Quit folds: the payload carries both batches and the journal is dropped.
    restarted.applyBatch({
      samples: [{ sessionKey: 'C:/a.jsonl', field: 'ttftDurationsMs', id: 'run-2', duration: 700 }]
    })
    restarted.flushSync()
    assert.ok(existsSync(file), 'the quit flush wrote no payload')
    assert.equal(existsSync(`${file}.journal`), false, 'the journal survived the fold')
    const folded = new SessionTimingStore(file)
    await folded.load()
    assert.deepEqual(folded.snapshot()['C:/a.jsonl']?.ttftDurationsMs, { 'run-1': 900, 'run-2': 700 })
  } finally {
    cleanup()
  }
})

test('a torn journal line is skipped and the rest still applies', async () => {
  const { file, cleanup } = freshTimingFile()
  try {
    writeFileSync(
      `${file}.journal`,
      JSON.stringify({ samples: [{ sessionKey: 'C:/a.jsonl', field: 'ttftDurationsMs', id: 'run-1', duration: 900 }] }) +
        '\n{"samples":[{"sessionKey":"C:/a.jsonl","field":"tt',
      'utf8'
    )
    const store = new SessionTimingStore(file)
    await store.load()
    assert.deepEqual(store.snapshot()['C:/a.jsonl']?.ttftDurationsMs, { 'run-1': 900 })
  } finally {
    cleanup()
  }
})

/**
 * A long chat's union entry is bounded, and it keeps what a reader can reach.
 *
 * The renderer keeps 128 samples a session, so the union's entries past that are
 * transferred over the bridge at every launch and used by nobody: the real
 * profile's union was 59 324 entries — 2.8 MB — with one chat alone carrying
 * 5 838 model durations. The newest entries are kept, in recording order.
 */
test('a session keeps its newest 128 entries per field in the shared union', async () => {
  const { file, cleanup } = freshTimingFile()
  const store = new SessionTimingStore(file)
  try {
    await store.load()
    const samples = Array.from({ length: 200 }, (_unused, index) => ({
      sessionKey: 'C:/long.jsonl',
      field: 'modelDurationsMs',
      id: `turn-${String(index).padStart(3, '0')}`,
      duration: index
    }))
    store.applyBatch({ samples })
    const keys = Object.keys(store.snapshot()['C:/long.jsonl']?.modelDurationsMs ?? {})
    assert.equal(keys.length, 128, 'the union is not bounded per session')
    assert.equal(keys[0], 'turn-072', 'the oldest entries were not the ones dropped')
    assert.equal(keys[keys.length - 1], 'turn-199')
  } finally {
    store.flushSync()
    cleanup()
  }
})

test('SessionTimingStore.save serializes concurrent saves and preserves batches and header flags arriving mid-write', async (t) => {
  const { file, cleanup } = freshTimingFile()
  const store = new SessionTimingStore(file)
  t.after(() => {
    store.flushSync()
    cleanup()
  })

  await store.load()

  // 1. A batch pushed while `appendFile` is in flight must NOT be dropped by clearing pendingBatches.
  const origAppend = fsPromises.appendFile
  let appendIntercepted = false
  let releaseAppend!: () => void
  const appendGate = new Promise<void>((resolve) => { releaseAppend = resolve })
  const appendEntered = new Promise<void>((resolve) => {
    const mocked = t.mock.method(
      fsPromises,
      'appendFile',
      async (target: Parameters<typeof origAppend>[0], data: Parameters<typeof origAppend>[1], opts?: Parameters<typeof origAppend>[2]) => {
        if (!appendIntercepted && String(target) === `${file}.journal`) {
          appendIntercepted = true
          resolve()
          await appendGate
        }
        return (origAppend as (...a: unknown[]) => Promise<void>)(target, data, opts)
      }
    )
    t.after(() => { mocked.mock.restore(); syncBuiltinESMExports() })
    syncBuiltinESMExports()
  })

  store.applyBatch({ samples: [{ sessionKey: 'C:/race.jsonl', field: 'ttftDurationsMs', id: 'b1', duration: 100 }] })
  const firstSave = store.save()
  await appendEntered

  // Batch b2 arrives while b1 is mid-appendFile, and a concurrent save() is called.
  store.applyBatch({ samples: [{ sessionKey: 'C:/race.jsonl', field: 'ttftDurationsMs', id: 'b2', duration: 200 }] })
  const secondSave = store.save()
  releaseAppend()
  await Promise.all([firstSave, secondSave])

  const afterJournal = new SessionTimingStore(file)
  await afterJournal.load()
  assert.deepEqual(afterJournal.snapshot()['C:/race.jsonl']?.ttftDurationsMs, { b1: 100, b2: 200 })

  // 2. A batch AND header flag arriving while a whole-file `writeFile` is in flight must NOT be lost
  //    or wiped when the first whole write finishes.
  const origWrite = fsPromises.writeFile
  let writeIntercepted = false
  let releaseWrite!: () => void
  const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve })
  const writeEntered = new Promise<void>((resolve) => {
    const mocked = t.mock.method(
      fsPromises,
      'writeFile',
      async (target: Parameters<typeof origWrite>[0], data: Parameters<typeof origWrite>[1], opts?: Parameters<typeof origWrite>[2]) => {
        if (!writeIntercepted && String(target).startsWith(`${file}.`) && String(target).endsWith('.tmp')) {
          writeIntercepted = true
          resolve()
          await writeGate
        }
        return (origWrite as (...a: unknown[]) => Promise<void>)(target, data, opts)
      }
    )
    t.after(() => { mocked.mock.restore(); syncBuiltinESMExports() })
    syncBuiltinESMExports()
  })

  store.alignTimingVersion(10)
  store.applyBatch({ samples: [{ sessionKey: 'C:/race.jsonl', field: 'ttftDurationsMs', id: 'w1', duration: 300 }] })
  const wholeSave = store.save()
  await writeEntered

  // While whole-write #1 is suspended in writeFile, both a new batch and `markFileOriginSeeded` land.
  store.applyBatch({ samples: [{ sessionKey: 'C:/race.jsonl', field: 'ttftDurationsMs', id: 'w2', duration: 400 }] })
  store.markFileOriginSeeded()
  const concurrentSave = store.save()
  releaseWrite()
  await Promise.all([wholeSave, concurrentSave])

  const persisted = JSON.parse(readFileSync(file, 'utf8')) as { fileOriginSeeded?: boolean; timingVersion?: number }
  assert.equal(persisted.timingVersion, 10)
  assert.equal(persisted.fileOriginSeeded, true, 'header flag mutated mid-write must persist')
  const reloaded = new SessionTimingStore(file)
  await reloaded.load()
  assert.deepEqual(reloaded.snapshot()['C:/race.jsonl']?.ttftDurationsMs, { w1: 300, w2: 400 })

  // 3. Multiple queued save() waiters must loop on `while (this.inFlightSave)` so waiter #3
  //    neither returns early while waiter #2 is still writing nor starts a concurrent write
  //    when a mutation arrives after save #1 fails with `dirty === true`.
  let activeWrites = 0
  let maxConcurrentWrites = 0
  let writeAttempt = 0
  let releaseFail!: () => void
  const failGate = new Promise<void>((resolve) => { releaseFail = resolve })
  let markFirstEntered!: () => void
  const firstEntered = new Promise<void>((resolve) => { markFirstEntered = resolve })
  let releaseRetry!: () => void
  const retryGate = new Promise<void>((resolve) => { releaseRetry = resolve })
  let markRetryEntered!: () => void
  const retryEntered = new Promise<void>((resolve) => { markRetryEntered = resolve })

  const origMkdir = fsPromises.mkdir
  let injectedBeforeThirdResumes = false
  const mkdirMock = t.mock.method(
    fsPromises,
    'mkdir',
    async (target: Parameters<typeof origMkdir>[0], opts?: Parameters<typeof origMkdir>[1]) => {
      // On waiter #2's retry after attempt #1 failed, mutate `store` before waiter #3 resumes
      // from `await run1` so `this.dirty` flips back to true while `run2` is in flight.
      if (writeAttempt === 1 && !injectedBeforeThirdResumes) {
        injectedBeforeThirdResumes = true
        store.applyBatch({ samples: [{ sessionKey: 'C:/race.jsonl', field: 'ttftDurationsMs', id: 'w3', duration: 500 }] })
      }
      return (origMkdir as (...a: unknown[]) => Promise<string | undefined>)(target, opts)
    }
  )
  const writeMock2 = t.mock.method(
    fsPromises,
    'writeFile',
    async (target: Parameters<typeof origWrite>[0], data: Parameters<typeof origWrite>[1], opts?: Parameters<typeof origWrite>[2]) => {
      if (String(target).startsWith(`${file}.`) && String(target).endsWith('.tmp')) {
        writeAttempt += 1
        activeWrites += 1
        maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites)
        try {
          if (writeAttempt === 1) {
            markFirstEntered()
            await failGate
            throw new Error('simulated transient write error')
          }
          if (writeAttempt === 2) {
            markRetryEntered()
            await retryGate
          }
          return await (origWrite as (...a: unknown[]) => Promise<void>)(target, data, opts)
        } finally {
          activeWrites -= 1
        }
      }
      return (origWrite as (...a: unknown[]) => Promise<void>)(target, data, opts)
    }
  )
  t.after(() => {
    mkdirMock.mock.restore()
    writeMock2.mock.restore()
    syncBuiltinESMExports()
  })
  syncBuiltinESMExports()

  store.alignTimingVersion(11)
  const save1 = store.save()
  await firstEntered
  const save2 = store.save()
  const save3 = store.save()
  let save3Settled = false
  void save3.then(() => { save3Settled = true })

  // Fail save1 -> waiter #2 starts run2 and pauses inside writeFile #2.
  releaseFail()
  await retryEntered
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(save3Settled, false, 'waiter #3 must wait for waiter #2 run to finish')
  assert.equal(maxConcurrentWrites, 1, 'waiter #3 must not start a concurrent write alongside waiter #2')

  releaseRetry()
  await Promise.all([save1, save2, save3])
  assert.equal(save3Settled, true)
  assert.equal(maxConcurrentWrites, 1)

  const afterTriple = new SessionTimingStore(file)
  await afterTriple.load()
  assert.equal(afterTriple.snapshot()['C:/race.jsonl']?.ttftDurationsMs?.w3, 500)
})

test('readFileOriginTimingEntries does not emit an unhandled rejection when the 4s timeout destroys the window', async (t) => {
  const prevUrl = process.env.ELECTRON_RENDERER_URL
  const origGetPath = app.getPath
  const temp = mkdtempSync(path.join(tmpdir(), 'pi-timing-origin-'))
  process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173'
  ;(app as unknown as { getPath: (name: string) => string }).getPath = () => temp

  const proto = BrowserWindow.prototype as unknown as Record<string, unknown>
  const savedProto = {
    loadFile: proto.loadFile,
    destroy: proto.destroy,
    isDestroyed: proto.isDestroyed,
    webContents: proto.webContents
  }
  let rejectExecute!: (err: Error) => void
  let markExecuted!: () => void
  const executed = new Promise<void>((resolve) => {
    markExecuted = resolve
  })
  let destroyed = false
  proto.loadFile = async () => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
  }
  proto.isDestroyed = () => destroyed
  proto.destroy = () => {
    destroyed = true
    rejectExecute(new Error('Render frame was disposed before WebFrameMain could be accessed'))
  }
  proto.webContents = {
    executeJavaScript: () =>
      new Promise((_resolve, reject) => {
        rejectExecute = reject
        markExecuted()
      })
  }

  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => {
    t.mock.timers.reset()
    process.off('unhandledRejection', onUnhandled)
    if (prevUrl === undefined) delete process.env.ELECTRON_RENDERER_URL
    else process.env.ELECTRON_RENDERER_URL = prevUrl
    ;(app as unknown as { getPath: typeof origGetPath }).getPath = origGetPath
    for (const [k, v] of Object.entries(savedProto)) {
      if (v === undefined) delete proto[k]
      else proto[k] = v
    }
    rmSync(temp, { recursive: true, force: true })
  })

  const reading = readFileOriginTimingEntries('pi-desktop:session-timing:v1:')
  // Wait for mkdtemp/writeFile/loadFile/executeJavaScript to arm the 4s fake timeout.
  await executed
  assert.ok(rejectExecute, 'executeJavaScript should have started')
  t.mock.timers.tick(4_500)
  t.mock.timers.reset()
  const result = await reading
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(result, undefined)
  assert.equal(destroyed, true)
  assert.deepEqual(unhandled, [], 'orphaned executeJavaScript rejection after timeout must not be unhandled')
})
