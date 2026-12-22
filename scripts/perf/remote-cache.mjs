/**
 * The phone's transcript cache: what a burst of streaming frames costs to save.
 *
 * The cache exists so an offline launch still shows the conversation. It used
 * to be written on every animation frame while an answer streamed, and writing
 * it means parsing the whole record, re-serializing the transcript and copying
 * the result into `localStorage`: 0.65 ms per frame at a 47 KB conversation and
 * 2.13 ms at 113 KB — 6–13 % of a 60 fps budget on a desktop-class CPU, and
 * several times that on a phone.
 *
 * `lib/storage.ts` now records the newest state and writes it once per burst
 * (and before the page is hidden). This measures the two shapes over the same
 * frames: one write against sixty, and the time each shape spends.
 *
 *   node scripts/perf/remote-cache.mjs
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'remote-cache-'))
const bundle = path.join(out, 'bench.cjs')

await esbuild.build({
  stdin: {
    contents: `
import assert from 'node:assert/strict'
import { STORAGE_KEYS, cacheTranscript, flushTranscriptCache } from './src/remote/src/lib/storage'

const FRAMES = 60
const MAX_TRANSCRIPT_CHARS = 180_000

/** A Map-backed localStorage that counts writes and the characters handed to it. */
function installStorage() {
  const values = new Map()
  const store = {
    values,
    writes: 0,
    chars: 0,
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => {
      store.writes += 1
      store.chars += key.length + value.length
      values.set(key, value)
    },
    removeItem: (key) => void values.delete(key)
  }
  globalThis.localStorage = store
  return store
}

/** A transcript of the phone's shape, grown to about \`chars\` characters. */
function transcript(chars, label) {
  const items = [
    { id: 'prompt-' + label, kind: 'user', text: 'Continue: summarise the loader and its cache.', timestamp: 1 }
  ]
  let size = 0
  let index = 0
  const line = 'The loader keeps the parsed result in a cache and the parser reads it back, so the second call is cheaper than the first. '
  while (size < chars) {
    const text = line.repeat(4) + label + ' ' + index
    size += text.length
    index += 1
    items.push({ id: 'answer-' + index + '-' + label, kind: 'assistant', blocks: [{ type: 'text', text }], timestamp: 2 + index })
  }
  return items
}

/** The shape this cache used to have: parse the record, serialize, write, per frame. */
function writeEveryFrame(store, key, frames, itemsFor) {
  const started = process.hrtime.bigint()
  let writes = 0
  for (let frame = 0; frame < frames; frame += 1) {
    const items = itemsFor(frame)
    let serialized
    try {
      serialized = JSON.stringify(items)
    } catch {
      continue
    }
    if (serialized.length > MAX_TRANSCRIPT_CHARS) continue
    let cache = {}
    try {
      const raw = store.getItem(STORAGE_KEYS.transcript)
      cache = raw ? JSON.parse(raw) : {}
    } catch {
      cache = {}
    }
    cache[key] = { key, savedAt: Date.now(), items }
    const keys = Object.keys(cache).sort((left, right) => cache[left].savedAt - cache[right].savedAt)
    for (const stale of keys.slice(0, Math.max(0, keys.length - 3))) delete cache[stale]
    store.setItem(STORAGE_KEYS.transcript, JSON.stringify(cache))
    writes += 1
  }
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, writes }
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]
}

function measure(chars) {
  const label = 'burst-' + chars
  const store = installStorage()
  const itemsFor = (frame) => transcript(chars, label + '-' + frame)
  // The frames are built outside the measurement: what is measured is the cache,
  // not the projection that produced the items.
  const frames = Array.from({ length: FRAMES }, (_, frame) => itemsFor(frame))
  const key = 'workspace:session'

  const oldMs = []
  const newMs = []
  let oldWrites = 0
  let oldChars = 0
  let newChars = 0
  for (let round = 0; round < 3; round += 1) {
    store.values.clear()
    store.writes = 0
    store.chars = 0
    const oldReading = writeEveryFrame(store, key, FRAMES, (frame) => frames[frame])
    oldMs.push(oldReading.ms)
    oldWrites = oldReading.writes
    oldChars = store.chars
    store.values.clear()
    store.writes = 0
    store.chars = 0
    const started = process.hrtime.bigint()
    for (let frame = 0; frame < FRAMES; frame += 1) cacheTranscript(key, frames[frame])
    flushTranscriptCache()
    newMs.push(Number(process.hrtime.bigint() - started) / 1e6)
    newChars = store.chars
  }

  // The newest frame is what the record carries, and it is one record. A
  // transcript past the cap is refused entirely — and the old shape paid for
  // serializing it on every frame just to decide that.
  const raw = store.values.get(STORAGE_KEYS.transcript) ?? ''
  const newest = frames[FRAMES - 1]
  const stored = raw.length > 0
  if (stored) {
    assert.ok(raw.includes(JSON.stringify(newest).slice(0, 200)), 'the stored transcript is the last frame')
    const cache = JSON.parse(raw)
    assert.equal(Object.keys(cache).length, 1, 'one conversation, one record')
    assert.equal(cache[key].items.length, newest.length)
    assert.equal(store.writes, 1, 'one burst must cost one write')
  } else {
    assert.equal(store.writes, 0, 'an over-cap transcript must not be written')
  }

  const old = median(oldMs)
  const now = median(newMs)
  return {
    stored,
    transcriptChars: JSON.stringify(frames[FRAMES - 1]).length,
    frames: FRAMES,
    old: { writes: oldWrites, burstMs: Math.round(old * 100) / 100, writtenChars: oldChars },
    now: { writes: store.writes, burstMs: Math.round(now * 100) / 100, writtenChars: newChars },
    ratio: Math.round((old / Math.max(now, 0.001)) * 10) / 10
  }
}

const readings = [measure(47_000), measure(113_000), measure(600_000)]
module.exports = { readings, stored: readings.filter((reading) => reading.stored).at(-1) }
`,
    resolveDir: root,
    loader: 'js'
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
  // The phone's storage reads a shared type; the app's bundler maps @shared
  // through tsconfig, and a standalone esbuild build needs the same alias.
  alias: { '@shared': path.join(root, 'src', 'shared') },
  logLevel: 'warning'
})

const { readings, stored } = require(bundle)
console.log(JSON.stringify({ readings, stored }, null, 2))
assert.ok(stored, 'the under-cap burst did not store a transcript')
assert.equal(stored.now.writes, 1, 'a burst of frames must write once')
assert.ok(stored.ratio >= 20, `the burst shape is only ${stored.ratio}x cheaper than writing every frame`)
rmSync(out, { recursive: true, force: true })
