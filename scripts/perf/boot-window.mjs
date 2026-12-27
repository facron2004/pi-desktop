/**
 * Measures the window between "the reader can type" and "Pi starts warming".
 *
 * The cold-start work makes a new chat warm at once, so the reader's first
 * prompt does not pay Pi's whole start-up. That only pays off if the warm
 * actually *starts* while the reader is still reading the screen: if the
 * composer appears seconds before the prewarm begins, a reader who types
 * immediately still waits for Pi's boot, and the prewarm bought nothing.
 *
 * Four clocks, all the machine's own:
 *   launch        the app process is spawned
 *   composer      the renderer shows a usable composer (the reader can type)
 *   ensure        the supervisor was asked to start Pi for the new chat
 *   ready         that Pi answered its first state read
 *
 * The window that matters is composer -> ensure: the dead time in which the
 * reader can already type while nothing is warming yet.
 *
 *   node scripts/perf/boot-window.mjs
 *
 * Requires a build (`npm run build`). The app runs on an isolated profile, an
 * isolated Pi agent directory, a fixture repository of its own in the temp
 * directory and a stub provider, so it never touches the reader's conversations,
 * repositories, models or network.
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

/**
 * How long after the new chat is on screen Pi may still be waiting to start.
 *
 * The reader's typing time is free, but the warm has to be under way before
 * they can finish a word: every millisecond here is a millisecond the first
 * prompt pays Pi's boot for. The clock starts at the store update that puts
 * the box on screen and stops when the supervisor is asked to start Pi.
 *
 * The budget is loose on purpose. What sits in this window is the renderer's
 * own first paint (measured at 396 ms on a quiet machine), and a paint is
 * slower on a loaded one — the audit wants a quiet machine, the way the
 * cold-start audit does.
 */
const WINDOW_BUDGET_MS = 1000
/**
 * The same verdict, relative to the machine.
 *
 * The renderer's script time during the start-up is the one number that does
 * not swing with the load — it is the same work every launch. The hand-off
 * may not cost many times more of it, so the verdict survives a runner that
 * is three times slower than the machine that measured it.
 */
const WINDOW_SCRIPT_RATIO = 6

const out = path.join(root, 'output', 'audit', `boot-window-${process.pid}`)
mkdirSync(out, { recursive: true })
const profile = path.join(out, 'profile')
// A fixture repository of its own in the temp directory, never a folder inside
// this checkout: a workspace here made the launch read Pi Desktop's own status
// and ask GitHub about *this* branch, and the composer's first paint waited on
// that contention (2 468 ms after launch on a busy machine against the quiet
// machine's ~400 ms). A small repository without a remote keeps the launch's own
// work to what the app does.
const workspace = mkdtempSync(path.join(tmpdir(), 'boot-window-workspace-'))
const agent = path.join(profile, 'home', '.pi', 'agent')
mkdirSync(agent, { recursive: true })
writeFileSync(path.join(workspace, 'README.md'), 'boot-window fixture\n')
writeFileSync(path.join(workspace, 'notes.txt'), 'one\n')
for (const args of [
  ['init', '-q', '-b', 'main'],
  ['config', 'user.name', 'boot-window'],
  ['config', 'user.email', 'boot-window@example.invalid'],
  ['add', '.'],
  ['commit', '-qm', 'fixture']
]) {
  execFileSync('git', ['-C', workspace, ...args], { stdio: 'ignore' })
}
execFileSync('git', ['-C', workspace, 'status', '--porcelain=v2', '--branch'], { stdio: 'ignore' })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const now = () => Date.now()

/* ---------------------------------------------------------------- provider */

const provider = createServer(async (req, res) => {
  // The body is read so the request finishes cleanly; the stub answers
  // without looking at it.
  for await (const _chunk of req) { /* drained */ }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive'
  })
  res.write(
    `data: ${JSON.stringify({
      id: 'boot-window',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'boot-window',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }]
    })}\n\n`
  )
  res.write(
    `data: ${JSON.stringify({
      id: 'boot-window',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'boot-window',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
    })}\n\n`
  )
  res.end('data: [DONE]\n\n')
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
            id: 'boot-window',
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
    model: 'fixture/boot-window',
    thinkingLevel: 'off',
    permissionMode: 'full',
    trustProject: false,
    desktopNotifications: false
  })
)

