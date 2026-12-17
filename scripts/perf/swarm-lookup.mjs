/** Run node scripts/perf/swarm-lookup.mjs from the repository root. */
import assert from 'node:assert/strict'
import path from 'node:path'
import { buildSync } from 'esbuild'

const build = buildSync({
  entryPoints: ['src/renderer/src/lib/subagents.ts'],
  alias: { '@shared': path.resolve('src/shared') },
  bundle: true, format: 'esm', platform: 'node', write: false
})
const { findSubagentTask, subagentTasks } = await import(
  'data:text/javascript;base64,' + Buffer.from(build.outputFiles[0].contents).toString('base64')
)

// The title selector runs on store updates while a child is open. Compare
// the original projection with the indexed lookup for the same rotating IDs.
const original = (items, id) => subagentTasks(items).find(task => task.id === id)
const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]
for (const size of [100, 1000, 10000, 50000]) {
  const items = Array.from({ length: size }, (_, index) => ({
    kind: 'tool', id: 'row-' + index, toolCallId: 'call:' + index,
    toolName: index % 10 === 0 ? 'swarm_task' : 'read',
    args: { name: 'worker-' + (index / 10 % 4), task: 'Check row ' + index },
    status: 'ok', timestamp: index, order: index
  }))
  const tasks = subagentTasks(items)
  const ids = tasks.map(task => task.id)
  const start = performance.now()
  const first = findSubagentTask(items, ids[0])
  const firstMs = performance.now() - start
  assert.equal(first, tasks[0])
  for (const task of tasks) assert.equal(findSubagentTask(items, task.id), task)

  function measure(lookup, iterations, fixed = false) {
    let hits = 0
    const start = performance.now()
    for (let i = 0; i < iterations; i++) {
      const index = fixed ? ids.length - 1 : (i * 73) % ids.length
      if (lookup(items, ids[index]) === tasks[index]) hits++
    }
    const elapsed = performance.now() - start
    assert.equal(hits, iterations)
    return elapsed * 1000 / iterations
  }
  const scan = []
  const indexed = []
  const fixedScan = []
  const fixedIndex = []
  const scans = Math.max(20, Math.ceil(600000 / size))
  measure(original, scans)
  measure(findSubagentTask, 20000)
  for (let i = 0; i < 7; i++) {
    scan.push(measure(original, scans))
    indexed.push(measure(findSubagentTask, 100000))
    fixedScan.push(measure(original, scans, true))
    fixedIndex.push(measure(findSubagentTask, 100000, true))
  }
  console.log({
    rows: size, tasks: ids.length, firstIndexMs: +firstMs.toFixed(3),
    scanUs: +median(scan).toFixed(3), indexedUs: +median(indexed).toFixed(3),
    speedup: +(median(scan) / median(indexed)).toFixed(1),
    fixedScanUs: +median(fixedScan).toFixed(3), fixedIndexUs: +median(fixedIndex).toFixed(3),
    fixedSpeedup: +(median(fixedScan) / median(fixedIndex)).toFixed(1)
  })
}
