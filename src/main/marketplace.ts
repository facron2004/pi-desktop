import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app } from 'electron'
import { findOfficialListing, officialMarketplaceEntries } from '@shared/official-catalog'
import { isValidNpmPackageName, marketplaceEntryKeys } from '@shared/marketplace'
import type {
  CreateResourceInput,
  ManagedPackage,
  ManagedPackageSkill,
  MarketplaceActionResult,
  MarketplaceEntry,
  MarketplaceInstallResult,
  MarketplaceSnapshot
} from '@shared/marketplace'
import { MARKETPLACE_SNAPSHOT } from '@shared/marketplace-data'
import { findLocalPackage } from './local-packages'
import { runPiCli } from './pi/cli'
import { properLockfile } from './proper-lockfile'
import {
  isBlockedWindowsExternalPath,
  isPathWithin,
  openWorkspaceFile,
  resolveWorkspacePath,
  withoutWindowsNamespacePrefix
} from './workspace-files'

/** Cache file under the Electron userData directory holding the last refresh. */
export const MARKETPLACE_CACHE_FILE = 'marketplace-cache.json'

/** GitHub search queries. Kept to four topic searches: the unauthenticated API
 *  allows ten requests a minute, and a broader search such as
 *  `topic:pi-coding-agent` finds coding agents that are not Pi packages at all. */
const GITHUB_SEARCH_QUERIES = [
  'topic:pi-package',
  'topic:pi-extension',
  'topic:pi-skill',
  'topic:pi-skills'
]

const GITHUB_HEADERS: Record<string, string> = {
  Accept: 'application/vnd.github+json',
  'User-Agent': 'pi-desktop-marketplace',
  'X-GitHub-Api-Version': '2022-11-28'
}

/** Stars a repository needs before a refresh may add it to the marketplace. */
const DEFAULT_MIN_STARS = 100
export const MAX_MARKETPLACE_RESPONSE_BYTES = 2 * 1024 * 1024
const MAX_MARKETPLACE_CACHE_BYTES = 4 * 1024 * 1024
const MAX_MARKETPLACE_SETTINGS_BYTES = 8 * 1024 * 1024

/** How long `pi install` or a skill collection clone may take. A package with
 *  hundreds of transitive dependencies can spend minutes in npm's reify step. */
const INSTALL_TIMEOUT_MS = 300000

/** The cache file's on-disk shape. */
export interface MarketplaceCache {
  fetchedAt: string
  entries: MarketplaceEntry[]
}

export interface MarketplaceInstallOptions {
  cwd?: string
  customPiPath?: string
  /** Receives the CLI's output as it arrives, for a dialog that shows progress. */
  onProgress?: (chunk: string) => void
}

export type MarketplaceInstallSource = 'npm' | 'git' | 'skills'

type PackageScope = 'user' | 'project'

/** The four resource filters Pi uses to express a disabled package. */
const PACKAGE_FILTER_KEYS = ['extensions', 'skills', 'prompts', 'themes'] as const

/** The workspace the last `listManagedPackages` call read, used by the
 *  project-scope set/remove actions whose IPC signature carries only the id. */
let managedWorkspacePath: string | undefined

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function cloneEntry(entry: MarketplaceEntry): MarketplaceEntry {
  return { ...entry, topics: [...entry.topics], tags: [...entry.tags] }
}

function effectiveMinStars(snapshot: MarketplaceSnapshot): number {
  return Number.isFinite(snapshot.minStars) && snapshot.minStars > 0
    ? snapshot.minStars
    : DEFAULT_MIN_STARS
}

/**
 * What kind of install command an entry carries.
 *
 * `npm:` and `git:github.com/` are handled by the Pi CLI. `skills:` points at a
 * plain skill collection with no package manifest, which has to be cloned into
 * Pi's own skills directory. Anything else is rejected before it reaches a
 * process: an entry's source never comes from the renderer.
 */
const REPO_SEGMENT = /^[A-Za-z0-9_.-]+$/

/** A repository path segment must not be a dot segment (`.` / `..`). */
function isRepoSegment(value: string): boolean {
  return REPO_SEGMENT.test(value) && value !== '.' && value !== '..'
}

const NPM_SAFE_VERSION = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/

function isSafeNpmSpecifier(specifier: string): boolean {
  if (!specifier || specifier.length > 280) return false
  let name = specifier
  let version: string | undefined
  if (specifier.startsWith('@')) {
    const slash = specifier.indexOf('/')
    if (slash < 0) return false
    const at = specifier.indexOf('@', slash + 1)
    if (at >= 0) {
      name = specifier.slice(0, at)
      version = specifier.slice(at + 1)
    }
  } else {
    const at = specifier.indexOf('@')
    if (at >= 0) {
      name = specifier.slice(0, at)
      version = specifier.slice(at + 1)
    }
  }
  if (!isValidNpmPackageName(name)) return false
  if (version !== undefined && !NPM_SAFE_VERSION.test(version)) return false
  return true
}

function isSafeHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

export function installSourceKind(source: string): MarketplaceInstallSource | null {
  const value = source.trim()
  if (value.startsWith('npm:') && isSafeNpmSpecifier(value.slice('npm:'.length))) return 'npm'
  const git = /^git:github\.com\/([^/]+)\/([^/]+)$/.exec(value)
  if (git && isRepoSegment(git[1]) && isRepoSegment(git[2])) return 'git'
  const skills = /^skills:github\.com\/([^/]+)\/([^/]+)$/.exec(value)
  if (skills && isRepoSegment(skills[1]) && isRepoSegment(skills[2])) return 'skills'
  return null
}

/**
 * Canonical spelling of a package source read from Pi's `packages` setting.
 *
 * Settings collect whatever install command the user typed, so the same
 * repository can appear as `git:github.com/owner/repo@main`,
 * `https://github.com/owner/repo/` or a plain `npm:` package. Marketplace
 * entries use one spelling of each; this helper turns a settings value into
 * that spelling, or null when the source is not a GitHub repository.
 */
export function normaliseInstalledSource(source: string): string | null {
  if (typeof source !== 'string') return null
  let value = source.trim()
  if (!value) return null
  value = value.replace(/\/+$/, '')

  if (value.startsWith('npm:')) {
    const name = value.slice('npm:'.length)
    return name ? `npm:${name}` : null
  }

  const direct = /^git:github\.com\/(.+)$/i.exec(value)
  const url = /^https?:\/\/(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)(?:[?#].*)?$/i.exec(value)
  const skills = /^skills:github\.com\/(.+)$/i.exec(value)
  if (!direct && !url && !skills) return null

  let owner: string
  let repo: string
  let prefix = 'git:github.com'
  if (direct) {
    const parts = direct[1].split('/')
    owner = parts[0]
    repo = parts.slice(1).join('/')
  } else if (url) {
    owner = url[1]
    repo = url[2]
  } else {
    const parts = skills ? skills[1].split('/') : []
    owner = parts[0] ?? ''
    repo = parts.slice(1).join('/')
    prefix = 'skills:github.com'
  }

  // A `@ref` suffix and a `.git` suffix name the same repository.
  const at = repo.indexOf('@')
  if (at >= 0) repo = repo.slice(0, at)
  repo = repo.replace(/\.git$/i, '')
  owner = owner.replace(/\.git$/i, '')
  if (!owner || !repo || !isRepoSegment(owner) || !isRepoSegment(repo)) return null
  return `${prefix}/${owner}/${repo}`
}

function isMarketplaceEntry(value: unknown): value is MarketplaceEntry {
  if (!isRecord(value)) return false
  return (
    typeof value.id === 'string' &&
    value.id.includes('/') &&
    (value.kind === 'plugin' || value.kind === 'skill') &&
    typeof value.name === 'string' &&
    typeof value.repo === 'string' &&
    isSafeHttpsUrl(value.url) &&
    typeof value.description === 'string' &&
    finiteNumber(value.stars) !== null &&
    finiteNumber(value.forks) !== null &&
    (typeof value.language === 'string' || value.language === null) &&
    Array.isArray(value.topics) &&
    value.topics.every((topic) => typeof topic === 'string') &&
    (typeof value.license === 'string' || value.license === null) &&
    typeof value.updatedAt === 'string' &&
    typeof value.install === 'string' &&
    (typeof value.npmPackage === 'string' || value.npmPackage === null) &&
    typeof value.official === 'boolean' &&
    typeof value.category === 'string' &&
    Array.isArray(value.tags) &&
    value.tags.every((tag) => typeof tag === 'string')
  )
}

/**
 * Merge a live snapshot over the curated one.
 *
 * Curated copy wins for every field that describes the entry — description,
 * category, tags, install command, official mark. GitHub wins for the numbers
 * that change: stars, forks, language and the last push date. Repositories the
 * bundle does not know yet are appended when they clear the curated star bar.
 */
export function mergeMarketplaceSnapshot(
  base: MarketplaceSnapshot,
  live: MarketplaceSnapshot
): MarketplaceSnapshot {
  const minStars = effectiveMinStars(base)
  const liveById = new Map<string, MarketplaceEntry>()
  for (const entry of live.entries) liveById.set(entry.id.toLowerCase(), entry)

  const curatedIds = new Set<string>()
  const entries = base.entries.map((entry) => {
    const key = entry.id.toLowerCase()
    curatedIds.add(key)
    const fresh = liveById.get(key)
    if (!fresh) return cloneEntry(entry)
    return {
      ...cloneEntry(entry),
      stars: fresh.stars,
      forks: fresh.forks,
      language: fresh.language,
      updatedAt: fresh.updatedAt || entry.updatedAt
    }
  })

  const additions: MarketplaceEntry[] = []
  const addedIds = new Set<string>()
  const candidates = live.entries
    .filter(
      (entry) =>
        !curatedIds.has(entry.id.toLowerCase()) &&
        entry.stars >= minStars &&
        installSourceKind(entry.install) !== null
    )
    .sort((left, right) => right.stars - left.stars || left.name.localeCompare(right.name))
  for (const entry of candidates) {
    const key = entry.id.toLowerCase()
    if (addedIds.has(key)) continue
    addedIds.add(key)
    additions.push(cloneEntry(entry))
  }

  return {
    generatedAt: live.generatedAt || base.generatedAt,
    source: 'github',
    minStars,
    entries: [...entries, ...additions],
    live: true
  }
}

function readMarketplaceCache(userDataDir: string): MarketplaceCache | null {
  try {
    const file = path.join(userDataDir, MARKETPLACE_CACHE_FILE)
    const stats = statSync(file)
    if (!stats.isFile() || stats.size > MAX_MARKETPLACE_CACHE_BYTES) return null
    const raw = readFileSync(file, 'utf8')
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (
      !isRecord(parsed) ||
      typeof parsed.fetchedAt !== 'string' ||
      !parsed.fetchedAt.trim() ||
      !Array.isArray(parsed.entries)
    ) {
      return null
    }
    return {
      fetchedAt: parsed.fetchedAt,
      entries: parsed.entries.filter(isMarketplaceEntry)
    }
  } catch {
    // A missing or corrupt cache is not an error: the bundle is the snapshot.
    return null
  }
}

function writeMarketplaceCache(userDataDir: string, snapshot: MarketplaceSnapshot): void {
  const file = path.join(userDataDir, MARKETPLACE_CACHE_FILE)
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    mkdirSync(userDataDir, { recursive: true })
    const payload: MarketplaceCache = {
      fetchedAt: snapshot.generatedAt,
      entries: snapshot.entries
    }
    writeFileSync(temporary, JSON.stringify(payload, null, 2), 'utf8')
    renameSync(temporary, file)
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* the temporary file may not exist */ }
    // The refreshed snapshot is still useful for this session even when the
    // cache cannot be written (read-only profile, disk full, ...).
    console.error('[pi-desktop] failed to write marketplace cache:', error)
  }
}

/**
 * The bundled snapshot, with the last cached refresh layered over it.
 *
 * `userDataDir` is injectable so tests and the screenshot harness can point at
 * a throwaway profile. The cache is advisory: every curated entry survives it.
 */
export async function listMarketplace(
  userDataDir: string = app.getPath('userData')
): Promise<MarketplaceSnapshot> {
  const cache = readMarketplaceCache(userDataDir)
  if (!cache) {
    return { ...MARKETPLACE_SNAPSHOT, entries: MARKETPLACE_SNAPSHOT.entries.map(cloneEntry) }
  }
  return mergeMarketplaceSnapshot(MARKETPLACE_SNAPSHOT, {
    generatedAt: cache.fetchedAt,
    source: 'github',
    minStars: effectiveMinStars(MARKETPLACE_SNAPSHOT),
    entries: cache.entries,
    live: true
  })
}

