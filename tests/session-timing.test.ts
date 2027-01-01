import test from 'node:test'
import assert from 'node:assert/strict'
import {
  forgetSessionTiming,
  migrateSessionTiming,
  pruneSessionTimingStorage,
  recordGenerationWindow,
  readSessionTiming,
  recordModelDuration,
  recordRunDuration,
  recordToolDuration,
  recordTtftDuration,
  userTimingDuration
} from '../src/renderer/src/lib/session-timing'

function installStorage(): () => void {
  const values = new Map<string, string>()
  const original = (globalThis as unknown as { window?: unknown }).window
  const localStorage = {
    get length() { return values.size },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key)
  }
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage }
  })
  return () => {
    if (original === undefined) delete (globalThis as unknown as { window?: unknown }).window
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: original })
  }
}

test('timing samples are deduplicated and migrate from a draft to its session file', () => {
  const restore = installStorage()
  try {
    recordModelDuration('draft:1', 'turn-1', 1_200)
    recordModelDuration('draft:1', 'turn-1', 9_000)
    recordTtftDuration('draft:1', 'run-1', 650)
    recordToolDuration('draft:1', 'call-1', 300)
    recordGenerationWindow('draft:1', 1_700_000_000_000, 2_500, 120)

    migrateSessionTiming('draft:1', 'C:/sessions/session.jsonl')

    assert.deepEqual(readSessionTiming('draft:1'), {
      modelDurationsMs: {},
      ttftDurationsMs: {},
      toolDurationsMs: {},
      runDurationsMs: {},
      generationWindowMs: {},
      generationOutputTokens: {}
    })
    assert.deepEqual(readSessionTiming('C:/sessions/session.jsonl'), {
      modelDurationsMs: { 'turn-1': 1_200 },
      ttftDurationsMs: { 'run-1': 650 },
      toolDurationsMs: { 'call-1': 300 },
      runDurationsMs: {},
      generationWindowMs: { '1700000000000': 2_500 },
      generationOutputTokens: { '1700000000000': 120 }
    })
  } finally {
    restore()
  }
})

test('pre-v4 timing records drop duration samples measured against the wall clock', () => {
  const restore = installStorage()
  const sessionKey = 'C:/sessions/legacy.jsonl'
  const storageKey = `pi-desktop:session-timing:v1:${encodeURIComponent(sessionKey)}`
  try {
    const store = (globalThis as unknown as { window: { localStorage: Storage } }).window.localStorage
    store.setItem(storageKey, JSON.stringify({
      modelDurationsMs: { oldTurn: 19_882_000 },
      ttftDurationsMs: { oldRun: 1_200 },
      toolDurationsMs: { oldCall: 300 }
    }))

    // Version 1 measured model time against the wall clock. Every field in
    // this record was also wall-clock measured before v4.
    assert.deepEqual(readSessionTiming(sessionKey), {
      modelDurationsMs: {},
      ttftDurationsMs: {},
      toolDurationsMs: {},
      runDurationsMs: {},
      generationWindowMs: {},
      generationOutputTokens: {}
    })

    // Version 3 kept monotonic model timing, but other duration fields still
    // used Date.now and are discarded during the v4 migration.
    forgetSessionTiming(sessionKey)
    store.setItem(storageKey, JSON.stringify({
      modelTimingVersion: 3,
      modelDurationsMs: { keptTurn: 1_200 },
      legacyModelDurationsMs: { oldTurn: 19_882_000 },
      ttftDurationsMs: { oldRun: 1_200 },
      toolDurationsMs: { oldCall: 300 },
      runDurationsMs: { '1': 800 },
      generationWindowMs: { '1': 600 }
    }))
    assert.deepEqual(readSessionTiming(sessionKey), {
      modelDurationsMs: { keptTurn: 1_200 },
      ttftDurationsMs: {},
      toolDurationsMs: {},
      runDurationsMs: {},
      generationWindowMs: {},
      generationOutputTokens: {}
    })

    recordModelDuration(sessionKey, 'newTurn', 800)
    const saved = JSON.parse(store.getItem(storageKey)!) as Record<string, unknown>
    assert.equal(saved.modelTimingVersion, 10)
    assert.equal(saved.legacyModelDurationsMs, undefined)
    assert.deepEqual(readSessionTiming(sessionKey).modelDurationsMs, {
      keptTurn: 1_200,
      newTurn: 800
    })
  } finally {
    restore()
  }
})

