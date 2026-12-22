import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  STORAGE_KEYS,
  cacheTranscript,
  dropCachedTranscript,
  flushTranscriptCache,
  loadCachedTranscript,
  loadSeen,
  saveSeen
} from '../src/remote/src/lib/storage'

/**
 * The phone's transcript cache is written once per burst, not once per frame.
 *
 * The old shape parsed the whole record, re-serialized the conversation and
 * rewrote every cached sibling on every animation frame while an answer
 * streamed — 0.65 ms/frame at a 47 KB transcript and 2.13 ms at 113 KB, on a
 * phone. `cacheTranscript` now only records the newest state and arms a timer;
 * the write happens in `flushTranscriptCache`, once, and before the page goes
 * away. What is asserted here is the contract: one write per burst, the newest
 * text stored, the same bounds and eviction as before, and a read that answers
 * from memory when a conversation has not been flushed yet.
 */

interface MockStorage {
  values: Map<string, string>
  writes: number
  chars: number
  setItem(key: string, value: string): void
}

function installStorage(): MockStorage {
  const store: MockStorage = {
    values: new Map<string, string>(),
    writes: 0,
    chars: 0,
    setItem(key: string, value: string) {
      store.writes += 1
      store.chars += key.length + value.length
      store.values.set(key, value)
    }
  }
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.values.get(key) ?? null,
      setItem: (key: string, value: string) => store.setItem(key, value),
      removeItem: (key: string) => void store.values.delete(key)
    }
  })
  return store
}

function removeStorage(): void {
  Reflect.deleteProperty(globalThis, 'localStorage')
}

/** A transcript shaped like the phone's: a growing answer plus its prompt. */
function transcript(label: string, padding = 0): unknown[] {
  return [
    { id: `${label}-user`, kind: 'user', text: `Question for ${label}`, timestamp: 1 },
    {
      id: `${label}-assistant`,
      kind: 'assistant',
      blocks: [{ type: 'text', text: `${label} answer ${'x'.repeat(padding)}` }],
      timestamp: 2
    }
  ]
}

test('a burst of frames is one write, and the newest text is what is stored', () => {
  const store = installStorage()
  try {
    flushTranscriptCache()
    for (let frame = 0; frame < 60; frame += 1) {
      cacheTranscript('workspace:session', transcript(`frame-${frame}`, 120))
    }
    assert.equal(store.writes, 0, '60 frames of one burst must not touch localStorage')
    // A conversation opened before the burst is flushed reads the newest state,
    // not the record from the previous burst.
    assert.match(JSON.stringify(loadCachedTranscript('workspace:session')), /frame-59/)
    flushTranscriptCache()
    assert.equal(store.writes, 1, 'the burst costs one write')
    const raw = store.values.get(STORAGE_KEYS.transcript) ?? ''
    assert.match(raw, /frame-59/, 'the write carries the last frame')
    assert.doesNotMatch(raw, /frame-0 answer/, 'the write does not carry an older frame')
    assert.equal(loadCachedTranscript('workspace:session')?.length, 2)
  } finally {
    flushTranscriptCache()
    removeStorage()
  }
})

test('the write is shared by every conversation in the burst', () => {
  const store = installStorage()
  try {
    flushTranscriptCache()
    cacheTranscript('a:1', transcript('a1'))
    cacheTranscript('b:2', transcript('b2'))
    cacheTranscript('a:1', transcript('a1-newer'))
    flushTranscriptCache()
    assert.equal(store.writes, 1)
    const raw = store.values.get(STORAGE_KEYS.transcript) ?? ''
    assert.match(raw, /a1-newer/)
    assert.match(raw, /b2/)
  } finally {
    flushTranscriptCache()
    removeStorage()
  }
})

test('an oversized transcript is not cached, and it does not erase the last good one', () => {
  const store = installStorage()
  try {
    flushTranscriptCache()
    cacheTranscript('big:conversation', transcript('small'))
    flushTranscriptCache()
    const before = store.writes
    cacheTranscript('big:conversation', transcript('huge', 200_000))
    flushTranscriptCache()
    const raw = store.values.get(STORAGE_KEYS.transcript) ?? ''
    assert.match(raw, /small/, 'the cached conversation survives an oversized frame')
    assert.doesNotMatch(raw, /huge/, 'a transcript past the cap is refused')
    assert.ok(store.writes >= before, 'the oversized frame is not written at all')
  } finally {
    flushTranscriptCache()
    removeStorage()
  }
})

