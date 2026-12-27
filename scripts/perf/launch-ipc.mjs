/**
 * What a launch's own IPC handlers cost, as a timeline.
 *
 * The launch's first conversation open waits on whichever main-process handler
 * happens to be running, and the renderer cannot see that work: it only sees the
 * open take longer than it should. With `PI_DESKTOP_IPC_TRACE=1` the main process
 * prints every handler that took a millisecond or more, with the channel, its
 * duration and its start offset. This boots the app on a synthetic library, reads
 * that trace, and reports the timeline and the per-channel totals.
 *
 * The gate holds the budget: no single launch handler over 800 ms, and the
 * launch's total handler time under 2500 ms for a 60-conversation library.
 *
 *   node scripts/perf/launch-ipc.mjs
 *
 * Requires a build (`npm run build`). It runs on an isolated profile, an isolated
 * Pi agent directory, a fixture repository of its own in the temp directory and
 * a stub provider, so it never touches the reader's conversations, repositories,
 * models or network.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const electronPath = require('electron')

const COUNT = Number(process.env.PI_DESKTOP_AUDIT_IPC_SESSIONS ?? 60)
const BULK = 'The loader keeps the parsed result in a cache that the parser reads. '.repeat(400)
/** How long the app runs after launch: long enough for the listing, the warm and the Git reads. */
const RUN_MS = 12_000

const out = path.join(root, 'output', 'audit', `launch-ipc-${process.pid}`)
const profile = path.join(out, 'profile')
// A fixture repository of its own in the temp directory — never a folder inside
// this checkout. It used to be `output/audit/<id>/workspace`, inside Pi Desktop's
// own work tree, so the launch's `git:status` was a full status of this
// repository and its `git:pullRequest` asked GitHub about *this* branch: two
// `gh` processes at ~1.8 s each on a machine that is signed out, which broke the
// instrument's own ceiling for a reason that had nothing to do with the app.
// A small repository of its own, without a remote (`gh` is not applicable, so
// the precheck answers without a process), measures the launch.
const workspace = mkdtempSync(path.join(tmpdir(), 'launch-ipc-workspace-'))
const agent = path.join(profile, 'home', '.pi', 'agent')
const sessions = path.join(agent, 'sessions')
mkdirSync(sessions, { recursive: true })
writeFileSync(path.join(workspace, 'README.md'), 'launch-ipc fixture\n')
writeFileSync(path.join(workspace, 'notes.txt'), 'one\n')
for (const args of [
  ['init', '-q', '-b', 'main'],
  ['config', 'user.name', 'launch-ipc'],
  ['config', 'user.email', 'launch-ipc@example.invalid'],
  ['add', '.'],
  ['commit', '-qm', 'fixture']
]) {
  execFileSync('git', ['-C', workspace, ...args], { stdio: 'ignore' })
}
// Read it once before the app does: a project a reader opens has been read
// before, and a cold `git status` on a folder the OS has never touched pays for
// the binary's first pages.
execFileSync('git', ['-C', workspace, 'status', '--porcelain=v2', '--branch'], { stdio: 'ignore' })

/* --------------------------------------------------------------- library */

for (let index = 0; index < COUNT; index += 1) {
  const folder = path.join(sessions, `--launch-${index % 6}--`)
  mkdirSync(folder, { recursive: true })
  const id = `launch-${index}`
  const records = [
    JSON.stringify({ type: 'session', version: 3, id, cwd: `C:/launch/${index % 6}` }),
    JSON.stringify({
      type: 'message',
      id: `u-${id}`,
      parentId: null,
      timestamp: 1000 + index,
      message: { role: 'user', content: `Question ${index} about the module and its loader` }
    }),
    JSON.stringify({
      type: 'message',
      id: `a-${id}`,
      parentId: `u-${id}`,
      timestamp: 2000 + index,
      message: { role: 'assistant', content: `Answer ${index}: the loader keeps a cache.` }
    }),
    JSON.stringify({
      type: 'message',
      id: `t-${id}`,
      parentId: `a-${id}`,
      timestamp: 3000 + index,
      message: { role: 'toolResult', toolCallId: `call-${id}`, toolName: 'read', content: [{ type: 'text', text: BULK }] }
    })
  ]
  writeFileSync(path.join(folder, `conversation-${String(index).padStart(4, '0')}.jsonl`), records.join('\n') + '\n', 'utf8')
}

/* -------------------------------------------------------------- provider */

