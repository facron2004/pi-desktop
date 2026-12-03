/**
 * Measures what one store update costs on the streaming path.
 *
 * Every delta the model streams goes through the store, and the store's
 * `withRevisions` decides whether the tool list changed — because the sidebar
 * and the task rail key off that. The decision walks the transcript, so the
 * cost of one update grows with the length of the conversation. A long
 * conversation therefore pays the whole transcript on every animation frame.
 *
 * The reading times one update that changes the *last* item — the shape a
 * streamed delta has — at growing transcript lengths.
 *
 *   node scripts/perf/store-update.mjs
 */
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'store-update-'))
const bundle = path.join(out, 'store.mjs')

await esbuild.build({
  entryPoints: [path.join(root, 'src', 'renderer', 'src', 'store', 'useAppStore.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  jsx: 'automatic',
  outfile: bundle,
  logLevel: 'warning',
  alias: {
    '@shared': path.join(root, 'src', 'shared'),
    '@renderer': path.join(root, 'src', 'renderer', 'src')
  }
})

/* ---------------------------------------------------------- a browser enough */

const style = new Map()
globalThis.document = {
  documentElement: {
    dataset: {},
    style: {
      setProperty: (name, value) => style.set(name, value),
      removeProperty: (name) => style.delete(name)
    }
  },
  visibilityState: 'visible',
  addEventListener: () => {},
  removeEventListener: () => {},
  querySelector: () => null
}
globalThis.requestAnimationFrame = (callback) => {
  callback()
  return 1
}
globalThis.cancelAnimationFrame = () => {}

const ok = (value) => Promise.resolve(value)
globalThis.window = {
  pi: {
    app: { info: () => ok({ forcedTheme: undefined }), setTheme: () => ok(undefined), getSystemFonts: () => ok([]) },
    settings: { get: () => ok({ workspaces: [], activeWorkspaceId: null }), patch: () => ok({}) },
    runtime: {
      ensure: async () => ({ ok: true }),
      start: () => ok({ ok: true }),
      has: () => ok(false),
      stop: () => ok(undefined),
      onEvent: () => () => {},
      onStatus: () => () => {},
      onRekey: () => () => {},
      onQueue: () => () => {},
      request: () => ok({})
    },
    sessions: { list: () => ok([]), hydrate: () => ok({ messages: [], historyTruncated: false }) },
    workspaces: { add: (value) => ok({ workspace: { id: 'w', path: value, name: 'w', lastOpenedAt: 0 }, settings: {} }), pick: () => ok(undefined) },
    git: { status: () => ok({ isRepo: false }) },
    fs: { search: () => ok([]) }
  },
  location: { search: '' },
  localStorage: {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {}
  },
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  addEventListener: () => {},
  removeEventListener: () => {},
  setInterval: () => 1,
  clearInterval: () => {},
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle),
  dispatchEvent: () => true
}

const { useAppStore } = await import(pathToFileURL(bundle).href)

/* ------------------------------------------------------------- the reading */

const now = () => Number(process.hrtime.bigint())

/** A transcript of `count` items; the last one is the one a delta changes. */
function transcript(count) {
  const items = []
  for (let index = 0; index < count; index += 1) {
    items.push(
      index % 5 === 0
        ? { id: `tool-${index}`, kind: 'tool', toolCallId: `call-${index}`, name: 'read', args: { path: `src/${index}.ts` }, status: 'ok', timestamp: index }
        : { id: `item-${index}`, kind: 'assistant', text: `Line ${index} of the answer.`, timestamp: index, order: index }
    )
  }
  return items
}

const median = (values) => {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]
}

/** The median cost of one update that changes the last item. */
function measure(count, rounds = 200) {
  const items = transcript(count)
  const next = [...items]
  next[next.length - 1] = { ...next[next.length - 1], text: 'one more delta' }
  useAppStore.setState({ items, threads: {} })
  const samples = []
  for (let round = 0; round < rounds; round += 1) {
    const started = now()
    useAppStore.setState({ items: round % 2 === 0 ? next : items })
    samples.push(now() - started)
  }
  return median(samples)
}

const counts = [200, 800, 3200, 12800]
// Ascending, then descending: a reading that only holds in one order is a
// measurement artefact, not a cost.
const ascending = counts.map((count) => ({ count, ns: measure(count) }))
const descending = [...counts].reverse().map((count) => ({ count, ns: measure(count) }))

const readings = counts.map((count) => {
  const up = ascending.find((entry) => entry.count === count).ns
  const down = descending.find((entry) => entry.count === count).ns
  const ns = Math.min(up, down)
  return { items: count, medianNs: ns, perItemNs: Math.round(ns / count) }
})

console.log(JSON.stringify({ readings, ascending, descending }, null, 2))
rmSync(out, { recursive: true, force: true })
