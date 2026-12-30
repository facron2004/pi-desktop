import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { WebContents } from 'electron'
import {
  abandonAdoptedBrowser,
  BROWSER_ACTION_NAMES,
  BrowserBridgeServer,
  BrowserUseService,
  browserExecutableCandidates,
  browserKeyInput,
  browserSnapshotExpression,
  CdpConnection,
  formatBrowserSnapshot,
  normalizeBrowserUrl,
  parseDevToolsActivePort,
  resolveBrowserExecutable,
  shutdownBrowser,
  waitForSocketOpen,
  type BrowserSnapshot,
  type WebSocketLike
} from '../src/main/browser-use'
import { browserUseExtension } from '../src/main/pi/browser-use'
import { permissionExtension } from '../src/main/pi/permissions'

type SocketListener = (event: { data?: unknown; code?: number; reason?: string }) => void

/**
 * A WebSocket the tests drive by hand: the browser side is decided by the
 * case, not by a port.
 */
class FakeSocket implements WebSocketLike {
  readonly sent: string[] = []
  closed = false
  /** The browser's answer to a `send`, decided by the test's case. */
  onSend: ((message: Record<string, unknown>) => void) | undefined
  private readonly listeners = new Map<string, SocketListener[]>()

  constructor(readonly url: string) {}

  addEventListener(type: 'open' | 'error' | 'close' | 'message', listener: SocketListener): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  send(data: string): void {
    this.sent.push(data)
    this.onSend?.(JSON.parse(data) as Record<string, unknown>)
  }

  close(): void {
    this.closed = true
    this.emit('close')
  }

