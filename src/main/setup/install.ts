import { app, shell } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs'
import { copyFile, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { SetupLocale, SetupProgress } from '@shared/setup'
import { properLockfile } from '../proper-lockfile'
import { APP_USER_DATA_NAME } from '../user-data'
import { cleanAppEnv } from './args'
import { APP_EXE, isInstalledFolder, MARKER, readMarker, type Marker } from './installed-folder'
import { removeTree, statPayloadFile, verifyPayload, type SourceEntry } from './payload'

/** Map an OS locale tag to the installer's supported languages (`zh*` -> zh-CN, else en). */
export function resolveSetupLocale(raw?: string | null): SetupLocale {
  return typeof raw === 'string' && /^zh(?:\b|[-_])/i.test(raw.trim()) ? 'zh-CN' : 'en'
}

function setupText(locale: SetupLocale, zh: string, en: string): string {
  return locale === 'en' ? en : zh
}

/**
 * Spawn a detached child process and await `'spawn'` / `'error'` so a missing
 * or policy-blocked executable rejects cleanly instead of crashing the setup
 * main process with an unhandled EventEmitter `'error'`.
 */
function spawnDetached(
  file: string,
  args: string[],
  options: Parameters<typeof spawn>[2]
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(file, args, options)
    } catch (error) {
      reject(error)
      return
    }
    child.on('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
    child.once('spawn', () => {
      if (settled) return
      settled = true
      child.unref()
      resolve()
    })
  })
}

const execFileAsync = promisify(execFile)

const SHORTCUT = 'Pi Desktop.lnk'
const REGISTRY_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\PiDesktop'
const LEGACY_KEYS = [
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\8cddbf46-9994-5396-9c61-1e6d6be69598'
]
const RETRY_DELAYS = 40
const RETRY_INTERVAL = 750

/**
 * An asar archive is one file, but the install process runs inside Electron,
 * whose patched `fs` reports it as a directory and lists the archive's
 * contents. Descending into it makes the copy try to read virtual entries and
 * fail with `ENOENT, not found in …app.asar`, which aborted every silent update
 * after the old app had already quit. The archive is copied as one opaque file.
 */
const ASAR_ARCHIVE = /\.asar$/i

const INSTALL_UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i

export interface InstallOptions {
  targetDir: string
  launchAfterInstall: boolean
  locale?: SetupLocale
  onProgress?: (progress: SetupProgress) => void
}

export function sourceRoot(): string {
  // A harness or a dry run can point the installer at a staged payload.
  return process.env.PI_SETUP_SOURCE ?? path.dirname(process.execPath)
}

export function defaultInstallDir(): string {
  return path.join(process.env.LOCALAPPDATA ?? app.getPath('home'), 'Programs', 'Pi Desktop')
}

/**
 * Every chosen folder receives a Pi Desktop subfolder, so picking a drive or a
 * general programs folder never scatters the app files into it. A path that
 * already names the app folder is left alone.
 */
export function installTargetFor(choice: string): string {
  const resolved = path.resolve(choice)
  return path.basename(resolved).toLowerCase() === 'pi desktop'
    ? resolved
    : path.join(resolved, 'Pi Desktop')
}

/** Where the previous copy lives, so an update does not ask again. */
export async function existingInstallDir(): Promise<string | null> {
  const candidates = [defaultInstallDir()]
  for (const directory of candidates) {
    if (isInstalledFolder(directory)) return directory
  }
  try {
    const { stdout } = await execFileAsync('reg.exe', ['query', REGISTRY_KEY])
    const match = stdout.match(/InstallLocation\s+REG_SZ\s+(.+)/i)
    if (match?.[1]?.trim()) return match[1].trim()
  } catch {
    /* no registry entry */
  }
  for (const key of LEGACY_KEYS) {
    try {
      const { stdout } = await execFileAsync('reg.exe', ['query', key])
      const match = stdout.match(/UninstallString\s+REG_SZ\s+"?([^"\r\n]+?\.exe)/i)
      if (match?.[1]) return path.dirname(match[1].trim())
    } catch {
      /* try the next candidate */
    }
  }
  return null
}

export function isSamePath(left: string, right: string): boolean {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
}