/** Read package sources from a parsed Pi settings file. */
function packageSources(parsed: Record<string, unknown> | null): string[] {
  if (!parsed || !Array.isArray(parsed.packages)) return []
  const sources: string[] = []
  for (const item of parsed.packages) {
    if (typeof item === 'string') {
      sources.push(item)
    } else if (isRecord(item)) {
      if (typeof item.source === 'string') sources.push(item.source)
      else if (typeof item.package === 'string') sources.push(item.package)
    }
  }
  return sources
}

/** A skill collection counts as installed when its clone has a `.git` child or
 *  a `SKILL.md` at the repository root or one directory below it. */
function hasInstalledSkillDirectory(agentDir: string, repo: string): boolean {
  const target = path.join(agentDir, 'skills', repo)
  try {
    if (!statSync(target).isDirectory()) return false
    if (existsSync(path.join(target, '.git'))) return true
    if (existsSync(path.join(target, 'SKILL.md'))) return true
    for (const child of readdirSync(target, { withFileTypes: true })) {
      if (!child.isDirectory()) continue
      if (existsSync(path.join(target, child.name, 'SKILL.md'))) return true
    }
  } catch {
    return false
  }
  return false
}

/**
 * A plain skill collection is installed when its clone sits under the agent's
 * skills directory. Both the bundled snapshot and the official shelf name
 * such collections, so a curated clone (anthropics/skills, vercel-labs/…)
 * has to be matched here too — it never appears in `settings.packages`.
 */
