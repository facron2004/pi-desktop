import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, readdir, readFile, readlink, realpath, rm, stat, writeFile, type FileHandle } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { applyPatch as applyTextPatch, createTwoFilesPatch, diffLines, OMIT_HEADERS } from 'diff'
import { TURN_UNDO_FILE_BYTES, TURN_UNDO_TOTAL_BYTES, type TurnUndoEdit, type TurnUndoFile, type TurnUndoPreview } from '@shared/turn-undo'
import { readGitObject, warmGitObjects } from './git-objects'
import { readCommitDiff, stopDiffTreeHelpers, warmGitDiffTree, type CommitDiffReply } from './git-diff-tree'
import { stopGitObjectHelpers } from './git-objects'
import type {
  GitBranch,
  GitBranches,
  GitCommit,
  GitCommitDetail,
  GitCommitFile,
  GitCommitFileDiff,
  GitCommitRef,
  GitCommitResult,
  GitFileDiff,
  GitFileStatus,
  GitPatch,
  GitStatus,
  GitWorktree,
  GitWorktreeResult
} from '@shared/types'

const run = promisify(execFile)

/** Processes started for a git read, answers served from a kept reading, and reads the walk answered. */
let gitSpawns = 0
let gitCachedReads = 0
let gitRuledOutReads = 0

/**
 * What the git reads have cost this process.
 *
 * A process start is most of what a git call costs (150–200 ms on the developer's
 * machine, measured with `git --version`), so a gate on the history reads holds
 * these counts rather than a stopwatch. `ruledOut` counts the reads a folder
 * outside every repository answered from the disk walk — the work a process used
 * to be started for and could only fail at.
 */
export function getGitStats(): { spawns: number; cachedReads: number; ruledOut: number } {
  return { spawns: gitSpawns, cachedReads: gitCachedReads, ruledOut: gitRuledOutReads }
}

/**
 * Stop every warm git child — the object child and the commit-diff child.
 *
 * Resolves once they have exited, so a caller about to remove a repository (a
 * test's fixture) knows the handles are closed. Both protocols are stopped
 * together because a caller never wants one of them to outlive the repository.
 */
export async function stopGitHelpers(): Promise<void> {
  await Promise.all([stopGitObjectHelpers(), stopDiffTreeHelpers()])
}

const STATUS_TIMEOUT_MS = 10_000
const COMMIT_TIMEOUT_MS = 120_000
/** Untracked files larger than this are counted as one line instead of read. */
/** The change graph reads one window; the dialog pages up to this many commits. */
const MAX_CHANGE_GRAPH_COMMITS = 2_000

const MAX_UNTRACKED_BYTES = 512 * 1024
const MAX_UNTRACKED_STATS = 60
/** How much of either side of a review diff is sent to the renderer. */
const MAX_DIFF_BYTES = 512 * 1024
/** Files larger than this are treated as binary to avoid buffering huge files into memory. */
const MAX_DIFF_FILE_BYTES = 2 * 1024 * 1024
/** How much of a patch is sent to the renderer. */
const MAX_PATCH_BYTES = 1024 * 1024
const WORKTREE_READ_FLAGS = constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0)

interface GitOutput {
  code: number
  stdout: string
  stderr: string
}

/** Normalize child-process git failures (missing binary, timeout, maxBuffer) into readable text. */
export function formatGitFailure(error: unknown): string {
  const failure = error as {
    code?: unknown
    killed?: unknown
    signal?: unknown
    stdout?: unknown
    stderr?: unknown
    message?: unknown
  }
  if (failure?.code === 'ENOENT') {
    return 'Git is not installed or could not be found on PATH.'
  }
  if (failure?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return 'Git output exceeded the size limit.'
  }
  const stderr = typeof failure?.stderr === 'string' ? failure.stderr.trim() : ''
  if (failure?.killed === true || failure?.code === 'ETIMEDOUT') {
    return stderr || 'Git timed out while reading the repository.'
  }
  if (stderr) return stderr
  const rawMessage = typeof failure?.message === 'string' ? failure.message.trim() : ''
  if (!rawMessage || /^Command failed:\s*git\b/i.test(rawMessage)) {
    return ''
  }
  return rawMessage
}

/** True when git specifically reported that the directory is outside any repository. */
export function isNotGitRepositoryError(stderr: string): boolean {
  return /not a git repository/i.test(stderr)
}

/** True when `git show HEAD:<path>` failed only because the file/commit does not exist in HEAD yet. */
export function isMissingInHeadError(stderr: string): boolean {
  return /does not exist in 'HEAD'|exists on disk, but not in 'HEAD'|invalid object name 'HEAD'|ambiguous argument 'HEAD:|unknown revision or path not in the working tree/i.test(stderr)
}

/**
 * What git answers in a folder outside every repository, without being started.
 *
 * Text and exit code are git's own, so every reader's existing handling —
 * `isNotGitRepositoryError`, "This folder is not a git repository.", an empty
 * log, `isRepo: false` — sees exactly what it saw when a process said it. The
 * spawn counter is deliberately untouched: nothing was started.
 */
const NOT_A_REPOSITORY_OUTPUT: GitOutput = {
  code: 128,
  stdout: '',
  stderr: 'fatal: not a git repository (or any of the parent directories): .git\n'
}

/**
 * Whether a read in this folder cannot find a repository at all.
 *
 * A folder outside every worktree pays 150–200 ms of process start per git read
 * to be told it is not a repository — 14 processes and about 1.5 s across a
 * project refresh (status, line counts, branches, log, change graph), all of it
 * answering a question the `stat` walk above already answered. `GIT_DIR` and
 * `GIT_WORK_TREE` are the one way a checkout can live away from its worktree, and
 * the walk cannot see those, so an environment that sets either keeps the
 * spawning door.
 */
async function outsideEveryRepository(root: string): Promise<boolean> {
  if (!root || process.env.GIT_DIR || process.env.GIT_WORK_TREE) return false
  if ((await findGitWorktreeRoot(root)) !== undefined) return false
  // A folder that is not there is a different answer, and git's own wording for
  // it ("cannot change to …") is what a reader sees, so it keeps the process.
  return stat(root).then(
    () => true,
    () => false
  )
}

/**
 * Run git in a directory without letting a missing binary or a non-zero exit
 * become an exception. Every caller decides what a failure means.
 */
async function git(
  root: string,
  args: string[],
  timeoutMs = STATUS_TIMEOUT_MS,
  knownInsideRepo = false
): Promise<GitOutput> {
  if (!knownInsideRepo && (await outsideEveryRepository(root))) {
    gitRuledOutReads += 1
    return { ...NOT_A_REPOSITORY_OUTPUT }
  }
  gitSpawns += 1
  try {
    const { stdout, stderr } = await run('git', ['-C', root, ...args], {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      // A repository owned by another user makes git refuse to run; the UI
      // would rather see the error than a hung process. Disable terminal auth
      // prompts too so push/pull never hangs holding the workspace lock.
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
    })
    return { code: 0, stdout: stdout ?? '', stderr: stderr ?? '' }
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown }
    return {
      code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: typeof failure.stdout === 'string' ? failure.stdout : '',
      stderr: formatGitFailure(error)
    }
  }
}

/** One revision's bytes, or why there are none. */
interface RevisionReading {
  buffer: Buffer | null
  /** git says it holds no such object (a file that HEAD does not have yet). */
  missing: boolean
  stderr: string
}

/**
 * A revision's content, through the warm `cat-file` child when it can answer.
 *
 * `git show <revision>` costs a process — 150–200 ms measured — and the child
 * answers the same question in 4–8 ms (see `./git-objects.ts`). A spec the child
 * cannot express, and a child that stopped, keep the process, so the answer is
 * the same either way.
 */
async function readRevision(
  root: string,
  revision: string,
  options?: { trustMissing?: boolean }
): Promise<RevisionReading> {
  const read = await readGitObject(root, revision)
  if (read.buffer) return { buffer: read.buffer, missing: false, stderr: '' }
  // Callers such as a commit file's side text render `buffer: null` as an empty
  // side whether the path was absent or unreadable, so for them a child
  // `missing` answer needs no confirming process. `readFileDiff` omits this and
  // keeps the check below, because drawing a removed blob from a corrupt odb as
  // an all-added file is wrong.
  if (read.missing && options?.trustMissing) return { buffer: null, missing: true, stderr: '' }
  // The child answers `missing` both for a path git cannot resolve and for an
  // object that is there but unreadable — a corrupt or removed blob — and only a
  // process tells them apart: `git show` says "does not exist in 'HEAD'" for the
  // first and "bad object" for the second, and the pane shows the second rather
  // than drawing a corrupt file as all-added. So the rare answer keeps the
  // process; the reads that hit are the ones the child carries.
  const shown = await git(root, ['show', revision])
  if (shown.code === 0) return { buffer: Buffer.from(shown.stdout, 'utf8'), missing: false, stderr: '' }
  return { buffer: null, missing: isMissingInHeadError(shown.stderr), stderr: shown.stderr }
}

/**
 * A commit's first parent, read from the commit object itself.
 *
 * A commit object begins with its tree and one `parent` line per parent, so the
 * first line under the header is the first parent — the same commit
 * `rev-parse <hash>^` names, without the process. A layout the child cannot read
 * keeps the spawned lookup.
 */
async function firstParentOf(root: string, hash: string): Promise<string | undefined> {
  const read = await readGitObject(root, hash)
  if (read.buffer) {
    const match = /^parent ([0-9a-f]{40,64})$/m.exec(read.buffer.toString('utf8'))
    return match?.[1]
  }
  if (!read.unavailable) return undefined
  const rev = await git(root, ['rev-parse', '--verify', `${hash}^`])
  const parent = rev.code === 0 ? rev.stdout.trim() : ''
  return parent || undefined
}

/**
 * The worktree root that contains this directory, found without starting git.
 *
 * A directory is in a worktree when it, or one of its parents, holds a `.git`
 * entry — a directory for an ordinary checkout, a file for a linked worktree or a
 * submodule. Starting `git rev-parse --show-toplevel` for that answer costs a whole
 * process (150–200 ms on the developer's machine, measured), and the status read
 * asked for it on every project switch; a few `stat` calls answer it instead.
 *
 * Only the filesystem is consulted: a repository reached through `GIT_DIR` or
 * `GIT_WORK_TREE` is not found here. Reads use this (`git status` itself says
 * whether the folder is a repository); writes keep the spawning door below, which
 * falls back to `rev-parse` for exactly those setups.
 */
export interface GitDirs {
  gitDir: string
  commonDir: string
}

const selfWorktreeRoots = new Set<string>()
const gitDirCache = new Map<string, GitDirs>()

export async function findGitWorktreeRoot(directory: string): Promise<string | undefined> {
  if (!directory) return undefined
  const resolvedInput = path.resolve(directory)
  const selfKey = repoCacheKey(resolvedInput)
  if (selfWorktreeRoots.has(selfKey)) {
    try {
      const marker = await stat(path.join(resolvedInput, '.git'))
      if (marker.isDirectory() || marker.isFile()) return resolvedInput
    } catch {
      /* fall through to full walk */
    }
    selfWorktreeRoots.delete(selfKey)
  }
  let current: string
  try {
    current = await realpath(directory)
  } catch {
    current = resolvedInput
  }
  // A path's depth is bounded in practice; the loop's own guard is the root.
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const marker = await stat(path.join(current, '.git'))
      if (marker.isDirectory() || marker.isFile()) {
        if (repoCacheKey(current) === selfKey) selfWorktreeRoots.add(selfKey)
        return current
      }
    } catch {
      /* not a repository here; look one level up */
    }
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
  return undefined
}

/** Porcelain paths are relative to this directory, even when Git ran below it. */
export async function resolveGitWorktreeRoot(directory: string): Promise<string | undefined> {
  if (!directory) return undefined
  const found = await findGitWorktreeRoot(directory)
  if (found) return found
  // Nothing on disk says this folder is a worktree. Git may still know, through
  // `GIT_DIR` or a checkout the walk cannot see, so the write path asks it.
  const top = await git(directory, ['rev-parse', '--show-toplevel'])
  const root = top.stdout.replace(/\r?\n$/, '')
  return top.code === 0 && path.isAbsolute(root) ? path.normalize(root) : undefined
}

/** Run a file-scoped command without interpreting a filename as Git pathspec magic. */
function gitLiteralPathspecs(
  root: string,
  args: string[],
  timeoutMs = STATUS_TIMEOUT_MS
): Promise<GitOutput> {
  return git(root, ['--literal-pathspecs', ...args], timeoutMs)
}

const NO_REPOSITORY: GitStatus = {
  isRepo: false,
  detached: false,
  ahead: 0,
  behind: 0,
  files: [],
  staged: 0,
  unstaged: 0,
  clean: true
}

interface InFlightStatus {
  /** Whether this read fills the ± line counts; a plain read cannot answer a counts read. */
  counts: boolean
  task: Promise<GitStatus>
}
interface StatusFilesSnapshot {
  signature: string
  filesByPath: Map<string, GitFileStatus>
}
const MAX_STATUS_SNAPSHOTS = 16
const inFlightStatus = new Map<string, InFlightStatus>()
const inFlightHeadDiff = new Map<string, Promise<GitOutput>>()
const inFlightLineCounts = new Map<string, Promise<Map<string, { added: number; removed: number }>>>()
const inFlightBranches = new Map<string, Promise<GitBranches>>()
const inFlightFileDiff = new Map<string, Promise<GitFileDiff>>()
const inFlightChangeGraph = new Map<string, Promise<GitCommit[]>>()
const inFlightLog = new Map<string, Promise<GitCommit[]>>()
const inFlightCommitDetail = new Map<string, Promise<GitCommitDetail | null>>()
const inFlightCommitPatch = new Map<string, Promise<GitPatch | null>>()
const inFlightCommitFileDiff = new Map<string, Promise<GitCommitFileDiff | null>>()
const statusFilesCache = new Map<string, StatusFilesSnapshot>()
const gitWriteGenerations = new Map<string, number>()
const gitRefGenerations = new Map<string, number>()

function clearPrefixedFlights(flights: Map<string, unknown>, key: string): void {
  for (const flightKey of [...flights.keys()]) {
    const sep = flightKey.indexOf('\u0000')
    const flightRoot = sep === -1 ? flightKey : flightKey.slice(0, sep)
    if (pathContains(key, flightRoot)) flights.delete(flightKey)
  }
}

