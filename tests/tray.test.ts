import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, screen, Tray } from 'electron'
import {
  claimSingleInstance,
  isQuitting,
  noteQuitting,
  shouldHideToTray,
  syncTray
} from '../src/main/tray'

/**
 * The tray is the one thing that keeps a closed window reachable, so these are
 * the rules that keep the app from disappearing: the single-instance lock, and
 * "hide only while the icon is really there". They live in module state, so the
 * tests in this file run in the order they are written — refusal first, then the
 * claim, the tray lifecycle, and a quit last (which is final for the process).
 */

const options = (
  overrides: Partial<{
    hideOnClose: boolean
    show: () => void
    openConversation: (key: string) => void
  }> = {}
) => ({
  hideOnClose: false,
  language: 'en' as const,
  theme: 'dark' as const,
  show: () => {},
  openConversation: () => {},
  ...overrides
})

const lastTray = (): InstanceType<typeof Tray> | undefined =>
  (Tray as unknown as { instances: InstanceType<typeof Tray>[] }).instances.at(-1)

test('a launch that cannot take the single-instance lock is refused', () => {
  // Another copy already owns the lock: this process must exit, not build a
  // second window (and a second tray icon) beside it.
  ;(app as unknown as { requestSingleInstanceLock: () => boolean }).requestSingleInstanceLock = () => false
  assert.equal(claimSingleInstance(), false)
})

test('the lock is claimed once and remembered for the process lifetime', () => {
  let requests = 0
  ;(app as unknown as { requestSingleInstanceLock: () => boolean }).requestSingleInstanceLock = () => {
    requests += 1
    return true
  }
  assert.equal(claimSingleInstance(), true)
  assert.equal(claimSingleInstance(), true)
  assert.equal(requests, 1, 'a held lock must not be requested again')
})

test('the screenshot harness neither takes the app lock nor builds a tray', () => {
  // Harness runs start beside a live copy on purpose; the tray icon would be a
  // second copy of the same mark in the notification area.
  process.env.PI_DESKTOP_SCREENSHOT = 'out/shot.png'
  try {
    assert.equal(claimSingleInstance(), true)
    syncTray(options())
    assert.equal(lastTray(), undefined, 'the harness must not build a tray icon')
    assert.equal(shouldHideToTray(), false)
  } finally {
    delete process.env.PI_DESKTOP_SCREENSHOT
  }
})

test('the tray icon is always built, and the setting only decides what closing does', () => {
  assert.equal(shouldHideToTray(), false, 'no icon yet: closing must quit')

  syncTray(options())
  assert.ok(lastTray(), 'the tray icon is built even when close-to-tray is off')
  assert.equal(shouldHideToTray(), false, 'close-to-tray off: closing quits')

  syncTray(options({ hideOnClose: true }))
  assert.equal(shouldHideToTray(), true, 'close-to-tray on: closing hides the window')

  syncTray(options({ hideOnClose: false }))
  assert.equal(lastTray()?.isDestroyed(), false, 'turning close-to-tray off must not remove the icon')
  assert.equal(shouldHideToTray(), false, 'close-to-tray off again: closing quits')
})

test('the screenshot and close-after flags always close the window for real', () => {
  syncTray(options({ hideOnClose: true }))
  assert.equal(shouldHideToTray(), true)

  process.env.PI_DESKTOP_SCREENSHOT = 'out/shot.png'
  try {
    assert.equal(shouldHideToTray(), false)
  } finally {
    delete process.env.PI_DESKTOP_SCREENSHOT
  }

  process.env.PI_DESKTOP_CLOSE_AFTER_MS = '2000'
  try {
    assert.equal(shouldHideToTray(), false)
  } finally {
    delete process.env.PI_DESKTOP_CLOSE_AFTER_MS
  }
  assert.equal(shouldHideToTray(), true)
})