function addInstalledSkillCollectionKeys(
  entries: readonly MarketplaceEntry[],
  agentDir: string,
  keys: Set<string>
): void {
  for (const entry of entries) {
    if (entry.kind !== 'skill' || !/^skills:github\.com\//i.test(entry.install.trim())) continue
    const source = /^skills:github\.com\/([^/]+)\/([^/]+)$/i.exec(entry.install.trim())
    if (!source) continue
    const [, owner, repo] = source
    if (isRepoSegment(owner) && isRepoSegment(repo) && hasInstalledSkillCollection(agentDir, owner, repo)) {
      addMarketplaceEntryKeys(keys, entry)
    }
  }
}

/** A collection is cloned under `<owner>__<repo>`, so two repositories both
 *  named `skills` (mattpocock/skills, anthropics/skills) cannot collide. */
export function skillCollectionFolder(owner: string, repo: string): string {
  return `${owner}__${repo}`
}

function hasInstalledSkillCollection(agentDir: string, owner: string, repo: string): boolean {
  if (hasInstalledSkillDirectory(agentDir, skillCollectionFolder(owner, repo))) return true
  // Builds before the owner-qualified folder cloned into skills/<repo>.
  // Accept such a clone only when its remote (if any) names this repository;
  // otherwise two collections called `skills` would both claim it.
  if (!hasInstalledSkillDirectory(agentDir, repo)) return false
  const gitPath = path.join(agentDir, 'skills', repo, '.git')
  if (!existsSync(gitPath)) return true
  try {
    const config = readFileSync(path.join(gitPath, 'config'), 'utf8')
    const urls = [...config.matchAll(/^\s*url\s*=\s*(.+?)\s*$/gm)].map((match) => match[1])
    if (urls.length === 0) return false
    return urls.some((url) => {
      const normalized = url
        .trim()
        .replace(/[?#].*$/, '')
        .replace(/\/+$/, '')
        .replace(/\.git$/i, '')
      const remote = /github\.com[/:]([^/\s]+)\/([^\s/]+)$/i.exec(normalized)
      return (
        remote !== null &&
        remote[1].toLowerCase() === owner.toLowerCase() &&
        remote[2].toLowerCase() === repo.toLowerCase()
      )
    })
  } catch {
    // A git clone whose config cannot be read is not trusted to belong to
    // either same-named repository.
    return false
  }
}

/**
 * Every spelling one installed package can be recognized by.
 *
 * A live catalog entry's id is its npm package name, while a bundled snapshot
 * entry uses `owner/repo`; the same package therefore answers to several
 * names. Store the canonical install source, the npm package name and the
 * GitHub path so a card can match whichever shape it renders.
 */
function addInstalledPackageKeys(keys: Set<string>, source: string): void {
  const normalized = normaliseInstalledSource(source)
  const npmName = npmNameFromSource(source)
  if (normalized) keys.add(normalized.toLowerCase())
  if (npmName) {
    keys.add(npmName.toLowerCase())
    keys.add(`npm:${npmName}`.toLowerCase())
  }
  // A package installed from a folder is stored by its path. A local shop
  // card's install source is the same resolved path, so the settled path is
  // the key that lets that card read as installed after a restart.
  const local = source.trim().toLowerCase().startsWith('file:')
    ? source.trim().slice('file:'.length).trim()
    : source
  if (path.isAbsolute(local)) keys.add(path.resolve(local).toLowerCase())
  const repo = normalized?.startsWith('git:github.com/')
    ? normalized.slice('git:github.com/'.length)
    : normalized?.startsWith('skills:github.com/')
      ? normalized.slice('skills:github.com/'.length)
      : null
  if (repo) keys.add(repo.toLowerCase())
}

/** Every spelling a bundled entry can be matched by, npm name included. */
function addMarketplaceEntryKeys(keys: Set<string>, entry: MarketplaceEntry): void {
  for (const key of marketplaceEntryKeys(entry)) keys.add(key)
}

/**
 * Identifiers of the packages Pi already has installed, read from the agent
 * settings and the optional project settings. `skills:` entries are also
 * detected from the clone in the agent's skills directory, because they never
 * appear in the `packages` list.
 *
 * The result is not limited to entries of the bundled snapshot: the page
 * renders Pi's live catalog, where most installed packages never appear in
 * that snapshot. It returns every match key instead of entry ids, so the
 * renderer can recognize a package by its npm name, install source or repo.
 */
export async function listInstalledMarketplaceIds(
  options: { cwd?: string; userDataDir?: string; trustProject?: boolean } = {}
): Promise<string[]> {
  const agentDir = agentDirectory()
  const installedSources: string[] = []
  const userSettings = readSettingsDocument(path.join(agentDir, 'settings.json'))
  installedSources.push(...packageSources(userSettings))
  const projectBoundary =
    options.trustProject === true ? resolveProjectBoundarySync(options.cwd) : null
  if (projectBoundary) {
    const projectSettings = await readWorkspaceSettingsDocument(projectBoundary.lexicalRoot, '.pi/settings.json')
    installedSources.push(...packageSources(projectSettings?.document ?? null))
  }

  const keys = new Set<string>()
  for (const source of installedSources) addInstalledPackageKeys(keys, source)

  // Keep the bundled snapshot's own `owner/repo` ids too. A package installed
  // by its npm name may still be known to older consumers by that id.
  for (const entry of MARKETPLACE_SNAPSHOT.entries) {
    if (marketplaceEntryKeys(entry).some((key) => keys.has(key))) {
      addMarketplaceEntryKeys(keys, entry)
    }
  }

  // Plain skill collections have no `packages` entry; the clone itself is the
  // only installation mark. They are named by both catalogs.
  addInstalledSkillCollectionKeys(MARKETPLACE_SNAPSHOT.entries, agentDir, keys)
  addInstalledSkillCollectionKeys(officialMarketplaceEntries(), agentDir, keys)
  return [...keys]
}

/** The source string of one `packages` entry, or null when the entry is unusable. */
function packageSourceOf(value: unknown): string | null {
  if (typeof value === 'string') {
    const source = value.trim()
    return source || null
  }
  if (!isRecord(value)) return null
  const source =
    typeof value.source === 'string' && value.source.trim()
      ? value.source
      : typeof value.package === 'string'
        ? value.package
        : ''
  const trimmed = source.trim()
  return trimmed || null
}

function parseSettingsDocument(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function readSettingsDocument(file: string): Record<string, unknown> | null {
  try {
    const stats = statSync(file)
    if (!stats.isFile() || stats.size > MAX_MARKETPLACE_SETTINGS_BYTES) return null
    return parseSettingsDocument(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

async function readWorkspaceSettingsDocument(
  root: string,
  relative: string
): Promise<{ target: string; document: Record<string, unknown> | null } | null> {
  const opened = await openWorkspaceFile(root, relative)
  if (!opened) return null
  try {
    const stats = await opened.handle.stat()
    if (!stats.isFile() || stats.size > MAX_MARKETPLACE_SETTINGS_BYTES) {
      return { target: opened.target, document: null }
    }

    const chunks: Buffer[] = []
    const buffer = Buffer.allocUnsafe(64 * 1024)
    let size = 0
    while (size <= MAX_MARKETPLACE_SETTINGS_BYTES) {
      const length = Math.min(buffer.length, MAX_MARKETPLACE_SETTINGS_BYTES + 1 - size)
      const { bytesRead } = await opened.handle.read(buffer, 0, length, null)
      if (bytesRead === 0) break
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)))
      size += bytesRead
    }
    if (size > MAX_MARKETPLACE_SETTINGS_BYTES) {
      return { target: opened.target, document: null }
    }
    return {
      target: opened.target,
      document: parseSettingsDocument(Buffer.concat(chunks, size).toString('utf8'))
    }
  } catch {
    return { target: opened.target, document: null }
  } finally {
    await opened.handle.close().catch(() => {})
  }
}

function readPackageEntries(document: Record<string, unknown> | null): unknown[] {
  return document && Array.isArray(document.packages) ? document.packages : []
}

/**
 * Pi's disable representation keeps the package in the list with every
 * resource filter empty. A single omitted filter means the package is still
 * loading that resource type, so only all four present-and-empty disables it.
 */
function isDisabledPackageEntry(value: unknown): boolean {
  if (!isRecord(value)) return false
  return PACKAGE_FILTER_KEYS.every((key) => {
    const filter = value[key]
    return Array.isArray(filter) && filter.length === 0
  })
}

/** npm package name behind a settings source, including scoped names and a
 *  version suffix. Bare names (the `{ package }` form) are accepted too. */
function npmNameFromSource(source: string): string | null {
  let value = source.trim()
  if (!value) return null
  const lower = value.toLowerCase()
  if (lower.startsWith('npm:')) {
    value = value.slice('npm:'.length)
  } else if (
    lower.startsWith('git:') ||
    lower.startsWith('skills:') ||
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('github.com/') ||
    lower.startsWith('www.github.com/') ||
    lower.startsWith('file:') ||
    value.startsWith('.') ||
    value.startsWith('/') ||
    value.includes('\\')
  ) {
    return null
  }
  if (value.startsWith('@')) {
    const slash = value.indexOf('/')
    if (slash < 0) return null
    const name = `${value.slice(0, slash + 1)}${value.slice(slash + 1).split('@')[0]}`
    return name || null
  }
  if (value.includes('/')) return null
  return value.split('@')[0] || null
}

function managedPackageName(source: string): string {
  const value = source.trim()
  if (value.toLowerCase().startsWith('npm:')) return npmNameFromSource(value) ?? value
  const normalized = normaliseInstalledSource(value)
  if (normalized?.startsWith('git:github.com/')) {
    const repo = normalized.slice('git:github.com/'.length)
    return repo.split('/').pop() || repo
  }
  if (normalized?.startsWith('skills:github.com/')) {
    const repo = normalized.slice('skills:github.com/'.length)
    return repo.split('/').pop() || repo
  }
  const npmName = npmNameFromSource(value)
  if (npmName) return npmName
  const cleaned = value.replace(/\/+$/, '').replace(/\.git$/i, '')
  return cleaned.split('/').pop() || cleaned || value
}

function findMarketplaceEntryForSource(source: string): MarketplaceEntry | undefined {
  const normalized = normaliseInstalledSource(source)?.toLowerCase()
  const npmName = npmNameFromSource(source)?.toLowerCase()
  const gitRepo = normalized?.startsWith('git:github.com/')
    ? normalized.slice('git:github.com/'.length)
    : undefined
  return MARKETPLACE_SNAPSHOT.entries.find((entry) => {
    const entryInstall = normaliseInstalledSource(entry.install)?.toLowerCase()
    if (normalized && entryInstall && normalized === entryInstall) return true
    if (entry.npmPackage && npmName && entry.npmPackage.toLowerCase() === npmName) return true
    if (gitRepo && entry.repo && entry.repo.toLowerCase() === gitRepo) return true
    return false
  })
}

function managedPackageKind(
  source: string,
  name: string,
  matched: MarketplaceEntry | undefined
): ManagedPackage['kind'] {
  if (matched) {
    return matched.kind === 'skill' ? 'skill' : matched.kind === 'plugin' ? 'plugin' : 'package'
  }
  if (/skill/i.test(`${source} ${name}`)) return 'skill'
  // An npm package outside the curated snapshot is still a package; a git
  // repository is treated as a plugin unless its name says skill.
  if (npmNameFromSource(source) !== null) return 'package'
  return 'plugin'
}

function packageSettingsFile(scope: PackageScope, workspacePath?: string): string | null {
  if (scope === 'user') return path.join(agentDirectory(), 'settings.json')
  const workspace = workspacePath && workspacePath.trim() ? path.resolve(workspacePath.trim()) : ''
  return workspace ? path.join(workspace, '.pi', 'settings.json') : null
}

function parseManagedPackageId(id: string): { scope: PackageScope; source: string } | null {
  if (typeof id !== 'string') return null
  const colon = id.indexOf(':')
  if (colon <= 0) return null
  const scope = id.slice(0, colon)
  const source = id.slice(colon + 1).trim()
  if ((scope !== 'user' && scope !== 'project') || !source) return null
  return { scope, source }
}

function writeSettingsDocument(file: string, document: Record<string, unknown>): void {
  mkdirSync(path.dirname(file), { recursive: true })
  const target = existsSync(file) ? realpathSync(file) : file
  const temporary = `${target}.${randomUUID()}.tmp`
  const mode = existsSync(target) ? statSync(target).mode & 0o7777 : 0o600
  try {
    writeFileSync(temporary, JSON.stringify(document, null, 2), { encoding: 'utf8', mode })
    renameSync(temporary, target)
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* the temporary file may not exist */ }
    throw error
  }
}

async function writeWorkspaceSettingsDocument(
  root: string,
  relative: string,
  target: string,
  document: Record<string, unknown>
): Promise<void> {
  const currentTarget = await resolveWorkspacePath(root, relative)
  if (currentTarget !== target) throw new Error('The project package settings changed while it was being updated.')

  const temporary = `${target}.${randomUUID()}.tmp`
  const mode = statSync(target).mode & 0o7777
  try {
    writeFileSync(temporary, JSON.stringify(document, null, 2), { encoding: 'utf8', mode })
    const latestTarget = await resolveWorkspacePath(root, relative)
    if (latestTarget !== target) {
      throw new Error('The project package settings changed while it was being updated.')
    }
    renameSync(temporary, target)
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* the temporary file may not exist */ }
    throw error
  }
}

/** Coordinate package edits with Pi and the desktop's other settings writers. */
async function withPackageSettingsLock<T>(
  file: string,
  operation: () => Promise<T> | T
): Promise<T> {
  // Pi's settings manager uses realpath:false for both settings files.
  const release = await properLockfile.lock(file, {
    realpath: false,
    retries: { retries: 10, minTimeout: 10, maxTimeout: 40, factor: 2 }
  })
  try {
    return await operation()
  } finally {
    try {
      await release()
    } catch (error) {
      console.error('[pi-desktop] could not release package settings lock:', error)
    }
  }
}

function workspaceForPackageAction(cwd?: string): string | undefined {
  if (cwd !== undefined) return cwd.trim() ? path.resolve(cwd.trim()) : undefined
  return managedWorkspacePath
}

async function withPackageSettingsDocument<T>(
  scope: PackageScope,
  file: string,
  workspaceRoot: string | undefined,
  operation: (
    document: Record<string, unknown>,
    write: (document: Record<string, unknown>) => Promise<void>
  ) => Promise<T> | T
): Promise<T> {
  const unreadable = () => new Error(`Could not read the package list from ${file}.`)

  if (scope === 'project') {
    if (!workspaceRoot) throw unreadable()
    const relative = '.pi/settings.json'
    const initial = await readWorkspaceSettingsDocument(workspaceRoot, relative)
    if (!initial?.document) throw unreadable()
    return await withPackageSettingsLock(initial.target, async () => {
      const current = await readWorkspaceSettingsDocument(workspaceRoot, relative)
      if (!current?.document || current.target !== initial.target) throw unreadable()
      return operation(current.document, (document) =>
        writeWorkspaceSettingsDocument(workspaceRoot, relative, initial.target, document)
      )
    })
  }

  if (!existsSync(file)) throw unreadable()
  return await withPackageSettingsLock(file, async () => {
    const document = readSettingsDocument(file)
    if (!document) throw unreadable()
    return operation(document, async (next) => writeSettingsDocument(file, next))
  })
}

/** Bounded reads for the metadata a management row/tooltip shows. */
const PACKAGE_MANIFEST_MAX_BYTES = 512 * 1024
const SKILL_FILE_MAX_BYTES = 64 * 1024
const MAX_PACKAGE_SKILLS = 30
const MAX_PACKAGE_EXTENSIONS = 20
const MAX_SKILL_DESCRIPTION = 500

interface ProjectPathBoundary {
  lexicalRoot: string
  realRoot: string
}

/**
 * Reject raw path strings that must never reach the filesystem: null bytes,
 * UNC/network shares (`\\server\share`, `//server/share`), or Windows NT/device
 * namespace prefixes (`\\?\`, `\??\`, `\\.\`).
 */
export function isUnsafeMarketplacePathInput(candidate: string): boolean {
  const trimmed = candidate.trim()
  if (!trimmed || trimmed.includes('\0')) return true
  if (/^(?:\\\\|\/\/)/.test(trimmed)) return true
  if (/^\\\?\?\\/.test(trimmed)) return true
  return withoutWindowsNamespacePrefix(trimmed) !== trimmed
}

/**
 * Reject resolved local paths that name a Windows device, alternate data stream,
 * or non-drive/UNC target before any `stat`/`realpath` call can reach them.
 */
export function isUnsafeResolvedMarketplacePath(resolved: string): boolean {
  if (!resolved || resolved.includes('\0')) return true
  const plain = withoutWindowsNamespacePrefix(resolved)
  if (/^(?:\\\\|\/\/)/.test(plain)) return true
  if (process.platform === 'win32' && isBlockedWindowsExternalPath(plain)) return true
  return false
}

function resolveProjectBoundarySync(cwd: string | undefined): ProjectPathBoundary | null {
  if (!cwd || !cwd.trim()) return null
  const trimmed = cwd.trim()
  if (isUnsafeMarketplacePathInput(trimmed)) return null
  const lexicalRoot = path.resolve(trimmed)
  if (isUnsafeResolvedMarketplacePath(lexicalRoot)) return null
  try {
    const realRoot = (realpathSync.native ?? realpathSync)(lexicalRoot)
    if (isUnsafeResolvedMarketplacePath(realRoot)) return null
    if (!lstatSync(realRoot).isDirectory()) return null
    return { lexicalRoot, realRoot }
  } catch {
    return null
  }
}

/**
 * Resolve a local marketplace path while rejecting UNC/device paths and, when a
 * project boundary is supplied, enforcing step-by-step `lstat` + `realpathSync`
 * + `isPathWithin(realRoot, realTarget)` before touching any target bytes.
 */
function resolveContainedMarketplacePathSync(
  candidate: string,
  expectedKind: 'dir' | 'file' | 'any',
  boundary?: ProjectPathBoundary
): string | null {
  if (!candidate || isUnsafeMarketplacePathInput(candidate)) return null
  const lexical = path.resolve(candidate)
  if (isUnsafeResolvedMarketplacePath(lexical)) return null

  if (boundary) {
    const withinReal = isPathWithin(boundary.realRoot, lexical)
    const withinLexical = isPathWithin(boundary.lexicalRoot, lexical)
    if (!withinReal && !withinLexical) return null

    // Inspect each path component from the verified root downward via `lstat`
    // before calling `realpathSync`, so a symlink/junction pointing at a UNC
    // share or outside directory is refused before the OS traverses it.
    const walkBase = withinReal ? boundary.realRoot : boundary.lexicalRoot
    const rel = path.relative(walkBase, lexical)
    const segments = rel ? rel.split(/[\\/]+/).filter(Boolean) : []
    let cursor = walkBase
    for (const segment of segments) {
      cursor = path.join(cursor, segment)
      let stepStat: Stats
      try {
        stepStat = lstatSync(cursor)
      } catch {
        return null
      }
      if (stepStat.isSymbolicLink()) {
        let linkTarget: string
        try {
          linkTarget = withoutWindowsNamespacePrefix(readlinkSync(cursor))
        } catch {
          return null
        }
        if (!linkTarget || isUnsafeMarketplacePathInput(linkTarget)) return null
        const resolvedLink = path.isAbsolute(linkTarget)
          ? path.resolve(linkTarget)
          : path.resolve(path.dirname(cursor), linkTarget)
        if (isUnsafeResolvedMarketplacePath(resolvedLink)) return null
        if (!isPathWithin(boundary.realRoot, resolvedLink) && !isPathWithin(boundary.lexicalRoot, resolvedLink)) {
          return null
        }
      }
    }

    let realTarget: string
    let finalStat: Stats
    try {
      realTarget = (realpathSync.native ?? realpathSync)(lexical)
      if (isUnsafeResolvedMarketplacePath(realTarget)) return null
      if (!isPathWithin(boundary.realRoot, realTarget)) return null
      finalStat = lstatSync(realTarget)
    } catch {
      return null
    }
    if (expectedKind === 'dir' && !finalStat.isDirectory()) return null
    if (expectedKind === 'file' && !finalStat.isFile()) return null
    if (expectedKind === 'any' && !finalStat.isDirectory() && !finalStat.isFile()) return null
    return realTarget
  }

  let linkStat: Stats
  try {
    linkStat = lstatSync(lexical)
  } catch {
    return null
  }
  if (linkStat.isSymbolicLink()) {
    let linkTarget: string
    try {
      linkTarget = withoutWindowsNamespacePrefix(readlinkSync(lexical))
    } catch {
      return null
    }
    if (!linkTarget || isUnsafeMarketplacePathInput(linkTarget)) return null
    const resolvedLink = path.isAbsolute(linkTarget)
      ? path.resolve(linkTarget)
      : path.resolve(path.dirname(lexical), linkTarget)
    if (isUnsafeResolvedMarketplacePath(resolvedLink)) return null
  }

  let realTarget: string
  let finalStat: Stats
  try {
    realTarget = (realpathSync.native ?? realpathSync)(lexical)
    if (isUnsafeResolvedMarketplacePath(realTarget)) return null
    finalStat = lstatSync(realTarget)
  } catch {
    return null
  }
  if (expectedKind === 'dir' && !finalStat.isDirectory()) return null
  if (expectedKind === 'file' && !finalStat.isFile()) return null
  if (expectedKind === 'any' && !finalStat.isDirectory() && !finalStat.isFile()) return null
  return linkStat.isSymbolicLink() ? realTarget : lexical
}

function readBoundedText(
  file: string,
  maxBytes: number,
  boundary?: ProjectPathBoundary
): string | null {
  const safeFile = resolveContainedMarketplacePathSync(file, 'file', boundary)
  if (!safeFile) return null
  try {
    const info = lstatSync(safeFile)
    if (!info.isFile() || info.size > maxBytes) return null
    return readFileSync(safeFile, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return null
  }
}

function isDirectory(target: string, boundary?: ProjectPathBoundary): boolean {
  return resolveContainedMarketplacePathSync(target, 'dir', boundary) !== null
}

function stringList(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() ? [value.trim()] : []
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

function parseFileSourcePath(
  value: string,
  scope: ManagedPackage['scope'],
  boundary?: ProjectPathBoundary
): string | null {
  const trimmed = value.trim()
  const lower = trimmed.toLowerCase()
  if (!lower.startsWith('file:')) return null
  const local = trimmed.slice('file:'.length).trim()
  if (!local) return null
  if (lower.startsWith('file://')) {
    let parsed: string
    try {
      parsed = fileURLToPath(trimmed)
    } catch {
      return null
    }
    return isUnsafeMarketplacePathInput(parsed) ? null : parsed
  }
  if (isUnsafeMarketplacePathInput(local)) return null
  if (path.isAbsolute(local)) return local
  if (scope === 'project' && boundary) return path.resolve(boundary.lexicalRoot, local)
  return null
}

/**
 * Where a managed package's own directory lives.
 *
 * Pi keeps the user store under the agent directory (`npm`, `git`, `skills`);
 * a trusted project's own packages are confined strictly inside `<project>`
 * (`<project>/.pi` or a verified contained path) so a project's settings can
 * never probe outside directories, symlinks, devices or Windows UNC shares.
 */
function resolveManagedPackageDirectory(
  source: string,
  scope: ManagedPackage['scope'],
  projectBoundary: ProjectPathBoundary | null
): string | null {
  const value = source.trim()
  if (!value) return null
  if (scope === 'project' && !projectBoundary) return null

  const boundary = scope === 'project' ? projectBoundary ?? undefined : undefined
  const candidates: string[] = []
  const pushWithin = (root: string, target: string) => {
    if (isPathWithin(root, target)) candidates.push(target)
  }
  const roots: string[] =
    scope === 'project'
      ? [path.join(projectBoundary!.lexicalRoot, '.pi')]
      : [agentDirectory()]

  const lower = value.toLowerCase()
  const npmName = npmNameFromSource(value)
  const normalized = normaliseInstalledSource(value)

  if (npmName) {
    for (const root of roots) pushWithin(root, path.join(root, 'npm', 'node_modules', npmName))
  } else if (normalized?.startsWith('git:')) {
    const rest = normalized.slice('git:'.length).replace(/^\/+/, '')
    for (const root of roots) pushWithin(root, path.join(root, 'git', ...rest.split('/')))
  } else if (normalized?.startsWith('skills:')) {
    const rest = normalized.slice('skills:'.length).replace(/^\/+/, '')
    const parts = rest.split('/')
    const repo = parts[parts.length - 1]
    const owner = parts.length > 1 ? parts[parts.length - 2] : ''
    for (const root of roots) {
      if (owner && repo) pushWithin(root, path.join(root, 'skills', skillCollectionFolder(owner, repo)))
      if (repo) pushWithin(root, path.join(root, 'skills', repo))
      if (parts.length > 1) pushWithin(root, path.join(root, 'skills', ...parts))
    }
  } else if (lower.startsWith('file:')) {
    const parsed = parseFileSourcePath(value, scope, boundary)
    if (parsed) candidates.push(parsed)
  } else if (!isUnsafeMarketplacePathInput(value) && path.isAbsolute(value)) {
    candidates.push(value)
  }

  for (const candidate of candidates) {
    const verified = resolveContainedMarketplacePathSync(candidate, 'dir', boundary)
    if (verified) return verified
  }
  return null
}

interface PackageManifest {
  name?: string
  version?: string
  description?: string
  homepage?: string
  repository?: string
  author?: string
  skills: string[]
  extensions: string[]
}

function readPackageManifest(
  dir: string,
  boundary?: ProjectPathBoundary
): PackageManifest | null {
  const raw = readBoundedText(path.join(dir, 'package.json'), PACKAGE_MANIFEST_MAX_BYTES, boundary)
  if (!raw) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const pi = isRecord(parsed.pi) ? parsed.pi : null
  const repository = parsed.repository
  const author = parsed.author
  return {
    name: typeof parsed.name === 'string' ? parsed.name : undefined,
    version: typeof parsed.version === 'string' ? parsed.version : undefined,
    description: typeof parsed.description === 'string' ? parsed.description : undefined,
    homepage: typeof parsed.homepage === 'string' ? parsed.homepage : undefined,
    repository: typeof repository === 'string'
      ? repository
      : isRecord(repository) && typeof repository.url === 'string'
        ? repository.url
        : undefined,
    author: typeof author === 'string'
      ? author
      : isRecord(author) && typeof author.name === 'string'
        ? author.name
        : undefined,
    skills: stringList(pi?.skills),
    extensions: stringList(pi?.extensions)
  }
}

/**
 * Read the first heading of a SKILL.md.
 *
 * The file's frontmatter is the one place a skill states what it is for; a
 * full YAML parser is not worth a dependency for `name` and `description`.
 * Folded (`>`) and literal (`|`) descriptions are joined into one line.
 */
function readSkillDocument(
  file: string,
  fallbackName: string,
  boundary?: ProjectPathBoundary
): ManagedPackageSkill | null {
  const raw = readBoundedText(file, SKILL_FILE_MAX_BYTES, boundary)
  if (!raw) return null
  let name = fallbackName
  let description = ''
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  if (header) {
    const lines = header[1].split(/\r?\n/)
    for (let index = 0; index < lines.length; index += 1) {
      const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[index])
      if (!match) continue
      const key = match[1]
      if (key !== 'name' && key !== 'description') continue
      let value = match[2].trim()
      if (/^[>|][+-]?$/.test(value)) {
        const folded: string[] = []
        while (index + 1 < lines.length && (lines[index + 1] === '' || /^\s/.test(lines[index + 1]))) {
          index += 1
          folded.push(lines[index].trim())
        }
        value = folded.join(' ').replace(/\s+/g, ' ').trim()
      } else {
        value = value.replace(/^(['"])([\s\S]*)\1$/, '$2').trim()
      }
      if (!value) continue
      if (key === 'name') name = value
      else description = value
    }
  }
  if (name.trim().length === 0) return null
  return {
    name: name.trim(),
    ...(description
      ? {
          description:
            description.length > MAX_SKILL_DESCRIPTION
              ? `${description.slice(0, MAX_SKILL_DESCRIPTION - 1)}…`
              : description
        }
      : {}),
    path: file
  }
}

function collectSkillDocuments(
  dir: string,
  entry: string,
  files: string[],
  seen: Set<string>,
  boundary?: ProjectPathBoundary
): void {
  if (files.length >= MAX_PACKAGE_SKILLS) return
  const clean = entry.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (!clean || clean.startsWith('/') || clean.startsWith('..')) return

  const recordSkill = (candidate: string): boolean => {
    const safeFile = resolveContainedMarketplacePathSync(candidate, 'file', boundary)
    if (!safeFile || seen.has(safeFile)) return false
    seen.add(safeFile)
    files.push(safeFile)
    return true
  }

  if (clean.includes('*')) {
    const slash = clean.lastIndexOf('/')
    const parent = slash >= 0 ? clean.slice(0, slash) : ''
    const parentDir = parent ? path.join(dir, ...parent.split('/')) : dir
    const safeParent = isPathWithin(dir, parentDir)
      ? resolveContainedMarketplacePathSync(parentDir, 'dir', boundary)
      : null
    if (!safeParent) return
    let children
    try {
      children = readdirSync(safeParent, { withFileTypes: true })
    } catch {
      return
    }
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= MAX_PACKAGE_SKILLS) return
      if (!child.isDirectory() || child.isSymbolicLink()) continue
      recordSkill(path.join(safeParent, child.name, 'SKILL.md'))
    }
    return
  }

  const target = path.join(dir, ...clean.split('/'))
  if (!isPathWithin(dir, target)) return
  const direct = path.basename(target).toLowerCase() === 'skill.md'
    ? target
    : path.join(target, 'SKILL.md')
  if (recordSkill(direct)) return
  const safeTarget = resolveContainedMarketplacePathSync(target, 'dir', boundary)
  if (!safeTarget) return
  let children
  try {
    children = readdirSync(safeTarget, { withFileTypes: true })
  } catch {
    return
  }
  for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
    if (files.length >= MAX_PACKAGE_SKILLS) return
    if (!child.isDirectory() || child.isSymbolicLink()) continue
    recordSkill(path.join(safeTarget, child.name, 'SKILL.md'))
  }
}

function readPackageSkills(
  dir: string,
  manifest: PackageManifest | null,
  boundary?: ProjectPathBoundary
): ManagedPackageSkill[] {
  const entries = manifest?.skills.length
    ? manifest.skills
    : isDirectory(path.join(dir, 'skills'), boundary)
      ? ['./skills']
      : ['*']
  const files: string[] = []
  const seen = new Set<string>()
  const rootSkill = resolveContainedMarketplacePathSync(path.join(dir, 'SKILL.md'), 'file', boundary)
  if (rootSkill) {
    seen.add(rootSkill)
    files.push(rootSkill)
  }
  for (const entry of entries) collectSkillDocuments(dir, entry, files, seen, boundary)
  const skills: ManagedPackageSkill[] = []
  for (const file of files.slice(0, MAX_PACKAGE_SKILLS)) {
    const skill = readSkillDocument(file, path.basename(path.dirname(file)), boundary)
    if (skill) skills.push(skill)
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name))
}

function enrichManagedPackage(
  row: ManagedPackage,
  projectBoundary: ProjectPathBoundary | null
): void {
  const dir = resolveManagedPackageDirectory(row.source, row.scope, projectBoundary)
  if (!dir) return
  const boundary = row.scope === 'project' ? projectBoundary ?? undefined : undefined
  row.path = dir
  const manifest = readPackageManifest(dir, boundary)
  if (manifest) {
    if (manifest.version) row.version = manifest.version
    if (manifest.description) row.description = manifest.description
    if (manifest.homepage) row.homepage = manifest.homepage
    if (manifest.repository) row.repository = manifest.repository
    if (manifest.author) row.author = manifest.author
    if (manifest.extensions.length) row.extensions = manifest.extensions.slice(0, MAX_PACKAGE_EXTENSIONS)
  }
  const skills = readPackageSkills(dir, manifest, boundary)
  if (skills.length) row.skills = skills
}

/** One resource Pi's auto-discovery loads from a local folder. */
interface LocalResourceEntry {
  /** The file Pi loads, or the folder of a folder-shaped extension. */
  path: string
  name: string
  description?: string
}

const MAX_LOCAL_RESOURCES = 120
/** Pi discovers skills recursively; this bounds a pathological tree. */
const LOCAL_SKILL_DEPTH = 4

/**
 * The extension entries Pi's auto-discovery would load from `root`.
 *
 * Pi reads a folder that has its own `pi.extensions` manifest or an
 * `index.ts`/`index.js` as one extension, and otherwise loads the `.ts`/`.js`
 * files and extension subfolders beside it. Matching that shape is what makes
 * the management list agree with what Pi actually starts with.
 */
function localExtensionEntries(
  root: string,
  boundary?: ProjectPathBoundary
): LocalResourceEntry[] {
  const safeRoot = resolveContainedMarketplacePathSync(root, 'dir', boundary)
  if (!safeRoot) return []
  const folderEntry = (dir: string): LocalResourceEntry | null => {
    const safeDir = resolveContainedMarketplacePathSync(dir, 'dir', boundary)
    if (!safeDir) return null
    const manifest = readPackageManifest(safeDir, boundary)
    if (manifest?.extensions.length) {
      return {
        path: safeDir,
        name: manifest.name ?? path.basename(safeDir),
        ...(manifest.description ? { description: manifest.description } : {})
      }
    }
    for (const index of ['index.ts', 'index.js']) {
      const file = resolveContainedMarketplacePathSync(path.join(safeDir, index), 'file', boundary)
      if (file) {
        return {
          path: file,
          name: path.basename(safeDir),
          ...(manifest?.description ? { description: manifest.description } : {})
        }
      }
    }
    return null
  }
  const asPackage = folderEntry(safeRoot)
  if (asPackage) return [asPackage]
  let children
  try {
    children = readdirSync(safeRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const entries: LocalResourceEntry[] = []
  for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entries.length >= MAX_LOCAL_RESOURCES) break
    if (child.name.startsWith('.') || child.name === 'node_modules' || child.isSymbolicLink()) continue
    const full = path.join(safeRoot, child.name)
    if (child.isFile() && (child.name.endsWith('.ts') || child.name.endsWith('.js'))) {
      const safeFile = resolveContainedMarketplacePathSync(full, 'file', boundary)
      if (safeFile) {
        entries.push({ path: safeFile, name: path.basename(child.name, path.extname(child.name)) })
      }
    } else if (child.isDirectory()) {
      const entry = folderEntry(full)
      if (entry) entries.push(entry)
    }
  }
  return entries
}

/**
 * The skill folders Pi's auto-discovery would load under `root`.
 *
 * A folder holding `SKILL.md` is one skill and Pi does not scan inside it; the
 * walk stops there and otherwise descends into visible subfolders.
 */
function localSkillEntries(
  root: string,
  depth = 0,
  boundary?: ProjectPathBoundary
): LocalResourceEntry[] {
  if (depth > LOCAL_SKILL_DEPTH) return []
  const safeRoot = resolveContainedMarketplacePathSync(root, 'dir', boundary)
  if (!safeRoot) return []
  let children
  try {
    children = readdirSync(safeRoot, { withFileTypes: true })
  } catch {
    return []
  }
  if (children.some((child) => child.isFile() && !child.isSymbolicLink() && child.name === 'SKILL.md')) {
    const file = resolveContainedMarketplacePathSync(path.join(safeRoot, 'SKILL.md'), 'file', boundary)
    if (!file) return []
    const skill = readSkillDocument(file, path.basename(safeRoot), boundary)
    return skill
      ? [
          {
            path: file,
            name: skill.name,
            ...(skill.description ? { description: skill.description } : {})
          }
        ]
      : []
  }
  const entries: LocalResourceEntry[] = []
  for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entries.length >= MAX_LOCAL_RESOURCES) break
    if (!child.isDirectory() || child.isSymbolicLink()) continue
    if (child.name.startsWith('.') || child.name === 'node_modules') continue
    entries.push(...localSkillEntries(path.join(safeRoot, child.name), depth + 1, boundary))
  }
  return entries
}