function repoCacheKey(root: string): string {
  const resolved = path.resolve(root)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

type GitMutationScope = 'index' | 'refs'

function invalidateGitReadCache(root: string, scope: GitMutationScope = 'refs'): void {
  if (!root) return
  const key = repoCacheKey(root)
  for (const readKey of new Set([
    key,
    ...inFlightStatus.keys(),
    ...inFlightHeadDiff.keys(),
    ...inFlightLineCounts.keys(),
    ...inFlightBranches.keys(),
    ...statusFilesCache.keys(),
    ...branchesCache.keys(),
    ...graphCache.keys(),
    ...logCache.keys(),
    ...gitDirCache.keys()
  ])) {
    if (!pathContains(key, readKey)) continue
    gitWriteGenerations.set(readKey, (gitWriteGenerations.get(readKey) ?? 0) + 1)
    inFlightStatus.delete(readKey)
    inFlightHeadDiff.delete(readKey)
    inFlightLineCounts.delete(readKey)
    statusFilesCache.delete(readKey)
    gitDirCache.delete(readKey)
    if (scope === 'refs') {
      // Only ref/worktree mutations (commit, branch, checkout, pull/push,
      // worktree add/remove) can change history or branch listings; index-only
      // mutations (`git add`, `restore --staged`, `apply`, `revertFile`) leave
      // `gitRefGenerations` and the ref-signatured history/branch caches warm.
      gitRefGenerations.set(readKey, (gitRefGenerations.get(readKey) ?? 0) + 1)
      inFlightBranches.delete(readKey)
      branchesCache.delete(readKey)
      graphCache.delete(readKey)
      logCache.delete(readKey)
    }
  }
  clearPrefixedFlights(inFlightFileDiff, key)
  clearFileDiffCacheFor(key)
  if (scope === 'refs') {
    clearPrefixedFlights(inFlightChangeGraph, key)
    clearPrefixedFlights(inFlightLog, key)
  }
}

async function withGitMutation<T>(
  root: string,
  action: () => Promise<T>,
  scope: GitMutationScope = 'refs'
): Promise<T> {
  invalidateGitReadCache(root, scope)
  try {
    return await action()
  } finally {
    invalidateGitReadCache(root, scope)
  }
}

function nthTokenOffset(text: string, tokenCount: number): number {
  let seen = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 32) {
      seen += 1
      if (seen === tokenCount) return i + 1
    }
  }
  return -1
}

function parsePorcelainV2(raw: string): {
  files: GitFileStatus[]
  branch?: string
  head?: string
  unborn: boolean
  ahead: number
  behind: number
} {
  const files: GitFileStatus[] = []
  let branch: string | undefined
  let head: string | undefined
  let unborn = false
  let ahead = 0
  let behind = 0
  if (!raw) return { files, branch, head, unborn, ahead, behind }

  const fields = raw.split('\0')
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]
    if (!field) continue
    if (field.startsWith('# ')) {
      if (field.startsWith('# branch.oid ')) {
        const oid = field.slice('# branch.oid '.length).trim()
        if (oid === '(initial)') {
          unborn = true
          head = undefined
        } else if (oid) {
          head = oid.slice(0, 7)
        }
      } else if (field.startsWith('# branch.head ')) {
        const name = field.slice('# branch.head '.length).trim()
        branch = name && name !== '(detached)' && name !== '(unknown)' ? name : undefined
      } else if (field.startsWith('# branch.ab ')) {
        const match = /^\+(\d+)\s+-(\d+)$/.exec(field.slice('# branch.ab '.length).trim())
        if (match) {
          ahead = Number(match[1]) || 0
          behind = Number(match[2]) || 0
        }
      }
      continue
    }

    if (field.startsWith('? ')) {
      const filePath = field.slice(2)
      if (!filePath) continue
      files.push({
        path: filePath,
        index: '?',
        worktree: '?',
        staged: false,
        untracked: true
      })
      continue
    }

    if (field.startsWith('1 ') || field.startsWith('2 ') || field.startsWith('u ')) {
      const kind = field[0]
      const xy = field.slice(2, 4)
      if (xy.length < 2) continue
      const headerTokens = kind === '1' ? 8 : kind === '2' ? 9 : 10
      const pathStart = nthTokenOffset(field, headerTokens)
      if (pathStart < 0) continue
      const filePath = field.slice(pathStart)
      let oldPath: string | undefined
      if (kind === '2') {
        oldPath = fields[index + 1]
        index += 1
      }
      if (!filePath) continue
      const indexStatus = xy[0] === '.' ? ' ' : xy[0]!
      const worktreeStatus = xy[1] === '.' ? ' ' : xy[1]!
      files.push({
        path: filePath,
        oldPath,
        index: indexStatus,
        worktree: worktreeStatus,
        staged: indexStatus !== ' ' && indexStatus !== '?',
        untracked: false
      })
    }
  }

  return { files, branch, head, unborn, ahead, behind }
}

export interface ReadStatusOptions {
  /**
   * Fill every file's added/removed line counts.
   *
   * The counts are a second git process (`diff --numstat`), and only the panels
   * that show them need it: a status read that skips them answers `countsPending`
   * and `readLineCounts` fills them in when a surface asks. On a machine where a
   * process start is 150–200 ms, that is half of a background refresh.
   */
  counts?: boolean
}

// Full status and deferred counts can share HEAD even though only status
// knows when to skip the empty-tree fallback for a failed diff.
async function readHeadNumstat(root: string, knownInsideRepo = false): Promise<GitOutput> {
  const key = repoCacheKey(root)
  const existing = inFlightHeadDiff.get(key)
  if (existing) return existing
  const task = git(root, ['diff', '--numstat', '-z', '-M', 'HEAD', '--'], STATUS_TIMEOUT_MS, knownInsideRepo)
  inFlightHeadDiff.set(key, task)
  try {
    return await task
  } finally {
    if (inFlightHeadDiff.get(key) === task) inFlightHeadDiff.delete(key)
  }
}

/** The ± line counts of a working tree, or an empty map when git cannot say. */
async function readWorkingTreeStats(
  root: string,
  unborn: boolean,
  diff: GitOutput
): Promise<Map<string, { added: number; removed: number }>> {
  if (!unborn && diff.code === 0) {
    const stats = new Map<string, { added: number; removed: number }>()
    for (const file of parseNumstatZ(diff.stdout)) {
      stats.set(file.path, { added: file.added, removed: file.removed })
    }
    return stats
  }
  // Unborn repository (or missing HEAD): compare the staged index against the
  // empty tree, whose hash follows the repository's object format.
  const objectFormat = await git(root, ['rev-parse', '--show-object-format'])
  const emptyTree = createHash(objectFormat.stdout.trim() === 'sha256' ? 'sha256' : 'sha1')
    .update('tree 0\0')
    .digest('hex')
  return await lineCounts(root, ['diff', '--numstat', '-z', '-M', emptyTree, '--'])
}

/**
 * The ± line counts of the working tree, for a status that was read without them.
 *
 * One `git diff --numstat` process, keyed by the same repo-relative paths the
 * status reports.
 */
export async function readLineCounts(root: string): Promise<Record<string, { added: number; removed: number }>> {
  if (!root) return {}
  const key = repoCacheKey(root)
  let task = inFlightLineCounts.get(key)
  if (!task) {
    task = readHeadNumstat(root)
      .then(diff => readWorkingTreeStats(root, false, diff))
    inFlightLineCounts.set(key, task)
    // The panels that ask for ± counts are the panels that draw diffs, so this is
    // the reader saying "I am about to look at files": start the review's object
    // child now, and the first file view is a warm read (see `warmGitObjects`).
    warmGitObjects(root)
  }
  let stats
  try {
    stats = await task
  } finally {
    if (inFlightLineCounts.get(key) === task) inFlightLineCounts.delete(key)
  }
  const counts: Record<string, { added: number; removed: number }> = {}
  for (const [path, value] of stats) counts[path] = value
  return counts
}