test('the icon click follows the options of the latest settings write', () => {
  const shown: string[] = []
  syncTray(options({ show: () => shown.push('first') }))
  syncTray(options({ show: () => shown.push('second') }))

  lastTray()?.emit('click')
  lastTray()?.emit('double-click')
  assert.deepEqual(shown, ['second', 'second'], 'the click must not keep a stale window target')
})

test('the tray card is the window: no padding and no shadow', () => {
  // The popup is a transparent frameless window exactly the size of the card.
  // Any padding or shadow paints outside the card and reads as a frosted rim
  // over the desktop, which is the bug the docs say must never come back.
  const css = readFileSync(
    path.join(process.cwd(), 'src/renderer/src/styles/tray-popup.css'),
    'utf8'
  )
  const block = (pattern: RegExp) => pattern.exec(css)?.[1] ?? ''
  const tray = block(/\.tray \{([\s\S]*?)\}/)
  const card = block(/\.tray__card \{([\s\S]*?)\}/)
  assert.match(tray, /padding:\s*0(?:px)?;/, 'outer padding leaves a rim for a halo')
  assert.match(tray, /background:\s*transparent;/, 'the window itself has no surface')
  assert.doesNotMatch(card, /box-shadow/, 'the card paints a shadow the window cannot contain')
  assert.doesNotMatch(css, /backdrop-filter/, 'a transparent window cannot blur the desktop')
  assert.match(card, /border: 1px solid/, 'the border shapes the card')
  assert.match(card, /border-radius: 10px/, 'the radius shapes the card')
})

test('the tray rows use real icons, not text glyphs', () => {
  // `▣` read as a checkbox, not as "show the window"; both rows now use the
  // same 14px stroke icons as the rest of the app.
  const source = readFileSync(
    path.join(process.cwd(), 'src/renderer/src/components/TrayPopup.tsx'),
    'utf8'
  )
  assert.match(source, /import \{[^}]*AppWindow[^}]*\} from 'lucide-react'/)
  assert.match(source, /<AppWindow\b/)
  assert.match(source, /<Power\b/)
  assert.doesNotMatch(source, /[▣⏻]/, 'a text glyph is still used for a tray action')
})