/** One `extensions`/`skills` settings entry, resolved against its base folder. */
function localSettingsPath(
  value: string,
  baseDir: string,
  allowTilde: boolean
): string | null {
  let text = value.trim()
  if (!text || isUnsafeMarketplacePathInput(text)) return null
  if (text.startsWith('~')) {
    if (!allowTilde) return null
    text = path.join(os.homedir(), text.slice(1).replace(/^[/\\]+/, ''))
  }
  // A glob is a selection rule, not a resource this list can name.
  if (!text || /[*?[\]]/.test(text)) return null
  const resolved = path.isAbsolute(text) ? path.resolve(text) : path.resolve(baseDir, text)
  return isUnsafeResolvedMarketplacePath(resolved) ? null : resolved
}

/**
 * The local resources a settings document names through its `extensions` or
 * `skills` array.
 *
 * `+path` names one exact path, `-path` switches one off and `!pattern`
 * selects a set of them. An exact entry stays on this list whether it loads or
 * not: a resource the reader switched off keeps its row, or the switch that
 * would put it back would have nowhere to live. A glob is a selection rule
 * rather than one resource, so it produces no row.
 */
function localSettingsResources(
  document: Record<string, unknown> | null,
  resource: 'extensions' | 'skills',
  baseDir: string,
  boundary?: ProjectPathBoundary
): LocalResourceEntry[] {
  const entries: LocalResourceEntry[] = []
  for (const raw of stringList(document?.[resource])) {
    const value = raw.trim().replace(/^[+!-]/, '')
    const resolved = localSettingsPath(value, baseDir, !boundary)
    if (!resolved) continue
    const safeTarget = resolveContainedMarketplacePathSync(resolved, 'any', boundary)
    if (!safeTarget) continue
    let info: Stats
    try {
      info = lstatSync(safeTarget)
    } catch {
      continue
    }
    if (info.isDirectory()) {
      entries.push(
        ...(resource === 'extensions'
          ? localExtensionEntries(safeTarget, boundary)
          : localSkillEntries(safeTarget, 0, boundary))
      )
      continue
    }
    if (!info.isFile()) continue
    if (resource === 'extensions') {
      if (!/\.(ts|js|mjs|cjs)$/i.test(safeTarget)) continue
      entries.push({ path: safeTarget, name: path.basename(safeTarget, path.extname(safeTarget)) })
      continue
    }
    if (path.basename(safeTarget).toLowerCase() !== 'skill.md') continue
    const skill = readSkillDocument(safeTarget, path.basename(path.dirname(safeTarget)), boundary)
    if (skill) {
      entries.push({
        path: safeTarget,
        name: skill.name,
        ...(skill.description ? { description: skill.description } : {})
      })
    }
  }
  return entries
}