  emit(type: 'open' | 'error' | 'close' | 'message', event: { data?: unknown } = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
}

/**
 * The in-app target's guest as the transport needs it: Electron's debugger
 * calls, no real web contents.
 */
function fakeInAppGuest(): { guest: WebContents; sent: string[]; attached: () => boolean } {
  const sent: string[] = []
  let attached = false
  const guest = {
    isDestroyed: () => false,
    getTitle: () => 'In-app',
    getURL: () => 'about:blank',
    debugger: {
      isAttached: () => attached,
      attach: () => {
        attached = true
      },
      detach: () => {
        attached = false
      },
      on: () => undefined,
      once: () => undefined,
      removeListener: () => undefined,
      sendCommand: async (method: string) => {
        sent.push(method)
        return {}
      }
    }
  } as unknown as WebContents
  return { guest, sent, attached: () => attached }
}

/**
 * Point the service at a socket the test drives instead of a real browser.
 * `CdpConnection.connect` constructs the socket and then attaches its
 * listeners, so the open event waits a microtask to be in place.
 */
function useFakeWebSocket(t: { after(fn: () => void): void }, socket: FakeSocket): void {
  const globals = globalThis as { WebSocket?: unknown }
  const original = globals.WebSocket
  globals.WebSocket = function () {
    queueMicrotask(() => socket.emit('open'))
    return socket
  }
  t.after(() => {
    if (original === undefined) delete globals.WebSocket
    else globals.WebSocket = original
  })
}

/**
 * Browser Use is a real Chromium driven over CDP. Most of it cannot run in a
 * suite without a browser, so the tests hold the parts that decide what it
 * does — where the executable is, what a port file means, what the model is
 * shown, and which combos become keystrokes — plus the bridge's door and the
 * extension's shape.
 */

test('DevToolsActivePort is read only when both lines make an endpoint', () => {
  assert.deepEqual(parseDevToolsActivePort('54321\n/devtools/browser/abc\n'), {
    port: 54321,
    path: '/devtools/browser/abc'
  })
  assert.deepEqual(parseDevToolsActivePort('54321\r\n/devtools/browser/abc'), {
    port: 54321,
    path: '/devtools/browser/abc'
  })
  assert.equal(parseDevToolsActivePort(''), null)
  assert.equal(parseDevToolsActivePort('not-a-port\n/devtools/browser/abc'), null)
  assert.equal(parseDevToolsActivePort('0\n/devtools/browser/abc'), null)
  assert.equal(parseDevToolsActivePort('70000\n/devtools/browser/abc'), null)
  assert.equal(parseDevToolsActivePort('54321\n'), null)
  assert.equal(parseDevToolsActivePort('54321\nnot-a-path'), null)
})

test('auto prefers Chrome and falls back to Edge, and an explicit choice never does', () => {
  const candidates = [
    { engine: 'chrome' as const, executable: 'C:/Chrome/chrome.exe' },
    { engine: 'edge' as const, executable: 'C:/Edge/msedge.exe' }
  ]
  assert.deepEqual(resolveBrowserExecutable('auto', candidates, () => true), candidates[0])
  assert.deepEqual(resolveBrowserExecutable('auto', candidates, (file) => file.includes('Edge')), candidates[1])
  assert.equal(resolveBrowserExecutable('chrome', candidates, (file) => file.includes('Edge')), null)
  assert.equal(resolveBrowserExecutable('edge', candidates, (file) => file.includes('Chrome')), null)
})

test('the Windows candidate list covers Program Files, Program Files (x86) and Local AppData', () => {
  const candidates = browserExecutableCandidates('win32', {
    ProgramFiles: 'C:/PF',
    'ProgramFiles(x86)': 'C:/PF86',
    LOCALAPPDATA: 'C:/LOCAL'
  })
  assert.deepEqual(
    candidates.map((item) => item.executable),
    [
      path.join('C:/PF', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join('C:/PF86', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join('C:/LOCAL', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join('C:/PF', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join('C:/PF86', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join('C:/LOCAL', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    ]
  )
  const mac = browserExecutableCandidates('darwin', {})
  assert.ok(mac.some((item) => item.engine === 'chrome' && item.executable.includes('Google Chrome')))
  assert.ok(mac.some((item) => item.engine === 'edge' && item.executable.includes('Microsoft Edge')))
})

test('a page address is http(s), and a bare host gets https', () => {
  assert.equal(normalizeBrowserUrl('example.com'), 'https://example.com/')
  assert.equal(normalizeBrowserUrl('localhost:3000/app'), 'https://localhost:3000/app')
  assert.equal(normalizeBrowserUrl('http://127.0.0.1:5173/'), 'http://127.0.0.1:5173/')
  assert.equal(normalizeBrowserUrl('https://example.com/a?b=1#c'), 'https://example.com/a?b=1#c')
  assert.equal(normalizeBrowserUrl('file:///C:/Windows/win.ini'), null)
  assert.equal(normalizeBrowserUrl('javascript:alert(1)'), null)
  assert.equal(normalizeBrowserUrl('data:text/html,hi'), null)
  assert.equal(normalizeBrowserUrl('   '), null)
})

test('key combos become CDP input without inventing unsupported keys', () => {
  assert.deepEqual(browserKeyInput('Enter'), {
    key: 'Enter',
    code: 'Enter',
    keyCode: 13,
    modifiers: 0,
    text: '\r'
  })
  assert.deepEqual(browserKeyInput('ctrl+shift+k'), {
    key: 'k',
    code: 'KeyK',
    keyCode: 75,
    modifiers: 10,
    text: undefined
  })
  assert.deepEqual(browserKeyInput('shift+a'), {
    key: 'a',
    code: 'KeyA',
    keyCode: 65,
    modifiers: 8,
    text: 'A'
  })
  assert.equal(browserKeyInput('hyper+a'), null)
  assert.equal(browserKeyInput(''), null)
  assert.equal(browserKeyInput('not-a-key'), null)
})

test('a snapshot reads as one bounded block with refs the next action can use', () => {
  const snapshot: BrowserSnapshot = {
    url: 'http://127.0.0.1:5173/',
    title: 'Counter',
    readyState: 'complete',
    text: 'Count: 3',
    elements: [
      { ref: 1, tag: 'button', name: 'Increment' },
      { ref: 2, tag: 'input', type: 'text', name: 'Email', value: 'a@b.c' },
      { ref: 3, tag: 'a', name: 'Docs', href: 'https://example.com/docs' },
      { ref: 4, tag: 'button', name: 'Save', disabled: true }
    ]
  }
  const text = formatBrowserSnapshot(snapshot)
  assert.match(text, /^URL: http:\/\/127\.0\.0\.1:5173\//)
  assert.match(text, /Title: Counter/)
  assert.match(text, /Page text:\nCount: 3/)
  assert.match(text, /\[1\] button "Increment"/)
  assert.match(text, /\[2\] input type=text "Email" value="a@b.c"/)
  assert.match(text, /\[3\] a "Docs" -> https:\/\/example\.com\/docs/)
  assert.match(text, /\[4\] button "Save" \(disabled\)/)

  const long = formatBrowserSnapshot({ ...snapshot, text: 'x'.repeat(40_000) })
  assert.ok(long.length <= 16_000, `snapshot was ${long.length} characters`)
  assert.ok(long.endsWith('…'))
})

test('the snapshot script clears old refs before it assigns new ones', () => {
  const script = browserSnapshotExpression(50)
  assert.match(script, /querySelectorAll\('\[data-pi-ref\]'\)/)
  assert.match(script, /removeAttribute\('data-pi-ref'\)/)
  assert.match(script, /setAttribute\('data-pi-ref'/)
  assert.match(script, /elements\.length >= 50/)
  assert.match(script, /document\.body\.innerText/)
})

test('the Pi extension forwards every action through the token-guarded bridge', () => {
  const source = browserUseExtension()
  assert.match(source, /name: 'browser'/)
  assert.match(source, /PI_DESKTOP_BROWSER_BRIDGE_URL/)
  assert.match(source, /PI_DESKTOP_BROWSER_BRIDGE_TOKEN/)
  assert.match(source, /Authorization: 'Bearer ' \+ BRIDGE_TOKEN/)
  assert.match(source, /\/v1\/browser/)
  for (const action of BROWSER_ACTION_NAMES) {
    assert.ok(source.includes(`'${action}'`), `the extension cannot reach ${action}`)
  }
  // The tool returns the picture as the tool result's image block, not as a path.
  assert.match(source, /type: 'image'/)
  assert.match(source, /snapshotAfter: Type\.Optional/)
  assert.match(source, /for \(const key of \[.*'snapshotAfter'/)
})

test('a requested snapshot shares the gesture queue entry and a failed reading never retries a click', async () => {
  const { guest } = fakeInAppGuest()
  const calls: string[] = []
  let navigation = false
  const debuggerApi = guest.debugger as unknown as {
    sendCommand(method: string, params: { expression?: string }): Promise<unknown>
  }
  debuggerApi.sendCommand = async (method, params) => {
    if (method !== 'Runtime.evaluate') return {}
    if (params.expression?.includes('el.click()')) {
      calls.push('click')
      return { result: { value: { x: 5, y: 8, width: 30, height: 10 } } }
    }
    calls.push('snapshot')
    if (navigation) throw new Error('Context replaced')
    return { result: { value: { url: 'https://example.test/', text: 'Success', elements: [] } } }
  }
  const service = new BrowserUseService({
    getSettings: () => ({ engine: 'app' }), getEnabled: () => true,
    userDataDir: tmpdir(), findGuest: () => guest
  })
  try {
    const combined = service.execute('click', { ref: 1, snapshotAfter: true })
    const plain = service.execute('click', { ref: 2 })
    const result = await combined
    assert.match(result.text, /Clicked .*Snapshot after click:[\s\S]*Success/s)
    assert.doesNotMatch(result.text, /Take a new snapshot/)
    assert.equal(result.details?.snapshotAfter, true)
    assert.match((await plain).text, /Take a new snapshot/)
    assert.deepEqual(calls, ['click', 'snapshot', 'click'])
    navigation = true
    const failed = await service.execute('click', { ref: 3, snapshotAfter: true })
    assert.match(failed.text, /Clicked .*without repeating the action/)
    assert.equal(failed.details?.snapshotAfter, undefined)
    assert.deepEqual(calls, ['click', 'snapshot', 'click', 'click', 'snapshot'])
  } finally {
    service.dispose()
    await service.stop()
  }
})

test('Browser Use is exempt from the per-call approval by extension source', () => {
  const source = permissionExtension(
    'private-title',
    true,
    '/tasks/task-modes.mjs',
    '/tasks/swarm.mjs',
    '/tasks/computer.mjs',
    '/tasks/image.mjs',
    '/tasks/side-chat.mjs',
    '/tasks/browser.mjs'
  )
  assert.match(source, /"browser":"\/tasks\/browser\.mjs"/)
})

test('a stopped service reports stopped, and a disabled one refuses to start', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-browser-use-'))
  try {
    const service = new BrowserUseService({
      getSettings: () => ({ engine: 'edge', visible: false }),
      getEnabled: () => false,
      userDataDir: dir
    })
    assert.deepEqual(await service.status(), { state: 'stopped', engine: 'edge' })
    await assert.rejects(() => service.ensure(), /turned off/i)
    await assert.rejects(() => service.execute('snapshot', {}), /turned off/i)
    service.dispose()

    // The in-app target is a choice the service reports like any other; it is
    // the Plugins page's default because the Browser panel is the harness's
    // visible workspace.
    const inApp = new BrowserUseService({
      getSettings: () => ({ engine: 'app', visible: false }),
      getEnabled: () => false,
      userDataDir: dir
    })
    assert.deepEqual(await inApp.status(), { state: 'stopped', engine: 'app' })
    inApp.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a debugging socket that refused or never answered is closed', async () => {
  const refused = new FakeSocket('ws://127.0.0.1:1/devtools/browser/x')
  const refusal = waitForSocketOpen(refused, 1_000)
  refused.emit('error')
  await assert.rejects(refusal, /refused its debugging connection/)
  assert.equal(refused.closed, true, 'a refused socket must not stay open')

  const silent = new FakeSocket('ws://127.0.0.1:1/devtools/browser/x')
  await assert.rejects(waitForSocketOpen(silent, 5), /did not answer its debugging port/)
  assert.equal(silent.closed, true, 'a timed-out socket must not open later with nobody reading it')

  const ready = new FakeSocket('ws://127.0.0.1:1/devtools/browser/x')
  const opened = waitForSocketOpen(ready, 1_000)
  ready.emit('open')
  await opened
  assert.equal(ready.closed, false)
})

test('a connection whose socket failed refuses later commands', async (t) => {
  const socket = new FakeSocket('ws://127.0.0.1:1/devtools/browser/x')
  const global = globalThis as { WebSocket?: unknown }
  const original = global.WebSocket
  global.WebSocket = function () {
    return socket
  }
  t.after(() => {
    if (original === undefined) delete global.WebSocket
    else global.WebSocket = original
  })
  const connection = new CdpConnection()
  const connecting = connection.connect(socket.url)
  socket.emit('error')
  await assert.rejects(connecting, /refused its debugging connection/)
  assert.equal(socket.closed, true)
  assert.equal(connection.closed, true)
  await assert.rejects(connection.send('Target.getTargets'), /closed/)
})

test('an adopted browser is asked to close itself; a spawned one is killed as a tree', async () => {
  const events: string[] = []
  const adopted = {
    requestBrowserClose: async () => {
      events.push('Browser.close')
    },
    close: async () => {
      events.push('connection.close')
    }
  }
  await shutdownBrowser(adopted, null)
  assert.deepEqual(events, ['Browser.close', 'connection.close'])

  events.length = 0
  const spawned = {
    requestBrowserClose: async () => {
      events.push('Browser.close')
    },
    close: async () => {
      events.push('connection.close')
    }
  }
  // `terminateBrowser` is a no-op without a pid, and the exit wait is injected:
  // the test never launches taskkill against a real process.
  const child = { pid: undefined, exitCode: 0 } as unknown as ChildProcess
  await shutdownBrowser(spawned, child)
  assert.deepEqual(events, ['connection.close'])
})

test('an abandoned adopted browser is asked to close before its socket goes', async () => {
  const events: string[] = []
  const answered: { closed: boolean; requestBrowserClose(): Promise<void>; close(): Promise<void> } = {
    closed: false,
    requestBrowserClose: async () => {
      events.push('Browser.close')
      // A browser that answers drops the socket before it replies.
      answered.closed = true
    },
    close: async () => {
      events.push('connection.close')
    }
  }
  assert.equal(await abandonAdoptedBrowser(answered), true)
  assert.deepEqual(events, ['Browser.close', 'connection.close'])

  // A browser that ignores the request stays alive with its socket open. That
  // is not proof it is gone, so the caller must keep its endpoint.
  events.length = 0
  const ignored = {
    closed: false,
    requestBrowserClose: async () => {
      events.push('Browser.close')
    },
    close: async () => {
      events.push('connection.close')
    }
  }
  assert.equal(await abandonAdoptedBrowser(ignored), false)
  assert.deepEqual(events, ['Browser.close', 'connection.close'])
})

test('ensure waits out a stop that is still closing the previous start', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-browser-restart-'))
  const inApp = fakeInAppGuest()
  let available: WebContents | null = null
  const service = new BrowserUseService({
    getSettings: () => ({ engine: 'app', visible: false }),
    getEnabled: () => true,
    userDataDir: dir,
    findGuest: () => available,
    openPanel: () => undefined
  })
  try {
    // The first start waits for a page that has not appeared.
    const first = service.ensure()
    const firstRejection = assert.rejects(first, /stopped/i)
    available = inApp.guest
    const stopping = service.stop()
    // A start asked for during the stop waits for it instead of joining the
    // start the stop already cancelled.
    const second = await service.ensure()
    await firstRejection
    await stopping
    assert.equal(second.browser, 'in-app')
    // The in-app page is the app's own browser: stopping it detaches the
    // debugger and never asks Chromium to close the app.
    await service.stop()
    assert.equal(inApp.sent.includes('Browser.close'), false)
    assert.equal(inApp.attached(), false)
  } finally {
    service.dispose()
    await service.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an adopted browser that ignores its close keeps the endpoint for the next start', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-browser-adopt-'))
  const profileDir = path.join(dir, 'browser-use', 'edge-profile')
  const portFile = path.join(profileDir, 'DevToolsActivePort')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(portFile, '43123\n/devtools/browser/stale\n')

  const socket = new FakeSocket('ws://127.0.0.1:43123/devtools/browser/stale')
  const methods: string[] = []
  socket.onSend = (message) => {
    const method = String(message.method)
    methods.push(method)
    // The adoption is refused and the close is refused too: the browser stays
    // alive with its socket open.
    socket.emit('message', { data: JSON.stringify({ id: message.id, error: { message: `${method} refused` } }) })
  }
  useFakeWebSocket(t, socket)

  const service = new BrowserUseService({
    getSettings: () => ({ engine: 'edge', visible: false }),
    getEnabled: () => true,
    userDataDir: dir,
    findExecutable: () => ({ engine: 'edge', executable: path.join(dir, 'missing-browser.exe') })
  })
  try {
    await assert.rejects(() => service.ensure(), /refused/)
    assert.ok(methods.includes('Target.setDiscoverTargets'), 'the stale endpoint was never adopted')
    assert.equal(methods.includes('Browser.close'), true, 'the adopted browser must be asked to exit')
    assert.ok(
      methods.indexOf('Browser.close') > methods.indexOf('Target.setDiscoverTargets'),
      'the close is asked for after the adoption failed, not instead of it'
    )
    assert.equal(socket.closed, true, 'the debugging socket is let go either way')
    assert.equal(
      existsSync(portFile),
      true,
      'a browser that ignored the close keeps the endpoint the next start adopts'
    )
  } finally {
    service.dispose()
    await service.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an adopted browser that answers its close lets a fresh start proceed', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-browser-adopt-'))
  const profileDir = path.join(dir, 'browser-use', 'edge-profile')
  const portFile = path.join(profileDir, 'DevToolsActivePort')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(portFile, '43124\n/devtools/browser/stale\n')

  const socket = new FakeSocket('ws://127.0.0.1:43124/devtools/browser/stale')
  socket.onSend = (message) => {
    const method = String(message.method)
    if (method === 'Browser.close') {
      // A browser that exits answers `Browser.close` by dropping the socket.
      socket.emit('close')
      return
    }
    socket.emit('message', { data: JSON.stringify({ id: message.id, error: { message: `${method} refused` } }) })
  }
  useFakeWebSocket(t, socket)

  const service = new BrowserUseService({
    getSettings: () => ({ engine: 'edge', visible: false }),
    getEnabled: () => true,
    userDataDir: dir,
    // Node stands in for the browser: it refuses the Chromium flags and exits,
    // which is the fresh-launch failure this path reaches.
    findExecutable: () => ({ engine: 'edge', executable: process.execPath })
  })
  try {
    await assert.rejects(() => service.ensure(), /exited before it was ready/)
    assert.equal(existsSync(portFile), false, 'the confirmed-closed endpoint is discarded for the fresh start')
  } finally {
    service.dispose()
    await service.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

function postJson(
  url: string,
  headers: Record<string, string> = {},
  body?: string
): Promise<{ status: number; payload: Record<string, unknown> }> {
  // Plain `node:http`, not `fetch`: undici's global keep-alive agent holds a
  // socket that makes a Windows test process tear down a closing async handle.
  return new Promise((resolve, reject) => {
    const request = http.request(
      url,
      { method: 'POST', headers: { Connection: 'close', ...headers } },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        response.on('end', () => {
          let payload: Record<string, unknown>
          try {
            payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
          } catch {
            payload = {}
          }
          resolve({ status: response.statusCode ?? 0, payload })
        })
      }
    )
    request.on('error', reject)
    if (body) request.write(body)
    request.end()
  })
}

test('the browser bridge refuses a request without its token', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-browser-bridge-'))
  const service = new BrowserUseService({
    getSettings: () => ({ engine: 'auto', visible: false }),
    getEnabled: () => false,
    userDataDir: dir
  })
  const bridge = new BrowserBridgeServer(service)
  try {
    const endpoint = await bridge.start()
    const unauthorized = await postJson(`${endpoint.url}/v1/browser`)
    assert.equal(unauthorized.status, 401)
    const wrong = await postJson(`${endpoint.url}/v1/browser`, {
      Authorization: 'Bearer not-the-token'
    })
    assert.equal(wrong.status, 401)
    const allowed = await postJson(
      `${endpoint.url}/v1/browser`,
      {
        Authorization: `Bearer ${endpoint.token}`,
        'Content-Type': 'application/json'
      },
      JSON.stringify({ action: 'snapshot' })
    )
    assert.equal(allowed.status, 200)
    assert.match(String(allowed.payload.error ?? ''), /turned off/i)
  } finally {
    await bridge.dispose()
    service.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})


test('an in-app browser command the page never answers times out instead of holding the queue', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-browser-guest-timeout-'))
  const inApp = fakeInAppGuest()
  const guest = inApp.guest as unknown as { debugger: { sendCommand: (method: string) => Promise<unknown> } }
  const answer = guest.debugger.sendCommand
  let hang = false
  const hung: string[] = []
  guest.debugger.sendCommand = (method: string) => {
    if (hang && method === 'Page.captureScreenshot') {
      hung.push(method)
      return new Promise(() => undefined)
    }
    return answer(method)
  }
  const service = new BrowserUseService({
    getSettings: () => ({ engine: 'app', visible: false }),
    getEnabled: () => true,
    userDataDir: dir,
    findGuest: () => inApp.guest,
    openPanel: () => undefined
  })
  try {
    await service.ensure()
    hang = true
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const started = Date.now()
    const shot = service.execute('screenshot', {})
    const queued = service.execute('console', {})
    const shotRejected = assert.rejects(shot, /Page\.captureScreenshot timed out\./)
    // Let the action reach the debugger before the deadline passes.
    for (let i = 0; i < 50 && hung.length === 0; i += 1) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(hung.length, 1)
    t.mock.timers.tick(29_999)
    let settled = false
    void shot.then(() => { settled = true }, () => { settled = true })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(settled, false)
    t.mock.timers.tick(1)
    await shotRejected
    const consoleResult = await queued
    assert.equal(typeof consoleResult.text, 'string')
    assert.ok(Date.now() - started < 5_000)
  } finally {
    t.mock.timers.reset()
    service.dispose()
    await service.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waitFor aborts immediately on browser stop/close, waitForLoad unwinds on close, and attached prunes closed tabs', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-browser-lifecycle-'))
  const profileDir = path.join(dir, 'browser-use', 'edge-profile')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(path.join(profileDir, 'DevToolsActivePort'), '43199\n/devtools/browser/life\n')

  const socket = new FakeSocket('ws://127.0.0.1:43199/devtools/browser/life')
  let tabs = [
    { targetId: 't-1', type: 'page', title: 'Tab 1', url: 'https://example.test/1' },
    { targetId: 't-2', type: 'page', title: 'Tab 2', url: 'https://example.test/2' }
  ]
  const attachCalls: string[] = []
  let navigateStarted!: () => void
  const navigatePending = new Promise<void>((resolve) => { navigateStarted = resolve })
  const attachHandlers = (sock: FakeSocket) => {
    sock.onSend = (message) => {
      const id = message.id
      const method = String(message.method)
      if (method === 'Target.getTargets') {
        sock.emit('message', { data: JSON.stringify({ id, result: { targetInfos: tabs } }) })
        return
      }
      if (method === 'Target.attachToTarget') {
        const targetId = String((message.params as { targetId?: string })?.targetId ?? '')
        attachCalls.push(targetId)
        sock.emit('message', { data: JSON.stringify({ id, result: { sessionId: `sess-${targetId}-${attachCalls.length}` } }) })
        return
      }
      if (method === 'Target.closeTarget') {
        const targetId = String((message.params as { targetId?: string })?.targetId ?? '')
        tabs = tabs.filter((tab) => tab.targetId !== targetId)
        sock.emit('message', { data: JSON.stringify({ id, result: { success: true } }) })
        return
      }
      if (method === 'Runtime.evaluate') {
        const expr = String((message.params as { expression?: string })?.expression ?? '')
        if (expr.includes('#never-appears')) {
          sock.emit('message', { data: JSON.stringify({ id, result: { result: { value: false } } }) })
          return
        }
        sock.emit('message', {
          data: JSON.stringify({
            id,
            result: { result: { value: { url: 'https://example.test/1', title: 'Tab 1', readyState: 'complete', text: '', elements: [] } } }
          })
        })
        return
      }
      if (method === 'Page.navigate') {
        sock.emit('message', { data: JSON.stringify({ id, result: { frameId: 'f1' } }) })
        navigateStarted()
        return
      }
      sock.emit('message', { data: JSON.stringify({ id, result: {} }) })
    }
  }
  attachHandlers(socket)
  useFakeWebSocket(t, socket)

  const service = new BrowserUseService({
    getSettings: () => ({ engine: 'edge', visible: false }),
    getEnabled: () => true,
    userDataDir: dir
  })
  try {
    await service.ensure()
    const session = (service as unknown as {
      session: {
        attached: Map<string, string>
        switchTo: (id: string) => Promise<unknown>
        closeTarget: (id: string) => Promise<void>
        waitFor: (params: Record<string, unknown>) => Promise<unknown>
        navigate: (url: string) => Promise<unknown>
      }
    }).session

    // Attach t-1 and t-2, then verify closeTarget and Target.detachedFromTarget both prune `attached`.
    await session.switchTo('t-2')
    assert.equal(session.attached.has('t-1'), true)
    assert.equal(session.attached.has('t-2'), true)
    await session.closeTarget('t-2')
    assert.equal(session.attached.has('t-2'), false, 'closeTarget must prune closed targetId from attached')

    socket.emit('message', {
      data: JSON.stringify({ method: 'Target.detachedFromTarget', params: { targetId: 't-1', sessionId: session.attached.get('t-1') } })
    })
    assert.equal(session.attached.has('t-1'), false, 'Target.detachedFromTarget must prune attached')

    // waitFor must abort immediately (not spin for 30s) when the connection closes.
    const waitStarted = Date.now()
    const waiting = session.waitFor({ selector: '#never-appears', timeoutMs: 30_000 })
    setTimeout(() => socket.close(), 30)
    await assert.rejects(waiting, /closed/i)
    assert.ok(Date.now() - waitStarted < 2_000, 'waitFor must abort immediately on close instead of spinning 30s')
  } finally {
    service.dispose()
    await service.stop()
  }

  // Reconnect a second session to verify navigate/waitForLoad unwinds immediately on disconnect (not 15s).
  writeFileSync(path.join(profileDir, 'DevToolsActivePort'), '43199\n/devtools/browser/life2\n')
  const socket2 = new FakeSocket('ws://127.0.0.1:43199/devtools/browser/life2')
  attachHandlers(socket2)
  tabs = [{ targetId: 't-1', type: 'page', title: 'Tab 1', url: 'https://example.test/1' }]
  useFakeWebSocket(t, socket2)
  const service2 = new BrowserUseService({
    getSettings: () => ({ engine: 'edge', visible: false }),
    getEnabled: () => true,
    userDataDir: dir
  })
  try {
    await service2.ensure()
    const session2 = (service2 as unknown as { session: { navigate: (url: string) => Promise<unknown> } }).session
    const navStarted = Date.now()
    const navPromise = session2.navigate('https://example.test/next')
    await navigatePending
    socket2.close()
    await assert.rejects(navPromise, /closed/i)
    assert.ok(Date.now() - navStarted < 2_000, 'navigate/waitForLoad must unwind immediately on close instead of waiting 15s')
  } finally {
    service2.dispose()
    await service2.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