/* ---------------------------------------------------------------- devtools */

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
  static async connect(port, timeoutMs = 30_000) {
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
        /* the endpoint is not listening yet */
      }
      await sleep(100)
    }
    throw new Error('The app did not expose a DevTools page')
  }

  constructor(url) {
    this.url = url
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
        waiter.resolve(message)
      })
    })
  }

  async send(method, params = {}) {
    await this.ready
    const id = this.nextId++
    const answer = new Promise((resolve) => this.pending.set(id, { resolve }))
    this.socket.send(JSON.stringify({ id, method, params }))
    return answer
  }

  /**
   * The renderer's own counters: script time against layout and style.
   *
   * `Performance.enable` resets the counters, so it is turned on once, right
   * after the page is found, and read later: the reading then covers the whole
   * start-up instead of the moment between the two calls.
   */
  async metrics() {
    const message = await this.send('Performance.getMetrics')
    const found = new Map((message.result?.metrics ?? []).map((entry) => [entry.name, entry.value]))
    const pick = (name) => found.get(name) ?? 0
    return {
      scriptMs: Math.round(pick('ScriptDuration') * 1000),
      layoutMs: Math.round(pick('LayoutDuration') * 1000),
      styleMs: Math.round(pick('RecalcStyleDuration') * 1000),
      taskMs: Math.round(pick('TaskDuration') * 1000)
    }
  }

  async evaluate(expression) {
    const message = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    })
    if (message.error) throw new Error(`${message.error.message}: ${expression}`)
    const { exceptionDetails, result } = message.result ?? {}
    if (exceptionDetails) {
      throw new Error(`${exceptionDetails.text}: ${exceptionDetails.exception?.description ?? expression}`)
    }
    return result?.value
  }

  close() {
    try {
      this.socket.close()
    } catch {
      /* already gone */
    }
  }
}

/* ---------------------------------------------------------------------- app */

const bootMarks = []
const children = []
let launchStartedAt = 0

function watch(line) {
  const boot = line.includes('[pi-desktop:boot] ') ? line.slice(line.indexOf('[pi-desktop:boot] ') + 18) : ''
  if (!boot) return
  try {
    bootMarks.push(JSON.parse(boot))
  } catch {
    /* a truncated record is not a measurement */
  }
}

async function launch() {
  const port = await freePort()
  launchStartedAt = now()
  const env = {
    ...process.env,
    PI_DESKTOP_USER_DATA: profile,
    PI_DESKTOP_WORKSPACE: workspace,
    PI_CODING_AGENT_DIR: agent,
    PI_CODING_AGENT_SESSION_DIR: path.join(agent, 'sessions'),
    PI_DESKTOP_BOOT_TRACE: '1',
    PI_DESKTOP_RPC_TRACE: '0',
    // The probe reads the store, which the renderer only exposes for a
    // harness that asks for it.
    PI_DESKTOP_DEV: '1',
    ELECTRON_RUN_AS_NODE: undefined
  }
  delete env.PI_DESKTOP_SCREENSHOT
  delete env.PI_DESKTOP_EVAL
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  const child = spawn(electronPath, [root, `--remote-debugging-port=${port}`], {
    cwd: root,
    windowsHide: true,
    env
  })
  children.push(child)
  let buffer = ''
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let index = buffer.indexOf('\n')
    while (index !== -1) {
      watch(buffer.slice(0, index))
      buffer = buffer.slice(index + 1)
      index = buffer.indexOf('\n')
    }
  })
  child.on('exit', (code) => {
    if (children.includes(child)) console.error(`[boot-window] the app exited with code ${code}`)
  })
  const devtools = await Devtools.connect(port)
  // Turn the counters on before the app paints anything, so the reading later
  // covers the whole start-up.
  await devtools.send('Performance.enable').catch(() => undefined)
  return { child, devtools }
}

const composerReady = `(() => {
  const box = document.querySelector('.composer__input')
  const send = document.querySelector('.composer__send')
  if (!box || !send || box.closest('[inert]') || box.matches(':disabled, [readonly]')) return null
  return { at: performance.timeOrigin + performance.now(), origin: performance.timeOrigin }
})()`

/** The New chat button belongs to the sidebar, so it lands with the project. */
const newChatReady = `(() => {
  if (!document.querySelector('.btn-new-chat')) return null
  return { at: performance.timeOrigin + performance.now() }
})()`

/**
 * Record the renderer's own milestones.
 *
 * DOM presence alone is early because the root stays inert during bootstrap.
 * The store can restore the workspace before DevTools attaches. In that case
 * use the renderer's mark from that same transition.
 */