/** The `extensions`/`skills` settings array a local row is named in. */
type LocalResourceKey = 'extensions' | 'skills'

function localResourceKeyOf(kind: ManagedPackage['kind']): LocalResourceKey {
  return kind === 'skill' ? 'skills' : 'extensions'
}

/**
 * Every absolute path Pi accepts as a name for one local resource.
 *
 * A skill is a folder holding `SKILL.md`, and Pi's exact matcher
 * (`matchesAnyExactPattern` in `package-manager.js`) answers for the file and
 * for the folder around it — so `-skills/pdf` and `-skills/pdf/SKILL.md` are
 * the same resource. An extension is only ever its own file.
 */
function localResourcePaths(target: string, resource: LocalResourceKey): string[] {
  const absolute = path.resolve(target)
  if (resource !== 'skills') return [absolute]
  return path.basename(absolute).toLowerCase() === 'skill.md'
    ? [absolute, path.dirname(absolute)]
    : [absolute, path.join(absolute, 'SKILL.md')]
}

/**
 * The absolute path one resource-filter entry names, or null when it names a
 * selection rather than one resource.
 *
 * `*`, `?` and `[…]` are glob magic: `!skills/legacy-*` excludes whatever it
 * matches, which is Pi's business to evaluate and not a name for one row.
 * Everything else is a path, read from the scope's base folder the way Pi reads
 * it, with a leading `+`, `-` or `!` marker stripped first.
 */
function resourceFilterPath(entry: string, baseDir: string): string | null {
  const raw = entry.trim().replace(/^[+!-]/, '').trim()
  if (!raw || /[*?[\]]/.test(raw) || isUnsafeMarketplacePathInput(raw)) return null
  const resolved = raw.startsWith('~')
    ? path.resolve(os.homedir(), raw.slice(1).replace(/^[/\\]+/, ''))
    : path.isAbsolute(raw)
      ? path.resolve(raw)
      : path.resolve(baseDir, raw)
  return isUnsafeResolvedMarketplacePath(resolved) ? null : resolved
}

/**
 * Whether one `extensions`/`skills` entry names this exact resource, read
 * against every folder Pi reads that array from in the entry's scope.
 *
 * The comparison is the one Pi makes: the same string, after `~` expansion and
 * separator normalization (`normalizeExactPattern`). A case-variant spelling
 * does not match for Pi, so it must not match here either.
 */
function resourceFilterNames(
  entry: string,
  target: string,
  resource: LocalResourceKey,
  baseDirs: string[]
): boolean {
  const keys = localResourcePaths(target, resource)
  return baseDirs.some((baseDir) => {
    const named = resourceFilterPath(entry, baseDir)
    return named !== null && keys.includes(named)
  })
}

/**
 * Every folder Pi reads one scope's `extensions`/`skills` array from.
 *
 * Pi evaluates the same array once per discovery root — `<agentDir>` and
 * `~/.agents` for user settings, the project `.pi` and `.agents` for a
 * project's — so `-skills/pdf` names a different folder in each. Removing an
 * entry has to consider all of them. The reader, which knows the source a row
 * came from, asks about that one alone.
 */
function localResourceBaseDirs(scope: PackageScope, workspaceRoot?: string): string[] {
  if (scope === 'user') return [agentDirectory(), path.join(os.homedir(), '.agents')]
  if (!workspaceRoot) return []
  return [path.join(workspaceRoot, '.pi'), path.join(workspaceRoot, '.agents')]
}

/**
 * Whether Pi loads one locally discovered resource.
 *
 * This is `isEnabledByOverrides` in Pi's `package-manager.js`: a resource the
 * auto-discovery found is loaded unless an exact `-path` or `!path` entry names
 * it, and `+path` puts it back. Only exact entries are read here — a glob
 * `!pattern` excludes a set of paths, and this reader cannot claim to evaluate
 * one — so a row excluded only by a glob reads as enabled until the switch
 * writes its own exact entry. A row is off only when Pi would load none of its
 * files, which for a folder-shaped extension can be more than one.
 */
function localResourceEnabled(
  files: string[],
  resource: LocalResourceKey,
  document: Record<string, unknown> | null,
  baseDir: string
): boolean {
  if (files.length === 0) return true
  const exclusions = stringList(document?.[resource]).filter((entry) =>
    /^[-!]/.test(entry.trim())
  )
  return files.some(
    (file) => !exclusions.some((entry) => resourceFilterNames(entry, file, resource, [baseDir]))
  )
}

/**
 * The settings entry one file of a local resource is named by: `-path` unloads
 * it and `+path` loads it. `pi config` writes this same pair for a discovered
 * resource, and Pi applies the `-` last, so one marker per file says it all —
 * and a folder-shaped extension, which Pi discovers as several files, gets one
 * marker each.
 *
 * The path is absolute on purpose. A relative entry is read from whichever
 * folder Pi discovered the resource in (`<agentDir>`, `~/.agents`, the project
 * `.pi`), so `skills/pdf` would name a different resource in each; Pi compares
 * an exact entry to the absolute path as well, which names this one alone.
 */
function localResourceFilter(file: string, enabled: boolean): string {
  return `${enabled ? '+' : '-'}${path.resolve(file)}`
}

/**
 * The files Pi loads for one extension row.
 *
 * Pi's auto-discovery collects extension *files*, never folders
 * (`resolveExtensionEntries` upstream): a folder whose `package.json` names
 * `pi.extensions` loads those files, a folder with an `index.ts`/`index.js`
 * loads that one, and a flat `.ts`/`.js` file is itself. A marker naming the
 * folder would therefore match nothing, and the switch would say OFF while Pi
 * kept running the extension.
 */
function localExtensionFiles(absolute: string): string[] {
  let info: Stats
  try {
    info = lstatSync(absolute)
  } catch {
    return []
  }
  if (info.isFile()) return [absolute]
  if (!info.isDirectory()) return []
  const declared = readPackageManifest(absolute)?.extensions ?? []
  const files: string[] = []
  for (const entry of declared) {
    // Pi resolves a declared entry from the folder and keeps it only when it
    // exists, so a stale manifest name is not a resource that loads.
    const file = path.resolve(absolute, entry)
    try {
      if (statSync(file).isFile()) files.push(file)
    } catch {
      // A name the folder no longer holds.
    }
  }
  if (files.length > 0) return files
  for (const index of ['index.ts', 'index.js']) {
    const file = path.join(absolute, index)
    try {
      if (lstatSync(file).isFile()) return [file]
    } catch {
      // Try the next shape.
    }
  }
  return []
}

/** The files Pi loads for one row: a skill's `SKILL.md`, an extension's own files. */
function localResourceFiles(row: ManagedPackage): string[] {
  const target = row.path?.trim()
  if (!target) return []
  const absolute = path.resolve(target)
  if (localResourceKeyOf(row.kind) !== 'skills') return localExtensionFiles(absolute)
  const file = path.join(absolute, 'SKILL.md')
  try {
    return lstatSync(file).isFile() ? [file] : [absolute]
  } catch {
    return [absolute]
  }
}

/**
 * Resources Pi loads from local folders rather than from a `packages`
 * declaration: the agent directory's `extensions/` and `skills/`, the shared
 * `~/.agents/skills`, the open project's `.pi/` and `.agents/skills` (only
 * when the project is trusted), and the `extensions`/`skills` settings arrays.
 *
 * A path already shown through a registered package (`covered`) is skipped:
 * one resource should not appear twice because its package also declares it.
 */