/** Read the working tree of `root` the way the review panel needs it. */
export async function readStatus(root: string, options: ReadStatusOptions = {}): Promise<GitStatus> {
  const counts = options.counts !== false
  if (!root) return { ...NO_REPOSITORY }
  const key = repoCacheKey(root)
  const startGeneration = gitWriteGenerations.get(key) ?? 0
  const existing = inFlightStatus.get(key)
  if (existing) {
    if (existing.counts || !counts) return existing.task
    return existing.task.then(async (status) => {
      if ((gitWriteGenerations.get(key) ?? 0) !== startGeneration) {
        return await readStatus(root, options)
      }
      if (!status.isRepo || !status.countsPending) return status
      const countsMap = await readLineCounts(root)
      if ((gitWriteGenerations.get(key) ?? 0) !== startGeneration) {
        return await readStatus(root, options)
      }
      return {
        ...status,
        countsPending: false,
        files: status.files.map((file) => {
          const known = countsMap[file.path]
          return known ? { ...file, added: known.added, removed: known.removed } : file
        })
      }
    })
  }

  const task = (async (): Promise<GitStatus> => {
    // Keep the index signature ahead of status, but let a simultaneous
    // line-count request join the diff while the signature is being read.
    // On a freshly initialized repo with no `.git/index` and no HEAD commit,
    // there are zero tracked changes, so skip the redundant `git diff` spawn.
    const gitDir = await gitDirectoryFor(root)
    const sigBefore = gitDir ? await headIndexSignature(gitDir) : ''
    const guaranteedNoTracked =
      Boolean(gitDir && sigBefore === 'no-head|index:missing') && !inFlightHeadDiff.has(key)
    const knownRepo = Boolean(gitDir)
    const [porcelain, worktreeRoot, diffHead] = await Promise.all([
      git(root, ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z'], STATUS_TIMEOUT_MS, knownRepo),
      findGitWorktreeRoot(root),
      counts && !guaranteedNoTracked ? readHeadNumstat(root, knownRepo) : undefined
    ])
    if (porcelain.code !== 0) {
      if (isNotGitRepositoryError(porcelain.stderr)) return { ...NO_REPOSITORY }
      return {
        ...NO_REPOSITORY,
        error: cleanError(porcelain.stderr) || 'Could not read git status.'
      }
    }

    const parsed = parsePorcelainV2(porcelain.stdout)
    const files = parsed.files
    const hasTrackedChanges = files.some((file) => !file.untracked)

    const effectiveDiffHead =
      diffHead ?? (counts && hasTrackedChanges ? await readHeadNumstat(root) : undefined)
    const stats = hasTrackedChanges && effectiveDiffHead
      ? await readWorkingTreeStats(root, parsed.unborn, effectiveDiffHead)
      : new Map<string, { added: number; removed: number }>()

    for (const file of files) {
      const known = stats.get(file.path)
      if (known) {
        file.added = known.added
        file.removed = known.removed
      }
    }
    if (worktreeRoot) await countUntracked(worktreeRoot, files)

    if (
      gitDir &&
      sigBefore &&
      (gitWriteGenerations.get(key) ?? 0) === startGeneration &&
      (await headIndexSignature(gitDir)) === sigBefore
    ) {
      const filesByPath = new Map<string, GitFileStatus>()
      for (const file of files) filesByPath.set(file.path, { ...file })
      statusFilesCache.delete(key)
      statusFilesCache.set(key, { signature: sigBefore, filesByPath })
      while (statusFilesCache.size > MAX_STATUS_SNAPSHOTS) {
        const oldest = statusFilesCache.keys().next()
        if (oldest.done) break
        statusFilesCache.delete(oldest.value)
      }
    }

    return {
      isRepo: true,
      root: worktreeRoot ?? root,
      branch: parsed.branch,
      head: parsed.head,
      detached: !parsed.branch,
      ahead: parsed.ahead,
      behind: parsed.behind,
      files,
      staged: files.filter((file) => file.staged).length,
      unstaged: files.filter((file) => !file.staged).length,
      clean: files.length === 0,
      ...(hasTrackedChanges && !counts ? { countsPending: true } : {})
    }
  })()

  inFlightStatus.set(key, { counts, task })
  try {
    const result = await task
    if ((gitWriteGenerations.get(key) ?? 0) !== startGeneration) {
      if (inFlightStatus.get(key)?.task === task) inFlightStatus.delete(key)
      return await readStatus(root, options)
    }
    return result
  } finally {
    if (inFlightStatus.get(key)?.task === task) inFlightStatus.delete(key)
  }
}

/**
 * The directories that hold a checkout's HEAD/index and refs, or undefined when
 * they cannot be read cheaply.
 *
 * Ordinary checkouts keep everything inside `.git/`. Linked worktrees and
 * submodules store a `.git` file pointing at their per-worktree gitdir, with an
 * optional `commondir` file pointing at the shared common repository where
 * `refs/` and `packed-refs` live.
 */
export async function gitDirectoryFor(root: string): Promise<GitDirs | undefined> {
  if (!root) return undefined
  const key = repoCacheKey(root)
  const cached = gitDirCache.get(key)
  if (cached) {
    try {
      const stats = await lstat(cached.gitDir)
      if (stats.isDirectory()) {
        if (cached.commonDir === cached.gitDir || (await lstat(cached.commonDir)).isDirectory()) {
          return cached
        }
      }
    } catch {
      /* fall through to resolve again */
    }
    gitDirCache.delete(key)
  }
  let current: string
  try {
    current = await realpath(root)
  } catch {
    current = path.resolve(root)
  }
  for (let depth = 0; depth < 64; depth += 1) {
    const candidate = path.join(current, '.git')
    try {
      const stats = await lstat(candidate)
      if (stats.isDirectory()) {
        const dirs: GitDirs = { gitDir: candidate, commonDir: candidate }
        gitDirCache.set(key, dirs)
        return dirs
      }
      if (stats.isFile() && stats.size > 0 && stats.size <= 4096) {
        const content = await readFile(candidate, 'utf8')
        const match = /^gitdir:\s*(.+)$/m.exec(content)
        const rawGitDir = match?.[1]?.trim()
        if (!rawGitDir) return undefined
        const gitDir = path.resolve(current, rawGitDir)
        if (!(await lstat(gitDir)).isDirectory()) return undefined
        let commonDir = gitDir
        try {
          const commonContent = (await readFile(path.join(gitDir, 'commondir'), 'utf8')).trim()
          if (commonContent) {
            const resolvedCommon = path.resolve(gitDir, commonContent)
            if ((await lstat(resolvedCommon)).isDirectory()) commonDir = resolvedCommon
          }
        } catch {
          /* standalone gitdir (e.g. submodule) keeps refs in gitDir */
        }
        const dirs: GitDirs = { gitDir, commonDir }
        gitDirCache.set(key, dirs)
        return dirs
      }
      return undefined
    } catch {
      /* keep walking up */
    }
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
  return undefined
}

/** The file state of one ref-related path, as a signature fragment. */
async function refState(gitDir: string, relative: string): Promise<string> {
  try {
    const stats = await lstat(path.join(gitDir, relative), { bigint: true })
    return `${relative}:${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}:${stats.size}`
  } catch {
    return `${relative}:missing`
  }
}

/**
 * The state of everything `git log` depends on: HEAD, its branch, packed refs.
 *
 * A commit rewrites the branch's ref file, a checkout rewrites HEAD, and
 * `git gc`/`git pack-refs` rewrites `packed-refs` — so a reading kept under this
 * signature is still the right reading until one of those files moves.
 */
async function logSignature(dirs: GitDirs): Promise<string> {
  const parts = [await refState(dirs.gitDir, 'HEAD'), await refState(dirs.commonDir, 'packed-refs')]
  try {
    const head = await readFile(path.join(dirs.gitDir, 'HEAD'), 'utf8')
    const match = /^ref:\s*(\S+)/.exec(head.trim())
    if (match?.[1]) {
      const refBase = match[1].startsWith('refs/worktree/') ? dirs.gitDir : dirs.commonDir
      parts.push(await refState(refBase, match[1]))
    }
  } catch {
    /* a detached HEAD is its own file, already in the signature */
  }
  return parts.join('|')
}

const MAX_REF_DIR_DEPTH = 16
const MAX_REF_DIRS = 512

/**
 * Stat a set of ref root directories and every subdirectory beneath them.
 *
 * Creating a slashed branch under an existing prefix (`refs/heads/feat/b`) or
 * fetching a remote branch (`refs/remotes/origin/next`) only moves the leaf
 * subdirectory (not top-level `refs/heads` or `refs/remotes`), and on Windows
 * NTFS two creations in the same clock tick can share an `mtimeMs` with size 0.
 * Recording each subdirectory's mtime and sorted direct entry names catches
 * added, deleted and nested refs without following symlinks.
 */
async function refTreeSignature(baseDir: string, roots: readonly string[]): Promise<string> {
  const hash = createHash('sha1')
  let visited = 0
  let overflow = false

  const walk = async (relative: string, depth: number): Promise<void> => {
    if (overflow) return
    visited += 1
    if (depth > MAX_REF_DIR_DEPTH || visited > MAX_REF_DIRS) {
      overflow = true
      return
    }
    const full = path.join(baseDir, relative)
    let stats
    try {
      stats = await lstat(full, { bigint: true })
    } catch {
      hash.update(`${relative}:missing\0`)
      return
    }
    if (!stats.isDirectory()) {
      hash.update(`${relative}:${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}:${stats.size}\0`)
      return
    }
    let entries
    try {
      entries = await readdir(full, { withFileTypes: true })
    } catch {
      hash.update(`${relative}:${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}:unreadable\0`)
      return
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    const subdirs: string[] = []
    hash.update(`${relative}:${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}:${stats.size}:[`)
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      hash.update(`${entry.name}${entry.isDirectory() ? '/' : ''},`)
      if (entry.isDirectory()) subdirs.push(`${relative}/${entry.name}`)
    }
    hash.update(']\0')
    for (const subdir of subdirs) {
      await walk(subdir, depth + 1)
      if (overflow) return
    }
  }

  for (const root of roots) {
    await walk(root, 0)
    if (overflow) break
  }
  return overflow ? `overflow:${Date.now()}:${Math.random()}` : hash.digest('hex')
}

/**
 * The state of the directories and files every ref lives in.
 *
 * A branch added, deleted or packed moves one of these; a branch rewritten in
 * place does not, which is what the per-ref pass below is for.
 */
async function refsStateSignature(dirs: GitDirs): Promise<string> {
  const [head, packed, refs, tree] = await Promise.all([
    refState(dirs.gitDir, 'HEAD'),
    refState(dirs.commonDir, 'packed-refs'),
    refState(dirs.commonDir, 'refs'),
    refTreeSignature(dirs.commonDir, ['refs/heads', 'refs/tags', 'refs/remotes'])
  ])
  return `${head}|${packed}|${refs}|${tree}`
}

/** The file state of each ref the change graph labels. */
async function refFilesSignature(
  dirs: GitDirs,
  refs: Map<string, GitCommitRef[]> | undefined
): Promise<string> {
  if (!refs) return ''
  const parts: string[] = []
  // Preserve signature order without queuing thousands of filesystem jobs.
  const batch: Promise<string>[] = []
  // A branch rewritten in place moves its own file, not any directory's mtime.
  for (const list of refs.values()) {
    for (const ref of list) {
      const relative =
        ref.kind === 'branch'
          ? `refs/heads/${ref.name}`
          : ref.kind === 'tag'
            ? `refs/tags/${ref.name}`
            : ref.kind === 'remote'
              ? `refs/remotes/${ref.name}`
              : ''
      if (!relative) continue
      batch.push(refState(dirs.commonDir, relative))
      if (batch.length === 16) {
        parts.push(...await Promise.all(batch))
        batch.length = 0
      }
    }
  }
  if (batch.length) parts.push(...await Promise.all(batch))
  return parts.join('|')
}

/** The state of every ref the change graph labels, plus the state they live in. */
async function graphSignature(
  dirs: GitDirs,
  refs: Map<string, GitCommitRef[]> | undefined
): Promise<string> {
  return `${await refsStateSignature(dirs)}|${await refFilesSignature(dirs, refs)}`
}

/** A window of history kept while the refs it was read from are unchanged. */
interface HistoryCacheEntry {
  signature: string
  refs?: Map<string, GitCommitRef[]>
  values: Map<number, GitCommit[]>
}
const logCache = new Map<string, HistoryCacheEntry>()
const graphCache = new Map<string, HistoryCacheEntry>()

// Bound both the number of retained ref sets and the overlapping history
// pages. Each cache can still hold 16 full pages for one active repository.
const MAX_HISTORY_ROOTS = 16
const MAX_HISTORY_PAGES = 16
const MAX_HISTORY_ROWS = MAX_HISTORY_PAGES * MAX_CHANGE_GRAPH_COMMITS

function touchHistory(
  cache: Map<string, HistoryCacheEntry>,
  key: string,
  entry: HistoryCacheEntry,
  count: number,
  rows: GitCommit[]
): void {
  entry.values.delete(count)
  entry.values.set(count, rows)
  cache.delete(key)
  cache.set(key, entry)
}

function rememberHistory(
  cache: Map<string, HistoryCacheEntry>,
  key: string,
  count: number,
  rows: GitCommit[],
  signature: string,
  refs?: Map<string, GitCommitRef[]>
): void {
  const previous = cache.get(key)
  const values = previous?.signature === signature ? previous.values : new Map<number, GitCommit[]>()
  touchHistory(cache, key, { signature, refs, values }, count, rows)
  if (values.size > MAX_HISTORY_PAGES) values.delete(values.keys().next().value!)

  let total = 0
  for (const entry of cache.values()) {
    for (const page of entry.values.values()) total += page.length
  }
  for (const [root, entry] of cache) {
    if (cache.size <= MAX_HISTORY_ROOTS && total <= MAX_HISTORY_ROWS) break
    for (const page of entry.values.values()) total -= page.length
    cache.delete(root)
  }
}

/** The commits of the current branch, newest first. */
export async function readLog(root: string, limit = 20): Promise<GitCommit[]> {
  if (!root) return []
  const count = Math.min(Math.max(limit, 1), 100)
  const key = repoCacheKey(root)
  const flightKey = `${key}\u0000${count}`
  const existing = inFlightLog.get(flightKey)
  if (existing) return existing
  const task = readLogWindow(root, key, count)
  inFlightLog.set(flightKey, task)
  try {
    return await task
  } finally {
    if (inFlightLog.get(flightKey) === task) inFlightLog.delete(flightKey)
  }
}

async function readLogWindow(root: string, key: string, count: number): Promise<GitCommit[]> {
  const startRefGeneration = gitRefGenerations.get(key) ?? 0
  const gitDir = await gitDirectoryFor(root)
  const signatureBefore = gitDir ? await logSignature(gitDir) : ''
  if (gitDir) {
    // The reader opened the history: the commit they pick next reads through
    // the warm `diff-tree` child, and the list read is the moment to start it,
    // so the first commit view is a warm reply instead of the child's
    // start-up. A cache hit answers the list without git, but the click is
    // still coming, so the warm-up happens either way.
    warmGitDiffTree(root)
    const cached = logCache.get(key)
    if (cached && signatureBefore === cached.signature) {
      const hit = cached.values.get(count)
      if (hit) {
        touchHistory(logCache, key, cached, count, hit)
        gitCachedReads += 1
        return hit
      }
    }
  }
  const result = await git(root, [
    'log',
    `-n${count}`,
    // NUL is the one byte a subject cannot contain, so it separates the fields
    // without guessing. `%P` carries the parents the change graph draws lanes for.
    '--pretty=format:%H%x00%h%x00%s%x00%an%x00%at%x00%P'
  ])
  if (result.code !== 0 || !result.stdout.trim()) return []
  const value = parseLog(result.stdout, new Map())
  if (
    gitDir &&
    (gitRefGenerations.get(key) ?? 0) === startRefGeneration &&
    (await logSignature(gitDir)) === signatureBefore
  ) {
    rememberHistory(logCache, key, count, value, signatureBefore)
  }
  return value
}

/** How a ref's kind sorts on the row: the branch, then HEAD, then remotes, then tags. */
const REF_ORDER: Record<GitCommitRef['kind'], number> = { branch: 0, head: 1, remote: 2, tag: 3 }

/**
 * HEAD's commit, read from the files instead of starting `git rev-parse`.
 *
 * `.git/HEAD` is either `ref: refs/heads/<branch>` or a commit id. The branch is
 * a loose ref file or a line in `packed-refs`; both are a read away, and a process
 * start is 150–200 ms here.
 */
async function headCommitFromFiles(dirs: GitDirs): Promise<string | undefined> {
  try {
    const head = (await readFile(path.join(dirs.gitDir, 'HEAD'), 'utf8')).trim()
    const isCommit = (value: string | undefined): value is string =>
      typeof value === 'string' && /^[0-9a-f]{40,64}$/i.test(value)
    const symbolic = /^ref:\s*(\S+)$/.exec(head)
    if (!symbolic) return isCommit(head) ? head : undefined
    const refName = symbolic[1]!
    const looseCandidates = dirs.commonDir === dirs.gitDir
      ? [dirs.gitDir]
      : [dirs.commonDir, dirs.gitDir]
    for (const base of looseCandidates) {
      try {
        const loose = (await readFile(path.join(base, refName), 'utf8')).trim()
        if (isCommit(loose)) return loose
      } catch {
        /* try the next ref location or packed-refs */
      }
    }
    const packed = await readFile(path.join(dirs.commonDir, 'packed-refs'), 'utf8')
    for (const line of packed.split('\n')) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue
      const [oid, name] = line.trim().split(/\s+/)
      if (name === refName && isCommit(oid)) return oid
    }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * The branch HEAD is on, read from `.git/HEAD` instead of `git branch --show-current`.
 *
 * `ref: refs/heads/<name>` is a branch — born or unborn — and a commit id is a
 * detached HEAD, which the menu reports with no branch (`{ branch: undefined }`).
 * A file that says neither, or cannot be read, answers `undefined`: that is a
 * layout this walk does not cover, and the caller asks git rather than guess.
 */
async function branchFromHeadFiles(dirs: GitDirs): Promise<{ branch?: string } | undefined> {
  try {
    const head = (await readFile(path.join(dirs.gitDir, 'HEAD'), 'utf8')).trim()
    const symbolic = /^ref:\s*(\S+)$/.exec(head)
    if (symbolic) {
      const refName = symbolic[1]!
      const prefix = 'refs/heads/'
      return { branch: refName.startsWith(prefix) ? refName.slice(prefix.length) : undefined }
    }
    return /^[0-9a-f]{40,64}$/i.test(head) ? { branch: undefined } : undefined
  } catch {
    return undefined
  }
}

/**
 * Every ref the change graph can label, keyed by the commit it points at.
 *
 * `git log` prints a decoration string, but it abbreviates ref names, so a
 * local branch called `origin/feature` and a remote-tracking one read the same.
 * Asking the ref namespaces directly keeps the two apart; a tag is peeled to
 * its commit so an annotated tag labels the commit and not the tag object.
 */
async function readCommitRefs(
  root: string,
  gitDir?: GitDirs
): Promise<Map<string, GitCommitRef[]>> {
  const byCommit = new Map<string, GitCommitRef[]>()
  const add = (commit: string, ref: GitCommitRef) => {
    const refs = byCommit.get(commit)
    if (refs) refs.push(ref)
    else byCommit.set(commit, [ref])
  }
  const knownHead = gitDir ? await headCommitFromFiles(gitDir) : undefined
  const [listed, head] = await Promise.all([
    git(root, [
      'for-each-ref',
      '--format=%(objectname)%00%(*objectname)%00%(refname)',
      'refs/heads',
      'refs/remotes',
      'refs/tags'
    ]),
    // The files answer it when they can; only a layout they cannot read pays
    // for the process.
    knownHead ? Promise.resolve({ code: 0, stdout: knownHead, stderr: '' }) : git(root, ['rev-parse', '--verify', 'HEAD'])
  ])
  if (listed.code === 0 && listed.stdout) {
    for (const line of listed.stdout.split('\n')) {
      if (!line) continue
      const [objectName = '', peeled = '', refname = ''] = line.split('\u0000')
      const commit = (peeled || objectName).trim()
      if (!/^[0-9a-f]{40,64}$/i.test(commit)) continue
      if (refname.startsWith('refs/heads/')) {
        add(commit, { name: refname.slice('refs/heads/'.length), kind: 'branch' })
      } else if (refname.startsWith('refs/remotes/')) {
        add(commit, { name: refname.slice('refs/remotes/'.length), kind: 'remote' })
      } else if (refname.startsWith('refs/tags/')) {
        add(commit, { name: refname.slice('refs/tags/'.length), kind: 'tag' })
      }
    }
  }
  const headHash = head.code === 0 ? head.stdout.trim() : ''
  if (/^[0-9a-f]{40,64}$/i.test(headHash)) add(headHash, { name: 'HEAD', kind: 'head' })
  for (const refs of byCommit.values()) {
    refs.sort(
      (left, right) => REF_ORDER[left.kind] - REF_ORDER[right.kind] || left.name.localeCompare(right.name)
    )
  }
  return byCommit
}

/**
 * Order a window of commits so that no parent is listed before its child.
 *
 * The lanes need exactly this: an edge is opened by the row that names a
 * parent and closed by the row that *is* that parent, so a parent above its
 * child would ask for a lane above the row that created it.
 *
 * `git log --topo-order` promises it, and it is also the one read that cannot
 * stop early: git sorts every commit reachable from the refs before it prints
 * the first line, so the graph's first paint grew with the repository's whole
 * history — 4.2 µs per commit, 836 ms for 200 000 of them, against 7 ms for
 * the same window in the default order (`scripts/perf/change-graph.mjs`). The
 * window is therefore read in the default order, which stops at the limit, and
 * ordered here instead.
 *
 * A commit is listed once every child it has *inside the window* is listed; a
 * parent outside the window constrains nothing, exactly as it does not
 * constrain `git log`. Among the commits that are ready the newest goes
 * first, so a plain history stays newest-first. A max-heap on `(date, -index)`
 * keeps topological emission O(N log N) up to `MAX_CHANGE_GRAPH_COMMITS`.
 */
export function orderParentsAfterChildren(commits: readonly GitCommit[]): GitCommit[] {
  const total = commits.length
  if (total <= 1) return [...commits]

  // In descending date order (ties keep input order), the next row already
  // wins the heap if no parent appears before a child. Check both conditions.
  // Reuse this index on fallback. A normal log has one row per hash.
  const indicesByHash = new Map<string, number | number[]>()
  let orderedInput = true
  for (let index = 0; index < total; index += 1) {
    const commit = commits[index]
    if (orderedInput && (
      (index > 0 && !(commits[index - 1].date >= commit.date)) ||
      commit.parents.some(parent => parent !== commit.fullHash && indicesByHash.has(parent))
    )) {
      orderedInput = false
    }
    const previous = indicesByHash.get(commit.fullHash)
    if (previous === undefined) indicesByHash.set(commit.fullHash, index)
    else if (typeof previous === 'number') indicesByHash.set(commit.fullHash, [previous, index])
    else previous.push(index)
  }
  if (orderedInput) return [...commits]

  const childrenLeft = new Map<string, number>()
  for (const commit of commits) {
    for (const parent of commit.parents) {
      if (parent === commit.fullHash || !indicesByHash.has(parent)) continue
      childrenLeft.set(parent, (childrenLeft.get(parent) ?? 0) + 1)
    }
  }

  const higherPriority = (leftIndex: number, rightIndex: number): boolean => {
    const dateDiff = commits[leftIndex].date - commits[rightIndex].date
    return dateDiff > 0 || (dateDiff === 0 && leftIndex < rightIndex)
  }

  const heap: number[] = []
  const pushHeap = (item: number): void => {
    let pos = heap.length
    heap.push(item)
    while (pos > 0) {
      const parent = (pos - 1) >> 1
      if (!higherPriority(heap[pos], heap[parent])) break
      const swap = heap[parent]
      heap[parent] = heap[pos]
      heap[pos] = swap
      pos = parent
    }
  }
  const popHeap = (): number => {
    const top = heap[0]
    const last = heap.pop()!
    if (heap.length > 0) {
      heap[0] = last
      let pos = 0
      const len = heap.length
      while (true) {
        const left = pos * 2 + 1
        if (left >= len) break
        const right = left + 1
        const best = right < len && higherPriority(heap[right], heap[left]) ? right : left
        if (!higherPriority(heap[best], heap[pos])) break
        const swap = heap[pos]
        heap[pos] = heap[best]
        heap[best] = swap
        pos = best
      }
    }
    return top
  }

  for (let index = 0; index < total; index += 1) {
    if ((childrenLeft.get(commits[index].fullHash) ?? 0) === 0) pushHeap(index)
  }

  const emitted = new Uint8Array(total)
  const ordered: GitCommit[] = []
  while (heap.length > 0) {
    const pick = popHeap()
    if (emitted[pick]) continue
    emitted[pick] = 1
    const commit = commits[pick]
    ordered.push(commit)
    for (const parent of commit.parents) {
      if (parent === commit.fullHash || !indicesByHash.has(parent)) continue
      const left = childrenLeft.get(parent) ?? 0
      if (left <= 0) continue
      const remaining = left - 1
      childrenLeft.set(parent, remaining)
      if (remaining === 0) {
        const parentIndices = indicesByHash.get(parent)
        if (typeof parentIndices === 'number') {
          if (!emitted[parentIndices]) pushHeap(parentIndices)
        } else if (parentIndices) {
          for (const parentIndex of parentIndices) {
            if (!emitted[parentIndex]) pushHeap(parentIndex)
          }
        }
      }
    }
  }

  if (ordered.length < total) {
    // A cycle cannot exist in a git history. A window that has one appends
    // remaining rows in original log order rather than losing rows.
    for (let index = 0; index < total; index += 1) {
      if (!emitted[index]) ordered.push(commits[index])
    }
  }
  return ordered
}

/**
 * The commits the change graph draws: every branch, remote and tag reachable
 * from a ref (plus HEAD), not just the branch that happens to be checked out.
 *
 * The lanes need a parent never to be listed before its child, which
 * `orderParentsAfterChildren` guarantees — see there for why the read does not
 * ask git for `--topo-order`.
 *
 * The log and the labels are independent reads, so they start together: on
 * Windows a `git` process costs more to start than the work it does here.
 */
export async function readChangeGraph(root: string, limit = 50): Promise<GitCommit[]> {
  if (!root) return []
  const count = Math.min(Math.max(limit, 1), MAX_CHANGE_GRAPH_COMMITS)
  const cacheKey = repoCacheKey(root)
  const flightKey = `${cacheKey}\u0000${count}`
  const existingFlight = inFlightChangeGraph.get(flightKey)
  if (existingFlight) return existingFlight

  const task = (async (): Promise<GitCommit[]> => {
    const startRefGeneration = gitRefGenerations.get(cacheKey) ?? 0
    const gitDir = await gitDirectoryFor(root)
    if (gitDir) {
      const cached = graphCache.get(cacheKey)
      const hit = cached?.values.get(count)
      if (cached && hit && (await graphSignature(gitDir, cached.refs)) === cached.signature) {
        if (graphCache.get(cacheKey) === cached && cached.values.get(count) === hit) {
          touchHistory(graphCache, cacheKey, cached, count, hit)
        }
        gitCachedReads += 1
        return hit
      }
    }
    const signatureBefore = gitDir ? await refsStateSignature(gitDir) : ''
    const [result, refs] = await Promise.all([
      git(root, [
        'log',
        `-n${count}`,
        '--branches',
        '--remotes',
        '--tags',
        'HEAD',
        '--pretty=format:%H%x00%h%x00%s%x00%an%x00%at%x00%P'
      ]),
      readCommitRefs(root, gitDir)
    ])
    if (result.code !== 0 || !result.stdout.trim()) return []
    const value = orderParentsAfterChildren(parseLog(result.stdout, refs))
    if (gitDir && (gitRefGenerations.get(cacheKey) ?? 0) === startRefGeneration) {
      const stateAfter = await refsStateSignature(gitDir)
      const refsSignature = await refFilesSignature(gitDir, refs)
      // Store only a reading the refs did not move under: the state check catches a
      // ref added or packed, the second per-ref pass one rewritten in place.
      if (stateAfter === signatureBefore && (await refFilesSignature(gitDir, refs)) === refsSignature) {
        const nextSignature = `${stateAfter}|${refsSignature}`
        rememberHistory(graphCache, cacheKey, count, value, nextSignature, refs)
      }
    }
    return value
  })().finally(() => {
    if (inFlightChangeGraph.get(flightKey) === task) inFlightChangeGraph.delete(flightKey)
  })

  inFlightChangeGraph.set(flightKey, task)
  return task
}

/** One `--pretty` line per commit, newest first, with the fields readLog and the graph both need. */
function parseLog(output: string, refsByCommit: Map<string, GitCommitRef[]>): GitCommit[] {
  return output
    .split('\n')
    .map((line) => line.split('\u0000'))
    .filter((parts) => parts.length >= 6)
    .map((parts) => {
      const fullHash = parts[0] ?? ''
      return {
        hash: parts[1] ?? '',
        fullHash,
        subject: parts[2] ?? '',
        author: parts[3] ?? '',
        date: Number(parts[4]) * 1000 || 0,
        parents: (parts[5] ?? '').split(' ').filter(Boolean),
        refs: refsByCommit.get(fullHash) ?? []
      }
    })
}

/** Build a compact subject from the staged paths when the user leaves it blank. */
function generatedCommitMessage(paths: string[]): string {
  const normalized = paths
    .map((path) => path.replace(/\\/g, '/').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
  const unique = [...new Set(normalized)]
  if (unique.length === 0) return 'chore: update project files'

  const summary = unique.length <= 2
    ? unique.join(' and ')
    : `${unique[0]} and ${unique.length - 1} more`
  const subject = `chore: update ${summary}`
  return subject.length <= 72 ? subject : `chore: update ${unique.length} files`
}

/** Stage everything in the work tree and commit it. */
export async function commitWorkingTree(
  root: string,
  message: string,
  includeUnstaged = false
): Promise<GitCommitResult> {
  const trimmed = message.trim()
  if (!root) return { ok: false, error: 'No project is open.' }

  return withGitMutation(root, async () => {
    const statusOut = await git(root, ['status', '--porcelain=v1', '--untracked-files=all', '-z'])
    if (statusOut.code !== 0) {
      return {
        ok: false,
        error: isNotGitRepositoryError(statusOut.stderr)
          ? 'This folder is not a git repository.'
          : cleanError(statusOut.stderr) || 'Could not read git status.'
      }
    }
    const statusFiles = parsePorcelain(statusOut.stdout)
    if (statusFiles.length === 0) return { ok: false, error: 'There is nothing to commit.' }

    if (includeUnstaged) {
      const added = await git(root, ['add', '-A'], COMMIT_TIMEOUT_MS)
      if (added.code !== 0) {
        return { ok: false, error: cleanError(added.stderr) || 'git add failed.' }
      }
    } else {
      // Not staging anything would commit with an empty index, so say so
      // instead of committing a surprise.
      const staged = await git(root, ['diff', '--cached', '--quiet'])
      if (staged.code === 0) {
        return { ok: false, error: 'Nothing is staged. Stage a file or include unstaged changes.' }
      }
      if (staged.code !== 1) {
        return { ok: false, error: cleanError(staged.stderr) || 'Could not read the index.' }
      }
    }

    const stagedFiles = await git(root, ['diff', '--cached', '--name-only', '-z'])
    const stagedPaths = stagedFiles.code === 0 ? stagedFiles.stdout.split('\0').filter(Boolean) : []
    const count = stagedPaths.length
    const commitMessage = trimmed || generatedCommitMessage(stagedPaths)

    const committed = await git(root, ['commit', '-m', commitMessage], COMMIT_TIMEOUT_MS)
    if (committed.code !== 0) {
      const detail = cleanError(committed.stderr) || cleanError(committed.stdout)
      return { ok: false, error: detail || 'git commit failed.' }
    }

    const head = await git(root, ['rev-parse', '--short', 'HEAD'])
    return {
      ok: true,
      hash: head.code === 0 ? head.stdout.trim() || undefined : undefined,
      files: count || statusFiles.length
    }
  })
}

/** Move one file into the index. Deleted and new files go in as well. */
export async function stageFile(root: string, filePath: string): Promise<GitCommitResult> {
  if (!root) return { ok: false, error: 'No project is open.' }
  if (!filePath) return { ok: false, error: 'No file was given.' }
  return withGitMutation(root, async () => {
    const result = await gitLiteralPathspecs(root, ['add', '-A', '--', filePath], COMMIT_TIMEOUT_MS)
    if (result.code !== 0) {
      return { ok: false, error: cleanError(result.stderr) || 'git add failed.' }
    }
    return { ok: true }
  }, 'index')
}

/** Move one file out of the index, keeping its working-tree changes. */
export async function unstageFile(root: string, filePath: string): Promise<GitCommitResult> {
  if (!root) return { ok: false, error: 'No project is open.' }
  if (!filePath) return { ok: false, error: 'No file was given.' }
  return withGitMutation(root, async () => {
    // `restore --staged` needs a HEAD; a repository without a commit has to
    // fall back to removing the entry from the index instead.
    let result = await gitLiteralPathspecs(root, ['restore', '--staged', '--', filePath], COMMIT_TIMEOUT_MS)
    if (result.code !== 0) {
      result = await gitLiteralPathspecs(root, ['reset', '-q', 'HEAD', '--', filePath], COMMIT_TIMEOUT_MS)
    }
    if (result.code !== 0) {
      result = await gitLiteralPathspecs(root, ['rm', '--cached', '-q', '--', filePath], COMMIT_TIMEOUT_MS)
    }
    if (result.code !== 0) {
      return { ok: false, error: cleanError(result.stderr) || 'git restore failed.' }
    }
    return { ok: true }
  }, 'index')
}

export async function stageAll(root: string): Promise<GitCommitResult> {
  if (!root) return { ok: false, error: 'No project is open.' }
  return withGitMutation(root, async () => {
    const result = await git(root, ['add', '-A'], COMMIT_TIMEOUT_MS)
    if (result.code !== 0) return { ok: false, error: cleanError(result.stderr) || 'git add failed.' }
    return { ok: true }
  }, 'index')
}

export async function unstageAll(root: string): Promise<GitCommitResult> {
  if (!root) return { ok: false, error: 'No project is open.' }
  return withGitMutation(root, async () => {
    // The explicit repository-wide pathspec resets only index entries. A bare
    // reset also clears MERGE_HEAD and other in-progress operation state.
    const result = await git(root, ['reset', '-q', '--', ':/'], COMMIT_TIMEOUT_MS)
    if (result.code !== 0) {
      return { ok: false, error: cleanError(result.stderr) || 'git reset failed.' }
    }
    return { ok: true }
  }, 'index')
}

/** Trim the noise git puts around its diagnostics before the UI shows it. */
function cleanError(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^\(use "git /i.test(line) && !/^hint:/i.test(line))
    .slice(0, 4)
    .join(' ')
}

/** Resolve a repository-relative path, or null when it escapes the work tree. */
function insideWorkTree(root: string, relative: string): string | null {
  const target = path.resolve(root, relative)
  const relation = path.relative(path.resolve(root), target)
  if (relation === '..' || relation.startsWith(`..${path.sep}`) || path.isAbsolute(relation)) return null
  return target
}

function pathContains(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

interface WorktreeFileRead {
  buffer: Buffer | null
  size: number
  mode: number
}

/** Read a regular worktree file by handle, rejecting hard links, or read a symlink's text. */
async function readWorktreeFile(
  root: string,
  relative: string,
  maxBytes: number
): Promise<WorktreeFileRead | null> {
  const target = insideWorkTree(root, relative)
  if (!target) return null
  if (target === path.resolve(root)) return null

  let handle: FileHandle | undefined
  try {
    const [realRoot, realParent] = await Promise.all([realpath(root), realpath(path.dirname(target))])
    if (!pathContains(realRoot, realParent)) return null
    const safeTarget = path.join(realParent, path.basename(target))
    const info = await lstat(safeTarget)
    if (info.isSymbolicLink()) {
      const buffer = Buffer.from(await readlink(safeTarget), 'utf8')
      return {
        buffer: buffer.length <= maxBytes ? buffer : null,
        size: buffer.length,
        mode: 0o120000
      }
    }
    if (!info.isFile()) return null
    if (info.nlink > 1) return null

    const realTarget = await realpath(safeTarget)
    const relation = path.relative(realRoot, realTarget)
    if (relation === '..' || relation.startsWith(`..${path.sep}`) || path.isAbsolute(relation)) return null

    handle = await open(realTarget, WORKTREE_READ_FLAGS)
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || opened.nlink > 1n) return null
    const [currentRoot, currentTarget] = await Promise.all([realpath(root), realpath(target)])
    if (currentRoot !== realRoot || currentTarget !== realTarget) return null
    const named = await stat(currentTarget, { bigint: true })
    if (opened.dev !== named.dev || opened.ino !== named.ino || named.nlink > 1n) return null

    const size = opened.size > BigInt(Number.MAX_SAFE_INTEGER)
      ? Number.MAX_SAFE_INTEGER
      : Number(opened.size)
    const mode = opened.mode & 0o111n ? 0o100755 : 0o100644
    if (opened.size > BigInt(maxBytes)) return { buffer: null, size, mode }

    const buffer = Buffer.alloc(size)
    let totalRead = 0
    while (totalRead < buffer.length) {
      const { bytesRead } = await handle.read(buffer, totalRead, buffer.length - totalRead, totalRead)
      if (bytesRead === 0) return null
      totalRead += bytesRead
    }
    return { buffer, size, mode }
  } catch {
    return null
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

function looksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 8000).includes(0)
}

function capUtf8Text(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return { text, truncated: false }
  let end = maxBytes
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1
  return { text: bytes.subarray(0, end).toString('utf8'), truncated: true }
}

function capText(text: string): { text: string; truncated: boolean } {
  return capUtf8Text(text, MAX_DIFF_BYTES)
}

/**
 * Both sides of one working-tree file.
 *
 * The review tab builds a line diff from these, so it can reuse the renderer
 * the thread already uses for tool edits. Keeping it to two strings also means
 * the diff looks the same whether the change came from Pi or from an editor.
 */
/**
 * One file's worktree diff, kept while HEAD, the index and the file are unchanged.
 *
 * A file's diff depends on three things: the commit HEAD names, the index (a staged
 * edit changes it) and the file on disk. Their state is three `lstat`s, so a panel
 * that asks again — after a tab switch remounted it, or the Inspector asks for the
 * file the Review page already read — is answered without starting git. Only a
 * reading that succeeded is kept: a transient failure has to be asked again.
 */
interface FileDiffCacheEntry {
  signature: string
  bytes: number
  value: GitFileDiff
}
const MAX_CACHED_FILE_DIFFS = 24
const MAX_CACHED_FILE_DIFF_BYTES = 8 * 1024 * 1024
const fileDiffCache = new Map<string, FileDiffCacheEntry>()
let fileDiffCacheBytes = 0

function clearFileDiffCacheFor(key: string): void {
  for (const diffKey of [...fileDiffCache.keys()]) {
    const sep = diffKey.indexOf('\u0000')
    const diffRoot = sep === -1 ? diffKey : diffKey.slice(0, sep)
    if (!pathContains(key, diffRoot)) continue
    const entry = fileDiffCache.get(diffKey)
    fileDiffCache.delete(diffKey)
    fileDiffCacheBytes = Math.max(0, fileDiffCacheBytes - (entry?.bytes ?? 0))
  }
}

/** HEAD commit + index stat signature shared by diff caching and status snapshots. */
async function headIndexSignature(dirs: GitDirs): Promise<string> {
  const [head, index] = await Promise.all([
    headCommitFromFiles(dirs).then((commit) => commit ?? 'no-head'),
    refState(dirs.gitDir, 'index')
  ])
  return `${head}|${index}`
}

/** HEAD's commit, the index and the file: what a worktree diff depends on. */
async function diffSignature(dirs: GitDirs, target: string): Promise<string> {
  const [headIndex, fileState] = await Promise.all([
    headIndexSignature(dirs),
    lstat(target).then(
      (stats) => `file:${stats.mtimeMs}:${stats.size}`,
      () => 'file:missing'
    )
  ])
  return `${headIndex}|${fileState}`
}

function readFileDiffCache(key: string, signature: string): GitFileDiff | undefined {
  const entry = fileDiffCache.get(key)
  if (!entry || entry.signature !== signature) return undefined
  fileDiffCache.delete(key)
  fileDiffCache.set(key, entry)
  gitCachedReads += 1
  return entry.value
}

function writeFileDiffCache(key: string, signature: string, value: GitFileDiff): void {
  const bytes = value.oldText.length + value.newText.length + 256
  const existing = fileDiffCache.get(key)
  if (existing) {
    fileDiffCacheBytes = Math.max(0, fileDiffCacheBytes - existing.bytes)
    fileDiffCache.delete(key)
  }
  fileDiffCache.set(key, { signature, bytes, value })
  fileDiffCacheBytes += bytes
  while (fileDiffCache.size > MAX_CACHED_FILE_DIFFS || fileDiffCacheBytes > MAX_CACHED_FILE_DIFF_BYTES) {
    const oldest = fileDiffCache.keys().next()
    if (oldest.done) break
    const entry = fileDiffCache.get(oldest.value)
    fileDiffCache.delete(oldest.value)
    fileDiffCacheBytes = Math.max(0, fileDiffCacheBytes - (entry?.bytes ?? 0))
  }
}

export async function readFileDiff(root: string, filePath: string): Promise<GitFileDiff> {
  if (!root || typeof filePath !== 'string' || !filePath) {
    return {
      path: typeof filePath === 'string' ? filePath : '',
      status: '',
      untracked: false,
      oldText: '',
      newText: '',
      binary: false,
      truncated: false,
      error: 'No file was given.'
    }
  }
  const target = insideWorkTree(root, filePath)
  if (!target) {
    return {
      path: filePath,
      status: '',
      untracked: false,
      oldText: '',
      newText: '',
      binary: false,
      truncated: false,
      error: 'The file is outside the project.'
    }
  }
  const repoKey = repoCacheKey(root)
  const key = `${repoKey}\u0000${filePath}`
  const startGeneration = gitWriteGenerations.get(repoKey) ?? 0
  const gitDir = await gitDirectoryFor(root)
  const signature = gitDir ? await diffSignature(gitDir, target) : ''
  if (gitDir) {
    const cached = readFileDiffCache(key, signature)
    if (cached) return cached
  }
  const flightKey = `${key}\u0000${signature}`
  const existing = inFlightFileDiff.get(flightKey)
  if (existing) return existing

  let knownEntry: GitFileStatus | undefined
  if (gitDir && signature) {
    const sep = signature.lastIndexOf('|')
    const headIndex = sep > 0 ? signature.slice(0, sep) : ''
    const snapshot = headIndex ? statusFilesCache.get(repoKey) : undefined
    if (snapshot && snapshot.signature === headIndex) {
      const relative = path.relative(path.resolve(root), target).split(path.sep).join('/')
      knownEntry = snapshot.filesByPath.get(relative)
    }
  }

  const task = (async (): Promise<GitFileDiff> => {
    const value = await readFileDiffNow(root, filePath, knownEntry)
    if (
      gitDir &&
      signature &&
      !value.error &&
      (gitWriteGenerations.get(repoKey) ?? 0) === startGeneration
    ) {
      writeFileDiffCache(key, signature, value)
    }
    return value
  })().finally(() => {
    if (inFlightFileDiff.get(flightKey) === task) inFlightFileDiff.delete(flightKey)
  })
  inFlightFileDiff.set(flightKey, task)
  return task
}

async function readFileDiffNow(
  root: string,
  filePath: string,
  knownEntry?: GitFileStatus
): Promise<GitFileDiff> {
  const blank: GitFileDiff = {
    path: filePath,
    status: '',
    untracked: false,
    oldText: '',
    newText: '',
    binary: false,
    truncated: false
  }
  if (!root || !filePath) return { ...blank, error: 'No file was given.' }
  const target = insideWorkTree(root, filePath)
  if (!target) return { ...blank, error: 'The file is outside the project.' }
  // git answers about paths inside the repository: an absolute path is converted
  // here, so a caller that hands one over still gets both sides of the diff.
  const relative = path.relative(path.resolve(root), target).split(path.sep).join('/')

  // Read the working copy first so it can also verify a cached status entry
  // before skipping the per-file `git status` spawn.
  const working = await readWorktreeFile(root, relative, MAX_DIFF_FILE_BYTES)
  let entry: GitFileStatus | undefined =
    knownEntry &&
    (knownEntry.untracked
      ? working !== null
      : (working !== null) === (knownEntry.worktree !== 'D'))
      ? knownEntry
      : undefined

  if (!entry) {
    const status = await gitLiteralPathspecs(root, ['status', '--porcelain=v1', '-z', '--', relative])
    if (status.code !== 0) {
      return {
        ...blank,
        error: isNotGitRepositoryError(status.stderr)
          ? 'This folder is not a git repository.'
          : cleanError(status.stderr) || 'Could not read git status.'
      }
    }
    entry = parsePorcelain(status.stdout)[0]
    // A pathspec can turn a staged rename into an addition. Resolve that
    // ambiguous status against the whole tree before reading the old side.
    if (entry?.index === 'A' && !entry.oldPath) {
      const wholeStatus = await git(root, ['status', '--porcelain=v1', '--untracked-files=all', '-z'])
      if (wholeStatus.code !== 0) {
        return {
          ...blank,
          error: cleanError(wholeStatus.stderr) || 'Could not read git status.'
        }
      }
      entry = parsePorcelain(wholeStatus.stdout).find((file) => file.path === relative) ?? entry
    }
  }
  const letters = entry ? `${entry.index}${entry.worktree}` : ' M'
  const untracked = entry?.untracked ?? letters === '??'
  // A renamed file's old content lives under the old path in HEAD.
  const oldPath = entry?.oldPath ?? relative

  // The old side comes from HEAD; a file that was never committed has none.
  let oldText = ''
  let oldTruncated = false
  let binary = false
  if (!untracked) {
    const shown = await readRevision(root, `HEAD:${oldPath.replace(/\\/g, '/')}`)
    if (shown.buffer) {
      if (shown.buffer.includes(0)) {
        binary = true
      } else {
        const capped = capText(shown.buffer.toString('utf8'))
        oldText = capped.text
        oldTruncated = capped.truncated
      }
    } else if (!shown.missing) {
      return {
        ...blank,
        status: letters,
        untracked,
        error: cleanError(shown.stderr) || 'Could not read the previous version from git.'
      }
    }
  }

  // The new side comes from disk; a deleted file has none.
  let newText = ''
  let newTruncated = false
  if (working) {
    if (working.size > MAX_DIFF_FILE_BYTES) {
      binary = true
    } else if (working.buffer) {
      const buffer = working.buffer
      if (looksBinary(buffer)) {
        binary = true
      } else {
        const capped = capText(buffer.toString('utf8'))
        newText = capped.text
        newTruncated = capped.truncated
      }
    }
  }

  if (binary) {
    oldText = ''
    newText = ''
  }
  return {
    path: filePath,
    status: letters,
    untracked,
    oldText,
    newText,
    binary,
    truncated: oldTruncated || newTruncated
  }
}

/** Build a new-file patch for a file git does not track yet. */
function untrackedPatch(
  relative: string,
  content: string,
  truncated: boolean,
  mode: number,
  emptyBlobHash?: string
): string {
  const clean = relative.replace(/\\/g, '/')
  const hasFinalNewline = content.endsWith('\n')
  const lines = content ? content.split('\n') : []
  if (hasFinalNewline) lines.pop()
  const body = lines.map((line) => `+${line}`).join('\n')
  const modeLine = `new file mode ${mode.toString(8)}\n`
  const indexLine = lines.length === 0 && emptyBlobHash
    ? `index 0000000..${emptyBlobHash.slice(0, 7)}\n`
    : ''
  const header = `diff --git a/${clean} b/${clean}\n${modeLine}${indexLine}--- /dev/null\n+++ b/${clean}\n`
  if (lines.length === 0) return header

  const marker = !truncated && !hasFinalNewline
    ? '\n\\ No newline at end of file'
    : ''
  return `${header}@@ -0,0 +1,${lines.length} @@\n${body}${marker}\n`
}

/**
 * A unified patch of the working tree against HEAD.
 *
 * `git diff HEAD` covers staged and unstaged changes at once, which is what a
 * reviewer wants to copy out; untracked files are appended by hand because git
 * does not diff them without being told to add them first.
 */
export async function readPatch(root: string, filePath?: string): Promise<GitPatch> {
  if (!root) return { text: '', truncated: false }

  let knownSingleEntry: GitFileStatus | undefined
  if (filePath) {
    const target = insideWorkTree(root, filePath)
    const gitDir = target ? await gitDirectoryFor(root) : undefined
    if (target && gitDir) {
      const headIndex = await headIndexSignature(gitDir)
      const snapshot = statusFilesCache.get(repoCacheKey(root))
      if (snapshot && snapshot.signature === headIndex) {
        const relative = path.relative(path.resolve(root), target).split(path.sep).join('/')
        knownSingleEntry = snapshot.filesByPath.get(relative)
      }
    }
  }

  const args = ['-c', 'core.quotepath=false', 'diff', 'HEAD', '--no-color', '--no-ext-diff']
  if (filePath) args.push('--', filePath)
  const statusArgs = ['status', '--porcelain=v1', '--untracked-files=all', '-z']
  if (filePath) statusArgs.push('--', filePath)

  const [diff, statusOut] = await Promise.all([
    knownSingleEntry?.untracked
      ? Promise.resolve({ code: 0, stdout: '', stderr: '' })
      : filePath
        ? gitLiteralPathspecs(root, args, COMMIT_TIMEOUT_MS)
        : git(root, args, COMMIT_TIMEOUT_MS),
    knownSingleEntry
      ? Promise.resolve(undefined)
      : filePath
        ? gitLiteralPathspecs(root, statusArgs)
        : git(root, statusArgs)
  ])
  const cappedDiff = capUtf8Text(diff.code === 0 ? diff.stdout : '', MAX_PATCH_BYTES)
  let text = cappedDiff.text
  let truncated = cappedDiff.truncated

  const statusFiles = knownSingleEntry
    ? [knownSingleEntry]
    : statusOut && statusOut.code === 0
      ? parsePorcelain(statusOut.stdout)
      : []
  const untracked = statusFiles.filter(
    (file) => file.untracked && (!filePath || file.path === filePath)
  )
  let textBytes = Buffer.byteLength(text, 'utf8')
  // Empty files share one blob id within this repository. Resolve it lazily
  // so patches containing only ordinary files need no extra Git process.
  let emptyBlobHash: string | undefined
  for (const file of untracked) {
    const remainingBytes = MAX_PATCH_BYTES - textBytes
    if (remainingBytes <= 0) {
      truncated = true
      break
    }
    const clean = file.path.replace(/\\/g, '/')
    const working = await readWorktreeFile(root, file.path, Math.min(MAX_PATCH_BYTES, remainingBytes))
    if (!working) continue
    if (working.size > MAX_PATCH_BYTES || (working.buffer && looksBinary(working.buffer))) {
      const summary = `diff --git a/${clean} b/${clean}\nnew file mode ${working.mode.toString(8)}\nBinary files /dev/null and b/${clean} differ\n`
      const summaryBytes = Buffer.byteLength(summary, 'utf8')
      if (summaryBytes > remainingBytes) {
        truncated = true
        break
      }
      text += summary
      textBytes += summaryBytes
      continue
    }
    const buffer = working.buffer
    if (!buffer) {
      // The file fits the per-file limit but not the remaining patch budget.
      truncated = true
      break
    }
    const capped = capText(buffer.toString('utf8'))
    if (buffer.length === 0 && !emptyBlobHash) {
      const format = await git(root, ['rev-parse', '--show-object-format'])
      const algorithm = format.code === 0 && format.stdout.trim() === 'sha256' ? 'sha256' : 'sha1'
      emptyBlobHash = createHash(algorithm).update('blob 0\0').digest('hex')
    }
    const patch = untrackedPatch(
      file.path, capped.text, capped.truncated, working.mode,
      buffer.length === 0 ? emptyBlobHash : undefined
    )
    const patchBytes = Buffer.byteLength(patch, 'utf8')
    if (patchBytes > remainingBytes) {
      truncated = true
      break
    }
    text += patch
    textBytes += patchBytes
    truncated = truncated || capped.truncated
  }

  const cappedPatch = capUtf8Text(text, MAX_PATCH_BYTES)
  return { text: cappedPatch.text, truncated: truncated || cappedPatch.truncated }
}

/** Hashes arrive from a dialog; keep whatever runs in git to hex. */
function isHash(value: string): boolean {
  return /^[0-9a-f]{4,64}$/i.test(value)
}

/** Parse `git show --name-status` (rename-aware) by the new path. */
function parseNameStatus(raw: string): Map<string, { status: string; oldPath?: string }> {
  const map = new Map<string, { status: string; oldPath?: string }>()
  const fields = raw.split('\0')
  for (let index = 0; index < fields.length;) {
    const code = fields[index++] ?? ''
    if (!code) continue
    if (code.startsWith('R') || code.startsWith('C')) {
      const oldPath = fields[index++]
      const newPath = fields[index++]
      if (!newPath) continue
      map.set(newPath, { status: code[0] ?? 'M', oldPath })
      continue
    }
    const target = fields[index++]
    if (target) map.set(target, { status: code[0] ?? 'M' })
  }
  return map
}

/**
 * Split `git show --numstat --format= -M -z -p` into its rows and its patch.
 *
 * One invocation prints both: the NUL-framed `added\tremoved\t<path>` rows, a
 * separator, then the unified patch — so a commit's ± counts and its patch are
 * one process instead of two. The rows are walked positionally (a rename spends
 * two extra NUL fields on its paths) and everything after the last row is the
 * patch; walking rather than searching for `diff --git` keeps a *file* called
 * `diff --git something` from being mistaken for the boundary.
 */
function splitNumstatAndPatch(raw: string): { rows: string; patch: string } {
  const row = /^(?:\d+|-)\t(?:\d+|-)\t/
  let index = 0
  while (index < raw.length) {
    const end = raw.indexOf('\0', index)
    if (end < 0) break
    const field = raw.slice(index, end)
    if (!row.test(field)) break
    index = end + 1
    // A rename's row ends at its tab, and its two paths follow as own fields.
    if (field.endsWith('\t')) {
      const oldPathEnd = raw.indexOf('\0', index)
      if (oldPathEnd < 0) break
      const newPathEnd = raw.indexOf('\0', oldPathEnd + 1)
      if (newPathEnd < 0) break
      index = newPathEnd + 1
    }
  }
  return { rows: raw.slice(0, index), patch: raw.slice(index).replace(/^[\0\n]+/, '') }
}

/**
 * Parse `git show --numstat --format= -M -z`.
 *
 * A rename is split over three NUL fields (`added\tremoved\t`, old path, new
 * path), so the loop steps over the pair instead of treating it as two files.
 */
function parseNumstatZ(raw: string): GitCommitFile[] {
  const files: GitCommitFile[] = []
  const fields = raw.split('\0')
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]
    if (!field) continue
    const firstTab = field.indexOf('\t')
    const secondTab = field.indexOf('\t', firstTab + 1)
    if (firstTab < 0 || secondTab < 0) continue
    const addedRaw = field.slice(0, firstTab)
    const removedRaw = field.slice(firstTab + 1, secondTab)
    let path = field.slice(secondTab + 1)
    let oldPath: string | undefined
    if (!path && index + 2 < fields.length) {
      oldPath = fields[index + 1]
      path = fields[index + 2]
      index += 2
    }
    if (!path) continue
    const binary = addedRaw === '-' || removedRaw === '-'
    files.push({
      path,
      oldPath,
      status: oldPath ? 'R' : 'M',
      added: binary ? 0 : Number(addedRaw) || 0,
      removed: binary ? 0 : Number(removedRaw) || 0,
      binary
    })
  }
  return files
}

/* ------------------------------------------------- commits (immutable) */

/**
 * What one commit holds, kept for the process.
 *
 * A hash names one tree forever: an amend or a rebase writes new hashes, so a
 * reading of a commit can never go stale. Clicking back and forth through the
 * history therefore costs a git process only the first time — the read itself is
 * two or three processes (`show --name-status`, `--numstat`, the patch).
 */
interface CommitCacheEntry {
  bytes: number
  value: unknown
}
const MAX_CACHED_COMMITS = 48
const MAX_CACHED_COMMIT_BYTES = 24 * 1024 * 1024
const commitCache = new Map<string, CommitCacheEntry>()
let commitCacheBytes = 0

/** A commit read's internal cache namespace: a path can never contain NUL. */
const COMMIT_META_SUFFIX = '\u0000meta'
const COMMIT_PATCH_SUFFIX = '\u0000patch'

function commitCacheKey(root: string, hash: string, suffix = ''): string {
  return `${repoCacheKey(root)}\u0000${hash.toLowerCase()}\u0000${suffix}`
}

function readCommitCache<T>(key: string): T | undefined {
  const entry = commitCache.get(key)
  if (!entry) return undefined
  // Re-inserted: Free the Map's order as the LRU order a reader's clicks follow.
  commitCache.delete(key)
  commitCache.set(key, entry)
  gitCachedReads += 1
  return entry.value as T
}

function writeCommitCache(key: string, value: unknown, bytes: number): void {
  const size = Math.max(1, Math.round(bytes))
  const existing = commitCache.get(key)
  if (existing) {
    commitCacheBytes = Math.max(0, commitCacheBytes - existing.bytes)
    commitCache.delete(key)
  }
  commitCache.set(key, { bytes: size, value })
  commitCacheBytes += size
  while (commitCache.size > MAX_CACHED_COMMITS || commitCacheBytes > MAX_CACHED_COMMIT_BYTES) {
    const oldest = commitCache.keys().next()
    if (oldest.done) break
    const entry = commitCache.get(oldest.value)
    commitCache.delete(oldest.value)
    commitCacheBytes = Math.max(0, commitCacheBytes - (entry?.bytes ?? 0))
  }
}

/** Metadata, file list and optional patch of one commit. */
export async function readCommitDetail(
  root: string,
  hash: string,
  options?: { includePatch?: boolean }
): Promise<GitCommitDetail | null> {
  if (!root || !isHash(hash)) return null
  const includePatch = options?.includePatch !== false
  const fullKey = commitCacheKey(root, hash)
  const cachedFull = readCommitCache<GitCommitDetail | null>(fullKey)
  if (cachedFull !== undefined) return cachedFull

  const metaKey = commitCacheKey(root, hash, COMMIT_META_SUFFIX)
  if (!includePatch) {
    const cachedMeta = readCommitCache<GitCommitDetail | null>(metaKey)
    if (cachedMeta !== undefined) return cachedMeta
  }

  const inFlightFull = inFlightCommitDetail.get(fullKey)
  if (inFlightFull) return inFlightFull
  if (!includePatch) {
    const inFlightMeta = inFlightCommitDetail.get(metaKey)
    if (inFlightMeta) return inFlightMeta
  }

  const flightKey = includePatch ? fullKey : metaKey
  const task = (async (): Promise<GitCommitDetail | null> => {
    // The warm child first: one reply carries the metadata, the ± rows and the
    // patch (`./git-diff-tree.ts`) at ~15 ms, where the processes below cost
    // 207–249 ms. Everything it answers is checked, and it answers null — never a
    // guess — when it cannot.
    const warm = await readCommitDiff(root, hash)
    const detail = warm
      ? detailFromDiffReply(warm, hash, includePatch)
      : await detailFromProcesses(root, hash, includePatch)
    if (!detail) return null
    // The dialog that asked for this commit draws its files next, and their sides
    // come from the object child: start it while the reader is still reading the
    // subject line (`warmGitObjects`).
    if (detail.files.length > 0) warmGitObjects(root)
    writeCommitCache(
      flightKey,
      detail,
      detail.patch.length + detail.body.length + detail.subject.length + detail.files.length * 96
    )
    // The warm `diff-tree` child already computed the commit patch alongside
    // its metadata; cache it so a subsequent "Copy patch" (`readCommitPatch`)
    // answers from memory with zero extra `diff-tree` work.
    if (warm && !includePatch) {
      const capped = capUtf8Text(warm.patch, MAX_PATCH_BYTES)
      writeCommitCache(
        commitCacheKey(root, hash, COMMIT_PATCH_SUFFIX),
        { text: capped.text, truncated: capped.truncated } satisfies GitPatch,
        capped.text.length
      )
    }
    return detail
  })().finally(() => {
    if (inFlightCommitDetail.get(flightKey) === task) inFlightCommitDetail.delete(flightKey)
  })

  inFlightCommitDetail.set(flightKey, task)
  return task
}

/**
 * One commit read through the warm `diff-tree` reply.
 *
 * The reply carries what three separate reads used to: the metadata fields, the
 * NUL-framed ± rows and the patch. The status letters come from the patch's own
 * `diff --git` headers, one block per row in the same order — `parseNumstatZ`
 * already knows a rename's two paths, so only the letter has to be added.
 */
function detailFromDiffReply(
  reply: CommitDiffReply,
  hash: string,
  includePatch: boolean
): GitCommitDetail | null {
  const parts = reply.meta.split('\u001f')
  const files = parseNumstatZ(reply.rows).map((file, index) => {
    const status = reply.statuses[index]
    return status ? { ...file, status } : file
  })
  const capped = includePatch ? capUtf8Text(reply.patch, MAX_PATCH_BYTES) : { text: '', truncated: false }
  return {
    hash: parts[0]?.trim() || hash,
    parentHash: parts[4]?.trim().split(' ')[0] || undefined,
    subject: parts[1] ?? '',
    author: parts[2] ?? '',
    date: (Number(parts[3]) || 0) * 1000,
    body: parts.slice(5).join('\u001f').trim(),
    files,
    patch: capped.text,
    truncated: capped.truncated
  }
}

/**
 * The same read with `git show`, for a child that cannot answer.
 *
 * Two processes: the metadata with its name-status, and the ± rows with the
 * patch (`--numstat -p` prints both; `splitNumstatAndPatch` tells them apart).
 */
async function detailFromProcesses(
  root: string,
  hash: string,
  includePatch: boolean
): Promise<GitCommitDetail | null> {
  const metaRead = git(
    root,
    [
      '-c',
      'core.quotepath=false',
      'show',
      '-m',
      '--first-parent',
      '--format=%H%x1f%s%x1f%an%x1f%at%x1f%P%x1f%b%x00',
      '--name-status',
      '-M',
      '-z',
      hash
    ],
    COMMIT_TIMEOUT_MS
  )
  const numstatRead = git(
    root,
    [
      'show',
      '-m',
      '--first-parent',
      '--format=',
      '--numstat',
      '-M',
      '-z',
      ...(includePatch ? ['-p', '--no-color'] : []),
      hash
    ],
    COMMIT_TIMEOUT_MS
  )
  const [metaAndStatus, diffRead] = await Promise.all([metaRead, numstatRead])
  if (metaAndStatus.code !== 0 || !metaAndStatus.stdout.trim()) return null

  const firstNull = metaAndStatus.stdout.indexOf('\0')
  const metaText = firstNull === -1 ? metaAndStatus.stdout : metaAndStatus.stdout.slice(0, firstNull)
  const nameStatusRaw = firstNull === -1
    ? ''
    : metaAndStatus.stdout.slice(firstNull + 1).replace(/^\0*[\r\n]*/, '')

  const parts = metaText.split('\u001f')
  const { rows, patch: rawPatch } = includePatch
    ? splitNumstatAndPatch(diffRead.stdout)
    : { rows: diffRead.stdout, patch: '' }
  const statuses = parseNameStatus(nameStatusRaw)
  const files = parseNumstatZ(rows).map((file) => {
    const known = statuses.get(file.path)
    return {
      ...file,
      oldPath: known?.oldPath ?? file.oldPath,
      status: known?.status ?? file.status
    }
  })
  const cappedPatch = diffRead.code === 0
    ? capUtf8Text(rawPatch, MAX_PATCH_BYTES)
    : { text: '', truncated: false }
  return {
    hash: parts[0]?.trim() ?? hash,
    parentHash: parts[4]?.trim().split(' ')[0] || undefined,
    subject: parts[1] ?? '',
    author: parts[2] ?? '',
    date: (Number(parts[3]) || 0) * 1000,
    body: parts.slice(5).join('\u001f').trim(),
    files,
    patch: cappedPatch.text,
    truncated: cappedPatch.truncated
  }
}

/** Full unified patch of one commit, loaded lazily when copied. */
export function readCommitPatch(root: string, hash: string): Promise<GitPatch | null> {
  if (!root || !isHash(hash)) return Promise.resolve(null)
  const fullCached = readCommitCache<GitCommitDetail | null>(commitCacheKey(root, hash))
  if (fullCached) {
    return Promise.resolve({ text: fullCached.patch, truncated: fullCached.truncated })
  }
  const key = commitCacheKey(root, hash, COMMIT_PATCH_SUFFIX)
  const cached = readCommitCache<GitPatch | null>(key)
  if (cached !== undefined) return Promise.resolve(cached)
  const existing = inFlightCommitPatch.get(key)
  if (existing) return existing

  const task = (async (): Promise<GitPatch | null> => {
    // The warm child carries the patch with the commit's metadata, so a dialog
    // that asked for the detail first is answered without a process.
    const warm = await readCommitDiff(root, hash)
    const shown = warm
      ? null
      : await git(root, ['show', '-m', '--first-parent', '--no-color', '--format=', '-M', hash], COMMIT_TIMEOUT_MS)
    if (!warm && shown?.code !== 0) return null
    const capped = capUtf8Text(warm ? warm.patch : (shown?.stdout ?? ''), MAX_PATCH_BYTES)
    const value: GitPatch = { text: capped.text, truncated: capped.truncated }
    writeCommitCache(key, value, capped.text.length)
    return value
  })().finally(() => {
    if (inFlightCommitPatch.get(key) === task) inFlightCommitPatch.delete(key)
  })

  inFlightCommitPatch.set(key, task)
  return task
}

/** Both sides of one file as they were in one commit. */
async function commitSides(
  root: string,
  hash: string,
  filePath: string,
  against: 'parent' | 'worktree'
): Promise<GitCommitFileDiff | null> {
  if (!root || !isHash(hash) || !filePath) return null
  const posix = filePath.replace(/\\/g, '/')

  const showSide = async (revision: string): Promise<string> => {
    // A missing side is rendered as an empty side either way, so a child
    // `missing` answer needs no confirming `git show` for an added or deleted
    // file. `unavailable` (a newline path, a stopped child) still keeps the
    // process inside `readRevision`.
    const shown = await readRevision(root, revision, { trustMissing: true })
    return shown.buffer ? shown.buffer.toString('utf8') : ''
  }

  let oldRaw: string
  let newRaw = ''
  if (against === 'parent') {
    // A pathspec would make git call the rename an addition (the old path is not
    // in the pathspec), so the commit's own file list is consulted instead. The
    // dialog reads the detail before it reads a file — either the full one or
    // the metadata-only one, and both carry the file list with its old paths and
    // the first parent — so only a caller that arrived first pays for the
    // name-status lookup.
    const keptDetail =
      readCommitCache<GitCommitDetail | null>(commitCacheKey(root, hash)) ??
      readCommitCache<GitCommitDetail | null>(commitCacheKey(root, hash, COMMIT_META_SUFFIX))
    const keptEntry = keptDetail?.files?.find((file) => file.path === filePath)
    const nameStatusPromise = keptDetail
      ? Promise.resolve<GitOutput | null>(null)
      : git(root, [
          '-c',
          'core.quotepath=false',
          'show',
          '-m',
          '--first-parent',
          '--name-status',
          '--format=',
          '-M',
          '-z',
          hash
        ])
    // `parentHash` is already on the kept detail (undefined on a root commit):
    // `firstParentOf` on top of it read the commit object again on the child, or
    // spawned `git rev-parse` on a spawned road, once per file for an answer in
    // memory.
    const parentPromise = keptDetail ? Promise.resolve(keptDetail.parentHash) : firstParentOf(root, hash)
    const committedSidePromise = showSide(`${hash}:${posix}`)
    const oldSidePromise = Promise.all([nameStatusPromise, parentPromise]).then(([nameStatus, parent]) => {
      const entry = keptEntry ?? (nameStatus ? parseNameStatus(nameStatus.stdout).get(filePath) : undefined)
      const oldPath = (entry?.oldPath ?? filePath).replace(/\\/g, '/')
      return parent ? showSide(`${parent}:${oldPath}`) : Promise.resolve('')
    })
    const [oldSide, newSide] = await Promise.all([oldSidePromise, committedSidePromise])
    oldRaw = oldSide
    newRaw = newSide
  } else {
    // Commit → working tree: the commit already stores the file at its
    // post-commit path (`posix`), while the disk is the new side.
    oldRaw = await showSide(`${hash}:${posix}`)
    const working = await readWorktreeFile(root, filePath, MAX_DIFF_FILE_BYTES)
    if (working?.size && working.size > MAX_DIFF_FILE_BYTES) {
      newRaw = '\u0000'
      oldRaw = `${oldRaw}\u0000`
    } else if (working?.buffer) {
      newRaw = working.buffer.toString('utf8')
      if (looksBinary(working.buffer)) oldRaw = `${oldRaw}\u0000`
    }
  }

  const binary = oldRaw.includes('\u0000') || newRaw.includes('\u0000')
  const oldCapped = binary ? { text: '', truncated: false } : capText(oldRaw)
  const newCapped = binary ? { text: '', truncated: false } : capText(newRaw)

  return {
    path: filePath,
    oldText: oldCapped.text,
    newText: newCapped.text,
    binary,
    truncated: oldCapped.truncated || newCapped.truncated
  }
}

/** Both sides of one file as they were between a commit's parent and the commit. */
export function readCommitFileDiff(
  root: string,
  hash: string,
  filePath: string
): Promise<GitCommitFileDiff | null> {
  if (!root || !isHash(hash) || !filePath) return Promise.resolve(null)
  const key = commitCacheKey(root, hash, filePath.replace(/\\/g, '/'))
  const cached = readCommitCache<GitCommitFileDiff | null>(key)
  if (cached !== undefined) return Promise.resolve(cached)
  const existing = inFlightCommitFileDiff.get(key)
  if (existing) return existing

  const task = commitSides(root, hash, filePath, 'parent')
    .then((value) => {
      if (value) writeCommitCache(key, value, value.oldText.length + value.newText.length)
      return value
    })
    .finally(() => {
      if (inFlightCommitFileDiff.get(key) === task) inFlightCommitFileDiff.delete(key)
    })

  inFlightCommitFileDiff.set(key, task)
  return task
}

/** Both sides of one file between a commit and the file on disk. */
export function readCommitWorktreeDiff(
  root: string,
  hash: string,
  filePath: string
): Promise<GitCommitFileDiff | null> {
  return commitSides(root, hash, filePath, 'worktree')
}

/** A branch name we are willing to hand to git as a value (not an option). */
function cleanBranch(value: string): string | null {
  const name = value.trim()
  if (!name || name.length > 240 || name.startsWith('-')) return null
  return name
}

/** Apply a unified patch to the working tree, optionally in reverse. */
export async function applyPatch(
  root: string,
  patch: string,
  reverse = false,
  stillCurrent?: () => Promise<boolean>
): Promise<GitCommitResult> {
  if (!root) return { ok: false, error: 'No project is open.' }
  if (Buffer.byteLength(patch, 'utf8') > MAX_PATCH_BYTES) {
    return { ok: false, error: 'The patch is too large to apply.' }
  }
  const trimmed = patch.trim()
  if (!trimmed.startsWith('diff --git ')) {
    return { ok: false, error: 'That does not look like a patch.' }
  }

  return withGitMutation(root, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pi-desktop-patch-'))
    const file = path.join(dir, 'change.patch')
    try {
      // The body is written as it came: trailing spaces and an empty last
      // context line are part of the patch, even though the prefix check used
      // a trimmed copy.
      await writeFile(file, patch.endsWith('\n') ? patch : `${patch}\n`, 'utf8')
      const args = stillCurrent ? ['-c', 'apply.ignoreWhitespace=no'] : []
      args.push('apply', '--whitespace=nowarn')
      if (reverse) args.push('--reverse')
      args.push(file)
      if (stillCurrent && !await stillCurrent()) return { ok: false }
      const result = await git(root, args, COMMIT_TIMEOUT_MS)
      if (result.code !== 0) {
        return {
          ok: false,
          error: cleanError(result.stderr) || cleanError(result.stdout) || 'git apply failed.'
        }
      }
      return { ok: true }
    } finally {
      try {
        await rm(dir, { recursive: true, force: true })
      } catch {
        /* a temp directory that cannot be removed is not worth an error */
      }
    }
  }, 'index')
}

function recordedUndoEdits(input: unknown): TurnUndoEdit[] | undefined {
  if (!Array.isArray(input) || input.length === 0 || input.length > 256) return
  let bytes = 0
  for (const entry of input) {
    if (!entry || typeof entry.path !== 'string' || !path.isAbsolute(entry.path) || entry.path.length > 4096 ||
        (entry.before !== null && typeof entry.before !== 'string') || typeof entry.after !== 'string' ||
        (entry.editPatch !== undefined && typeof entry.editPatch !== 'string')) return
    for (const value of [entry.before, entry.after, entry.editPatch]) {
      if (typeof value !== 'string') continue
      const size = Buffer.byteLength(value)
      if (size > TURN_UNDO_FILE_BYTES || value.includes('\0')) return
      bytes += size
    }
  }
  if (bytes <= 2 * TURN_UNDO_TOTAL_BYTES) return input
}

function matchesRecordedEdit(edit: TurnUndoEdit): boolean {
  if (edit.editPatch === undefined) return true
  if (edit.before === null) return false
  const normalize = (value: string) => value.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  try {
    return (edit.before.startsWith('\uFEFF') === edit.after.startsWith('\uFEFF')) &&
      applyTextPatch(normalize(edit.before), edit.editPatch, { autoConvertLineEndings: false }) === normalize(edit.after)
  } catch {
    return false
  }
}

async function readUndoFile(root: string, relative: string): Promise<{ text: string; mode: number } | undefined> {
  const file = path.join(root, relative)
  const resolved = await realpath(file).catch(() => '')
  if (!resolved || path.relative(file, resolved) !== '') return
  const result = await readWorktreeFile(root, relative, TURN_UNDO_FILE_BYTES)
  if (!result?.buffer || result.mode === 0o120000 || result.buffer.includes(0)) return
  const text = result.buffer.toString('utf8')
  if (Buffer.from(text).equals(result.buffer)) return { text, mode: result.mode }
}

interface UndoSpan {
  start: number
  end: number
  text: string
}

function undoSpans(base: string, target: string): UndoSpan[] | undefined {
  const parts = diffLines(base, target, { timeout: 250 })
  if (!parts) return
  const changes: UndoSpan[] = []
  let offset = 0
  let change: UndoSpan | undefined
  for (const part of parts) {
    if (!part.added && !part.removed) {
      change = undefined
      offset += part.value.length
      continue
    }
    if (!change) {
      change = { start: offset, end: offset, text: '' }
      changes.push(change)
    }
    if (part.added) change.text += part.value
    else change.end = offset += part.value.length
  }
  return changes
}

/** Apply the inverse and the user's delta in the coordinate space of Pi's result. */
function mergeUndo(base: string, current: string, before: string): string | undefined {
  if (current === base) return before
  if (current === before) return current
  const inverse = undoSpans(base, before)
  const later = undoSpans(base, current)
  if (!inverse || !later) return
  const spans = [...inverse, ...later].sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: string[] = []
  let prior: UndoSpan | undefined
  for (const span of spans) {
    if (prior && span.start === prior.start && span.end === prior.end && span.text === prior.text) continue
    if (prior && (span.start < prior.end || span.start === prior.start)) return
    merged.push(base.slice(prior?.end ?? 0, span.start), span.text)
    prior = span
  }
  merged.push(base.slice(prior?.end ?? 0))
  return merged.join('')
}

function turnUndoPatch(file: TurnUndoFile, mode: number): string | undefined {
  const left = JSON.stringify(`a/${file.path}`)
  const right = JSON.stringify(`b/${file.path}`)
  const header = `diff --git ${left} ${right}\n`
  const deletion = file.restored === null
  const modeLine = deletion ? `deleted file mode ${mode.toString(8)}\n` : ''
  if (deletion && file.current === '') return header + modeLine
  const body = createTwoFilesPatch('', '', file.current, file.restored ?? '',
    undefined, undefined, { context: Infinity, headerOptions: OMIT_HEADERS, timeout: 250 })
  if (body) return `${header}${modeLine}--- ${left}\n+++ ${deletion ? '/dev/null' : right}\n${body}`
}

/** Preview or apply the inverse of the recorded edits as one working-tree patch. */
export async function undoTurnFiles(
  root: string,
  workspace: string,
  input: unknown,
  revision?: string
): Promise<TurnUndoPreview> {
  const unavailable = (paths: string[] = []): TurnUndoPreview => ({ ok: false, reason: 'unavailable', paths })
  const edits = recordedUndoEdits(input)
  if (!edits) return unavailable()
  const [realRoot, realWorkspace] = await Promise.all([realpath(root), realpath(workspace)])
  const byFile = new Map<string, TurnUndoEdit>()
  for (const edit of edits) {
    const file = path.resolve(edit.path)
    const relative = path.relative(realRoot, file).split(path.sep).join('/')
    if (!relative || !pathContains(realRoot, file) || !pathContains(realWorkspace, file) ||
        /[\x00-\x1f\x7f:\\]/.test(relative) || relative.split('/').some(part => part.toLowerCase() === '.git')) {
      return unavailable([edit.path])
    }
    if (!matchesRecordedEdit(edit)) return unavailable([relative])
    const key = process.platform === 'win32' ? relative.toLowerCase() : relative
    const previous = byFile.get(key)
    if (previous && previous.after !== edit.before) return unavailable([relative])
    byFile.set(key, previous ? { ...previous, after: edit.after } : { ...edit, path: relative })
  }

  const conflicts: string[] = []
  const files: TurnUndoFile[] = []
  const currentFiles: { path: string; text: string; mode: number }[] = []
  const patches: string[] = []
  for (const edit of byFile.values()) {
    if (edit.before === edit.after) continue
    const current = await readUndoFile(realRoot, edit.path)
    if (!current || (edit.before === null && current.text !== edit.after)) {
      conflicts.push(edit.path)
      continue
    }
    currentFiles.push({ path: edit.path, ...current })
    const restored = edit.before === null ? null : mergeUndo(edit.after, current.text, edit.before)
    if (restored === undefined) {
      conflicts.push(edit.path)
      continue
    }
    if (restored === current.text) continue
    const file = { path: edit.path, current: current.text, restored }
    const patch = turnUndoPatch(file, current.mode)
    if (!patch) return unavailable([file.path])
    patches.push(patch)
    files.push(file)
  }
  if (conflicts.length) return { ok: false, reason: 'conflict', paths: conflicts }
  const patch = patches.join('')
  if (Buffer.byteLength(patch) > MAX_PATCH_BYTES) return unavailable()

  const version = createHash('sha256').update(JSON.stringify([realRoot, currentFiles, patch])).digest('hex')
  if (revision !== undefined) {
    const stale: TurnUndoPreview = { ok: false, reason: 'stale', paths: [] }
    if (revision !== version) return stale
    if (patch) {
      const result = await applyPatch(realRoot, patch, false, async () => {
        for (const file of currentFiles) {
          const current = await readUndoFile(realRoot, file.path)
          if (current?.text !== file.text || current.mode !== file.mode) return false
        }
        return true
      })
      if (!result.ok) return { ...stale, error: result.error }
    }
  }
  return { ok: true, revision: version, changes: files }
}

/** A kept branch list: the refs it was read from, and the list itself. */
interface BranchesSnapshot {
  signature: string
  generation: number
  value: GitBranches
}
const MAX_CACHED_BRANCH_READINGS = 4
const branchesCache = new Map<string, BranchesSnapshot>()

/**
 * The state of `.git/worktrees` and every linked worktree's `HEAD` and `gitdir`
 * file, so switching branches inside an existing linked worktree invalidates
 * `branchesCache` even though the parent `worktrees` directory did not move.
 */
async function worktreesSignature(commonDir: string): Promise<string> {
  const dirState = await refState(commonDir, 'worktrees')
  if (dirState === 'worktrees:missing') return dirState
  let entries
  try {
    entries = await readdir(path.join(commonDir, 'worktrees'), { withFileTypes: true })
  } catch {
    return dirState
  }
  const names = entries
    .filter((entry) => !entry.isSymbolicLink() && entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  if (names.length === 0) return dirState
  const states = await Promise.all(
    names.flatMap((name) => [
      refState(commonDir, `worktrees/${name}/HEAD`),
      refState(commonDir, `worktrees/${name}/gitdir`)
    ])
  )
  return `${dirState}|${names.join(',')}|${states.join('|')}`
}

/**
 * The state of everything a branch list depends on.
 *
 * A branch's tip is its ref file (a commit rewrites it), a checkout rewrites
 * HEAD, `pack-refs` rewrites `packed-refs` and takes the loose file away, a
 * branch created or deleted moves the `refs/heads` folder, an upstream is the
 * repository's config, and a linked worktree lives under `.git/worktrees` with
 * its own `HEAD` (while reading from a linked worktree also depends on the main
 * worktree's `commonDir/HEAD`). Every one of those is a `lstat`, so validating
 * a kept list is cheaper than the process it saves.
 */
async function branchesSignature(dirs: GitDirs, branches: readonly GitBranch[]): Promise<string> {
  const refsDir = dirs.commonDir
  const parts = await Promise.all([
    refState(dirs.gitDir, 'HEAD'),
    ...(dirs.gitDir !== refsDir ? [refState(refsDir, 'HEAD')] : []),
    refState(refsDir, 'packed-refs'),
    refTreeSignature(refsDir, ['refs/heads']),
    refState(refsDir, 'config'),
    worktreesSignature(refsDir),
    ...branches.map((branch) => refState(refsDir, `refs/heads/${branch.name}`))
  ])
  return parts.join('|')
}

function rememberBranches(key: string, snapshot: BranchesSnapshot): void {
  branchesCache.delete(key)
  branchesCache.set(key, snapshot)
  while (branchesCache.size > MAX_CACHED_BRANCH_READINGS) {
    const oldest = branchesCache.keys().next()
    if (oldest.done) break
    branchesCache.delete(oldest.value)
  }
}

/**
 * `git worktree list` from disk when the repository has no linked worktree.
 *
 * A linked worktree is a folder under `.git/worktrees`; without one the only
 * worktree is the folder the walk found, and its branch is HEAD's — the same
 * rows the porcelain read prints, for one `readdir` instead of a process.
 */
async function worktreesFromDisk(
  dirs: GitDirs,
  currentRoot: string,
  current: string | undefined
): Promise<GitWorktree[] | undefined> {
  const linked = await readdir(path.join(dirs.commonDir, 'worktrees')).then(
    (names) => names.length,
    () => 0
  )
  if (linked > 0) return undefined
  return [{ path: currentRoot, branch: current, bare: false, current: true }]
}

/** The branch list and the worktrees, read from git and from disk. */
async function readBranchesFromGit(root: string): Promise<GitBranches> {
  const empty: GitBranches = { isRepo: false, detached: false, branches: [], worktrees: [] }
  // Two of the four reads are on disk: the walk that finds a worktree answers
  // `rev-parse --show-toplevel`, and `.git/HEAD` answers `branch --show-current`.
  // Each process it replaces is 150–200 ms, and the menu opens on a click.
  // A layout the files cannot describe (a `GIT_DIR` checkout, an unreadable
  // HEAD) falls back to the process rather than guessing.
  const dirs = await gitDirectoryFor(root)
  const fromHead = dirs ? await branchFromHeadFiles(dirs) : undefined
  // A checkout with linked worktrees pays a second process for
  // `git worktree list`, and that list does not depend on the branch refs.
  // Start it beside `for-each-ref` instead of after it. A checkout without a
  // linked worktree answers from disk, so it starts nothing extra.
  const linkedWorktrees = dirs
    ? readdir(path.join(dirs.commonDir, 'worktrees')).then(
        (names) => names.length,
        () => 0
      )
    : Promise.resolve(0)
  const listedPromise = dirs
    ? linkedWorktrees.then((linked) => (linked > 0 ? git(root, ['worktree', 'list', '--porcelain']) : undefined))
    : undefined
  const [worktreeRoot, refs, currentOut] = await Promise.all([
    findGitWorktreeRoot(root),
    git(root, [
      'for-each-ref',
      // for-each-ref does not understand %x1f; a literal tab is the separator
      // it can carry through every git version.
      '--format=%(refname:short)\t%(upstream:short)\t%(objectname:short)\t%(contents:subject)',
      'refs/heads'
    ]),
    fromHead ? Promise.resolve(undefined) : git(root, ['branch', '--show-current'])
  ])
  const currentRoot = worktreeRoot ?? (await resolveGitWorktreeRoot(root))
  if (!currentRoot) return empty
  const failed = [currentOut, refs].find((result) => result && result.code !== 0)
  if (failed) {
    throw new Error(cleanError(failed.stderr) || 'Could not read branches and worktrees.')
  }

  const current = fromHead ? fromHead.branch : currentOut?.stdout.trim() || undefined
  const branches: GitBranch[] = refs.stdout
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      const [name = '', upstream = '', tip = '', ...subjectParts] = line.split('\t')
      return {
        name,
        current: name === current,
        tip: tip || undefined,
        subject: subjectParts.join('\t') || undefined,
        upstream: upstream || undefined
      }
    })
    .filter((branch) => branch.name)
    .sort((a, b) => a.name.localeCompare(b.name))

  // The worktrees are on disk unless a linked one exists.
  const fromDisk = dirs ? await worktreesFromDisk(dirs, currentRoot, current) : undefined
  const worktrees: GitWorktree[] = fromDisk ?? []
  if (!fromDisk) {
    const listed = (await listedPromise) ?? (await git(root, ['worktree', 'list', '--porcelain']))
    if (listed.code !== 0) {
      throw new Error(cleanError(listed.stderr) || 'Could not read branches and worktrees.')
    }
    let block: { path?: string; branch?: string; bare?: boolean } = {}
    const flush = (): void => {
      if (!block.path) return
      worktrees.push({
        path: block.path,
        branch: block.branch,
        bare: block.bare === true,
        current: path.relative(currentRoot, path.resolve(block.path)) === ''
      })
      block = {}
    }
    for (const line of listed.stdout.split('\n')) {
      if (!line.trim()) {
        flush()
        continue
      }
      const space = line.indexOf(' ')
      const k = space === -1 ? line : line.slice(0, space)
      const value = space === -1 ? '' : line.slice(space + 1)
      if (k === 'worktree') {
        flush()
        block.path = value
      } else if (k === 'branch') {
        block.branch = value.replace(/^refs\/heads\//, '')
      } else if (k === 'bare') {
        block.bare = true
      }
    }
    flush()
  }

  return { isRepo: true, current, detached: !current, branches, worktrees }
}

/** Local branches and worktrees of the open repository. */
export async function readBranches(root: string): Promise<GitBranches> {
  if (!root) return { isRepo: false, detached: false, branches: [], worktrees: [] }
  const key = repoCacheKey(root)
  const existing = inFlightBranches.get(key)
  if (existing) return existing

  const startRefGeneration = gitRefGenerations.get(key) ?? 0
  const task = (async (): Promise<GitBranches> => {
    const dirs = await gitDirectoryFor(root)
    // A kept list answers the whole menu: the branches and the worktrees. It is
    // validity-checked against the disk's own signature below, and a ref write
    // through this app moves the ref generation, so index-only writes (`git add`)
    // keep it warm while commit/branch/worktree mutations invalidate it.
    const kept = dirs ? branchesCache.get(key) : undefined
    if (dirs && kept && kept.generation === startRefGeneration) {
      if ((await branchesSignature(dirs, kept.value.branches)) === kept.signature) {
        gitCachedReads += 1
        return kept.value
      }
      branchesCache.delete(key)
    }
    const fresh = await readBranchesFromGit(root)
    if (dirs && fresh.isRepo && (gitRefGenerations.get(key) ?? 0) === startRefGeneration) {
      rememberBranches(key, {
        signature: await branchesSignature(dirs, fresh.branches),
        generation: startRefGeneration,
        value: fresh
      })
    }
    return fresh
  })()

  inFlightBranches.set(key, task)
  try {
    const result = await task
    if ((gitRefGenerations.get(key) ?? 0) !== startRefGeneration) {
      if (inFlightBranches.get(key) === task) inFlightBranches.delete(key)
      return await readBranches(root)
    }
    return result
  } finally {
    if (inFlightBranches.get(key) === task) inFlightBranches.delete(key)
  }
}

/** Remove a registered worktree, refusing the one the app is looking at. */
export async function removeWorktree(
  root: string,
  target: string,
  withRemoveLock?: (
    resolvedTarget: string,
    remove: () => Promise<GitCommitResult>
  ) => Promise<GitCommitResult>
): Promise<GitCommitResult> {
  if (!root) return { ok: false, error: 'No project is open.' }
  if (!target) return { ok: false, error: 'No worktree was given.' }
  const resolved = path.resolve(root, target)
  const topLevel = await git(root, ['rev-parse', '--show-toplevel'])
  const currentRoot = path.resolve(topLevel.stdout.trim() || root)

  if (pathContains(resolved, currentRoot)) {
    return { ok: false, error: 'The worktree containing the open project cannot be removed.' }
  }

  const list = await git(root, ['worktree', 'list', '--porcelain'])
  const registered = list.stdout
    .split(/\r?\n\r?\n/)
    .map((entry) => entry.split(/\r?\n/))
  const samePath = (left: string, right: string): boolean =>
    process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
  const entry = registered.findIndex(([line]) => line.startsWith('worktree ') &&
    samePath(path.resolve(line.slice('worktree '.length)), resolved))
  if (entry < 0) {
    return { ok: false, error: 'That folder is not a worktree of this repository.' }
  }
  if (entry === 0) return { ok: false, error: 'The main worktree cannot be removed.' }
  if (registered[entry].some((line) => line === 'locked' || line.startsWith('locked '))) {
    return { ok: false, error: 'This worktree is locked.' }
  }

  // Refuse known failures before closing processes. A missing directory may
  // still have a registration for Git to remove.
  const present = await stat(resolved).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false
    throw error
  })
  if (present) {
    const status = await git(resolved, ['status', '--porcelain=v1', '--ignore-submodules=none', '--untracked-files=normal'])
    if (status.code !== 0) return { ok: false, error: cleanError(status.stderr) || 'Could not remove the worktree' }
    if (status.stdout) return { ok: false, error: 'The worktree has uncommitted changes or untracked files.' }
  }

  const remove = async (): Promise<GitCommitResult> => withGitMutation(root, async () => {
    invalidateGitReadCache(resolved)
    try {
      const result = await git(root, ['worktree', 'remove', resolved], COMMIT_TIMEOUT_MS)
      if (result.code !== 0) {
        const detail = cleanError(result.stderr) || cleanError(result.stdout)
        return {
          ok: false,
          error: detail || 'Could not remove the worktree. It may still have uncommitted changes.'
        }
      }
      return { ok: true }
    } finally {
      invalidateGitReadCache(resolved)
    }
  })
  return withRemoveLock ? withRemoveLock(resolved, remove) : remove()
}