test('v6 TTFT samples are dropped while other monotonic timings survive migration', () => {
  const restore = installStorage()
  const sessionKey = 'C:/sessions/old-text-ttft.jsonl'
  const storageKey = `pi-desktop:session-timing:v1:${encodeURIComponent(sessionKey)}`
  try {
    const store = (globalThis as unknown as { window: { localStorage: Storage } }).window.localStorage
    store.setItem(storageKey, JSON.stringify({
      modelTimingVersion: 6,
      modelDurationsMs: { turn1: 530_000 },
      ttftDurationsMs: { run1: 526_000 },
      toolDurationsMs: { call1: 12_000 },
      runDurationsMs: { '1': 540_000 },
      generationWindowMs: { '1': 510_000 }
    }))
    assert.deepEqual(readSessionTiming(sessionKey), {
      modelDurationsMs: { turn1: 530_000 },
      ttftDurationsMs: {},
      toolDurationsMs: { call1: 12_000 },
      runDurationsMs: { '1': 540_000 },
      generationWindowMs: { '1': 510_000 },
      generationOutputTokens: {}
    })
    recordTtftDuration(sessionKey, 'run2', 250)
    assert.deepEqual(JSON.parse(store.getItem(storageKey)!).ttftDurationsMs, { run2: 250 })
    assert.equal(JSON.parse(store.getItem(storageKey)!).modelTimingVersion, 10)
  } finally {
    forgetSessionTiming(sessionKey)
    restore()
  }
})

test('v9 TTFT samples are dropped from the snapshot and the journal', () => {
  const restore = installStorage()
  const sessionKey = 'C:/sessions/v9-ttft.jsonl'
  const storageKey = `pi-desktop:session-timing:v1:${encodeURIComponent(sessionKey)}`
  try {
    const store = (globalThis as unknown as { window: { localStorage: Storage } }).window.localStorage
    store.setItem(storageKey, JSON.stringify({
      modelTimingVersion: 9,
      modelDurationsMs: { turn1: 900 },
      ttftDurationsMs: { staleRun: 269_388 }
    }))
    store.setItem(`${storageKey}:journal:count`, '2')
    store.setItem(`${storageKey}:journal:0`, JSON.stringify({
      field: 'ttftDurationsMs', id: 'run-2', duration: 549_650
    }))
    store.setItem(`${storageKey}:journal:1`, JSON.stringify({
      field: 'toolDurationsMs', id: 'call-1', duration: 1_200
    }))

    assert.deepEqual(readSessionTiming(sessionKey), {
      modelDurationsMs: { turn1: 900 },
      ttftDurationsMs: {},
      toolDurationsMs: { 'call-1': 1_200 },
      runDurationsMs: {},
      generationWindowMs: {},
      generationOutputTokens: {}
    })

    recordTtftDuration(sessionKey, 'run-3', 320)
    const saved = JSON.parse(store.getItem(storageKey)!)
    assert.equal(saved.modelTimingVersion, 10)
    assert.deepEqual(saved.ttftDurationsMs, { 'run-3': 320 })
    assert.equal(saved.modelDurationsMs.turn1, 900, 'the v9 journal is folded before upgrade')
    assert.equal(store.getItem(`${storageKey}:journal:0`), null)
    assert.equal(store.getItem(`${storageKey}:journal:count`), null)
  } finally {
    forgetSessionTiming(sessionKey)
    restore()
  }
})

test('a new session does not enumerate timing keys before its first snapshot', () => {
  const restore = installStorage()
  const sessionKey = 'C:/sessions/first-sample.jsonl'
  try {
    const store = (globalThis as unknown as { window: { localStorage: Storage } }).window.localStorage
    let keyReads = 0
    const originalKey = store.key.bind(store)
    store.key = (index: number) => {
      keyReads += 1
      return originalKey(index)
    }

    recordModelDuration(sessionKey, 'turn-1', 1_200)

    assert.equal(keyReads, 0, 'an empty session has no appended samples to discover')
    assert.equal(store.length, 1, 'the first sample creates the versioned snapshot')
  } finally {
    forgetSessionTiming(sessionKey)
    restore()
  }
})