function collectLocalManagedResources(
  projectBoundary: ProjectPathBoundary | null,
  covered: string[],
  userSettings: Record<string, unknown> | null,
  projectSettings: Record<string, unknown> | null
): ManagedPackage[] {
  const agentDir = agentDirectory()
  // Each source carries the folder its relative settings entries are read from,
  // because Pi reads them per discovery root: `<agentDir>/skills` from the agent
  // directory and `~/.agents/skills` from `~/.agents`, in the same array.
  const discovered: Array<{
    scope: ManagedPackage['scope']
    resource: LocalResourceKey
    /** The settings document that rules this scope, for the row's switch. */
    document: Record<string, unknown> | null
    baseDir: string
    entry: LocalResourceEntry
  }> = []
  const push = (
    scope: ManagedPackage['scope'],
    resource: LocalResourceKey,
    entries: LocalResourceEntry[],
    baseDir: string
  ): void => {
    const document = scope === 'project' ? projectSettings : userSettings
    for (const entry of entries) discovered.push({ scope, resource, document, baseDir, entry })
  }

  const agentsSkills = path.join(os.homedir(), '.agents', 'skills')
  push('user', 'extensions', localExtensionEntries(path.join(agentDir, 'extensions')), agentDir)
  push('user', 'skills', localSkillEntries(path.join(agentDir, 'skills')), agentDir)
  push('user', 'skills', localSkillEntries(agentsSkills), path.dirname(agentsSkills))
  push('user', 'extensions', localSettingsResources(userSettings, 'extensions', agentDir), agentDir)
  push('user', 'skills', localSettingsResources(userSettings, 'skills', agentDir), agentDir)
  if (projectBoundary) {
    const projectPi = path.join(projectBoundary.lexicalRoot, '.pi')
    const projectAgents = path.join(projectBoundary.lexicalRoot, '.agents', 'skills')
    push(
      'project',
      'extensions',
      localExtensionEntries(path.join(projectPi, 'extensions'), projectBoundary),
      projectPi
    )
    push('project', 'skills', localSkillEntries(path.join(projectPi, 'skills'), 0, projectBoundary), projectPi)
    push('project', 'skills', localSkillEntries(projectAgents, 0, projectBoundary), path.dirname(projectAgents))
    push(
      'project',
      'extensions',
      localSettingsResources(projectSettings, 'extensions', projectPi, projectBoundary),
      projectPi
    )
    push(
      'project',
      'skills',
      localSettingsResources(projectSettings, 'skills', projectPi, projectBoundary),
      projectPi
    )
  }

  // The same skill can sit in both `~/.pi/agent/skills` and `~/.agents/skills`;
  // Pi keeps the first one it discovers, and one name is one row here too.
  const seen = new Set<string>()
  const rows: ManagedPackage[] = []
  for (const { scope, resource, document, baseDir, entry } of discovered) {
    if (rows.length >= MAX_LOCAL_RESOURCES) break
    const file = path.resolve(entry.path)
    const boundary = scope === 'project' ? projectBoundary ?? undefined : undefined
    if (boundary && !isPathWithin(boundary.realRoot, file)) continue
    const key = `${resource}:${entry.name.trim().toLowerCase()}`
    if (seen.has(key)) continue
    if (covered.some((dir) => isPathWithin(dir, file))) continue
    seen.add(key)
    const directory = isDirectory(file, boundary) ? file : path.dirname(file)
    if (boundary && !isPathWithin(boundary.realRoot, directory)) continue
    // An extension folder is not what Pi loads: its own files are. The row is
    // off only when every one of them is excluded.
    const files = resource === 'skills' ? [file] : localExtensionFiles(file)
    rows.push({
      // The id says this row is not a `packages` entry, so the package actions
      // (rewrite a declaration, remove it) do not apply to it: its switch
      // writes Pi's resource filter instead.
      id: `${scope}:local:${file}`,
      name: entry.name,
      source: directory,
      kind: resource === 'skills' ? 'skill' : 'plugin',
      enabled: localResourceEnabled(files, resource, document, baseDir),
      scope,
      ...(entry.description ? { description: entry.description } : {}),
      path: resource === 'skills' ? directory : file,
      local: true
    })
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * How long one listing answers the opens after it.
 *
 * The Extensions page asks for every managed package whenever it opens: Pi's
 * settings, then each package's own folder (its `package.json` and every
 * `SKILL.md` it ships), then the local extensions and skills folders Pi
 * auto-discovers. On a real profile of 43 packages one listing is **605
 * synchronous file calls** — 254 `existsSync`, 201 `statSync`, 90
 * `readdirSync`, 60 `readFileSync` — which is **50–57 ms of blocked main
 * thread** for the window that is drawing the page, every single time it is
 * opened.
 *
 * The answer is kept for fifteen seconds and dropped the moment this module
 * changes what it describes (enable, disable, remove, create, install), so the
 * reader's own actions are never stale. Only a file edited by hand outside the
 * app can be up to fifteen seconds behind — the same window the `@` menu's file
 * walk lives with, and for the same reason (`file-search.ts`).
 */
const MANAGED_PACKAGES_TTL_MS = 15_000

interface ManagedSnapshot {
  /** The project the listing was read for, when it was trusted to read one. */
  project: string
  /** Whether the open project's settings were read at all. */
  trusted: boolean
  /** The profile the listing was read from; another one is another answer. */
  agentDir: string
  at: number
  rows: ManagedPackage[]
}

let managedSnapshot: ManagedSnapshot | null = null
let managedGeneration = 0
let managedBuilds = 0
let managedReuses = 0

/** Forget the kept listing, so the next open re-reads every folder. */
export function invalidateManagedPackages(): void {
  managedGeneration += 1
  managedSnapshot = null
}

/** How the listing has spent its time, for the instrument and the gate. */
export function getManagedPackageStats(): { builds: number; reuses: number; kept: boolean } {
  return { builds: managedBuilds, reuses: managedReuses, kept: managedSnapshot !== null }
}

/** A row the caller cannot mutate through the kept copy. */
function copiedManagedPackage(row: ManagedPackage): ManagedPackage {
  return {
    ...row,
    ...(row.skills ? { skills: row.skills.map((skill) => ({ ...skill })) } : {}),
    ...(row.extensions ? { extensions: row.extensions.slice() } : {})
  }
}

/**
 * Packages configured in Pi's user settings and (when trusted) the open
 * project's settings, shaped for the management view. One row per (scope, source).
 */
export async function listManagedPackages(
  options: { cwd?: string; trustProject?: boolean } = {}
): Promise<ManagedPackage[]> {
  const projectBoundary =
    options.trustProject === true ? resolveProjectBoundarySync(options.cwd) : null
  managedWorkspacePath = projectBoundary?.lexicalRoot
  // What the listing was read from: the profile, and — only when the project was
  // trusted — which project it read. An untrusted listing does not depend on the
  // folder at all, so the same answer serves every project.
  const trusted = options.trustProject === true
  const project = projectBoundary?.lexicalRoot ?? ''
  const agentDir = agentDirectory()
  if (
    managedSnapshot &&
    managedSnapshot.trusted === trusted &&
    managedSnapshot.project === project &&
    managedSnapshot.agentDir === agentDir &&
    Date.now() - managedSnapshot.at < MANAGED_PACKAGES_TTL_MS
  ) {
    managedReuses += 1
    return managedSnapshot.rows.map(copiedManagedPackage)
  }

  const startGeneration = managedGeneration
  const rows: ManagedPackage[] = []
  const seen = new Set<string>()
  const userFile = packageSettingsFile('user')
  const userSettings = userFile ? readSettingsDocument(userFile) : null
  const projectSettings = projectBoundary
    ? await readWorkspaceSettingsDocument(projectBoundary.lexicalRoot, '.pi/settings.json')
    : null
  const scopes: Array<{ scope: PackageScope; document: Record<string, unknown> | null }> = [
    { scope: 'user', document: userSettings },
    { scope: 'project', document: projectSettings?.document ?? null }
  ]
  for (const { scope, document } of scopes) {
    for (const raw of readPackageEntries(document)) {
      const source = packageSourceOf(raw)
      if (!source) continue
      const id = `${scope}:${source}`
      if (seen.has(id)) continue
      seen.add(id)
      const name = managedPackageName(source)
      rows.push({
        id,
        name,
        source,
        kind: managedPackageKind(source, name, findMarketplaceEntryForSource(source)),
        enabled: !isDisabledPackageEntry(raw),
        scope
      })
    }
  }
  // The settings entry is the declaration; the package's own folder is what
  // the detail sheet reads. A package that cannot be found keeps its row and
  // the declaration, with no metadata.
  for (const row of rows) enrichManagedPackage(row, projectBoundary)
  // Pi also loads whatever sits in its local extensions/skills folders. Those
  // have no `packages` declaration, so nothing above would ever list them.
  const covered = rows
    .map((row) => row.path)
    .filter((dir): dir is string => typeof dir === 'string' && dir.length > 0)
  rows.push(
    ...collectLocalManagedResources(
      projectBoundary,
      covered,
      userSettings,
      projectSettings?.document ?? null
    )
  )
  managedBuilds += 1
  if (managedGeneration === startGeneration) {
    managedSnapshot = { trusted, project, agentDir, at: Date.now(), rows: rows.map(copiedManagedPackage) }
  }
  return rows
}

/**
 * The project settings file a switch needs, with its folder proved first.
 *
 * Pi loads `.pi/skills` whether or not anyone wrote `.pi/settings.json`, so the
 * first switch in such a project has to write one. The folder is proved to be
 * inside the project before anything is written into it; the file itself is
 * created by the caller, under the same lock Pi's own writer takes.
 */
function projectSettingsTarget(workspaceRoot: string, relative: string): string {
  const boundary = resolveProjectBoundarySync(workspaceRoot)
  if (!boundary) throw new Error('The project workspace is not available.')
  const folder = path.dirname(path.join(boundary.lexicalRoot, relative))
  try {
    mkdirSync(folder, { recursive: true })
  } catch {
    // An existing folder is the normal case; the proof below decides.
  }
  const safeFolder = resolveContainedMarketplacePathSync(folder, 'dir', boundary)
  if (!safeFolder) throw new Error('The project workspace is not available.')
  return path.join(safeFolder, path.basename(relative))
}

/**
 * Read, change and write the settings document that rules one local resource.
 *
 * `withPackageSettingsDocument` refuses a settings file that is not there, and
 * that is right for a package: a declaration can only live inside one. A local
 * resource is loaded whether or not anyone wrote a settings file — the folders
 * Pi scans are enough — so a missing file is created here, holding nothing but
 * the switch's own entry. A file that exists and cannot be read is refused
 * rather than replaced: a switch is no reason to lose the rest of the settings.
 */
async function withLocalResourceSettings<T>(
  file: string,
  scope: PackageScope,
  workspaceRoot: string | undefined,
  operation: (
    document: Record<string, unknown>,
    write: (document: Record<string, unknown>) => Promise<void>
  ) => Promise<T> | T
): Promise<T> {
  if (scope === 'user') {
    return withPackageSettingsLock(file, async () => {
      const document = existsSync(file) ? readSettingsDocument(file) : {}
      if (!document) throw new Error(`Could not read the settings file at ${file}.`)
      return operation(document, async (next) => writeSettingsDocument(file, next))
    })
  }
  if (!workspaceRoot) throw new Error('The project workspace is not available.')
  const relative = '.pi/settings.json'
  const target = projectSettingsTarget(workspaceRoot, relative)
  return withPackageSettingsLock(target, async () => {
    let current = await readWorkspaceSettingsDocument(workspaceRoot, relative)
    if (!current) {
      // The gate refused the path, not merely found it missing: a file (or a
      // link wearing the name) that exists but cannot be read is never replaced
      // by a switch.
      if (existsSync(target)) throw new Error(`Could not read the settings file at ${target}.`)
      writeSettingsDocument(target, {})
      current = await readWorkspaceSettingsDocument(workspaceRoot, relative)
    }
    if (!current?.document) {
      throw new Error(`Could not read the settings file at ${target}.`)
    }
    const currentTarget = current.target
    return operation(current.document, (next) =>
      writeWorkspaceSettingsDocument(workspaceRoot, relative, currentTarget, next)
    )
  })
}

/**
 * Switch one resource Pi discovers from a local folder on or off.
 *
 * There is no `packages` declaration to rewrite, so the switch writes Pi's own
 * resource filter into the settings file of the row's scope: `-<path>` unloads
 * one of the row's files and `+<path>` loads it again. That is exactly what
 * `pi config` writes for a discovered resource and exactly what Pi's
 * auto-discovery reads as an override, so the app and the CLI cannot disagree
 * about the state. A folder-shaped extension is several files and gets a marker
 * for each; a plain entry that declared the resource is left where it is,
 * because Pi only force-includes what such an entry already resolved.
 *
 * The row comes from the scan and never from a path spelled in the id: the
 * renderer names a row, and this side decides what that row is and where the
 * bytes go.
 */
async function setLocalResourceEnabled(
  row: ManagedPackage,
  enabled: boolean,
  cwd: string | undefined,
  trustProject: boolean
): Promise<MarketplaceActionResult> {
  const resource = localResourceKeyOf(row.kind)
  const files = localResourceFiles(row)
  if (files.length === 0) {
    return { ok: false, output: 'That resource does not live in a folder on this machine.' }
  }
  if (row.scope === 'project' && !trustProject) {
    return { ok: false, output: 'The project workspace is not available.' }
  }
  const workspaceRoot = row.scope === 'project' ? workspaceForPackageAction(cwd) : undefined
  const file = packageSettingsFile(row.scope, workspaceRoot)
  if (!file) return { ok: false, output: 'The project workspace is not available.' }
  const baseDirs = localResourceBaseDirs(row.scope, workspaceRoot)
  try {
    return await withLocalResourceSettings(file, row.scope, workspaceRoot, async (document, write) => {
      const next = stringList(document[resource]).filter((entry) => {
        // A plain entry is the reader's own declaration of a resource outside
        // the folders Pi scans, and Pi only force-includes paths a plain entry
        // already resolved. Dropping it would unload the resource for good, so
        // only the markers this switch owns are replaced here.
        if (!/^[+!-]/.test(entry.trim())) return true
        return !files.some((target) => resourceFilterNames(entry, target, resource, baseDirs))
      })
      // One marker per file Pi loads, as `pi config` leaves it: the previous
      // state of the path is dropped and the new one appended. A glob exclusion
      // is a selection over many paths and stays where the reader put it.
      for (const target of files) next.push(localResourceFilter(target, enabled))
      document[resource] = next
      await write(document)
      return {
        ok: true,
        output: `${enabled ? 'Enabled' : 'Disabled'} ${
          row.kind === 'skill' ? 'skill' : 'plugin'
        } "${row.name}" (${row.scope}).`
      }
    })
  } catch (error) {
    return { ok: false, output: error instanceof Error ? error.message : String(error) }
  } finally {
    // The row's own `enabled` changed, so the listing that described it is stale.
    invalidateManagedPackages()
  }
}

/**
 * Enable or disable one row of the management list.
 *
 * A managed package is switched by rewriting its settings entry: disabling uses
 * Pi's four-empty-filter representation, enabling removes those filters and
 * collapses a bare object back to a string. A local resource — a skill or
 * extension Pi discovers in a folder — has no such entry and is switched by
 * `setLocalResourceEnabled` instead.
 */
export async function setPackageEnabled(
  id: string,
  enabled: boolean,
  cwd?: string,
  trustProject = true
): Promise<MarketplaceActionResult> {
  if (typeof enabled !== 'boolean') return { ok: false, output: 'Invalid package action.' }
  const parsed = parseManagedPackageId(id)
  if (!parsed) return { ok: false, output: 'Invalid package id.' }
  const rows = await listManagedPackages({ cwd: workspaceForPackageAction(cwd), trustProject })
  const local = rows.find((row) => row.id === id && row.local === true)
  if (local) return await setLocalResourceEnabled(local, enabled, cwd, trustProject)
  // Whatever this answers, the listing that described it is no longer the truth.
  invalidateManagedPackages()
  // A `local:` id is a row the scan produced a moment ago. It is not a
  // `packages` source, so the declaration path below must never try to find one:
  // the folder was moved or deleted, and the row has to be read again.
  if (parsed.source.startsWith('local:')) {
    return { ok: false, output: 'That resource is no longer on this machine. Refresh the list.' }
  }
  if (parsed.scope === 'project' && !trustProject) {
    return { ok: false, output: 'The project workspace is not available.' }
  }
  const workspaceRoot = parsed.scope === 'project' ? workspaceForPackageAction(cwd) : undefined
  const file = packageSettingsFile(parsed.scope, workspaceRoot)
  if (!file) return { ok: false, output: 'The project workspace is not available.' }
  try {
    return await withPackageSettingsDocument(parsed.scope, file, workspaceRoot, async (document, write) => {
      const packages = document && Array.isArray(document.packages) ? document.packages : null
      if (!document || !packages) {
        return { ok: false, output: `Could not read the package list from ${file}.` }
      }

      const indices: number[] = []
      packages.forEach((entry, index) => {
        if (packageSourceOf(entry) === parsed.source) indices.push(index)
      })
      if (!indices.length) return { ok: false, output: `Package not found: ${parsed.source}` }

      for (const index of indices) {
        const current = packages[index]
        if (enabled) {
          if (isRecord(current)) {
            const next: Record<string, unknown> = { ...current }
            for (const key of PACKAGE_FILTER_KEYS) delete next[key]
            const keys = Object.keys(next)
            const onlySource = keys.length === 1 && (keys[0] === 'source' || keys[0] === 'package')
            packages[index] = onlySource ? next[keys[0]] : next
          }
        } else if (typeof current === 'string') {
          packages[index] = {
            source: current.trim(),
            extensions: [],
            skills: [],
            prompts: [],
            themes: []
          }
        } else if (isRecord(current)) {
          packages[index] = {
            ...current,
            extensions: [],
            skills: [],
            prompts: [],
            themes: []
          }
        }
      }

      await write(document)
      return {
        ok: true,
        output: `${enabled ? 'Enabled' : 'Disabled'} package "${parsed.source}" (${parsed.scope}).`
      }
    })
  } catch (error) {
    return { ok: false, output: error instanceof Error ? error.message : String(error) }
  } finally {
    invalidateManagedPackages()
  }
}

/** Remove one package declaration from its settings file. The Pi CLI is not
 *  consulted: settings are the source of truth for what loads. */
export async function removePackage(
  id: string,
  cwd?: string,
  trustProject = true
): Promise<MarketplaceActionResult> {
  invalidateManagedPackages()
  const parsed = parseManagedPackageId(id)
  if (!parsed) return { ok: false, output: 'Invalid package id.' }
  if (parsed.scope === 'project' && !trustProject) {
    return { ok: false, output: 'The project workspace is not available.' }
  }
  const workspaceRoot = parsed.scope === 'project' ? workspaceForPackageAction(cwd) : undefined
  const file = packageSettingsFile(parsed.scope, workspaceRoot)
  if (!file) return { ok: false, output: 'The project workspace is not available.' }
  try {
    return await withPackageSettingsDocument(parsed.scope, file, workspaceRoot, async (document, write) => {
      const packages = document && Array.isArray(document.packages) ? document.packages : null
      if (!document || !packages) {
        return { ok: false, output: `Could not read the package list from ${file}.` }
      }
      let removed = 0
      for (let index = packages.length - 1; index >= 0; index -= 1) {
        if (packageSourceOf(packages[index]) === parsed.source) {
          packages.splice(index, 1)
          removed += 1
        }
      }
      if (!removed) return { ok: false, output: `Package not found: ${parsed.source}` }
      await write(document)
      return {
        ok: true,
        output: `Removed package "${parsed.source}" from ${parsed.scope} settings.`
      }
    })
  } catch (error) {
    return { ok: false, output: error instanceof Error ? error.message : String(error) }
  } finally {
    invalidateManagedPackages()
  }
}

function skillTemplate(name: string, description: string): string {
  const summary = description.replace(/\s+/g, ' ').trim()
  return `---\nname: ${name}\ndescription: ${summary}\n---\n\n# ${name}\n\n${description}\n\nUse this skill when working on ${name}.\n`
}

function pluginTemplate(name: string, description: string): string {
  return `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand(${JSON.stringify(name)}, {
    description: ${JSON.stringify(description)},
    handler: async (_args, ctx) => {
      ctx.ui.notify(${JSON.stringify(`${name}: ${description}`)}, "info");
    }
  });
}
`
}

/**
 * Create a local skill or extension scaffold under the Pi agent directory.
 * Names are restricted to a lowercase slug so they are safe as path segments
 * and slash-command names.
 */
export async function createResource(input: CreateResourceInput): Promise<MarketplaceActionResult> {
  invalidateManagedPackages()
  if (!isRecord(input)) return { ok: false, output: 'Invalid resource input.' }
  const kind = input.kind
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  const description = typeof input.description === 'string' ? input.description.trim() : ''
  if (kind !== 'plugin' && kind !== 'skill') {
    return { ok: false, output: 'Unsupported resource kind.' }
  }
  if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(name)) {
    return { ok: false, output: 'Invalid resource name.' }
  }
  if (!description || description.length > 1024) {
    return { ok: false, output: 'Description is required and must be at most 1024 characters.' }
  }

  const agentDir = agentDirectory()
  const resourceRoot = path.join(agentDir, kind === 'skill' ? 'skills' : 'extensions')
  const directory = kind === 'skill' ? path.join(resourceRoot, name) : resourceRoot
  const target = kind === 'skill' ? path.join(directory, 'SKILL.md') : path.join(directory, `${name}.ts`)
  const alreadyExists = (): MarketplaceActionResult => ({
    ok: false,
    output: `${kind === 'skill' ? 'Skill' : 'Plugin'} "${name}" already exists.`
  })

  try {
    mkdirSync(agentDir, { recursive: true })
    try {
      mkdirSync(resourceRoot)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const resourceRootStat = lstatSync(resourceRoot)
    if (resourceRootStat.isSymbolicLink() || !resourceRootStat.isDirectory()) {
      return { ok: false, output: 'The resource directory must be a real directory.' }
    }

    try {
      lstatSync(kind === 'skill' ? directory : target)
      return alreadyExists()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }

    if (kind === 'skill') mkdirSync(directory)
    writeFileSync(
      target,
      kind === 'skill' ? skillTemplate(name, description) : pluginTemplate(name, description),
      { encoding: 'utf8', flag: 'wx' }
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return alreadyExists()
    return { ok: false, output: error instanceof Error ? error.message : String(error) }
  } finally {
    invalidateManagedPackages()
  }
  return {
    ok: true,
    output: `Created ${kind} "${name}".`,
    path: target
  }
}

/** Normalize the three GitHub repository forms the create dialog accepts. */
export function normaliseGitRepository(input: string): string | null {
  if (typeof input !== 'string') return null
  let value = input.trim()
  if (!value) return null
  value = value.replace(/\/+$/, '')
  const direct = normaliseInstalledSource(value)
  if (direct?.startsWith('git:github.com/')) return direct
  value = value
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/^github\.com\//i, '')
    .replace(/\.git$/i, '')
  const parts = value.split('/')
  if (parts.length !== 2) return null
  const [owner, repo] = parts
  if (!isRepoSegment(owner) || !isRepoSegment(repo)) return null
  return `git:github.com/${owner}/${repo}`
}

/** Install any public GitHub repository as a Pi package. */
export async function installGitRepository(
  input: string,
  options: MarketplaceInstallOptions = {}
): Promise<MarketplaceInstallResult> {
  invalidateManagedPackages()
  try {
    const source = normaliseGitRepository(input)
    if (!source) throw new Error('Invalid GitHub repository.')
    const result = await runPiCli(['install', source], {
      cwd: options.cwd && options.cwd.trim() ? options.cwd : undefined,
      customPiPath: options.customPiPath,
      timeoutMs: INSTALL_TIMEOUT_MS,
      onOutput: options.onProgress
    })
    return {
      ok: result.code === 0,
      output: `${result.stdout}\n${result.stderr}`.trim()
    }
  } finally {
    invalidateManagedPackages()
  }
}

function networkFailure(error: unknown): Error {
  if (
    error instanceof Error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  ) {
    return new Error('GitHub did not answer within 15 seconds. Check the network and try again.')
  }
  return new Error('Could not reach GitHub. Check the network connection and try again.')
}

function githubFailure(response: Response, body: string): Error {
  const status = response.status
  const header = (name: string): string | null => {
    const headers = response.headers
    return headers && typeof headers.get === 'function' ? headers.get(name) : null
  }
  if (status === 403 || status === 429) {
    const retryAfter = Number(header('retry-after'))
    const reset = Number(header('x-ratelimit-reset'))
    const remaining = header('x-ratelimit-remaining')
    const limited =
      status === 429 ||
      remaining === '0' ||
      (Number.isFinite(retryAfter) && retryAfter > 0)
    if (limited) {
      let seconds = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 0
      if (!seconds && Number.isFinite(reset) && reset > 0) {
        seconds = Math.max(1, Math.ceil(reset - Date.now() / 1000))
      }
      if (seconds > 0) {
        const minutes = Math.max(1, Math.ceil(seconds / 60))
        return new Error(
          `GitHub rate limit reached. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`
        )
      }
      return new Error('GitHub rate limit reached. Try again later.')
    }
    return new Error(
      'GitHub rate limit reached or the marketplace search was refused (HTTP 403). Try again later.'
    )
  }

  // GitHub error pages can be HTML; only the API's own message is surfaced.
  let detail = ''
  try {
    const parsed: unknown = JSON.parse(body)
    if (isRecord(parsed) && typeof parsed.message === 'string') {
      detail = parsed.message.slice(0, 200)
    }
  } catch {
    /* deliberately ignore non-JSON bodies */
  }
  return new Error(
    `GitHub marketplace search failed (HTTP ${status}${detail ? `: ${detail}` : ''}).`
  )
}

function entryFromGitHubRepository(raw: unknown): MarketplaceEntry | null {
  if (!isRecord(raw)) return null
  const id = typeof raw.full_name === 'string' ? raw.full_name.trim() : ''
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(id)) return null

  const name =
    typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim()
      : id.slice(id.indexOf('/') + 1)
  const topics = stringArray(raw.topics)
  const description = typeof raw.description === 'string' ? raw.description.trim() : ''
  const license =
    isRecord(raw.license) &&
    typeof raw.license.spdx_id === 'string' &&
    raw.license.spdx_id !== 'NOASSERTION'
      ? raw.license.spdx_id
      : null
  const updatedAt =
    typeof raw.pushed_at === 'string'
      ? raw.pushed_at
      : typeof raw.updated_at === 'string'
        ? raw.updated_at
        : ''

  return {
    id,
    kind: /skill/i.test(`${name} ${description} ${topics.join(' ')}`) ? 'skill' : 'plugin',
    name,
    repo: id,
    url: isSafeHttpsUrl(raw.html_url)
      ? raw.html_url
      : `https://github.com/${id}`,
    description,
    stars: finiteNumber(raw.stargazers_count) ?? 0,
    forks: finiteNumber(raw.forks_count) ?? 0,
    language: typeof raw.language === 'string' && raw.language ? raw.language : null,
    topics,
    license,
    updatedAt,
    install: `git:github.com/${id}`,
    npmPackage: null,
    official: false,
    category: '其他',
    tags: [...topics].slice(0, 4)
  }
}

class MarketplaceResponseTooLargeError extends Error {}

async function readResponseBody(response: Response): Promise<string> {
  const tooLarge = async (): Promise<never> => {
    await response.body?.cancel().catch(() => {})
    throw new MarketplaceResponseTooLargeError()
  }
  const contentLength = response.headers?.get?.('content-length')
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > MAX_MARKETPLACE_RESPONSE_BYTES) {
    return tooLarge()
  }

  const reader = response.body?.getReader()
  if (reader) {
    const chunks: Buffer[] = []
    let bytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (bytes + value.byteLength > MAX_MARKETPLACE_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {})
          throw new MarketplaceResponseTooLargeError()
        }
        const chunk = Buffer.from(value)
        chunks.push(chunk)
        bytes += chunk.length
      }
    } finally {
      reader.releaseLock()
    }
    return Buffer.concat(chunks, bytes).toString('utf8')
  }

  // Test doubles may only provide `text()` or `json()`; bound those fallback results too.
  if (typeof response.text === 'function') {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_MARKETPLACE_RESPONSE_BYTES) return tooLarge()
    return text
  }
  if (typeof response.json === 'function') {
    const text = JSON.stringify(await response.json())
    if (Buffer.byteLength(text, 'utf8') > MAX_MARKETPLACE_RESPONSE_BYTES) return tooLarge()
    return text
  }
  return ''
}