/** Check out a local branch. */
export async function switchBranch(root: string, name: string): Promise<GitCommitResult> {
  if (!root) return { ok: false, error: 'No project is open.' }
  const branch = cleanBranch(name)
  if (!branch) return { ok: false, error: 'That is not a branch name.' }

  return withGitMutation(root, async () => {
    let result = await git(root, ['switch', branch], COMMIT_TIMEOUT_MS)
    if (result.code !== 0) {
      // Older Git uses checkout. Only retry a local branch, and keep the path
      // list explicitly empty in case that branch disappears after this check.
      const local = await git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
      if (local.code === 0) result = await git(root, ['checkout', branch, '--'], COMMIT_TIMEOUT_MS)
    }
    if (result.code !== 0) {
      return { ok: false, error: cleanError(result.stderr) || 'Could not switch branch.' }
    }
    return { ok: true }
  })
}

/** Create a local branch, checking it out unless `checkout` is false. */
export async function createBranch(
  root: string,
  name: string,
  checkout = true
): Promise<GitCommitResult> {
  if (!root) return { ok: false, error: 'No project is open.' }
  const branch = cleanBranch(name)
  if (!branch) return { ok: false, error: 'That is not a branch name.' }

  return withGitMutation(root, async () => {
    const format = await git(root, ['check-ref-format', '--branch', branch])
    if (format.code !== 0) return { ok: false, error: 'That is not a valid branch name.' }

    const result = await git(
      root,
      checkout ? ['switch', '-c', branch] : ['branch', branch],
      COMMIT_TIMEOUT_MS
    )
    if (result.code !== 0) {
      return { ok: false, error: cleanError(result.stderr) || 'Could not create the branch.' }
    }
    return { ok: true }
  })
}