export function validateTarget(targetDir: string, locale: SetupLocale = 'zh-CN'): string | null {
  if (!targetDir || !targetDir.trim()) {
    return setupText(locale, '请选择安装位置。', 'Please choose an install folder.')
  }
  const target = path.resolve(targetDir)
  const source = path.resolve(sourceRoot())
  if (!target) return setupText(locale, '请选择安装位置。', 'Please choose an install folder.')
  if (isSamePath(target, source)) {
    return setupText(
      locale,
      '安装位置不能是安装程序的临时目录。',
      'Install location cannot be the installer temporary folder.'
    )
  }
  if (target.toLowerCase().startsWith(`${source.toLowerCase()}${path.sep}`)) {
    return setupText(
      locale,
      '安装位置不能位于安装程序临时目录内。',
      'Install location cannot be inside the installer temporary folder.'
    )
  }
  if (source.toLowerCase().startsWith(`${target.toLowerCase()}${path.sep}`)) {
    return setupText(
      locale,
      '安装位置不能包含安装程序的临时目录。',
      'Install location cannot contain the installer temporary folder.'
    )
  }
  if (path.parse(target).root === target) {
    return setupText(
      locale,
      '请不要直接安装到磁盘根目录。',
      'Do not install directly to a drive root.'
    )
  }
  try {
    const stat = lstatSync(target, { throwIfNoEntry: false })
    if (!stat) return null
    if (stat.isDirectory() && (isInstalledFolder(target) || readdirSync(target).length === 0)) return null
  } catch {
    /* An unreadable folder cannot be treated as empty. */
  }
  return setupText(locale, '请选择空文件夹或原有的 Pi Desktop 安装目录。', 'Choose an empty folder or an existing Pi Desktop installation.')
}

/**
 * Every file the install has to copy, without ever entering an asar archive.
 * Exported so the skip rule can be tested without an Electron process.
 */
export async function listSource(root: string): Promise<{ entries: SourceEntry[]; files: number }> {
  const entries: SourceEntry[] = []
  const walk = async (directory: string): Promise<void> => {
    const items = await readdir(directory, { withFileTypes: true })
    for (const item of items) {
      const absolute = path.join(directory, item.name)
      const relative = path.relative(root, absolute)
      if (ASAR_ARCHIVE.test(item.name)) {
        // One opaque file: the directory entry may be the archive's virtual
        // contents, so its name decides, and its length is read as a file.
        entries.push({ relative, size: statPayloadFile(absolute) })
        continue
      }
      if (item.isDirectory()) {
        await walk(absolute)
      } else if (item.isFile()) {
        entries.push({ relative, size: statSync(absolute).size })
      }
    }
  }
  await walk(root)
  return { entries, files: entries.length }
}

/** Install programs are in use while the previous copy exits; retry briefly. */
async function copyFileWhenFree(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(path.dirname(to), { recursive: true })
      await copyFile(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= RETRY_DELAYS || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES')) throw error
      await new Promise((resolve) => setTimeout(resolve, RETRY_INTERVAL))
    }
  }
}

/**
 * The copy command for one payload.
 *
 * A separate process is what makes `app.asar` copyable: robocopy sees the
 * archive as the file it is, while the installer's own Electron `fs` would try
 * to walk into it. It also retries locked files itself (`/R`), which is what an
 * update over a still-exiting app needs.
 */
export function payloadCopyCommand(source: string, target: string): { file: string; args: string[] } {
  return {
    file: 'robocopy.exe',
    args: [
      source,
      target,
      '/E',
      `/R:${RETRY_DELAYS}`,
      `/W:${Math.round(RETRY_INTERVAL / 1000)}`,
      '/NP',
      '/NDL',
      '/NJH',
      '/NJS',
      '/NC',
      '/NS'
    ]
  }
}

/**
 * Copy the payload into `target`.
 *
 * On Windows robocopy does the work in a plain process; elsewhere the files are
 * copied one by one, which only has to serve the development entry point.
 * `onCopied(files, detail)` reports how far the copy has come.
 */
