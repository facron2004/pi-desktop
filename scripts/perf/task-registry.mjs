/**
 * Measures the command registry's per-thread cache and its index bound.
 *
 * The rail and the Commands page project every loaded conversation through
 * `taskRecordsOfThread`. A streaming token changes one thread's item array, and
 * the projection must not rebuild the other conversations: the registry caches
 * a conversation's records by the identity of its item array. This script
 * projects 300 conversations cold, repeats the same projections, then replaces
 * one conversation's items and checks that only that conversation's records
 * were rebuilt.
 *
 *   node scripts/perf/task-registry.mjs
 */
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'task-registry-'))
const bundle = path.join(out, 'registry.mjs')

await esbuild.build({
  entryPoints: [path.join(root, 'src', 'renderer', 'src', 'lib', 'task-registry.ts')],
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

const registry = await import(pathToFileURL(bundle).href)

const THREADS = 300
const ITEMS = 100

/** A deterministic transcript: every third item is a running shell command. */
function threadItems() {
  return Array.from({ length: ITEMS }, (_, index) => {
    if (index % 3 === 0) {
      return {
        id: `tool-${index}`,
        kind: 'tool',
        toolCallId: `call-${index}`,
        toolName: 'bash',
        args: { command: `npm run build -- ${index}` },
        status: index % 2 === 0 ? 'running' : 'ok',
        startedAt: index * 1_000,
        finishedAt: index % 2 === 0 ? undefined : index * 1_000 + 4_000,
        durationMs: index % 2 === 0 ? undefined : 4_000,
        timestamp: index,
        order: index
      }
    }
    return {
      id: `user-${index}`,
      kind: 'user',
      text: `message ${index}`,
      images: [],
      timestamp: index,
      order: index
    }
  })
}

const threads = Array.from({ length: THREADS }, (_, index) => ({
  key: `C:/sessions/${index}.jsonl`,
  items: threadItems(),
  ctx: { sessionKey: `C:/sessions/${index}.jsonl`, settled: false }
}))

const projectAll = () => threads.map((thread) => registry.taskRecordsOfThread(thread.items, thread.ctx))

const coldStart = performance.now()
const first = projectAll()
const coldMs = performance.now() - coldStart

const warmStart = performance.now()
const second = projectAll()
const warmMs = performance.now() - warmStart

const sameReferences = first.every((records, index) => records === second[index])
const oneHundredRecent = first.map((records) => registry.recentTasks(records).length)
const sample = first[0][0]
const many = Array.from({ length: 600 }, (_, index) => ({
  ...sample,
  target: { ...sample.target, taskKey: `bound-${index}` },
  startedAt: index
}))
const indexLength = registry.taskIndex(many).length
const indexBound = registry.taskIndex(many, 7).length

// Replace one conversation's array, the shape one streamed token has.
threads[0] = { ...threads[0], items: threadItems() }
const changed = projectAll()
const onlyOneRebuilt =
  changed[0] !== second[0] && changed.slice(1).every((records, index) => records === second[index + 1])

console.log(JSON.stringify({
  threads: THREADS,
  itemsPerThread: ITEMS,
  coldMs: Number(coldMs.toFixed(2)),
  warmMs: Number(warmMs.toFixed(3)),
  sameReferences,
  onlyOneRebuilt,
  recentPerThread: Math.max(...oneHundredRecent),
  indexLength,
  indexBound
}))

rmSync(out, { recursive: true, force: true })
