import { promises as fs, readFileSync } from 'node:fs'
import path from 'node:path'
import type { MarketplacePackageDetails } from '@shared/marketplace'

/**
 * What npm publishes about one Pi package, beyond the catalog's card.
 *
 * `pi.dev/packages` lists a package's name, author and monthly downloads; the
 * version actually published, the licence, the README and what its `pi` manifest
 * declares live only in npm's registry. The details sheet asks for this the
 * first time a package is opened, and the answer is cached twice — in memory
 * and on disk — because a reader often opens the same package again and the
 * registry's full document is not cheap.
 *
 * Three answers make the reading, and each answers only what it owns:
 *
 * - `<registry>/<name>/latest` is the small published manifest (version,
 *   licence, keywords, `pi`, engines, maintainers) and is the fast path.
 * - `api.npmjs.org/downloads/point/last-week` is npm's own counter. It is a
 *   separate service that can fail on its own; a missing count is printed as
 *   unknown, not as zero.
 * - The README is read from the package's own tarball at the version npm just
 *   named — a few kilobytes instead of the registry's full document, which for
 *   a long-lived package can exceed 10 MB and would have to be downloaded just
 *   to find one string. A package-file CDN serves it; the sheet still opens
 *   when every source is unreachable, with the section simply absent.
 *
 * Nothing here is install machinery: an entry's `install` field remains the
 * only source a command is built from.
 */
const REGISTRY_URL = 'https://registry.npmjs.org'
const DOWNLOADS_URL = 'https://api.npmjs.org/downloads/point/last-week'
const README_URL = 'https://cdn.jsdelivr.net/npm'
const USER_AGENT = 'pi-desktop-marketplace/1.0'
const REQUEST_TIMEOUT_MS = 12_000
/** The counter and a README file are optional; they must not hold the sheet. */
const OPTIONAL_TIMEOUT_MS = 5_000
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024
const MAX_README_BYTES = 256 * 1024
const MAX_README_CHARS = 24_000
const MAX_KEYWORDS = 16
const MAX_MAINTAINERS = 6
const MAX_MANIFEST_ENTRIES = 40
/** Publisher strings are data, but a sheet is not a place for a novel. */
const MAX_DESCRIPTION_CHARS = 4_000
const MAX_PERSON_CHARS = 200
const MAX_URL_CHARS = 2_048
const MAX_ENGINE_CHARS = 64
const MAX_KEYWORD_CHARS = 64
const MAX_MANIFEST_ENTRY_CHARS = 256
/** Metadata changes slowly; a week's download count does not. */
const METADATA_TTL_MS = 6 * 60 * 60 * 1000
const DOWNLOADS_TTL_MS = 30 * 60 * 1000
const MAX_MEMORY_ENTRIES = 120
const MAX_DISK_ENTRIES = 300

interface CacheEntry {
  at: number
  value: MarketplacePackageDetails
}

const memoryCache = new Map<string, CacheEntry>()
const inFlight = new Map<string, Promise<MarketplacePackageDetails | null>>()
let cacheFile: string | null = null
let diskLoaded = false
let writeChain: Promise<void> = Promise.resolve()

/** Point the disk cache at the app's own data folder; null turns it off. */
export function configureNpmDetailsCache(file: string | null): void {
  cacheFile = file
  diskLoaded = false
}

const NPM_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i

/**
 * True for a name npm could serve. The catalog names are npm packages; this
 * keeps a renderer-supplied string from becoming a URL path, the same way the
 * install handler checks its package name before spawning anything.
 */