export async function copyPayload(options: {
  source: string
  target: string
  entries: readonly SourceEntry[]
  locale?: SetupLocale
  onCopied: (files: number, detail: string) => void
}): Promise<void> {
  const { source, target, entries, locale = 'zh-CN', onCopied } = options
  await mkdir(target, { recursive: true })
  if (process.platform === 'win32') {
    await copyWithRobocopy(source, target, entries.length, onCopied, locale)
    return
  }
  let copied = 0
  for (const entry of entries) {
    await copyFileWhenFree(path.join(source, entry.relative), path.join(target, entry.relative))
    copied += 1
    onCopied(copied, entry.relative)
  }
}

export const ROBOCOPY_STDIO: ['ignore', 'pipe', 'ignore'] = ['ignore', 'pipe', 'ignore']

function copyWithRobocopy(
  source: string,
  target: string,
  files: number,
  onCopied: (files: number, detail: string) => void,
  locale: SetupLocale = 'zh-CN'
): Promise<void> {
  const { file, args } = payloadCopyCommand(source, target)
  return new Promise((resolve, reject) => {
    // Discard stderr so heavy retry diagnostics never fill the pipe buffer and
    // deadlock robocopy while only stdout is drained.
    const child = spawn(file, args, { windowsHide: true, stdio: ROBOCOPY_STDIO })
    let copied = 0
    let pending = ''
    const flush = (): void => {
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      for (const line of lines) {
        const detail = line.trim()
        if (!detail) continue
        copied += 1
        onCopied(Math.min(copied, files), detail)
      }
    }
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      pending += chunk
      flush()
    })
    child.once('error', (error) => reject(error))
    child.once('close', (code) => {
      flush()
      // robocopy reports 0 (nothing to do) through 7 (several copies) as success.
      if (code === null || code >= 8) {
        reject(
          new Error(
            setupText(
              locale,
              `复制安装文件失败（robocopy 返回 ${code ?? 'unknown'}）。请关闭正在运行的 Pi Desktop 后重试。`,
              `Could not copy installation files (robocopy exited ${code ?? 'unknown'}). Close any running Pi Desktop instance and try again.`
            )
          )
        )
        return
      }
      resolve()
    })
  })
}

/**
 * Rename a directory, waiting out a file the old app still holds.
 *
 * The update path renames the previous install aside; a process that has not
 * finished exiting keeps a file open for a moment, which is the same condition
 * the robocopy retries exist for.
 */
async function retryRename(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= RETRY_DELAYS || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES')) throw error
      await new Promise((resolve) => setTimeout(resolve, RETRY_INTERVAL))
    }
  }
}

/**
 * Remove staging folders a killed install left beside the target.
 *
 * Each attempt copies into its own `.Pi Desktop-install-<uuid>` folder; a
 * process killed mid-copy (or a machine powered off) never reaches its cleanup.
 * The age guard keeps a second installer's running copy untouched.
 */
export async function clearStaleStaging(target: string): Promise<void> {
  const parent = path.dirname(target)
  const prefix = `.${path.basename(target)}-install-`
  const cutoff = Date.now() - 10 * 60_000
  try {
    const items = await readdir(parent, { withFileTypes: true })
    for (const item of items) {
      if (!item.isDirectory() || !item.name.startsWith(prefix) || !INSTALL_UUID.test(item.name.slice(prefix.length))) continue
      const directory = path.join(parent, item.name)
      try {
        if (statSync(directory).mtimeMs > cutoff) continue
      } catch {
        continue
      }
      // `removeTree`, not `rm`: Electron refuses to unlink the `app.asar` in
      // this folder, which is what left a half-deleted copy behind each time.
      removeTree(directory)
    }
  } catch {
    /* A parent we cannot list simply keeps its stale folders. */
  }
}