/**
 * Add a worktree next to the repository.
 *
 * A worktree without its own branch would have to check out a branch that is
 * already checked out here, which git refuses; so the common case — create a
 * new branch for the worktree — is the default. An empty path means a sibling
 * folder named after the repository and the branch.
 */
export async function addWorktree(
  root: string,
  rawPath: string,
  rawBranch: string,
  create = true
): Promise<GitWorktreeResult> {
  if (!root) return { ok: false, error: 'No project is open.' }
  const branch = cleanBranch(rawBranch)
  if (!branch) return { ok: false, error: 'That is not a branch name.' }
  const format = await git(root, ['check-ref-format', '--branch', branch])
  if (format.code !== 0) return { ok: false, error: 'That is not a valid branch name.' }

  const parent = path.dirname(path.resolve(root))
  const suggested = `${path.basename(root)}-${branch.replace(/[^A-Za-z0-9._-]+/g, '-')}`
  const target = rawPath.trim()
    ? path.isAbsolute(rawPath.trim())
      ? path.resolve(rawPath.trim())
      : path.resolve(root, rawPath.trim())
    : path.join(parent, suggested)

  if (insideWorkTree(root, target)) {
    return { ok: false, error: 'The worktree has to be outside the project folder.' }
  }

  return withGitMutation(root, async () => {
    const args = ['worktree', 'add']
    if (create) args.push('-b', branch)
    args.push(target)
    if (!create) args.push(branch)

    const result = await git(root, args, COMMIT_TIMEOUT_MS)
    if (result.code !== 0) {
      return { ok: false, error: cleanError(result.stderr) || 'Could not add the worktree.' }
    }
    return { ok: true, path: target, branch }
  })
}

