import { app, BrowserWindow, dialog, ipcMain, nativeTheme, protocol, session, shell, webContents } from 'electron'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { readdir, rm, unlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type * as pty from 'node-pty'
import {
  isSideSessionKey,
  SIDE_CHAT_DIR_NAME,
  type ModelInfo,
  type SessionRuntimeRole
} from '@shared/types'
import { modelsFromProfiles, selectableModels } from '@shared/provider-models'
import { bridgeRuntime, prebootStartupConversation, registerIpc, sendToWindow } from './ipc'
import { markBoot } from './pi/boot-timing'
import { getModelThinkingLevels } from './pi/model-catalog'
import { ProviderStore } from './providers/store'
import { WindowMessageQueue } from './desktop-notification'
import { syncApplicationMenu } from './menu'
import { MemoryService } from './memory/service'
import { AutoTitleService } from './auto-title'
import { MemoryStore } from './memory/store'
import { ScheduledTaskService } from './scheduled-tasks'
import { ScheduledTaskBridgeServer } from './scheduled-tasks-bridge'
import { cleanupStaticExtensionCache, isActiveRuntimeScratchEntry, PiRuntime } from './pi/runtime'
import { readAgentPresets } from './pi/agents'
import { fetchNpmCatalog } from './npm-catalog'
import { SessionSupervisor } from './pi/supervisor'
import { MainConversationMirror } from './pi/main-mirror'
import { SideChatBridgeServer } from './pi/side-chat-bridge'
import { BrowserBridgeServer, BrowserUseService } from './browser-use'
import { SideChatBindingService } from './side-chats'
import { RemoteAccessService } from './remote-access'
import { ImChannelService } from './channels/im-channel-service'
import { createChannelAdapter } from './channels/adapters'
import { applyTaskbarIcon, registerNotificationIdentity, windowIconImage } from './app-icon'
import { effectiveTrust } from './project-trust'
import { emulateHarnessMedia, scheduleCapture, scheduleWindowClose } from './screenshot'
import {
  didUserDataAclChange,
  needsUserDataAclSweep,
  scheduleUserDataAclSweep,
  secureUserDataDirectoryAsync,
  SettingsStore
} from './settings'
import { applyKeepAwake } from './keep-awake'
import { configureExternalSessionRoots, encodeWorkspaceDir, resolveSessionRoot, resolveSessionRoots } from './sessions'
import { TerminalManager } from './terminal'
import {
  claimSingleInstance,
  isQuitting,
  noteQuitting,
  shouldHideToTray,
  showWindow,
  syncTray
} from './tray'
import {
  fitBoundsToDisplay,
  harnessWindowSize,
  initialBounds,
  wasMaximized,
  watchWindowState,
  WINDOW_MIN_HEIGHT,
  WINDOW_MIN_WIDTH
} from './window-state'
import { isTrustedRendererNavigation, resolveRendererEntry } from './navigation-policy'
import {
  applyWebviewAttachPolicy,
  BROWSER_WEBVIEW_PARTITION,
  browserGuestShortcut,
  browserHistoryCommand,
  browserMouseDirection,
  claimBrowserHistoryNav,
  denyWebviewPopups,
  isAllowedWebviewUrl,
  mainPermissionAllowed,
  type BrowserHistoryDirection
} from './webview-policy'
import { folderKey } from './folder-key'
import {
  htmlPreviews,
  installHtmlPreviewProtocol,
  registerHtmlPreviewScheme
} from './html-preview'
import {
  APP_USER_DATA_NAME,
  isProjectlessPath,
  isolateUserDataEnvironment,
  legacyUserDataDir,
  migrateLegacyUserData,
  resolveDefaultUserDataDir
} from './user-data'
import { flushSessionTimingStoreSync } from './session-timing'

const isMac = process.platform === 'darwin'

// The address the Files viewer previews an HTML file from. Electron wants a
// privileged scheme declared before `app` is ready — later, and a frame loading
// the address is refused as an unknown scheme — so this is module work, not a
// step of `start()`.
registerHtmlPreviewScheme(protocol)

/**
 * stdout/stderr are pipes when a parent is reading them. If that parent goes
 * away — or ConPTY detaches the console when a pty exits — the next
 * `console.log` throws `EPIPE`. Electron turns that uncaught write into a
 * native "JavaScript error occurred in the main process" dialog. An error
 * listener keeps the write from becoming an exception.
 */
for (const stream of [process.stdout, process.stderr]) {
  stream?.on('error', (error: NodeJS.ErrnoException) => {
    if (error?.code === 'EPIPE') return
    setImmediate(() => {
      throw error
    })
  })
}

// The managed Edge/Chrome must see the real Windows home, not the throwaway
// one a harness points Pi at: Chrome resolves its own default profile from
// `USERPROFILE`/`HOME`, and a swapped home makes it refuse remote debugging
// ("requires a non-default data directory"). Snapshotted before the isolation
// below replaces them.
const realUserEnvironment = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  HOMEDRIVE: process.env.HOMEDRIVE,
  HOMEPATH: process.env.HOMEPATH,
  APPDATA: process.env.APPDATA,
  LOCALAPPDATA: process.env.LOCALAPPDATA
}

/**
 * The harness's snapshot of `appData`, taken before `isolateUserDataEnvironment`
 * swaps `USERPROFILE` — after which every later `app.getPath('appData')` throws
 * "Failed to get 'appData' path" on Windows (Electron resolves `appData` through
 * the swapped home and refuses the result). `undefined` on a normal launch,
 * where `getPath` keeps answering; every read goes through `appDataDir()` below
 * so a harness never trips the throw a second time.
 */
let harnessAppDataDir: string | undefined
const appDataDir = (): string | undefined => {
  if (harnessAppDataDir !== undefined) return harnessAppDataDir
  try {
    return app.getPath('appData')
  } catch {
    return undefined
  }
}

// Keep a harness run from reading or writing the user's regular app data.
// The name of the variable is the whole contract: it points the app at a
// throwaway data folder, whatever else the run is doing. It comes before the
// single-instance lock because Electron keys that lock on the data folder.
if (process.env.PI_DESKTOP_USER_DATA) {
  const userData = path.resolve(process.env.PI_DESKTOP_USER_DATA)
  app.setPath('userData', userData)
  // `getPath('appData')` resolves through `USERPROFILE` on Windows, and the
  // isolation below swaps it for the harness home — after which every later
  // `app.getPath('appData')` throws "Failed to get 'appData' path" (Electron
  // refuses the path it just derived). Snapshot it first, before the swap,
  // so the harness's own `appData` reads (the projectless-path checks below)
  // keep answering.
  harnessAppDataDir = app.getPath('appData')
  isolateUserDataEnvironment(userData)
} else {
  // Keep Pi Desktop's data folder (`<appData>/Pi Desktop`) distinct from the
  // legacy npm-name folder (`<appData>/pi-desktop`), which collides on Windows
  // with the separate `PI-Desktop` app (`net.aiuo.pi-desktop`). This must run
  // before `claimSingleInstance()` because Electron keys its single-instance
  // lock on `userData`.
  app.setName(APP_USER_DATA_NAME)
  const defaultUserData = resolveDefaultUserDataDir(app.getPath('appData'))
  if (folderKey(app.getPath('userData')) !== folderKey(defaultUserData)) {
    app.setPath('userData', defaultUserData)
  }
}