/** Recover a swap interrupted after moving the previous installation aside. */
async function restorePreviousInstall(target: string): Promise<void> {
  if (existsSync(target)) return
  const parent = path.dirname(target)
  const prefix = `${path.basename(target)}.old-`.toLowerCase()
  let previous: { directory: string; installedAt: number } | undefined
  for (const item of await readdir(parent, { withFileTypes: true })) {
    if (!item.isDirectory() || !item.name.toLowerCase().startsWith(prefix) || !INSTALL_UUID.test(item.name.slice(prefix.length))) continue
    const directory = path.join(parent, item.name)
    const marker = readMarker(directory)
    if (marker && !isSamePath(marker.installDir, target)) continue
    if (!statPayloadFile(path.join(directory, APP_EXE)) || !statPayloadFile(path.join(directory, 'resources', 'app.asar'))) continue
    const installedAt = marker?.installedAt || statSync(directory, { throwIfNoEntry: false })?.mtimeMs || 0
    if (!previous || installedAt > previous.installedAt) previous = { directory, installedAt }
  }
  if (previous) await retryRename(previous.directory, target)
}

/** Put the verified staging copy in place, restoring the old version on failure. */
async function swapIntoPlace(staging: string, target: string, locale: SetupLocale = 'zh-CN'): Promise<void> {
  if (!existsSync(target)) {
    await retryRename(staging, target)
    return
  }
  const backup = `${target}.old-${randomUUID()}`
  await retryRename(target, backup)
  try {
    await retryRename(staging, target)
  } catch (error) {
    try {
      await retryRename(backup, target)
    } catch (restoreError) {
      throw new AggregateError(
        [error, restoreError],
        setupText(
          locale,
          `无法恢复旧版本，备份保存在 ${backup}。`,
          `Could not restore the previous installation. A backup remains at ${backup}.`
        ),
        { cause: restoreError }
      )
    }
    throw error
  }
  removeTree(backup)
}

export async function installApp(options: InstallOptions): Promise<void> {
  const locale = options.locale ?? 'zh-CN'
  const problem = validateTarget(options.targetDir, locale)
  if (problem) throw new Error(problem)
  const target = path.resolve(options.targetDir)
  const source = path.resolve(sourceRoot())
  await mkdir(path.dirname(target), { recursive: true })
  // Recovery must distinguish an abandoned backup from another installer's
  // in-progress swap. Wait long enough for a killed installer's lease to expire.
  const release = await properLockfile.lock(target, {
    realpath: false,
    stale: 10_000,
    retries: { retries: 12, minTimeout: 1000, maxTimeout: 1000 }
  })
  try {
    const currentProblem = validateTarget(target, locale)
    if (currentProblem) throw new Error(currentProblem)
    await restorePreviousInstall(target)
    await installPayload(options, source, target, locale)
  } finally {
    await release()
  }
}

async function installPayload(
  options: InstallOptions,
  source: string,
  target: string,
  locale: SetupLocale
): Promise<void> {
  const report = (progress: SetupProgress) => options.onProgress?.(progress)
  if (!existsSync(path.join(source, APP_EXE))) {
    throw new Error(
      setupText(
        locale,
        '找不到要安装的应用程序文件，请重新下载安装程序。',
        'Could not find the application files to install. Please download the installer again.'
      )
    )
  }

  report({
    phase: 'copying',
    percent: 0,
    detail: setupText(locale, '正在准备文件…', 'Preparing files…')
  })

  const { entries, files } = await listSource(source)
  for (const required of [APP_EXE, path.join('resources', 'app.asar')]) {
    const file = entries.find(entry => entry.relative === required)
    if (file?.size) continue
    throw new Error(setupText(
      locale,
      `安装包缺少有效的 ${required}，请重新下载。`,
      `The installer needs a non-empty ${required}. Please download it again.`
    ))
  }
  let lastPercent = -1
  let lastReport = 0
  // Copy beside the target, verify, then swap. Writing into the installed
  // folder directly meant a copy that ran out of disk or hit a locked file left
  // the new executable next to the old archive, and the silent update then
  // started exactly that folder.
  await clearStaleStaging(target)
  const staging = path.join(path.dirname(target), `.${path.basename(target)}-install-${randomUUID()}`)
  await mkdir(staging)
  try {
    await copyPayload({
      source,
      target: staging,
      entries,
      locale,
      onCopied: (copied, detail) => {
        const percent = files > 0 ? Math.min(99, Math.floor((copied / files) * 100)) : 50
        const now = Date.now()
        if (percent !== lastPercent && now - lastReport > 40) {
          lastPercent = percent
          lastReport = now
          report({ phase: 'copying', percent, detail })
        }
      }
    })
    const mismatches = await verifyPayload(staging, entries)
    if (mismatches.length > 0) {
      const sample = mismatches.slice(0, 3).map((entry) => entry.relative).join(', ')
      throw new Error(
        setupText(
          locale,
          `复制安装文件不完整（${mismatches.length} 个文件缺失或大小不符：${sample}）。请检查磁盘空间后重试。`,
          `Copied files are incomplete (${mismatches.length} missing or mismatched: ${sample}). Check free disk space and try again.`
        )
      )
    }
    const marker: Marker = { version: app.getVersion(), installDir: target, installedAt: Date.now() }
    await writeFile(path.join(staging, MARKER), `${JSON.stringify(marker, null, 2)}\n`, 'utf8')
    const problem = validateTarget(target, locale)
    if (problem) throw new Error(problem)
    await swapIntoPlace(staging, target, locale)
  } finally {
    removeTree(staging)
  }

  report({
    phase: 'shortcuts',
    percent: 99,
    detail: setupText(locale, '正在创建快捷方式…', 'Creating shortcuts…')
  })
  await createShortcuts(target)
  await removeLegacyInstall(target)

  report({
    phase: 'registry',
    percent: 99,
    detail: setupText(locale, '正在注册应用…', 'Registering application…')
  })
  await writeRegistry(target)

  report({
    phase: 'finishing',
    percent: 100,
    detail: setupText(locale, '安装完成', 'Installation complete')
  })
  report({ phase: 'done', percent: 100 })
}

