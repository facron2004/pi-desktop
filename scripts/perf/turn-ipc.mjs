/**
 * What one turn costs the main process.
 *
 * The launch audit (`launch-ipc.mjs`) reads the handlers a launch runs; this reads
 * the ones a turn runs. It boots the built app on a synthetic library and a stub
 * provider, sends one prompt through the store, waits for the run to settle, and
 * reports every handler the turn started (`PI_DESKTOP_IPC_TRACE=1`) with its cost.
 *
 * A turn is the app's most repeated user action, so what it keeps spending is what
 * matters most: the counts are the gate (how many handlers, and the worst one),
 * the milliseconds are the reading.
 *
 *   node scripts/perf/turn-ipc.mjs
 *   node scripts/perf/turn-ipc.mjs --long-context
 *
 * Requires a build (`npm run build`). It runs on an isolated profile, an isolated
 * Pi agent directory, a fixture repository of its own in the temp directory and
 * a stub provider, so it never touches the reader's conversations, models,
 * repositories or network.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const electronPath = require('electron')

/** No single handler of a turn may cost more than this. */
const MAX_HANDLER_BUDGET_MS = 600
/** The turn's own handlers, added up (Pi's own turn work is separate). */
const TURN_TOTAL_BUDGET_MS = 1500

const out = path.join(root, 'output', 'audit', `turn-ipc-${process.pid}`)
const profile = path.join(out, 'profile')
// The workspace is a fixture repository of its own, in the temp directory — never
// a folder inside this checkout. It used to be `output/audit/<id>/workspace`,
// which is inside Pi Desktop's own work tree: the app's `git:status` for it was
// a full status of this repository (a thousand tracked files and a cold index —
// 1 061 ms measured), so the reading moved with the developer's working tree and
// the instrument failed its own 600 ms handler budget for a reason that had
// nothing to do with a turn. A tiny repository makes the same read bounded.
const workspace = mkdtempSync(path.join(tmpdir(), 'turn-ipc-workspace-'))
const agent = path.join(profile, 'home', '.pi', 'agent')
const sessions = path.join(agent, 'sessions')
mkdirSync(sessions, { recursive: true })
writeFileSync(path.join(workspace, 'README.md'), 'turn-ipc fixture\n')
writeFileSync(path.join(workspace, 'notes.txt'), 'one\n')
for (const args of [
  ['init', '-q', '-b', 'main'],
  ['config', 'user.name', 'turn-ipc'],
  ['config', 'user.email', 'turn-ipc@example.invalid'],
  ['add', '.'],
  ['commit', '-qm', 'fixture']
]) {
  execFileSync('git', ['-C', workspace, ...args], { stdio: 'ignore' })
}
// Read it once before the app does: a project a reader opens has been read
// before, and a cold `git status` on a folder the OS has never touched pays for
// the binary's pages and the antivirus' first look (613 ms measured, against
// ~220 ms for a process that has run in this folder already).
execFileSync('git', ['-C', workspace, 'status', '--porcelain=v2', '--branch'], { stdio: 'ignore' })
execFileSync('git', ['-C', workspace, 'diff', '--numstat'], { stdio: 'ignore' })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/* --------------------------------------------------------------- library */

for (let index = 0; index < 12; index += 1) {
  const folder = path.join(sessions, `--turn-${index % 3}--`)
  mkdirSync(folder, { recursive: true })
  const id = `turn-${index}`
  const records = [
    JSON.stringify({ type: 'session', version: 3, id, cwd: `C:/turn/${index % 3}` }),
    JSON.stringify({
      type: 'message',
      id: `u-${id}`,
      parentId: null,
      timestamp: 1000 + index,
      message: { role: 'user', content: `Question ${index} about the loader` }
    }),
    JSON.stringify({
      type: 'message',
      id: `a-${id}`,
      parentId: `u-${id}`,
      timestamp: 2000 + index,
      message: { role: 'assistant', content: `Answer ${index}.` }
    })
  ]
  writeFileSync(path.join(folder, `conversation-${String(index).padStart(4, '0')}.jsonl`), records.join('\n') + '\n', 'utf8')
}

