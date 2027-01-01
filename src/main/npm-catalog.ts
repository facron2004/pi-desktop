import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  isValidNpmPackageName,
  type MarketplaceEntry,
  type MarketplaceKind,
  type MarketplaceSort,
  type PiCatalogPage,
  type PiCatalogQuery
} from '@shared/marketplace'

/**
 * The package catalog, read from an npm-derived index.
 *
 * `pi.dev/packages` is server-rendered, and its dynamic routes (`?page=`,
 * `?name=`) answer a desktop `fetch` with a Cloudflare challenge — search and
 * "load more" cannot be read from it at all. The gallery's eligibility rule is
 * npm's `pi-package` keyword, so the shop reads an index built from npm
 * instead: one JSON document with the published packages, their manifest
 * types, monthly downloads and repositories. Search, sorting and paging run
 * locally, which also removes the server's slow cold page from the reader's
 * path.
 *
 * The index URL is an unofficial community service (npm search + each
 * package's manifest, rebuilt daily). `pi.dev`'s server-rendered first page
 * stays the fallback when the index cannot be read, parsed by `pi-catalog.ts`.
 */
export const NPM_CATALOG_INDEX_URL =
  'https://pi-package.rectorspace.com/data/packages.min.json'

const PAGE_SIZE = 50
/** The index is rebuilt daily; six hours keeps a day's edits without a stampede. */
const CACHE_TTL_MS = 6 * 60 * 60 * 1000
/** A stale copy still opens the shop; after a week it is not a catalog any more. */
const MAX_STALE_MS = 7 * 24 * 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 30_000
const MAX_RESPONSE_BYTES = 24 * 1024 * 1024
const USER_AGENT = 'pi-desktop-marketplace/1.0'

/** Manifest resource types, most specific first, as the card names them. */
const TYPE_ORDER = ['extension', 'package', 'skill', 'theme', 'prompt'] as const
const KNOWN_TYPES = new Set<string>(TYPE_ORDER)

interface CatalogIndex {
  /** When this copy was last read from the network (or revalidated). */
  at: number
  etag: string | null
  lastModified: string | null
  entries: MarketplaceEntry[]
}

const collator = new Intl.Collator('en', { sensitivity: 'base' })

let index: CatalogIndex | null = null
let cacheFile: string | null = null
let diskLoad: Promise<void> | null = null
let inFlight: Promise<CatalogIndex> | null = null
let writeChain: Promise<void> = Promise.resolve()

/** Point the disk cache at the app's own data folder; null turns it off. */
export function configureNpmCatalogCache(file: string | null): void {
  cacheFile = file
  diskLoad = null
}

/** Tests: forget the in-memory index and the loaded flag. */
export function resetNpmCatalogForTests(): void {
  index = null
  diskLoad = null
  inFlight = null
}