/**
 * Discard the working-tree changes of one tracked file.
 *
 * Restoring from HEAD also unstages the file, which is what "revert" means
 * here. A file that was never committed is left alone — deleting it is the
 * user's decision, not a diff button's.
 */
export async function revertFile(root: string, filePath: string): Promise<GitCommitResult> {
  if (!root) return { ok: false, error: 'No project is open.' }
  return withGitMutation(root, async () => {
    const dirs = await gitDirectoryFor(root)
    const knownHead = dirs ? await headCommitFromFiles(dirs) : undefined
    const [statusOut, head] = await Promise.all([
      gitLiteralPathspecs(root, ['status', '--porcelain=v1', '--untracked-files=all', '-z', '--', filePath]),
      knownHead ? Promise.resolve({ code: 0, stdout: knownHead, stderr: '' }) : git(root, ['rev-parse', '--verify', 'HEAD'])
    ])
    if (statusOut.code !== 0) {
      return {
        ok: false,
        error: isNotGitRepositoryError(statusOut.stderr)
          ? 'This folder is not a git repository.'
          : cleanError(statusOut.stderr) || 'Could not read git status.'
      }
    }
    const file = parsePorcelain(statusOut.stdout).find((entry) => entry.path === filePath)
    if (!file) return { ok: false, error: 'That file has no uncommitted changes.' }
    if (file.untracked) {
      return { ok: false, error: 'A new file is not reverted; delete it if you do not want it.' }
    }
    if (head.code !== 0) return { ok: false, error: 'The repository has no commit to go back to.' }

    const result = await gitLiteralPathspecs(root, ['checkout', 'HEAD', '--', filePath], COMMIT_TIMEOUT_MS)
    if (result.code !== 0) {
      return { ok: false, error: cleanError(result.stderr) || 'git checkout failed.' }
    }
    return { ok: true }
  }, 'index')
}