/* -------------------------------------------------------------- provider */

const longContext = process.argv.includes('--long-context')
const ledger = longContext ? Array.from({ length: 3100 }, (_, i) =>
  'Batch ' + i + ' contains ' + ((i * 137 + 11) % 1000) + ' samples processed in sector ' + (i % 53) +
    '; label ' + ['red', 'blue', 'yellow', 'green'][i % 4] + '.'
).join('\n') : ''
const requests = []
const provider = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const at = performance.timeOrigin + performance.now()
  const payload = Buffer.concat(chunks)
  requests.push({ at, bytes: payload.length, retained: !longContext || payload.includes(JSON.stringify(ledger)) })
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
  res.write(
    `data: ${JSON.stringify({
      id: 'turn-ipc',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'turn-ipc',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }]
    })}\n\n`
  )
  res.end(
    `data: ${JSON.stringify({
      id: 'turn-ipc',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'turn-ipc',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
    })}\n\ndata: [DONE]\n\n`
  )
})
await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve))
const providerPort = provider.address().port

writeFileSync(
  path.join(agent, 'models.json'),
  JSON.stringify({
    providers: {
      fixture: {
        api: 'openai-completions',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        apiKey: 'local-test',
        models: [
          {
            id: 'turn-ipc',
            contextWindow: longContext ? 1_000_000 : 32000,
            maxTokens: 1024,
            reasoning: false,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
          }
        ]
      }
    }
  })
)
writeFileSync(
  path.join(profile, 'settings.json'),
  JSON.stringify({
    model: 'fixture/turn-ipc',
    thinkingLevel: 'off',
    permissionMode: 'full',
    trustProject: false,
    notifications: false
  })
)

/* --------------------------------------------------------------- devtools */

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

class Devtools {
  static async connect(port, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
        const page = targets.find(
          (target) =>
            target.type === 'page' &&
            target.webSocketDebuggerUrl &&
            !target.url.startsWith('devtools://')
        )
        if (page) return new Devtools(page.webSocketDebuggerUrl)
      } catch {
        /* not listening yet */
      }
      await sleep(100)
    }
    throw new Error('The app did not expose a DevTools page')
  }

  constructor(url) {
    this.nextId = 1
    this.pending = new Map()
    this.ready = new Promise((resolve, reject) => {
      this.socket = new WebSocket(url)
      this.socket.addEventListener('open', () => resolve())
      this.socket.addEventListener('error', () => reject(new Error('DevTools socket failed')))
      this.socket.addEventListener('message', (event) => {
        let message
        try {
          message = JSON.parse(event.data)
        } catch {
          return
        }
        const waiter = this.pending.get(message.id)
        if (!waiter) return
        this.pending.delete(message.id)
        if (message.error) waiter.reject(new Error(message.error.message))
        else waiter.resolve(message.result)
      })
    })
  }

  async send(method, params = {}) {
    await this.ready
    const id = this.nextId++
    const answer = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))
    this.socket.send(JSON.stringify({ id, method, params }))
    return answer
  }

  async evaluate(expression) {
    const message = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    })
    if (message.exceptionDetails) {
      throw new Error(message.exceptionDetails.exception?.description ?? message.exceptionDetails.text)
    }
    return message.result?.value
  }
}

/* ---------------------------------------------------------------- launch */

const port = await freePort()
const env = {
  ...process.env,
  PI_DESKTOP_USER_DATA: profile,
  PI_DESKTOP_WORKSPACE: workspace,
  PI_CODING_AGENT_DIR: agent,
  PI_CODING_AGENT_SESSION_DIR: sessions,
  PI_DESKTOP_IPC_TRACE: '1',
  PI_DESKTOP_DEV: '1',
  PI_DESKTOP_RPC_TRACE: '0'
}
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_RENDERER_URL
delete env.PI_DESKTOP_SCREENSHOT
delete env.PI_DESKTOP_EVAL