const installProbe = `(() => {
  const store = window.__piDesktopStore
  if (!store) return { ok: false }
  if (window.__bootWindowMarks) return { ok: true, late: true }
  const marks = []
  window.__bootWindowMarks = marks
  const stamp = (name) => marks.push({ name, at: performance.timeOrigin + performance.now() })
  let seenSettings = false
  let seenWorkspace = false
  stamp('probe')
  store.subscribe((state, prev) => {
    if (!seenSettings && state.settings !== prev.settings) {
      seenSettings = true
      stamp('settings')
    }
    if (!seenWorkspace && state.workspace !== prev.workspace) {
      seenWorkspace = true
      stamp('workspace')
    }
    if (state.draftId !== prev.draftId) stamp('draft')
    if (state.activeSessionFile !== prev.activeSessionFile) stamp('session')
  })
  return { ok: true }
})()`

async function until(read, message, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await sleep(20)
  }
  throw new Error(message)
}

/** The supervisor's ask to start Pi for the chat on screen. */
const ensureMark = () => bootMarks.find((mark) => mark.stage === 'ensure')
const readyMark = () =>
  bootMarks.find((mark) => mark.stage === 'runtime-ready' && String(mark.key ?? '').startsWith('draft:'))

/* ------------------------------------------------------------------- run */

/**
 * Measure one launch.
 *
 * The first launch is the cold one: a fresh profile, a fresh file cache, and
 * Defender looking at every file the app writes. It is measured and reported,
 * but the budget is judged on the warm launches — the ones a reader meets
 * when they open the app again. A single sample is not a number here: the
 * launch swings by a factor of two on a busy machine, which is why the
 * instrument takes several launches and reads the median of the warm ones.
 */
async function measureOnce() {
  bootMarks.length = 0
  const app = await launch()
  try {
    // The probe goes in as soon as the page exists: the store's own changes
    // are the milestones, and a late probe misses the first one.
    await until(
      async () => app.devtools.evaluate(installProbe).then((value) => value?.ok).catch(() => false),
      'The renderer never exposed a store',
      30_000
    )
    const composer = await until(
      async () => app.devtools.evaluate(composerReady).catch(() => null),
      'The renderer never showed a composer',
      60_000
    )
    const newChat = await until(
      async () => app.devtools.evaluate(newChatReady).catch(() => null),
      'The sidebar never showed its New chat button',
      60_000
    )
    // What the renderer spent its start-up on: script (React) against layout
    // and style recalculation.
    const rendererMetrics = await app.devtools.metrics().catch(() => undefined)
    const ensure = await until(() => ensureMark(), 'The new chat was never warmed', 60_000)
    const ready = await until(() => readyMark(), 'The warm process never became ready', 90_000)
    const milestones = (await app.devtools.evaluate('window.__bootWindowMarks ?? []')) ?? []
    // The box is on screen when the project arrives, or — without a project —
    // when the draft does.
    const boxAt =
      milestones.find((mark) => mark.name === 'workspace')?.at ??
      milestones.find((mark) => mark.name === 'draft')?.at ??
      await app.devtools.evaluate(`(() => {
        const mark = performance.getEntriesByName('pi-desktop:workspace')[0]
        return mark && performance.timeOrigin + mark.startTime
      })()`)
    if (!boxAt) throw new Error('The probe missed the moment the new chat was put on screen')
    return {
      // The renderer's own origin is when its document started: the gap before
      // it is Electron's boot and the window, the gap after it is the app's.
      rendererOriginAfterLaunchMs: Math.round(composer.origin - launchStartedAt),
      rendererToComposerMs: Math.round(composer.at - composer.origin),
      composerAfterLaunchMs: Math.round(composer.at - launchStartedAt),
      newChatAfterLaunchMs: Math.round(newChat.at - launchStartedAt),
      ensureAfterLaunchMs: ensure.at - launchStartedAt,
      readyAfterLaunchMs: ready.at - launchStartedAt,
      // The gap the fix closes: the box was on screen, and Pi was still
      // waiting for a timer that would not fire until the first paint.
      warmAfterBoxMs: ensure.at - boxAt,
      // Negative once the request leaves before the paint: the warm is
      // already in flight while the reader is still looking at the box.
      warmAfterComposerMs: ensure.at - composer.at,
      bootMs: ready.ms,
      // The renderer's own script time is the one number here that does not
      // swing with the machine's load: it is the same work every launch. It
      // makes a ratio budget possible.
      scriptMs: rendererMetrics?.scriptMs,
      rendererMetrics,
      milestones
    }
  } finally {
    // The next launch must not start beside the one this measurement is
    // closing: the single-instance lock would hand the launch to the copy
    // that is still running, and the measurement would watch nothing.
    for (const child of children.splice(0)) {
      const exited = new Promise((resolve) => child.once('exit', resolve))
      try {
        if (process.platform === 'win32' && child.pid) {
          execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
        } else {
          child.kill()
        }
      } catch {
        /* already gone */
      }
      await Promise.race([exited, sleep(5_000)])
    }
    app.devtools.close()
  }
}