async function searchGitHub(query: string): Promise<MarketplaceEntry[]> {
  const url = new URL('https://api.github.com/search/repositories')
  url.searchParams.set('q', query)
  url.searchParams.set('sort', 'stars')
  url.searchParams.set('order', 'desc')
  url.searchParams.set('per_page', '100')

  let response: Response
  try {
    response = await fetch(url, {
      headers: GITHUB_HEADERS,
      signal: AbortSignal.timeout(15000)
    })
  } catch (error) {
    throw networkFailure(error)
  }

  let body: string
  try {
    body = await readResponseBody(response)
  } catch (error) {
    if (error instanceof MarketplaceResponseTooLargeError) {
      throw new Error(`GitHub returned a marketplace response larger than ${MAX_MARKETPLACE_RESPONSE_BYTES / 1024 / 1024} MB.`, { cause: error })
    }
    throw new Error('GitHub closed the connection while the marketplace was refreshing. Try again.', { cause: error })
  }
  if (!response.ok) throw githubFailure(response, body)

  let payload: unknown
  try {
    payload = JSON.parse(body)
  } catch {
    throw new Error('GitHub returned an unexpected response while refreshing the marketplace.')
  }
  if (!isRecord(payload) || !Array.isArray(payload.items)) {
    throw new Error('GitHub returned an unexpected search result while refreshing the marketplace.')
  }
  return payload.items
    .map(entryFromGitHubRepository)
    .filter((entry): entry is MarketplaceEntry => entry !== null)
}

