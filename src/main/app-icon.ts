import { app, nativeImage, shell, type BrowserWindow, type NativeImage } from 'electron'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { icoPngFrame } from './ico'

/**
 * The id electron-builder stamps on the Windows shortcut (`appId` in
 * `electron-builder.yml`). The window has to claim the same one, or Windows
 * treats a dev run and an installed run as two different apps — and the
 * installed process claims it for notifications too (see
 * `registerNotificationIdentity`), because a toast is filed under the process's
 * AppUserModelID.
 *
 * The `v3` suffix is not the app version. Windows caches an AppUserModelID
 * with the name and the icon it saw the first time, and never gives them
 * back: `dev.pi.desktop` was first claimed by a dev run that still carried
 * electron.exe's icon, and `dev.pi.desktop.v2` was first registered with the
 * old pixel mark. A fresh id is the only way out.
 */
export const APP_USER_MODEL_ID = 'dev.pi.desktop.v3'

let warned = false
const resolvedFileCache = new Map<string, string | null>()
let cachedWindowIcon: { appPath: string; image: NativeImage | undefined } | undefined

function iconCandidates(name: string): string[] {
  const candidates: string[] = []
  // `process.resourcesPath` exists only inside the Electron runtime. A unit
  // harness imports this module in plain Node, where joining an undefined path
  // would throw instead of reporting "no icon".
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    // Packaged copies sit beside the asar. The shell reads the taskbar icon
    // itself, and it cannot open a file that lives inside the archive.
    candidates.push(path.join(process.resourcesPath, name))
  }
  candidates.push(path.join(app.getAppPath(), 'build', name))
  // `__dirname` exists in the bundled main process; an ESM test bundle has no
  // such binding, so the candidate is only added where it is real.
  if (typeof __dirname === 'string') {
    candidates.push(path.join(path.resolve(__dirname, '../..'), 'build', name))
  }
  return candidates
}

function firstExisting(name: string): string | undefined {
  const key = `${app.getAppPath()}\0${name}`
  if (resolvedFileCache.has(key)) return resolvedFileCache.get(key) ?? undefined
  const found = iconCandidates(name).find((file) => existsSync(file))
  const resolved = found ? path.resolve(found) : undefined
  resolvedFileCache.set(key, resolved ?? null)
  return resolved
}

/** Absolute .ico path for the Windows shell. Undefined when the file is absent. */
export function windowsIconFile(): string | undefined {
  return firstExisting('icon-geometric.ico')
}

function imageFromFile(file: string | undefined): NativeImage | undefined {
  if (!file) return undefined
  const image = nativeImage.createFromPath(file)
  return image.isEmpty() ? undefined : image
}

/** Window and Alt-Tab icon. The taskbar icon is applied separately on Windows. */
export function windowIconImage(): NativeImage | undefined {
  const appPath = app.getAppPath()
  if (cachedWindowIcon && cachedWindowIcon.appPath === appPath) {
    return cachedWindowIcon.image
  }
  const fromIco = imageFromFile(windowsIconFile())
  if (fromIco) {
    cachedWindowIcon = { appPath, image: fromIco }
    return fromIco
  }
  const fromPng = imageFromFile(firstExisting('icon-geometric.png'))
  if (fromPng) {
    cachedWindowIcon = { appPath, image: fromPng }
    return fromPng
  }
  if (!warned) {
    warned = true
    console.error('[pi-desktop] application icon missing; the taskbar keeps the Electron icon')
  }
  cachedWindowIcon = { appPath, image: undefined }
  return undefined
}

/** Tray slot. Prefer the 32px frame so the app mark is not resampled. */
export function trayIconImage(): NativeImage | undefined {
  const file = windowsIconFile()
  if (file) {
    const frame = icoPngFrame(file, process.platform === 'darwin' ? 22 : 32)
    if (frame) {
      const image = nativeImage.createFromBuffer(frame)
      if (!image.isEmpty()) return image
    }
  }
  const image = windowIconImage()
  if (!image) return undefined
  const size = process.platform === 'darwin' ? 22 : 32
  return image.resize({ width: size, height: size, quality: 'best' })
}

/**
 * Point the Windows taskbar at the app icon.
 *
 * The AppUserModelID belongs to the window, and it must not also be set on
 * the process. `app.setAppUserModelId` registers the id for the process, and
 * the shell then files that registration under the executable's own icon -
 * electron.exe's atom in a dev run. A window that reuses the registered id
 * inherits that entry and its own `appIconPath` is ignored; the taskbar
 * keeps drawing the Electron logo. A window that carries an id of its own
 * is registered from `appIconPath`, and the taskbar draws the app mark.
 *
 * The window icon is set as well, because it is what the taskbar falls back
 * to and what Alt-Tab shows.
 */
export function applyTaskbarIcon(window: BrowserWindow, existingImage?: NativeImage): void {
  const image = existingImage ?? windowIconImage()
  if (image && !window.isDestroyed()) window.setIcon(image)
  if (process.platform !== 'win32' || window.isDestroyed()) return
  const file = windowsIconFile()
  if (!file) return
  try {
    window.setAppDetails({
      appId: APP_USER_MODEL_ID,
      appIconPath: file,
      relaunchDisplayName: 'Pi Desktop'
    })
  } catch (error) {
    console.error('[pi-desktop] could not set the taskbar icon:', error)
  }
}

/** Where `src/main/setup/install.ts` writes the shortcuts, and the id they carry. */
function installedShortcuts(): string[] {
  const programs = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs')
  return [
    path.join(programs, 'Pi Desktop.lnk'),
    path.join(programs, 'Pi Desktop', 'Pi Desktop.lnk'),
    path.join(app.getPath('desktop'), 'Pi Desktop.lnk')
  ]
}

/**
 * Claim the AppUserModelID for Windows notifications.
 *
 * The process needs the id to file a toast under the app's name and mark; the
 * shell resolves that name and mark from a Start-menu shortcut carrying the
 * same id. The installer writes exactly those shortcuts, so this claims the id
 * only when one of them is found — a dev run and a portable copy (no shortcut)
 * keep Electron's default sender and the window-level taskbar workaround above
 * stays the only identity trick they need.
 */
export function registerNotificationIdentity(): void {
  if (process.platform !== 'win32' || !app.isPackaged) return
  let installed = false
  try {
    installed = installedShortcuts().some((link) => {
      try {
        return shell.readShortcutLink(link).appUserModelId === APP_USER_MODEL_ID
      } catch {
        // Missing, unreadable, or a shortcut somebody else wrote.
        return false
      }
    })
  } catch {
    // A profile without a desktop folder: leave Electron's default sender.
  }
  if (!installed) return
  app.setAppUserModelId(APP_USER_MODEL_ID)
}
