import { app } from 'electron'
import { exec, execFile } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const FONT_CACHE_FILE_NAME = 'system-fonts-cache.json'
const FONT_CACHE_VERSION = 1
const MAX_FONT_CACHE_BYTES = 2 * 1024 * 1024
/** Serve cached fonts immediately while directory mtimes match; revalidate in background after 24h. */
const FONT_CACHE_REVALIDATE_MS = 24 * 60 * 60 * 1000
const FONT_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

interface PersistedFontsCache {
  version: 1
  platform: NodeJS.Platform
  signature: string
  cachedAt: number
  fonts: string[]
}

let fontsRequest: Promise<string[]> | null = null
let configuredCacheDir: string | null | undefined
let fontDiskHits = 0
let fontOsScans = 0
let fontWriteChain: Promise<void> = Promise.resolve()

/** Override where the persistent system-fonts cache is stored (tests/benchmarks); null disables it. */
export function configureSystemFontsCache(dir: string | null | undefined): void {
  configuredCacheDir = dir === undefined ? undefined : dir ? path.resolve(dir) : null
}

/** Reset in-memory font cache and counters (tests and benchmarks). */
export function resetSystemFontsCacheForTests(): void {
  fontsRequest = null
  fontDiskHits = 0
  fontOsScans = 0
}

/** Wait for any pending background font cache write (tests and benchmarks). */
export function flushSystemFontsCacheForTests(): Promise<void> {
  return fontWriteChain
}

/** Counters for diagnostics and performance gates. */
export function getSystemFontsStats(): { diskHits: number; osScans: number } {
  return { diskHits: fontDiskHits, osScans: fontOsScans }
}

function resolveFontsCacheFile(): string | null {
  if (configuredCacheDir === null) return null
  if (typeof configuredCacheDir === 'string') return path.join(configuredCacheDir, FONT_CACHE_FILE_NAME)
  const fromEnv = process.env.PI_DESKTOP_USER_DATA?.trim()
  if (fromEnv) return path.join(path.resolve(fromEnv), FONT_CACHE_FILE_NAME)
  try {
    const userData = app?.getPath?.('userData')
    if (typeof userData === 'string' && userData.trim()) {
      return path.join(path.resolve(userData), FONT_CACHE_FILE_NAME)
    }
  } catch {
    /* Electron app path unavailable */
  }
  return null
}

function watchedFontDirectories(): string[] {
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot?.trim() || 'C:\\Windows'
    const dirs = [path.win32.join(sysRoot, 'Fonts')]
    const localAppData = process.env.LOCALAPPDATA?.trim()
    if (localAppData) dirs.push(path.win32.join(localAppData, 'Microsoft', 'Windows', 'Fonts'))
    return dirs
  }
  if (process.platform === 'darwin') {
    return ['/System/Library/Fonts', '/Library/Fonts', path.join(os.homedir(), 'Library', 'Fonts')]
  }
  const home = os.homedir()
  return [
    '/usr/share/fonts',
    '/usr/local/share/fonts',
    path.join(home, '.local', 'share', 'fonts'),
    path.join(home, '.fonts')
  ]
}

async function fontDirectoriesSignature(): Promise<string> {
  const dirs = watchedFontDirectories()
  const stamps = await Promise.all(
    dirs.map(async (dir) => {
      try {
        const info = await stat(dir)
        return info.isDirectory() ? `${dir}@${info.mtimeMs}` : `${dir}@missing`
      } catch {
        return `${dir}@missing`
      }
    })
  )
  return stamps.join('|')
}

async function readFontsDiskCache(
  file: string,
  expectedSignature: string
): Promise<{ fonts: string[]; stale: boolean } | null> {
  try {
    const info = await stat(file)
    if (!info.isFile() || info.size <= 0 || info.size > MAX_FONT_CACHE_BYTES) return null
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<PersistedFontsCache>
    if (
      parsed?.version !== FONT_CACHE_VERSION ||
      parsed.platform !== process.platform ||
      parsed.signature !== expectedSignature ||
      typeof parsed.cachedAt !== 'number' ||
      !Number.isFinite(parsed.cachedAt) ||
      !Array.isArray(parsed.fonts) ||
      parsed.fonts.length === 0
    ) {
      return null
    }
    const age = Date.now() - parsed.cachedAt
    if (age < 0 || age > FONT_CACHE_MAX_AGE_MS) return null
    const fonts = parsed.fonts.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    if (fonts.length === 0) return null
    return { fonts, stale: age > FONT_CACHE_REVALIDATE_MS }
  } catch {
    return null
  }
}

