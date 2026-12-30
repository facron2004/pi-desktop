import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { StringDecoder } from 'node:string_decoder'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { Type } from 'typebox'
import { childRpcReader, swarmRpcProjection } from '../src/main/pi/child-rpc-reader'
import { swarmExtension as buildSwarm, swarmWorkerContextExtension } from '../src/main/pi/swarm'
import { SUBAGENT_EDITOR_CANCEL_STATUS_KEY, SUBAGENT_EDITOR_PENDING_STATUS_KEY } from '../src/shared/types'
import { parseSwarmSnapshots, summarizeSwarm, swarmAssignments, swarmWorkers } from '../src/renderer/src/lib/swarm'
import { itemsFromMessages, type ToolItem } from '../src/renderer/src/lib/thread'
import { findSubagentTask } from '../src/renderer/src/lib/subagents'
import { summarizeTool } from '../src/renderer/src/lib/tool-renderers'

// Scheduler tests use synchronous fake Pi children. Real Git and asynchronous
// checkout/settlement are exercised separately in swarm-git.test.ts.
function swarmExtension(options?: Parameters<typeof buildSwarm>[0]) {
  return buildSwarm(options).replace('const startProcess = launchInCheckout;', 'const startProcess = (w, ctx) => spawnWorker(w, ctx, ctx.cwd);')
}

interface ToolResult {
  content: { text: string }[]
  details: {
    workers: {
      name: string
      status: string
      uid?: string
      tokens?: number
      usage?: Record<string, number>
    }[]
    retired?: {
      name: string
      status: string
      uid?: string
      tokens?: number
      usage?: Record<string, number>
    }[]
    assignments?: { status: string }[]
  }
  isError?: boolean
}

class WorkerProcess extends EventEmitter {
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  readonly requests: Record<string, unknown>[] = []
  readonly stdin = Object.assign(new EventEmitter(), {
    writable: true,
    write: (line: string) => this.requests.push(JSON.parse(line))
  })