// A harness window is not the reader's foreground window. Windows can report it
// as occluded while the eval drives it, and on a CI runner there is no
// interactive desktop at all; Chromium then treats the window as hidden and
// stops animation frames (the transcript is painted per frame) and throttles
// timers. The eval then waits for state that is correct but never painted, and
// unrelated checks time out minutes after the real work passed. The switches
// only exist while the screenshot/eval harness drives the app.
if (process.env.PI_DESKTOP_SCREENSHOT) {
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
}

// One app, one window. The lock is taken before any startup work, so a second
// launch — a double-click while the first copy is still starting — exits at
// once and asks the running instance to reveal its window. The screenshot
// harness is the one exception: it has to start beside a running copy.
const primaryInstance = claimSingleInstance()

// A process that lost the lock is about to quit: securing the data folder is
// the first copy's job and the expensive checks would only delay that exit.
//
// The check runs two Windows tools — `whoami` for the SID and `icacls` for
// the folder's ACL — and it used to run synchronously here, so every launch
// paid for it on top of Electron's own start-up (measured at 226 ms for the
// two). It starts here and is awaited in `start()` before the window is
// created: the window still never appears over an unsecured folder, but the
// launch no longer waits for the tools on top of its own start-up.
const userDataAclReady = primaryInstance
  ? secureUserDataDirectoryAsync(app.getPath('userData'))
  : Promise.resolve(true)

let mainWindow: BrowserWindow | null = null
let settings: SettingsStore | null = null
let supervisor: SessionSupervisor | null = null
let terminalManager: TerminalManager | null = null
let memoryService: MemoryService | null = null
let autoTitleService: AutoTitleService | null = null
let remoteAccess: RemoteAccessService | null = null
let remoteInitialization: Promise<void> | null = null
let scheduledTaskService: ScheduledTaskService | null = null
let imChannelService: ImChannelService | null = null
let sideChatBindings: SideChatBindingService | null = null
let mainMirror: MainConversationMirror | null = null
let sideChatBridge: SideChatBridgeServer | null = null
let browserUseService: BrowserUseService | null = null
let browserBridge: BrowserBridgeServer | null = null
let scheduledTaskBridge: ScheduledTaskBridgeServer | null = null
let scheduledTaskBridgeEndpoint: { url: string; token: string } | undefined
let startupFinished = false
/** A second launch that arrived before the first window existed. */
let revealPending = false
/** Auto-reload a crashed renderer at most once per cooldown window before asking the user. */
const RENDERER_CRASH_COOLDOWN_MS = 30_000
let lastRendererCrashAt = 0
let crashDialogOpen = false
/** Windows whose renderer died while hidden (e.g. in the tray) and must reload on next reveal. */
const crashedWhileHidden = new WeakSet<BrowserWindow>()
/** Per-window loader so crash recovery re-enters the renderer entry cleanly. */
const windowReloaders = new WeakMap<BrowserWindow, () => void>()
/** Queues navigation/menu/notification IPC while a window is booting, recreated, or reloading. */
const windowDelivery = new WindowMessageQueue<BrowserWindow>()

function logRendererCrash(reason: string, exitCode: number): void {
  try {
    const logDir = app.getPath('logs')
    mkdirSync(logDir, { recursive: true })
    appendFileSync(
      path.join(logDir, 'pi-desktop.log'),
      `${new Date().toISOString()} [render-process-gone] reason=${reason} exitCode=${exitCode}\n\n`,
      'utf8'
    )
  } catch {
    /* logging must never throw */
  }
  try {
    console.error(`[pi-desktop] renderer process gone: ${reason} (exitCode=${exitCode})`)
  } catch {
    /* stderr may already be closed */
  }
}

/** Last time a webview walked history, so a side button's two events count once. */
const browserHistoryNavAt = new Map<number, number>()

function isMainRendererWebContents(contents: Electron.WebContents | null | undefined): boolean {
  if (!contents || contents.isDestroyed() || contents.getType() === 'webview') return false
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return false
  return contents.id === mainWindow.webContents.id
}

function installSessionPermissionPolicies(): void {
  // The guest partition denies everything: a page in the Browser panel never
  // gets a location, a camera or the reader's clipboard, whatever a tool opened
  // it for.
  const browserSession = session.fromPartition(BROWSER_WEBVIEW_PARTITION)
  browserSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false)
  })
  browserSession.setPermissionCheckHandler(() => false)

  // The app session answers only for the main renderer window (not the tray
  // popup or helper windows), and only for the permissions
  // `mainPermissionAllowed` names — the terminal's copy and paste, and going
  // fullscreen. Sensitive permissions are refused by default.
  session.defaultSession.setPermissionRequestHandler((requestContents, permission, callback) => {
    callback(isMainRendererWebContents(requestContents) && mainPermissionAllowed(permission))
  })
  session.defaultSession.setPermissionCheckHandler((requestContents, permission) => {
    return isMainRendererWebContents(requestContents) && mainPermissionAllowed(permission)
  })
}

function browserMousePreload(): string | undefined {
  const file = path.join(app.getAppPath(), 'out', 'preload', 'browserMouse.js')
  return existsSync(file) ? file : undefined
}

function navigateBrowserGuest(contents: Electron.WebContents, direction: BrowserHistoryDirection): boolean {
  if (contents.isDestroyed() || contents.getType() !== 'webview') return false
  const canMove = direction === 'back' ? contents.canGoBack() : contents.canGoForward()
  if (!canMove) return false
  const now = Date.now()
  const last = browserHistoryNavAt.get(contents.id) ?? Number.NEGATIVE_INFINITY
  if (!claimBrowserHistoryNav(now, last)) return false
  browserHistoryNavAt.set(contents.id, now)
  if (direction === 'back') contents.goBack()
  else contents.goForward()
  return true
}

function attachBrowserHistoryKeys(window: BrowserWindow): void {
  // The side buttons on a mouse are an app command, not a click the page
  // handles. When that command lands on this window and the browser guest is
  // the focused page, walk that guest's history.
  window.on('app-command', (event, command) => {
    const direction = browserHistoryCommand(command)
    if (!direction) return
    const focused = webContents.getFocusedWebContents()
    if (!focused || focused.isDestroyed() || focused.getType() !== 'webview') return
    if (focused.hostWebContents?.id !== window.webContents.id) return
    if (navigateBrowserGuest(focused, direction)) event.preventDefault()
  })
}