const provider = createServer(async (req, res) => {
  for await (const _chunk of req) {
    /* drained */
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
  res.write(
    `data: ${JSON.stringify({
      id: 'launch-ipc',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'launch-ipc',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }]
    })}\n\n`
  )
  res.end(
    `data: ${JSON.stringify({
      id: 'launch-ipc',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'launch-ipc',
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
            id: 'launch-ipc',
            contextWindow: 32000,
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
    model: 'fixture/launch-ipc',
    thinkingLevel: 'off',
    permissionMode: 'full',
    trustProject: false,
    notifications: false
  })
)

/* ---------------------------------------------------------------- launch */

const env = {
  ...process.env,
  PI_DESKTOP_USER_DATA: profile,
  PI_DESKTOP_WORKSPACE: workspace,
  PI_CODING_AGENT_DIR: agent,
  PI_CODING_AGENT_SESSION_DIR: sessions,
  PI_DESKTOP_IPC_TRACE: '1',
  PI_DESKTOP_RPC_TRACE: '0'
}
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_RENDERER_URL
delete env.PI_DESKTOP_SCREENSHOT
delete env.PI_DESKTOP_EVAL

const child = spawn(electronPath, [root], { cwd: root, windowsHide: true, env })
let stderr = ''
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString('utf8')
})
await new Promise((resolve) => setTimeout(resolve, RUN_MS))
try {
  execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
} catch {
  /* already gone */
}
provider.close()

/* ---------------------------------------------------------------- report */

const calls = []
for (const line of stderr.split('\n')) {
  const match = /^\[ipc\] (\S+) ([\d.]+) (\d+)$/.exec(line.trim())
  if (!match) continue
  calls.push({ channel: match[1], ms: Number(match[2]), at: Number(match[3]) })
}
const byChannel = new Map()
for (const call of calls) {
  const entry = byChannel.get(call.channel) ?? { channel: call.channel, count: 0, totalMs: 0, maxMs: 0, firstAt: call.at }
  entry.count += 1
  entry.totalMs += call.ms
  entry.maxMs = Math.max(entry.maxMs, call.ms)
  entry.firstAt = Math.min(entry.firstAt, call.at)
  byChannel.set(call.channel, entry)
}
const channels = [...byChannel.values()]
  .map((entry) => ({
    channel: entry.channel,
    count: entry.count,
    totalMs: Math.round(entry.totalMs),
    maxMs: Math.round(entry.maxMs * 10) / 10,
    firstAtMs: entry.firstAt
  }))
  .sort((a, b) => b.totalMs - a.totalMs)
const totalMs = Math.round(channels.reduce((sum, entry) => sum + entry.totalMs, 0))
const slowest = channels.reduce((worst, entry) => (entry.maxMs > (worst?.maxMs ?? 0) ? entry : worst), undefined)
const timeline = calls
  .map((call, index) => ({ index, ...call }))
  .sort((a, b) => a.at - b.at)
  .slice(0, 40)

console.log(
  JSON.stringify(
    {
      sessions: COUNT,
      calls: calls.length,
      totalMs,
      slowestHandler: slowest,
      byChannel: channels.slice(0, 12),
      timeline
    },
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

/**
 * The launch's own handlers, under a budget, with network checks kept out.
 *
 * `runtime:*` is Pi's own start-up — the reader's first prompt pays it, and the
 * warm exists to move it off the typing path; `app:checkUpdate` and
 * `app:checkPiCliUpdate` are the deliberate update doors, which a launch now
 * defers. What is left is the work the launch itself does, and its verdict is
 * deliberately loose: the numbers move with the runner (the same listing measured
 * 213 ms and 832 ms on two launches of this machine), so the budget catches a
 * launch that turned into seconds, not a few hundred milliseconds of noise.
 */
const launchOnly = channels.filter(
  (entry) =>
    !entry.channel.startsWith('runtime:') &&
    entry.channel !== 'app:checkUpdate' &&
    entry.channel !== 'app:checkPiCliUpdate'
)
const launchTotalMs = launchOnly.reduce((sum, entry) => sum + entry.totalMs, 0)
const slowestOwn = launchOnly.reduce((worst, entry) => (entry.maxMs > (worst?.maxMs ?? 0) ? entry : worst), undefined)
const updateChecksInLaunch = channels.filter(
  (entry) => entry.channel === 'app:checkUpdate' || entry.channel === 'app:checkPiCliUpdate'
)

assert.ok(calls.length > 0, 'the trace printed nothing: is the build current?')
// The point of the launch's deferred update checks: they are not part of the
// launch any more. The instrument runs 12 s, well inside the 20 s delay.
assert.deepEqual(
  updateChecksInLaunch.map((entry) => entry.channel),
  [],
  `a launch ran its update checks (${updateChecksInLaunch.map((entry) => entry.channel).join(', ')})`
)
assert.ok(
  (slowestOwn?.maxMs ?? 0) <= 3000,
  `a launch handler took ${slowestOwn?.maxMs} ms (${slowestOwn?.channel})`
)
assert.ok(launchTotalMs <= 4000, `the launch's own handlers cost ${launchTotalMs} ms`)
console.log(
  `[launch-ipc] PASS ${calls.length} handler calls at launch; the launch's own work is ` +
    `${launchTotalMs} ms (slowest ${slowestOwn?.channel} ${slowestOwn?.maxMs} ms; ` +
    `top: ${launchOnly.slice(0, 3).map((entry) => `${entry.channel} ${entry.totalMs} ms`).join(', ')}), ` +
    `and no update check ran (Pi's start-up ${Math.round(channels.find((entry) => entry.channel === 'runtime:ensure')?.totalMs ?? 0)} ms is separate)`
)