test('tray popup recovers after render-process-gone by destroying the crashed window and recreating on next right-click', (t) => {
  const proto = BrowserWindow.prototype as unknown as Record<string, unknown>
  const saved = {
    on: proto.on,
    once: proto.once,
    destroy: proto.destroy,
    isDestroyed: proto.isDestroyed,
    isVisible: proto.isVisible,
    show: proto.show,
    hide: proto.hide,
    focus: proto.focus,
    loadFile: proto.loadFile,
    getContentSize: proto.getContentSize,
    setPosition: proto.setPosition,
    webContents: proto.webContents
  }
  const popups: Array<{
    emitter: EventEmitter
    webContents: EventEmitter & { send: () => void; isDestroyed: () => boolean }
    destroyed: boolean
    shown: number
  }> = []
  const stateByInstance = new WeakMap<object, (typeof popups)[number]>()
  const ensure = (instance: object) => {
    let entry = stateByInstance.get(instance)
    if (!entry) {
      const wc = Object.assign(new EventEmitter(), {
        send: () => {},
        isDestroyed: () => entry!.destroyed
      })
      entry = { emitter: new EventEmitter(), webContents: wc, destroyed: false, shown: 0 }
      stateByInstance.set(instance, entry)
      popups.push(entry)
    }
    return entry
  }
  proto.on = function (this: object, event: string, fn: (...args: unknown[]) => void) {
    ensure(this).emitter.on(event, fn)
  }
  proto.once = function (this: object, event: string, fn: (...args: unknown[]) => void) {
    ensure(this).emitter.once(event, fn)
  }
  proto.destroy = function (this: object) {
    const entry = ensure(this)
    if (!entry.destroyed) {
      entry.destroyed = true
      entry.emitter.emit('closed')
    }
  }
  proto.isDestroyed = function (this: object) {
    return ensure(this).destroyed
  }
  proto.isVisible = () => false
  proto.show = function (this: object) { ensure(this).shown += 1 }
  proto.hide = () => {}
  proto.focus = () => {}
  proto.loadFile = async () => {}
  proto.getContentSize = () => [300, 120]
  proto.setPosition = () => {}
  Object.defineProperty(proto, 'webContents', {
    configurable: true,
    get() { return ensure(this).webContents }
  })
  const savedGetCursor = (screen as unknown as Record<string, unknown>).getCursorScreenPoint
  ;(screen as unknown as Record<string, unknown>).getCursorScreenPoint = () => ({ x: 500, y: 500 })
  t.after(() => {
    for (const entry of popups) {
      if (!entry.destroyed) {
        entry.destroyed = true
        entry.emitter.emit('closed')
      }
    }
    if (savedGetCursor === undefined) delete (screen as unknown as Record<string, unknown>).getCursorScreenPoint
    else (screen as unknown as Record<string, unknown>).getCursorScreenPoint = savedGetCursor
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete proto[k]
      else Object.defineProperty(proto, k, { configurable: true, writable: true, value: v })
    }
  })

  syncTray(options())
  ;(lastTray() as unknown as { getBounds?: () => { x: number; y: number; width: number; height: number } }).getBounds =
    () => ({ x: 1000, y: 700, width: 24, height: 24 })
  // First right-click builds popup #1 and marks it ready.
  lastTray()?.emit('right-click')
  assert.equal(popups.length, 1)
  popups[0]!.emitter.emit('ready-to-show')
  assert.equal(popups[0]!.destroyed, false)

  // Renderer crashes while hidden -> popup #1 must be destroyed and cleared.
  popups[0]!.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
  assert.equal(popups[0]!.destroyed, true, 'crashed tray popup must be destroyed')

  // Next right-click must recreate a fresh popup #2 instead of showing a blank crashed window.
  lastTray()?.emit('right-click')
  assert.equal(popups.length, 2, 'next right-click must create a fresh tray popup window')
  popups[1]!.emitter.emit('ready-to-show')
  assert.equal(popups[1]!.shown, 1)
})