app.on('web-contents-created', (_event, contents) => {
  contents.on('will-attach-webview', (event, webPreferences, params) => {
    // Drop privileged preferences and keep the guest in the browser partition,
    // whatever the tag or page asked for.
    applyWebviewAttachPolicy(webPreferences, params)
    // Install the one script that reports mouse back/forward. The page cannot
    // see it. A build that has not emitted the script yet still opens the page;
    // only the side buttons wait for it.
    const mousePreload = browserMousePreload()
    if (mousePreload) webPreferences.preload = mousePreload
    if (!isAllowedWebviewUrl(params.src)) event.preventDefault()
  })

  if (contents.getType() !== 'webview') return
  contents.once('destroyed', () => {
    browserHistoryNavAt.delete(contents.id)
  })
  // A browser page is untrusted. Keep window.open from creating a separate
  // BrowserWindow that would not inherit this guest's navigation guards.
  denyWebviewPopups(contents)
  const guardNavigation = (event: { preventDefault(): void }, navigationUrl: string) => {
    if (!isAllowedWebviewUrl(navigationUrl)) event.preventDefault()
  }
  contents.on('will-navigate', guardNavigation)
  contents.on('will-redirect', guardNavigation)
  contents.on('before-input-event', (event, input) => {
    const action = browserGuestShortcut(input)
    if (!action) return
    const host = contents.hostWebContents
    if (!host || host.isDestroyed()) return
    const hostWindow = BrowserWindow.fromWebContents(host)
    if (!hostWindow || hostWindow.isDestroyed()) return
    event.preventDefault()
    sendToWindow(hostWindow, 'browser:shortcut', action)
  })
})

ipcMain.on('browser:mouse-history', (event, button: unknown) => {
  const direction = browserMouseDirection(button)
  if (!direction) return
  const guest = event.sender
  if (guest.getType() !== 'webview') return
  navigateBrowserGuest(guest, direction)
})

function startupTheme(): 'light' | 'dark' {
  const forcedTheme = process.env.PI_DESKTOP_THEME
  const preference =
    forcedTheme === 'light' || forcedTheme === 'dark' || forcedTheme === 'system'
      ? forcedTheme
      : settings?.get().theme ?? 'dark'
  return preference === 'system'
    ? nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
    : preference
}

async function disposeRemoteAccessAsync(): Promise<void> {
  try {
    if (remoteInitialization) await remoteInitialization.catch(() => {})
    await remoteAccess?.dispose()
  } catch (error) {
    console.error('[pi-desktop] remote access shutdown failed:', error)
  }
}

