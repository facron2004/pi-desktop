import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  applyWebviewAttachPolicy,
  BROWSER_WEBVIEW_PARTITION,
  browserGuestShortcut,
  browserHistoryCommand,
  browserMouseDirection,
  claimBrowserHistoryNav,
  denyWebviewPopups,
  hardenWebviewPreferences,
  isAllowedWebviewUrl,
  mainPermissionAllowed
} from '../src/main/webview-policy'

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('mouse side buttons and browser app commands map to history', () => {
  assert.equal(browserMouseDirection(3), 'back')
  assert.equal(browserMouseDirection(4), 'forward')
  assert.equal(browserMouseDirection(0), null)
  assert.equal(browserMouseDirection(2), null)
  assert.equal(browserHistoryCommand('browser-backward'), 'back')
  assert.equal(browserHistoryCommand('browser-forward'), 'forward')
  assert.equal(browserHistoryCommand('browser-refresh'), null)
  assert.equal(claimBrowserHistoryNav(1000, 800), false)
  assert.equal(claimBrowserHistoryNav(1000, 700), true)
  assert.equal(claimBrowserHistoryNav(1000, Number.NEGATIVE_INFINITY), true)
})

test('webviews only load web URLs', () => {
  assert.equal(isAllowedWebviewUrl('https://example.com/'), true)
  assert.equal(isAllowedWebviewUrl('http://localhost:3000/'), true)
  // The in-app Browser panel starts its guest blank; other about: pages do not.
  assert.equal(isAllowedWebviewUrl('about:blank'), true)
  assert.equal(isAllowedWebviewUrl('about:srcdoc'), false)
  assert.equal(isAllowedWebviewUrl('file:///C:/Users/Public/secret.html'), false)
  assert.equal(isAllowedWebviewUrl('data:text/html,<script>alert(1)</script>'), false)
  assert.equal(isAllowedWebviewUrl('javascript:alert(1)'), false)
  assert.equal(isAllowedWebviewUrl('not a URL'), false)
})

test('webview pages cannot open windows outside their navigation policy', () => {
  type WindowOpenHandler = Parameters<Electron.WebContents['setWindowOpenHandler']>[0]
  let decide: WindowOpenHandler | undefined
  denyWebviewPopups({
    setWindowOpenHandler: (handler) => {
      decide = handler
    }
  })

  assert.deepEqual(
    decide?.({ url: 'file:///C:/Users/Public/secret.html' } as Parameters<WindowOpenHandler>[0]),
    { action: 'deny' }
  )
})

test('webview attributes cannot install a preload or enable privileged features', () => {
  const preferences: Electron.WebPreferences = {
    preload: 'C:/Users/Public/attacker.js',
    nodeIntegration: true,
    nodeIntegrationInWorker: true,
    nodeIntegrationInSubFrames: true,
    contextIsolation: false,
    sandbox: false,
    webviewTag: true,
    webSecurity: false,
    allowRunningInsecureContent: true
  }
  hardenWebviewPreferences(preferences)
  assert.equal('preload' in preferences, false)
  assert.equal(preferences.nodeIntegration, false)
  assert.equal(preferences.nodeIntegrationInWorker, false)
  assert.equal(preferences.nodeIntegrationInSubFrames, false)
  assert.equal(preferences.contextIsolation, true)
  assert.equal(preferences.sandbox, true)
  assert.equal(preferences.webviewTag, false)
  assert.equal(preferences.webSecurity, true)
  assert.equal(preferences.allowRunningInsecureContent, false)
})

test('denyWebviewPopups loads allowed http(s) target="_blank" URLs in-place while denying popups and unsafe schemes', () => {
  type WindowOpenHandler = Parameters<Electron.WebContents['setWindowOpenHandler']>[0]
  let decide: WindowOpenHandler | undefined
  const loaded: string[] = []
  let destroyed = false
  denyWebviewPopups({
    setWindowOpenHandler: (handler) => {
      decide = handler
    },
    loadURL: async (url) => {
      loaded.push(url)
    },
    isDestroyed: () => destroyed
  })

  assert.deepEqual(
    decide?.({ url: 'https://example.com/docs' } as Parameters<WindowOpenHandler>[0]),
    { action: 'deny' }
  )
  assert.deepEqual(
    decide?.({ url: 'http://localhost:3000/app' } as Parameters<WindowOpenHandler>[0]),
    { action: 'deny' }
  )
  assert.deepEqual(
    decide?.({ url: 'javascript:alert(1)' } as Parameters<WindowOpenHandler>[0]),
    { action: 'deny' }
  )
  assert.deepEqual(
    decide?.({ url: 'file:///C:/secret.txt' } as Parameters<WindowOpenHandler>[0]),
    { action: 'deny' }
  )
  destroyed = true
  assert.deepEqual(
    decide?.({ url: 'https://after-destroy.example/' } as Parameters<WindowOpenHandler>[0]),
    { action: 'deny' }
  )
  assert.deepEqual(loaded, ['https://example.com/docs', 'http://localhost:3000/app'])
})

