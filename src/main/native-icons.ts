import { app } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { findWindowsCommandInPath } from './editor-launch'
import { icoPngDataUrl } from './ico'

const CACHE_FILE_NAME = 'native-icons-cache.json'
const CACHE_VERSION = 1
const MAX_DISK_CACHE_BYTES = 4 * 1024 * 1024
/** Re-check negatively cached uninstalled editors after 24h even under unchanged PATH. */
const NEGATIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000

interface PersistedIconEntry {
  file: string | null
  mtimeMs?: number
  size?: number
  dataUrl?: string
  pathKey?: string
  cachedAt?: number
}

interface PersistedIconCacheFile {
  version: 1
  entries: Record<string, PersistedIconEntry>
}

const cache = new Map<string, string | null>()
const pendingIcons = new Map<string, Promise<string | undefined>>()
let configuredCacheDir: string | null | undefined
let persistedEntries: Record<string, PersistedIconEntry> | null = null
let diskLoadPromise: Promise<void> | null = null
let diskDirty = false
let diskSaveTimer: ReturnType<typeof setTimeout> | undefined
let diskWriteChain: Promise<void> = Promise.resolve()

let nativeIconDiskHits = 0
let nativeIconLoads = 0
let nativeIconPathScans = 0

/** Override where the icon disk cache lives (tests/benchmarks); null disables disk persistence. */
export function configureNativeIconsCache(dir: string | null | undefined): void {
  configuredCacheDir = dir === undefined ? undefined : dir ? path.resolve(dir) : null
  persistedEntries = null
  diskLoadPromise = null
  diskDirty = false
  if (diskSaveTimer) {
    clearTimeout(diskSaveTimer)
    diskSaveTimer = undefined
  }
}

/** Clear in-memory caches and counters (tests and benchmarks). */
export function resetNativeIconsCacheForTests(): void {
  cache.clear()
  pendingIcons.clear()
  persistedEntries = null
  diskLoadPromise = null
  diskDirty = false
  if (diskSaveTimer) {
    clearTimeout(diskSaveTimer)
    diskSaveTimer = undefined
  }
  nativeIconDiskHits = 0
  nativeIconLoads = 0
  nativeIconPathScans = 0
}

/** Wait for any pending disk cache write (tests and benchmarks). */
export async function flushNativeIconsCacheForTests(): Promise<void> {
  if (diskSaveTimer) {
    clearTimeout(diskSaveTimer)
    diskSaveTimer = undefined
    await writeDiskCache()
  }
  await diskWriteChain
}

/** Counters for diagnostics and performance gates. */
export function getNativeIconsStats(): {
  diskHits: number
  iconLoads: number
  pathScans: number
} {
  return {
    diskHits: nativeIconDiskHits,
    iconLoads: nativeIconLoads,
    pathScans: nativeIconPathScans
  }
}

function resolveCacheFile(): string | null {
  if (configuredCacheDir === null) return null
  if (typeof configuredCacheDir === 'string') return path.join(configuredCacheDir, CACHE_FILE_NAME)
  const fromEnv = process.env.PI_DESKTOP_USER_DATA?.trim()
  if (fromEnv) return path.join(path.resolve(fromEnv), CACHE_FILE_NAME)
  try {
    const userData = app?.getPath?.('userData')
    if (typeof userData === 'string' && userData.trim()) {
      return path.join(path.resolve(userData), CACHE_FILE_NAME)
    }
  } catch {
    /* Electron app path unavailable */
  }
  return null
}

function currentPathKey(): string {
  return `${process.env.PATH ?? process.env.Path ?? ''}\0${process.env.PATHEXT ?? ''}`
}

async function ensureDiskCacheLoaded(): Promise<Record<string, PersistedIconEntry>> {
  if (persistedEntries !== null) return persistedEntries
  if (!diskLoadPromise) {
    diskLoadPromise = (async () => {
      const file = resolveCacheFile()
      if (!file) {
        persistedEntries = {}
        return
      }
      try {
        const info = await stat(file)
        if (!info.isFile() || info.size <= 0 || info.size > MAX_DISK_CACHE_BYTES) {
          persistedEntries = {}
          return
        }
        const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<PersistedIconCacheFile>
        if (parsed?.version !== CACHE_VERSION || !parsed.entries || typeof parsed.entries !== 'object') {
          persistedEntries = {}
          return
        }
        const cleaned: Record<string, PersistedIconEntry> = {}
        for (const [id, raw] of Object.entries(parsed.entries)) {
          if (!raw || typeof raw !== 'object') continue
          const fileValue = raw.file === null ? null : typeof raw.file === 'string' ? raw.file : undefined
          if (fileValue === undefined) continue
          cleaned[id] = {
            file: fileValue,
            ...(typeof raw.mtimeMs === 'number' && Number.isFinite(raw.mtimeMs) ? { mtimeMs: raw.mtimeMs } : {}),
            ...(typeof raw.size === 'number' && Number.isFinite(raw.size) ? { size: raw.size } : {}),
            ...(typeof raw.dataUrl === 'string' ? { dataUrl: raw.dataUrl } : {}),
            ...(typeof raw.pathKey === 'string' ? { pathKey: raw.pathKey } : {}),
            ...(typeof raw.cachedAt === 'number' && Number.isFinite(raw.cachedAt) ? { cachedAt: raw.cachedAt } : {})
          }
        }
        persistedEntries = cleaned
      } catch {
        persistedEntries = {}
      }
    })()
  }
  await diskLoadPromise
  return persistedEntries ?? {}
}