function createWindow(): BrowserWindow {
  // A measurement harness pins the viewport it measures, so the geometry checks
  // do not move with the runner's smaller desktop (see harnessWindowSize).
  const bounds = harnessWindowSize() ?? fitBoundsToDisplay(initialBounds())
  const theme = startupTheme()
  const dark = theme === 'dark'
  const icon = windowIconImage()
  // The setup entry split bundles app-main into out/main/chunks, so __dirname
  // is no longer the app root. Resolve from getAppPath() like setup/main does,
  // or the window looks for out/main/renderer/index.html and its preload never
  // loads — which leaves window.pi undefined in the renderer.
  const rendererEntryFile = path.join(app.getAppPath(), 'out', 'renderer', 'index.html')
  const rendererEntry = resolveRendererEntry(
    app.isPackaged,
    process.env.ELECTRON_RENDERER_URL,
    rendererEntryFile
  )
  const trustedRendererUrl = rendererEntry.trustedUrl
  const window = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    ...(bounds.x !== undefined && bounds.y !== undefined ? { x: bounds.x, y: bounds.y } : {}),
    minWidth: Math.min(WINDOW_MIN_WIDTH, bounds.width),
    minHeight: Math.min(WINDOW_MIN_HEIGHT, bounds.height),
    // window-state stores the content area, so width/height have to mean the
    // same thing when the window is created again. Without this the frame is
    // counted twice and the window creeps larger on every launch.
    useContentSize: true,
    show: false,
    backgroundColor: dark ? '#16181d' : '#ffffff',
    title: 'Pi Desktop',
    // Dev runs are electron.exe, whose own icon is what the taskbar shows
    // until the window carries the app mark. Packaged builds set the same
    // image so the button matches the shortcut.
    ...(icon ? { icon } : {}),
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    ...(isMac
      ? { trafficLightPosition: { x: 18, y: 12 } }
      : {
          titleBarOverlay: {
            color: dark ? '#111317' : '#f3f3f3',
            symbolColor: dark ? '#9da4b2' : '#686868',
            // Same as --titlebar-h in tokens.css: the large control step, so
            // the native controls share the app menu strip's height.
            height: 36
          }
        }),
    webPreferences: {
      preload: path.join(app.getAppPath(), 'out', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // The inspector's browser tab is a <webview>: an isolated, sandboxed view
      // of the page the reader typed. Its only preload reports mouse back and
      // forward; the page gets no bridge and no node access.
      webviewTag: true,
      spellcheck: true,
      // Same reason as the switches above: a harness run must keep painting
      // when its window is behind another app.
      backgroundThrottling: !process.env.PI_DESKTOP_SCREENSHOT,
      additionalArguments: [
        ...(process.env.PI_DESKTOP_PREFILL
          ? [`--pi-desktop-prefill=${process.env.PI_DESKTOP_PREFILL}`]
          : []),
        ...(process.env.PI_DESKTOP_OPEN_CHANGES ? ['--pi-desktop-open-changes'] : []),
        ...(process.env.PI_DESKTOP_OPEN_FILES ? ['--pi-desktop-open-files'] : []),
        ...(process.env.PI_DESKTOP_FILE_SEARCH
          ? [`--pi-desktop-file-search=${process.env.PI_DESKTOP_FILE_SEARCH}`]
          : []),
        ...(process.env.PI_DESKTOP_OPEN_FILE
          ? [`--pi-desktop-open-file=${process.env.PI_DESKTOP_OPEN_FILE}`]
          : []),
        ...(process.env.PI_DESKTOP_SEARCH
          ? [`--pi-desktop-search=${process.env.PI_DESKTOP_SEARCH}`]
          : []),
        ...(process.env.PI_DESKTOP_SESSION
          ? [`--pi-desktop-session=${process.env.PI_DESKTOP_SESSION}`]
          : []),
        ...(process.env.PI_DESKTOP_SETTINGS ? ['--pi-desktop-settings'] : []),
        ...(process.env.PI_DESKTOP_EXPORT ? ['--pi-desktop-export'] : []),
        ...(process.env.PI_DESKTOP_OPEN_TERMINAL ? ['--pi-desktop-open-terminal'] : []),
        ...(process.env.PI_DESKTOP_COMMIT ? ['--pi-desktop-commit'] : []),
        // The screenshot harness wants the renderer to expose its store, so
        // that a state that is hard to produce can be reached. A measurement
        // harness asks for the same thing, without the capture that would
        // take the app down with it.
        ...(process.env.PI_DESKTOP_SCREENSHOT || process.env.PI_DESKTOP_DEV
          ? ['--pi-desktop-dev']
          : [])
      ]
    }
  })

  applyTaskbarIcon(window, icon)

  // Windows rounds the frame to physical pixels at fractional display scaling,
  // so a requested content size can come back a pixel or two larger. Re-assert
  // the stored size before the window is shown; otherwise the rounding becomes
  // the next run's input and the window creeps bigger on every launch.
  window.setContentSize(bounds.width, bounds.height)

  let rendererStartupReady = false
  // The HTML loading screen can show the window before the app module loads.
  // Keep a fallback if that early readiness signal never arrives.
  const STARTUP_SHOW_FALLBACK_MS = 1500
  let showFallback: ReturnType<typeof setTimeout> | undefined
  const clearShowFallback = () => {
    if (showFallback === undefined) return
    clearTimeout(showFallback)
    showFallback = undefined
  }
  const startupContents = window.webContents
  const onStartupReady = (event: Electron.IpcMainEvent) => {
    if (event.sender !== startupContents || rendererStartupReady) return
    rendererStartupReady = true
    clearShowFallback()
    if (!window.isDestroyed()) {
      window.show()
      windowDelivery.markReadyAndFlush(window, sendToWindow)
    }
    // The native window can defer its first show during initial navigation.
    setImmediate(() => {
      if (!window.isDestroyed() && !window.isVisible()) window.show()
    })
  }
  ipcMain.on('app:startup-ready', onStartupReady)
  window.once('ready-to-show', () => {
    if (rendererStartupReady || window.isDestroyed()) return
    showFallback = setTimeout(() => {
      showFallback = undefined
      if (!window.isDestroyed()) window.show()
    }, STARTUP_SHOW_FALLBACK_MS)
    showFallback.unref?.()
  })

  // The size and place the user left the window in are kept for the next run.
  if (wasMaximized()) window.maximize()
  watchWindowState(window)
  // A harness that pinned the viewport also pins what the system reports about
  // motion, so a runner's power plan cannot change a computed animation name.
  emulateHarnessMedia(window)

  window.on('close', (event) => {
    // Hide only when close-to-tray is on (and the tray icon is up). A real quit
    // sets the quitting flag first, so this does not swallow the shutdown path.
    if (!shouldHideToTray()) return
    event.preventDefault()
    window.hide()
  })

  const disposeRendererTerminals = () => {
    void terminalManager?.disposeAll().catch((error: unknown) => {
      console.error('[pi-desktop] terminal cleanup failed:', error)
    })
  }

  // The window can be closed while Pi is still shutting down; drop the
  // reference so nothing tries to push events into a destroyed renderer.
  window.on('closed', () => {
    ipcMain.removeListener('app:startup-ready', onStartupReady)
    clearShowFallback()
    windowDelivery.markClosed(window)
    if (mainWindow === window) {
      mainWindow = null
      disposeRendererTerminals()
    }
  })

  const handleWindowLoadError = (error: unknown) => {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : ''
    if (code === 'ERR_ABORTED' || window.isDestroyed()) return
    console.error('[pi-desktop] window load failed:', error)
  }

  const loadRenderer = (preferredTheme = startupTheme()) => {
    if (window.isDestroyed()) return
    rendererStartupReady = false
    windowDelivery.markLoading(window)
    if (rendererEntry.developmentUrl) {
      const url = new URL(rendererEntry.developmentUrl)
      url.searchParams.set('piDesktopTheme', preferredTheme)
      void window.loadURL(url.toString()).catch(handleWindowLoadError)
    } else {
      void window.loadFile(rendererEntryFile, {
        query: { piDesktopTheme: preferredTheme }
      }).catch(handleWindowLoadError)
    }
  }
  windowReloaders.set(window, () => loadRenderer())

  // A new main document loses the previous renderer's terminal IDs and output
  // acknowledgements, even when the renderer process itself survives a reload.
  window.webContents.on('did-navigate', () => {
    if (mainWindow === window) disposeRendererTerminals()
  })
  window.webContents.on('render-process-gone', (_event, details) => {
    if (mainWindow === window) disposeRendererTerminals()
    if (details.reason === 'clean-exit') return
    logRendererCrash(details.reason, details.exitCode)
    if (window.isDestroyed() || isQuitting()) return
    // A window hidden in the tray should not silently churn or pop a modal
    // while away; mark it so the next reveal reloads cleanly.
    if (!window.isVisible()) {
      crashedWhileHidden.add(window)
      windowDelivery.markLoading(window)
      return
    }
    const now = Date.now()
    if (now - lastRendererCrashAt >= RENDERER_CRASH_COOLDOWN_MS) {
      lastRendererCrashAt = now
      crashedWhileHidden.delete(window)
      loadRenderer()
      return
    }
    if (crashDialogOpen) return
    crashDialogOpen = true
    const zh = settings?.get().language === 'zh-CN'
    const options: Electron.MessageBoxOptions = {
      type: 'error',
      title: 'Pi Desktop',
      message: zh ? '界面进程意外中止' : 'The app window crashed unexpectedly',
      detail: zh
        ? '窗口刚刚多次崩溃。你可以重新加载窗口以恢复对话，或退出应用。'
        : 'The window crashed more than once. You can reload to restore your conversations, or quit Pi Desktop.',
      buttons: zh ? ['重新加载', '退出'] : ['Reload', 'Quit'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    }
    const prompt = !window.isDestroyed()
      ? dialog.showMessageBox(window, options)
      : dialog.showMessageBox(options)
    void prompt
      .then((result) => {
        if (result.response === 1) {
          app.quit()
          return
        }
        lastRendererCrashAt = Date.now()
        if (!window.isDestroyed()) {
          crashedWhileHidden.delete(window)
          loadRenderer()
        } else if (!isQuitting()) {
          revealNow()
        }
      })
      .catch((error: unknown) => {
        console.error('[pi-desktop] crash recovery dialog failed:', error)
      })
      .finally(() => {
        crashDialogOpen = false
      })
  })

  // Surface renderer problems in the terminal during development.
  if (!app.isPackaged) {
    window.webContents.on('console-message', (event) => {
      if (event.level === 'error' || event.level === 'warning') {
        console.error(`[renderer] ${event.message} (${event.sourceId}:${event.lineNumber})`)
      }
    })
    window.webContents.on('preload-error', (_event, preloadPath, error) => {
      console.error('[renderer] preload error:', preloadPath, error)
    })

    // Allow toggling DevTools via F12 or Ctrl+Shift+I (Cmd+Option+I on macOS)
    window.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return
      const isF12 = input.key === 'F12'
      const isDevToolsCombo =
        (input.control || input.meta) &&
        (input.shift || input.alt) &&
        input.key.toLowerCase() === 'i'
      if (isF12 || isDevToolsCombo) {
        window.webContents.toggleDevTools()
        event.preventDefault()
      }
    })

    if (!process.env.PI_DESKTOP_SCREENSHOT) {
      window.webContents.openDevTools({ mode: 'detach' })
    }
  }

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url).catch((error: unknown) => {
        console.error('[pi-desktop] failed to open external URL:', error)
      })
    }
    return { action: 'deny' }
  })

  const guardNavigation = (event: { preventDefault(): void }, navigationUrl: string) => {
    if (!isTrustedRendererNavigation(navigationUrl, trustedRendererUrl)) event.preventDefault()
  }
  window.webContents.on('will-navigate', guardNavigation)
  window.webContents.on('will-redirect', guardNavigation)

  loadRenderer(theme)

  attachBrowserHistoryKeys(window)
  return window
}