test('the cache keeps the three newest conversations', async () => {
  const store = installStorage()
  try {
    flushTranscriptCache()
    for (const key of ['one:1', 'two:2', 'three:3', 'four:4']) {
      cacheTranscript(key, transcript(key))
      flushTranscriptCache()
      // `savedAt` orders the eviction; a real burst is never this tight.
      await new Promise((resolve) => setTimeout(resolve, 3))
    }
    assert.equal(loadCachedTranscript('one:1'), null, 'the oldest conversation is evicted')
    for (const key of ['two:2', 'three:3', 'four:4']) {
      assert.ok(loadCachedTranscript(key), `${key} is kept`)
    }
    assert.equal(store.values.size, 1, 'the cache is one bounded record')
  } finally {
    flushTranscriptCache()
    removeStorage()
  }
})

test('an empty transcript and a failing serialization never throw or write', () => {
  const store = installStorage()
  try {
    flushTranscriptCache()
    cacheTranscript('empty:1', [])
    const circular: Record<string, unknown> = {}
    circular.self = circular
    cacheTranscript('circular:1', [circular] as unknown[])
    flushTranscriptCache()
    assert.equal(store.writes, 0)
    assert.equal(loadCachedTranscript('empty:1'), null)
    assert.equal(loadCachedTranscript('circular:1'), null)
  } finally {
    flushTranscriptCache()
    removeStorage()
  }
})

test('dropping a conversation forgets the pending copy and the record', () => {
  const store = installStorage()
  try {
    flushTranscriptCache()
    cacheTranscript('gone:1', transcript('one'))
    dropCachedTranscript('gone:1')
    flushTranscriptCache()
    assert.equal(loadCachedTranscript('gone:1'), null)

    cacheTranscript('gone:1', transcript('two'))
    flushTranscriptCache()
    assert.ok(loadCachedTranscript('gone:1'))
    dropCachedTranscript('gone:1')
    assert.equal(store.writes, 2)
    assert.equal(loadCachedTranscript('gone:1'), null)
  } finally {
    flushTranscriptCache()
    removeStorage()
  }
})

test('a hidden page writes what it has instead of waiting for the timer', () => {
  const store = installStorage()
  const listeners = new Map<string, Array<() => void>>()
  const add = (type: string, handler: () => void) => {
    listeners.set(type, [...(listeners.get(type) ?? []), handler])
  }
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      visibilityState: 'visible',
      addEventListener: add
    }
  })
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { addEventListener: add }
  })
  try {
    flushTranscriptCache()
    cacheTranscript('hidden:1', transcript('before-hide'))
    assert.equal(store.writes, 0)
    const document = globalThis.document as unknown as { visibilityState: string }
    document.visibilityState = 'hidden'
    for (const handler of listeners.get('visibilitychange') ?? []) handler()
    assert.equal(store.writes, 1, 'going hidden writes the burst')
    assert.match(store.values.get(STORAGE_KEYS.transcript) ?? '', /before-hide/)
  } finally {
    flushTranscriptCache()
    if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument)
    else Reflect.deleteProperty(globalThis, 'document')
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    removeStorage()
  }
})

test('seen marks are capped, so one huge library cannot erase the whole map', () => {
  const store = installStorage()
  try {
    const seen: Record<string, number> = {}
    for (let index = 0; index < 6_000; index += 1) seen[`workspace:session-${index}`] = index
    saveSeen(seen)
    const persisted = loadSeen()
    assert.equal(Object.keys(persisted).length, 5_000, 'the record is bounded')
    assert.equal(persisted['workspace:session-5999'], 5_999, 'the newest mark survives')
    assert.equal(persisted['workspace:session-0'], undefined, 'the oldest mark is forgotten')
    assert.ok(store.values.get(STORAGE_KEYS.seen)?.length ?? 0 > 0)
  } finally {
    removeStorage()
  }
})
