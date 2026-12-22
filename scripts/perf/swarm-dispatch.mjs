/**
 * node scripts/perf/swarm-dispatch.mjs
 * One bundled Pi lead and two Pi workers. Only the model is simulated.
 * Both workers read the same temporary file through real approval dialogs.
 * --folder runs outside the repository without Git or worktrees.
 * --batch compares single-call and multiple-call dispatch. --backlog compares
 * two parallel queues with work sharing. Add --balanced for uniform durations.
 * --approval-wait holds the first permission reply for 2.5 seconds and
 * immediately answers the other fixture reads in a shared batch.
 * --memory compares retained history against self-contained backlog requests.
 * --release also releases idle processes. --electron uses Electron as Node.
 * --pressure forces the low-memory branch without allocating host RAM.
 * --groups compares single and grouped turns with identical independent reads.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildSync } from 'esbuild'

const root = fileURLToPath(new URL('../../', import.meta.url))
const electron = process.argv.includes('--electron') && createRequire(import.meta.url)('electron')
const binary = electron || process.execPath
const groups = process.argv.includes('--groups')
const release = groups || process.argv.includes('--release')
const pressure = process.argv.includes('--pressure')
const memory = release || pressure || process.argv.includes('--memory')
const cli = path.resolve(root, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')
const folder = process.argv.includes('--folder')
const cwd = mkdtempSync(path.join(folder ? realpathSync.native(tmpdir()) : root, '.tmp-swarm-dispatch-'))
const title = 'swarm-dispatch-fixture'
const delayMs = 500
const compareBatch = process.argv.includes('--batch')
const approvalWait = process.argv.includes('--approval-wait')
const compareBacklog = approvalWait || process.argv.includes('--backlog')
const names = ['alpha', 'beta']
const durations = memory ? Array(24).fill(groups ? 250 : 80) : approvalWait ? [500, 500, 500, 500] : !compareBacklog ? [delayMs, delayMs]
  : process.argv.includes('--balanced') ? [700, 700, 700, 700] : [1200, 200, 1200, 200]
const files = durations.map((_, i) => groups ? 'check-' + i + '.txt' : 'fixture.txt')
const briefings = durations.map((_, i) => 'Read ' + files[i] + ' for job-' + i)
const model = 'fixture/test'
const settings = { role: 'Check the fixture', tools: ['read'], timeoutMs: 30000, model }

// Only the temporary fixture loads this probe. A separate file per process
// avoids interleaving writes. Track simultaneous RSS rather than adding peaks.
const probe = `
import { appendFileSync as recordSample } from 'node:fs';
const sample = () => {
  const { rss } = process.memoryUsage();
  const { user, system } = process.cpuUsage();
  recordSample(process.env.PI_SWARM_SAMPLE + '-' + process.pid, JSON.stringify([Date.now(), rss, user + system]) + '\\n');
};
sample();
setInterval(sample, 100).unref();
`

function measureMemory(prefix, end, liveIds) {
  const workerIds = readFileSync(prefix, 'utf8').trim().split('\n')
  assert.equal(workerIds.length, names.length)
  const samples = workerIds.map(id => readFileSync(prefix + '-' + id, 'utf8').trim().split('\n').map(row => JSON.parse(row)))
  const rss = new Map()
  let peak = 0
  for (const [time, bytes, id] of samples.flatMap((rows, id) => rows.map(([time, bytes]) => [time, bytes, id])).sort((a, b) => a[0] - b[0])) {
    if (time > end) break
    rss.set(id, bytes)
    peak = Math.max(peak, [...rss.values()].reduce((a, b) => a + b, 0))
  }
  const sum = (index, pick) => samples.reduce((total, rows) => total + pick(rows)[index], 0)
  const mib = bytes => +(bytes / 1048576).toFixed(1)
  return {
    startMiB: mib(sum(1, rows => rows[0])),
    peakMiB: mib(peak),
    idleMiB: mib(samples.reduce((n, rows, i) => n + (liveIds.includes(workerIds[i])
      ? rows.findLast(row => row[0] <= end + 2500)[1] : 0), 0)),
    idleWorkers: liveIds.length,
    cpuMs: Math.round(sum(2, rows => rows.at(-1)) / 1000)
  }
}

function liveWorkers(ids) {
  return ids.filter(id => {
    try { process.kill(Number(id), 0); return true } catch (error) {
      if (error.code !== 'ESRCH') throw error
      return false
    }
  })
}

function reply(state, request) {
  const lead = request.tools?.some(tool => tool.function.name === 'swarm_task')
  const lastUser = request.messages.findLastIndex(message => message.role === 'user')
  const reports = request.messages.slice(lastUser + 1).filter(message => message.role === 'tool')
  const calls = []
  const call = (name, args) => calls.push({
    type: 'function', id: 'call-' + state.requests + '-' + calls.length, index: calls.length,
    function: { name, arguments: JSON.stringify(args) }
  })
  if (lead) {
    state.lead++
    const output = reports.map(m => JSON.stringify(m.content)).join('\n')
    if (names.every(name => output.includes('[' + name + '] idle')) &&
      briefings.every((_, i) => output.includes('Verified job-' + i + '.'))) return { content: 'All verified' }
    if (state.lead >= state.expectedLead) return { content: 'Missing worker report' }
    const tasks = briefings.map((task, i) => ({ name: names[i % names.length], task, create: settings }))
    if (groups || state.mode === 'shared' || state.mode === 'history') call('swarm_task', {
      tasks: tasks.slice(0, names.length), backlog: briefings.slice(names.length),
      ...(release && state.mode !== 'history' ? { keepAlive: false } : {}),
      ...(state.mode === 'grouped' ? { groupSize: 4 } : {})
    })
    else if (state.mode === 'batch') call('swarm_task', { tasks })
    else if (state.mode === 'serial') call('swarm_task', tasks[state.lead - 1])
    else if (state.mode === 'direct' || state.mode === 'fixed') for (const task of tasks) call('swarm_task', task)
    else for (const { name, task } of tasks) {
      if (state.lead === 1) call('swarm_spawn', { name, ...settings })
      else call('swarm_task', { name, task })
    }
  } else {
    state.worker++
    if (memory && state.mode !== 'history') state.maxHistory = Math.max(state.maxHistory, request.messages.filter(m => m.role === 'user').length)
    const ids = [...JSON.stringify(request.messages[lastUser]).matchAll(/job-(\d+)/g)].map(match => Number(match[1]))
    if (!ids.length) return { content: 'Missing briefing' }
    for (const index of ids) state.perJob[index]++
    if (reports.length) {
      const results = ids.map(index => {
        const marker = groups ? 'fixture-content-' + index + '.' : 'fixture-content'
        return reports.some(m => JSON.stringify(m.content).includes(marker))
          ? { id: index + 1, report: 'Verified job-' + index + '.' }
          : { id: index + 1, error: 'Read failed' }
      })
      return { content: ids.length > 1 ? JSON.stringify(results.reverse()) : results[0].report ?? 'Read failed' }
    }
    for (const index of ids) call('read', { path: files[index] })
  }
  return { tool_calls: calls }
}

async function run(mode, extension, createReader) {
  const expectedLead = mode === 'serial' || mode === 'staged' ? 3 : 2
  const state = { mode, expectedLead, requests: 0, lead: 0, worker: 0, approvals: 0, peak: 0, perJob: durations.map(() => 0),
    approvalsDuringWait: 0, workerBytes: 0, maxHistory: 0 }
  let awaitingFirst = false
  const approved = []
  let active = 0
  let firstRequest
  const server = createServer(async (req, res) => {
    firstRequest ??= performance.now()
    let body = ''
    for await (const chunk of req) body += chunk
    state.requests++
    state.peak = Math.max(state.peak, ++active)
    const request = JSON.parse(body)
    const delta = reply(state, request)
    if (!request.tools?.some(tool => tool.function.name === 'swarm_task')) state.workerBytes += Buffer.byteLength(body)
    const prompt = request.messages.findLast(message => message.role === 'user')
    const job = /job-(\d+)/.exec(JSON.stringify(prompt))
    await new Promise(resolve => setTimeout(resolve, job ? durations[Number(job[1])] : delayMs))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const choice of [
      { delta: { role: 'assistant', ...delta }, finish_reason: null },
      { delta: {}, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }
    ]) {
      const event = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'test', choices: [{ index: 0, ...choice }] }
      res.write('data: ' + JSON.stringify(event) + '\n\n')
    }
    res.end('data: [DONE]\n\n')
    active--
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  try {
    writeFileSync(path.join(cwd, 'models.json'), JSON.stringify({ providers: { fixture: {
      api: 'openai-completions', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', apiKey: 'local-test',
      models: [{ id: 'test', input: ['text'], contextWindow: 1000000, maxTokens: 1024 }]
    } } }))
    const start = performance.now()
    const prefix = path.join(cwd, 'sample-' + Date.now())
    const child = spawn(binary, [cli, '--no-session', '--no-approve', '--model', model,
      '--extension', extension, '--mode', 'rpc'], {
      cwd, env: { ...process.env, PI_CODING_AGENT_DIR: cwd, PI_SWARM_SAMPLE: prefix,
        ...(electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }, windowsHide: true, timeout: 90000
    })
    const send = record => child.stdin.write(JSON.stringify(record) + '\n')
    let verified = false
    let accepted = false
    let liveIds
    const expectExit = release && mode !== 'history'
    const reader = createReader(event => {
      if (event.type === 'extension_ui_request' && event.method === 'confirm') {
        const approval = JSON.parse(event.message)
        const confirmed = event.title === title && approval.toolName === 'read' &&
          files.includes(approval.input.path) && (folder ? approval.cwd === cwd :
            path.dirname(path.dirname(approval.cwd)) === cwd && path.basename(path.dirname(approval.cwd)).startsWith('.pi-swarm-'))
        if (confirmed) {
          state.approvals++
          approved.push(approval.input.path)
        }
        const respond = () => send({ type: 'extension_ui_response', id: event.id, confirmed })
        if (approvalWait && confirmed && state.approvals === 1) {
          awaitingFirst = true
          setTimeout(() => { awaitingFirst = false; respond() }, 2500)
        } else {
          if (awaitingFirst && confirmed) state.approvalsDuringWait++
          respond()
        }
      }
      if (event.type === 'response' && event.id === 'lead') accepted = event.success
      if (event.type === 'message_end' && event.message?.role === 'assistant') {
        if (event.message.errorMessage) state.error = event.message.errorMessage
        verified = event.message.content.some(part => part.text === 'All verified')
      }
      if (event.type === 'agent_settled') {
        state.dispatchMs = Math.round(performance.now() - firstRequest)
        state.ms = Math.round(performance.now() - start)
        if (memory) {
          state.end = Date.now()
          const ids = readFileSync(prefix, 'utf8').trim().split('\n')
          // Preserve the 2.5 s reading even when taskkill is slow. Observe
          // exit independently through its 5 s timeout and fallback.
          const observe = () => {
            const elapsed = Date.now() - state.end
            const live = liveWorkers(ids)
            if (!live.length) state.exitMs ??= elapsed
            if (elapsed >= 2500) liveIds ??= live
            if (!liveIds || (expectExit && live.length && elapsed < 6500)) {
              setTimeout(observe, 100)
              return
            }
            state.remaining = live.length
            child.stdin.end()
          }
          observe()
        } else child.stdin.end()
      }
    }, () => child.kill())
    child.stdout.on('data', chunk => reader.write(chunk))
    child.stderr.pipe(process.stderr, { end: false })
    send({ type: 'prompt', id: 'lead', message: 'Verify the fixture in parallel.' })
    const code = await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve))
    assert.equal(code, 0)
    assert.ok(accepted && verified && state.ms, JSON.stringify(state))
    assert.equal(state.approvals, briefings.length)
    assert.deepEqual(approved.sort(), files.slice().sort())
    const turns = mode === 'grouped' ? names.length + Math.ceil((briefings.length - names.length) / 4) : briefings.length
    assert.equal(state.worker, 2 * turns, JSON.stringify(state))
    assert.deepEqual(state.perJob, durations.map(() => 2))
    assert.equal(state.lead, expectedLead)
    if (memory) {
      Object.assign(state, measureMemory(prefix, state.end, liveIds))
      assert.equal(state.remaining, expectExit ? 0 : names.length, JSON.stringify(state))
      if (state.idleWorkers && expectExit) console.warn('Workers still alive at 2.5 s:', state.idleWorkers)
      assert.equal(state.peak, names.length)
      if (mode !== 'history') assert.equal(state.maxHistory, 1)
      assert.equal(readFileSync(prefix + '-flags', 'utf8').trim().split('\n').filter(v => v === 'true').length,
        pressure && mode !== 'history' ? names.length : 0)
    }
    console.log(state)
    return state
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

try {
  const outfile = path.join(cwd, 'helpers.mjs')
  buildSync({
    stdin: { contents: ['swarm', 'permissions', 'child-rpc-reader'].map(name =>
      'export * from "./src/main/pi/' + name + '"').join('\n'), resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'esm', outfile, alias: { '@shared': path.join(root, 'src/shared') }
  })
  const { swarmExtension, swarmWorkerContextExtension, permissionExtension, childRpcReader } = await import(pathToFileURL(outfile).href)
  const createReader = new Function('StringDecoder', childRpcReader + '\nreturn createChildRpcReader')(StringDecoder)
  const extension = path.join(cwd, 'swarm.mjs')
  const permission = path.join(cwd, 'permissions.mjs')
  const context = path.join(cwd, 'worker-context.mjs')
  writeFileSync(context, swarmWorkerContextExtension())
  if (groups) files.forEach((file, i) => writeFileSync(path.join(cwd, file), ('fixture-content-' + i + '.').padEnd(4800, 'x')))
  else writeFileSync(path.join(cwd, 'fixture.txt'), 'fixture-content '.repeat(memory ? 3000 : 300))
  if (!folder) {
    const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true })
    git('init', '-q', '-b', 'main')
    git('add', '--', ...new Set(files))
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'Fixture')
  }
  writeFileSync(permission, permissionExtension(title, false) + (memory ? probe +
    "recordSample(process.env.PI_SWARM_SAMPLE + '-flags', process.execArgv.includes('--memory-saver-mode') + '\\n');" +
    "recordSample(process.env.PI_SWARM_SAMPLE, process.pid + '\\n');" : ''))
  const modes = groups ? ['shared', 'grouped'] : memory ? ['history', 'shared'] : approvalWait ? ['shared'] : compareBacklog ? ['fixed', 'shared'] : compareBatch ? ['serial', 'direct', 'batch'] : ['staged', 'direct']
  function runMode(mode) {
    writeFileSync(extension, swarmExtension({ permissionExtensionPath: permission, permissionTitle: title,
      memoryPressureBytes: !memory ? undefined : pressure && mode !== 'history' ? Number.MAX_SAFE_INTEGER : 0,
      workerContextPath: mode === 'history' ? undefined : context,
      fallbackInvocation: { command: binary, prefixArgs: [cli] } }))
    return run(mode, extension, createReader)
  }
  const samples = new Map(modes.map(mode => [mode, []]))
  console.log('Warm up each path in a fresh process')
  for (const mode of modes) await runMode(mode)
  console.log('Measure three rounds, rotating order')
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < modes.length; i++) {
      const mode = modes[(round + i) % modes.length]
      samples.get(mode).push(await runMode(mode))
    }
  }
  if (folder) assert.ok(!readdirSync(cwd).some(name => name === '.git' || name.startsWith('.pi-swarm-')))
  const median = (rows, field) => rows.map(row => row[field]).sort((a, b) => a - b)[1]
  for (const [mode, rows] of samples) {
    const ms = median(rows, 'ms')
    if (memory) console.log(Object.fromEntries(['startMiB', 'peakMiB', 'idleMiB', 'idleWorkers', 'cpuMs', 'workerBytes'].map(k => [k, median(rows, k)])))
    if (memory && release && mode !== 'history') console.log({ exitMs: median(rows, 'exitMs') })
    console.log({ mode, delayMs, durations, ms, dispatchMs: median(rows, 'dispatchMs'),
      approvalsDuringWait: median(rows, 'approvalsDuringWait'),
      tasksPerMinute: +(briefings.length * 60000 / ms).toFixed(2) })
  }
} finally {
  // On Windows the last taskkill can still hold the worker's cwd after the lead exits.
  await rm(cwd, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 })
}