/**
 * A stray exception can leave the main process in an inconsistent state. Log
 * it to the user data folder and quit through the normal shutdown path rather
 * than continuing with possibly corrupted state or showing a native dialog.
 */
process.on('uncaughtException', (error: NodeJS.ErrnoException) => {
  try {
    const logDir = app.getPath('logs')
    mkdirSync(logDir, { recursive: true })
    appendFileSync(
      path.join(logDir, 'pi-desktop.log'),
      `${new Date().toISOString()}\n${error?.stack ?? String(error)}\n\n`,
      'utf8'
    )
  } catch {
    /* logging must never throw */
  }
  try {
    console.error('[pi-desktop] uncaught exception:', error)
  } catch {
    /* stderr may already be closed */
  }
  process.exitCode = 1
  app.quit()
})

process.on('unhandledRejection', (reason: unknown) => {
  try {
    const logDir = app.getPath('logs')
    mkdirSync(logDir, { recursive: true })
    const message = reason instanceof Error ? reason.stack ?? reason.message : String(reason)
    appendFileSync(
      path.join(logDir, 'pi-desktop.log'),
      `${new Date().toISOString()} [unhandledRejection]\n${message}\n\n`,
      'utf8'
    )
  } catch {
    /* logging must never throw */
  }
  try {
    console.error('[pi-desktop] unhandled rejection:', reason)
  } catch {
    /* stderr may already be closed */
  }
  process.exitCode = 1
  app.quit()
})

function handleTerminationSignal(): void {
  app.quit()
}

process.on('SIGINT', handleTerminationSignal)
process.on('SIGTERM', handleTerminationSignal)

function revealMainWindow(): void {
  // A second launch that arrives while `start` is still building the window
  // must not create another one: the window already on its way will appear.
  // The same is true while the app is quitting — a new window there would be
  // built only to be closed again. A launch that arrives in that window of time
  // is remembered instead of dropped: a slow first start (Windows scanning a
  // freshly installed build) is exactly when the reader clicks the icon again,
  // and doing nothing there looks like the app refusing to open.
  if (isQuitting()) return
  if (!startupFinished) {
    revealPending = true
    return
  }
  revealNow()
}

function revealNow(): void {
  revealPending = false
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (!settings) return
    mainWindow = createWindow()
    applyTray()
  } else if (crashedWhileHidden.has(mainWindow)) {
    crashedWhileHidden.delete(mainWindow)
    lastRendererCrashAt = Date.now()
    windowReloaders.get(mainWindow)?.()
  }
  showWindow(mainWindow)
}

function deliverToMainWindow(
  channel: string,
  payload: unknown,
  options: { reveal?: boolean } = {}
): void {
  if (isQuitting()) return
  if (options.reveal) {
    revealMainWindow()
  } else if (startupFinished) {
    if (!mainWindow || mainWindow.isDestroyed()) {
      if (settings) {
        mainWindow = createWindow()
        applyTray()
      }
    } else if (crashedWhileHidden.has(mainWindow)) {
      crashedWhileHidden.delete(mainWindow)
      lastRendererCrashAt = Date.now()
      windowReloaders.get(mainWindow)?.()
    }
  }
  const canDeliverNow = Boolean(
    mainWindow &&
    !mainWindow.isDestroyed() &&
    !crashedWhileHidden.has(mainWindow)
  )
  windowDelivery.deliverOrQueue(mainWindow, channel, payload, canDeliverNow, sendToWindow)
}

function applyApplicationMenu(): void {
  syncApplicationMenu({
    language: settings?.get().language,
    isPackaged: app.isPackaged,
    onAction: (action) => deliverToMainWindow('app:menu-action', action, { reveal: true }),
    openExternal: (url) => {
      if (/^https?:\/\//i.test(url)) {
        void shell.openExternal(url).catch((error: unknown) => {
          console.error('[pi-desktop] failed to open external URL:', error)
        })
      }
    }
  })
}

function applyTray(): void {
  const current = settings?.get()
  syncTray({
    hideOnClose: current?.trayPersistent === true,
    language: current?.language,
    theme: startupTheme() === 'light' ? 'light' : 'dark',
    show: () => revealMainWindow(),
    openConversation: (key) => {
      // The tray click must open the app on the conversation the reader picked,
      // not on whatever was last on screen. Bring the window up first, and
      // buffer delivery until `app:startup-ready` if the window had to be
      // recreated or reloaded after a hidden crash.
      deliverToMainWindow('tray:open-conversation', { key }, { reveal: true })
    }
  })
}

let ptySpawn: typeof pty.spawn | undefined
const lazyPtySpawn: typeof pty.spawn = (file, args, options) => {
  if (!ptySpawn) {
    const req = createRequire(path.join(app.getAppPath(), 'package.json'))
    ptySpawn = (req('node-pty') as typeof pty).spawn
  }
  return ptySpawn(file, args, options)
}

async function cleanupOrphanedScratchFiles(): Promise<void> {
  try {
    const userData = app.getPath('userData')
    const entries = await readdir(userData, { withFileTypes: true })
    for (const entry of entries) {
      const name = entry.name
      if (isActiveRuntimeScratchEntry(name)) continue
      if (entry.isDirectory() && name.startsWith('pi-desktop-ext-')) {
        await rm(path.join(userData, name), { recursive: true, force: true }).catch(() => {})
        continue
      }
      if (!entry.isFile()) continue
      // Covers pi-desktop-permissions-*.mjs, pi-desktop-task-modes-*.mjs,
      // pi-desktop-side-chat-*.mjs, pi-desktop-subagent-*.mjs, pi-desktop-swarm-*.mjs
      const isMjsScratch =
        (name.startsWith('pi-desktop-') || name.startsWith('pi-desktop-side-chat-')) &&
        name.endsWith('.mjs')
      const isMdScratch = name.startsWith('pi-desktop-instructions-') && name.endsWith('.md')
      if (isMjsScratch || isMdScratch) {
        await unlink(path.join(userData, name)).catch(() => {})
      }
    }
  } catch (error) {
    console.error('[pi-desktop] scratch file cleanup warning:', error)
  }
}

interface CoreServices {
  settingsStore: SettingsStore
  supervisor: SessionSupervisor
  memoryService: MemoryService
  autoTitleService: AutoTitleService
  scheduledTaskService: ScheduledTaskService
  sideChatBindings: SideChatBindingService
  mainMirror: MainConversationMirror
  sideChatBridge: SideChatBridgeServer
  browserUseService: BrowserUseService
  standbyStarted: boolean
}

/**
 * Initialize non-UI core services and start the standby Pi runtime as soon as
 * `userDataAclReady` resolves, without waiting for Electron's `app.whenReady()`
 * UI/GPU initialization. That gives the standby child process an extra ~150 ms
 * head start before Chromium creates the window and loads the renderer.
 */