const child = spawn(electronPath, [root, `--remote-debugging-port=${port}`], { cwd: root, windowsHide: true, env })
let stderr = ''
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString('utf8')
})

const devtools = await Devtools.connect(port)
const waitForStore = async (timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ready = await devtools.evaluate('Boolean(window.__piDesktopStore)').catch(() => false)
    if (ready) return true
    await sleep(200)
  }
  return false
}
let storeReady = await waitForStore()
if (!storeReady) {
  // The first load of the page can evaluate its bundle before the dev bridge is
  // visible to it; a reload gives the harness the store the app's own suite reads.
  await devtools.send('Page.enable')
  await devtools.send('Page.reload')
  storeReady = await waitForStore(30_000)
}
if (!storeReady) {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json().catch(() => [])
  console.error('dev pages:', JSON.stringify(pages.map((page) => ({ type: page.type, url: page.url }))))
  console.error('stderr:', stderr.slice(-1500))
}
assert.ok(storeReady, 'the store never appeared: is PI_DESKTOP_DEV supported by this build?')


// Wait for the launch's own reads to settle, so the trace below is the turn's.
await sleep(4000)
const settled = await devtools.evaluate(`(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const store = window.__piDesktopStore
  const state = () => store.getState()
  const deadline = performance.now() + 60000
  while (performance.now() < deadline) {
    if ((state().sessions ?? []).length > 0 && state().workspace && (state().activeSessionFile || state().draftId)) {
      return true
    }
    await sleep(100)
  }
  return false
})()`)
assert.ok(settled, 'the app never listed its library')
/** Every traced handler in a chunk of the trace, with its start offset. */
const parseTrace = (text) => {
  const found = []
  for (const line of text.split('\n')) {
    const match = /^\[ipc\] (\S+) ([\d.]+) (\d+)$/.exec(line.trim())
    if (match) found.push({ channel: match[1], ms: Number(match[2]), at: Number(match[3]) })
  }
  return found
}
// The app's boot keeps starting reads after its first quiet moment (a panel's
// effects, the prewarm's follow-ups), so the turn starts on a settled app: idle,
// with git read, a couple of seconds after the trace went quiet.
await devtools.evaluate(`(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const store = window.__piDesktopStore
  const state = () => store.getState()
  const deadline = performance.now() + 30000
  while (performance.now() < deadline) {
    if (state().run.phase === 'idle' && !state().hydratingSessionFile && state().git !== undefined) return true
    await sleep(100)
  }
  return false
})()`)
await sleep(2000)
for (let attempt = 0; attempt < 20; attempt += 1) {
  const before = stderr.length
  await sleep(250)
  if (stderr.length === before) break
}
// The turn starts from here: its own calls are the ones after the marker the
// send writes into the trace (the parent's buffer may receive lines late, so the
// split is made by the main process's own offsets below)./** One turn through the store, from the marker to the settle. */
const runTurn = async (message = 'hello there, one short turn') => {
  const started = Date.now()
  const sent = await devtools.evaluate(`(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const store = window.__piDesktopStore
  const state = () => store.getState()
  // A sentinel in the main process's own timeline: the marker line says where the
  // turn starts, without depending on when this parent receives the text.
  await window.pi.app.traceMark()
  const key = () => state().activeSessionFile || state().draftId
  const replies = () => Array.from(document.querySelectorAll('.thread__inner .assistant__text .md'))
    .filter(node => node.textContent.trim() && node.getClientRects().length).length
  const initial = replies()
  let agent, delta
  const unsubscribe = window.pi.runtime.onEvent(({ event }) => {
    if (event.type === 'agent_start') agent ??= performance.now()
    const part = event.assistantMessageEvent
    if (part?.type === 'text_delta' && part.delta?.trim()) delta ??= performance.now()
  })
  let firstText
  const observer = new MutationObserver(() => {
    if (replies() <= initial) return
    firstText = performance.now()
    observer.disconnect()
  })
  observer.observe(document.body, { subtree: true, childList: true, characterData: true })
  const started = performance.now()
  await state().sendPrompt(key(), ${JSON.stringify(message)}, [], 'followUp')
  // The run settles on agent_settled; the stub provider answers at once, and Pi's
  // own start-up is the only thing that can take a while.
  const deadline = performance.now() + 90000
  while (performance.now() < deadline) {
    const thread = state().threads[key()]
    if (firstText && thread && !thread.isStreaming) break
    await sleep(50)
  }
  const thread = state().threads[key()]
  unsubscribe()
  observer.disconnect()
  return {
    at: performance.timeOrigin + started,
    agentStartMs: agent === undefined ? null : Math.round(agent - started),
    textDeltaMs: delta === undefined ? null : Math.round(delta - started),
    firstTextMs: firstText === undefined ? null : Math.round(firstText - started),
    ms: Math.round(performance.now() - started),
    items: thread?.items?.length ?? 0,
    settled: Boolean(thread && !thread.isStreaming),
    phase: state().run.phase,
    error: state().error ? String(state().error).slice(0, 200) : ''
  }
})()`)
  await sleep(800)
  sent.requestMs = Math.round(requests.at(-1)?.at - sent.at)
  sent.requestBytes = requests.at(-1)?.bytes
  delete sent.at
  return { sent, wallMs: Date.now() - started }
}

