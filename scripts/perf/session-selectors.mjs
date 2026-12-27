/** Renderer work on store notifications and tray refreshes. Run from the repo root. */
import assert from 'node:assert/strict'
import path from 'node:path'
import { buildSync } from 'esbuild'

const build = buildSync({
  stdin: {
    contents: `
      export { findSessionMeta, sessionByFile } from './live-sessions'
      export { trayConversations } from './tray-conversations'
      export { deliverablesOfTurn } from './task-panel'
      export { fileChangeTools } from './changes'
      export { applyEvent } from './thread'
    `,
    resolveDir: path.resolve('src/renderer/src/lib')
  },
  alias: { '@shared': path.resolve('src/shared') },
  bundle: true, format: 'esm', platform: 'node', write: false
})
const { findSessionMeta, sessionByFile, trayConversations, deliverablesOfTurn, fileChangeTools, applyEvent } = await import(
  'data:text/javascript;base64,' + Buffer.from(build.outputFiles[0].contents).toString('base64')
)

// Time whole batches, including the result check, so very cheap lookups
// aren't measured by subtracting two nearly identical clock readings.
function medianUs(read, batch = 1) {
  const sample = () => {
    const start = performance.now()
    let correct = 0
    for (let i = 0; i < batch; i++) if (read(i)) correct++
    const ms = performance.now() - start
    assert.equal(correct, batch)
    return ms
  }
  sample() // Exclude the initial index build from warm batch calibration.
  while (sample() < 10 && batch < 1_000_000) batch *= 2
  const times = Array.from({ length: 7 }, sample).sort((a, b) => a - b)
  return +(times[3] * 1000 / batch).toFixed(4)
}

const size = 6000
const sessions = Array.from({ length: size }, (_, i) => ({
  id: String(i),
  file: `E:\\Users\\dev\\.pi\\agent\\sessions\\--E-Program-Pi-Desktop--\\2026-12-21T06-20-33-000Z_50c62f78-a195-4ca1-8ddd-${String(i).padStart(12, '0')}.jsonl`,
  cwd: 'E:/Program/Pi Desktop', updatedAt: size - i,
  preview: `Review the changes to project ${i} and run the test suite`, messageCount: 12
}))
const keys = [sessions[0].file, sessions[size / 2].file, sessions.at(-1).file, 'draft:waiting']
const expected = [sessions[0], sessions[size / 2], sessions.at(-1), undefined]
const streaming = { [keys[2]]: { isStreaming: true } }
const idle = {}
const tray = (rows, i) => {
  const result = trayConversations(rows, i % 2 ? idle : streaming)
  return result.length === (i % 2 ? 3 : 4) && result[0].key === (i % 2 ? keys[0] : keys[2]) &&
    result.at(-1).key === sessions[2].file
}
// A full listing brings fresh objects. A delta retains the other 5,999.
// Prepare the inputs outside the timer in both cases.
function trayRefreshUs(fresh) {
  const times = []
  for (let i = 0; i < 9; i++) {
    const rows = fresh ? sessions.map(row => ({ ...row })) : sessions.slice()
    rows[0] = { ...rows[0], name: 'Renamed ' + i }
    const start = performance.now()
    const result = trayConversations(rows, streaming)
    const elapsed = performance.now() - start
    assert.equal(result[1].title, rows[0].name)
    assert.equal(result[0].key, keys[2])
    times.push(elapsed)
  }
  return +(times.sort((a, b) => a - b)[4] * 1000).toFixed(2)
}
const warmTrayUs = medianUs(i => tray(sessions, i), 2)
const coldTrayUs = trayRefreshUs(true)
const deltaTrayUs = trayRefreshUs(false)
const holderUs = medianUs(i => findSessionMeta(keys[i % 4], sessions, idle) === expected[i % 4], 4)
const exactUs = medianUs(i => sessionByFile(sessions, keys[i % 4]) === expected[i % 4], 4)
// Prompt setup used to look up even a draft or a live thread by scanning
// disk metadata. Time the remaining disk-only case, alternating older rows.
const older = sessions.slice(-32)
const scanPromptUs = medianUs(i => {
  const row = older[i % older.length]
  return sessions.find(entry => entry.file === row.file) === row
})
const indexedPromptUs = medianUs(i => {
  const row = older[i % older.length]
  return sessionByFile(sessions, row.file) === row
})
const tools = Array.from({ length: 2000 }, (_, i) => ({
  id: 'write-' + i, toolCallId: 'write-' + i, order: i,
  kind: 'tool', toolName: 'write', status: 'ok', timestamp: i,
  args: { path: `E:/work/src/group-${i}/index.ts` }
}))
const deliverablesUs = medianUs(() => {
  const rows = deliverablesOfTurn(tools, 'E:/work')
  return rows.length === tools.length && rows.at(-1).dir === 'src/group-1999'
})

// Each update carries new child details, which used to invalidate the rail's
// entire list. Feed both paths the same snapshots, once each. The initial list
// is already visible. Exclude event reduction, rendering and the initial build.
function childProgress(files) {
  const base = applyEvent(files, {
    type: 'tool_execution_start', toolCallId: 'child', toolName: 'subagent', args: { task: 'review' }
  })
  const initial = fileChangeTools(base)
  const rows = deliverablesOfTurn(initial, 'E:/work')
  const samples = []
  const updates = 64
  let rebuilds = 0
  for (let round = 0; round < 9; round++) {
    let current = base
    const frames = Array.from({ length: updates }, (_, i) => {
      current = applyEvent(current, {
        type: 'tool_execution_update', toolCallId: 'child', toolName: 'subagent',
        partialResult: { content: [], details: { results: [{ status: 'running', turns: i }] } }
      })
      return current
    })
    assert.equal(new Set(frames).size, updates)
    let projected = initial
    let visible = rows
    let start = performance.now()
    for (const frame of frames) {
      const next = fileChangeTools(frame)
      if (next !== projected) {
        projected = next
        visible = deliverablesOfTurn(next, 'E:/work')
        rebuilds++
      }
    }
    const reuseUs = (performance.now() - start) * 1000 / updates
    start = performance.now()
    let previous
    for (const frame of frames) {
      previous = deliverablesOfTurn(frame.filter(item => item.kind === 'tool'), 'E:/work')
    }
    const fullUs = (performance.now() - start) * 1000 / updates
    assert.deepEqual(visible, previous)
    samples.push({ reuseUs, fullUs })
  }
  const median = key => samples.map(s => s[key]).sort((a, b) => a - b)[4]
  const fullUs = median('fullUs')
  const reuseUs = median('reuseUs')
  return {
    files: files.length, updates, rounds: samples.length, rebuilds,
    fullUs: +fullUs.toFixed(3), reuseUs: +reuseUs.toFixed(3), speedup: Math.round(fullUs / reuseUs)
  }
}
const progress = [childProgress(tools.slice(0, 40)), childProgress(tools)]

// Count path reads separately so instrumentation doesn't affect timings.
let reads = 0
const tracked = sessions.map(row => ({ ...row, get file() { reads++; return row.file } }))
trayConversations(tracked, idle)
sessionByFile(tracked, keys[0])
reads = 0
findSessionMeta(keys[2], tracked, idle)
sessionByFile(tracked, keys[2])
const lookupReads = reads
reads = 0
trayConversations(tracked, streaming)
console.log(JSON.stringify({
  size, coldTrayUs, deltaTrayUs, warmTrayUs, holderUs, exactUs, scanPromptUs, indexedPromptUs,
  deliverablesUs, progress, lookupReads, trayReads: reads
}))