async function initCoreServicesAndStandby(): Promise<CoreServices | null> {
  if (!(await userDataAclReady)) return null
  markBoot('main-acl-ready')
  const legacyDir = legacyUserDataDir(app.getPath('userData'), appDataDir())
  if (legacyDir) {
    const migration = await migrateLegacyUserData({
      userData: app.getPath('userData'),
      legacyDir
    })
    if (migration.failed.length > 0) {
      console.error('[pi-desktop] legacy userData migration warnings:', migration.failed)
    }
  }
  const settingsStore = new SettingsStore()
  settings = settingsStore
  configureExternalSessionRoots(() => {
    const current = settingsStore.get()
    return [current.externalChatFolder ?? '', ...(current.externalChatFolderHistory ?? [])]
  })

  // Browser Use outlives a conversation: one managed browser per app, one
  // loopback bridge every Pi process reaches through its environment. A bind
  // failure is not a startup failure — the capability simply reports it when a
  // tool call arrives.
  const browserUse = new BrowserUseService({
    getSettings: () => ({
      engine: settingsStore.get().browserUseEngine,
      visible: settingsStore.get().browserUseVisible === true
    }),
    getEnabled: () => settingsStore.get().browserUse === true,
    userDataDir: app.getPath('userData'),
    // The in-app target: ask the window to show its Browser page. `mainWindow`
    // is assigned before any tool can call this; the callback reads it live.
    openPanel: (url) =>
      sendToWindow(mainWindow, 'browser:open-panel', { url: url || 'about:blank' }),
    // Every action reaches the panel as it finishes, so the page on screen can
    // say where the agent just worked. `mainWindow` is read live, like above.
    onActivity: (activity) => sendToWindow(mainWindow, 'browser:activity', activity),
    environment: () => {
      const environment = { ...process.env }
      for (const [key, value] of Object.entries(realUserEnvironment)) {
        if (value === undefined) delete environment[key]
        else environment[key] = value
      }
      return environment
    }
  })
  browserUseService = browserUse
  browserBridge = new BrowserBridgeServer(browserUse)
  const browserBridgeRef: { endpoint?: { url: string; token: string } } = {}
  // Start binding the browser loopback bridge immediately so it runs in
  // parallel with setting up the supervisor, memory, and scheduled-task store.
  const browserBridgeReady = browserBridge.start().catch((error: unknown) => {
    console.error('[pi-desktop] browser bridge failed to start:', error)
    return undefined
  })

  // Development helper: open a folder that was passed in on the command line.
  const forcedWorkspace = process.env.PI_DESKTOP_WORKSPACE
  const initialSettings = settingsStore.get()
  if (forcedWorkspace) {
    const workspaces = initialSettings.workspaces
    const existing = workspaces.find((item) => item.path === forcedWorkspace)
    if (!existing || initialSettings.activeWorkspaceId !== existing.id) {
      const workspace = existing ?? {
        // The whole path has to go into the hash: sibling folders share a long
        // prefix and a truncated one would give them the same id.
        id: `env-${createHash('sha256').update(forcedWorkspace).digest('hex').slice(0, 12)}`,
        path: forcedWorkspace,
        name: path.basename(forcedWorkspace) || forcedWorkspace,
        lastOpenedAt: Date.now()
      }
      settingsStore.addWorkspace(workspace)
    }
  }

  const runtimeOptions = {
    getCustomPiPath: () => settingsStore.get().piPath,
    getTrustProject: (cwd?: string) => effectiveTrust(settingsStore.get(), cwd),
    getSessionRoots: () => resolveSessionRoots(settingsStore.get().externalChatFolder),
    getSessionDir: (cwd: string, options?: { role?: SessionRuntimeRole }) => {
      const isProjectless = isProjectlessPath(cwd, app.getPath('userData'), appDataDir())
      const externalRoot = settingsStore.get().externalChatFolder?.trim()
      if (options?.role === 'side') {
        const baseRoot =
          isProjectless && externalRoot
            ? path.resolve(externalRoot)
            : resolveSessionRoot()
        return path.join(baseRoot, SIDE_CHAT_DIR_NAME, encodeWorkspaceDir(cwd))
      }
      if (!isProjectless) return undefined
      return externalRoot || undefined
    },
    registerSideChatBridge: async (
      sideOwnerId: string,
      parentSessionKey: string | undefined,
      cwd: string
    ) => {
      if (!sideChatBridge) {
        return { bridgeUrl: 'http://127.0.0.1:0', bridgeToken: '', revoke: () => {} }
      }
      return sideChatBridge.registerRuntime(sideOwnerId, parentSessionKey, cwd)
    },
    getPermissionMode: () => settingsStore.get().permissionMode ?? 'ask',
    getComputerUse: () => settingsStore.get().computerUse === true,
    getBrowserUse: () => settingsStore.get().browserUse === true,
    getSkillContext: () => (settingsStore.get().skillContext === 'all' ? 'all' : 'on-demand'),
    getBrowserBridge: () => browserBridgeRef.endpoint,
    // The scheduled-task bridge is created once the service exists, which is
    // after this options object; the closure reads the endpoint when a process
    // starts, and the window (the only thing that starts one) is created after.
    getScheduleBridge: () => scheduledTaskBridgeEndpoint,
    getImageOutputDir: () => settingsStore.get().imageOutputDir ?? '',
    // Read when a process is built, and only applied to a session Pi has never
    // written — a conversation already under way keeps the mode it stored.
    getDefaultPlanMode: () => settingsStore.get().defaultPlanMode === true,
    // An empty field follows the conversation, so it is passed as undefined
    // rather than as a model id; the generator still rejects a bad shape.
    getSubagentModel: () => {
      const current = settingsStore.get()
      const model = current.subagentModel?.trim() ?? ''
      const provider = current.subagentProvider?.trim() ?? ''
      // `model` and `provider` are kept the same way here as for the conversation's
      // own model: a stored id may be bare, with its provider beside it.
      const spec = model.includes('/') || !provider ? model : `${provider}/${model}`
      const thinking = current.subagentThinking?.trim()
      return { model: spec || undefined, thinking: thinking || undefined }
    },
    // Named agent presets: the project directory is only read while that
    // project's trust choice (or the Settings default it inherits) is on, the
    // same gate `.pi/mcp.json` passes through.
    getAgentPresets: (cwd: string) => readAgentPresets(cwd, effectiveTrust(settingsStore.get(), cwd))
  }
  const sup = new SessionSupervisor(
    () => new PiRuntime(runtimeOptions),
    path.join(app.getPath('userData'), 'cwd-gate')
  )
  supervisor = sup
  const memoryStore = new MemoryStore(path.join(app.getPath('userData'), 'memories'))
  const mem = new MemoryService(memoryStore, () => settingsStore.get())
  memoryService = mem
  mem.attach(sup)
  mem.startupScan()

  const scheduledTasks = new ScheduledTaskService({
    userData: app.getPath('userData'),
    settings: settingsStore,
    supervisor: sup,
    customInstructions: (cwd) => {
      const user = settingsStore.get().customInstructions?.trim()
      const memory = mem.promptFor(cwd).trim()
      return [user, memory].filter(Boolean).join('\n\n---\n\n') || undefined
    }
  })
  scheduledTaskService = scheduledTasks
  // The conversation's `desktop_schedule` tool creates a task through this
  // loopback door. A bind failure is not a startup failure: the tool reports
  // the capability as unavailable when it is called. Start both loopback
  // bridges together so the standby Pi can launch immediately.
  scheduledTaskBridge = new ScheduledTaskBridgeServer({
    service: scheduledTasks,
    settings: settingsStore
  })
  // `browserBridgeReady` is already in flight above, so awaiting
  // `scheduledTaskBridge.start()` here still runs both loopback binds in
  // parallel before standby pre-boot launches.
  scheduledTaskBridgeEndpoint = await scheduledTaskBridge.start().catch((error: unknown) => {
    console.error('[pi-desktop] scheduled task bridge failed to start:', error)
    return undefined
  })
  browserBridgeRef.endpoint = await browserBridgeReady
  markBoot('main-bridges-ready')

  // Kick off the standby Pi runtime before initializing side-chat bindings or
  // auto-title listeners, so Pi begins spawning on another core while the
  // remaining main-process services finish initializing.
  const standbyStarted = await prebootStartupConversation({
    settings: settingsStore,
    supervisor: sup,
    memory: mem
  }).catch((error: unknown) => {
    console.error('[pi-desktop] startup standby preboot warning:', error)
    return false
  })

  const getSideSessionRoots = () => resolveSessionRoots(settingsStore.get().externalChatFolder)
  const sideBindings = new SideChatBindingService({
    userData: app.getPath('userData'),
    supervisor: sup,
    getSessionRoots: getSideSessionRoots
  })
  sideChatBindings = sideBindings
  const mirror = new MainConversationMirror({
    supervisor: sup,
    getSessionRoots: getSideSessionRoots
  })
  mainMirror = mirror
  const sideBridge = new SideChatBridgeServer({
    mirror,
    bindings: sideBindings,
    supervisor: sup,
    getSessionRoots: getSideSessionRoots
  })
  sideChatBridge = sideBridge
  // A second listener on the same stream, deliberately not part of MemoryService:
  // a title is wanted for every new conversation, while memory skips the ones that
  // used MCP or a subagent. One service's rules must not edit the other's.
  const autoTitle = new AutoTitleService(() => settingsStore.get())
  autoTitleService = autoTitle
  autoTitle.attach(sup)

  return {
    settingsStore,
    supervisor: sup,
    memoryService: mem,
    autoTitleService: autoTitle,
    scheduledTaskService: scheduledTasks,
    sideChatBindings: sideBindings,
    mainMirror: mirror,
    sideChatBridge: sideBridge,
    browserUseService: browserUse,
    standbyStarted
  }
}