function writeFontsDiskCache(file: string, signature: string, fonts: string[]): void {
  const payload = JSON.stringify({
    version: FONT_CACHE_VERSION,
    platform: process.platform,
    signature,
    cachedAt: Date.now(),
    fonts
  } satisfies PersistedFontsCache)
  fontWriteChain = fontWriteChain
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
}

const FALLBACK_FONTS = [
  'Arial',
  'Cascadia Code',
  'Consolas',
  'DengXian',
  'Fira Code',
  'Helvetica Neue',
  'Inter',
  'JetBrains Mono',
  'KaiTi',
  'Microsoft YaHei',
  'Microsoft YaHei UI',
  'PingFang SC',
  'Roboto',
  'Segoe UI',
  'SimHei',
  'SimSun',
  'Source Code Pro'
]

function execAsync(cmd: string): Promise<string> {
  return new Promise((resolve) => {
    exec(cmd, (err, stdout) => {
      if (err) return resolve('')
      resolve(typeof stdout === 'string' ? stdout : '')
    })
  })
}

async function queryWindowsFonts(): Promise<string[]> {
  const keys = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
    'HKCU\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts'
  ]
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-desktop-fonts-'))
  try {
    // Registry exports are UTF-16; querying through a console depends on its
    // code page, and starting chcp just to preserve Chinese names is slow.
    const outputs = await Promise.all(
      keys.map(async (key, index) => {
        const file = path.join(directory, `${index}.reg`)
        const exported = await new Promise<boolean>((resolve) => {
          execFile('reg.exe', ['export', key, file, '/y'], {
            windowsHide: true,
            timeout: 5000
          }, (error) => resolve(!error))
        })
        return exported ? readFile(file, 'utf16le') : ''
      })
    )
    return parseWindowsFontRegistry(outputs.join('\n'))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export function parseWindowsFontRegistry(output: string): string[] {
  const names = new Set<string>()
  const weightRegex =
    /\s+(Regular|Bold|Italic|Light|Medium|Semibold|SemiBold|SemiLight|Semilight|Black|ExtraBold|ExtraLight|Thin|Heavy|Oblique)(\s+.*)?$/i
  const cnWeightRegex = /\s*(常规体|粗体|中黑体|细体|特粗|极细|中等|半粗|纤细|常规|加粗|粗|细)$/

  let inFontsKey = false
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('[')) {
      // Exports also include metadata subkeys, whose values are file names.
      inFontsKey = /^\[HKEY_(LOCAL_MACHINE|CURRENT_USER)\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts\]$/i.test(line)
      continue
    }
    if (!inFontsKey) continue
    const match = line.match(/^"((?:\\.|[^"\\])*)"=/)
    if (!match) continue
    const rawName = match[1]
      .replace(/\\(["\\])/g, '$1')
      .replace(/\s*\((TrueType|OpenType)\)$/i, '').trim()
    for (const part of rawName.split('&')) {
      const name = part.trim()
      const family = PINGFANG_ALIAS.test(name)
        ? name
        : name.replace(weightRegex, '').replace(cnWeightRegex, '').trim()
      if (family && !family.startsWith('@')) {
        names.add(family)
      }
    }
  }

  return canonicalizeFontFamilies(names)
}

async function queryMacFonts(): Promise<string[]> {
  const dirs = [
    '/System/Library/Fonts',
    '/Library/Fonts',
    path.join(os.homedir(), 'Library/Fonts')
  ]
  const names = new Set<string>()
  for (const dir of dirs) {
    try {
      const files = readdirSync(dir)
      for (const file of files) {
        const ext = path.extname(file).toLowerCase()
        if (['.ttf', '.otf', '.ttc', '.dfont'].includes(ext)) {
          let base = path.basename(file, ext)
          if (!PINGFANG_ALIAS.test(base)) {
            base = base.replace(/[-_](Regular|Bold|Italic|Light|Medium|Semibold|Black|Thin).*/i, '').trim()
          }
          if (base && !base.startsWith('.')) {
            names.add(base)
          }
        }
      }
    } catch {
      // directory might not exist
    }
  }
  return canonicalizeFontFamilies(names)
}

async function queryLinuxFonts(): Promise<string[]> {
  const output = await execAsync('fc-list : family | sort -u')
  if (!output.trim()) return []
  const names = new Set<string>()
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    for (const part of trimmed.split(',')) {
      const fam = part.trim()
      if (fam) names.add(fam)
    }
  }
  return canonicalizeFontFamilies(names)
}