test('timing reads are served from memory while the transcript streams', () => {
  const restore = installStorage()
  const sessionKey = 'C:/sessions/streaming.jsonl'
  try {
    const store = (globalThis as unknown as { window: { localStorage: Storage } }).window.localStorage
    let reads = 0
    const originalGet = store.getItem.bind(store)
    store.getItem = (key: string) => {
      reads += 1
      return originalGet(key)
    }
    recordRunDuration(sessionKey, 1_700_000_000_000, 1_200)
    assert.equal(reads, 1, 'the first sample reads the stored record once')

    assert.deepEqual(readSessionTiming(sessionKey).runDurationsMs, {
      '1700000000000': 1_200
    })
    readSessionTiming(sessionKey)
    assert.equal(reads, 1, 'later reads come from memory, not localStorage')
  } finally {
    restore()
  }
})

test('restores a unique timing sample when a long-session tail shifts its user ordinal', () => {
  const durations = { 'user:42:1700000000000': 1_200 }
  assert.equal(userTimingDuration(durations, 1_700_000_000_000, 0, 1), 1_200)
})

test('does not guess between timing samples with the same timestamp', () => {
  const durations = {
    'user:42:1700000000000': 1_200,
    'user:43:1700000000000': 1_500
  }
  assert.equal(userTimingDuration(durations, 1_700_000_000_000, 0, 2), undefined)
  assert.equal(userTimingDuration(durations, 1_700_000_000_000, 43, 2), 1_500)
})

test('does not apply one saved sample to another user message with the same timestamp', () => {
  const durations = { 'user:42:1700000000000': 1_200 }
  assert.equal(userTimingDuration(durations, 1_700_000_000_000, 43, 2), undefined)
})

test('a prompt\'s timing samples add every run recorded under it', () => {
  // A Goal Mode turn settles once per round; each round's window is its own
  // entry under the prompt, so the turn's reading is their sum — not the first
  // round's sample with the rest silently outnumbering it.
  const durations = {
    'user:42:1700000000000': 1_200,
    'user:42:1700000000000:run-a': 800,
    'user:42:1700000000000:run-b': 400
  }
  assert.equal(userTimingDuration(durations, 1_700_000_000_000, 42, 1), 2_400)
  // A bounded tail can renumber the prompts; the timestamp still names one turn.
  assert.equal(userTimingDuration(durations, 1_700_000_000_000, 0, 1), 2_400)
})

test('a generation window is recorded per run under its prompt', () => {
  const restore = installStorage()
  const sessionKey = 'C:/sessions/goal.jsonl'
  try {
    recordGenerationWindow(sessionKey, 1_700_000_000_000, 1_000, 100, 0, 'run-a')
    recordGenerationWindow(sessionKey, 1_700_000_000_000, 1_500, 200, 0, 'run-b')
    // A revived run settles again with its cumulative reading: the larger
    // window and the larger token count replace the shorter ones together, and
    // a stale smaller reading never shrinks them.
    recordGenerationWindow(sessionKey, 1_700_000_000_000, 1_800, 170, 0, 'run-a')
    recordGenerationWindow(sessionKey, 1_700_000_000_000, 1_200, 140, 0, 'run-a')
    const record = readSessionTiming(sessionKey)
    assert.deepEqual(record.generationWindowMs, {
      'user:0:1700000000000:run-a': 1_800,
      'user:0:1700000000000:run-b': 1_500
    })
    assert.deepEqual(record.generationOutputTokens, {
      'user:0:1700000000000:run-a': 170,
      'user:0:1700000000000:run-b': 200
    })
  } finally {
    forgetSessionTiming(sessionKey)
    restore()
  }
})

test('new timing samples append without rewriting the full session snapshot', () => {
  const restore = installStorage()
  const sessionKey = 'C:/sessions/long-running.jsonl'
  const storageKey = `pi-desktop:session-timing:v1:${encodeURIComponent(sessionKey)}`
  try {
    const store = (globalThis as unknown as { window: { localStorage: Storage } }).window.localStorage
    recordModelDuration(sessionKey, 'turn-1', 1_200)
    const snapshot = store.getItem(storageKey)
    assert.ok(snapshot)

    recordModelDuration(sessionKey, 'turn-2', 1_400)

    assert.equal(store.getItem(storageKey), snapshot, 'later samples do not serialize the growing record again')
    assert.equal(store.length, 3, 'the additional duration uses one indexed sample and its count')
    assert.deepEqual(readSessionTiming(sessionKey).modelDurationsMs, {
      'turn-1': 1_200,
      'turn-2': 1_400
    })
    recordModelDuration(sessionKey, 'turn-3', 1_600)
    assert.equal(JSON.parse(store.getItem(storageKey)!).modelTimingVersion, 10)
    assert.equal(store.getItem(`${storageKey}:sample:modelDurationsMs:turn-2`), null)
    assert.deepEqual(readSessionTiming(sessionKey).modelDurationsMs, {
      'turn-1': 1_200,
      'turn-2': 1_400,
      'turn-3': 1_600
    })
  } finally {
    restore()
  }
})

