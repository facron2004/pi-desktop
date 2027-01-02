import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import type { MemoryEntry, MemoryKind, MemoryScope, MemoryState } from '@shared/types'
import { canonicalChildPath, canonicalSessionFile } from '../pi/session-file'
import { properLockfile } from '../proper-lockfile'
import { goalExperienceText, readGoalExperience } from './goal-experience'
import { redactSecrets } from './redact'

export const MAX_ENTRIES = 300
export const MAX_PROJECT_ENTRIES = 80
export const MAX_ENTRY_CHARS = 400
export const MAX_MEMORY_ERROR_CHARS = 4_096
const MAX_MEMORY_LEDGER_SESSIONS = 2_000
/**
 * How large the revision journal may grow before it is folded into the record.
 *
 * A settled turn that learned nothing durable still records which revision it
 * considered, and that mark used to rewrite the whole learning record — 205 KB
 * parsed and written for one line, ~16 ms of the turn. The mark is appended to a
 * small journal instead (`revisions.log`), and the next write of the record folds
 * the journal in: the record stays the one file that is read as truth, and the
 * journal is bounded by this size so it cannot grow without a fold.
 */
const MAX_REVISION_LOG_BYTES = 128 * 1024
/** Codex caps its injected summary by UTF-8 bytes; CJK text is 3 bytes a character. */
export const MAX_SUMMARY_BYTES = 10_000
/** Kept as a character ceiling for callers that want a stricter prose budget. */
export const MAX_SUMMARY_CHARS = 8000

/**
 * The rollout notes are one file per learned session, so they grow with use.
 * Everything else in this folder is capped (entries, ledger, summary) — a year
 * of conversations would otherwise leave thousands of notes behind.
 */
export const MAX_ROLLOUT_NOTES = 200
export const MAX_ROLLOUT_BYTES = 8 * 1024 * 1024
/**
 * When a rewrite has moved the counted total this far, the folder is counted
 * again. Two instances each count only their own writes, so without a recheck
 * point below the cap the *real* total could pass `MAX_ROLLOUT_BYTES` while both
 * believed they were inside it.
 *
 * It used to be half the budget, and a folder of *learned* notes passes half the
 * budget long before it is full: a note is the session's entries plus the model's
 * output (capped at 20 000 characters) plus its own wrapper, so 200 of them are
 * 4–4.5 MB — past the 4 MB mark, and every settled turn then listed the folder
 * and stat'd all 200 notes (**1 listing and 201 stats**, measured by
 * `scripts/perf/memory-store.mjs` on a 4.5 MB folder). The count cap is what
 * really bounds this folder and a note's size is bounded too, so the recheck only
 * has to sit near the cap and catch a folder that is genuinely close to it: one
 * that reaches 7.5 MB still prunes on the turn that reaches it, and a folder of
 * this version's notes never lists at all.
 */
export const ROLLOUT_BYTES_RECHECK = MAX_ROLLOUT_BYTES - 512 * 1024

/**
 * Which rollout notes to delete so the folder stays inside its limits.
 *
 * The newest notes are the ones a reader is likeliest to want, so they stay and
 * the oldest fall off first. A note is doomed as soon as keeping it would push
 * the folder past either the file count or the byte total.
 */
export function selectRolloutNotesToPrune(
  notes: readonly { file: string; mtimeMs: number; size: number }[],
  limits: { files: number; bytes: number } = { files: MAX_ROLLOUT_NOTES, bytes: MAX_ROLLOUT_BYTES }
): string[] {
  const newestFirst = [...notes].sort((left, right) => right.mtimeMs - left.mtimeMs)
  const doomed: string[] = []
  let kept = 0
  let bytes = 0
  for (const note of newestFirst) {
    // A note larger than the whole budget can never fit, and dropping it must
    // not take the smaller notes behind it down as well.
    if (note.size > limits.bytes || kept + 1 > limits.files || bytes + note.size > limits.bytes) {
      doomed.push(note.file)
      continue
    }
    kept += 1
    bytes += note.size
  }
  return doomed
}

const KIND_ORDER: MemoryKind[] = ['preference', 'environment', 'knowledge', 'failure']
const KIND_LABEL: Record<MemoryKind, string> = {
  preference: 'User preferences',
  environment: 'Environment',
  knowledge: 'Project knowledge',
  failure: 'Failures and fixes'
}

interface MemoryFile {
  version: 1
  updatedAt: number
  entries: MemoryEntry[]
}

export interface MemorySessionRecord {
  mtimeMs: number
  size: number
  identity?: string
  at: number
  /** Why this session was not learned from, when it was deliberately skipped. */
  skipped?: string
  /** Number of failed extraction attempts for this revision. */
  attempts?: number
  lastError?: string
}

export interface MemorySessionRevision {
  mtimeMs: number
  size: number
  identity?: string
}

interface MemoryLedgerFile {
  version: 1
  generation?: number
  sessions: Record<string, MemorySessionRecord>
}

/**
 * One appended revision mark: the record to write for a conversation, and the
 * spelling it replaces when that spelling is not the canonical one.
 */
interface RevisionLogEntry {
  key: string
  record: MemorySessionRecord
  legacy?: string
}

export interface MemoryCandidate {
  goalMethod?: MemoryEntry['goalMethod']
  scope: MemoryScope
  kind: MemoryKind
  text: string
  projectPath?: string
  projectName?: string
  source?: string
}

export interface MergeResult {
  added: number
  total: number
}

export function sanitizeMemoryError(error: string): string {
  return redactSecrets(error).slice(0, MAX_MEMORY_ERROR_CHARS)
}

function recentLedgerSessions(
  sessions: Record<string, MemorySessionRecord>
): Record<string, MemorySessionRecord> {
  const entries = Object.entries(sessions)
  if (entries.length <= MAX_MEMORY_LEDGER_SESSIONS) return sessions
  entries.sort(([leftPath, left], [rightPath, right]) => {
    const leftAt = typeof left?.at === 'number' && Number.isFinite(left.at) ? left.at : 0
    const rightAt = typeof right?.at === 'number' && Number.isFinite(right.at) ? right.at : 0
    return rightAt - leftAt || leftPath.localeCompare(rightPath)
  })
  return Object.fromEntries(entries.slice(0, MAX_MEMORY_LEDGER_SESSIONS))
}