const first = await runTurn(ledger || undefined)
const second = await runTurn()

try {
  execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
} catch {
  /* already gone */
}
provider.close()

/* ---------------------------------------------------------------- report */

const all = parseTrace(stderr)
/** Every handler in one window of the trace, added up by channel. */
const summarize = (calls) => {
  const byChannel = new Map()
  for (const call of calls) {
    const entry = byChannel.get(call.channel) ?? { channel: call.channel, count: 0, totalMs: 0, maxMs: 0 }
    entry.count += 1
    entry.totalMs += call.ms
    entry.maxMs = Math.max(entry.maxMs, call.ms)
    byChannel.set(call.channel, entry)
  }
  const channels = [...byChannel.values()]
    .map((entry) => ({
      channel: entry.channel,
      count: entry.count,
      totalMs: Math.round(entry.totalMs),
      maxMs: Math.round(entry.maxMs * 10) / 10
    }))
    .sort((left, right) => right.totalMs - left.totalMs)
  const own = channels.filter((entry) => !entry.channel.startsWith('runtime:'))
  return {
    calls: calls.length,
    channels,
    own,
    ownTotalMs: own.reduce((sum, entry) => sum + entry.totalMs, 0),
    slowestOwn: own.reduce((worst, entry) => (entry.maxMs > (worst?.maxMs ?? 0) ? entry : worst), undefined),
    runtimeMs: channels
      .filter((entry) => entry.channel.startsWith('runtime:'))
      .reduce((sum, entry) => sum + entry.totalMs, 0)
  }
}
// The marker lines put points in the main process's clock; each turn is the
// window between two of them, whatever the parent's buffer did meanwhile.
const marks = all
  .filter((call) => call.channel === 'mark')
  .map((call) => call.at)
  .sort((left, right) => left - right)
const turnCalls = (index) => {
  const from = marks[index] ?? 0
  const to = marks[index + 1] ?? Number.MAX_SAFE_INTEGER
  return all.filter((call) => call.channel !== 'mark' && call.at >= from && call.at < to)
}
const turns = [
  { label: 'first', sent: first.sent, wallMs: first.wallMs, ...summarize(turnCalls(0)) },
  { label: 'second', sent: second.sent, wallMs: second.wallMs, ...summarize(turnCalls(1)) }
]
console.log(
  JSON.stringify(
    turns.map((turn) => ({
      label: turn.label,
      sent: turn.sent,
      wallMs: turn.wallMs,
      calls: turn.calls,
      ownTotalMs: turn.ownTotalMs,
      runtimeMs: turn.runtimeMs,
      slowestOwn: turn.slowestOwn,
      byChannel: turn.channels
    })),
    null,
    2
  )
)
try {
  rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
} catch {
  /* a profile the app still holds is not a failed measurement */
}
try {
  rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
} catch {
  /* a git child may still hold the folder on Windows; the reading is what matters */
}