  emitRecord(event: Record<string, unknown>): void {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify(event)}\n`))
  }

  complete(text: string): void {
    this.emitRecord({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } })
    this.emitRecord({ type: 'agent_settled', aborted: false })
  }
}

type ConfirmDialog = (title: string, message: string, options: { signal: AbortSignal }) => Promise<boolean>

function fixture(confirm?: ConfirmDialog, requireReady = false, workerContextPath?: string) {
  const children: WorkerProcess[] = []
  const killed: number[] = []
  const handlers = new Map<string, () => void>()
  const commands = new Map<string, { handler: (name: string) => Promise<void> }>()
  const tools = new Map<string, {
    name: string
    execute: (id: string, params: object, signal: AbortSignal | undefined, update: ((value: ToolResult) => void) | undefined, ctx: unknown) => Promise<ToolResult>
  }>()
  const proc = Object.assign(new EventEmitter(), {
    argv: ['node', 'fake-pi'],
    execPath: 'node',
    platform: 'linux',
    kill: (pid: number) => killed.push(-pid)
  })
  const spawn = () => {
    const child = Object.assign(new WorkerProcess(), { pid: children.length + 1 })
    children.push(child)
    return child
  }
  const statuses = new Map<string, string>()
  let rosterWrites = 0
  const invocations: unknown[][] = []
  const ctx = { cwd: process.cwd(), ui: { confirm, setStatus: (key: string, value: string) => {
    if (key === 'pi-desktop-swarm') rosterWrites++
    statuses.set(key, value)
  } } }
  const source = swarmExtension({ workerContextPath, ...(requireReady ? { permissionExtensionPath: '/perm.mjs', permissionTitle: 'perm-ready' } : {}) })
    .replace(/^import .*;$/gm, '')
    .replace('export default function', 'return function')
  const spawnWithArgs = (...args: unknown[]) => {
    invocations.push(args)
    return spawn()
  }
  const load = new Function('spawn', 'existsSync', 'StringDecoder', 'Type', 'process', source)
  const install = load(spawnWithArgs, () => true, StringDecoder, Type, proc)
  install({
    on: (name: string, handler: () => void) => handlers.set(name, handler),
    registerCommand: (name: string, command: NonNullable<ReturnType<typeof commands.get>>) => commands.set(name, command),
    registerTool: (tool: NonNullable<ReturnType<typeof tools.get>>) => tools.set(tool.name, tool)
  })
  return {
    children,
    killed,
    invocations,
    handlers,
    proc,
    rosterWrites: () => rosterWrites,
    roster: () => JSON.parse(statuses.get('pi-desktop-swarm') ?? 'null'),
    call: (name: string, params: object, signal?: AbortSignal, update?: (value: ToolResult) => void) =>
      tools.get(`swarm_${name}`)!.execute('call', params, signal, update, ctx),
    stop: (name: string) => commands.get('desktop-swarm-stop')!.handler(name)
  }
}

function workerArgs(f: ReturnType<typeof fixture>, index: number): string[] {
  return (f.invocations[index]?.[1] ?? []) as string[]
}

test('new processes adapt to memory pressure without delaying any worker or changing the parent environment', async () => {
  const f = fixture()
  let available = 1024 ** 3
  const versions = { v8: '15.2.124.45-electron.0' }
  const env = { NODE_OPTIONS: '--require=fixture' }
  Object.assign(f.proc, { availableMemory: () => available, versions, env })
  const tasks = Array.from({ length: 12 }, (_, i) => ({ name: 'w-' + i, task: 'Review', create: {} }))
  await f.call('task', { tasks, wait: false })
  for (const [i, child] of f.children.entries()) {
    assert.deepEqual(workerArgs(f, i).slice(0, 2), ['--memory-saver-mode', 'fake-pi'])
    assert.equal(child.requests.length, 1)
  }
  assert.equal(f.children.length, tasks.length)
  assert.equal(env.NODE_OPTIONS, '--require=fixture')
  available = 4 * 1024 ** 3
  await f.call('spawn', { name: 'ample' })
  assert.equal(workerArgs(f, 12)[0], 'fake-pi')
  available = 512 * 1024 ** 2
  versions.v8 = '13.6.233.17-node.41'
  await f.call('spawn', { name: 'node' })
  assert.equal(workerArgs(f, 13)[0], '--memory-saver-mode')
  versions.v8 = 'unknown'
  await f.call('spawn', { name: 'custom' })
  assert.equal(workerArgs(f, 14)[0], 'fake-pi')
  await f.call('disband', {})
})

test('a roster snapshot carries each worker cumulative usage split', async () => {
  const f = fixture()
  await f.call('spawn', { name: 'alpha' })
  f.children[0].emitRecord({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'Done' }],
      usage: { input: 120, output: 30, cacheRead: 40, cacheWrite: 10, cost: { total: 0.25 } }
    }
  })
  const first = await f.call('status', {})
  const worker = first.details.workers[0]
  // The split is what lets the conversation's usage card fold a worker into
  // its own input/cache/output rows instead of printing an unaddable total.
  assert.equal(worker.tokens, 200)
  assert.deepEqual(worker.usage, { input: 120, output: 30, cacheRead: 40, cacheWrite: 10, cost: 0.25 })
  // The uid is the instance identity: a name can be reused by a later team,
  // and a recreated worker starts its own usage at zero.
  assert.match(worker.uid, /^alpha:\d+:\d+$/)

  f.children[0].emitRecord({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'More' }],
      usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: { total: 0.01 } }
    }
  })
  const second = await f.call('status', {})
  assert.deepEqual(second.details.workers[0].usage, {
    input: 130,
    output: 35,
    cacheRead: 42,
    cacheWrite: 11,
    cost: 0.26
  })
  await f.call('disband', {})
})

test('a disband hands the retired roster its final cumulative usage', async () => {
  const f = fixture()
  await f.call('spawn', { name: 'alpha' })
  await f.call('spawn', { name: 'beta' })
  f.children[0].emitRecord({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'Done' }],
      usage: { input: 120, output: 30, cacheRead: 40, cacheWrite: 10, cost: { total: 0.25 } }
    }
  })
  // The disband result is the last roster a removed worker can appear in, so
  // its final reading travels as `retired`: a background dispatch that is
  // never collected again would otherwise leave its spend with no record.
  const one = await f.call('disband', { name: 'alpha' })
  assert.deepEqual(one.details.workers.map((w) => w.name), ['beta'])
  assert.deepEqual(one.details.retired?.map((w) => w.name), ['alpha'])
  assert.equal(one.details.retired?.[0].tokens, 200)
  assert.deepEqual(one.details.retired?.[0].usage, {
    input: 120,
    output: 30,
    cacheRead: 40,
    cacheWrite: 10,
    cost: 0.25
  })
  const all = await f.call('disband', {})
  assert.deepEqual(all.details.workers, [])
  assert.deepEqual(all.details.retired?.map((w) => w.name), ['beta'])
})

test('first assignments start independently and share a single boot and context per name', async () => {
  const f = fixture(undefined, true)
  const create = { role: 'Inspect files', model: 'test/model', tools: ['read'], thinking: 'low', timeoutMs: 5000 }
  const first = f.call('task', { name: 'alpha', task: 'First', create })
  const follow = f.call('task', { name: 'alpha', task: 'Second', create, wait: false })
  const beta = f.call('task', { name: 'beta', task: 'Independent', create })
  assert.equal((await follow).isError, undefined)
  assert.equal(f.children.length, 2)
  assert.equal(f.children[0].requests.length, 0)
  const args = workerArgs(f, 0)
  assert.match(args.join(' '), /--model test\/model --thinking low --tools read/)
  assert.match(args.join(' '), /Inspect files/)
  const ready = { type: 'extension_ui_request', method: 'setStatus', statusKey: 'perm-ready', statusText: 'ready' }
  const collected = f.call('collect', { names: ['alpha'] })
  f.children[1].emitRecord(ready)
  assert.equal(f.children[1].requests[0].message, 'Task: Independent')
  f.children[1].complete('Beta done')
  assert.match((await beta).content[0].text, /Beta done/)
  assert.equal(f.children[0].requests.length, 0)
  f.children[0].emitRecord(ready)
  assert.equal(f.children[0].requests[0].message, 'Task: First')
  f.children[0].complete('First done')
  assert.match((await first).content[0].text, /First done/)
  await setImmediate()
  assert.equal(f.children[0].requests[1].message, 'Task: Second')
  f.children[0].complete('Second done')
  assert.match((await collected).content[0].text, /Second done/)
  const conflict = await f.call('task', { name: 'alpha', task: 'Change', create: { tools: ['write'] }, wait: false })
  assert.equal(conflict.isError, true)
  assert.deepEqual(f.killed, [])
  assert.equal(f.children[0].requests.length, 2)
  await f.call('disband', {})
})

test('inline creation respects cancellation and validation with an existing team', async () => {
  const f = fixture()
  const params = { name: 'new', task: 'Inspect', create: { role: 'Inspect' }, wait: false }
  const abort = new AbortController()
  abort.abort()
  assert.equal((await f.call('task', params, abort.signal)).isError, true)
  assert.equal((await f.call('task', { ...params, task: ' ' })).isError, true)
  assert.equal((await f.call('task', { ...params, create: undefined })).isError, true)
  assert.deepEqual((await f.call('status', {})).details.workers, [])
  for (let i = 0; i < 10; i++) await f.call('spawn', { name: 'named-' + i })
  assert.equal((await f.call('task', params)).isError, undefined)
  assert.equal(f.children.length, 11)
  await f.call('disband', {})
})

test('one Swarm call starts independent workers, returns in input order and replays individual reports', async () => {
  const f = fixture(undefined, true)
  const tasks = ['alpha', 'beta'].map(name => ({ name, task: 'Check ' + name, create: { tools: ['read'] } }))
  const pending = f.call('task', { tasks })
  assert.equal(f.children.length, 2)
  assert.equal(f.rosterWrites(), 1)
  const ready = { type: 'extension_ui_request', method: 'setStatus', statusKey: 'perm-ready', statusText: 'ready' }
  f.children[1].emitRecord(ready)
  assert.equal(f.children[1].requests[0].message, 'Task: Check beta')
  assert.equal(f.children[0].requests.length, 0)
  f.children[0].emitRecord(ready)
  assert.equal(f.children[0].requests[0].message, 'Task: Check alpha')
  f.children[1].complete('Second worker')
  const body = '🍵\n\n---\n\n' + '中文'.repeat(9000)
  f.children[0].complete(body)
  const report = await pending
  assert.equal(report.isError, false)
  assert.deepEqual(report.details.assignments?.map(entry => entry.status), ['completed', 'completed'])
  const items = itemsFromMessages([
    { role: 'assistant', timestamp: 1, content: [{ type: 'toolCall', id: 'group:1', name: 'swarm_task', arguments: { tasks } }] },
    { role: 'toolResult', timestamp: 2, toolCallId: 'group:1', toolName: 'swarm_task', isError: false,
      content: [{ type: 'text', text: report.content[0].text }], details: report.details }
  ])
  const assignments = swarmAssignments(items)
  assert.deepEqual(assignments.map(row => row.worker), ['alpha', 'beta'])
  assert.equal(findSubagentTask(items, 'group:1:0')?.output, '[alpha] idle\n\n' + body)
  assert.equal(findSubagentTask(items, 'group:1:1')?.output, '[beta] idle\n\nSecond worker')
  assert.equal(summarizeTool(items.find(item => item.kind === 'tool')!).detail, 'alpha, beta')
  await f.call('disband', {})
})

test('a batch reports sibling state together and leaves no pending update after the last result', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(undefined, true)
  const tasks = ['first', 'second'].map(name => ({ name, task: 'Read', create: {} }))
  const updates: ToolResult[] = []
  const pending = f.call('task', { tasks }, undefined, value => updates.push(value))
  for (const child of f.children) {
    child.emitRecord({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'perm-ready', statusText: 'ready' })
  }
  f.children[1].emitRecord({ type: 'agent_settled', aborted: true })
  await setImmediate()
  assert.equal(updates.length, 1)
  t.mock.timers.tick(400)
  assert.deepEqual(updates.map(update => update.details.assignments?.map(a => a.status)), [
    ['queued', 'queued'], ['running', 'failed']
  ])
  f.children[0].complete('Done')
  const report = await pending
  assert.equal(report.isError, true)
  assert.match(report.content[0].text, /turn was aborted/)
  t.mock.timers.tick(1000)
  assert.equal(updates.length, 2)
  await f.call('disband', {})
})

test('the next free worker takes unassigned work immediately and each report keeps its original index', async () => {
  const f = fixture()
  const tasks = ['alpha', 'beta'].map(name => ({ name, task: 'Named ' + name, create: { tools: ['read'] } }))
  const backlog = ['Three', 'Four', 'Five']
  const pending = f.call('task', { tasks, backlog })
  const [alpha, beta] = f.children
  beta.complete('B')
  await setImmediate()
  assert.equal(beta.requests[1].message, 'Task: Three')
  assert.equal(alpha.requests.length, 1)
  beta.complete('C')
  alpha.complete('A')
  await setImmediate()
  assert.equal(beta.requests[2].message, 'Task: Four')
  assert.equal(alpha.requests[1].message, 'Task: Five')
  alpha.complete('E')
  beta.complete('D')
  const report = await pending
  assert.equal(report.isError, false)
  assert.equal(f.children.length, 2)
  assert.equal(alpha.requests.length + beta.requests.length, 5)
  const items: ToolItem[] = [{
    id: 'pool', toolCallId: 'pool', kind: 'tool', toolName: 'swarm_task', args: { tasks, backlog },
    status: 'ok', timestamp: 1, order: 1, details: report.details, result: report.content[0].text
  }]
  const expected = ['alpha', 'beta', 'beta', 'beta', 'alpha']
  for (const [index, name] of expected.entries()) {
    const task = findSubagentTask(items, 'pool:' + index)
    assert.equal(task?.label, name)
    assert.equal(task?.output, '[' + name + '] idle\n\n' + 'ABCDE'[index])
  }
  assert.deepEqual(swarmAssignments(items).filter(row => row.worker === 'beta').map(row => row.task),
    ['Four', 'Three', 'Named beta'])
  await f.call('disband', {})
})

test('a named follow-up leaves the shared work for a free peer and does not delay its batch', async () => {
  const f = fixture()
  const tasks = ['alpha', 'beta'].map(name => ({ name, task: 'Start', create: {} }))
  const pending = f.call('task', { tasks, backlog: ['Shared'], keepAlive: false })
  const follow = f.call('message', { name: 'alpha', message: 'Long follow-up' })
  const [alpha, beta] = f.children
  alpha.complete('A')
  await setImmediate()
  assert.equal(alpha.requests[1].message, 'Message from the lead: Long follow-up')
  beta.complete('B')
  await setImmediate()
  assert.equal(beta.requests[1].message, 'Task: Shared')
  beta.complete('Shared done')
  const report = await pending
  assert.match(report.content[0].text, /Shared done/)
  assert.deepEqual(f.killed, [2])
  alpha.complete('Follow-up done')
  assert.match((await follow).content[0].text, /Follow-up done/)
  assert.equal(alpha.requests.length, 2)
  await f.call('disband', {})
})

test('a worker rejoins its batch after a named follow-up, unless the batch was cancelled', async () => {
  for (const cancel of [true, false]) {
    const f = fixture()
    const controller = new AbortController()
    const tasks = [{ name: 'alpha', task: 'Start', create: {} }]
    const pending = f.call('task', { tasks, backlog: ['Later'] }, controller.signal)
    const follow = f.call('message', { name: 'alpha', message: 'Follow-up' })
    const [alpha] = f.children
    alpha.complete('First')
    await setImmediate()
    assert.equal(alpha.requests.length, 2)
    if (cancel) {
      controller.abort()
      assert.deepEqual((await pending).details.assignments?.map(a => a.status), ['completed', 'aborted'])
      assert.deepEqual(f.killed, [])
    }
    alpha.complete('Separate')
    assert.equal((await follow).isError, false)
    await setImmediate()
    if (cancel) assert.equal(alpha.requests.length, 2)
    else {
      assert.equal(alpha.requests[2].message, 'Task: Later')
      alpha.complete('Last')
      assert.match((await pending).content[0].text, /Last/)
    }
    await f.call('disband', {})
  }
})

test('grouped reads start on both workers and out-of-order answers retain individual task reports', async () => {
  const f = fixture(undefined, false, '/context.mjs')
  const tasks = ['alpha', 'beta'].map(name => ({ name, task: name, create: { tools: ['read'] } }))
  const backlog = ['A', 'B', 'C', 'D']
  const args = { tasks, backlog, groupSize: 20, keepAlive: false }
  const pending = f.call('task', args)
  const [alpha, beta] = f.children
  assert.equal(alpha.requests[0].message, 'Task: alpha')
  assert.equal(beta.requests[0].message, 'Task: beta')
  beta.complete('Second')
  alpha.complete('First')
  await setImmediate()
  assert.deepEqual(f.children.map(child => child.requests.length), [2, 2])
  assert.match(String(beta.requests[1].message), /^Independent task: .*"id":3,"task":"A".*"id":4,"task":"B"/)
  assert.match(String(alpha.requests[1].message), /"id":5,"task":"C".*"id":6,"task":"D"/)
  const body = '中文🍵\n\n---\n\nMore'
  alpha.complete(JSON.stringify([{ id: 6, report: 'D' }, { id: 5, report: 'C' }]))
  beta.complete(JSON.stringify([{ id: 4, report: 'B' }, { id: 3, report: body }]))
  const result = await pending
  assert.equal(result.isError, false)
  const items: ToolItem[] = [{
    id: 'g', toolCallId: 'g', kind: 'tool', toolName: 'swarm_task', args,
    status: 'ok', timestamp: 1, order: 1, details: result.details, result: result.content[0].text
  }]
  const workers = ['alpha', 'beta', 'beta', 'beta', 'alpha', 'alpha']
  for (const [i, report] of ['First', 'Second', body, 'B', 'C', 'D'].entries()) {
    const task = findSubagentTask(items, 'g:' + i)
    assert.equal(task?.status, 'completed')
    assert.equal(task?.output, '[' + workers[i] + '] idle\n\n' + report)
  }
  assert.equal(f.killed.length, 2)
  await f.call('disband', {})
})

test('group report failures preserve good siblings and only unclaimed tasks fall back to single turns', async () => {
  const f = fixture()
  const tasks = [{ name: 'alpha', task: 'First', create: {} }]
  const backlog = ['A', 'B', 'C', 'D', 'E', 'F', 'G']
  const pending = f.call('task', { tasks, backlog, groupSize: 4 })
  const [alpha] = f.children
  alpha.complete('Named')
  await setImmediate()
  alpha.complete(JSON.stringify([
    { id: 2, report: 'Verified A' }, { id: 3, report: 'B' }, { id: 3, report: 'conflicting B' },
    { id: 4, error: 'Denied' }, { id: 6, report: 'Unclaimed' }
  ]))
  await setImmediate()
  assert.equal(alpha.requests[2].message, 'Task: E')
  alpha.complete('Verified E')
  await setImmediate()
  assert.equal(alpha.requests[3].message, 'Task: F')
  alpha.complete('Verified F')
  await setImmediate()
  assert.equal(alpha.requests[4].message, 'Task: G')
  alpha.complete('Verified G')
  const result = await pending
  assert.equal(result.isError, true)
  assert.deepEqual(result.details.assignments?.map(row => row.status),
    ['completed', 'completed', 'failed', 'failed', 'failed', 'completed', 'completed', 'completed'])
  assert.match(result.content[0].text, /Verified A[\s\S]*invalid report for job 3[\s\S]*Denied[\s\S]*invalid report for job 5[\s\S]*Verified E/)
  assert.doesNotMatch(result.content[0].text, /Unclaimed|conflicting B/)
  assert.equal(alpha.requests.length, 5)
  await f.call('disband', {})
})

test('uneven groups leave work for all ready members and accept a fenced JSON report', async () => {
  const f = fixture()
  const tasks = ['a', 'b', 'c'].map(name => ({ name, task: 'Initial', create: {} }))
  const pending = f.call('task', { tasks, backlog: ['A', 'B', 'C', 'D'], groupSize: 4 })
  f.children.forEach(c => c.complete('OK'))
  await setImmediate()
  assert.deepEqual(f.children.map(c => c.requests.length), [2, 2, 2])
  assert.equal((await f.call('status', {})).details.workers.length, 3)
  assert.equal(f.children[1].requests[1].message, 'Task: C')
  assert.equal(f.children[2].requests[1].message, 'Task: D')
  f.children[0].complete('```json\n[{"id":4,"report":"A"},{"id":5,"report":"B"}]\n```')
  f.children[1].complete('C')
  f.children[2].complete('D')
  assert.equal((await pending).isError, false)
  await f.call('disband', {})
})

test('an unreadable grouped reply cannot mark work as successful or trigger a replay', async () => {
  const f = fixture()
  const tasks = [{ name: 'a', task: 'First', create: {} }]
  const pending = f.call('task', { tasks, backlog: ['A', 'B'], groupSize: 2 })
  f.children[0].complete('OK')
  await setImmediate()
  f.children[0].complete('Everything should be fine')
  const result = await pending
  assert.equal(result.isError, true)
  assert.deepEqual(result.details.assignments?.map(a => a.status), ['completed', 'failed', 'failed'])
  assert.equal(f.children[0].requests.length, 2)
  await f.call('disband', {})
})

test('invalid group sizes never launch a worker and cancellation settles every claimed and unclaimed job', async () => {
  const f = fixture()
  const tasks = [{ name: 'alpha', task: 'First', create: {} }]
  const backlog = ['A', 'B', 'C']
  for (const groupSize of [0, -1, 1.5, null, '2', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await f.call('task', { tasks, groupSize, backlog })).isError, true)
  }
  assert.equal((await f.call('task', { tasks, groupSize: 2 })).isError, true)
  assert.equal(f.children.length, 0)
  const controller = new AbortController()
  const pending = f.call('task', { tasks, groupSize: 2, backlog }, controller.signal)
  f.children[0].complete('Done')
  await setImmediate()
  controller.abort()
  const result = await pending
  assert.deepEqual(result.details.assignments?.map(a => a.status), ['completed', 'aborted', 'aborted', 'aborted'])
  assert.equal(f.children[0].requests.length, 2)
  assert.deepEqual(f.killed, [1])
  await f.call('disband', {})
})

test('standalone batches reuse a process for backlog work then free it without losing reports', async () => {
  const f = fixture(undefined, false, '/context.mjs')
  const tasks = ['alpha', 'beta'].map(name => ({ name, task: 'Read', create: {} }))
  const pending = f.call('task', { tasks, backlog: ['Third'], keepAlive: false })
  const [alpha, beta] = f.children
  assert.ok(workerArgs(f, 0).includes('/context.mjs'))
  beta.complete('Two')
  await setImmediate()
  assert.equal(beta.requests[1].message, 'Independent task: Third')
  assert.deepEqual(f.killed, [])
  alpha.complete('One')
  await setImmediate()
  assert.deepEqual(f.killed, [1])
  beta.complete('Three')
  const result = await pending
  assert.equal(result.isError, false)
  assert.match(result.content[0].text, /One[\s\S]*Two[\s\S]*Three/)
  assert.deepEqual(f.killed, [1, 2])
  assert.deepEqual(f.roster().map((row: { recycled: boolean }) => row.recycled), [true, true])
  assert.match((await f.call('collect', {})).content[0].text, /One[\s\S]*Three/)
  await f.call('task', { name: 'alpha', task: 'Restart', wait: false })
  assert.equal(f.children.length, 3)
  assert.equal(f.children[2].requests[0].message, 'Task: Restart')
  await f.call('disband', {})
})

test('only independent backlog requests omit earlier tool output and the session stays intact', () => {
  const install = new Function(swarmWorkerContextExtension().replace('export default function', 'return function'))()
  let filter!: (event: { messages: unknown[] }) => { messages: unknown[] } | undefined
  install({ on: (name: string, fn: typeof filter) => { assert.equal(name, 'context'); filter = fn } })
  const earlier = [{ role: 'user', content: 'Task: First' }, { role: 'toolResult', content: 'Old' }]
  const current = [{ role: 'user', content: [{ type: 'text', text: 'Independent task: Another' }] },
    { role: 'assistant', content: 'Read' }, { role: 'toolResult', content: 'Fresh' }]
  const messages = [...earlier, ...current]
  assert.deepEqual(filter({ messages })?.messages, current)
  assert.deepEqual(messages, [...earlier, ...current])
  assert.equal(filter({ messages: [...messages, { role: 'user', content: 'Message from the lead: Compare both' }] }), undefined)
  assert.equal(filter({ messages: [...messages, { role: 'user', content: 'Task: Independent task: Quoted' }] }), undefined)
})

test('release does not tear down queued follow-ups or lose background reports', async () => {
  const f = fixture()
  const name = 'worker'
  await f.call('task', { name, task: 'First', create: {}, keepAlive: false, wait: false })
  const follow = f.call('message', { name, message: 'More' })
  f.children[0].complete('First')
  await setImmediate()
  assert.deepEqual(f.killed, [])
  f.children[0].complete('More')
  assert.match((await follow).content[0].text, /More/)
  const tasks = [{ name, task: 'Last' }]
  await f.call('task', { tasks, wait: false, keepAlive: false })
  f.children[0].complete('Last report')
  assert.deepEqual(f.killed, [1])
  assert.match((await f.call('collect', {})).content[0].text, /Last report/)
  await f.call('disband', {})
  assert.deepEqual(f.killed, [1])
})

test('lost workers never retry started work and cancellation settles unclaimed jobs', async () => {
  const f = fixture()
  const tasks = ['alpha', 'beta'].map(name => ({ name, task: name, create: {} }))
  const controller = new AbortController()
  const pending = f.call('task', { tasks, backlog: ['Three', 'Four', 'Five'] }, controller.signal)
  f.children[0].emit('close')
  f.children[1].complete('B')
  await setImmediate()
  assert.equal(f.children[1].requests[1].message, 'Task: Three')
  controller.abort()
  const report = await pending
  assert.equal(report.isError, true)
  assert.deepEqual(report.details.assignments?.map(a => a.status), ['failed', 'completed', 'aborted', 'aborted', 'aborted'])
  assert.equal(f.children.length, 2)
  assert.equal(f.children[0].requests.length, 1)
  assert.equal(f.children[1].requests.length, 2)
  assert.match(report.content[0].text, /Backlog task 3 did not start/)
  await f.call('disband', {})
})

test('invalid backlog entries and incompatible dispatches fail before any worker starts', async () => {
  const f = fixture()
  const tasks = [{ name: 'alpha', task: 'First', create: {} }]
  assert.equal((await f.call('task', { tasks, backlog: ['Second', ' '] })).isError, true)
  assert.equal((await f.call('task', { tasks, backlog: ['Second'], wait: false })).isError, true)
  assert.equal(f.children.length, 0)
})

test('a replacement process cannot inherit a pending shared assignment during handoff', async () => {
  const f = fixture()
  const tasks = [{ name: 'worker', task: 'First', create: { role: 'Original' } }]
  const pending = f.call('task', { tasks, backlog: ['Only for the original role'] })
  f.children[0].complete('Done')
  const replacement = f.call('spawn', { name: 'worker', role: 'New role' })
  await replacement
  const report = await pending
  assert.deepEqual(report.details.assignments?.map(a => a.status), ['completed', 'aborted'])
  assert.equal(f.children.length, 2)
  assert.equal(f.children[1].requests.length, 0)
  await f.call('disband', {})
})

test('a malformed batch starts no worker, including otherwise valid siblings', async () => {
  const f = fixture()
  const valid = { name: 'alpha', task: 'Read', create: {} }
  for (const params of [
    { tasks: [] }, { tasks: [valid, null] }, { tasks: [valid, { ...valid, name: 'ALPHA' }] },
    { tasks: [valid, { name: 'beta', task: 'Missing worker' }] }, { ...valid, tasks: [valid] },
    { tasks: [...Array.from({ length: 20 }, (_, i) => ({ ...valid, name: 'w-' + i })), { ...valid, task: ' ' }] }
  ]) assert.equal((await f.call('task', { ...params, wait: false })).isError, true)
  assert.equal(f.children.length, 0)
})

test('every member of a wide background batch runs before the first report is collected', async () => {
  const f = fixture()
  const tasks = Array.from({ length: 32 }, (_, i) => ({ name: 'w-' + i, task: 'Check', create: {} }))
  const controller = new AbortController()
  const dispatched = await f.call('task', { tasks, wait: false }, controller.signal)
  assert.equal(dispatched.isError, false)
  assert.deepEqual(dispatched.details.assignments?.map(entry => entry.status), Array(tasks.length).fill('dispatched'))
  assert.deepEqual(f.children.map(c => c.requests.length), Array(tasks.length).fill(1))
  const reports = f.call('collect', {})
  f.children.slice().reverse().forEach(c => c.complete('Done'))
  assert.equal((await reports).content[0].text.match(/Done/g)?.length, tasks.length)
  assert.deepEqual(f.roster().map((row: { status: string }) => row.status), Array(tasks.length).fill('idle'))
  controller.abort()
  assert.deepEqual(f.killed, [])
  await f.call('disband', {})
})

test('wide starts and completions share roster writes while dispatch stays immediate', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(undefined, true)
  const tasks = Array.from({ length: 24 }, (_, i) => ({ name: 'w-' + i, task: 'Check', create: {} }))
  const pending = f.call('task', { tasks })
  for (const child of f.children) {
    child.emitRecord({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'perm-ready', statusText: 'ready' })
    assert.equal(child.requests.length, 1)
  }
  assert.equal(f.rosterWrites(), 1)
  t.mock.timers.tick(16)
  assert.equal(f.rosterWrites(), 2)
  assert.deepEqual(f.roster().map((row: { status: string }) => row.status), Array(24).fill('working'))
  f.children.forEach(c => c.complete('Done'))
  assert.equal((await pending).isError, false)
  assert.deepEqual(f.roster().map((row: { status: string }) => row.status), Array(24).fill('idle'))
  t.mock.timers.tick(1000)
  assert.equal(f.rosterWrites(), 3)
  await f.call('disband', {})
})

test('one shared abort cancels a wide batch with a single final roster and leaves settled workers alone', async t => {
  const f = fixture()
  const controller = new AbortController()
  const listen = t.mock.method(controller.signal, 'addEventListener')
  const tasks = Array.from({ length: 20 }, (_, i) => ({ name: 'w-' + i, task: 'Check', create: {} }))
  const pending = f.call('task', { tasks }, controller.signal)
  assert.equal(listen.mock.callCount(), 1)
  f.children[0].complete('Done')
  controller.abort()
  const result = await pending
  assert.deepEqual(result.details.assignments?.map(a => a.status), ['completed', ...Array(19).fill('aborted')])
  assert.equal(f.rosterWrites(), 2)
  assert.deepEqual(f.killed, Array.from({ length: 19 }, (_, i) => i + 2))
  await f.call('disband', {})
})

test('a failed member and a batch abort preserve the other completed reports', async () => {
  const f = fixture()
  const tasks = ['done', 'crash', 'running'].map(name => ({ name, task: name, create: {} }))
  const controller = new AbortController()
  const pending = f.call('task', { tasks }, controller.signal)
  f.children[0].complete('Verified')
  f.children[1].emit('close')
  controller.abort()
  const report = await pending
  assert.equal(report.isError, true)
  const rows = swarmAssignments([{
    id: 'batch', toolCallId: 'batch', kind: 'tool', toolName: 'swarm_task', args: { tasks },
    status: 'error', timestamp: 1, order: 1, details: report.details, result: report.content[0].text
  }])
  assert.deepEqual(rows.map(row => row.status), ['completed', 'failed', 'aborted'])
  assert.equal(rows[0].result.output, '[done] idle\n\nVerified')
  assert.match(rows[1].result.errorMessage!, /exited/)
  assert.deepEqual(f.killed, [3])
  await f.call('disband', {})
})

test('collect waits for the running turn and returns its report', async () => {
  const f = fixture()
  await f.call('spawn', { name: 'worker' })
  await f.call('task', { name: 'worker', task: 'Inspect the fixture', wait: false })
  let collected = false
  const pending = f.call('collect', {}).then(result => { collected = true; return result })
  await setImmediate()
  assert.equal(collected, false)

  f.children[0].complete('First report')
  assert.match((await pending).content[0].text, /First report/)
})

test('worker snapshots show the current turn time and queue, and bulk stop preserves idle workers', async (t) => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const f = fixture()
  for (const name of ['first', 'second', 'idle']) await f.call('spawn', { name })
  now = 5000
  await f.call('task', { name: 'first', task: 'Running task', wait: false })
  await f.call('task', { name: 'first', task: 'Queued task', wait: false })
  await f.call('task', { name: 'second', task: 'Another running task', wait: false })
  now = 6000
  const live = await f.call('status', {})
  const workers = parseSwarmSnapshots(JSON.stringify(live.details.workers))
  assert.equal(workers[0].startedAt, 5000)
  assert.equal(workers[0].queued, 1)
  assert.equal(summarizeSwarm(workers).working, 2)

  await f.stop('*')
  const stopped = parseSwarmSnapshots(JSON.stringify(f.roster()))
  assert.deepEqual(stopped.map((worker) => worker.status), ['stopped', 'stopped', 'idle'])
  assert.equal(stopped[0].queued, undefined)
  assert.equal(stopped[0].finishedAt, 6000)
  assert.deepEqual(summarizeSwarm(stopped), { total: 3, working: 0, idle: 1, failed: 0, stopped: 2, tokens: 0 })
})

test('interleaved swarm activity shares a progress interval and each settlement flushes the latest state', async (t) => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const f = fixture()
  for (const name of ['alpha', 'beta']) {
    await f.call('spawn', { name })
    await f.call('task', { name, task: 'Inspect', wait: false })
  }
  const initial = f.rosterWrites()
  for (let index = 0; index < 100; index++) {
    for (const child of f.children) {
      child.emitRecord({ type: 'tool_execution_start', toolCallId: String(index), toolName: 'read' })
      child.emitRecord({ type: 'tool_execution_end', toolCallId: String(index) })
    }
  }
  assert.equal(f.rosterWrites(), initial)
  f.children[0].emitRecord({ type: 'tool_execution_start', toolCallId: 'one', toolName: 'grep' })
  f.children[0].emitRecord({ type: 'tool_execution_start', toolCallId: 'two', toolName: 'read' })
  now += 500
  f.children[1].emitRecord({ type: 'message_start', message: { role: 'assistant' } })
  assert.equal(f.rosterWrites(), initial + 1)
  assert.equal(f.roster()[0].toolName, 'grep, read')
  f.children[0].emitRecord({ type: 'tool_execution_end', toolCallId: 'one' })
  f.children[1].complete('Beta done')
  assert.equal(f.roster()[0].toolName, 'read')
  assert.equal(f.roster()[1].output, 'Beta done')
  f.children[0].complete('Alpha done')
  assert.equal(f.rosterWrites(), initial + 3)
  assert.equal(f.roster()[0].output, 'Alpha done')
  assert.equal(f.roster()[0].status, 'idle')
})

test('Swarm previews keep the latest 2000 units across buffer rollover, sibling updates and large deltas', async () => {
  const f = fixture()
  for (const name of ['alpha', 'beta']) await f.call('task', { name, create: {}, task: 'Inspect', wait: false })
  const emit = (delta: string) => f.children[0].emitRecord({
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta }
  })
  let text = ''
  for (const delta of ['a'.repeat(1999), 'bc', '中'.repeat(1998), '文', '🙂', 'x'.repeat(6000), 'tail']) {
    text += delta
    emit(delta)
    const snapshot = await f.call('status', {})
    assert.equal(parseSwarmSnapshots(JSON.stringify(snapshot.details.workers))[0].progressText, text.slice(-2000))
  }
  f.children[1].complete('Beta')
  assert.equal(f.roster()[0].progressText, text.slice(-2000))
  f.children[0].emitRecord({ type: 'message_start', message: { role: 'assistant' } })
  emit('Fresh')
  const snapshot = await f.call('status', {})
  assert.equal(parseSwarmSnapshots(JSON.stringify(snapshot.details.workers))[0].progressText, 'Fresh')
  f.children[0].complete(text)
  assert.equal(f.roster()[0].progressText, '')
  assert.ok((await f.call('collect', { names: ['alpha'] })).content[0].text.endsWith(text))
  await f.call('disband', {})
})

test('Swarm projects only canonical tool headers and emits them after a complete bounded record', () => {
  const load = new Function('StringDecoder', childRpcReader + swarmRpcProjection +
    '\nreturn (emit, fail) => createChildRpcReader(emit, fail, projectSwarmHeader)')
  const events: unknown[] = []
  let failures = 0
  const reader = load(StringDecoder)((event: unknown) => events.push(event), () => failures++)
  const content = [{ type: 'text', text: '飞🍵\u2028\u2029'.repeat(100) }]
  const end = { type: 'tool_execution_end', toolCallId: 'call_1|abc-2', toolName: 'read', result: { content } }
  const escaped = { ...end, toolCallId: '一个"工具' }
  const alternate = { type: end.type, result: end.result, toolCallId: 'call_2' }
  const final = { type: 'message_end', message: { role: 'assistant', content, usage: { output: 123 } } }
  const approval = { type: 'extension_ui_request', method: 'confirm', id: 'ask', message: content[0].text }
  const settled = { type: 'agent_settled', aborted: false }
  const message = { role: 'toolResult', content }
  const rest = [{ type: 'message_start', message }, { type: 'message_end', message }, escaped, alternate, approval, final, settled]
  const wire = Buffer.from('\r\n' + rest.map(event => JSON.stringify(event) + '\r\n').join(''))
  for (const step of [1, 31, 129, 255, 256, wire.length]) {
    events.length = 0
    const first = Buffer.from(JSON.stringify(end))
    for (let i = 0; i < first.length; i += step) reader.write(first.subarray(i, i + step))
    assert.deepEqual(events, [])
    for (let i = 0; i < wire.length; i += step) reader.write(wire.subarray(i, i + step))
    assert.deepEqual(events, [{ type: end.type, toolCallId: end.toolCallId }, escaped, alternate, approval, final, settled])
  }
  assert.equal(failures, 0)
  events.length = 0
  reader.write(Buffer.from(JSON.stringify(end)))
  const page = Buffer.alloc(1024 * 1024, 32)
  for (let i = 0; i < 64; i++) reader.write(page)
  reader.write(Buffer.from('\n'))
  assert.equal(failures, 1)
  assert.deepEqual(events, [])
})

test('background work is collectable during permission startup and fails cleanly on a lost child', async () => {
  const f = fixture(undefined, true)
  const boot = f.call('spawn', { name: 'worker' })
  const accepted = await f.call('task', { name: 'worker', task: 'Deferred', wait: false })
  assert.equal(accepted.isError, undefined)
  assert.equal(f.children[0].requests.length, 0)
  const report = f.call('collect', {})
  f.children[0].emitRecord({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'perm-ready', statusText: 'ready' })
  await boot
  assert.equal(f.children[0].requests.length, 1)
  f.children[0].complete('Boot report')
  assert.match((await report).content[0].text, /Boot report/)
  await f.stop('worker')
  await f.call('message', { name: 'worker', message: 'Another turn', wait: false })
  const waiting = f.call('collect', {})
  f.children[1].emit('close')
  assert.match((await waiting).content[0].text, /process exited/)
  assert.equal(f.children[1].requests.length, 0)
})

test('a retired process cannot settle the replacement worker turn', async () => {
  const f = fixture()
  await f.call('spawn', { name: 'worker' })
  const retired = f.children[0]
  await f.stop('worker')
  const pending = f.call('task', { name: 'worker', task: 'New report' })
  await setImmediate()
  const current = f.children[1]
  assert.equal(current.requests.length, 1)

  retired.complete('Stale report')
  retired.emit('close')
  assert.equal(f.roster()[0].status, 'working')
  current.complete('Current report')
  const result = await pending
  assert.match(result.content[0].text, /Current report/)
  assert.equal(result.isError, false)
})

test('changing a worker role restarts its process and says the context was lost', async () => {
  const f = fixture()
  await f.call('spawn', { name: 'worker', role: 'Reviews changes' })
  assert.equal(f.children.length, 1)
  assert.match(workerArgs(f, 0).join(' '), /Reviews changes/)

  const restarted = await f.call('spawn', { name: 'worker', role: 'Writes fixes' })
  assert.equal(restarted.isError, undefined)
  assert.match(restarted.content[0].text, /restarted/i)
  assert.match(restarted.content[0].text, /context .* gone/i)
  assert.equal(f.children.length, 2, 'the old process is replaced rather than reused')
  assert.deepEqual(f.killed, [1], 'the process that served the old role is killed')
  const args = workerArgs(f, 1)
  assert.match(args[args.indexOf('--append-system-prompt') + 1]!, /Writes fixes/)
  assert.equal(f.roster()[0].recycled, true, 'the panel can say the process was replaced')

  const withTools = await f.call('spawn', { name: 'worker', role: 'Writes fixes', tools: ['read'] })
  assert.match(withTools.content[0].text, /restarted/i)
  assert.equal(f.children.length, 3, 'a new tool allowlist also needs a new argv')
  assert.equal(workerArgs(f, 2)[workerArgs(f, 2).indexOf('--tools') + 1], 'read')
})

test('spawning a worker with its current settings keeps its process and context', async () => {
  const f = fixture()
  await f.call('spawn', { name: 'worker', role: 'Reviews changes', model: 'x/y', tools: ['read'] })
  const again = await f.call('spawn', { name: 'worker', role: 'Reviews changes', model: 'x/y', tools: ['read'] })
  assert.equal(again.isError, undefined)
  assert.doesNotMatch(again.content[0].text, /restarted/i)
  assert.equal(f.children.length, 1)
  assert.deepEqual(f.killed, [])
})

test('a model the worker reported is a reading, not a spawn setting', async () => {
  const f = fixture()
  await f.call('spawn', { name: 'worker' })
  await f.call('task', { name: 'worker', task: 'Do it', wait: false })
  f.children[0].emitRecord({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], model: 'provider/model' }
  })
  f.children[0].emitRecord({ type: 'agent_settled', aborted: false })
  await setImmediate()
  assert.equal(f.roster()[0].model, 'provider/model', 'the snapshot still names the model the worker used')

  const again = await f.call('spawn', { name: 'worker' })
  assert.doesNotMatch(again.content[0].text, /restarted/i)
  assert.equal(f.children.length, 1, 'an observed model must not look like a configuration change')
})

test('a new turn timeout reaches the live worker without a restart', async () => {
  const f = fixture()
  await f.call('spawn', { name: 'worker' })
  const again = await f.call('spawn', { name: 'worker', timeoutMs: 5000 })
  assert.doesNotMatch(again.content[0].text, /restarted/i)
  assert.equal(f.children.length, 1)
  assert.deepEqual(f.killed, [])
})

test('idle recycle frees unused and failed workers, leaving queued workers and reports intact', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture()
  for (const name of ['unused', 'failed', 'one', 'two', 'three', 'four', 'five']) await f.call('spawn', { name })
  f.children[1].stdin.writable = false
  const rejected = await f.call('task', { name: 'failed', task: 'Broken input', wait: false })
  assert.equal(rejected.isError, true)
  for (const name of ['one', 'two', 'three', 'four', 'five']) {
    await f.call('task', { name, task: 'Keep alive', wait: false })
  }
  t.mock.timers.tick(10 * 60 * 1000)
  assert.deepEqual(f.killed, [1, 2])
  assert.match((await f.call('collect', { names: ['failed'] })).content[0].text, /not accepting input/)
  f.children[2].complete('Done')
  await setImmediate()
  assert.equal(f.children[6].requests.length, 1)
  await f.call('disband', {})
})

test('an unanswered tool approval does not block a sibling and replies stay with their original children', async () => {
  const decisions: ((answer: boolean) => void)[] = []
  const f = fixture(() => new Promise(resolve => decisions.push(resolve)), true)
  const tasks = ['alpha', 'beta'].map(name => ({ name, task: 'Read', create: {} }))
  await f.call('task', { tasks, wait: false })
  for (const child of f.children) {
    child.emitRecord({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'perm-ready', statusText: 'ready' })
    // Request IDs need only be unique within one child.
    child.emitRecord({ type: 'extension_ui_request', method: 'confirm', title: 'perm-ready', id: 'same',
      message: JSON.stringify({ toolName: 'read', input: { path: 'fixture.txt' } }) })
  }
  await setImmediate()
  assert.equal(decisions.length, 2)
  decisions[1](true)
  await setImmediate()
  assert.equal(f.children[0].requests.length, 1)
  assert.deepEqual(f.children[1].requests[1], { type: 'extension_ui_response', id: 'same', confirmed: true })
  decisions[0](false)
  await setImmediate()
  assert.deepEqual(f.children[0].requests[1], { type: 'extension_ui_response', id: 'same', confirmed: false })
  await f.call('disband', {})
})

test('stopping a worker cancels its approval and keeps the reply away from the next process', async () => {
  let approvalSignal: AbortSignal | undefined
  const f = fixture((_title, _message, { signal }) => {
    approvalSignal = signal
    return new Promise(resolve => signal.addEventListener('abort', () => resolve(false), { once: true }))
  })
  await f.call('spawn', { name: 'worker' })
  const retired = f.children[0]
  retired.emitRecord({ type: 'extension_ui_request', method: 'confirm', id: 'old-request', title: 'Confirm' })
  await setImmediate()
  assert.equal(approvalSignal?.aborted, false)

  await f.stop('worker')
  await f.call('task', { name: 'worker', task: 'Next request', wait: false })
  assert.equal(approvalSignal?.aborted, true)
  assert.deepEqual(f.children[1].requests.map(request => request.type), ['prompt'])
})

test('a turn cancelled during permission startup never sends a prompt', async () => {
  const f = fixture(undefined, true)
  const controller = new AbortController()
  const pending = f.call('task', { name: 'worker', task: 'Cancelled request', create: {} }, controller.signal)
  await setImmediate()
  controller.abort()

  assert.equal((await pending).isError, true)
  f.children[0].emitRecord({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'perm-ready', statusText: 'ready' })
  assert.deepEqual(f.children[0].requests, [])
  assert.match((await f.call('collect', { names: ['worker'] })).content[0].text, /cancelled/)
  assert.equal((await f.call('task', { name: 'worker', task: 'New request', wait: false })).isError, undefined)
  assert.equal(f.children[0].requests.length, 1)
  await f.call('disband', {})
})

test('bulk stop also cancels swarm turns still waiting for permission startup', async () => {
  const f = fixture(undefined, true)
  const ready = { type: 'extension_ui_request', method: 'setStatus', statusKey: 'perm-ready', statusText: 'ready' }
  for (const name of ['one', 'two', 'three', 'four']) {
    await f.call('task', { name, task: 'Run', create: {}, wait: false })
    f.children.at(-1)!.emitRecord(ready)
  }
  const pending = f.call('task', { name: 'five', task: 'Queued', create: {} })
  const idle = f.call('spawn', { name: 'idle' })
  f.children[5].emitRecord(ready)
  await idle
  await setImmediate()
  const status = await f.call('status', {})
  assert.equal(parseSwarmSnapshots(JSON.stringify(status.details.workers))[4].queued, 1)
  await f.stop('*')
  assert.equal((await pending).isError, true)
  assert.deepEqual(f.children[4].requests, [])
  assert.deepEqual(f.roster().map((worker: { status: string }) => worker.status), ['stopped', 'stopped', 'stopped', 'stopped', 'stopped', 'idle'])
})

test('background work runs independently and collect follows a same-worker queue through handoff', async () => {
  const f = fixture()
  const names = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight']
  for (const name of names) await f.call('spawn', { name })
  const accepted: string[] = []
  for (const name of names) {
    void f.call('task', { name, task: 'First', wait: false }).then(result => {
      if (!result.isError) accepted.push(name)
    })
  }
  await setImmediate()
  assert.deepEqual(accepted, names)
  assert.deepEqual(f.children.map(child => child.requests.length), Array(names.length).fill(1))
  await f.call('message', { name: 'five', message: 'Second', wait: false })
  const reports = f.call('collect', { names: ['five', 'six'] })
  f.children[0].complete('One')
  await setImmediate()
  assert.equal(f.children[4].requests[0].message, 'Task: First')
  f.children[4].complete('Intermediate report')
  const handoff = f.call('collect', { names: ['five'] })
  for (let i = 5; i < names.length; i++) {
    await setImmediate()
    assert.equal(f.children[i].requests.length, 1)
    assert.equal(f.children[4].requests.length, 2)
    f.children[i].complete(names[i] + ' report')
  }
  await setImmediate()
  assert.equal(f.children[4].requests[1].message, 'Message from the lead: Second')
  f.children[4].complete('Final report')
  assert.match((await reports).content[0].text, /Final report[\s\S]*six report/)
  assert.match((await handoff).content[0].text, /Final report/)
  const writes = f.rosterWrites()
  await f.call('disband', {})
  assert.equal(f.rosterWrites(), writes + 1)
  assert.deepEqual(f.roster(), [])
})

test('long queues preserve context order without delaying an independent worker', async () => {
  const f = fixture()
  for (let i = 0; i < 20; i++) {
    const result = await f.call('task', { name: 'one', task: String(i), create: {}, wait: false })
    assert.ok(!result.isError)
  }
  const other = f.call('task', { name: 'two', task: 'Independent', create: {} })
  f.children[1].complete('Other done')
  assert.match((await other).content[0].text, /Other done/)
  const tail = f.call('collect', { names: ['one'] })
  for (let i = 0; i < 20; i++) {
    assert.equal(f.children[0].requests.length, i + 1)
    assert.equal(f.children[0].requests[i].message, 'Task: ' + i)
    f.children[0].complete('Report ' + i)
    await setImmediate()
  }
  assert.match((await tail).content[0].text, /Report 19/)
  await f.call('disband', {})
})

test('cancelling a queued follow-up releases its caller without disturbing the running task', async () => {
  const f = fixture()
  await f.call('spawn', { name: 'worker' })
  const first = f.call('task', { name: 'worker', task: 'Keep working' })
  const abort = new AbortController()
  const next = f.call('message', { name: 'worker', message: 'Skip this' }, abort.signal)
  const collect = f.call('collect', {})
  abort.abort()
  assert.equal((await next).isError, true)
  assert.match((await collect).content[0].text, /cancelled/)
  f.children[0].complete('Done')
  assert.equal((await first).isError, false)
  assert.equal(f.children[0].requests.length, 1)
})

test('disband rejects an invalid name and publishes the empty roster after removal', async () => {
  const f = fixture()
  await f.call('spawn', { name: 'worker' })
  assert.equal((await f.call('disband', { name: 'invalid name' })).isError, true)
  assert.deepEqual(f.killed, [])
  await f.call('disband', { name: 'worker' })
  assert.deepEqual(f.roster(), [])
  assert.deepEqual(f.killed, [1])
})

test('a session shutdown closes workers and removes the exit listener', async () => {
  const f = fixture()
  await f.call('spawn', { name: 'worker' })
  f.handlers.get('session_shutdown')?.()
  assert.deepEqual(f.killed, [1])
  assert.equal(f.proc.listenerCount('exit'), 0)
})

test('a reopened conversation uses the newest complete roster, including removed workers', () => {
  const report = (toolName: string, timestamp: number, finishedAt: number, names: string[]): ToolItem => ({
    id: toolName,
    kind: 'tool',
    toolCallId: toolName,
    toolName,
    args: {},
    status: 'ok',
    timestamp,
    order: timestamp,
    finishedAt,
    details: { workers: names.map(name => ({ name, status: 'idle' })) }
  })
  const initial = report('swarm_spawn', 1, 2, ['worker-a', 'worker-b'])
  const disband = report('swarm_disband', 3, 6, ['worker-b'])
  const earlierResult = report('swarm_status', 4, 5, ['worker-a', 'worker-b'])
  assert.deepEqual(swarmWorkers([initial, disband, earlierResult]).map(worker => worker.name), ['worker-b'])
  assert.deepEqual(swarmWorkers([initial, report('swarm_disband', 3, 6, [])]), [])
})

test('swarm_collect unblocks immediately when its AbortSignal fires', async () => {
  const f = fixture()
  await f.call('spawn', { name: 'worker' })
  await f.call('task', { name: 'worker', task: 'Slow task', wait: false })
  const controller = new AbortController()
  const pending = f.call('collect', {}, controller.signal)
  await setImmediate()
  controller.abort()

  const result = await pending
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /cancelled/i)
})

test('queued swarm_task with wait=false returns immediately and swarm_collect gathers the queued turn', async () => {
  const f = fixture()
  await f.call('spawn', { name: 'worker' })
  await f.call('task', { name: 'worker', task: 'First task', wait: false })

  // Dispatching a second background task while the first is still running must not block.
  const secondDispatch = await f.call('task', { name: 'worker', task: 'Queued follow-up', wait: false })
  assert.equal(secondDispatch.isError, undefined)
  assert.match(secondDispatch.content[0].text, /Dispatched/)

  const collected = f.call('collect', { names: ['worker'] })
  await setImmediate()
  f.children[0].complete('First done')
  await setImmediate()
  f.children[0].complete('Queued done')

  const result = await collected
  assert.equal(result.isError, undefined)
  assert.match(result.content[0].text, /Queued done/)
})

test('forwardDialog never promotes an untitled confirm with JSON body to the private approval title', async () => {
  const seen: { title: string; message: string }[] = []
  const source = swarmExtension({ permissionTitle: 'secret-approval-title' })
    .replace(/^import .*;$/gm, '')
    .replace('export default function', 'return function')
  const children: WorkerProcess[] = []
  const tools = new Map<string, {
    name: string
    execute: (id: string, params: object, signal: AbortSignal | undefined, update: undefined, ctx: unknown) => Promise<ToolResult>
  }>()
  const proc = Object.assign(new EventEmitter(), { argv: ['node', 'fake-pi'], execPath: 'node', platform: 'linux', kill: () => {} })
  const spawn = () => {
    const child = Object.assign(new WorkerProcess(), { pid: children.length + 1 })
    children.push(child)
    return child
  }
  const ctx = {
    cwd: 'C:/lead-project',
    ui: {
      confirm: async (title: string, message: string) => {
        seen.push({ title, message })
        return true
      },
      setStatus: () => {}
    }
  }
  const load = new Function('spawn', 'existsSync', 'StringDecoder', 'Type', 'process', source)
  load(spawn, () => true, StringDecoder, Type, proc)({
    on: () => {},
    registerCommand: () => {},
    registerTool: (tool: NonNullable<ReturnType<typeof tools.get>>) => tools.set(tool.name, tool)
  })
  await tools.get('swarm_spawn')!.execute('c', { name: 'worker' }, undefined, undefined, ctx)
  const child = children[0]!

  // Untitled confirm carrying JSON must keep empty title and must NOT be promoted to secret-approval-title.
  child.emitRecord({
    type: 'extension_ui_request',
    method: 'confirm',
    id: 'spoof-1',
    title: '',
    message: JSON.stringify({ toolName: 'read', input: { path: 'a.txt' }, toolSource: 'builtin' })
  })
  // Genuine approval with exact PERMISSION_TITLE gets lead cwd injected.
  child.emitRecord({
    type: 'extension_ui_request',
    method: 'confirm',
    id: 'real-1',
    title: 'secret-approval-title',
    message: JSON.stringify({ toolName: 'bash', input: { command: 'echo hi' } })
  })
  // Malformed approval claiming PERMISSION_TITLE is rejected immediately without opening a dialog.
  child.emitRecord({
    type: 'extension_ui_request',
    method: 'confirm',
    id: 'bad-1',
    title: 'secret-approval-title',
    message: 'not-json'
  })
  await setImmediate()
  await setImmediate()

  assert.equal(seen.length, 2)
  assert.equal(seen[0]?.title, '')
  assert.equal(seen[1]?.title, 'secret-approval-title')
  assert.equal(JSON.parse(seen[1]!.message).cwd, 'C:/lead-project')
  assert.ok(
    child.requests.some((r) => r.type === 'extension_ui_response' && r.id === 'bad-1' && r.confirmed === false)
  )
})

test('Windows bulk release shares taskkill and only falls back for surviving children', async () => {
  const source = swarmExtension().replace(/^import .*;$/gm, '').replace('export default function', 'return function')
  const execs: string[][] = []
  const killed: number[] = []
  const children: (WorkerProcess & { pid: number; exitCode: number | null })[] = []
  const spawn = () => {
    const pid = 400 + children.length
    const child = Object.assign(new WorkerProcess(), {
      pid, exitCode: null as number | null, signalCode: null, kill: () => killed.push(pid)
    })
    children.push(child)
    return child
  }
  const proc = Object.assign(new EventEmitter(), { argv: ['node', 'fake-pi'], execPath: 'node', platform: 'win32' })
  const exec = (_command: string, args: string[], _options: object, callback: (error: Error) => void) => {
    execs.push(args)
    children[1].exitCode = 0
    callback(new Error('One process already exited'))
  }
  const tools = new Map<string, { name: string; execute: (...args: unknown[]) => Promise<ToolResult> }>()
  const load = new Function('spawn', 'execFile', 'existsSync', 'StringDecoder', 'Type', 'process', source)
  load(spawn, exec, () => true, StringDecoder, Type, proc)({
    on() {}, registerCommand() {},
    registerTool: (tool: NonNullable<ReturnType<typeof tools.get>>) => tools.set(tool.name, tool)
  })
  const ctx = { cwd: process.cwd(), ui: { setStatus() {} } }
  const tasks = ['a', 'b', 'c'].map(name => ({ name, task: 'Read', create: {} }))
  await tools.get('swarm_task')!.execute('c', { tasks, wait: false }, undefined, undefined, ctx)
  const closing = tools.get('swarm_disband')!.execute('d', {}, undefined, undefined, ctx)
  children[0].exitCode = 0
  await closing
  assert.deepEqual(execs, [['/PID', '401', '/PID', '402', '/T', '/F']])
  assert.deepEqual(killed, [402])
})

async function verifyWindowsShutdown(event: 'exit' | 'session_shutdown') {
  const syncCalls: unknown[][] = []
  let sigkills = 0
  const source = swarmExtension()
    .replace(/^import .*;$/gm, '')
    .replace('export default function', 'return function')
  const tools = new Map<string, {
    name: string
    execute: (id: string, params: object, signal: AbortSignal | undefined, update: undefined, ctx: unknown) => Promise<ToolResult>
  }>()
  const proc = Object.assign(new EventEmitter(), { argv: ['node', 'fake-pi'], execPath: 'node', platform: 'win32', kill: () => {} })
  const spawn = () =>
    Object.assign(new WorkerProcess(), {
      pid: 4242,
      exitCode: null,
      signalCode: null,
      kill: () => { sigkills += 1 }
    })
  const execFileSync = (...args: unknown[]) => {
    syncCalls.push(args)
    throw new Error('taskkill unavailable')
  }
  const ctx = { cwd: process.cwd(), ui: { setStatus: () => {} } }
  let shutdown: (() => Promise<void>) | undefined
  const load = new Function('spawn', 'execFile', 'execFileSync', 'existsSync', 'StringDecoder', 'Type', 'process', source)
  load(spawn, () => {}, execFileSync, () => true, StringDecoder, Type, proc)({
    on: (name: string, handler: () => Promise<void>) => {
      if (name === 'session_shutdown') shutdown = handler
    },
    registerCommand: () => {},
    registerTool: (tool: NonNullable<ReturnType<typeof tools.get>>) => tools.set(tool.name, tool)
  })
  await tools.get('swarm_spawn')!.execute('c', { name: 'worker' }, undefined, undefined, ctx)

  if (event === 'exit') proc.emit('exit')
  else {
    assert.ok(shutdown)
    await shutdown()
  }
  assert.equal(syncCalls.length, 1)
  assert.equal(syncCalls[0]?.[0], 'taskkill.exe')
  assert.equal(sigkills, 1, 'fallback SIGKILL must fire when taskkill.exe fails')
}

test('Windows stopOnExit uses synchronous taskkill and falls back to SIGKILL on error', async () => {
  await verifyWindowsShutdown('exit')
})

test('Windows session shutdown finishes worker cleanup before the lead can exit', async () => {
  await verifyWindowsShutdown('session_shutdown')
})

test('parallel swarm_task calls to a cold worker queue cleanly instead of failing', async () => {
  const source = swarmExtension({ permissionExtensionPath: '/perm.mjs', permissionTitle: 'perm-ready' })
    .replace(/^import .*;$/gm, '')
    .replace('export default function', 'return function')
  const children: WorkerProcess[] = []
  const tools = new Map<string, {
    name: string
    execute: (id: string, params: object, signal: AbortSignal | undefined, update: undefined, ctx: unknown) => Promise<ToolResult>
  }>()
  const proc = Object.assign(new EventEmitter(), { argv: ['node', 'fake-pi'], execPath: 'node', platform: 'linux', kill: () => {} })
  const spawn = () => {
    const child = Object.assign(new WorkerProcess(), { pid: children.length + 1 })
    children.push(child)
    return child
  }
  const ctx = { cwd: process.cwd(), ui: { setStatus: () => {} } }
  const load = new Function('spawn', 'existsSync', 'StringDecoder', 'Type', 'process', source)
  load(spawn, () => true, StringDecoder, Type, proc)({
    on: () => {},
    registerCommand: () => {},
    registerTool: (tool: NonNullable<ReturnType<typeof tools.get>>) => tools.set(tool.name, tool)
  })
  // Spawn worker and immediately retire its process so it is cold on the next tasks.
  const spawnPending = tools.get('swarm_spawn')!.execute('s1', { name: 'coder' }, undefined, undefined, ctx)
  await setImmediate()
  children[0]!.emitRecord({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'perm-ready', statusText: 'ready' })
  await spawnPending
  children[0]!.emit('close')
  await setImmediate()

  // Dispatch two tasks concurrently while the replacement process is still booting.
  const first = tools.get('swarm_task')!.execute('t1', { name: 'coder', task: 'Task one' }, undefined, undefined, ctx)
  const second = tools.get('swarm_task')!.execute('t2', { name: 'coder', task: 'Task two' }, undefined, undefined, ctx)
  await setImmediate()
  assert.equal(children.length, 2)
  children[1]!.emitRecord({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'perm-ready', statusText: 'ready' })
  await setImmediate()
  await setImmediate()

  children[1]!.complete('First done')
  await setImmediate()
  await setImmediate()
  children[1]!.complete('Second done')

  const [r1, r2] = await Promise.all([first, second])
  assert.equal(r1.isError, false)
  assert.equal(r2.isError, false)
  assert.match(r1.content[0]!.text, /First done/)
  assert.match(r2.content[0]!.text, /Second done/)
})

test('stopping a swarm worker cancels its open editor dialog and unblocks uiQueue for sibling workers', async () => {
  const statusEvents: Array<[string, string | undefined]> = []
  let secondConfirmCalled = false
  const source = swarmExtension()
    .replace(/^import .*;$/gm, '')
    .replace('export default function', 'return function')
  const children: WorkerProcess[] = []
  const commands = new Map<string, { handler: (name: string) => Promise<void> }>()
  const tools = new Map<string, {
    name: string
    execute: (id: string, params: object, signal: AbortSignal | undefined, update: undefined, ctx: unknown) => Promise<ToolResult>
  }>()
  const proc = Object.assign(new EventEmitter(), { argv: ['node', 'fake-pi'], execPath: 'node', platform: 'linux', kill: () => {} })
  const spawn = () => {
    const child = Object.assign(new WorkerProcess(), { pid: children.length + 1 })
    children.push(child)
    return child
  }
  const ctx = {
    cwd: process.cwd(),
    ui: {
      // Never resolves on its own — simulates a stuck modal when the worker stops.
      editor: () => new Promise(() => {}),
      confirm: async () => {
        secondConfirmCalled = true
        return true
      },
      setStatus: (key: string, value: string | undefined) => statusEvents.push([key, value])
    }
  }
  const load = new Function('spawn', 'existsSync', 'StringDecoder', 'Type', 'process', source)
  load(spawn, () => true, StringDecoder, Type, proc)({
    on: () => {},
    registerCommand: (name: string, cmd: NonNullable<ReturnType<typeof commands.get>>) => commands.set(name, cmd),
    registerTool: (tool: NonNullable<ReturnType<typeof tools.get>>) => tools.set(tool.name, tool)
  })
  await tools.get('swarm_spawn')!.execute('s1', { name: 'alpha' }, undefined, undefined, ctx)
  await tools.get('swarm_spawn')!.execute('s2', { name: 'beta' }, undefined, undefined, ctx)

  children[0]!.emitRecord({ type: 'extension_ui_request', method: 'editor', id: 'ed-1', title: 'Edit plan' })
  children[1]!.emitRecord({ type: 'extension_ui_request', method: 'confirm', id: 'cf-2', title: 'Confirm beta' })
  await setImmediate()
  assert.equal(secondConfirmCalled, false, 'uiQueue should be serialized behind alpha editor')
  const pendingEvent = statusEvents.find(([k, v]) => k === SUBAGENT_EDITOR_PENDING_STATUS_KEY && Boolean(v))
  assert.ok(pendingEvent, 'pending editor token must be published')

  await commands.get('desktop-swarm-stop')!.handler('alpha')
  await setImmediate()
  await setImmediate()
  assert.ok(
    statusEvents.some(([k, v]) => k === SUBAGENT_EDITOR_CANCEL_STATUS_KEY && v === pendingEvent![1]),
    'stopping worker must publish editor cancel token'
  )
  assert.equal(secondConfirmCalled, true, 'sibling worker confirm must unblock after alpha stops')
})

test('swarm worker spawn strips bridge bearer token environment variables', async () => {
  let capturedEnv: Record<string, string | undefined> | undefined
  const source = swarmExtension()
    .replace(/^import .*;$/gm, '')
    .replace('export default function', 'return function')
  const children: WorkerProcess[] = []
  const tools = new Map<string, {
    name: string
    execute: (id: string, params: object, signal: AbortSignal | undefined, update: undefined, ctx: unknown) => Promise<ToolResult>
  }>()
  const proc = Object.assign(new EventEmitter(), {
    argv: ['node', 'fake-pi'],
    execPath: 'node',
    platform: 'linux',
    pid: 12345,
    env: {
      PATH: '/usr/bin',
      PI_DESKTOP_BROWSER_BRIDGE_URL: 'http://127.0.0.1:1',
      PI_DESKTOP_BROWSER_BRIDGE_TOKEN: 'secret-browser',
      PI_DESKTOP_SCHEDULE_BRIDGE_URL: 'http://127.0.0.1:2',
      PI_DESKTOP_SCHEDULE_BRIDGE_TOKEN: 'secret-schedule',
      PI_DESKTOP_SCHEDULE_BRIDGE_CWD: '/project'
    },
    kill: () => {}
  })
  const spawn = (_cmd: string, _args: string[], options?: { env?: Record<string, string | undefined> }) => {
    capturedEnv = options?.env
    const child = Object.assign(new WorkerProcess(), { pid: children.length + 1 })
    children.push(child)
    return child
  }
  const ctx = { cwd: process.cwd(), ui: { setStatus: () => {} } }
  const load = new Function('spawn', 'existsSync', 'StringDecoder', 'Type', 'process', source)
  load(spawn, () => true, StringDecoder, Type, proc)({
    on: () => {},
    registerCommand: () => {},
    registerTool: (tool: NonNullable<ReturnType<typeof tools.get>>) => tools.set(tool.name, tool)
  })
  await tools.get('swarm_spawn')!.execute('s1', { name: 'alpha' }, undefined, undefined, ctx)
  assert.ok(capturedEnv, 'spawn must receive explicit sanitized env')
  assert.equal(capturedEnv!.PATH, '/usr/bin')
  assert.equal(capturedEnv!.PI_DESKTOP_BROWSER_BRIDGE_URL, undefined)
  assert.equal(capturedEnv!.PI_DESKTOP_BROWSER_BRIDGE_TOKEN, undefined)
  assert.equal(capturedEnv!.PI_DESKTOP_SCHEDULE_BRIDGE_URL, undefined)
  assert.equal(capturedEnv!.PI_DESKTOP_SCHEDULE_BRIDGE_TOKEN, undefined)
  assert.equal(capturedEnv!.PI_DESKTOP_SCHEDULE_BRIDGE_CWD, undefined)
})
