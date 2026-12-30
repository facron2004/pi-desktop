/**
 * What the app does while nobody touches it.
 *
 * A launch idles for 100 seconds with `PI_DESKTOP_IPC_TRACE=1`, and the update
 * checks' stamps are fresh so the 20 second checks do not fire: whatever appears
 * after the launch is periodic work, and periodic work costs every minute of
 * reading. The question this answers is a count — "does an idle app call the main
 * process at all?" — not a number of milliseconds.
 *
 * Measured: the launch's own handlers, and then nothing — 0 calls over 100 s on
 * this machine once the window settles.
 *
 *   node scripts/perf/idle.mjs            (needs `npm run build`)
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const electronPath = require('electron')

/** A minute past the launch, so the sidebar's own 60 s schedule would appear. */
const RUN_MS = Number(process.env.PI_DESKTOP_IDLE_MS ?? 100_000)
/** Anything after this offset is "idle" rather than the launch. */
const LAUNCH_WINDOW_MS = 6_000

const out = path.join(root, 'output', 'audit', `idle-${process.pid}`)
const workspace = path.join(out, 'workspace')
const profile = path.join(out, 'profile')
const agent = path.join(out, 'agent')
const sessions = path.join(out, 'sessions')
for (const folder of [workspace, profile, agent, sessions]) mkdirSync(folder, { recursive: true })

writeFileSync(path.join(workspace, 'README.md'), '# fixture\n')
const git = (args) =>
  execFileSync('git', ['-c', 'user.name=Probe', '-c', 'user.email=probe@example.invalid', ...args], {
    cwd: workspace,
    stdio: 'ignore'
  })
git(['init', '-q'])
git(['add', '.'])
git(['commit', '-q', '-m', 'fixture'])
writeFileSync(
  path.join(profile, 'settings.json'),
  JSON.stringify({
    model: 'fixture/idle',
    thinkingLevel: 'off',
    permissionMode: 'full',
    trustProject: false,
    notifications: false
  })
)
// Fresh stamps: the launch's update checks are skipped, so what remains after the
// launch is the app's own schedule rather than a network retry.
const now = Date.now()
writeFileSync(path.join(profile, 'update-checks.json'), JSON.stringify({ app: now, piCli: now }))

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
  stderr += chunk.toString()
})
const startedAt = Date.now()
let stopping = false
let exitedEarly = null
await new Promise((resolve) => {
  const timer = setTimeout(resolve, RUN_MS)
  child.once('exit', (code, signal) => {
    if (!stopping) {
      exitedEarly = { code, signal, atMs: Date.now() - startedAt }
    }
    clearTimeout(timer)
    resolve()
  })
})
stopping = true
if (!exitedEarly) {
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      child.kill('SIGTERM')
    }
  } catch {
    /* already gone */
  }
  await new Promise((resolve) => setTimeout(resolve, 600))
}
assert.equal(
  exitedEarly,
  null,
  exitedEarly
    ? `the app exited early after ${exitedEarly.atMs} ms (code=${exitedEarly.code}, signal=${exitedEarly.signal}) before the ${RUN_MS} ms idle window finished`
    : ''
)

const calls = stderr
  .split('\n')
  .filter((line) => line.startsWith('[ipc] ') && !line.startsWith('[ipc] mark'))
  .map((line) => {
    const [, channel, ms, at] = line.split(' ')
    return { channel, ms: Number(ms), at: Number(at) }
  })
assert.ok(calls.length > 0, 'the trace printed nothing: is the build current?')
const first = Math.min(...calls.map((call) => call.at))
const launchChannels = new Set(calls.filter((call) => call.at - first <= LAUNCH_WINDOW_MS).map((call) => call.channel))
// Enough of the launch to know it happened. Naming exact channels made this
// brittle: the trace prints a handler only above 1 ms, and `settings:get` is a
// memory read that no longer clears that floor — the app still asks for its
// settings at startup (`useAppStore`'s bootstrap), it just answers too fast to
// be printed.
const launchKnown = ['settings:get', 'sessions:list', 'git:status', 'providers:list', 'runtime:ensure', 'app:info']
const launchSeen = launchKnown.filter((channel) => launchChannels.has(channel))
assert.ok(
  launchSeen.length >= 3,
  `the launch recorded only ${launchSeen.join(', ') || 'none'} of ${launchKnown.join(', ')}`
)
const idle = calls.filter((call) => call.at - first > LAUNCH_WINDOW_MS)
const idleTotals = new Map()
for (const call of idle) {
  const entry = idleTotals.get(call.channel) ?? { channel: call.channel, count: 0, totalMs: 0 }
  entry.count += 1
  entry.totalMs += call.ms
  idleTotals.set(call.channel, entry)
}

/**
 * A window focus is an event, not a poll: `PullRequestChip` asks for the branch's
 * pull request on focus when the last reading is older than its freshness window,
 * by design. A run can receive one when the desktop hands the window focus back
 * (the previous instance being killed is enough), so the count that matters is the
 * *periodic* one — every other channel must be absent.
 */
const EVENT_DRIVEN = new Set(['git:pullRequest'])
const periodic = idle.filter((call) => !EVENT_DRIVEN.has(call.channel))

console.log(
  JSON.stringify(
    {
      runMs: RUN_MS,
      launchWindowMs: LAUNCH_WINDOW_MS,
      launchCalls: calls.length - idle.length,
      launch: [...new Set(calls.filter((call) => call.at - first <= LAUNCH_WINDOW_MS).map((call) => call.channel))],
      idleCalls: idle.length,
      idlePeriodic: periodic.length,
      idleByChannel: [...idleTotals.values()].map((entry) => ({
        ...entry,
        totalMs: Number(entry.totalMs.toFixed(1))
      }))
    },
    null,
    2
  )
)
assert.equal(
  periodic.length,
  0,
  `an idle app polled the main process ${periodic.length} time(s): ${[...new Set(periodic.map((call) => call.channel))].join(', ')}`
)
assert.ok(
  idle.length <= 2,
  `an idle app made ${idle.length} calls (a focus explains at most one or two)`
)
console.log(`[idle] PASS the launch's ${calls.length} handlers, then nothing for ${Math.round((RUN_MS - LAUNCH_WINDOW_MS) / 1000)} s`)
rmSync(out, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