/** Tests: wait for the background write of the disk cache. */
export function flushNpmCatalogCacheForTests(): Promise<void> {
  return writeChain
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function isoDate(value: unknown): string {
  const raw = text(value)
  if (!raw) return ''
  const at = Date.parse(raw)
  return Number.isFinite(at) ? new Date(at).toISOString() : ''
}

/** The manifest types a row declares, lower-cased and limited to real ones. */
function packageTypes(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const types = value
    .map((item) => text(item).toLowerCase())
    .filter((item) => KNOWN_TYPES.has(item))
  return [...new Set(types)]
}

/**
 * The type a card wears when a package declares several.
 *
 * A package with an extension is a plugin first; only a skill-only package is
 * a skill. The desks tabs are Plugins and Skills, and a package that declares
 * both belongs to both (see `queryCatalog`), but the card still needs one name.
 */
function dominantType(types: string[]): string {
  for (const type of TYPE_ORDER) {
    if (types.includes(type)) return type
  }
  return types[0] ?? 'package'
}

function kindOfType(type: string): MarketplaceKind {
  if (type === 'skill') return 'skill'
  if (type === 'theme') return 'theme'
  if (type === 'prompt') return 'prompt'
  return 'plugin'
}

/** `owner/repo` from the row's own fields, or from an exact repository URL. */
function repoOf(row: Record<string, unknown>): string {
  const owner = text(row.repoOwner)
  const repo = text(row.repoName)
  if (owner && repo) return `${owner}/${repo}`
  const match = /^https?:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\/?$/i.exec(text(row.repoUrl))
  return match ? `${match[1]}/${match[2]}` : ''
}

/** One index row in the shape every marketplace surface already reads. */
export function entryFromIndexRow(row: unknown): MarketplaceEntry | null {
  if (!row || typeof row !== 'object') return null
  const record = row as Record<string, unknown>
  const name = text(record.name)
  if (!isValidNpmPackageName(name)) return null
  const types = packageTypes(record.types)
  const dominant = dominantType(types)
  const repo = repoOf(record)
  const categories = Array.isArray(record.categories)
    ? [...new Set(record.categories.map((item) => text(item)).filter(Boolean))]
    : []
  const author = text(record.author) || (repo ? repo.slice(0, repo.indexOf('/')) : '')
  const version = text(record.version)
  return {
    id: name,
    kind: kindOfType(dominant),
    name,
    repo,
    // The package page this source can promise: the index itself is npm data.
    url: `https://www.npmjs.com/package/${name}`,
    description: text(record.description),
    stars: finiteNumber(record.stars) ?? 0,
    forks: 0,
    language: null,
    topics: categories,
    license: null,
    updatedAt: isoDate(record.lastPush) || isoDate(record.publishedAt),
    install: `npm:${name}`,
    npmPackage: name,
    official: name.toLowerCase().startsWith('@earendil-works/'),
    category: dominant,
    // The declared manifest types are what a tab filters on: a package can
    // declare an extension and a skill, and then it belongs to both tabs.
    tags: types.length ? types : [dominant],
    source: 'pi',
    downloads: finiteNumber(record.downloadsMonth) ?? 0,
    author,
    packageType: dominant,
    ...(version ? { version } : {})
  }
}

/**
 * Every package in an index document, keyed once by npm name.
 *
 * A row that cannot be installed is dropped rather than drawn: the card's
 * button turns into `pi install npm:<name>`, so the name has to pass npm's own
 * alphabet before it can be shown.
 */
export function normalizeIndexDocument(payload: unknown): MarketplaceEntry[] {
  if (!payload || typeof payload !== 'object') {
    throw new Error('The package index returned an unexpected document.')
  }
  const rows = (payload as { packages?: unknown }).packages
  if (!Array.isArray(rows)) {
    throw new Error('The package index returned an unexpected document.')
  }
  const seen = new Set<string>()
  const entries: MarketplaceEntry[] = []
  for (const row of rows) {
    const entry = entryFromIndexRow(row)
    if (!entry) continue
    const key = entry.id.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    entries.push(entry)
  }
  if (entries.length === 0) throw new Error('The package index listed no packages.')
  return entries
}

function inKind(entry: MarketplaceEntry, kind: MarketplaceKind): boolean {
  if (kind === 'skill') return entry.tags.includes('skill')
  if (kind === 'theme') return entry.tags.includes('theme')
  if (kind === 'prompt') return entry.tags.includes('prompt')
  // The Plugins tab is everything that carries an extension (or declares no
  // resource type at all); themes and prompts are their own tabs elsewhere.
  return entry.tags.includes('extension') || entry.tags.includes('package')
}

interface PreparedCatalog {
  length: number
  byKind: Partial<Record<MarketplaceKind, MarketplaceEntry[]>>
  sorted: Map<string, MarketplaceEntry[]>
  updatedAtMs: WeakMap<MarketplaceEntry, number>
  haystacks: WeakMap<MarketplaceEntry, string>
}

const preparedCatalogs = new WeakMap<MarketplaceEntry[], PreparedCatalog>()

function getPreparedCatalog(entries: MarketplaceEntry[]): PreparedCatalog {
  const cached = preparedCatalogs.get(entries)
  if (cached && cached.length === entries.length) return cached
  const prepared: PreparedCatalog = {
    length: entries.length,
    byKind: {},
    sorted: new Map(),
    updatedAtMs: new WeakMap(),
    haystacks: new WeakMap()
  }
  preparedCatalogs.set(entries, prepared)
  return prepared
}

function getUpdatedAtMs(prepared: PreparedCatalog, entry: MarketplaceEntry): number {
  let ms = prepared.updatedAtMs.get(entry)
  if (ms === undefined) {
    ms = Date.parse(entry.updatedAt) || 0
    prepared.updatedAtMs.set(entry, ms)
  }
  return ms
}

function getHaystack(prepared: PreparedCatalog, entry: MarketplaceEntry): string {
  let haystack = prepared.haystacks.get(entry)
  if (haystack === undefined) {
    haystack = [
      entry.name,
      entry.description,
      entry.repo,
      entry.author ?? '',
      entry.category,
      ...entry.topics,
      ...entry.tags
    ]
      .join('\n')
      .toLowerCase()
    prepared.haystacks.set(entry, haystack)
  }
  return haystack
}

function getSortedKindEntries(
  prepared: PreparedCatalog,
  entries: MarketplaceEntry[],
  kind: MarketplaceKind,
  sort: MarketplaceSort
): MarketplaceEntry[] {
  const cacheKey = `${kind}:${sort}`
  const cached = prepared.sorted.get(cacheKey)
  if (cached) return cached

  let kindEntries = prepared.byKind[kind]
  if (!kindEntries) {
    kindEntries = entries.filter((entry) => inKind(entry, kind))
    prepared.byKind[kind] = kindEntries
  }

  const sorted = [...kindEntries]
  if (sort === 'name') {
    sorted.sort((left, right) => collator.compare(left.name, right.name))
  } else if (sort === 'updated') {
    // Parse each entry's timestamp once in O(n) instead of calling Date.parse
    // O(n log n) times inside Array.prototype.sort.
    for (const entry of sorted) getUpdatedAtMs(prepared, entry)
    sorted.sort(
      (left, right) =>
        (prepared.updatedAtMs.get(right) ?? 0) - (prepared.updatedAtMs.get(left) ?? 0) ||
        collator.compare(left.name, right.name)
    )
  } else if (sort === 'stars') {
    sorted.sort(
      (left, right) => right.stars - left.stars || collator.compare(left.name, right.name)
    )
  } else {
    sorted.sort(
      (left, right) =>
        (right.downloads ?? 0) - (left.downloads ?? 0) || collator.compare(left.name, right.name)
    )
  }
  prepared.sorted.set(cacheKey, sorted)
  return sorted
}

/** One page of the index, with search, type and sort applied locally. */
export function queryCatalog(
  entries: MarketplaceEntry[],
  query: PiCatalogQuery = {}
): PiCatalogPage {
  const kind = query.kind ?? 'plugin'
  const sort = query.sort ?? 'downloads'
  const page = Math.max(1, Math.floor(query.page ?? 1))
  const tokens = (query.query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  const prepared = getPreparedCatalog(entries)
  const sortedKind = getSortedKindEntries(prepared, entries, kind, sort)
  // Filtering an already-sorted array preserves the exact sort order without
  // re-sorting or invoking Intl.Collator on every search keystroke.
  const matched =
    tokens.length === 0
      ? sortedKind
      : sortedKind.filter((entry) => {
          const haystack = getHaystack(prepared, entry)
          return tokens.every((token) => haystack.includes(token))
        })
  const start = (page - 1) * PAGE_SIZE
  // A package that declares both an extension and a skill is listed on both
  // tabs; on the Skills tab the card is a skill, and its Use action should say
  // so. The page's copy carries the kind the reader is looking at.
  return {
    entries: matched.slice(start, start + PAGE_SIZE).map((entry) =>
      entry.kind === kind ? entry : { ...entry, kind }
    ),
    total: matched.length,
    page,
    pageSize: PAGE_SIZE
  }
}

function isStoredEntry(value: unknown): value is MarketplaceEntry {
  if (!value || typeof value !== 'object') return false
  const entry = value as Partial<MarketplaceEntry>
  return (
    typeof entry.id === 'string' &&
    typeof entry.name === 'string' &&
    isValidNpmPackageName(entry.name) &&
    // A disk copy names its own install source; it must be the one this
    // module builds, or a tampered cache could show a different command in
    // the install confirmation than the card would run.
    entry.install === `npm:${entry.name}` &&
    Array.isArray(entry.tags) &&
    Array.isArray(entry.topics)
  )
}

/**
 * Read the last index once, before the first request. It is async: the
 * document is megabytes, and it must not block the window's IPC.
 */
function loadDiskCache(): Promise<void> {
  if (!diskLoad) {
    diskLoad = readDiskCache().catch(() => {
      // No cache yet, or a document from a different version: start cold.
    })
  }
  return diskLoad
}

async function readDiskCache(): Promise<void> {
  if (!cacheFile) return
  const file = cacheFile
  const stat = await fs.stat(file)
  if (!stat.isFile() || stat.size > MAX_RESPONSE_BYTES) return
  const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as {
    version?: unknown
    fetchedAt?: unknown
    etag?: unknown
    lastModified?: unknown
    entries?: unknown
  }
  if (parsed.version !== 1 || typeof parsed.fetchedAt !== 'number') return
  if (!Array.isArray(parsed.entries)) return
  if (Date.now() - parsed.fetchedAt > MAX_STALE_MS) return
  const entries = parsed.entries.filter(isStoredEntry)
  if (entries.length === 0) return
  index = {
    at: parsed.fetchedAt,
    etag: typeof parsed.etag === 'string' ? parsed.etag : null,
    lastModified: typeof parsed.lastModified === 'string' ? parsed.lastModified : null,
    entries
  }
}

/** Write the index in the background; a query never waits on the disk. */
function persist(entries: MarketplaceEntry[]): void {
  if (!cacheFile) return
  const file = cacheFile
  const payload = JSON.stringify({
    version: 1,
    fetchedAt: index?.at ?? Date.now(),
    etag: index?.etag ?? null,
    lastModified: index?.lastModified ?? null,
    entries
  })
  writeChain = writeChain
    .then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true })
      const temp = `${file}.tmp`
      await fs.writeFile(temp, payload, 'utf8')
      await fs.rename(temp, file)
    })
    .catch(() => {})
}

