import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  BROWSER_ACTION_NAMES,
  BrowserBridgeServer,
  BrowserUseService,
  browserExecutableCandidates,
  browserKeyInput,
  browserSnapshotExpression,
  formatBrowserSnapshot,
  normalizeBrowserUrl,
  parseDevToolsActivePort,
  resolveBrowserExecutable,
  type BrowserSnapshot
} from '../src/main/browser-use'
import { browserUseExtension } from '../src/main/pi/browser-use'
import { permissionExtension } from '../src/main/pi/permissions'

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
