import { existsSync, mkdirSync, promises as fsp, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { PiCommand } from '@shared/types'
import { acquireBundledPiCliCommand, isBundledPiCliMaintenanceInProgress } from './cli'
import { PiRpcClient } from './rpc-client'
import { resolvePiLaunch } from './locate'

const SKILL_CACHE_MAX_ENTRIES = 24
const SKILL_FILE_CACHE_LIMIT = 512
const MAX_SKILL_FILE_BYTES = 512 * 1024
const MAX_DISK_CACHE_BYTES = 2 * 1024 * 1024
const DISK_CACHE_VERSION = 1
const IGNORE_FILE_NAMES = ['.gitignore', '.ignore', '.fdignore']

interface WatchedPath {
  path: string
  token: string
}

interface SkillCacheEntry {
  key: string
  watched: WatchedPath[]
  commands: PiCommand[]
}

interface CachedSkillFile {
  dev: bigint
  ino: bigint
  ctimeNs: bigint
  mtimeNs: bigint
  size: bigint
  parsed: ParsedSkillFrontmatter | 'bail' | null
}

interface ParsedSkillFrontmatter {
  name?: string
  description: string
}

export interface DiscoverSkillCommandsOptions {
  /**
   * Ask an already-ready Pi runtime or standby for `get_commands` so we avoid
   * spawning a cold CLI process when one is already warm for this workspace.
   */
  queryLiveCommands?: () => Promise<PiCommand[] | undefined>
  /** Skip the direct disk scanner (used by tests and benchmarks to compare paths). */
  disableDiskScan?: boolean
}

const skillCache = new Map<string, SkillCacheEntry>()
const inFlightDiscoveries = new Map<string, Promise<PiCommand[]>>()
const skillFileCache = new Map<string, CachedSkillFile>()

let diskCachePath: string | null = null
let diskCacheLoaded = false
let cacheGeneration = 0

export interface SkillCommandsCacheGuard {
  generation: number
  fingerprint: string
}

/**
 * Configure a persistent on-disk snapshot for discovered skill commands.
 * Every cached entry is validated against live `stat()` tokens before reuse so
 * edited, added, or removed skills invalidate immediately across app restarts.
 */
export function configureSkillCommandsCache(filePath: string | null): void {
  diskCachePath = filePath ? path.resolve(filePath) : null
  diskCacheLoaded = false
}

export function invalidateSkillCommandsCache(): void {
  cacheGeneration += 1
  skillCache.clear()
  inFlightDiscoveries.clear()
  skillFileCache.clear()
  if (diskCachePath) {
    try { unlinkSync(diskCachePath) } catch { /* cache file may not exist */ }
  }
}

function agentDirectory(): string {
  const env = process.env.PI_CODING_AGENT_DIR
  return env && env.trim() ? path.resolve(env.trim()) : path.join(os.homedir(), '.pi', 'agent')
}

function homeDirectory(): string {
  return process.env.HOME?.trim() || os.homedir()
}

function normalizePathKey(target: string): string {
  const resolved = path.resolve(target)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}


function cacheKeyFor(cwd: string, customPiPath: string | undefined, trustProject: boolean): string {
  return [
    normalizePathKey(cwd),
    customPiPath?.trim() ?? '',
    trustProject ? '1' : '0',
    normalizePathKey(agentDirectory()),
    normalizePathKey(homeDirectory())
  ].join('\0')
}

function statToken(target: string): string {
  try {
    const st = statSync(target, { bigint: true })
    return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.size}`
  } catch {
    return '-'
  }
}

async function statTokenAsync(target: string): Promise<string> {
  try {
    const st = await fsp.stat(target, { bigint: true })
    return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.size}`
  } catch {
    return '-'
  }
}

async function realPathAsync(target: string): Promise<string> {
  try {
    return await fsp.realpath(target)
  } catch {
    return path.resolve(target)
  }
}

async function buildWatchedFromPathsAsync(paths: Iterable<string>): Promise<WatchedPath[]> {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const target of paths) {
    const key = normalizePathKey(target)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(target)
  }
  return Promise.all(unique.map(async (target) => ({ path: target, token: await statTokenAsync(target) })))
}