/** Push the current branch to its upstream remote, setting `-u origin HEAD` when no upstream is configured. */
export async function pushBranch(root: string): Promise<GitCommitResult> {
  if (!root) return { ok: false, error: 'No project is open.' }
  return withGitMutation(root, async () => {
    const upstream = await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
    const args = upstream.code === 0 && upstream.stdout.trim() ? ['push'] : ['push', '-u', 'origin', 'HEAD']
    const result = await git(root, args, COMMIT_TIMEOUT_MS)
    if (result.code !== 0) {
      return {
        ok: false,
        error: cleanError(result.stderr) || cleanError(result.stdout) || 'git push failed.'
      }
    }
    return { ok: true }
  })
}

/** Pull the latest changes from the upstream remote. */
export async function pullBranch(root: string): Promise<GitCommitResult> {
  if (!root) return { ok: false, error: 'No project is open.' }
  return withGitMutation(root, async () => {
    const result = await git(root, ['pull'], COMMIT_TIMEOUT_MS)
    if (result.code !== 0) {
      return {
        ok: false,
        error: cleanError(result.stderr) || cleanError(result.stdout) || 'git pull failed.'
      }
    }
    return { ok: true }
  })
}

/**
 * Parse `git status --porcelain=v1 -z`.
 *
 * A rename or copy carries the original path as a second NUL-delimited field,
 * so the parser has to step over it rather than treat it as another entry.
 */
