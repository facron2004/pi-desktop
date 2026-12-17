import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { StringDecoder } from 'node:string_decoder'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { Type } from 'typebox'
import { childRpcReader, swarmRpcProjection } from '../src/main/pi/child-rpc-reader'
import { swarmExtension } from '../src/main/pi/swarm'
import { SUBAGENT_EDITOR_CANCEL_STATUS_KEY, SUBAGENT_EDITOR_PENDING_STATUS_KEY } from '../src/shared/types'
import { parseSwarmSnapshots, summarizeSwarm, swarmWorkers } from '../src/renderer/src/lib/swarm'
import type { ToolItem } from '../src/renderer/src/lib/thread'

interface ToolResult {
  content: { text: string }[]
  details: { workers: { name: string; status: string }[] }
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

function fixture(confirm?: ConfirmDialog, requireReady = false) {
  const children: WorkerProcess[] = []
  const killed: number[] = []
  const handlers = new Map<string, () => void>()
  const commands = new Map<string, { handler: (name: string) => Promise<void> }>()
  const tools = new Map<string, {
    name: string
    execute: (id: string, params: object, signal: AbortSignal | undefined, update: undefined, ctx: unknown) => Promise<ToolResult>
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
  const source = swarmExtension(requireReady ? { permissionExtensionPath: '/perm.mjs', permissionTitle: 'perm-ready' } : {})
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
    call: (name: string, params: object, signal?: AbortSignal) => tools.get(`swarm_${name}`)!.execute('call', params, signal, undefined, ctx),
    stop: (name: string) => commands.get('desktop-swarm-stop')!.handler(name)
  }
}

function workerArgs(f: ReturnType<typeof fixture>, index: number): string[] {
  return (f.invocations[index]?.[1] ?? []) as string[]
}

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

test('inline creation respects cancellation, validation and the shared worker count', async () => {
  const f = fixture()
  const params = { name: 'new', task: 'Inspect', create: { role: 'Inspect' }, wait: false }
  const abort = new AbortController()
  abort.abort()
  assert.equal((await f.call('task', params, abort.signal)).isError, true)
  assert.equal((await f.call('task', { ...params, task: ' ' })).isError, true)
  assert.equal((await f.call('task', { ...params, create: undefined })).isError, true)
  assert.deepEqual((await f.call('status', {})).details.workers, [])
  for (let i = 0; i < 8; i++) await f.call('spawn', { name: 'named-' + i })
  assert.equal((await f.call('task', params)).isError, true)
  assert.equal(f.children.length, 8)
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

test('a turn cancelled while waiting for a slot never sends a prompt', async () => {
  const f = fixture()
  for (let index = 0; index < 5; index += 1) await f.call('spawn', { name: `worker-${index}` })
  for (let index = 0; index < 4; index += 1) {
    await f.call('task', { name: `worker-${index}`, task: 'Occupy a slot', wait: false })
  }
  const controller = new AbortController()
  const pending = f.call('task', { name: 'worker-4', task: 'Cancelled request' }, controller.signal)
  await setImmediate()
  controller.abort()

  assert.equal((await pending).isError, true)
  assert.deepEqual(f.children[4].requests, [])
  assert.match((await f.call('collect', { names: ['worker-4'] })).content[0].text, /cancelled/)
  f.children[0].complete('Free a slot')
  assert.equal((await f.call('task', { name: 'worker-4', task: 'New request', wait: false })).isError, undefined)
  assert.equal(f.children[4].requests.length, 1)
})

test('bulk stop also cancels swarm turns still waiting for capacity', async () => {
  const f = fixture()
  for (const name of ['one', 'two', 'three', 'four', 'five', 'idle']) await f.call('spawn', { name })
  for (const name of ['one', 'two', 'three', 'four']) await f.call('task', { name, task: 'Hold a slot', wait: false })
  const pending = f.call('task', { name: 'five', task: 'Queued' })
  await setImmediate()
  const status = await f.call('status', {})
  assert.equal(parseSwarmSnapshots(JSON.stringify(status.details.workers))[4].queued, 1)
  await f.stop('*')
  assert.equal((await pending).isError, true)
  assert.deepEqual(f.children[4].requests, [])
  assert.deepEqual(f.roster().map((worker: { status: string }) => worker.status), ['stopped', 'stopped', 'stopped', 'stopped', 'stopped', 'idle'])
})

test('a full swarm accepts background work immediately and collect follows its queue through handoff', async () => {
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
  assert.deepEqual(f.children.map(child => child.requests.length), [1, 1, 1, 1, 0, 0, 0, 0])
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
    assert.equal(f.children[4].requests.length, 1)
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

test('Windows stopOnExit uses synchronous taskkill and falls back to SIGKILL on error', async () => {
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
  const load = new Function('spawn', 'execFile', 'execFileSync', 'existsSync', 'StringDecoder', 'Type', 'process', source)
  load(spawn, () => {}, execFileSync, () => true, StringDecoder, Type, proc)({
    on: () => {},
    registerCommand: () => {},
    registerTool: (tool: NonNullable<ReturnType<typeof tools.get>>) => tools.set(tool.name, tool)
  })
  await tools.get('swarm_spawn')!.execute('c', { name: 'worker' }, undefined, undefined, ctx)

  proc.emit('exit')
  assert.equal(syncCalls.length, 1)
  assert.equal(syncCalls[0]?.[0], 'taskkill.exe')
  assert.equal(sigkills, 1, 'fallback SIGKILL must fire when taskkill.exe fails')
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