/**
 * Read a JSON file, setting aside one that exists but cannot be parsed.
 *
 * Falling back to the empty document and later writing it back destroyed every
 * stored memory when an editor left a trailing comma in memories.json: the
 * settings page said "no memories yet" and the next learning pass persisted the
 * empty list. The scheduled-tasks store already quarantines a corrupt file and
 * starts empty; memory does the same, so the bytes stay recoverable and the log
 * says what happened.
 */
function readJson<T>(file: string, fallback: T, label: string, lockFile?: string): T {
  let contents: string
  try {
    contents = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw error
  }
  try {
    return JSON.parse(contents.replace(/^\uFEFF/, '')) as T
  } catch (error) {
    // A reader may have observed a broken version before a writer replaced it.
    if (lockFile) {
      const release = properLockfile.lockSync(lockFile, { realpath: false, retries: 0 })
      try {
        return readJson(file, fallback, label)
      } finally {
        release()
      }
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const quarantine = `${file}.corrupt-${stamp}-${randomUUID()}`
    renameSync(file, quarantine)
    console.error(`[pi-desktop] ${label} could not be parsed and was moved to ${path.basename(quarantine)}:`, error)
    return fallback
  }
}

/**
 * Directories this process has already created.
 *
 * A settled turn writes three or four files behind one store lock, and every
 * write created its folder again (`mkdirSync(..., { recursive: true })`): the
 * `mkdir` calls were ~3 ms of a turn that changed nothing. The cache is only an
 * optimization — a write that hits `ENOENT` forgets the folder and retries
 * once, so a folder removed under a running app heals exactly as it used to.
 */
const ensuredDirectories = new Set<string>()

function ensureDirectory(dir: string): void {
  if (ensuredDirectories.has(dir)) return
  mkdirSync(dir, { recursive: true })
  ensuredDirectories.add(dir)
}

/** Write a file beside its destination and rename it into place. */
function writeAtomic(file: string, value: string): void {
  const dir = path.dirname(file)
  const attempt = (): void => {
    ensureDirectory(dir)
    const tmp = `${file}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, value, 'utf8')
      renameSync(tmp, file)
    } catch (error) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        /* a failed write may not have created the temporary file */
      }
      throw error
    }
  }
  try {
    attempt()
  } catch (error) {
    // The folder was removed under a running app: forget the proof and let the
    // second attempt create it again.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !ensuredDirectories.delete(dir)) {
      throw error
    }
    attempt()
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  // Compact on purpose: these are machine records (a 2 000-row learning record,
  // the memory list), and the pretty printer spent 84 KB of every settled turn
  // on indentation — bytes the next turn parses again. Readable prose lives in
  // the session notes, which are Markdown.
  writeAtomic(file, JSON.stringify(value))
}

function writeTextAtomic(file: string, value: string): void {
  writeAtomic(file, value)
}

function memoryFileVersion(file: string): string | undefined {
  try {
    const stats = statSync(file, { bigint: true })
    return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : undefined
  }
}

function cloneEntries(entries: MemoryEntry[]): MemoryEntry[] {
  return entries.map(entry => entry.goalMethod ? { ...entry, goalMethod: { ...entry.goalMethod } } : { ...entry })
}

function cloneLedger(ledger: MemoryLedgerFile): MemoryLedgerFile {
  return {
    version: 1,
    generation: ledger.generation,
    sessions: Object.fromEntries(
      Object.entries(ledger.sessions).map(([file, record]) => [
        file,
        record && typeof record === 'object' && !Array.isArray(record) ? { ...record } : record
      ])
    )
  }
}

/** Windows sometimes reports the same folder with a `\\?\` extended prefix. */
function stripExtendedPath(value: string): string {
  return value.replace(/^\\\\\?\\/, '')
}

/** Two spellings of the same folder compare equal on Windows. */
export function memoryPathKey(value: string | undefined): string {
  // Entries come from a user-editable file; a non-string path must read as "no
  // project" rather than throw from state() and its listeners.
  if (!value || typeof value !== 'string') return ''
  const resolved = path.resolve(stripExtendedPath(value)).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function projectNameOf(value: string | undefined): string | undefined {
  if (!value) return undefined
  return path.basename(value.replace(/[\\/]+$/, '')) || value
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[`*_#>]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu

function tokensOf(value: string): Set<string> {
  const tokens = new Set<string>()
  for (const word of normalizeText(value).split(' ')) {
    if (!word) continue
    let hasCjk = false
    for (const match of word.matchAll(CJK_RUN)) {
      hasCjk = true
      const run = match[0]
      if (run.length === 1) {
        tokens.add(run)
      } else {
        for (let index = 0; index < run.length - 1; index += 1) {
          tokens.add(run.slice(index, index + 2))
        }
      }
    }
    if (!hasCjk) {
      if (word.length > 2) tokens.add(word)
    } else {
      for (const latin of word.replace(CJK_RUN, ' ').split(' ')) {
        if (latin.length > 2) tokens.add(latin)
      }
    }
  }
  return tokens
}

/** Near-duplicates are common across sessions; exact matches are not enough. */
function similarText(a: string, b: string): boolean {
  const left = normalizeText(a)
  const right = normalizeText(b)
  if (!left || !right) return false
  if (left === right) return true
  const aTokens = tokensOf(left)
  const bTokens = tokensOf(right)
  if (!aTokens.size || !bTokens.size) return false
  let common = 0
  for (const token of aTokens) if (bTokens.has(token)) common += 1
  return common / (aTokens.size + bTokens.size - common) >= 0.82
}

function sanitizeCandidate(candidate: MemoryCandidate): MemoryCandidate | null {
  const method = readGoalExperience(candidate.goalMethod)
  if (candidate.goalMethod && (!method || candidate.scope !== 'project')) return null
  const text = redactSecrets(method ? goalExperienceText(method) : String(candidate.text ?? ''))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ENTRY_CHARS)
  if (text.length < 8) return null
  if (/^(?:ok|okay|done|yes|no|thanks|thank you)\.?$/i.test(text)) return null
  const scope: MemoryScope = candidate.scope === 'global' ? 'global' : 'project'
  const kind: MemoryKind = KIND_ORDER.includes(candidate.kind) ? candidate.kind : 'knowledge'
  if (scope === 'project' && !candidate.projectPath) return null
  return {
    scope,
    kind,
    text,
    projectPath:
      scope === 'project' ? path.resolve(stripExtendedPath(candidate.projectPath!)) : undefined,
    projectName:
      scope === 'project'
        ? candidate.projectName || projectNameOf(candidate.projectPath)
        : undefined,
    source: candidate.source,
    ...(method ? { goalMethod: method } : {})
  }
}

function keepScore(entry: MemoryEntry): number {
  const kindWeight =
    entry.kind === 'preference' ? 4 : entry.kind === 'failure' ? 3 : entry.kind === 'knowledge' ? 2 : 1
  return kindWeight * 1e13 + entry.updatedAt
}

function enforceCaps(entries: MemoryEntry[]): MemoryEntry[] {
  const ordered = [...entries].sort((a, b) => keepScore(b) - keepScore(a))
  const kept: MemoryEntry[] = []
  const perProject = new Map<string, number>()
  for (const entry of ordered) {
    if (kept.length >= MAX_ENTRIES) break
    if (entry.scope === 'project') {
      const key = memoryPathKey(entry.projectPath)
      const count = perProject.get(key) ?? 0
      if (count >= MAX_PROJECT_ENTRIES) continue
      perProject.set(key, count + 1)
    }
    kept.push(entry)
  }
  return kept.sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * Render the part of memory that Pi sees.
 *
 * With a `cwd`, global memories and that one project are included. Without
 * one, every project is included — that is the human-readable file on disk,
 * not what goes into a prompt.
 */
export function renderMemorySummary(
  entries: MemoryEntry[],
  options: { cwd?: string; maxChars?: number; maxBytes?: number } = {}
): string {
  const maxChars = options.maxChars ?? MAX_SUMMARY_CHARS
  const maxBytes = options.maxBytes ?? MAX_SUMMARY_BYTES
  const fits = (candidate: string): boolean =>
    candidate.length <= maxChars && Buffer.byteLength(candidate, 'utf8') <= maxBytes
  const wantedProject = memoryPathKey(options.cwd)
  const relevant = entries.filter((entry) => {
    // Goal Mode retrieves a single matching method separately. Do not
    // advertise the whole list in every conversation's system prompt.
    if (options.cwd && entry.goalMethod) return false
    if (entry.scope === 'global') return true
    if (!options.cwd) return true
    return memoryPathKey(entry.projectPath) === wantedProject
  })
  if (!relevant.length) return ''

  const global = relevant.filter((entry) => entry.scope === 'global')
  const projects = new Map<string, { path: string; name: string; entries: MemoryEntry[] }>()
  for (const entry of relevant) {
    if (entry.scope !== 'project') continue
    const key = memoryPathKey(entry.projectPath)
    const group = projects.get(key) ?? {
      path: entry.projectPath ?? '',
      name: entry.projectName || projectNameOf(entry.projectPath) || entry.projectPath || 'Project',
      entries: []
    }
    group.entries.push(entry)
    projects.set(key, group)
  }

  const header = '# Pi memory\n\n'
  let text = fits(header) ? header : ''
  if (!text) return ''
  const add = (line: string): boolean => {
    const candidate = `${text}${line}\n`
    if (!fits(candidate)) return false
    text = candidate
    return true
  }

  const addSection = (label: string, sectionEntries: MemoryEntry[]): boolean => {
    if (!sectionEntries.length) return true
    const sorted = [...sectionEntries].sort((a, b) => b.updatedAt - a.updatedAt)
    const heading = `## ${label}`
    // Do not leave a bare heading when there is no room for a single line.
    if (!fits(`${text}${heading}\n\n`)) return false
    text += `${heading}\n`
    for (const entry of sorted) {
      if (!add(`- ${entry.text}`)) return false
    }
    text += '\n'
    return true
  }

  for (const kind of KIND_ORDER) {
    if (!addSection(KIND_LABEL[kind], global.filter((entry) => entry.kind === kind))) break
  }

  for (const project of [...projects.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!fits(`${text}## Project: ${project.name}\n_${project.path}_\n\n`)) break
    text += `## Project: ${project.name}\n`
    if (project.path) text += `_${project.path}_\n\n`
    for (const kind of KIND_ORDER) {
      if (!addSection(KIND_LABEL[kind], project.entries.filter((entry) => entry.kind === kind))) {
        break
      }
    }
  }

  return text.replace(/\n{3,}/g, '\n\n').trim() + '\n'
}

/**
 * File-backed, human-readable memory. Entries are canonical; the markdown
 * summary is a projection, so deleting an entry cannot leave a stale line in
 * the prompt.
 */
export class MemoryStore {
  readonly root: string
  readonly entriesFile: string
  readonly ledgerFile: string
  /** Revision marks a settled turn appended since the record was last written. */
  readonly revisionsFile: string
  /**
   * The record's generation, on its own.
   *
   * A commit's caller captures the generation before the extraction runs (a
   * model call, seconds long) and the commit refuses to land if the store was
   * cleared meanwhile. Reading the 205 KB record for that one number was most of
   * a settled turn's cost, so the number is written beside it — before the
   * record, so a crash between the two leaves a generation whose commits are
   * skipped rather than a record that a stale commit could still write into.
   */
  readonly generationFile: string
  readonly summaryFile: string
  readonly rolloutDir: string
  private ledgerCache: MemoryLedgerFile | undefined
  private ledgerFileVersion: string | undefined
  private entriesCache: MemoryEntry[] | undefined
  private entriesFileVersion: string | undefined
  /**
   * Rendered summaries per working directory, keyed by the entries file's
   * version. A runtime spawn asks for the same project's prompt the standby
   * rendered moments before; a claim re-rendering the whole store (300
   * entries ≈ 0.6 ms) made the first chat pay the memory it had already paid.
   * The version is the freshness check — every write rewrites the file, so a
   * new version is a new summary.
   */
  private readonly summaryCache = new Map<string, { version: string | undefined; summary: string }>()
  /**
   * The bytes this store believes the rollout folder holds, or `-1` when it has
   * not counted the folder yet in this process.
   *
   * Only the byte total needs counting: a note that does not exist yet is the
   * only write that can add a file, and that one lists the folder. The total is
   * the looser cap and another instance can enlarge notes this one never wrote,
   * so a rewrite re-lists the folder once this instance's view passes
   * `ROLLOUT_BYTES_RECHECK` — half the budget. The real total can then never be
   * more than the recheck point plus what one instance added since, which is
   * still inside the cap.
   */
  private rolloutBytes = -1

  constructor(root: string) {
    this.root = path.resolve(root)
    this.entriesFile = path.join(this.root, 'memories.json')
    this.ledgerFile = path.join(this.root, 'state.json')
    this.revisionsFile = path.join(this.root, 'revisions.log')
    this.generationFile = path.join(this.root, 'generation')
    this.summaryFile = path.join(this.root, 'memory_summary.md')
    this.rolloutDir = path.join(this.root, 'rollout_summaries')
  }

  ensure(): void {
    ensureDirectory(this.root)
    ensureDirectory(this.rolloutDir)
  }

  readEntries(locked = false): MemoryEntry[] {
    const version = memoryFileVersion(this.entriesFile)
    // A cache hit is proven by the file's identity, so it is the same answer
    // inside the store lock as outside it — the lock only forbids re-acquiring
    // the lock and falling back to a stale view on error, and neither is on
    // this path. Serving the cache is what keeps an in-lock merge from parsing
    // the entries file again on every committing turn.
    if (version !== undefined && version === this.entriesFileVersion && this.entriesCache) {
      return cloneEntries(this.entriesCache)
    }
    let file: MemoryFile
    try {
      file = readJson<MemoryFile>(
        this.entriesFile, { version: 1, updatedAt: 0, entries: [] }, 'the memory list',
        locked ? undefined : this.entriesFile
      )
    } catch (error) {
      if (locked) throw error
      return cloneEntries(this.entriesCache ?? [])
    }
    const entries = !Array.isArray(file.entries)
      ? []
      : file.entries
          .filter(
            (entry) =>
              entry &&
              typeof entry.id === 'string' &&
              typeof entry.text === 'string' &&
              (entry.scope === 'global' || entry.scope === 'project') &&
              KIND_ORDER.includes(entry.kind) &&
              // A hand-edited or foreign file can carry any type here;
              // memoryPathKey() calls .replace on it and a throw from state()
              // would wedge the settings page and every changed notification.
              (entry.projectPath === undefined || typeof entry.projectPath === 'string') &&
              (entry.projectName === undefined || typeof entry.projectName === 'string') &&
              (entry.source === undefined || typeof entry.source === 'string') &&
              (entry.createdAt === undefined || (typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt))) &&
              (entry.updatedAt === undefined || (typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)))
          )
          .flatMap((entry) => {
            const method = readGoalExperience(entry.goalMethod)
            if (entry.goalMethod && (!method || entry.scope !== 'project')) return []
            return [{ ...entry, ...(method ? { goalMethod: method } : {}),
              text: redactSecrets(entry.text).slice(0, MAX_ENTRY_CHARS) }]
          })
    const afterReadVersion = memoryFileVersion(this.entriesFile)
    if (version !== undefined && version === afterReadVersion) {
      this.entriesCache = cloneEntries(entries)
      this.entriesFileVersion = version
    } else {
      this.entriesCache = undefined
      this.entriesFileVersion = undefined
    }
    return entries
  }

  private writeEntries(entries: MemoryEntry[]): void {
    writeJsonAtomic(this.entriesFile, {
      version: 1,
      updatedAt: Date.now(),
      entries
    } satisfies MemoryFile)
    this.entriesCache = cloneEntries(entries)
    this.entriesFileVersion = memoryFileVersion(this.entriesFile)
  }

  async merge(candidates: MemoryCandidate[]): Promise<MergeResult> {
    return this.withLock(() => this.mergeUnlocked(candidates))
  }

  private mergeUnlocked(candidates: MemoryCandidate[], entries = this.readEntries(true), refreshSource?: string): MergeResult {
    const now = Date.now()
    const newIds = new Set<string>()
    // An extraction that finds nothing durable leaves the list exactly as it is:
    // rewriting it would rewrite the entries file and its summary (each through a
    // temporary file and a rename) for no change, and that is the common turn.
    let changed = false
    if (refreshSource) {
      // A complete branch snapshot replaces just the methods attributed to
      // this file. Keep matching IDs stable and other conversations intact.
      const source = memoryPathKey(refreshSource)
      const current = new Set(candidates.filter(c => c.goalMethod).map(c => JSON.stringify(c.goalMethod)))
      const before = entries.length
      entries = entries.filter(entry => !entry.goalMethod || memoryPathKey(entry.source) !== source ||
        current.has(JSON.stringify(entry.goalMethod)))
      changed = entries.length !== before
    }
    for (const raw of candidates) {
      const candidate = sanitizeCandidate(raw)
      if (!candidate) continue
      const projectKey = memoryPathKey(candidate.projectPath)
      const existing = entries.find(
        (entry) =>
          entry.scope === candidate.scope &&
          entry.kind === candidate.kind &&
          memoryPathKey(entry.projectPath) === projectKey &&
          (entry.goalMethod || candidate.goalMethod
            ? JSON.stringify(entry.goalMethod) === JSON.stringify(candidate.goalMethod)
            : similarText(entry.text, candidate.text))
      )
      if (existing) {
        existing.updatedAt = now
        if (candidate.source) existing.source = candidate.source
        changed = true
        continue
      }
      const id = randomUUID()
      entries.push({
        id,
        scope: candidate.scope,
        kind: candidate.kind,
        text: candidate.text,
        ...(candidate.goalMethod ? { goalMethod: candidate.goalMethod } : {}),
        projectPath: candidate.projectPath,
        projectName: candidate.projectName,
        source: candidate.source,
        createdAt: now,
        updatedAt: now
      })
      newIds.add(id)
      changed = true
    }
    const written = enforceCaps(entries)
    // A cap that had to trim is a change even when no candidate was merged.
    if (!changed && written.length === entries.length) {
      return { added: 0, total: written.length }
    }
    this.writeEntries(written)
    writeTextAtomic(this.summaryFile, renderMemorySummary(written))
    // enforceCaps can drop a fresh entry when the store or its project is full;
    // the status line must not claim to have learned something that is not in
    // the list.
    return { added: written.filter((entry) => newIds.has(entry.id)).length, total: written.length }
  }

  async remove(id: string): Promise<void> {
    await this.withLock(async () => {
      const entries = this.readEntries(true)
      const removed = entries.find((entry) => entry.id === id)
      if (!removed) return
      const ledger = this.readLedger(true)
      const remaining = enforceCaps(entries.filter((entry) => entry.id !== id))
      const rolloutSources = await this.rolloutSourcesForRemoval(removed)
      // Update the projections first so a blocked file leaves the entry
      // available to retry.
      writeTextAtomic(this.summaryFile, renderMemorySummary(remaining))
      if (rolloutSources.length > 0) {
        const bySource = new Map<string, MemoryEntry[]>()
        for (const entry of remaining) {
          if (!entry.source) continue
          const key = canonicalSessionFile(entry.source)
          const list = bySource.get(key)
          if (list) list.push(entry)
          else bySource.set(key, [entry])
        }
        for (const source of rolloutSources) {
          await this.updateRolloutAfterRemoval(source, bySource.get(canonicalSessionFile(source)) ?? [])
        }
      }
      // A removal deletes notes behind the counter's back; the next write lists
      // the folder once to re-seed it.
      this.rolloutBytes = -1
      ledger.generation = (ledger.generation ?? 0) + 1
      this.writeLedger(ledger)
      this.writeEntries(remaining)
    })
  }

  private async rolloutSourcesForRemoval(removed: MemoryEntry): Promise<string[]> {
    const sources = removed.source ? [removed.source] : []
    const project = memoryPathKey(removed.projectPath)
    const entryPrefix = `- [${removed.scope}/${removed.kind}] `
    const removedText = normalizeText(removed.text)

    // A merge moves the source to the newest session. Older notes can still
    // carry the same entry or quote its text in the recorded model output.
    let dirEntries
    try {
      dirEntries = await readdir(this.rolloutDir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return sources
      throw error
    }
    // Resolve the rollout directory once so every regular .md note inside it
    // can be keyed without per-file synchronous lstat/realpath syscalls.
    const canonicalRolloutDir = canonicalSessionFile(this.rolloutDir)
    const latestNote = removed.source
      ? canonicalChildPath(canonicalRolloutDir, path.basename(this.rolloutSummaryPath(removed.source)))
      : undefined
    const candidates: Array<{ file: string; fileKey: string }> = []
    for (const note of dirEntries) {
      if (!note.isFile() || !note.name.endsWith('.md')) continue
      const file = path.join(this.rolloutDir, note.name)
      const fileKey = canonicalChildPath(canonicalRolloutDir, note.name)
      if (fileKey === latestNote) continue
      candidates.push({ file, fileKey })
    }
    const matches = await mapWithConcurrency(candidates, ROLLOUT_IO_CONCURRENCY, async ({ file, fileKey }): Promise<string | null> => {
      let content: string
      try {
        content = await readFile(file, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
      const header = /^# Session memory\n\n- session: ([^\n]+)\n- cwd: ([^\n]*)\n- learned_at: [^\n]+\n\n/.exec(content)
      if (!header) return null
      const [, source, cwd] = header
      if (!source || canonicalChildPath(canonicalRolloutDir, path.basename(this.rolloutSummaryPath(source))) !== fileKey) return null
      if (removed.scope === 'project' && memoryPathKey(cwd) !== project) return null

      const body = content.slice(header[0].length)
      const output = /\n## Model output\n([\s\S]*)$/.exec(body)
      const entries = body.slice(0, output?.index)
      const hasEntry = entries.split('\n').some(line =>
        line.startsWith(entryPrefix) && similarText(line.slice(entryPrefix.length), removed.text)
      )
      const raw = output?.[1]
      if (hasEntry || (raw && removedText && ` ${normalizeText(raw)} `.includes(` ${removedText} `))) {
        return source
      }
      return null
    })
    for (const source of matches) {
      if (source) sources.push(source)
    }
    return sources
  }

  private async updateRolloutAfterRemoval(sessionFile: string, candidates: MemoryEntry[]): Promise<void> {
    const file = this.rolloutSummaryPath(sessionFile)
    if (!candidates.length) {
      await rm(file, { force: true })
      return
    }
    try {
      await stat(file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    // The old raw model output may also contain the removed entry.
    await this.writeRolloutSummaryUnlocked(sessionFile, {
      candidates,
      cwd: candidates.find(entry => entry.projectPath)?.projectPath
    })
  }

  async clear(): Promise<void> {
    await this.withLock(() => {
      const generation = this.readLedger(true).generation ?? 0
      this.writeLedger({ version: 1, generation: generation + 1, sessions: {} })
      writeJsonAtomic(this.entriesFile, { version: 1, updatedAt: Date.now(), entries: [] } satisfies MemoryFile)
      writeTextAtomic(this.summaryFile, '')
      this.entriesCache = []
      this.entriesFileVersion = memoryFileVersion(this.entriesFile)
      rmSync(this.rolloutDir, { recursive: true, force: true })
      mkdirSync(this.rolloutDir, { recursive: true })
      this.rolloutBytes = 0
    })
  }

  summaryFor(cwd?: string): string {
    const key = cwd ?? ''
    const version = memoryFileVersion(this.entriesFile)
    const cached = this.summaryCache.get(key)
    if (cached && cached.version === version) return cached.summary
    const summary = renderMemorySummary(this.entriesForSummary(version), { cwd })
    const confirmed = memoryFileVersion(this.entriesFile)
    if (confirmed !== version) {
      // A write landed between the two stats: this summary is fresh for this
      // call, but the version no longer describes the file, so render again
      // next time rather than keep serving this one.
      this.summaryCache.delete(key)
    } else {
      if (this.summaryCache.size >= 16) this.summaryCache.clear()
      this.summaryCache.set(key, { version, summary })
    }
    return summary
  }

  /**
   * The entries a summary renders from, without the defensive clone
   * `readEntries` hands to callers that might mutate. The render is read-only
   * (it filters and sorts copies), so a spawn renders straight from the
   * store's own array instead of paying a clone of every entry per process.
   */
  private entriesForSummary(version: string | undefined): MemoryEntry[] {
    if (version !== undefined && this.entriesFileVersion === version && this.entriesCache) {
      return this.entriesCache
    }
    return this.readEntries()
  }

  fullSummary(): string {
    return renderMemorySummary(this.readEntries())
  }

  readLedger(locked = false): MemoryLedgerFile {
    const version = this.ledgerVersion()
    // The same proof as `readEntries`: the version is the record's and the
    // journal's identity together, so a matching cache is the record on disk
    // whether or not the store lock is held. A locked caller that mutates what
    // it is handed works on the clone below, and a cache miss inside the lock
    // still reads without re-acquiring the lock (`readJson`) and still throws
    // rather than serving an unproven view. Without this, every in-lock
    // generation check on a store without a generation file — the shape every
    // store had before that file existed — parsed all 205 KB again.
    if (version !== undefined && version === this.ledgerFileVersion && this.ledgerCache) {
      return cloneLedger(this.ledgerCache)
    }
    let file: MemoryLedgerFile
    let marks: RevisionLogEntry[]
    try {
      file = readJson<MemoryLedgerFile>(
        this.ledgerFile, { version: 1, sessions: {} }, 'the memory learning record',
        locked ? undefined : this.entriesFile
      )
      // The marks a settled turn appended after the record was last written. The
      // journal is read with the record so every caller sees one view: a mark a
      // turn wrote is a mark `wasProcessed` answers with.
      marks = this.readRevisions()
    } catch (error) {
      if (locked) throw error
      return cloneLedger(this.ledgerCache ?? { version: 1, generation: 0, sessions: {} })
    }
    const sessions = file?.sessions
    const merged: Record<string, MemorySessionRecord> =
      sessions && typeof sessions === 'object' && !Array.isArray(sessions)
        ? { ...(sessions as Record<string, MemorySessionRecord>) }
        : {}
    for (const mark of marks) {
      if (mark.legacy && mark.legacy !== mark.key) delete merged[mark.legacy]
      merged[mark.key] = mark.record
    }
    const ledger: MemoryLedgerFile = {
      version: 1,
      generation: Number.isSafeInteger(file?.generation) && (file.generation ?? 0) >= 0
        ? file.generation
        : 0,
      sessions: recentLedgerSessions(merged)
    }
    const afterReadVersion = this.ledgerVersion()
    if (version !== undefined && version === afterReadVersion) {
      this.ledgerCache = cloneLedger(ledger)
      this.ledgerFileVersion = version
    } else {
      this.ledgerCache = undefined
      this.ledgerFileVersion = undefined
    }
    // The cache holds its own copy (and `writeLedger` refreshes it), so the
    // caller owns the object it is handed: the second clone of 2 000 records
    // per read was pure work.
    return ledger
  }

  /**
   * The record's identity together with the journal's.
   *
   * The record is only part of the view: a mark appended to the journal changes
   * what a read answers without touching the record, so both files are the
   * version the cache is kept under. `undefined` means one of them cannot be
   * stat'ed, and a read that cannot prove the version is not cached.
   */
  private ledgerVersion(): string | undefined {
    const record = memoryFileVersion(this.ledgerFile)
    const journal = memoryFileVersion(this.revisionsFile)
    if (record === undefined || journal === undefined) return undefined
    return `${record}|${journal}`
  }

  /** The journal's marks, oldest first. A torn line is not a mark. */
  private readRevisions(): RevisionLogEntry[] {
    let text: string
    try {
      text = readFileSync(this.revisionsFile, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const entries: RevisionLogEntry[] = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let value: RevisionLogEntry
      try {
        value = JSON.parse(line) as RevisionLogEntry
      } catch {
        // A crash mid-append leaves a partial line; the marks before it stand.
        continue
      }
      if (!value || typeof value.key !== 'string' || !value.record || typeof value.record !== 'object') {
        continue
      }
      entries.push(value)
    }
    return entries
  }

  /**
   * Record one revision mark in the journal instead of rewriting the record.
   *
   * The mark is what a settled turn writes when it found nothing durable to
   * learn, and rewriting the 205 KB record for it was the turn's whole cost.
   * The journal line is one record; the next write of the record folds it in.
   */
  private appendRevision(file: string, stats: MemorySessionRevision, mark: { skipped?: string; attempts?: number; lastError?: string } = {}): void {
    const key = canonicalSessionFile(file)
    const record: MemorySessionRecord = {
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      ...(stats.identity ? { identity: stats.identity } : {}),
      at: Date.now(),
      ...(mark.skipped ? { skipped: mark.skipped } : {}),
      ...(mark.attempts ? { attempts: mark.attempts } : {}),
      ...(mark.lastError ? { lastError: sanitizeMemoryError(mark.lastError) } : {})
    }
    const entry: RevisionLogEntry = { key, record, ...(key !== file ? { legacy: file } : {}) }
    const versionBefore = this.ledgerCache ? this.ledgerVersion() : undefined
    ensureDirectory(this.root)
    appendFileSync(this.revisionsFile, `${JSON.stringify(entry)}\n`, 'utf8')
    // Only advance the cached view when disk still matched what this instance
    // last read; otherwise another writer mutated the ledger and the cache must
    // be discarded so the next read reloads from disk.
    if (this.ledgerCache) {
      if (versionBefore !== undefined && versionBefore === this.ledgerFileVersion) {
        this.ledgerCache.sessions[key] = { ...record }
        if (key !== file) delete this.ledgerCache.sessions[file]
        this.ledgerFileVersion = this.ledgerVersion()
      } else {
        this.ledgerCache = undefined
        this.ledgerFileVersion = undefined
      }
    }
    // A profile whose record has never been written gets one now, so the folder
    // always holds the record a backup or a reader expects; after that only the
    // journal's size asks for a fold.
    if (memoryFileVersion(this.ledgerFile) === 'missing') {
      this.foldRevisions()
      return
    }
    if (statSync(this.revisionsFile).size > MAX_REVISION_LOG_BYTES) this.foldRevisions()
  }

  /** Fold the journal into the record once it has grown, then truncate it. */
  private foldRevisions(): void {
    try {
      // `readLedger(true)` applies the journal; `writeLedger` writes the merged
      // record and clears the journal it just folded in.
      this.writeLedger(this.readLedger(true))
    } catch (error) {
      // A fold that cannot write leaves the journal in place: its marks are
      // still what a read applies, and the next fold tries again.
      console.error('[pi-desktop] could not fold the memory revision journal:', error)
    }
  }

  /** Drop the journal; the record written beside it already holds its marks. */
  private clearRevisions(): void {
    try {
      rmSync(this.revisionsFile, { force: true })
    } catch (error) {
      // The lines survive and are applied again on the next read. They describe
      // records the write just landed, so applying them changes nothing.
      console.error('[pi-desktop] could not clear the memory revision journal:', error)
    }
  }

  generation(locked = false): number {
    // The record's own small file answers without parsing 205 KB. A store from
    // before that file existed answers from the record, which is also the answer
    // whenever the file says something this version does not write.
    try {
      const raw = readFileSync(this.generationFile, 'utf8').trim()
      const value = Number(raw)
      if (Number.isSafeInteger(value) && value >= 0) return value
    } catch {
      /* missing or unreadable: the record is the answer */
    }
    return this.readLedger(locked).generation ?? 0
  }

  private writeLedger(ledger: MemoryLedgerFile): void {
    ledger.sessions = recentLedgerSessions(ledger.sessions)
    for (const record of Object.values(ledger.sessions)) {
      if (record && typeof record.lastError === 'string') {
        record.lastError = sanitizeMemoryError(record.lastError)
      }
    }
    // Before the record: a crash between the two leaves a generation ahead of
    // the record, and a commit captured under the older one is refused — the
    // safe direction. The other order would let a commit written before a clear
    // land in the cleared store.
    writeTextAtomic(this.generationFile, String(ledger.generation ?? 0))
    writeJsonAtomic(this.ledgerFile, ledger)
    // The record now carries every mark the journal had, so the journal is
    // dropped: the two files describe the same marks and only the record is read
    // as truth. A crash between the write and the drop leaves the lines behind,
    // and applying them again writes the same records.
    this.clearRevisions()
    this.ledgerCache = cloneLedger(ledger)
    this.ledgerFileVersion = this.ledgerVersion()
  }

  /** True when this exact file revision has already been considered. */
  wasProcessed(
    file: string,
    stats?: MemorySessionRevision,
    snapshotRecord?: MemorySessionRecord | null
  ): boolean {
    let record: MemorySessionRecord | undefined
    if (snapshotRecord !== undefined) {
      record = snapshotRecord ?? undefined
    } else {
      const sessions = this.readLedger().sessions
      record = sessions[canonicalSessionFile(file)] ?? sessions[file]
    }
    if (!record) return false
    const current = stats ?? statSafe(file)
    if (!current) return false
    return record.mtimeMs === current.mtimeMs &&
      record.size === current.size &&
      record.identity === current.identity
  }

  markProcessed(
    file: string,
    skipped?: string,
    lastError?: string,
    stats: MemorySessionRevision | undefined = statSafe(file),
    expectedGeneration?: number
  ): Promise<boolean> {
    if (!stats) return Promise.resolve(false)
    return this.withLock(async () => {
      // The generation is its own small file, so a skip does not parse the
      // 205 KB record for one number: a short conversation is skipped on every
      // turn, and that read was most of the mark's ~13 ms.
      if (expectedGeneration !== undefined && this.generation(true) !== expectedGeneration) return false
      // An attempt count is the only thing a mark wants from the record, and only
      // a failed extraction asks for one (`tests/memory.test.ts` pins that a
      // repeat failure counts up).
      const previous = skipped === 'error' ? this.sessionRecord(file, true) : undefined
      const attempts = skipped === 'error'
        ? (previous && this.wasProcessed(file, stats, previous) ? previous.attempts ?? 0 : 0) + 1
        : 0
      // The mark goes to the journal, like a committing turn's (see
      // `commitExtraction`): the record is written by the fold, never here.
      this.appendRevision(file, stats, {
        skipped,
        attempts,
        lastError: lastError && skipped === 'error' ? lastError : undefined
      })
      return true
    })
  }

  sessionRecord(file: string, locked = false): MemorySessionRecord | undefined {
    const sessions = this.readLedger(locked).sessions
    return sessions[canonicalSessionFile(file)] ?? sessions[file]
  }

  writeRolloutSummary(
    sessionFile: string,
    payload: { cwd?: string; candidates: MemoryCandidate[]; raw?: string }
  ): Promise<void> {
    return this.withLock(() => this.writeRolloutSummaryUnlocked(sessionFile, payload))
  }

  private rolloutSummaryPath(sessionFile: string): string {
    return path.join(this.rolloutDir, `${path.basename(sessionFile, path.extname(sessionFile))}.md`)
  }

  private async writeRolloutSummaryUnlocked(
    sessionFile: string,
    payload: { cwd?: string; candidates: MemoryCandidate[]; raw?: string }
  ): Promise<void> {
    this.ensure()
    const file = this.rolloutSummaryPath(sessionFile)
    const lines = [
      `# Session memory`,
      '',
      `- session: ${sessionFile}`,
      `- cwd: ${payload.cwd ?? ''}`,
      `- learned_at: ${new Date().toISOString()}`,
      ''
    ]
    if (payload.candidates.length) {
      lines.push('## Entries', '')
      for (const candidate of payload.candidates) {
        lines.push(
          `- [${candidate.scope}/${candidate.kind}] ${redactSecrets(candidate.text).slice(0, MAX_ENTRY_CHARS)}`
        )
      }
      lines.push('')
    } else {
      lines.push('No durable memories were found.', '')
    }
    if (payload.raw?.trim()) {
      const raw = redactSecrets(payload.raw.trim()).slice(0, 20_000)
      lines.push('## Model output', '', '```text', raw, '```', '')
    }
    const text = lines.join('\n')
    const previousBytes = await statSafeSizeAsync(file)
    writeTextAtomic(file, text)
    await this.noteRolloutWrite(previousBytes, Buffer.byteLength(text, 'utf8'))
  }

  /**
   * Keep the folder inside its caps, and pay for the listing only when a write
   * can have moved it.
   *
   * A prune is a `readdir`, a `stat` per note and a sort — about 200 stats.
   * Every settled turn rewrites its own session's note, which cannot add a file,
   * so listing the folder on that write was the memory path's second-largest
   * cost after the ledger rewrite. The counters are seeded by one listing per
   * process, so a folder left over the cap by an earlier run is still bounded.
   */
  private async noteRolloutWrite(previousBytes: number | undefined, bytes: number): Promise<void> {
    // A note that did not exist is the only write that can add a file, so it is
    // the one that pays for the listing. That is also the write that keeps the
    // count cap honest when another instance wrote notes this one never counted:
    // counting in memory only bounds the bytes, where a rewrite can move the
    // total without adding a file.
    if (previousBytes === undefined || this.rolloutBytes < 0) {
      await this.pruneRolloutSummaries()
      return
    }
    this.rolloutBytes += bytes - previousBytes
    if (this.rolloutBytes > ROLLOUT_BYTES_RECHECK) await this.pruneRolloutSummaries()
  }

  /**
   * Bound the rollout folder: the newest notes stay, the oldest fall off.
   *
   * A prune failure must never fail the extraction that just succeeded, so a
   * broken folder listing only costs the cap.
   */
  private async pruneRolloutSummaries(): Promise<void> {
    try {
      const entries = (await readdir(this.rolloutDir, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      const notes = await mapWithConcurrency(entries, ROLLOUT_IO_CONCURRENCY, async (entry) => {
        const file = path.join(this.rolloutDir, entry.name)
        try {
          const stats = await stat(file)
          return { file, mtimeMs: stats.mtimeMs, size: stats.size }
        } catch {
          // The entry vanished between listing and stat: it is already gone.
          return { file, mtimeMs: 0, size: 0 }
        }
      })
      const doomed = new Set(selectRolloutNotesToPrune(notes))
      let keptBytes = 0
      const doomedFiles: string[] = []
      for (const note of notes) {
        if (!doomed.has(note.file)) {
          keptBytes += note.size
        } else {
          doomedFiles.push(note.file)
        }
      }
      const removedFlags = await mapWithConcurrency(doomedFiles, ROLLOUT_IO_CONCURRENCY, async (file): Promise<boolean> => {
        try {
          await rm(file, { force: true })
          return true
        } catch {
          /* a note another reader still has open is pruned next time */
          return false
        }
      })
      const removedAll = removedFlags.every(Boolean)
      // Seeded here rather than only when already known: this is the write that
      // counts the folder, including the one that seeds it. A removal that
      // failed leaves the total unknown, so the next write lists again.
      this.rolloutBytes = removedAll ? keptBytes : -1
    } catch (error) {
      this.rolloutBytes = -1
      console.error('[pi-desktop] could not prune the memory rollout notes:', error)
    }
  }

  async commitExtraction(
    sessionFile: string,
    payload: { cwd?: string; candidates: MemoryCandidate[]; raw?: string; refreshGoalMethods?: boolean },
    expectedGeneration: number,
    shouldCommit?: () => boolean,
    mark?: { stats: MemorySessionRevision }
  ): Promise<(MergeResult & { marked?: boolean }) | null> {
    return this.withLock(async () => {
      // A settled turn that learned nothing durable has nothing to merge: its
      // whole record is the note and the revision mark, and neither needs the
      // 205 KB record. The generation check reads its own small file, so the
      // common settled turn reads and writes no record at all — the mark lands
      // in the journal and the next real write folds it in.
      if (mark && payload.candidates.length === 0 && !payload.refreshGoalMethods) {
        if (this.generation(true) !== expectedGeneration) return null
        if (shouldCommit && !shouldCommit()) return null
        await this.writeRolloutSummaryUnlocked(sessionFile, payload)
        this.appendRevision(sessionFile, mark.stats)
        return { added: 0, total: this.readEntries(true).length, marked: true }
      }
      // A turn that learned something still needs the *entries* (the merge) —
      // but not the learning record: its mark goes to the journal like any
      // other, and the generation comes from its own file. The record is
      // written by the fold, not by the turn.
      if (this.generation(true) !== expectedGeneration || (shouldCommit && !shouldCommit())) return null
      const entries = this.readEntries(true)
      await this.writeRolloutSummaryUnlocked(sessionFile, payload)
      const result = this.mergeUnlocked(payload.candidates, entries, payload.refreshGoalMethods ? sessionFile : undefined)
      if (!mark) return result
      // The revision is one line in the journal, not a rewrite of the 205 KB
      // record: the record is written by the fold (a clear, a forget, or the
      // journal passing its bound), never by a settled turn.
      this.appendRevision(sessionFile, mark.stats)
      return { ...result, marked: true }
    })
  }

  private async withLock<T>(action: () => T | Promise<T>): Promise<T> {
    this.ensure()
    const acquire = (): Promise<() => Promise<void>> =>
      properLockfile.lock(this.entriesFile, {
        realpath: false,
        retries: { retries: 20, minTimeout: 10, maxTimeout: 100 }
      })
    let release: () => Promise<void>
    try {
      release = await acquire()
    } catch (error) {
      // The folders are remembered as created; if one was removed under the app
      // the lock file cannot be created. Forget them and create the folders
      // again, exactly as a transaction used to do on every call.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      ensuredDirectories.clear()
      this.ensure()
      release = await acquire()
    }
    try {
      return await action()
    } finally {
      await release()
    }
  }

  state(pending: number, generating: boolean, lastError?: string): MemoryState {
    const entries = this.readEntries()
    const updatedAt = latestUpdatedAt(entries)
    return {
      root: this.root,
      summary: renderMemorySummary(entries),
      entries,
      updatedAt,
      pending,
      generating,
      lastError
    }
  }
}

const ROLLOUT_IO_CONCURRENCY = 16

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let cursor = 0
  const count = Math.min(concurrency, items.length)
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (cursor < items.length) {
        const index = cursor++
        results[index] = await worker(items[index], index)
      }
    })
  )
  return results
}

function statSafe(file: string): MemorySessionRevision | undefined {
  try {
    const stat = statSync(file)
    return stat.isFile()
      ? { mtimeMs: stat.mtimeMs, size: stat.size, identity: `${stat.dev}:${stat.ino}` }
      : undefined
  } catch {
    return undefined
  }
}

/** The bytes a note already has on disk, or `undefined` when it is new. */
async function statSafeSizeAsync(file: string): Promise<number | undefined> {
  try {
    const stats = await stat(file)
    return stats.isFile() ? stats.size : undefined
  } catch {
    return undefined
  }
}

function latestUpdatedAt(entries: MemoryEntry[]): number | undefined {
  let latest = 0
  for (const entry of entries) latest = Math.max(latest, entry.updatedAt || 0)
  return latest || undefined
}