function findGitRepoRoot(startDir: string): string | null {
  let dir = path.resolve(startDir)
  for (;;) {
    if (existsSync(path.join(dir, '.git'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

function collectAncestorAgentsSkillDirs(cwd: string, userAgentsSkillsDir: string): string[] {
  const dirs: string[] = []
  const userKey = normalizePathKey(userAgentsSkillsDir)
  const resolvedCwd = path.resolve(cwd)
  const gitRoot = findGitRepoRoot(resolvedCwd)
  let dir = resolvedCwd
  for (;;) {
    const candidate = path.join(dir, '.agents', 'skills')
    if (normalizePathKey(candidate) !== userKey) dirs.push(candidate)
    if (gitRoot && normalizePathKey(dir) === normalizePathKey(gitRoot)) break
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return dirs
}

function baseWatchTargets(cwd: string, trustProject: boolean): string[] {
  const agentDir = agentDirectory()
  const userAgentsSkillsDir = path.join(homeDirectory(), '.agents', 'skills')
  const targets = [
    path.join(agentDir, 'skills'),
    path.join(agentDir, 'settings.json'),
    userAgentsSkillsDir
  ]
  if (trustProject) {
    targets.push(
      path.join(cwd, '.pi', 'skills'),
      path.join(cwd, '.pi', 'settings.json'),
      ...collectAncestorAgentsSkillDirs(cwd, userAgentsSkillsDir)
    )
  }
  return targets
}

function rootFingerprint(cwd: string, trustProject: boolean): string {
  return baseWatchTargets(cwd, trustProject).map(statToken).join('|')
}

/**
 * Snapshot the invalidation generation and root stat fingerprint *before* an
 * async discovery or `get_commands` RPC begins so a concurrent mutation cannot
 * cause stale results to be persisted under post-mutation stat tokens.
 */
export function snapshotSkillCommandsCacheGuard(
  cwd: string,
  trustProject: boolean
): SkillCommandsCacheGuard {
  return {
    generation: cacheGeneration,
    fingerprint: cwd ? rootFingerprint(cwd, trustProject) : ''
  }
}

function canStoreCacheEntry(
  cwd: string,
  trustProject: boolean,
  guard: SkillCommandsCacheGuard
): boolean {
  return (
    guard.generation === cacheGeneration &&
    rootFingerprint(cwd, trustProject) === guard.fingerprint
  )
}

function isCacheEntryFresh(entry: SkillCacheEntry): boolean {
  for (const item of entry.watched) {
    if (statToken(item.path) !== item.token) return false
  }
  return true
}

function cloneCommands(commands: readonly PiCommand[]): PiCommand[] {
  return commands.map((command) => ({
    ...command,
    ...(command.sourceInfo ? { sourceInfo: { ...command.sourceInfo } } : {})
  }))
}

function loadDiskCacheIfNeeded(): void {
  if (diskCacheLoaded || !diskCachePath) return
  diskCacheLoaded = true
  try {
    const st = statSync(diskCachePath)
    if (!st.isFile() || st.size > MAX_DISK_CACHE_BYTES) return
    const parsed = JSON.parse(readFileSync(diskCachePath, 'utf8')) as {
      version?: unknown
      entries?: unknown
    }
    if (parsed?.version !== DISK_CACHE_VERSION || !Array.isArray(parsed.entries)) return
    for (const raw of parsed.entries) {
      if (!raw || typeof raw !== 'object') continue
      const candidate = raw as { key?: unknown; watched?: unknown; commands?: unknown }
      if (typeof candidate.key !== 'string' || !Array.isArray(candidate.watched) || !Array.isArray(candidate.commands)) {
        continue
      }
      const watched: WatchedPath[] = []
      let valid = true
      for (const item of candidate.watched) {
        if (!item || typeof item !== 'object') {
          valid = false
          break
        }
        const entry = item as { path?: unknown; token?: unknown }
        if (typeof entry.path !== 'string' || typeof entry.token !== 'string') {
          valid = false
          break
        }
        watched.push({ path: entry.path, token: entry.token })
      }
      if (!valid || watched.length === 0) continue
      const commands: PiCommand[] = []
      for (const cmd of candidate.commands) {
        if (!cmd || typeof cmd !== 'object') continue
        const item = cmd as PiCommand
        if (typeof item.name !== 'string' || item.source !== 'skill') continue
        commands.push(item)
      }
      if (!skillCache.has(candidate.key)) {
        skillCache.set(candidate.key, { key: candidate.key, watched, commands })
      }
    }
  } catch {
    /* ignore missing or corrupt cache files */
  }
}

function persistDiskCache(): void {
  if (!diskCachePath) return
  try {
    const dir = path.dirname(diskCachePath)
    mkdirSync(dir, { recursive: true })
    const entries = [...skillCache.values()].slice(-SKILL_CACHE_MAX_ENTRIES)
    const payload = JSON.stringify({ version: DISK_CACHE_VERSION, entries })
    if (Buffer.byteLength(payload, 'utf8') > MAX_DISK_CACHE_BYTES) return
    const temp = `${diskCachePath}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temp, payload, 'utf8')
    try {
      renameSync(temp, diskCachePath)
    } catch {
      try { unlinkSync(temp) } catch { /* ignore */ }
    }
  } catch {
    /* best-effort persistence */
  }
}

function storeCacheEntry(key: string, watched: WatchedPath[], commands: PiCommand[]): void {
  skillCache.delete(key)
  if (skillCache.size >= SKILL_CACHE_MAX_ENTRIES) {
    const oldest = skillCache.keys().next().value
    if (oldest !== undefined) skillCache.delete(oldest)
  }
  skillCache.set(key, { key, watched, commands })
  persistDiskCache()
}

function buildWatchedFromPaths(paths: Iterable<string>): WatchedPath[] {
  const seen = new Set<string>()
  const watched: WatchedPath[] = []
  for (const target of paths) {
    if (!target) continue
    const resolved = path.resolve(target)
    const norm = normalizePathKey(resolved)
    if (seen.has(norm)) continue
    seen.add(norm)
    watched.push({ path: resolved, token: statToken(resolved) })
  }
  return watched
}

function collectWatchedPathsForCommands(
  cwd: string,
  trustProject: boolean,
  commands: readonly PiCommand[]
): WatchedPath[] {
  const targets = new Set<string>(baseWatchTargets(cwd, trustProject))
  for (const command of commands) {
    const filePath = command.sourceInfo?.path
    if (typeof filePath === 'string' && filePath) {
      targets.add(filePath)
      targets.add(path.dirname(filePath))
    }
    const baseDir = command.sourceInfo?.baseDir
    if (typeof baseDir === 'string' && baseDir) {
      targets.add(baseDir)
      const parent = path.dirname(baseDir)
      if (parent && parent !== baseDir) targets.add(parent)
    }
  }
  return buildWatchedFromPaths(targets)
}

/**
 * Passively populate the skill command cache whenever a live Pi runtime answers
 * `get_commands`, so later cold composers reuse the verified list immediately.
 */
export function seedSkillCommandsCache(
  cwd: string,
  customPiPath: string | undefined,
  trustProject: boolean,
  commands: readonly PiCommand[],
  guard?: SkillCommandsCacheGuard
): void {
  if (!cwd) return
  if (guard && !canStoreCacheEntry(cwd, trustProject, guard)) return
  loadDiskCacheIfNeeded()
  const skills = commands.filter((command) => command.source === 'skill')
  const key = cacheKeyFor(cwd, customPiPath, trustProject)
  const watched = collectWatchedPathsForCommands(cwd, trustProject, skills)
  if (guard && !canStoreCacheEntry(cwd, trustProject, guard)) return
  storeCacheEntry(key, watched, cloneCommands(skills))
}

/* ------------------------------------------------------------------ *
 * Tier 3: Direct disk skill discovery matching Pi CLI's semantics
 * ------------------------------------------------------------------ */

function isPattern(entry: string): boolean {
  return (
    entry.startsWith('!') ||
    entry.startsWith('+') ||
    entry.startsWith('-') ||
    entry.includes('*') ||
    entry.includes('?')
  )
}

interface IgnoreRule {
  negated: boolean
  dirOnly: boolean
  regex: RegExp
}

function escapeRegexChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch
}

function globToRegexSource(pattern: string): string {
  let out = ''
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 2
        } else {
          out += '.*'
          i += 1
        }
      } else {
        out += '[^/]*'
      }
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      continue
    }
    if (ch === '[') {
      const end = pattern.indexOf(']', i + 1)
      if (end > i + 1) {
        let body = pattern.slice(i + 1, end)
        if (body.startsWith('!')) body = '^' + body.slice(1)
        out += `[${body}]`
        i = end
        continue
      }
    }
    out += escapeRegexChar(ch)
  }
  return out
}

function compileIgnoreRule(rawLine: string, prefixPosix: string): IgnoreRule | null {
  const trimmed = rawLine.trim()
  if (!trimmed || (trimmed.startsWith('#') && !trimmed.startsWith('\\#'))) return null
  let line = rawLine.replace(/\r$/, '')
  let negated = false
  if (line.startsWith('!')) {
    negated = true
    line = line.slice(1)
  } else if (line.startsWith('\\!') || line.startsWith('\\#')) {
    line = line.slice(1)
  }
  let dirOnly = false
  if (line.endsWith('/')) {
    dirOnly = true
    line = line.slice(0, -1)
  }
  if (!line) return null
  const anchored = line.startsWith('/') || line.includes('/')
  if (line.startsWith('/')) line = line.slice(1)
  const fullPattern = prefixPosix ? `${prefixPosix}${anchored ? '' : '**/'}${line}` : line
  const regex =
    anchored || prefixPosix
      ? new RegExp(`^${globToRegexSource(fullPattern)}(?:/.*)?$`)
      : new RegExp(`^(?:.*/)?${globToRegexSource(fullPattern)}(?:/.*)?$`)
  return { negated, dirOnly, regex }
}

class SkillIgnoreMatcher {
  private readonly rules: IgnoreRule[] = []

  async addFromDirAsync(dir: string, rootDir: string, entryNames: Set<string>, watched: Set<string>): Promise<void> {
    let prefix: string | undefined
    for (const name of IGNORE_FILE_NAMES) {
      if (!entryNames.has(name)) continue
      const full = path.join(dir, name)
      watched.add(full)
      if (prefix === undefined) {
        const rel = path.relative(rootDir, dir).split(path.sep).join('/')
        prefix = rel ? `${rel}/` : ''
      }
      try {
        const content = await fsp.readFile(full, 'utf8')
        for (const rawLine of content.split(/\r?\n/)) {
          const rule = compileIgnoreRule(rawLine, prefix)
          if (rule) this.rules.push(rule)
        }
      } catch {
        /* ignore unreadable ignore files, matching Pi's addIgnoreRules */
      }
    }
  }

  ignores(relPosix: string, isDir: boolean): boolean {
    let ignored = false
    for (const rule of this.rules) {
      if (rule.dirOnly && !isDir) continue
      if (rule.regex.test(relPosix)) {
        ignored = !rule.negated
      }
    }
    return ignored
  }
}

function resolveUserPath(raw: string, baseDir: string): string {
  const trimmed = raw.trim()
  if (trimmed === '~') return homeDirectory()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDirectory(), trimmed.slice(2))
  }
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(baseDir, trimmed)
}

function parseNpmPackageName(spec: string): string | null {
  const rest = spec.slice('npm:'.length).trim()
  if (!rest) return null
  if (rest.startsWith('@')) {
    const slash = rest.indexOf('/')
    if (slash < 0) return null
    const atVersion = rest.indexOf('@', slash + 1)
    const name = atVersion >= 0 ? rest.slice(0, atVersion) : rest
    return name.length > slash + 1 ? name : null
  }
  const atVersion = rest.indexOf('@')
  const name = atVersion >= 0 ? rest.slice(0, atVersion) : rest
  return name || null
}

async function readSettingsJsonAsync(filePath: string): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false }> {
  let raw: string
  try {
    raw = await fsp.readFile(filePath, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: true, data: {} }
    return { ok: false }
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false }
    return { ok: true, data: parsed as Record<string, unknown> }
  } catch {
    return { ok: false }
  }
}

interface SkillScanEntry {
  filePath: string
  realKey?: string
}

interface SkillScanCandidate {
  filePath: string
  realKey?: string
  source: string
  scope: 'project' | 'user'
  origin: 'top-level' | 'package'
  baseDir: string
}

async function collectSkillEntriesFromDir(
  dir: string,
  mode: 'pi' | 'agents',
  watched: Set<string>,
  ignoreMatcher?: SkillIgnoreMatcher,
  rootDir = dir,
  visitedDirs = new Set<string>(),
  knownRealDir?: string
): Promise<{ ok: true; files: SkillScanEntry[] } | { ok: false }> {
  watched.add(dir)
  let dirEntries
  try {
    dirEntries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return { ok: true, files: [] }
  }
  const realDir = knownRealDir ?? await realPathAsync(dir)
  const dirRealKey = normalizePathKey(realDir)
  if (visitedDirs.has(dirRealKey)) return { ok: true, files: [] }
  visitedDirs.add(dirRealKey)

  let hasIgnoreFile = false
  for (const entry of dirEntries) {
    if (entry.name === '.gitignore' || entry.name === '.ignore' || entry.name === '.fdignore') {
      hasIgnoreFile = true
      break
    }
  }
  let ig = ignoreMatcher
  if (hasIgnoreFile) {
    const entryNames = new Set(dirEntries.map((entry) => entry.name))
    ig = ig ?? new SkillIgnoreMatcher()
    await ig.addFromDirAsync(dir, rootDir, entryNames, watched)
  }

  for (const entry of dirEntries) {
    if (entry.name !== 'SKILL.md') continue
    const fullPath = path.join(dir, entry.name)
    const isSymlink = entry.isSymbolicLink()
    let isFile = entry.isFile()
    if (isSymlink) {
      try {
        isFile = (await fsp.stat(fullPath)).isFile()
      } catch {
        continue
      }
    }
    const ignored = ig ? ig.ignores(path.relative(rootDir, fullPath).split(path.sep).join('/'), false) : false
    if (isFile && !ignored) {
      return {
        ok: true,
        files: [{ filePath: fullPath, ...(isSymlink ? {} : { realKey: normalizePathKey(path.join(realDir, entry.name)) }) }]
      }
    }
  }

  type Slot = { kind: 'file'; entry: SkillScanEntry } | { kind: 'dir'; promise: Promise<{ ok: true; files: SkillScanEntry[] } | { ok: false }> }
  const slots: Slot[] = []
  for (const entry of dirEntries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const fullPath = path.join(dir, entry.name)
    const isSymlink = entry.isSymbolicLink()
    let isDir = entry.isDirectory()
    let isFile = entry.isFile()
    if (isSymlink) {
      try {
        const st = await fsp.stat(fullPath)
        isDir = st.isDirectory()
        isFile = st.isFile()
      } catch {
        continue
      }
    }
    if (
      isFile &&
      entry.name.endsWith('.md') &&
      ((mode === 'pi' && dir === rootDir) || (mode === 'agents' && dir !== rootDir))
    ) {
      const ignored = ig ? ig.ignores(path.relative(rootDir, fullPath).split(path.sep).join('/'), false) : false
      if (!ignored) {
        slots.push({
          kind: 'file',
          entry: { filePath: fullPath, ...(isSymlink ? {} : { realKey: normalizePathKey(path.join(realDir, entry.name)) }) }
        })
      }
      continue
    }
    if (isDir) {
      const ignored = ig ? ig.ignores(path.relative(rootDir, fullPath).split(path.sep).join('/'), true) : false
      if (!ignored) {
        const childRealDir = isSymlink ? undefined : path.join(realDir, entry.name)
        slots.push({
          kind: 'dir',
          promise: collectSkillEntriesFromDir(fullPath, mode, watched, ig, rootDir, visitedDirs, childRealDir)
        })
      }
    }
  }

  const files: SkillScanEntry[] = []
  for (const slot of slots) {
    if (slot.kind === 'file') {
      files.push(slot.entry)
    } else {
      const sub = await slot.promise
      if (!sub.ok) return sub
      for (const file of sub.files) files.push(file)
    }
  }
  return { ok: true, files }
}

function unquoteYamlScalar(raw: string): string | null {
  const value = raw.trim()
  if (!value) return ''
  if (value.startsWith('"')) {
    if (value.length < 2 || !value.endsWith('"')) return null
    try {
      return JSON.parse(value) as string
    } catch {
      return null
    }
  }
  if (value.startsWith("'")) {
    if (value.length < 2 || !value.endsWith("'")) return null
    return value.slice(1, -1).replace(/''/g, "'")
  }
  // Bail out on YAML anchors, tags, or flow collections on name/description.
  if (/^[&*!{[\]]/.test(value)) return null
  return value
}

/**
 * Parse `name` and `description` from a skill markdown file's YAML frontmatter.
 * Returns `'bail'` when syntax goes beyond standard scalar/quoted/block forms
 * so the caller can fall back to Pi's own YAML parser without guessing.
 */
function parseSkillFrontmatter(text: string): ParsedSkillFrontmatter | 'bail' | null {
  const source = text.replace(/^\uFEFF/, '')
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source)
  if (!match) return null

  const lines = match[1].split(/\r?\n/)
  let name: string | undefined
  let description: string | undefined

  for (let i = 0; i < lines.length; ) {
    const line = lines[i]
    if (!line.trim() || /^\s*#/.test(line)) {
      i += 1
      continue
    }
    if (/^\s/.test(line)) {
      // Nested mapping/list under a field we don't care about (e.g. metadata).
      i += 1
      continue
    }
    const colon = line.indexOf(':')
    if (colon < 0) {
      i += 1
      continue
    }
    const key = line.slice(0, colon).trim()
    const rest = line.slice(colon + 1).trim()
    i += 1

    if (key !== 'name' && key !== 'description') {
      continue
    }

    // YAML block scalar (`|`, `>`, `|-`, `>-`, `|+`, `>+`).
    const blockMatch = /^([|>])([+-])?(?:\d+)?(?:\s+#.*)?$/.exec(rest)
    if (blockMatch) {
      const style = blockMatch[1]
      const chomp = blockMatch[2] ?? ''
      const blockLines: string[] = []
      let baseIndent = -1
      while (i < lines.length) {
        const next = lines[i]
        if (!next.trim()) {
          blockLines.push('')
          i += 1
          continue
        }
        const indentMatch = /^(\s+)/.exec(next)
        if (!indentMatch) break
        const indent = indentMatch[1].length
        if (baseIndent < 0) baseIndent = indent
        if (indent < baseIndent) break
        blockLines.push(next.slice(baseIndent))
        i += 1
      }
      // Trim trailing blank lines for strip/clip semantics.
      let trailingBlanks = 0
      while (blockLines.length > 0 && blockLines[blockLines.length - 1] === '') {
        blockLines.pop()
        trailingBlanks += 1
      }
      let joined: string
      if (style === '>') {
        // Fold single newlines between non-empty lines to spaces.
        const out: string[] = []
        for (let k = 0; k < blockLines.length; k += 1) {
          const cur = blockLines[k]
          if (k === 0) {
            out.push(cur)
          } else if (cur === '' || blockLines[k - 1] === '') {
            out.push('\n' + cur)
          } else {
            out.push(' ' + cur)
          }
        }
        joined = out.join('')
      } else {
        joined = blockLines.join('\n')
      }
      if (chomp === '-') {
        // strip
      } else if (chomp === '+') {
        joined += '\n'.repeat(trailingBlanks + 1)
      } else if (joined.length > 0) {
        joined += '\n'
      }
      if (key === 'name') name = joined.trim()
      else description = joined
      continue
    }

    if (rest === '') {
      // Multi-line indented plain scalar or nested mapping.
      const extra: string[] = []
      while (i < lines.length && (/^\s+/.test(lines[i]) || !lines[i].trim())) {
        if (lines[i].trim()) extra.push(lines[i].trim())
        i += 1
      }
      if (extra.length > 0) return 'bail'
      continue
    }

    // Check for multi-line wrapped plain/quoted scalar continuing on next indented line.
    if (i < lines.length && /^\s+\S/.test(lines[i])) {
      return 'bail'
    }

    const parsed = unquoteYamlScalar(rest)
    if (parsed === null) return 'bail'
    if (key === 'name') name = parsed
    else description = parsed
  }

  if (typeof description !== 'string' || description.trim() === '') return null
  return { ...(name ? { name } : {}), description }
}

async function readSkillFile(filePath: string): Promise<ParsedSkillFrontmatter | 'bail' | null> {
  let st
  try {
    st = await fsp.stat(filePath, { bigint: true })
  } catch {
    return null
  }
  if (!st.isFile() || st.size > BigInt(MAX_SKILL_FILE_BYTES)) return null
  const cached = skillFileCache.get(filePath)
  if (
    cached &&
    cached.dev === st.dev &&
    cached.ino === st.ino &&
    cached.ctimeNs === st.ctimeNs &&
    cached.mtimeNs === st.mtimeNs &&
    cached.size === st.size
  ) {
    skillFileCache.delete(filePath)
    skillFileCache.set(filePath, cached)
    return cached.parsed
  }
  let parsed: ParsedSkillFrontmatter | 'bail' | null
  try {
    parsed = parseSkillFrontmatter(await fsp.readFile(filePath, 'utf8'))
  } catch {
    parsed = null
  }
  if (skillFileCache.size >= SKILL_FILE_CACHE_LIMIT) {
    const oldest = skillFileCache.keys().next().value
    if (oldest !== undefined) skillFileCache.delete(oldest)
  }
  skillFileCache.set(filePath, {
    dev: st.dev,
    ino: st.ino,
    ctimeNs: st.ctimeNs,
    mtimeNs: st.mtimeNs,
    size: st.size,
    parsed
  })
  return parsed
}

interface ResolvedPackageSpec {
  sourceStr: string
  pkgRoot: string
  isObjectFilter: boolean
}

async function collectPackageSkillCandidates(
  rawPackages: unknown,
  scope: 'project' | 'user',
  baseDir: string,
  watched: Set<string>,
  out: SkillScanCandidate[]
): Promise<boolean> {
  if (rawPackages === undefined) return true
  if (!Array.isArray(rawPackages)) return false

  const specs: ResolvedPackageSpec[] = []
  const seenPkgRoots = new Set<string>()

  for (const pkg of rawPackages) {
    let sourceStr: string
    let isObjectFilter = false
    let skipSkills = false
    if (typeof pkg === 'string') {
      sourceStr = pkg.trim()
    } else if (pkg && typeof pkg === 'object' && !Array.isArray(pkg)) {
      // Support Pi package objects whose skill filter is unambiguous (skills: []
      // disables package skills; skills: undefined uses default package skills;
      // autoload: false with empty/undefined skills contributes no skills).
      // Non-empty glob/delta filters fall back to Pi's PackageManager.
      const obj = pkg as Record<string, unknown>
      if (typeof obj.source !== 'string') return false
      sourceStr = obj.source.trim()
      if (!sourceStr) continue
      const skillsFilter = obj.skills
      if (obj.autoload === false) {
        if (skillsFilter === undefined || (Array.isArray(skillsFilter) && skillsFilter.length === 0)) {
          continue
        }
        return false
      }
      if (skillsFilter !== undefined) {
        if (Array.isArray(skillsFilter) && skillsFilter.length === 0) {
          skipSkills = true
        } else {
          return false
        }
      }
      isObjectFilter = true
    } else {
      return false
    }
    if (!sourceStr) continue

    let pkgRoot: string
    if (sourceStr.startsWith('npm:')) {
      const pkgName = parseNpmPackageName(sourceStr)
      if (!pkgName) return false
      pkgRoot = path.join(baseDir, 'npm', 'node_modules', ...pkgName.split('/'))
    } else if (/^(?:git:|https?:\/\/|ssh:\/\/|github:)/i.test(sourceStr)) {
      return false
    } else {
      pkgRoot = resolveUserPath(sourceStr, baseDir)
    }

    const rootKey = normalizePathKey(pkgRoot)
    if (skipSkills) {
      if (seenPkgRoots.has(rootKey)) return false
      continue
    }
    seenPkgRoots.add(rootKey)
    specs.push({ sourceStr, pkgRoot, isObjectFilter })
  }

  const perPkgResults = await Promise.all(
    specs.map(async ({ sourceStr, pkgRoot, isObjectFilter }): Promise<{ ok: true; candidates: SkillScanCandidate[] } | { ok: false }> => {
      watched.add(pkgRoot)
      let pkgStats
      try {
        pkgStats = await fsp.stat(pkgRoot)
      } catch {
        return { ok: true, candidates: [] }
      }
      if (!pkgStats.isDirectory()) return { ok: true, candidates: [] }

      const pkgJsonPath = path.join(pkgRoot, 'package.json')
      watched.add(pkgJsonPath)
      let hasManifestResources = false
      let manifestSkills: unknown
      let pkgJsonRaw: string | null = null
      try {
        pkgJsonRaw = await fsp.readFile(pkgJsonPath, 'utf8')
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') return { ok: false }
      }
      if (pkgJsonRaw !== null) {
        try {
          const pkgJson = JSON.parse(pkgJsonRaw) as { pi?: Record<string, unknown> }
          const manifest = pkgJson?.pi
          if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
            hasManifestResources =
              manifest.extensions !== undefined ||
              manifest.skills !== undefined ||
              manifest.prompts !== undefined ||
              manifest.themes !== undefined
            manifestSkills = manifest.skills
          }
        } catch {
          return { ok: false }
        }
      }

      const pkgOut: SkillScanCandidate[] = []
      // For filtered package objects with skills: undefined, Pi's collectDefaultResources
      // falls back to convention skills/ when manifest.skills is absent.
      if (hasManifestResources && (!isObjectFilter || manifestSkills !== undefined)) {
        if (manifestSkills === undefined) return { ok: true, candidates: pkgOut }
        if (!Array.isArray(manifestSkills)) return { ok: false }
        for (const entry of manifestSkills) {
          if (typeof entry !== 'string' || isPattern(entry)) return { ok: false }
          const resolved = path.resolve(pkgRoot, entry)
          watched.add(resolved)
          let st
          try {
            st = await fsp.stat(resolved)
          } catch {
            continue
          }
          if (st.isFile()) {
            if (resolved.endsWith('.md')) {
              pkgOut.push({ filePath: resolved, source: sourceStr, scope, origin: 'package', baseDir: pkgRoot })
            }
          } else if (st.isDirectory()) {
            const collected = await collectSkillEntriesFromDir(resolved, 'pi', watched)
            if (!collected.ok) return { ok: false }
            for (const item of collected.files) {
              pkgOut.push({ filePath: item.filePath, realKey: item.realKey, source: sourceStr, scope, origin: 'package', baseDir: pkgRoot })
            }
          }
        }
      } else {
        const skillsDir = path.join(pkgRoot, 'skills')
        watched.add(skillsDir)
        const collected = await collectSkillEntriesFromDir(skillsDir, 'pi', watched)
        if (!collected.ok) return { ok: false }
        for (const item of collected.files) {
          pkgOut.push({ filePath: item.filePath, realKey: item.realKey, source: sourceStr, scope, origin: 'package', baseDir: pkgRoot })
        }
      }
      return { ok: true, candidates: pkgOut }
    })
  )

  for (const res of perPkgResults) {
    if (!res.ok) return false
    for (const candidate of res.candidates) out.push(candidate)
  }
  return true
}

async function scanSkillsFromDisk(
  cwd: string,
  trustProject: boolean
): Promise<{ ok: true; commands: PiCommand[]; watched: WatchedPath[] } | { ok: false }> {
  const agentDir = agentDirectory()
  const userSettingsPath = path.join(agentDir, 'settings.json')
  const projectBaseDir = path.join(cwd, '.pi')
  const projectSettingsPath = path.join(projectBaseDir, 'settings.json')
  const userAgentsSkillsDir = path.join(homeDirectory(), '.agents', 'skills')

  const watched = new Set<string>(baseWatchTargets(cwd, trustProject))

  const [userSettings, projectSettings] = await Promise.all([
    readSettingsJsonAsync(userSettingsPath),
    trustProject ? readSettingsJsonAsync(projectSettingsPath) : Promise.resolve({ ok: true as const, data: {} as Record<string, unknown> })
  ])
  if (!userSettings.ok) return { ok: false }
  if (Array.isArray(userSettings.data.skills) && userSettings.data.skills.length > 0) {
    return { ok: false }
  }
  if (!projectSettings.ok) return { ok: false }
  if (trustProject && Array.isArray(projectSettings.data.skills) && projectSettings.data.skills.length > 0) {
    return { ok: false }
  }
  const projectSettingsData = trustProject ? projectSettings.data : {}

  // Follow Pi's exact precedence rank order while scanning independent roots in parallel:
  // 1) project auto (.pi/skills, ancestor .agents/skills) when trusted
  // 2) user auto (~/.pi/agent/skills, ~/.agents/skills)
  // 3) packages (project packages when trusted, then user packages)
  const ancestorDirs = trustProject ? collectAncestorAgentsSkillDirs(cwd, userAgentsSkillsDir) : []
  const projectPkgCandidates: SkillScanCandidate[] = []
  const userPkgCandidates: SkillScanCandidate[] = []

  const [projectPiSkills, ancestorSkillGroups, userPiSkills, userAgentsSkills, projectPkgsOk, userPkgsOk] = await Promise.all([
    trustProject
      ? collectSkillEntriesFromDir(path.join(projectBaseDir, 'skills'), 'pi', watched)
      : Promise.resolve({ ok: true as const, files: [] as SkillScanEntry[] }),
    Promise.all(ancestorDirs.map((ancestorDir) => collectSkillEntriesFromDir(ancestorDir, 'agents', watched))),
    collectSkillEntriesFromDir(path.join(agentDir, 'skills'), 'pi', watched),
    collectSkillEntriesFromDir(userAgentsSkillsDir, 'agents', watched),
    trustProject
      ? collectPackageSkillCandidates(projectSettingsData.packages, 'project', projectBaseDir, watched, projectPkgCandidates)
      : Promise.resolve(true),
    collectPackageSkillCandidates(userSettings.data.packages, 'user', agentDir, watched, userPkgCandidates)
  ])

  if (!projectPiSkills.ok || !userPiSkills.ok || !userAgentsSkills.ok || !projectPkgsOk || !userPkgsOk) {
    return { ok: false }
  }
  for (const group of ancestorSkillGroups) {
    if (!group.ok) return { ok: false }
  }

  const candidates: SkillScanCandidate[] = []
  if (trustProject) {
    for (const item of projectPiSkills.files) {
      candidates.push({ filePath: item.filePath, realKey: item.realKey, source: 'auto', scope: 'project', origin: 'top-level', baseDir: projectBaseDir })
    }
    for (let i = 0; i < ancestorDirs.length; i += 1) {
      const group = ancestorSkillGroups[i]
      if (!group.ok) return { ok: false }
      const baseDir = path.dirname(ancestorDirs[i])
      for (const item of group.files) {
        candidates.push({ filePath: item.filePath, realKey: item.realKey, source: 'auto', scope: 'project', origin: 'top-level', baseDir })
      }
    }
  }
  for (const item of userPiSkills.files) {
    candidates.push({ filePath: item.filePath, realKey: item.realKey, source: 'auto', scope: 'user', origin: 'top-level', baseDir: agentDir })
  }
  const userAgentsBaseDir = path.dirname(userAgentsSkillsDir)
  for (const item of userAgentsSkills.files) {
    candidates.push({ filePath: item.filePath, realKey: item.realKey, source: 'auto', scope: 'user', origin: 'top-level', baseDir: userAgentsBaseDir })
  }
  for (const candidate of projectPkgCandidates) candidates.push(candidate)
  for (const candidate of userPkgCandidates) candidates.push(candidate)

  for (const candidate of candidates) watched.add(candidate.filePath)

  const [resolvedCandidates, watchedEntries] = await Promise.all([
    Promise.all(
      candidates.map(async (candidate) => {
        const [realKey, parsed] = await Promise.all([
          candidate.realKey ? Promise.resolve(candidate.realKey) : realPathAsync(candidate.filePath).then(normalizePathKey),
          readSkillFile(candidate.filePath)
        ])
        return { candidate, realKey, parsed }
      })
    ),
    buildWatchedFromPathsAsync(watched)
  ])

  const seenRealPaths = new Set<string>()
  const seenNames = new Set<string>()
  const commands: PiCommand[] = []

  for (const { candidate, realKey, parsed } of resolvedCandidates) {
    if (seenRealPaths.has(realKey)) continue
    if (parsed === 'bail') return { ok: false }
    if (!parsed) continue
    const skillDir = path.dirname(candidate.filePath)
    const name = parsed.name || path.basename(skillDir)
    if (!name || seenNames.has(name)) continue
    seenRealPaths.add(realKey)
    seenNames.add(name)
    commands.push({
      name: `skill:${name}`,
      description: parsed.description,
      source: 'skill',
      sourceInfo: {
        path: candidate.filePath,
        source: candidate.source,
        scope: candidate.scope,
        origin: candidate.origin,
        baseDir: skillDir
      }
    })
  }

  return {
    ok: true,
    commands,
    watched: watchedEntries
  }
}

async function runDiscoverSkillCommands(
  cwd: string,
  customPiPath: string | undefined,
  trustProject: boolean
): Promise<{ commands: PiCommand[]; cacheable: boolean }> {
  let launch = resolvePiLaunch(customPiPath)
  const needsBundledGate = launch.source === 'bundled' ||
    (launch.source !== 'custom' && isBundledPiCliMaintenanceInProgress())
  if (launch.source === 'none' && !needsBundledGate) return { commands: [], cacheable: false }
  const releaseCli = needsBundledGate
    ? await acquireBundledPiCliCommand()
    : () => {}
  try {
    // Resolve again after acquiring the gate so a waiting default lookup uses
    // the bundled executable that is present once an update has finished.
    if (needsBundledGate) launch = resolvePiLaunch(customPiPath)
    if (launch.source === 'none') return { commands: [], cacheable: false }

    const safeCwd = existsSync(cwd) ? cwd : process.cwd()
    const client = new PiRpcClient({
      command: launch.command,
      args: [
        ...launch.prefixArgs,
        '--mode',
        'rpc',
        '--no-session',
        '--offline',
        '--no-extensions',
        trustProject ? '--approve' : '--no-approve'
      ],
      cwd: safeCwd,
      env: launch.env
    })

    try {
      client.start()
      await client.request({ type: 'get_state' }, 30_000)
      const data = await client.request<{ commands?: PiCommand[] }>({ type: 'get_commands' }, 30_000)
      return {
        commands: (data?.commands ?? []).filter((command) => command.source === 'skill'),
        cacheable: true
      }
    } finally {
      await client.stop()
    }
  } finally {
    releaseCli()
  }
}

/**
 * Discover Pi's Skills for a cold composer without starting its conversation
 * runtime.
 *
 * Layered lookup avoids spawning a cold Pi RPC process (~700–1,500 ms) on the
 * `/` and `+` composer paths:
 * 1. Stat-validated in-memory + persistent disk snapshot (~0.1–1.5 ms, 0 spawns)
 * 2. Reuse an already-ready Pi runtime or standby for the same workspace (~1 ms)
 * 3. Direct disk skill scan matching Pi's exact directory/package rules (~5–40 ms)
 * 4. Cold Pi RPC fallback for custom binaries, glob overrides, or complex YAML
 */
export async function discoverSkillCommands(
  cwd: string,
  customPiPath?: string,
  trustProject = false,
  options: DiscoverSkillCommandsOptions = {}
): Promise<PiCommand[]> {
  loadDiskCacheIfNeeded()
  const key = cacheKeyFor(cwd, customPiPath, trustProject)
  const cached = skillCache.get(key)
  if (cached && isCacheEntryFresh(cached)) {
    skillCache.delete(key)
    skillCache.set(key, cached)
    return cloneCommands(cached.commands)
  }

  const startGuard = snapshotSkillCommandsCacheGuard(cwd, trustProject)
  const inflightKey = `${key}\0${startGuard.generation}\0${startGuard.fingerprint}\0${options.disableDiskScan ? 'rpc' : 'fast'}`
  const existing = inFlightDiscoveries.get(inflightKey)
  if (existing) {
    return cloneCommands(await existing)
  }

  const task = (async (): Promise<PiCommand[]> => {
    // Tier 2: ask an already-ready runtime or standby for this workspace.
    if (options.queryLiveCommands) {
      try {
        const live = await options.queryLiveCommands()
        if (Array.isArray(live)) {
          const skills = live.filter((command) => command.source === 'skill')
          if (canStoreCacheEntry(cwd, trustProject, startGuard)) {
            const watched = collectWatchedPathsForCommands(cwd, trustProject, skills)
            if (canStoreCacheEntry(cwd, trustProject, startGuard)) {
              storeCacheEntry(key, watched, cloneCommands(skills))
            }
          }
          return skills
        }
      } catch {
        /* fall through to disk scan / RPC */
      }
    }

    // Tier 3: direct disk discovery when using the standard Pi CLI.
    if (!options.disableDiskScan && !customPiPath?.trim()) {
      const scanGuard = snapshotSkillCommandsCacheGuard(cwd, trustProject)
      const scanned = await scanSkillsFromDisk(cwd, trustProject)
      if (scanned.ok) {
        if (canStoreCacheEntry(cwd, trustProject, scanGuard)) {
          storeCacheEntry(key, scanned.watched, cloneCommands(scanned.commands))
        }
        return scanned.commands
      }
    }

    // Tier 4: cold Pi RPC fallback (still cached with stat validation).
    const rpcGuard = snapshotSkillCommandsCacheGuard(cwd, trustProject)
    const { commands, cacheable } = await runDiscoverSkillCommands(cwd, customPiPath, trustProject)
    if (cacheable && canStoreCacheEntry(cwd, trustProject, rpcGuard)) {
      const watched = collectWatchedPathsForCommands(cwd, trustProject, commands)
      if (canStoreCacheEntry(cwd, trustProject, rpcGuard)) {
        storeCacheEntry(key, watched, cloneCommands(commands))
      }
    }
    return commands
  })().finally(() => {
    if (inFlightDiscoveries.get(inflightKey) === task) {
      inFlightDiscoveries.delete(inflightKey)
    }
  })

  inFlightDiscoveries.set(inflightKey, task)
  return cloneCommands(await task)
}