function parsePorcelain(raw: string): GitFileStatus[] {
  if (!raw) return []
  const fields = raw.split('\0')
  const files: GitFileStatus[] = []
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]
    if (!field || field.length < 4) continue
    const indexStatus = field[0] ?? ' '
    const worktreeStatus = field[1] ?? ' '
    const filePath = field.slice(3)
    let oldPath: string | undefined
    if (indexStatus === 'R' || indexStatus === 'C' || worktreeStatus === 'R' || worktreeStatus === 'C') {
      oldPath = fields[index + 1]
      index += 1
    }
    const untracked = indexStatus === '?' && worktreeStatus === '?'
    files.push({
      path: filePath,
      oldPath,
      index: indexStatus,
      worktree: worktreeStatus,
      staged: !untracked && indexStatus !== ' ' && indexStatus !== '?',
      untracked
    })
  }
  return files
}

/** Parse `git diff --numstat -z` into per-path added/removed counts. */
async function lineCounts(root: string, args: string[]): Promise<Map<string, { added: number; removed: number }>> {
  const result = await git(root, args)
  const counts = new Map<string, { added: number; removed: number }>()
  if (result.code !== 0) return counts
  for (const file of parseNumstatZ(result.stdout)) {
    counts.set(file.path, { added: file.added, removed: file.removed })
  }
  return counts
}

function countUntrackedLines(buffer: Buffer): number {
  // LF is a single byte in UTF-8. A one-byte string lets indexOf scan it
  // without decoding multibyte text or allocating an array of every line.
  const bytes = buffer.toString('latin1')
  // Preserve the panel's one-line count for an empty file.
  let count = bytes.endsWith('\n') ? 0 : 1
  for (let at = bytes.indexOf('\n'); at >= 0; at = bytes.indexOf('\n', at + 1)) count += 1
  return count
}

/**
 * Count the lines of the untracked files.
 *
 * `git diff --numstat` ignores them, but the review panel wants to say how
 * much a new file brings in. Files are read with a ceiling so a stray binary
 * cannot stall the status call.
 */
async function countUntracked(root: string, files: GitFileStatus[]): Promise<void> {
  const pending: GitFileStatus[] = []
  for (const file of files) {
    if (file.untracked) pending.push(file)
    if (pending.length === MAX_UNTRACKED_STATS) break
  }
  await Promise.all(
    pending.map(async (file) => {
      try {
        const working = await readWorktreeFile(root, file.path, MAX_UNTRACKED_BYTES)
        if (!working) return
        if (working.size > MAX_UNTRACKED_BYTES) {
          file.added = 1
          file.removed = 0
          return
        }
        if (!working.buffer) return
        file.added = countUntrackedLines(working.buffer)
        file.removed = 0
      } catch {
        /* a binary or a file that vanished is simply shown without a count */
      }
    })
  )
}
