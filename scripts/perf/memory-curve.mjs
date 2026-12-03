/**
 * How much the renderer keeps when the reader opens several conversations.
 *
 * The store keeps a thread per conversation, and the LRU is bounded by
 * *count* (`MAX_CACHED_INACTIVE_THREADS`), not by bytes: a count bound with
 * unbounded items is a weak bound, and the reader's conversations are not the
 * same size. This opens conversations of growing size and watches the heap.
 *
 *   node scripts/perf/memory-curve.mjs
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const electronPath = require('electron')

const SIZES = [50, 200, 400]
const out = path.join(root, 'output', 'audit', `memory-curve-${process.pid}`)
mkdirSync(out, { recursive: true })
const profile = path.join(out, 'profile')
const workspace = path.join(out, 'workspace')
const agent = path.join(profile, 'home', '.pi', 'agent')
const sessions = path.join(agent, 'sessions')
mkdirSync(workspace, { recursive: true })
mkdirSync(agent, { recursive: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function encodedWorkspace(target) {
  return `--${target.replace(/^[\\/]+/, '').replace(/[\\/:]/g, '-')}--`
}

/** A conversation of `turns` turns, in the shape Pi writes. */
function writeConversation(folder, name, turns) {
  const stamp = Date.now() - turns * 60_000
  const records = [
    { type: 'session', version: 3, id: name, cwd: workspace, timestamp: new Date(stamp).toISOString() }
  ]
  let parentId = null
  for (let index = 0; index < turns; index += 1) {
    const user = `${name}-user-${index}`
    const answer = `${name}-answer-${index}`
    records.push({
      type: 'message',
      id: user,
      parentId,
      timestamp: stamp + index * 1000,
      message: { role: 'user', content: `Question ${index}: review module ${index} and report the shape of its exports.` }
    })
    records.push({
      type: 'message',
      id: answer,
      parentId: user,
      timestamp: stamp + index * 1000 + 500,
      message: { role: 'assistant', content: `Answer ${index}: the module exports a loader and a parser, and the loader caches what the parser reads.` }
    })
    parentId = answer
  }
  writeFileSync(path.join(folder, `${name}.jsonl`), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8')
}

const folder = path.join(sessions, encodedWorkspace(workspace))
mkdirSync(folder, { recursive: true })
for (const size of SIZES) writeConversation(folder, `curve-${size}`, size)

/* ------------------------------------------------------------------- launch */

class Devtools {
  static async connect(port, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
        const page = targets.find(
          (target) => target.type === 'page' && target.webSocketDebuggerUrl && !target.url.startsWith('devtools://')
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

  async evaluate(expression) {
    const message = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    })
    if (message.error) throw new Error(message.error.message)
    const { exceptionDetails, result } = message.result ?? {}
    if (exceptionDetails) throw new Error(exceptionDetails.text)
    return result?.value
  }

  async heapMb() {
    const message = await this.send('Performance.getMetrics')
    const found = new Map((message.result?.metrics ?? []).map((entry) => [entry.name, entry.value]))
    return Math.round(((found.get('JSHeapUsedSize') ?? 0) / 1024 / 1024) * 10) / 10
  }

  close() {
    try {
      this.socket.close()
    } catch {
      /* already gone */
    }
  }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = require('node:net').createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

const readings = []
try {
  const port = await freePort()
  const child = spawn(electronPath, [root, `--remote-debugging-port=${port}`], {
    cwd: root,
    windowsHide: true,
    env: {
      ...process.env,
      PI_DESKTOP_USER_DATA: profile,
      PI_DESKTOP_WORKSPACE: workspace,
      PI_CODING_AGENT_DIR: agent,
      PI_CODING_AGENT_SESSION_DIR: sessions,
      PI_DESKTOP_RPC_TRACE: '0',
      // The renderer exposes its store for a harness that asks for it.
      PI_DESKTOP_DEV: '1',
      ELECTRON_RUN_AS_NODE: undefined
    }
  })
  const devtools = await Devtools.connect(port)
  await devtools.send('Performance.enable')

  const until = async (read, message, timeoutMs = 60_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const value = await read()
      if (value) return value
      await sleep(60)
    }
    throw new Error(message)
  }

  await until(
    async () => devtools.evaluate('Boolean(window.__piDesktopStore)').catch(() => false),
    'The renderer never exposed its store'
  )
  await sleep(1500)
  readings.push({ stage: 'idle', heapMb: await devtools.heapMb() })

  for (const size of SIZES) {
    const opened = await devtools.evaluate(
      `(async () => {
        const store = window.__piDesktopStore
        const meta = store.getState().sessions.find((row) => String(row.file).includes('curve-${size}'))
        if (!meta) return false
        await store.getState().selectSession(meta, 'memory-audit')
        return true
      })()`
    )
    if (!opened) throw new Error(`the ${size}-turn conversation was not listed`)
    // The transcript has to be on screen before the heap means anything.
    await until(
      async () =>
        devtools
          .evaluate(`document.querySelector('.thread')?.textContent?.includes('Answer ${size - 1}') ?? false`)
          .catch(() => false),
      `the ${size}-turn conversation never rendered`
    )
    await sleep(800)
    readings.push({ stage: `opened-${size}-turn`, heapMb: await devtools.heapMb() })
  }

  // Back to the first conversation: the LRU has to decide what it keeps.
  await devtools.evaluate(
    `(async () => {
      const store = window.__piDesktopStore
      const meta = store.getState().sessions.find((row) => String(row.file).includes('curve-${SIZES[0]}'))
      await store.getState().selectSession(meta, 'memory-audit')
      return true
    })()`
  )
  await sleep(1200)
  readings.push({ stage: 'back-to-first', heapMb: await devtools.heapMb() })

  devtools.close()
  try {
    execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } catch {
    /* already gone */
  }
} finally {
  console.log(JSON.stringify(readings, null, 2))
  await sleep(300)
  try {
    rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch {
    /* a profile the OS has not released yet is not a failed measurement */
  }
}