test('browserGuestShortcut classifies browser-chrome and app-level chords across platforms', () => {
  const winKey = (
    key: string,
    opts: Partial<{ type: string; code: string; control: boolean; meta: boolean; shift: boolean; alt: boolean }> = {}
  ) =>
    browserGuestShortcut(
      {
        type: opts.type ?? 'keyDown',
        key,
        code: opts.code,
        control: opts.control ?? false,
        meta: opts.meta ?? false,
        shift: opts.shift ?? false,
        alt: opts.alt ?? false
      },
      'win32'
    )

  assert.equal(winKey('l', { control: true }), 'focus-address')
  assert.equal(winKey('r', { control: true }), 'reload')
  assert.equal(winKey('F5'), 'reload')
  assert.equal(winKey('=', { control: true }), 'zoom-in')
  assert.equal(winKey('+', { control: true, shift: true }), 'zoom-in')
  assert.equal(winKey('-', { control: true }), 'zoom-out')
  assert.equal(winKey('0', { control: true }), 'zoom-reset')
  assert.equal(winKey('P', { control: true, shift: true }), 'command-palette')
  assert.equal(winKey('`', { control: true }), 'toggle-terminal')
  assert.equal(winKey(',', { control: true }), 'open-settings')
  assert.equal(winKey('b', { control: true }), 'toggle-sidebar')
  assert.equal(winKey('l', { control: true, type: 'keyUp' }), null)
  assert.equal(winKey('l', { control: true, alt: true }), null)
  assert.equal(winKey('c', { control: true }), null)

  assert.equal(
    browserGuestShortcut(
      { type: 'keyDown', key: 'l', control: false, meta: true, shift: false, alt: false },
      'darwin'
    ),
    'focus-address'
  )
  assert.equal(
    browserGuestShortcut(
      { type: 'keyDown', key: 'l', control: true, meta: false, shift: false, alt: false },
      'darwin'
    ),
    null
  )
})

test('the main renderer may read and write the clipboard and go fullscreen, and nothing else', () => {
  for (const permission of ['clipboard-read', 'clipboard-sanitized-write', 'fullscreen']) {
    assert.equal(mainPermissionAllowed(permission), true, `${permission} is allowed for the main renderer`)
  }
  // The terminal's paste is navigator.clipboard.readText(); without this grant
  // Chromium's request is refused and the paste chord answers "not available".
  for (const permission of [
    'geolocation',
    'media',
    'notifications',
    'midi',
    'midiSysex',
    'openExternal',
    'pointerLock',
    'display-capture',
    'usb',
    'serial',
    'fileSystem',
    'unknown'
  ]) {
    assert.equal(mainPermissionAllowed(permission), false, `${permission} stays refused`)
  }
})

test('every webview attach is forced into the browser partition', () => {
  const preferences: Electron.WebPreferences = {
    partition: 'persist:attacker',
    preload: 'C:/Users/Public/attacker.js',
    nodeIntegration: true,
    contextIsolation: false,
    sandbox: false,
    webSecurity: false
  }
  const params: Record<string, string> = {
    src: 'https://example.com/',
    partition: 'persist:attacker'
  }

  applyWebviewAttachPolicy(preferences, params)

  // The guest partition is the one whose session denies every permission, so
  // neither entry may keep the partition the tag asked for.
  assert.equal(BROWSER_WEBVIEW_PARTITION, 'persist:browser')
  assert.equal(preferences.partition, BROWSER_WEBVIEW_PARTITION)
  assert.equal(params.partition, BROWSER_WEBVIEW_PARTITION)
  assert.equal('preload' in preferences, false)
  assert.equal(preferences.nodeIntegration, false)
  assert.equal(preferences.contextIsolation, true)
  assert.equal(preferences.sandbox, true)
  assert.equal(preferences.webSecurity, true)
})

test('app-main consults the shared permission policy instead of keeping a second allowlist', () => {
  const main = read('src/main/app-main.ts')
  assert.doesNotMatch(main, /allowedMainPermissions/, 'the inline permission allowlist is back')
  assert.equal(
    (main.match(/mainPermissionAllowed\(permission\)/g) ?? []).length,
    2,
    'the request and the check handler must both consult the policy'
  )
  assert.match(
    main,
    /applyWebviewAttachPolicy\(webPreferences, params\)/,
    'will-attach-webview no longer applies the shared attach policy'
  )
  assert.doesNotMatch(main, /webPreferences\.partition =/, 'the attach handler names a partition of its own')
})