const coreServicesReady: Promise<CoreServices | null> = primaryInstance
  ? initCoreServicesAndStandby()
  : Promise.resolve(null)
// Prevent an early unhandledRejection before `app.whenReady()` attaches `start()`;
// `start()` still awaits `coreServicesReady` and handles any startup failure.
coreServicesReady.catch(() => {})

async function start(): Promise<void> {
  markBoot('main-start')
  // A toast is filed under the process's AppUserModelID. The installer's
  // shortcuts carry one; claiming it here is what labels a notification
  // "Pi Desktop" instead of Electron's default "electron.app.Pi Desktop".
  registerNotificationIdentity()
  installSessionPermissionPolicies()
  // The Files viewer's HTML preview is a document of the app's own scheme: the
  // app session answers for it, and nothing else does.
  installHtmlPreviewProtocol(htmlPreviews, session.defaultSession.protocol)
  void cleanupOrphanedScratchFiles()
  // The private data folder is restricted before anything is read from it.
  // A folder that cannot be restricted is a folder this app must not use.
  const core = await coreServicesReady
  if (!core) {
    const message = 'Pi Desktop could not restrict access to its private app data directory and will exit to protect saved data.'
    console.error(`[pi-desktop] ${message}`)
    dialog.showErrorBox('Pi Desktop could not start', message)
    process.exit(1)
  }
  const {
    settingsStore,
    supervisor: sup,
    memoryService: mem,
    scheduledTaskService: scheduledTasks,
    sideChatBindings: sideBindings,
    mainMirror: mirror,
    sideChatBridge: sideBridge,
    browserUseService: browserUse,
    standbyStarted
  } = core
  // The switch is a preference of the running app, so a launch restores it
  // before the window is up; the IPC handler applies later changes.
  applyKeepAwake(settingsStore.get().keepAwake === true)

  // Let the standby child process finish `spawn()` before synchronous window
  // creation blocks the main thread, so Pi boots out-of-process in parallel.
  if (standbyStarted) {
    await sup.waitUntilStandbySpawned(150)
  }

  terminalManager = new TerminalManager(
    (channel, payload) => sendToWindow(mainWindow, channel, payload),
    lazyPtySpawn
  )
  const remoteProviderStore = new ProviderStore(
    process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent')
  )
  remoteAccess = new RemoteAccessService({
    userData: app.getPath('userData'),
    uiDirectory: path.join(app.getAppPath(), 'out', 'remote'),
    version: app.getVersion(),
    settings: settingsStore,
    supervisor: sup,
    listModels: async () => {
      const profiles = await remoteProviderStore.listAsync().catch(() => [])
      const catalogModels = modelsFromProfiles(profiles)
      const disabledSpecs = profiles
        .filter((profile) => !profile.external)
        .flatMap((profile) =>
          profile.models
            .filter((model) => model.enabled === false)
            .map((model) => `${profile.id}/${model.id}`)
        )
      let runtimeModels: ModelInfo[] = []
      for (const key of sup.runningKeys()) {
        if (isSideSessionKey(key) || sup.sessionInfo(key)?.role === 'side') continue
        try {
          const data = await sup.request<{ models?: ModelInfo[] }>(
            key,
            'get_available_models',
            {},
            2_500,
            { sourceAction: 'remote-models', uiSessionId: key }
          )
          if (Array.isArray(data?.models) && data.models.length > 0) {
            runtimeModels = data.models
            break
          }
        } catch {
          // Try the next live runtime or fall back to models.json.
        }
      }
      const merged = selectableModels(runtimeModels, catalogModels, disabledSpecs)
      return Promise.all(
        merged.map(async (model) => {
          const levels = await getModelThinkingLevels(model.provider, model.id).catch(() => [])
          return {
            provider: model.provider,
            id: model.id,
            name: model.name,
            reasoning: model.reasoning === true,
            thinkingLevels: levels
          }
        })
      )
    },
    customInstructions: (cwd) => {
      const user = settingsStore.get().customInstructions?.trim()
      const memory = mem.promptFor(cwd).trim()
      return [user, memory].filter(Boolean).join('\n\n---\n\n') || undefined
    }
  })
  // Network binding can wait on OS setup; let the window paint while the
  // service initializes, and gate remote IPC on this promise below.
  const remoteReady = remoteAccess.initialize().then(() => undefined).catch((error: unknown) => {
    console.error('[pi-desktop] remote access initialization failed:', error)
  })
  remoteInitialization = remoteReady

  imChannelService = new ImChannelService({
    userData: app.getPath('userData'),
    settings: settingsStore,
    supervisor: sup,
    customInstructions: (cwd) => {
      const user = settingsStore.get().customInstructions?.trim()
      const memory = mem.promptFor(cwd).trim()
      return [user, memory].filter(Boolean).join('\n\n---\n\n') || undefined
    },
    createAdapter: createChannelAdapter
  })
  // Feishu's long connection and the WeChat listener reach the network; do
  // not let a slow connect gate the window's own startup work.
  void imChannelService.initialize().catch((error: unknown) => {
    console.error('[pi-desktop] im channel initialization failed:', error)
  })

  const context = {
    supervisor: sup,
    settings: settingsStore,
    getWindow: () => mainWindow,
    terminals: terminalManager,
    memory: mem,
    remote: remoteAccess,
    remoteReady,
    scheduledTasks,
    imChannels: imChannelService,
    sideChatBindings: sideBindings,
    mainMirror: mirror,
    sideChatBridge: sideBridge,
    browserUse,
    syncTray: () => applyTray(),
    syncMenu: () => applyApplicationMenu(),
    revealWindow: () => revealMainWindow(),
    deliverToWindow: (channel: string, payload: unknown, options?: { reveal?: boolean }) =>
      deliverToMainWindow(channel, payload, options)
  }
  registerIpc(context)
  bridgeRuntime(context)
  markBoot('main-before-window')

  mainWindow = createWindow()
  applyApplicationMenu()
  applyTray()
  markBoot('main-after-window')
  // The child ACL pass is a migration, not a launch step: it touches tens of
  // thousands of cached files, so it waits until the window is up. Check the
  // completion marker as well as `didUserDataAclChange()` so a launch that quit
  // before the delay or failed mid-sweep retries automatically (one marker read,
  // zero process spawns once secured).
  const userDataDir = app.getPath('userData')
  if (didUserDataAclChange() || needsUserDataAclSweep(userDataDir)) {
    scheduleUserDataAclSweep(userDataDir)
  }

  scheduleCapture({ window: mainWindow, supervisor: sup })
  scheduleWindowClose({ window: mainWindow })

  // Warm the catalog index while the window settles: the desk page asks for
  // its first page, and the npm-derived index is read once for every query
  // rather than one server-rendered page per click. Harness runs stay offline
  // so their captures are deterministic.
  if (!process.env.PI_DESKTOP_SCREENSHOT) {
    const warmup = setTimeout(() => void fetchNpmCatalog().catch(() => {}), 5000)
    warmup.unref?.()
  }

  app.on('activate', () => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      revealNow()
      return
    }
    // The timing store's hidden `file://` reader is a window too: a dock
    // activation while it exists must still bring the main window back.
    if (BrowserWindow.getAllWindows().every((window) => !window.isVisible())) {
      mainWindow = createWindow()
      applyTray()
    }
  })
  startupFinished = true
  // A launch that arrived while this one was still starting asked for the
  // window; it is up now, so honour it instead of leaving it behind other
  // windows.
  if (revealPending) revealNow()
}

