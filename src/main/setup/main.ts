import { app, BrowserWindow, dialog, ipcMain, nativeTheme } from 'electron'
import { existsSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { SetupInfo, SetupLocale, SetupProgress, SetupResult } from '@shared/setup'
import { parseSetupArgs } from './args'
import { isInstalledFolder } from './installed-folder'
import {
  defaultInstallDir,
  existingInstallDir,
  installApp,
  installTargetFor,
  launchInstalled,
  readInstalledVersion,
  resolveSetupLocale,
  revealFolder,
  uninstallApp,
  validateTarget
} from './install'

const parsed = parseSetupArgs(process.argv.slice(1))
const { silent, uninstall: uninstallMode, updated, forceRun, installDir: installDirArg } = parsed

const LIGHT_BG = '#F5F2EB'
const DARK_BG = '#131418'

// The setup process shares an executable name with the installed app. Give it
// its own scratch data directory so its cache never fights the running app's.
app.setPath('userData', path.join(os.tmpdir(), 'pi-desktop-setup'))

let window: BrowserWindow | null = null
let installing = false

function windowBackgroundColor(): string {
  return nativeTheme.shouldUseDarkColors ? DARK_BG : LIGHT_BG
}

function setupIcon(): string | undefined {
  const candidates = [
    path.join(process.resourcesPath, 'icon-geometric.ico'),
    path.join(app.getAppPath(), 'build', 'icon-geometric.ico')
  ]
  return candidates.find((candidate) => existsSync(candidate))
}

async function targetForMode(): Promise<string> {
  if (uninstallMode) {
    return path.dirname(process.execPath)
  }
  return installDirArg || (await existingInstallDir()) || defaultInstallDir()
}

async function logSilentFailure(error: unknown): Promise<void> {
  try {
    const file = path.join(os.tmpdir(), 'pi-desktop-setup-error.log')
    await appendFile(
      file,
      `[${new Date().toISOString()}] ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
      'utf8'
    )
  } catch {
    /* nothing else can be done in a silent run */
  }
}

function currentLocale(): SetupLocale {
  return resolveSetupLocale(process.env.PI_SETUP_LOCALE || app.getLocale())
}

function setupText(locale: SetupLocale, zh: string, en: string): string {
  return locale === 'en' ? en : zh
}

async function runSilent(): Promise<void> {
  const locale = currentLocale()
  try {
    const target = await targetForMode()
    if (uninstallMode) {
      await uninstallApp(target, false, locale)
      app.exit(0)
      return
    }
    await installApp({
      targetDir: updated || forceRun ? target : installTargetFor(target),
      launchAfterInstall: false,
      locale
    })
    if (forceRun || updated) await launchInstalled(target, updated ? ['--updated'] : [], locale)
    app.exit(0)
  } catch (error) {
    await logSilentFailure(error)
    // An update that fails must not leave the reader with no app at all. The
    // install copies into a staging folder and swaps only after verifying every
    // file, so a failure here means the previous copy is still exactly as it
    // was: start it again instead of exiting into nothing. The reason stays in
    // the log for the next report.
    try {
      const fallback = installDirArg || (await existingInstallDir())
      if (!uninstallMode && fallback && isInstalledFolder(fallback) && existsSync(path.join(fallback, 'Pi Desktop.exe'))) {
        await launchInstalled(fallback, [], locale)
      }
    } catch {
      /* nothing else can be done in a silent run */
    }
    app.exit(1)
  }
}

function sendProgress(progress: SetupProgress): void {
  if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return
  window.webContents.send('setup:progress', progress)
}

function createWindow(): void {
  const forcedTheme = process.env.PI_SETUP_THEME
  nativeTheme.themeSource =
    forcedTheme === 'dark' || forcedTheme === 'light' ? forcedTheme : 'system'

  window = new BrowserWindow({
    width: 660,
    height: 460,
    frame: false,
    roundedCorners: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    backgroundColor: windowBackgroundColor(),
    icon: setupIcon(),
    webPreferences: {
      // The setup code is bundled into a shared chunk, so __dirname is not the
      // app root. Resolve from the packaged/dev root instead.
      preload: path.join(app.getAppPath(), 'out', 'preload', 'setup.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  const syncThemeBackground = (): void => {
    if (!window || window.isDestroyed()) return
    window.setBackgroundColor(windowBackgroundColor())
  }
  nativeTheme.on('updated', syncThemeBackground)

  window.setMenu(null)
  window.once('ready-to-show', () => {
    if (!window || window.isDestroyed()) return
    window.show()
    window.focus()
  })
  window.on('closed', () => {
    nativeTheme.removeListener('updated', syncThemeBackground)
    window = null
    app.quit()
  })
  window.on('close', (event) => {
    if (installing) event.preventDefault()
  })
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.webContents.on('will-redirect', (event) => event.preventDefault())
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  void window.loadFile(path.join(app.getAppPath(), 'setup', 'index.html'))
}

function registerIpc(): void {
  ipcMain.handle('setup:info', async (): Promise<SetupInfo> => {
    const targetDir = await targetForMode()
    const existing = existsSync(path.join(targetDir, 'Pi Desktop.exe'))
    return {
      mode: uninstallMode ? 'uninstall' : 'install',
      locale: currentLocale(),
      version: app.getVersion(),
      targetDir,
      existing,
      installedVersion: existing ? readInstalledVersion(targetDir) : null
    }
  })

  ipcMain.handle('setup:browse', async (): Promise<string | null> => {
    const locale = currentLocale()
    const options: Electron.OpenDialogOptions = {
      title: setupText(locale, '选择安装位置', 'Choose install location'),
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: await targetForMode()
    }
    const result = window && !window.isDestroyed()
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : result.filePaths[0] ?? null
  })

  ipcMain.handle('setup:install', async (_event, targetDir: string, launchAfterInstall: boolean): Promise<SetupResult> => {
    const locale = currentLocale()
    if (installing) {
      return { success: false, error: setupText(locale, '安装正在进行中。', 'Installation is already in progress.') }
    }
    if (typeof targetDir !== 'string' || !targetDir.trim()) {
      return { success: false, error: setupText(locale, '请选择安装位置。', 'Please choose an install folder.') }
    }
    const target = installTargetFor(targetDir)
    const problem = validateTarget(target, locale)
    if (problem) return { success: false, error: problem }
    installing = true
    try {
      // Launching happens once when the user confirms Finish so the finish-page
      // toggle is respected and the app is never started twice.
      await installApp({
        targetDir: target,
        launchAfterInstall: Boolean(launchAfterInstall),
        locale,
        onProgress: sendProgress
      })
      return { success: true, targetDir: target }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      installing = false
    }
  })

  ipcMain.handle('setup:uninstall', async (_event, removeUserData: boolean): Promise<SetupResult> => {
    const locale = currentLocale()
    if (!uninstallMode) {
      return { success: false, error: setupText(locale, '请从卸载程序启动。', 'Start the uninstaller to remove Pi Desktop.') }
    }
    if (installing) {
      return { success: false, error: setupText(locale, '卸载正在进行中。', 'Uninstallation is already in progress.') }
    }
    installing = true
    try {
      const target = await targetForMode()
      await uninstallApp(target, Boolean(removeUserData), locale)
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      installing = false
    }
  })

  ipcMain.handle('setup:launch', async (_event, targetDir: string): Promise<SetupResult> => {
    const locale = currentLocale()
    if (typeof targetDir !== 'string' || !targetDir.trim()) {
      return { success: false, error: setupText(locale, '安装位置无效。', 'Invalid install folder.') }
    }
    try {
      await launchInstalled(targetDir, [], locale)
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle('setup:reveal', async (_event, targetDir: string): Promise<void> => {
    if (typeof targetDir === 'string' && targetDir.trim()) await revealFolder(targetDir)
  })

  ipcMain.on('setup:minimize', () => {
    if (window && !window.isDestroyed()) window.minimize()
  })
  ipcMain.on('setup:close', () => {
    if (!installing && window && !window.isDestroyed()) window.close()
  })
}

app.whenReady().then(async () => {
  app.setAppUserModelId('dev.pi.desktop.v3')
  if (silent) {
    await runSilent()
    return
  }
  registerIpc()
  createWindow()
})

app.on('window-all-closed', () => {
  app.quit()
})
