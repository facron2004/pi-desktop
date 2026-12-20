/**
 * Exercise the generated extension from batch submission through final reports.
 * Children and service time are simulated so a wide run starts no Pi processes.
 * For CLI startup, tools and approvals use swarm-dispatch.mjs instead.
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { Type } from 'typebox'

const width = Number(process.argv[2] ?? 8)
assert.ok(Number.isSafeInteger(width) && width > 0)
const count = width * 4
const serviceMs = 40
const root = fileURLToPath(new URL('../../', import.meta.url))
const bundle = buildSync({
  entryPoints: [path.join(root, 'src/main/pi/swarm.ts')], write: false,
  bundle: true, platform: 'node', format: 'cjs', alias: { '@shared': path.join(root, 'src/shared') }
})
const mod = { exports: {} }
new Function('module', bundle.outputFiles[0].text)(mod)
const source = mod.exports.swarmExtension({ permissionExtensionPath: 'fixture', permissionTitle: 'ready' })
  // Measure just the scheduler with fake processes and no disk activity.
  .replace('const startProcess = launchInCheckout;', 'const startProcess = (w, ctx) => spawnWorker(w, ctx, ctx.cwd);')
  .replace(/^import .*;$/gm, '').replace('export default function', 'return function')
const load = new Function('spawn', 'existsSync', 'StringDecoder', 'Type', 'process', source)

async function measure() {
  const tools = new Map()
  const proc = Object.assign(new EventEmitter(), { argv: ['node', 'fixture'], platform: 'linux', kill() {} })
  const seen = new Set()
  let children = 0
  let active = 0
  let peak = 0
  let writes = 0
  const ctx = { cwd: root, ui: { setStatus() { writes++ } } }
  function spawn() {
    let busy = false
    const stdout = new EventEmitter()
    const emit = event => stdout.emit('data', Buffer.from(JSON.stringify(event) + '\n'))
    const stdin = Object.assign(new EventEmitter(), {
      writable: true,
      write(line) {
        const prompt = JSON.parse(line)
        assert.equal(prompt.type, 'prompt')
        assert.ok(!busy && !seen.has(prompt.message))
        seen.add(prompt.message)
        busy = true
        peak = Math.max(peak, ++active)
        setTimeout(() => {
          active--
          busy = false
          emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: prompt.message }] } })
          emit({ type: 'agent_settled', aborted: false })
        }, serviceMs)
        return true
      }
    })
    setImmediate(() => emit({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'ready', statusText: 'ready' }))
    return Object.assign(new EventEmitter(), { pid: ++children, stdin, stdout, stderr: new EventEmitter() })
  }
  load(spawn, () => true, StringDecoder, Type, proc)({
    registerTool: tool => tools.set(tool.name, tool), registerCommand() {}, on() {}
  })
  const jobs = Array.from({ length: count }, (_, i) => 'job-' + i)
  const tasks = jobs.slice(0, width).map((task, i) => ({ name: 'w-' + i, task, create: {} }))
  const start = performance.now()
  const result = await tools.get('swarm_task').execute('batch', { tasks, backlog: jobs.slice(width) },
    new AbortController().signal, () => {}, ctx)
  const ms = performance.now() - start
  assert.equal(result.isError, false, result.content[0].text)
  assert.equal(children, width)
  assert.equal(seen.size, count)
  assert.equal(result.details.assignments.length, count)
  for (const [i, row] of result.details.assignments.entries()) {
    assert.equal(row.status, 'completed')
    assert.equal(result.content[0].text.slice(row.start, row.end), '[' + row.name + '] idle\n\nTask: ' + jobs[i])
  }
  const sample = { ms, peak, writes }
  await tools.get('swarm_disband').execute('cleanup', {}, undefined, undefined, ctx)
  return sample
}

await measure()
const samples = []
for (let i = 0; i < 5; i++) samples.push(await measure())
const median = samples.sort((a, b) => a.ms - b.ms)[2]
console.log({ simulated: true, width, count, serviceMs, ...median, jobsPerSecond: count * 1000 / median.ms })