test('tray popup guards navigation, redirects, and popups; defaultSession permissions and setup window stay locked down', (t) => {
  const proto = BrowserWindow.prototype as unknown as Record<string, unknown>
  const saved = {
    on: proto.on,
    once: proto.once,
    destroy: proto.destroy,
    isDestroyed: proto.isDestroyed,
    isVisible: proto.isVisible,
    show: proto.show,
    hide: proto.hide,
    focus: proto.focus,
    loadFile: proto.loadFile,
    getContentSize: proto.getContentSize,
    setPosition: proto.setPosition,
    webContents: proto.webContents
  }
  const popups: Array<{
    emitter: EventEmitter
    webContents: EventEmitter & {
      send: () => void
      isDestroyed: () => boolean
      setWindowOpenHandler: (fn: (details: { url: string }) => { action: string }) => void
    }
    windowOpenHandler?: (details: { url: string }) => { action: string }
    destroyed: boolean
  }> = []
  const stateByInstance = new WeakMap<object, (typeof popups)[number]>()
  const ensure = (instance: object) => {
    let entry = stateByInstance.get(instance)
    if (!entry) {
      const wc = Object.assign(new EventEmitter(), {
        send: () => {},
        isDestroyed: () => entry!.destroyed,
        setWindowOpenHandler: (fn: (details: { url: string }) => { action: string }) => {
          entry!.windowOpenHandler = fn
        }
      })
      entry = { emitter: new EventEmitter(), webContents: wc, destroyed: false }
      stateByInstance.set(instance, entry)
      popups.push(entry)
    }
    return entry
  }
  proto.on = function (this: object, event: string, fn: (...args: unknown[]) => void) {
    ensure(this).emitter.on(event, fn)
  }
  proto.once = function (this: object, event: string, fn: (...args: unknown[]) => void) {
    ensure(this).emitter.once(event, fn)
  }
  proto.destroy = function (this: object) {
    const entry = ensure(this)
    if (!entry.destroyed) {
      entry.destroyed = true
      entry.emitter.emit('closed')
    }
  }
  proto.isDestroyed = function (this: object) { return ensure(this).destroyed }
  proto.isVisible = () => false
  proto.show = () => {}
  proto.hide = () => {}
  proto.focus = () => {}
  proto.loadFile = async () => {}
  proto.getContentSize = () => [300, 120]
  proto.setPosition = () => {}
  Object.defineProperty(proto, 'webContents', {
    configurable: true,
    get() { return ensure(this).webContents }
  })
  const savedGetCursor = (screen as unknown as Record<string, unknown>).getCursorScreenPoint
  ;(screen as unknown as Record<string, unknown>).getCursorScreenPoint = () => ({ x: 500, y: 500 })
  t.after(() => {
    for (const entry of popups) {
      if (!entry.destroyed) {
        entry.destroyed = true
        entry.emitter.emit('closed')
      }
    }
    if (savedGetCursor === undefined) delete (screen as unknown as Record<string, unknown>).getCursorScreenPoint
    else (screen as unknown as Record<string, unknown>).getCursorScreenPoint = savedGetCursor
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete proto[k]
      else Object.defineProperty(proto, k, { configurable: true, writable: true, value: v })
    }
  })

  syncTray(options())
  ;(lastTray() as unknown as { getBounds?: () => { x: number; y: number; width: number; height: number } }).getBounds =
    () => ({ x: 1000, y: 700, width: 24, height: 24 })
  lastTray()?.emit('right-click')
  assert.equal(popups.length, 1)
  const popup = popups[0]!

  // Popups via window.open must be denied.
  assert.equal(typeof popup.windowOpenHandler, 'function', 'tray popup must install setWindowOpenHandler')
  assert.deepEqual(popup.windowOpenHandler!({ url: 'https://evil.example/' }), { action: 'deny' })

  // Untrusted navigations and redirects must be prevented.
  for (const eventName of ['will-navigate', 'will-redirect'] as const) {
    let prevented = false
    popup.webContents.emit(eventName, { preventDefault: () => { prevented = true } }, 'https://evil.example/')
    assert.equal(prevented, true, `tray popup must block untrusted ${eventName}`)

    let filePrevented = false
    popup.webContents.emit(eventName, { preventDefault: () => { filePrevented = true } }, 'file:///C:/Windows/win.ini')
    assert.equal(filePrevented, true, `tray popup must block untrusted file ${eventName}`)
  }

  // defaultSession permission policy must restrict permissions to mainWindow's webContents, not tray.
  const appMain = readFileSync(path.resolve(process.cwd(), 'src/main/app-main.ts'), 'utf8')
  assert.match(appMain, /function isMainRendererWebContents\([\s\S]{0,400}mainWindow\.webContents\.id/)
  assert.match(appMain, /setPermissionRequestHandler\([\s\S]{0,200}isMainRendererWebContents\(/)
  assert.match(appMain, /setPermissionCheckHandler\([\s\S]{0,200}isMainRendererWebContents\(/)

  // setup/main.ts must also guard will-redirect and deny setWindowOpenHandler.
  const setupMain = readFileSync(path.resolve(process.cwd(), 'src/main/setup/main.ts'), 'utf8')
  assert.match(setupMain, /will-redirect/)
  assert.match(setupMain, /setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/)
})

test('a quit destroys the icon and stops anything from rebuilding it', () => {
  syncTray(options())
  noteQuitting()

  assert.equal(isQuitting(), true)
  assert.equal(lastTray()?.isDestroyed(), true, 'a quitting app must not leave a ghost icon')
  assert.equal(shouldHideToTray(), false, 'a quit closes for real')

  // A settings write can arrive while the app is closing; it must not put the
  // icon back beside a window that is going away.
  syncTray(options())
  assert.equal(shouldHideToTray(), false)
})