function scheduleDiskCacheSave(): void {
  if (!resolveCacheFile()) return
  diskDirty = true
  if (diskSaveTimer) return
  diskSaveTimer = setTimeout(() => {
    diskSaveTimer = undefined
    void writeDiskCache()
  }, 50)
  diskSaveTimer.unref?.()
}

function writeDiskCache(): Promise<void> {
  if (!diskDirty || persistedEntries === null) return diskWriteChain
  const file = resolveCacheFile()
  if (!file) {
    diskDirty = false
    return diskWriteChain
  }
  diskDirty = false
  const payload = JSON.stringify({
    version: CACHE_VERSION,
    entries: { ...persistedEntries }
  } satisfies PersistedIconCacheFile)
  diskWriteChain = diskWriteChain
    .then(async () => {
      const temp = `${file}.${process.pid}.${Date.now()}.tmp`
      try {
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(temp, payload, 'utf8')
        await rename(temp, file)
      } catch {
        await unlink(temp).catch(() => {})
      }
    })
    .catch(() => {})
  return diskWriteChain
}

/**
 * Where each setting's program actually lives, so the menu can show that
 * program's own icon instead of a drawn stand-in.
 */
function candidates(id: string): string[] {
  const local = process.env.LOCALAPPDATA ?? ''
  const pf = process.env.ProgramFiles ?? 'C:\\Program Files'
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const win = process.env.SystemRoot ?? 'C:\\Windows'
  const sys = path.join(win, 'System32')
  switch (id) {
    case 'vscode':
      return [
        path.join(local, 'Programs', 'Microsoft VS Code', 'Code.exe'),
        path.join(pf, 'Microsoft VS Code', 'Code.exe'),
        path.join(pf86, 'Microsoft VS Code', 'Code.exe')
      ]
    case 'cursor':
      return [
        path.join(local, 'Programs', 'cursor', 'Cursor.exe'),
        path.join(local, 'Programs', 'Cursor', 'Cursor.exe'),
        path.join(pf, 'cursor', 'Cursor.exe')
      ]
    case 'windsurf':
      return [
        path.join(local, 'Programs', 'Windsurf', 'Windsurf.exe'),
        path.join(pf, 'Windsurf', 'Windsurf.exe')
      ]
    case 'system':
      return [path.join(sys, 'openwith.exe')]
    case 'windows':
      return [path.join(sys, 'winver.exe')]
    case 'wsl':
      return [path.join(sys, 'wsl.exe')]
    case 'powershell':
      return [path.join(sys, 'WindowsPowerShell', 'v1.0', 'powershell.exe')]
    case 'cmd':
      return [path.join(sys, 'cmd.exe')]
    case 'gitbash':
      return [
        // Git for Windows ships its own logo as an .ico; the launcher exe
        // reports only the generic console icon through the shell. The
        // environment folder is `mingw64` on the classic installer and
        // `ucrt64`/`clang64` on MSYS2-based builds, so every layout is tried;
        // a machine with only `ucrt64` otherwise fell back to the console icon.
        ...[pf, pf86].flatMap((base) =>
          ['mingw64', 'ucrt64', 'clang64', 'mingw32'].map((env) =>
            path.join(base, 'Git', env, 'share', 'git', 'git-for-windows.ico')
          )
        ),
        path.join(pf, 'Git', 'git-bash.exe'),
        path.join(pf86, 'Git', 'git-bash.exe'),
        path.join(pf, 'Git', 'bin', 'bash.exe')
      ]
    default:
      return []
  }
}

async function whereExe(name: string): Promise<string | undefined> {
  nativeIconPathScans += 1
  const lines = await findWindowsCommandInPath(name, process.env, { stopOnFirstDir: true })
  if (lines.length === 0) return undefined
  const withExtension = (ext: string): string | undefined =>
    lines.find((item) => item.toLowerCase().endsWith(ext))
  return (
    withExtension('.exe') ??
    withExtension('.cmd') ??
    withExtension('.bat') ??
    lines[0]
  )
}

/**
 * A .cmd launcher is not the program.
 *
 * Some editors (Cursor among them) put a `cursor.cmd` on PATH and keep the
 * real `Cursor.exe` beside the install folder. Asking the shell for the icon
 * of a .cmd returns the generic script icon, which is exactly the wrong
 * answer. The launcher names its executable (`%~dp0..\..\..\Cursor.exe`), so
 * follow that path instead.
 */