async function readBoundedBody(response: Response): Promise<string> {
  const contentLength = response.headers?.get?.('content-length')
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > MAX_RESPONSE_BYTES) {
    throw new Error('The package index was larger than 24 MB.')
  }
  const reader = response.body?.getReader()
  if (!reader) return response.text()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      bytes += value.byteLength
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {})
        throw new Error('The package index was larger than 24 MB.')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const decoder = new TextDecoder()
  return chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join('') + decoder.decode()
}

interface DownloadedIndex {
  entries: MarketplaceEntry[]
  etag: string | null
  lastModified: string | null
  notModified: boolean
}

async function downloadIndex(): Promise<DownloadedIndex> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': USER_AGENT
  }
  if (index?.etag) headers['If-None-Match'] = index.etag
  if (index?.lastModified) headers['If-Modified-Since'] = index.lastModified

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetch(NPM_CATALOG_INDEX_URL, {
      headers,
      signal: controller.signal
    })
  } catch (error) {
    throw new Error('The package index could not be reached. Check the network and try again.', {
      cause: error
    })
  } finally {
    clearTimeout(timer)
  }

  if (response.status === 304) {
    return {
      entries: [],
      etag: index?.etag ?? null,
      lastModified: index?.lastModified ?? null,
      notModified: true
    }
  }
  if (!response.ok) throw new Error(`The package index answered HTTP ${response.status}.`)

  const body = await readBoundedBody(response)
  let payload: unknown
  try {
    payload = JSON.parse(body)
  } catch {
    throw new Error('The package index returned an unexpected document.')
  }
  return {
    entries: normalizeIndexDocument(payload),
    etag: response.headers?.get?.('etag') ?? null,
    lastModified: response.headers?.get?.('last-modified') ?? null,
    notModified: false
  }
}