if (primaryInstance) {
  // Registered for the life of the process, so turning the tray on later still
  // focuses this window when a second launch asks for the lock.
  app.on('second-instance', () => revealMainWindow())
  void app.whenReady().then(start).catch((error: unknown) => {
    console.error('[pi-desktop] startup failed:', error)
    process.exitCode = 1
    app.quit()
  })
}

app.on('window-all-closed', () => {
  // The keep-alive flag is a development aid for the window-close test.
  if (!isMac && process.env.PI_DESKTOP_KEEP_ALIVE !== '1') app.quit()
})

let quitAfterTimingFlush = false
app.on('will-quit', (event) => {
  // The renderer hands its last mirrored batch over on `pagehide`, which fires
  // while the windows close — after `before-quit` has already flushed. Whether
  // that IPC is dispatched before this event is not guaranteed, so give it one
  // short turn, flush again, then leave.
  flushSessionTimingStoreSync()
  if (quitAfterTimingFlush) return
  quitAfterTimingFlush = true
  event.preventDefault()
  setTimeout(() => {
    flushSessionTimingStoreSync()
    app.quit()
  }, 50)
})

let shutdownComplete = false
let shuttingDown = false
app.on('before-quit', (event) => {
  // Set before any window closes, so the close handler does not hide a quit.
  noteQuitting()
  // The shared session-timing store holds the union of every renderer
  // origin's samples; write the debounced tail before the process goes away.
  flushSessionTimingStoreSync()
  // The open-conversation hint is written behind a quiet period: a normal exit
  // must not lose the reader's last switch.
  settings?.flushLastSession()
  if (shutdownComplete) return

  const hasAsyncShutdown = Boolean(
    supervisor ||
    terminalManager ||
    remoteAccess ||
    remoteInitialization ||
    imChannelService ||
    browserBridge ||
    scheduledTaskBridge ||
    sideChatBridge ||
    browserUseService ||
    scheduledTaskService
  )
  if (!hasAsyncShutdown) {
    if (!shuttingDown) {
      shuttingDown = true
      windowDelivery.clear()
      memoryService?.dispose()
      autoTitleService?.dispose()
      sideChatBindings?.dispose()
      mainMirror?.dispose()
    }
    shutdownComplete = true
    return
  }

  event.preventDefault()
  if (shuttingDown) return
  shuttingDown = true

  windowDelivery.clear()
  memoryService?.dispose()
  autoTitleService?.dispose()
  scheduledTaskService?.stopScheduling()
  sideChatBindings?.dispose()
  mainMirror?.dispose()
  browserUseService?.dispose()

  // Leave time for active Pi runs and subagents to process cancellation before
  // the process-tree kill fallback.
  const watchdog = setTimeout(() => {
    console.error('[pi-desktop] shutdown watchdog timed out after 20s; forcing exit')
    shutdownComplete = true
    scheduledTaskService?.dispose()
    app.quit()
    setTimeout(() => process.exit(process.exitCode ?? 0), 1000).unref()
  }, 20_000)
  watchdog.unref()

  void Promise.allSettled([
    supervisor?.stop(),
    terminalManager?.disposeAll(),
    disposeRemoteAccessAsync(),
    imChannelService?.dispose(),
    browserBridge?.dispose(),
    scheduledTaskBridge?.dispose(),
    sideChatBridge?.dispose(),
    browserUseService?.stop()
  ]).then((results) => {
    for (const result of results) {
      if (result.status === 'rejected') console.error('[pi-desktop] shutdown failed:', result.reason)
    }
  }).finally(async () => {
    await Promise.allSettled([cleanupStaticExtensionCache(), scheduledTaskService?.finishShutdown()])
    clearTimeout(watchdog)
    shutdownComplete = true
    app.quit()
  })
})

// Quit only after the shutdown listeners exist. A second launch loses the
// lock before `ready`, and `app.quit()` at that point still emits `before-quit`.
if (!primaryInstance) app.quit()