test('timing journals compact into snapshots instead of growing without bound', () => {
  const restore = installStorage()
  const sessionKey = 'C:/sessions/compacted.jsonl'
  const storageKey = `pi-desktop:session-timing:v1:${encodeURIComponent(sessionKey)}`
  try {
    const store = (globalThis as unknown as { window: { localStorage: Storage } }).window.localStorage
    for (let index = 0; index < 257; index += 1) {
      recordModelDuration(sessionKey, `turn-${index}`, 1_000 + index)
    }

    const saved = JSON.parse(store.getItem(storageKey)!) as { modelDurationsMs: Record<string, number> }
    assert.equal(Object.keys(saved.modelDurationsMs).length, 257, 'compaction preserves every timing sample')
    assert.equal(store.length, 1, 'compaction folds the journal into the session snapshot')
    assert.equal(store.getItem(`${storageKey}:journal:count`), null)
  } finally {
    forgetSessionTiming(sessionKey)
    restore()
  }
})

test('an indexed sample survives an interrupted count update', () => {
  const restore = installStorage()
  const sessionKey = 'C:/sessions/journal-interrupted.jsonl'
  const key = `pi-desktop:session-timing:v1:${encodeURIComponent(sessionKey)}`
  try {
    const store = (globalThis as unknown as { window: { localStorage: Storage } }).window.localStorage
    store.setItem(key, JSON.stringify({ modelTimingVersion: 9 }))
    store.setItem(`${key}:journal:count`, '0')
    store.setItem(`${key}:journal:0`, JSON.stringify({
      field: 'modelDurationsMs',
      id: 'turn-1',
      duration: 1_200
    }))

    assert.deepEqual(readSessionTiming(sessionKey).modelDurationsMs, { 'turn-1': 1_200 })
    recordModelDuration(sessionKey, 'turn-2', 1_400)
    assert.deepEqual(readSessionTiming(sessionKey).modelDurationsMs, {
      'turn-1': 1_200,
      'turn-2': 1_400
    })
  } finally {
    restore()
  }
})

test('timing reads merge appended samples with a saved session snapshot', () => {
  const restore = installStorage()
  const invalidSessionKey = 'C:/sessions/reopened-invalid.jsonl'
  const invalidStorageKey = `pi-desktop:session-timing:v1:${encodeURIComponent(invalidSessionKey)}`
  const sessionKey = 'C:/sessions/reopened.jsonl'
  const storageKey = `pi-desktop:session-timing:v1:${encodeURIComponent(sessionKey)}`
  try {
    const store = (globalThis as unknown as { window: { localStorage: Storage } }).window.localStorage
    store.setItem(invalidStorageKey, JSON.stringify({
      modelTimingVersion: 8,
      modelDurationsMs: { 'turn-1': 1_200 }
    }))
    store.setItem(`${invalidStorageKey}:sample:modelDurationsMs:turn-2`, '1,400')
    store.setItem(storageKey, JSON.stringify({
      modelTimingVersion: 8,
      modelDurationsMs: { 'turn-1': 1_200 }
    }))
    store.setItem(`${storageKey}:sample:modelDurationsMs:turn-2`, '1400')

    assert.deepEqual(readSessionTiming(invalidSessionKey).modelDurationsMs, {
      'turn-1': 1_200
    }, 'invalid numeric data is ignored')
    assert.deepEqual(readSessionTiming(sessionKey).modelDurationsMs, {
      'turn-1': 1_200,
      'turn-2': 1_400
    })
  } finally {
    restore()
  }
})