export function isValidNpmPackageName(name: string): boolean {
  const value = name.trim()
  return (
    value.length > 0 &&
    value.length <= 214 &&
    !value.startsWith('.') &&
    !value.startsWith('_') &&
    NPM_NAME.test(value)
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** A string from the registry, cut to the width its reading can use. */
function asLimited(value: unknown, limit: number): string | null {
  const text = asString(value)
  return text ? text.slice(0, limit) : null
}

/**
 * Pull the person's name out of npm's shapes. A string author often carries an
 * email and a URL (`Name <mail> (site)`); the sheet shows the name, not the
 * contact block.
 */
function nameOf(value: unknown): string | null {
  const raw = typeof value === 'string' ? value.trim() : isRecord(value) ? asString(value.name) : null
  if (!raw) return null
  const name = raw.replace(/\s*<[^>]*>/g, '').replace(/\s*\([^)]*\)/g, '').trim()
  return (name || raw).slice(0, MAX_PERSON_CHARS)
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const values: string[] = []
  for (const item of value) {
    const text = typeof item === 'string' ? item : isRecord(item) ? asString(item.path) : null
    const trimmed = text?.trim().slice(0, MAX_MANIFEST_ENTRY_CHARS)
    if (trimmed && !values.includes(trimmed)) values.push(trimmed)
  }
  return values.slice(0, MAX_MANIFEST_ENTRIES)
}

/**
 * npm states repositories as free-form strings: `git+https://…`, `github:o/r`,
 * `git@github.com:o/r.git`, or an object with a `url`. The sheet links them, so
 * they are normalised to one plain https URL; anything that is not a web
 * address is dropped rather than dressed up.
 */
export function normalizeRepositoryUrl(value: unknown): string | null {
  const raw = typeof value === 'string'
    ? value
    : isRecord(value)
      ? asString(value.url)
      : null
  if (!raw) return null
  let url = raw.trim()

  const shorthand = /^(github|gitlab|bitbucket):(.+)$/i.exec(url)
  if (shorthand) {
    const host = shorthand[1].toLowerCase()
    return normalizeRepositoryUrl(`https://${host}.com/${shorthand[2]}`)
  }
  const scp = /^git@([^:]+):(.+)$/i.exec(url)
  if (scp) {
    url = `https://${scp[1]}/${scp[2]}`
  }
  url = url.replace(/^git\+/i, '').replace(/^git:\/\//i, 'https://')
  url = url.replace(/^ssh:\/\/git@/i, 'https://')
  if (!/^https?:\/\//i.test(url)) return null
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    parsed.username = ''
    parsed.password = ''
    parsed.hash = ''
    parsed.search = ''
    let pathname = parsed.pathname.replace(/\.git$/i, '').replace(/\/+$/, '')
    if (!pathname || pathname === '/') return null
    // `github.com/owner/repo/` keeps its two segments; a deeper path is a page
    // inside the repository, not the repository itself.
    if (/(^|\.)github\.com$/i.test(parsed.hostname)) {
      const parts = pathname.split('/').filter(Boolean)
      if (parts.length < 2) return null
      pathname = `/${parts[0]}/${parts[1]}`
    }
    const normalized = `${parsed.protocol}//${parsed.host}${pathname}`
    return normalized.length <= MAX_URL_CHARS ? normalized : null
  } catch {
    return null
  }
}

function licenseOf(value: unknown): string | null {
  if (typeof value === 'string') return value.trim().slice(0, 64) || null
  if (isRecord(value)) return asLimited(value.type, 64)
  return null
}

/**
 * A homepage is opened by the sheet's own button, so it has to be a web
 * address. npm metadata is publisher-controlled; a `javascript:` or `file:`
 * string is not a homepage and is dropped here rather than offered as a door.
 */
function webUrl(value: unknown): string | null {
  const raw = asString(value)
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    if (parsed.username || parsed.password) return null
    const url = parsed.toString()
    return url.length <= MAX_URL_CHARS ? url : null
  } catch {
    return null
  }
}

/**
 * Build the details from npm's answers. Exported (with the request shapes as
 * plain JSON) so the reading can be tested without a network.
 */
export function parseNpmPackageDetails(
  name: string,
  latestInput: unknown,
  downloadsInput: unknown,
  readmeInput: unknown = null
): MarketplacePackageDetails | null {
  const latest = isRecord(latestInput) ? latestInput : null
  if (!latest) return null

  const version = asLimited(latest.version, 64)
  const description = asLimited(latest.description, MAX_DESCRIPTION_CHARS)
  const license = licenseOf(latest.license)
  const homepage = webUrl(latest.homepage)
  const repository = normalizeRepositoryUrl(latest.repository)
  const keywordsRaw = Array.isArray(latest.keywords) ? latest.keywords : []
  const keywords = [...new Set(
    keywordsRaw
      .map((keyword) =>
        typeof keyword === 'string' ? keyword.trim().slice(0, MAX_KEYWORD_CHARS) : ''
      )
      .filter(Boolean)
  )].slice(0, MAX_KEYWORDS)
  const author = nameOf(latest.author)
  const maintainersRaw = Array.isArray(latest.maintainers) ? latest.maintainers : []
  const maintainers = [...new Set(
    maintainersRaw.map((entry) => nameOf(entry)).filter((value): value is string => Boolean(value))
  )].slice(0, MAX_MAINTAINERS)
  const enginesRecord = isRecord(latest.engines) ? latest.engines : null
  const engines = asLimited(enginesRecord?.node, MAX_ENGINE_CHARS)
  const pi = isRecord(latest.pi) ? latest.pi : null
  const skills = stringList(pi?.skills)
  const extensions = stringList(pi?.extensions)

  const downloadsRecord = isRecord(downloadsInput) ? downloadsInput : null
  const downloads = downloadsRecord?.downloads
  const weeklyDownloads =
    typeof downloads === 'number' && Number.isFinite(downloads) && downloads >= 0
      ? downloads
      : null

  const readmeRaw = asString(readmeInput)
  const readme = readmeRaw ? readmeRaw.slice(0, MAX_README_CHARS) : null

  // A document that answered but says nothing useful is the same as no answer:
  // the sheet already has the catalog's description, author and downloads.
  if (!version && !description && !license && !readme && keywords.length === 0) return null

  return {
    package: name,
    version,
    description,
    license,
    homepage,
    repository,
    npmUrl: `https://www.npmjs.com/package/${name}`,
    keywords,
    author,
    maintainers,
    engines,
    weeklyDownloads,
    readme,
    skills,
    extensions
  }
}

function cacheFresh(entry: CacheEntry, now: number): boolean {
  const ttl = entry.value.weeklyDownloads == null ? DOWNLOADS_TTL_MS : METADATA_TTL_MS
  return now - entry.at < ttl
}

/** The details for one package, from cache or from npm's registry. */
export async function fetchNpmPackageDetails(name: string): Promise<MarketplacePackageDetails | null> {
  const packageName = name.trim()
  if (!isValidNpmPackageName(packageName)) return null
  loadDiskCache()
  const cached = memoryCache.get(packageName)
  if (cached && cacheFresh(cached, Date.now())) return cached.value
  const running = inFlight.get(packageName)
  if (running) return running
  const request = readFromRegistry(packageName)
  inFlight.set(packageName, request)
  const settle = (): void => {
    if (inFlight.get(packageName) === request) inFlight.delete(packageName)
  }
  void request.then(settle, settle)
  return request
}

async function readFromRegistry(name: string): Promise<MarketplacePackageDetails | null> {
  const encoded = registryPath(name)
  const [latest, downloads] = await Promise.all([
    fetchJson(`${REGISTRY_URL}/${encoded}/latest`, 'application/json', MAX_MANIFEST_BYTES),
    fetchJson(`${DOWNLOADS_URL}/${encoded}`, 'application/json', 64 * 1024, OPTIONAL_TIMEOUT_MS)
  ])
  const version = isRecord(latest) ? asString(latest.version) : null
  const repository = normalizeRepositoryUrl(isRecord(latest) ? latest.repository : null)
  const readme = version ? await fetchReadme(name, version, repository) : null
  const value = parseNpmPackageDetails(name, latest, downloads, readme)
  if (!value) return null
  const entry: CacheEntry = { at: Date.now(), value }
  memoryCache.set(name, entry)
  trimMemoryCache()
  persistCache()
  return value
}

/** The file names packages actually use for their front page, in order. */
const README_FILES = ['README.md', 'readme.md'] as const

/**
 * The README file from the package's own tarball.
 *
 * npm's registry document carries the README too, but it carries every version
 * at once; a package with a long history can answer with more than 10 MB. The
 * CDN serves the one file at one version, and its 404 for a missing file costs
 * far less than the document. Two CDNs are tried because either can be
 * unreachable on a given network, and a GitHub repository's raw copy is the
 * last door when both are blocked. A missing README is a missing section, never
 * a failed sheet.
 */
async function fetchReadme(
  name: string,
  version: string,
  repository: string | null
): Promise<string | null> {
  const pinned = `${cdnPath(name)}@${encodeURIComponent(version)}`
  const bases = [`${README_URL}/${pinned}`, `https://unpkg.com/${pinned}`]
  for (const base of bases) {
    for (const file of README_FILES) {
      const text = await fetchText(`${base}/${file}`, MAX_README_BYTES, OPTIONAL_TIMEOUT_MS)
      if (text?.trim()) return text.slice(0, MAX_README_CHARS)
    }
  }
  const github = repository ? /^https:\/\/github\.com\/([^/]+\/[^/]+)$/.exec(repository) : null
  if (github) {
    for (const file of README_FILES) {
      const text = await fetchText(
        `https://raw.githubusercontent.com/${github[1]}/HEAD/${file}`,
        MAX_README_BYTES,
        OPTIONAL_TIMEOUT_MS
      )
      if (text?.trim()) return text.slice(0, MAX_README_CHARS)
    }
  }
  return null
}

/** Scoped names keep their `@`; only the separator is escaped. */
function registryPath(name: string): string {
  return name.startsWith('@')
    ? `@${encodeURIComponent(name.slice(1))}`
    : encodeURIComponent(name)
}

/** jsDelivr addresses a scope as two path segments, not one escaped name. */
function cdnPath(name: string): string {
  if (!name.startsWith('@')) return encodeURIComponent(name)
  const slash = name.indexOf('/')
  if (slash < 0) return encodeURIComponent(name)
  return `${encodeURIComponent(name.slice(0, slash))}/${encodeURIComponent(name.slice(slash + 1))}`
}

async function fetchJson(
  url: string,
  accept: string,
  limit: number,
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<unknown | null> {
  const text = await requestText(url, accept, limit, timeoutMs)
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function fetchText(
  url: string,
  limit: number,
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<string | null> {
  return requestText(url, 'text/plain, text/markdown, */*', limit, timeoutMs)
}

/**
 * One bounded GET. A body over the limit is abandoned rather than read, and a
 * non-2xx answer is `null` — the caller decides whether that is a missing
 * field or a failed reading.
 */
async function requestText(
  url: string,
  accept: string,
  limit: number,
  timeoutMs: number
): Promise<string | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      headers: { Accept: accept, 'User-Agent': USER_AGENT },
      signal: controller.signal
    })
    if (!response.ok) return null
    const reader = response.body?.getReader()
    if (!reader) {
      const text = await response.text()
      return text.length > limit ? null : text
    }
    const chunks: Uint8Array[] = []
    let bytes = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      bytes += value.byteLength
      if (bytes > limit) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
    const decoder = new TextDecoder()
    return (
      chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join('') +
      decoder.decode()
    )
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function trimMemoryCache(): void {
  if (memoryCache.size <= MAX_MEMORY_ENTRIES) return
  const oldest = [...memoryCache.entries()].sort((a, b) => a[1].at - b[1].at)
  for (const [key] of oldest.slice(0, memoryCache.size - MAX_MEMORY_ENTRIES)) {
    memoryCache.delete(key)
  }
}

/**
 * Read the last session's readings once. A cache written by an older version,
 * or one with an entry that is already stale, is simply skipped.
 */
function loadDiskCache(): void {
  if (diskLoaded) return
  diskLoaded = true
  if (!cacheFile) return
  try {
    const parsed = JSON.parse(readFileSync(cacheFile, 'utf8')) as {
      entries?: Array<{ name?: unknown; at?: unknown; value?: unknown }>
    }
    if (!Array.isArray(parsed.entries)) return
    const now = Date.now()
    for (const entry of parsed.entries) {
      if (!entry || typeof entry.name !== 'string' || typeof entry.at !== 'number') continue
      if (!isRecord(entry.value)) continue
      const value = entry.value as unknown as MarketplacePackageDetails
      if (typeof value.package !== 'string') continue
      if (!cacheFresh({ at: entry.at, value }, now)) continue
      memoryCache.set(entry.name, { at: entry.at, value })
    }
    trimMemoryCache()
  } catch {
    // Cold start, or a file from another version: the next request fills it.
  }
}

function persistCache(): void {
  if (!cacheFile) return
  const file = cacheFile
  const entries = [...memoryCache.entries()]
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_DISK_ENTRIES)
    .map(([name, entry]) => ({ name, at: entry.at, value: entry.value }))
  const payload = JSON.stringify({ version: 1, entries })
  writeChain = writeChain
    .then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true })
      const temp = `${file}.tmp`
      await fs.writeFile(temp, payload, 'utf8')
      await fs.rename(temp, file)
    })
    .catch(() => {})
}