function exeFromLauncher(file: string): string | undefined {
  try {
    const text = readFileSync(file, 'utf8')
    const match = /"([^"\r\n]+\.exe)"/i.exec(text) ?? /([^\s"']+\.exe)/i.exec(text)
    if (!match) return undefined
    const raw = match[1].replace(/%~dp0/gi, `${path.dirname(file)}${path.sep}`)
    const resolved = path.resolve(path.dirname(file), raw)
    return existsSync(resolved) ? resolved : undefined
  } catch {
    return undefined
  }
}

async function firstExistingCandidate(paths: readonly string[]): Promise<string | undefined> {
  const checks = await Promise.all(
    paths.map(async (item) => {
      try {
        const info = await stat(item)
        return info.isFile() ? item : undefined
      } catch {
        return undefined
      }
    })
  )
  return checks.find((item): item is string => Boolean(item))
}

async function loadIcon(id: string): Promise<string | undefined> {
  const disk = await ensureDiskCacheLoaded()
  const pathKey = currentPathKey()
  const stored = disk[id]
  const idCandidates = candidates(id)

  if (stored) {
    if (stored.file && stored.dataUrl && stored.mtimeMs !== undefined && stored.size !== undefined) {
      try {
        const info = await stat(stored.file)
        if (info.isFile() && info.mtimeMs === stored.mtimeMs && info.size === stored.size) {
          nativeIconDiskHits += 1
          cache.set(id, stored.dataUrl)
          return stored.dataUrl
        }
      } catch {
        /* cached binary moved or uninstalled */
      }
    } else if (
      stored.file === null &&
      stored.pathKey === pathKey &&
      stored.cachedAt !== undefined &&
      Date.now() - stored.cachedAt < NEGATIVE_CACHE_TTL_MS
    ) {
      // Negative cache hit under identical PATH within TTL: verify none of the
      // hardcoded install paths appeared before skipping PATH lookup.
      const newlyInstalled = await firstExistingCandidate(idCandidates)
      if (!newlyInstalled) {
        nativeIconDiskHits += 1
        cache.set(id, null)
        return undefined
      }
    }
  }

  nativeIconLoads += 1
  let file = await firstExistingCandidate(idCandidates)
  if (!file && (id === 'vscode' || id === 'cursor' || id === 'windsurf')) {
    file = await whereExe(id === 'vscode' ? 'code' : id)
  }
  if (!file) {
    cache.set(id, null)
    disk[id] = { file: null, pathKey, cachedAt: Date.now() }
    scheduleDiskCacheSave()
    return undefined
  }
  if (/\.(cmd|bat)$/i.test(file)) file = exeFromLauncher(file) ?? file

  let fileStat: { mtimeMs: number; size: number } | undefined
  try {
    const info = await stat(file)
    if (info.isFile()) fileStat = { mtimeMs: info.mtimeMs, size: info.size }
  } catch {
    /* leave uncached on disk if stat fails */
  }

  if (/\.ico$/i.test(file)) {
    const fromIco = icoPngDataUrl(file)
    if (fromIco) {
      cache.set(id, fromIco)
      if (fileStat) {
        disk[id] = { file, mtimeMs: fileStat.mtimeMs, size: fileStat.size, dataUrl: fromIco, pathKey }
        scheduleDiskCacheSave()
      }
      return fromIco
    }
  }
  try {
    // `normal` is 32×32: the menu draws it at 14 CSS px, so the larger source
    // stays sharp on a 150% display instead of the 16px `small` icon.
    const image = await app.getFileIcon(file, { size: 'normal' })
    if (image.isEmpty()) {
      cache.set(id, null)
      return undefined
    }
    const url = image.toDataURL()
    cache.set(id, url)
    if (fileStat) {
      disk[id] = { file, mtimeMs: fileStat.mtimeMs, size: fileStat.size, dataUrl: url, pathKey }
      scheduleDiskCacheSave()
    }
    return url
  } catch {
    cache.set(id, null)
    return undefined
  }
}

async function iconFor(id: string): Promise<string | undefined> {
  if (cache.has(id)) return cache.get(id) ?? undefined
  const active = pendingIcons.get(id)
  if (active) return active
  const request = loadIcon(id).finally(() => {
    pendingIcons.delete(id)
  })
  pendingIcons.set(id, request)
  return request
}

const IDS = ['vscode', 'cursor', 'windsurf', 'system', 'windows', 'wsl', 'powershell', 'cmd', 'gitbash']

/** Data URLs of the installed programs' own icons. Missing programs are omitted. */
export async function nativeAppIcons(): Promise<Record<string, string>> {
  const entries = await Promise.all(
    IDS.map(async (id) => [id, await iconFor(id)] as const)
  )
  return Object.fromEntries(entries.filter((entry): entry is readonly [string, string] => Boolean(entry[1])))
}