/** One refresh at a time, even when a prefetch and a click ask together. */
function refresh(): Promise<CatalogIndex> {
  if (inFlight) return inFlight
  const request = (async () => {
    const downloaded = await downloadIndex()
    const now = Date.now()
    if (downloaded.notModified) {
      if (!index) {
        throw new Error('The package index answered a conditional request without a copy.')
      }
      index = { ...index, at: now }
    } else {
      index = {
        at: now,
        etag: downloaded.etag,
        lastModified: downloaded.lastModified,
        entries: downloaded.entries
      }
    }
    // A 304 still moves `fetchedAt`: the disk copy stays a warm start rather
    // than aging out after a week of revalidations.
    persist(index.entries)
    return index
  })()
  inFlight = request
  const settle = (): void => {
    if (inFlight === request) inFlight = null
  }
  void request.then(settle, settle)
  return request
}

/**
 * One page of the package catalog.
 *
 * A fresh index answers without the network. A stale one is painted at once
 * while a fresh copy is fetched for the next query; a manual refresh (`force`)
 * waits for the network instead. A failed refresh keeps the kept index: a shop
 * showing yesterday's catalog is better than an empty error screen.
 */
export async function fetchNpmCatalog(query: PiCatalogQuery = {}): Promise<PiCatalogPage> {
  await loadDiskCache()
  const force = query.force === true
  if (!force && index && Date.now() - index.at < CACHE_TTL_MS) {
    return queryCatalog(index.entries, query)
  }
  if (!force && index) {
    void refresh().catch(() => {})
    return queryCatalog(index.entries, query)
  }
  try {
    const fresh = await refresh()
    return queryCatalog(fresh.entries, query)
  } catch (error) {
    if (index) return queryCatalog(index.entries, query)
    throw error
  }
}