/**
 * Query GitHub for current marketplace repositories and cache the merged
 * result. The curated copy is never replaced by a refresh — only its live
 * numbers change.
 */
export async function refreshMarketplace(
  userDataDir: string = app.getPath('userData')
): Promise<MarketplaceSnapshot> {
  const collected = new Map<string, MarketplaceEntry>()
  const [firstQuery, ...restQueries] = GITHUB_SEARCH_QUERIES
  // Probe the first query before fanning out so rate limits, offline failures,
  // or oversized responses fail fast without issuing redundant requests.
  const batches: MarketplaceEntry[][] = firstQuery
    ? [await searchGitHub(firstQuery), ...(await Promise.all(restQueries.map((query) => searchGitHub(query))))]
    : []
  for (const found of batches) {
    for (const entry of found) {
      const key = entry.id.toLowerCase()
      const existing = collected.get(key)
      if (!existing) {
        collected.set(key, entry)
        continue
      }
      // The same repository can appear in more than one topic search.
      for (const topic of entry.topics) {
        if (!existing.topics.includes(topic)) existing.topics.push(topic)
      }
      for (const tag of entry.tags) {
        if (!existing.tags.includes(tag)) existing.tags.push(tag)
      }
    }
  }

  const snapshot = mergeMarketplaceSnapshot(MARKETPLACE_SNAPSHOT, {
    generatedAt: new Date().toISOString(),
    source: 'github',
    minStars: effectiveMinStars(MARKETPLACE_SNAPSHOT),
    entries: [...collected.values()],
    live: true
  })
  writeMarketplaceCache(userDataDir, snapshot)
  return snapshot
}

function agentDirectory(): string {
  const configured = process.env.PI_CODING_AGENT_DIR
  return configured && configured.trim()
    ? path.resolve(configured.trim())
    : path.join(os.homedir(), '.pi', 'agent')
}

/** Resolve a skills collection destination without following a repository
 *  symlink placed inside Pi's skills directory. */
export function resolveSkillInstallTarget(
  skillsDirectory: string,
  repo: string
): { target: string; exists: boolean } | null {
  if (!isRepoSegment(repo)) return null

  const root = path.resolve(skillsDirectory)
  const target = path.resolve(root, repo)
  if (!isPathWithin(root, target)) return null

  let realRoot: string
  try {
    realRoot = realpathSync(root)
  } catch {
    return null
  }

  try {
    const targetStat = lstatSync(target)
    if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) return null
    const realTarget = realpathSync(target)
    if (!isPathWithin(realRoot, realTarget)) return null
    return { target, exists: true }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { target, exists: false }
    }
    return null
  }
}

function runGit(args: string[]): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { timeout: INSTALL_TIMEOUT_MS, windowsHide: true, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const output = `${stdout}\n${stderr}`.trim()
        if (!error) {
          resolve({ ok: true, output })
          return
        }
        const detail = error.killed
          ? `git timed out after ${INSTALL_TIMEOUT_MS / 1000}s`
          : error.message
        resolve({ ok: false, output: [output, detail].filter(Boolean).join('\n') })
      }
    )
  })
}

async function installSkillCollection(source: string): Promise<MarketplaceInstallResult> {
  const match = /^skills:github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(source)
  if (!match) return { ok: false, output: 'Invalid skills install source.' }

  const [, owner, repo] = match
  // `path.join` would treat a bare `.` or `..` segment as a directory move;
  // reject it here even though the snapshot is curated, so a future data bug
  // cannot write outside the skills directory.
  if (!isRepoSegment(owner) || !isRepoSegment(repo)) {
    return { ok: false, output: 'Invalid skills install source.' }
  }
  const skillsDirectory = path.resolve(agentDirectory(), 'skills')
  try {
    mkdirSync(skillsDirectory, { recursive: true })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, output: message }
  }

  // Owner-qualified so repositories that share a name (mattpocock/skills and
  // anthropics/skills) get separate clones instead of pulling over each other.
  const destination = resolveSkillInstallTarget(skillsDirectory, skillCollectionFolder(owner, repo))
  if (!destination) return { ok: false, output: 'Invalid skills install target.' }

  const result = destination.exists
    ? await runGit(['-C', destination.target, 'pull', '--ff-only'])
    : await runGit([
        'clone',
        '--depth',
        '1',
        `https://github.com/${owner}/${repo}`,
        destination.target
      ])
  return { ok: result.ok, output: result.output }
}

/**
 * Install one npm package by name. The marketplace card for a search result
 * outside the curated snapshot only has a package name, so this validates it
 * here instead of trusting a raw source string from the renderer.
 */
export async function installNpmPackage(
  packageName: string,
  options: MarketplaceInstallOptions = {}
): Promise<MarketplaceInstallResult> {
  invalidateManagedPackages()
  try {
    const name = typeof packageName === 'string' ? packageName.trim() : ''
    if (!isValidNpmPackageName(name)) {
      throw new Error('Invalid npm package name.')
    }
    const result = await runPiCli(['install', `npm:${name}`], {
      cwd: options.cwd && options.cwd.trim() ? options.cwd : undefined,
      customPiPath: options.customPiPath,
      timeoutMs: INSTALL_TIMEOUT_MS,
      onOutput: options.onProgress
    })
    return {
      ok: result.code === 0,
      output: `${result.stdout}\n${result.stderr}`.trim()
    }
  } finally {
    invalidateManagedPackages()
  }
}

/**
 * Install one marketplace entry by id. The source is looked up in the current
 * snapshot, so the renderer can never hand the main process a command to run.
 */
export async function installMarketplaceEntry(
  id: string,
  options: MarketplaceInstallOptions = {},
  userDataDir: string = app.getPath('userData')
): Promise<MarketplaceInstallResult> {
  invalidateManagedPackages()
  try {
    if (typeof id !== 'string' || !id.trim()) {
      throw new Error('Invalid marketplace entry id.')
    }
    // A local package is not in the catalog; the id is resolved against the
    // folder this build scanned, so the renderer still never names a path.
    if (id.trim().toLowerCase().startsWith('official:')) {
      const listing = findOfficialListing(id)
      if (!listing) throw new Error(`Unknown official package: ${id}`)
      const source = listing.install.trim()
      const kind = installSourceKind(source)
      if (!kind) {
        throw new Error(`Official package ${listing.id} has an unsupported install source.`)
      }
      if (kind === 'skills') return await installSkillCollection(source)
      const result = await runPiCli(['install', source], {
        cwd: options.cwd && options.cwd.trim() ? options.cwd : undefined,
        customPiPath: options.customPiPath,
        timeoutMs: INSTALL_TIMEOUT_MS,
        onOutput: options.onProgress
      })
      return {
        ok: result.code === 0,
        output: `${result.stdout}\n${result.stderr}`.trim()
      }
    }
    if (id.trim().toLowerCase().startsWith('local:')) {
      const local = await findLocalPackage(id)
      if (!local) throw new Error(`Unknown local package: ${id}`)
      const installOptions = {
        cwd: options.cwd && options.cwd.trim() ? options.cwd : undefined,
        customPiPath: options.customPiPath,
        timeoutMs: INSTALL_TIMEOUT_MS,
        onOutput: options.onProgress
      }
      // The shelf package is published to npm under its own name; install that
      // first so the reader gets the registry copy (and its updates). A build
      // that is offline, or a package that is not published yet, falls back to
      // the folder this build ships, which is the same package.
      if (local.entry.install.startsWith('npm:')) {
        const npmResult = await runPiCli(['install', local.entry.install], installOptions)
        if (npmResult.code === 0) {
          return {
            ok: true,
            output: `${npmResult.stdout}\n${npmResult.stderr}`.trim()
          }
        }
      }
      const result = await runPiCli(['install', local.dir], installOptions)
      return {
        ok: result.code === 0,
        output: `${result.stdout}\n${result.stderr}`.trim()
      }
    }
    const snapshot = await listMarketplace(userDataDir)
    const wanted = id.trim().toLowerCase()
    const entry = snapshot.entries.find((item) => item.id.toLowerCase() === wanted)
    if (!entry) throw new Error(`Unknown marketplace entry: ${id}`)

    const source = entry.install.trim()
    const kind = installSourceKind(source)
    if (!kind) {
      throw new Error(`Marketplace entry ${entry.id} has an unsupported install source.`)
    }
    if (kind === 'skills') return await installSkillCollection(source)

    const result = await runPiCli(['install', source], {
      cwd: options.cwd && options.cwd.trim() ? options.cwd : undefined,
      customPiPath: options.customPiPath,
      timeoutMs: INSTALL_TIMEOUT_MS,
      onOutput: options.onProgress
    })
    return {
      ok: result.code === 0,
      output: `${result.stdout}\n${result.stderr}`.trim()
    }
  } finally {
    invalidateManagedPackages()
  }
}