test('timing journals reload evicted conversations without enumerating storage keys', () => {
  const restore = installStorage()
  const sessions = Array.from({ length: 41 }, (_, index) => `C:/sessions/index-${index}.jsonl`)
  try {
    const store = (globalThis as unknown as { window: { localStorage: Storage } }).window.localStorage
    for (const [index, sessionKey] of sessions.entries()) {
      const key = `pi-desktop:session-timing:v1:${encodeURIComponent(sessionKey)}`
      store.setItem(key, JSON.stringify({ modelTimingVersion: 9 }))
      store.setItem(`${key}:journal:count`, '1')
      store.setItem(`${key}:journal:0`, JSON.stringify({
        field: 'modelDurationsMs',
        id: `turn-${index}`,
        duration: index + 1
      }))
    }
    let keyReads = 0
    const originalKey = store.key.bind(store)
    store.key = (index: number) => {
      keyReads += 1
      return originalKey(index)
    }

    for (const sessionKey of sessions) readSessionTiming(sessionKey)
    assert.deepEqual(readSessionTiming(sessions[0]).modelDurationsMs, { 'turn-0': 1 })
    assert.equal(keyReads, 0, 'indexed journals load by session keys instead of scanning all localStorage keys')
  } finally {
    restore()
  }
})

test('forgetting a deleted conversation drops its timing record', () => {
  const restore = installStorage()
  const sessionKey = 'C:/sessions/deleted.jsonl'
  const storageKey = `pi-desktop:session-timing:v1:${encodeURIComponent(sessionKey)}`
  try {
    const store = (globalThis as unknown as { window: { localStorage: Storage } }).window.localStorage
    recordRunDuration(sessionKey, 1_700_000_000_000, 1_500)
    recordRunDuration(sessionKey, 1_700_000_000_001, 1_000)
    assert.ok(store.getItem(storageKey), 'the record exists before deletion')
    assert.equal(store.length, 3, 'a later sample is stored separately with the journal count')

    forgetSessionTiming(sessionKey)
    assert.equal(store.getItem(storageKey), null)
    assert.equal(store.length, 0, 'deleting a conversation also drops appended sample keys')
    assert.deepEqual(readSessionTiming(sessionKey), {
      modelDurationsMs: {},
      ttftDurationsMs: {},
      toolDurationsMs: {},
      runDurationsMs: {},
      generationWindowMs: {},
      generationOutputTokens: {}
    })
  } finally {
    restore()
  }
})

test('pruneSessionTimingStorage evicts excess stored sessions and their journal keys while keeping protected sessions', () => {
  const restore = installStorage()
  try {
    const store = (globalThis as unknown as { window: { localStorage: Storage } }).window.localStorage
    for (let index = 0; index < 10; index += 1) {
      const key = `pi-desktop:session-timing:v1:${encodeURIComponent(`C:/sessions/old-${index}.jsonl`)}`
      store.setItem(key, JSON.stringify({ modelTimingVersion: 10, modelDurationsMs: { t: index } }))
      store.setItem(`${key}:journal:count`, '1')
      store.setItem(`${key}:journal:0`, JSON.stringify({ field: 'modelDurationsMs', id: 'j', duration: 5 }))
    }
    const protectedKey = `pi-desktop:session-timing:v1:${encodeURIComponent('C:/sessions/old-0.jsonl')}`
    const removed = pruneSessionTimingStorage(3, protectedKey, store)
    assert.equal(removed, 7)
    assert.ok(store.getItem(protectedKey), 'protected session key must survive eviction')
    assert.equal(store.length, 3 * 3, 'companion journal keys are evicted alongside their base records')
  } finally {
    restore()
  }
})

test('writeRecord avoids redundant localStorage key sweeps while below MAX_STORED_TIMING_SESSIONS', () => {
  const data = new Map<string, string>()
  let keyEnumerations = 0
  const countedStore: Storage = {
    get length() {
      return data.size
    },
    key(index: number) {
      keyEnumerations += 1
      return Array.from(data.keys())[index] ?? null
    },
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, String(value))
    },
    removeItem: (key: string) => {
      data.delete(key)
    },
    clear: () => {
      data.clear()
    }
  }
  const previousWindow = (globalThis as { window?: unknown }).window
  ;(globalThis as { window?: unknown }).window = { localStorage: countedStore }
  try {
    // 55 sessions x 5 samples = ~385 keys (> 180 sweep threshold, but < 100 base sessions).
    for (let s = 0; s < 55; s += 1) {
      for (let u = 0; u < 5; u += 1) {
        recordModelDuration(`sweep-test-${s}`, `u${u}`, 1000 + u)
      }
    }
    // Only a single sweep should occur once store.length crosses 180, not on every session write.
    assert.ok(keyEnumerations < 1500, `expected bounded key enumerations, got ${keyEnumerations}`)
    assert.equal(readSessionTiming('sweep-test-54').modelDurationsMs['u4'], 1004)
  } finally {
    ;(globalThis as { window?: unknown }).window = previousWindow
  }
})
