import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SessionTimingStore } from '../src/main/session-timing'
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
  try {
    const store = new SessionTimingStore(file)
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