const [firstTurn, secondTurn] = turns
assert.equal(requests.length, 2, 'two prompts must produce exactly two model requests')
assert.ok(requests.every(request => request.retained), 'the long context must reach the model intact on both turns')
for (const turn of turns) {
  assert.ok(turn.sent.requestMs >= 0, 'the model request must follow the send')
  assert.ok(turn.sent.textDeltaMs !== null, 'no text reached the renderer')
  assert.ok(turn.sent.firstTextMs !== null, 'the reply never appeared in the transcript')
}
if (longContext) {
  assert.ok(secondTurn.channels.some(entry => entry.channel === 'runtime:prompt-prewarmed'),
    'a ready follow-up did not use the existing conversation')
  assert.ok(!secondTurn.channels.some(entry => entry.channel === 'runtime:ensure'),
    'a warm follow-up waited for an extra renderer round trip')
}
const secondGitReads = secondTurn.channels.filter((entry) => entry.channel.startsWith('git:'))

assert.equal(marks.length, 2, 'the harness did not mark both turns in the trace')
assert.ok(firstTurn.sent.settled, `the first turn never settled (phase ${firstTurn.sent.phase}, error ${firstTurn.sent.error})`)
assert.ok(secondTurn.sent.settled, `the second turn never settled (phase ${secondTurn.sent.phase}, error ${secondTurn.sent.error})`)
assert.ok(firstTurn.calls > 0, 'the turn started no traced handler: is the build current?')
// A second turn that only talked changes no file: nothing may read git for it,
// and its own work has to stay small. The first turn may read git once, because
// the conversation's panels open with the first message.
assert.deepEqual(
  secondGitReads.map((entry) => entry.channel),
  [],
  `a text-only turn read git (${secondGitReads.map((entry) => entry.channel).join(', ')})`
)
assert.ok(
  (secondTurn.slowestOwn?.maxMs ?? 0) <= MAX_HANDLER_BUDGET_MS,
  `a second-turn handler took ${secondTurn.slowestOwn?.maxMs} ms (${secondTurn.slowestOwn?.channel})`
)
assert.ok(secondTurn.ownTotalMs <= TURN_TOTAL_BUDGET_MS, `the second turn's own handlers cost ${secondTurn.ownTotalMs} ms`)
// A settled turn that only talked is **one** main-process call: the library's
// own listing. Everything else a turn used to pay — the settings write for the
// open conversation (one settings file write, 14 ms), the memory commit's record
// parse (0 now), a pull-request probe unless the turn changed one — is absent,
// and a count is what keeps it absent: the millisecond budgets above can absorb
// a second call on a fast machine.
assert.ok(
  secondTurn.own.length <= 1,
  `a text-only turn made ${secondTurn.own.length} handler calls ` +
    `(${secondTurn.own.map((entry) => `${entry.channel} ${entry.totalMs} ms`).join(', ')})`
)
assert.ok(
  secondTurn.own.every((entry) => entry.channel === 'sessions:list'),
  `a text-only turn called ${secondTurn.own.map((entry) => entry.channel).join(', ')}`
)
assert.ok(
  (firstTurn.slowestOwn?.maxMs ?? 0) <= MAX_HANDLER_BUDGET_MS,
  `a first-turn handler took ${firstTurn.slowestOwn?.maxMs} ms (${firstTurn.slowestOwn?.channel})`
)
console.log(
  `[turn-ipc] PASS two turns settled in ${firstTurn.sent.ms} ms and ${secondTurn.sent.ms} ms; ` +
    `their own handlers cost ${firstTurn.ownTotalMs} ms and ${secondTurn.ownTotalMs} ms ` +
    `(first: ${firstTurn.own.slice(0, 3).map((entry) => `${entry.channel} ${entry.totalMs} ms`).join(', ')}; ` +
    `second: ${secondTurn.own.slice(0, 3).map((entry) => `${entry.channel} ${entry.totalMs} ms`).join(', ') || 'nothing'}), ` +
    `and a text-only turn reads no git`
)