/**
 * Keep explicit Regular/Medium/Bold faces alongside the family entry so installed
 * standalone copies can be selected without relying on automatic weight matching.
 * Keep the distinct TC/HK families rather than relabeling them as SC.
 */
const PINGFANG_ALIAS = /^(?:\.?pingfang(?:[\s_-]*sc)?|苹方(?:[\s_-]*简(?:体)?)?)(?:[\s_-]*(regular|bold|light|medium|semibold|thin|heavy|常规体|粗体|中黑体|中等|细体|纤细|极细|常规))?$/i

export function canonicalizeFontFamilies(names: Iterable<string>): string[] {
  const out = new Set<string>()
  let pingfang = false
  for (const name of names) {
    const trimmed = name.trim()
    if (!trimmed) continue
    const pingfangMatch = trimmed.match(PINGFANG_ALIAS)
    if (pingfangMatch) {
      pingfang = true
      const weight = pingfangMatch[1]?.toLowerCase()
      if (weight === 'regular' || weight === '常规体' || weight === '常规') {
        out.add('PingFang SC Regular')
      } else if (weight === 'medium' || weight === '中黑体' || weight === '中等') {
        out.add('PingFang SC Medium')
      } else if (weight === 'bold' || weight === '粗体') {
        out.add('PingFang SC Bold')
      }
      continue
    }
    out.add(trimmed)
  }
  if (pingfang) out.add('PingFang SC')
  return Array.from(out).sort((a, b) => a.localeCompare(b, 'zh-CN'))
}

export function querySystemFonts(): Promise<string[]> {
  // Also share the first scan: remounts or concurrent IPC calls must not
  // launch another pair of registry processes before the cache is ready.
  fontsRequest ??= loadSystemFonts()
  return fontsRequest
}

async function scanOsFonts(): Promise<string[]> {
  fontOsScans += 1
  if (process.platform === 'win32') return await queryWindowsFonts()
  if (process.platform === 'darwin') return await queryMacFonts()
  if (process.platform === 'linux') return await queryLinuxFonts()
  return []
}

async function loadSystemFonts(): Promise<string[]> {
  const cacheFile = resolveFontsCacheFile()
  let signature = ''
  if (cacheFile) {
    signature = await fontDirectoriesSignature()
    const cached = await readFontsDiskCache(cacheFile, signature)
    if (cached) {
      fontDiskHits += 1
      if (cached.stale) {
        // Stale-while-revalidate: serve immediately and refresh in background
        // so rare shortcut-installed fonts outside font directories stay fresh.
        void scanOsFonts()
          .then((fresh) => {
            if (fresh.length > 0) {
              fontsRequest = Promise.resolve(fresh)
              writeFontsDiskCache(cacheFile, signature, fresh)
            }
          })
          .catch(() => {})
      }
      return cached.fonts
    }
  }

  let fonts: string[]
  try {
    fonts = await scanOsFonts()
  } catch {
    fonts = []
  }

  if (fonts.length > 0 && cacheFile && signature) {
    writeFontsDiskCache(cacheFile, signature, fonts)
  }

  if (fonts.length === 0) {
    fonts = [...FALLBACK_FONTS]
  }

  return fonts
}