const RUNS = Math.max(2, Number(process.env.PI_DESKTOP_AUDIT_RUNS ?? 3))
const runs = []
try {
  for (let index = 0; index < RUNS; index += 1) {
    runs.push(await measureOnce())
    // The next launch starts on a quiet machine: the previous app is gone.
    await sleep(500)
  }
} finally {
  provider.close()
}

const warm = runs.slice(1)
const medianOf = (key) => {
  const values = warm.map((run) => run[key]).sort((left, right) => left - right)
  return values[Math.floor(values.length / 2)]
}
const readings = {
  runs: runs.map((run) => ({
    rendererOriginAfterLaunchMs: run.rendererOriginAfterLaunchMs,
    rendererToComposerMs: run.rendererToComposerMs,
    composerAfterLaunchMs: run.composerAfterLaunchMs,
    ensureAfterLaunchMs: run.ensureAfterLaunchMs,
    readyAfterLaunchMs: run.readyAfterLaunchMs,
    warmAfterBoxMs: Math.round(run.warmAfterBoxMs),
    warmAfterComposerMs: Math.round(run.warmAfterComposerMs),
    bootMs: run.bootMs,
    scriptMs: run.scriptMs
  })),
  warmMedian: {
    rendererToComposerMs: medianOf('rendererToComposerMs'),
    composerAfterLaunchMs: medianOf('composerAfterLaunchMs'),
    ensureAfterLaunchMs: medianOf('ensureAfterLaunchMs'),
    readyAfterLaunchMs: medianOf('readyAfterLaunchMs'),
    warmAfterBoxMs: Math.round(medianOf('warmAfterBoxMs')),
    warmAfterComposerMs: Math.round(medianOf('warmAfterComposerMs')),
    bootMs: medianOf('bootMs'),
    scriptMs: medianOf('scriptMs')
  }
}

console.log(JSON.stringify({ budget: WINDOW_BUDGET_MS, readings }, null, 2))
await sleep(300)
try {
  rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
} catch {
  /* a profile the OS has not released yet is not a failed measurement */
}
try {
  rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
} catch {
  /* a git child may still hold the folder on Windows; the reading is what matters */
}

assert.ok(readings, 'the measurement did not run')
console.log(
  `[boot-window] warm launches: composer after ${readings.warmMedian.composerAfterLaunchMs} ms, ` +
    `renderer to composer ${readings.warmMedian.rendererToComposerMs} ms, Pi asked to start after ` +
    `${readings.warmMedian.warmAfterBoxMs} ms past the box, boot ${readings.warmMedian.bootMs} ms ` +
    `(median of ${warm.length} warm launches; cold launch: ${readings.runs[0]?.composerAfterLaunchMs} ms)`
)
assert.ok(
  readings.warmMedian.warmAfterBoxMs <= WINDOW_BUDGET_MS,
  `Pi started ${readings.warmMedian.warmAfterBoxMs} ms after the new chat was on screen (budget ${WINDOW_BUDGET_MS} ms)`
)
// The same verdict, but relative to the machine: the renderer's script time
// is the one number that does not swing with the load, so the hand-off may
// not be a multiple of it either. A budget in milliseconds alone would fail on
// a slow machine and pass on a fast one for the same code.
const scriptMs = readings.warmMedian.scriptMs
if (scriptMs) {
  const ratio = readings.warmMedian.warmAfterBoxMs / scriptMs
  assert.ok(
    ratio <= WINDOW_SCRIPT_RATIO,
    `the hand-off cost ${ratio.toFixed(1)}x the renderer's script time (budget ${WINDOW_SCRIPT_RATIO}x)`
  )
  console.log(
    `[boot-window] PASS the new chat started warming ${readings.warmMedian.warmAfterBoxMs} ms after it appeared ` +
      `(${ratio.toFixed(1)}x the renderer's script time)`
  )
} else {
  console.log(`[boot-window] PASS the new chat started warming ${readings.warmMedian.warmAfterBoxMs} ms after it appeared`)
}