export async function uninstallApp(
  targetDir: string,
  removeUserData: boolean,
  locale: SetupLocale = 'zh-CN'
): Promise<void> {
  const target = path.resolve(targetDir)
  if (!isInstalledFolder(target)) {
    throw new Error(setupText(locale, '无法确认该目录是 Pi Desktop 的安装目录。', 'Could not verify the Pi Desktop installation folder.'))
  }
  await removeShortcuts(target)
  await deleteRegistry()
  if (removeUserData) await removeAppData()
  const cleanup = uninstallCleanupSpec(target)
  try {
    await spawnDetached(cleanup.file, cleanup.args, {
      env: cleanup.env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      setupText(
        locale,
        `无法启动清理程序（${detail}）。请手动删除目录 ${target}。`,
        `Could not start the cleanup process (${detail}). Remove ${target} manually.`
      ),
      { cause: error }
    )
  }
}

function shortcutPaths(): { desktop: string; startMenu: string; startMenuFolder: string } {
  const desktop = path.join(app.getPath('desktop'), SHORTCUT)
  const programs = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs')
  return {
    desktop,
    startMenu: path.join(programs, SHORTCUT),
    startMenuFolder: path.join(programs, 'Pi Desktop', SHORTCUT)
  }
}

async function createShortcuts(targetDir: string): Promise<void> {
  const exe = path.join(targetDir, APP_EXE)
  const links = shortcutPaths()
  const details = {
    target: exe,
    cwd: targetDir,
    description: 'Pi Desktop',
    icon: exe,
    iconIndex: 0,
    appUserModelId: 'dev.pi.desktop.v3'
  }
  shell.writeShortcutLink(links.desktop, 'create', details)
  shell.writeShortcutLink(links.startMenu, 'create', details)
  // A previous installer kept its shortcut inside a folder of the same name.
  shell.writeShortcutLink(links.startMenuFolder, 'create', details)
}

async function removeShortcuts(targetDir: string): Promise<void> {
  const links = shortcutPaths()
  for (const link of [links.desktop, links.startMenu, links.startMenuFolder]) {
    try {
      if (!existsSync(link)) continue
      const details = shell.readShortcutLink(link)
      if (isSamePath(path.dirname(details.target), targetDir)) await rm(link, { force: true })
    } catch {
      await rm(link, { force: true }).catch(() => undefined)
    }
  }
}

async function writeRegistry(targetDir: string): Promise<void> {
  const exe = path.join(targetDir, APP_EXE)
  const values: [string, string, 'REG_SZ' | 'REG_DWORD'][] = [
    ['DisplayName', `Pi Desktop ${app.getVersion()}`, 'REG_SZ'],
    ['DisplayVersion', app.getVersion(), 'REG_SZ'],
    ['Publisher', 'Facron', 'REG_SZ'],
    ['InstallLocation', targetDir, 'REG_SZ'],
    ['DisplayIcon', `${exe},0`, 'REG_SZ'],
    ['UninstallString', `"${exe}" --uninstall`, 'REG_SZ'],
    ['QuietUninstallString', `"${exe}" --uninstall --silent`, 'REG_SZ'],
    ['NoModify', '1', 'REG_DWORD'],
    ['NoRepair', '1', 'REG_DWORD']
  ]
  for (const [name, value, type] of values) {
    await execFileAsync('reg.exe', ['add', REGISTRY_KEY, '/v', name, '/t', type, '/d', value, '/f'])
  }
}

async function deleteRegistry(): Promise<void> {
  for (const key of [REGISTRY_KEY, ...LEGACY_KEYS]) {
    await execFileAsync('reg.exe', ['delete', key, '/f']).catch(() => undefined)
  }
}

async function removeLegacyInstall(targetDir: string): Promise<void> {
  // The old NSIS build shipped an uninstaller that would delete files our own
  // uninstaller is responsible for. Its registry entry is removed as well.
  await rm(path.join(targetDir, 'Uninstall Pi Desktop.exe'), { force: true }).catch(() => undefined)
  for (const key of LEGACY_KEYS) {
    await execFileAsync('reg.exe', ['delete', key, '/f']).catch(() => undefined)
  }
}

async function removeAppData(): Promise<void> {
  // Remove only Pi Desktop's own `<appData>/Pi Desktop` directory — never the
  // legacy `<appData>/pi-desktop` spelling, which on Windows resolves to the
  // separate `PI-Desktop` application's directory.
  const roaming = path.join(app.getPath('appData'), APP_USER_DATA_NAME)
  const local = path.join(process.env.LOCALAPPDATA ?? app.getPath('home'), APP_USER_DATA_NAME)
  await rm(roaming, { recursive: true, force: true }).catch(() => undefined)
  await rm(local, { recursive: true, force: true }).catch(() => undefined)
}

/**
 * Build a detached PowerShell cleanup invocation for uninstall.
 *
 * Passing the install folder via environment variable and `-LiteralPath`
 * prevents cmd.exe `%VAR%` expansion, quoting injection, and ANSI codepage
 * corruption on non-ASCII (e.g. CJK) paths, while `Wait-Process` exits as
 * soon as the uninstaller terminates instead of stalling for 120 seconds.
 */
export function uninstallCleanupSpec(
  targetDir: string,
  pid = process.pid
): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  const safePid = Number.isSafeInteger(pid) && pid > 0 ? pid : process.pid
  const script = [
    '$target = $env:PI_DESKTOP_UNINSTALL_DIR',
    'if (-not $target) { exit 0 }',
    `try { Wait-Process -Id ${safePid} -Timeout 120 -ErrorAction SilentlyContinue } catch {}`,
    'for ($i = 0; $i -lt 30; $i++) {',
    '  if (-not (Test-Path -LiteralPath $target)) { break }',
    '  try { Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction Stop; break } catch { Start-Sleep -Milliseconds 500 }',
    '}'
  ].join('\n')
  return {
    file: 'powershell.exe',
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')
    ],
    env: {
      ...cleanAppEnv(),
      PI_DESKTOP_UNINSTALL_DIR: path.resolve(targetDir)
    }
  }
}

export async function launchInstalled(
  targetDir: string,
  args: string[] = [],
  locale: SetupLocale = 'zh-CN'
): Promise<void> {
  const exe = path.join(targetDir, APP_EXE)
  try {
    await spawnDetached(exe, args, {
      cwd: targetDir,
      env: cleanAppEnv(),
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      setupText(
        locale,
        `无法启动 Pi Desktop（${detail}）。请检查安全软件或从安装目录手动打开。`,
        `Could not launch Pi Desktop (${detail}). Check your security software or open it from the install folder.`
      ),
      { cause: error }
    )
  }
}

export async function revealFolder(directory: string): Promise<void> {
  await shell.openPath(directory)
}

export function readInstalledVersion(targetDir: string): string | null {
  return readMarker(targetDir)?.version ?? null
}
