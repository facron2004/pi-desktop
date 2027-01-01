import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { gitDirectoryFor, type GitDirs } from './git'
import type {
  GitPullRequest,
  GitPullRequestReading,
  GitPullRequestUrlReading,
  GitSessionPullRequestReading
} from '@shared/types'

const run = promisify(execFile)

/** How long `gh pr view` may take before the probe is abandoned. */
export const GH_TIMEOUT_MS = 10_000
const GH_MAX_BUFFER = 1024 * 1024
const MAX_PULL_REQUEST_URL_CHARS = 2048

/** The query the chip is built from: what the branch's chip prints. */
export const GH_PR_ARGS = [
  'pr',
  'view',
  '--json',
  'number,title,state,isDraft,url,headRefName,baseRefName'
] as const

/**
 * The query the sidebar's cards are built from: the chip's fields plus the
 * lines the pull request changes, which the card prints beside the title.
 */
export const GH_PR_COUNT_ARGS = [
  'pr',
  'view',
  '--json',
  'number,title,state,isDraft,url,headRefName,baseRefName,additions,deletions'
] as const

const GH_PR_COUNT_FIELDS = 'number,title,state,isDraft,url,headRefName,baseRefName,additions,deletions'

/**
 * How the probe is started.
 *
 * The default is `gh` on PATH; a test can pass a fake runner to pin the argv,
 * the working directory and the environment without a GitHub account.
 */
export interface GhRunOptions {
  cwd: string
  timeout: number
  maxBuffer: number
  windowsHide: boolean
  env: NodeJS.ProcessEnv
}

export type GhRunner = (args: string[], options: GhRunOptions) => Promise<{ stdout: string }>

const defaultGhRunner: GhRunner = (args, options) => run('gh', args, options)

/**
 * One probe per repository branch at a time.
 *
 * The renderer keeps the reading and its age, so this is not a cache: it only
 * stops two callers that ask in the same moment (a remount racing the settle
 * that preceded it) from starting two `gh` processes for one answer.
 */
const inFlight = new Map<string, Promise<GitPullRequestReading>>()

/**
 * A probe that said "`gh` cannot answer here" is not repeated for a while.
 *
 * `gh` is a network client, and the common failure is not a missing
 * installation — it is an installed `gh` that is not signed in for this host, or
 * a machine that is offline. Both take **1.9 s** to say so here (measured), and
 * the app probes after every settled turn that wrote to the tree: one probe's
 * answer — "not signed in" — is still true a second later, and a turn should not
 * spend two seconds relearning it. A successful reading clears the hold, and the
 * hold expires on its own so a sign-in or a network coming back is noticed.
 *
 * The hold is keyed by the failure: `not-authenticated` and `gh-missing` are the
 * machine's state (one hold for every folder), `not-github` and a timeout are
 * about one checkout.
 */
const PROBE_HOLD_MS = 5 * 60_000
/** A timeout may be the network's mood; it is retried sooner than a state. */
const PROBE_TRANSIENT_HOLD_MS = 30_000

interface ProbeHold {
  until: number
  reason: 'gh-missing' | 'not-authenticated' | 'not-github' | 'error'
  error?: string
}

/**
 * The folder a hold is filed under.
 *
 * The machine's own state (no CLI, no sign-in) is one answer for every folder; a
 * checkout's state (not a GitHub repository, a timeout) is that folder's.
 */
function probeHoldKey(root: string, reason: ProbeHold['reason']): string {
  const folder = process.platform === 'win32' ? root.toLowerCase() : root
  return reason === 'gh-missing' || reason === 'not-authenticated' ? 'machine' : folder
}

/**
 * One set of holds per runner.
 *
 * The runner is the thing being remembered: a test's fake `gh` must not silence
 * the app's real one, and two tests must not see each other's failures.
 */
const holdsByRunner = new WeakMap<GhRunner, Map<string, ProbeHold>>()

function holdsFor(runGh: GhRunner): Map<string, ProbeHold> {
  let holds = holdsByRunner.get(runGh)
  if (!holds) {
    holds = new Map()
    holdsByRunner.set(runGh, holds)
  }
  return holds
}

function holdProbe(runGh: GhRunner, root: string, reason: ProbeHold['reason'], error?: string): void {
  holdsFor(runGh).set(probeHoldKey(root, reason), {
    until: Date.now() + (reason === 'error' ? PROBE_TRANSIENT_HOLD_MS : PROBE_HOLD_MS),
    reason,
    ...(error ? { error } : {})
  })
}

function heldProbe(runGh: GhRunner, root: string): GitPullRequestReading | undefined {
  const holds = holdsFor(runGh)
  const now = Date.now()
  for (const key of ['machine', process.platform === 'win32' ? root.toLowerCase() : root]) {
    const hold = holds.get(key)
    if (!hold) continue
    if (hold.until <= now) {
      holds.delete(key)
      continue
    }
    return { status: 'unavailable', reason: hold.reason, ...(hold.error ? { error: hold.error } : {}), readAt: now }
  }
  return undefined
}

/** A probe that answered: whatever it said about a failing CLI is no longer held. */
function releaseProbeHold(runGh: GhRunner, root: string): void {
  holdsFor(runGh).delete(process.platform === 'win32' ? root.toLowerCase() : root)
}

/** Drop every hold for a runner (a test), by default the app's own `gh`. */
export function resetPullRequestProbeHolds(runGh: GhRunner = defaultGhRunner): void {
  holdsFor(runGh).clear()
}

interface GhFailure {
  code?: unknown
  killed?: unknown
  stderr?: unknown
  stdout?: unknown
  message?: unknown
}

/**
 * The child's environment, with every spelling of `GH_REPO` removed.
 *
 * `GH_REPO` names a repository that is not necessarily the one this folder has
 * checked out, and the chip is about this folder's branch. Windows environment
 * keys are case-insensitive (`gh`'s Go runtime reads `gh_repo` too), so the
 * scrub compares names case-insensitively; the rest of the environment comes
 * through so a GitHub Enterprise host still resolves.
 */
export function ghEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(source)) {
    if (key.toUpperCase() === 'GH_REPO') continue
    env[key] = value
  }
  // A missing sign-in is an answer, not a prompt this process waits on.
  env.GH_PROMPT_DISABLED = '1'
  env.GH_NO_UPDATE_NOTIFIER = '1'
  env.NO_COLOR = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  return env
}

/**
 * Read the pull request GitHub has for the checked-out branch of `root`.
 *
 * `gh pr view` is the only client that knows a merged or closed branch's pull
 * request: git itself keeps neither. The probe runs in the workspace, so it
 * follows the branch and repository the conversation is actually working in.
 * Every failure is a reading rather than a rejection — a machine without the
 * CLI is not an app error, and no surface should show a toast for it.
 */
export interface PullRequestReadOptions {
  /** Ask for the lines the pull request changes as well (the card prints them). */
  counts?: boolean
}

export async function readPullRequest(
  root: string,
  branch = '',
  runGh: GhRunner = defaultGhRunner,
  options: PullRequestReadOptions = {}
): Promise<GitPullRequestReading> {
  if (!root) return { status: 'unavailable', reason: 'not-github', readAt: Date.now() }
  // The branch never reaches `gh` — it asks the checkout which branch is
  // current — it only keeps a probe for the branch that was left from being
  // handed to the branch that replaced it within the same repository. A counts
  // probe (`GH_PR_COUNT_ARGS`) is a strict superset of a lean probe, so a lean
  // caller can join an already in-flight counts probe instead of starting a
  // duplicate `gh` process for the same `(root, branch)`.
  const baseKey = `${process.platform === 'win32' ? root.toLowerCase() : root}\u0000${branch}`
  const countsKey = `${baseKey}\u0000c`
  const key = options.counts ? countsKey : `${baseKey}\u0000`
  const existing = inFlight.get(key) ?? (!options.counts ? inFlight.get(countsKey) : undefined)
  if (existing) return existing

  const task = probe(root, branch, runGh, options).finally(() => {
    if (inFlight.get(key) === task) inFlight.delete(key)
  })

  inFlight.set(key, task)
  return task
}

export type CheckoutPrPrecheck =
  | { eligible: true; dirs: GitDirs; branch?: string }
  | { eligible: false; status: 'unavailable'; reason: 'not-github' }
  | { eligible: false; status: 'none' }

/**
 * Rule out checkouts `gh pr view` cannot answer before starting a subprocess.
 *
 * On Windows even a fast local failure (`not a git repository`, `no git remotes
 * found`, detached HEAD) spends 400–850 ms starting `gh`. Checking `.git`,
 * `.git/HEAD` and `.git/config` directly answers in <0.3 ms with zero spawns
 * and zero stale negative caching (adding a remote or running `git init` is
 * seen immediately on the next call). `GIT_DIR` / `GIT_WORK_TREE` and config
 * `[include]` / `[includeIf]` directives always fall back to `gh`.
 */
export async function precheckCheckoutForPr(root: string): Promise<CheckoutPrPrecheck> {
  const dirs = await gitDirectoryFor(root)
  if (!dirs) return { eligible: false, status: 'unavailable', reason: 'not-github' }
  const [headRaw, configRaw] = await Promise.all([
    readFile(path.join(dirs.gitDir, 'HEAD'), 'utf8').catch(() => undefined),
    readFile(path.join(dirs.commonDir, 'config'), 'utf8').catch(() => undefined)
  ])
  let branch: string | undefined
  if (typeof headRaw === 'string') {
    const trimmed = headRaw.trim()
    const symbolic = /^ref:\s+refs\/heads\/(\S+)$/.exec(trimmed)
    if (symbolic) {
      branch = symbolic[1]
    } else if (/^[0-9a-f]{40,64}$/i.test(trimmed)) {
      // Detached HEAD has no current branch for `gh pr view` without arguments.
      return { eligible: false, status: 'none' }
    }
  }
  if (typeof configRaw === 'string') {
    const hasInclude = /^\s*\[include(?:if\b[^\]]*)?\]/im.test(configRaw)
    const hasWorktreeConfig = /^\s*worktreeConfig\s*=\s*true\b/im.test(configRaw)
    if (!hasInclude && !hasWorktreeConfig && !/^\s*\[remote\s+"/im.test(configRaw)) {
      return { eligible: false, status: 'unavailable', reason: 'not-github' }
    }
  }
  return { eligible: true, dirs, branch }
}

async function probe(
  root: string,
  branch: string,
  runGh: GhRunner,
  options: PullRequestReadOptions
): Promise<GitPullRequestReading> {
  // `execFile` reports a missing working directory as ENOENT too, which would
  // read as a missing CLI. The folder is the conversation's, so say which one
  // is gone instead of blaming `gh`.
  try {
    if (!(await stat(root)).isDirectory()) throw new Error('not a directory')
  } catch {
    return {
      status: 'unavailable',
      reason: 'error',
      error: 'The project folder is not available.',
      readAt: Date.now()
    }
  }
  const held = heldProbe(runGh, root)
  if (held) return held

  // Only bypass spawning `gh` when using the real CLI and standard `.git`
  // discovery; tests injecting a fake `runGh` still exercise runner behavior.
  if (
    runGh === defaultGhRunner &&
    !process.env.GIT_DIR &&
    !process.env.GIT_WORK_TREE &&
    !process.env.GIT_CONFIG_PARAMETERS &&
    !process.env.GIT_CONFIG_COUNT
  ) {
    const precheck = await precheckCheckoutForPr(root)
    if (!precheck.eligible) {
      return precheck.status === 'none'
        ? { status: 'none', readAt: Date.now() }
        : { status: 'unavailable', reason: precheck.reason, readAt: Date.now() }
    }
  }

  try {
    const { stdout } = await runGh(options.counts ? [...GH_PR_COUNT_ARGS] : [...GH_PR_ARGS], {
      cwd: root,
      timeout: GH_TIMEOUT_MS,
      maxBuffer: GH_MAX_BUFFER,
      windowsHide: true,
      env: ghEnvironment()
    })
    const pullRequest = parsePullRequestJson(stdout)
    if (!pullRequest) {
      holdProbe(runGh, root, 'error', 'The GitHub CLI answered something unexpected.')
      return {
        status: 'unavailable',
        reason: 'error',
        error: 'The GitHub CLI answered something unexpected.',
        readAt: Date.now()
      }
    }
    // The checkout can move between the renderer's git read and this probe.
    // A pull request for another head branch is not this branch's reading, and
    // neither is one that cannot be shown to belong to this branch at all;
    // the next refresh, with the branch the checkout now has, asks again.
    if (branch && pullRequest.headBranch !== branch) {
      return { status: 'none', readAt: Date.now() }
    }
    releaseProbeHold(runGh, root)
    return { status: 'found', pullRequest, readAt: Date.now() }
  } catch (error) {
    const failure = error as GhFailure
    const stderr = typeof failure?.stderr === 'string' ? failure.stderr : ''
    if (isNoPullRequestError(stderr)) {
      releaseProbeHold(runGh, root)
      return { status: 'none', readAt: Date.now() }
    }
    const classified = classifyPullRequestFailure(error)
    holdProbe(runGh, root, classified.reason, classified.error)
    return { status: 'unavailable', ...classified, readAt: Date.now() }
  }
}

/**
 * Parse `gh pr view --json number,title,state,isDraft,url,…`.
 *
 * Returns null for anything the chip would have to guess at: a missing number
 * or state, a URL that is not an http(s) page. The state is GitHub's own
 * `OPEN`/`CLOSED`/`MERGED`, folded to the words the client draws.
 */
export function parsePullRequestJson(raw: string): GitPullRequest | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object') return null
  const data = value as Record<string, unknown>
  const number = typeof data.number === 'number' && Number.isInteger(data.number) && data.number > 0
    ? data.number
    : null
  const title = typeof data.title === 'string' ? data.title.trim() : ''
  const url = typeof data.url === 'string' ? data.url.trim() : ''
  const rawState = typeof data.state === 'string' ? data.state.toUpperCase() : ''
  const state =
    rawState === 'OPEN' ? 'open' : rawState === 'MERGED' ? 'merged' : rawState === 'CLOSED' ? 'closed' : null
  if (!number || !state || !/^https?:\/\//i.test(url)) return null
  return {
    number,
    title: title.slice(0, 512),
    state,
    isDraft: data.isDraft === true,
    url,
    ...(typeof data.headRefName === 'string' && data.headRefName ? { headBranch: data.headRefName } : {}),
    ...(typeof data.baseRefName === 'string' && data.baseRefName ? { baseBranch: data.baseRefName } : {}),
    // The counts are only in the wider query; a lean answer leaves them out
    // rather than reporting a change of zero lines.
    ...(typeof data.additions === 'number' && data.additions >= 0 ? { additions: data.additions } : {}),
    ...(typeof data.deletions === 'number' && data.deletions >= 0 ? { deletions: data.deletions } : {})
  }
}

/** True when `gh` said the branch simply has no pull request. */
export function isNoPullRequestError(message: string): boolean {
  return /no pull requests? found for branch|no open pull requests?/i.test(message)
}

/**
 * Why the probe could not answer, in the four cases the client recognises.
 *
 * `error` keeps the CLI's own message for the one case that is neither the
 * machine's layout nor a missing sign-in; it never reaches the chip, which
 * stays quiet, but it makes a failed probe debuggable from a reading.
 */
export function classifyPullRequestFailure(error: unknown): {
  reason: 'gh-missing' | 'not-authenticated' | 'not-github' | 'error'
  error?: string
} {
  const failure = error as GhFailure | null
  if (failure?.code === 'ENOENT') return { reason: 'gh-missing' }
  const stderr = typeof failure?.stderr === 'string' ? failure.stderr : ''
  const stdout = typeof failure?.stdout === 'string' ? failure.stdout : ''
  const message = `${stderr}\n${stdout}`.trim()
  if (/gh auth login|not logged into any GitHub hosts|authentication failed|not authenticated/i.test(message)) {
    return { reason: 'not-authenticated' }
  }
  if (
    /not a git repository|none of the defined remotes is a GitHub remote|no git remotes found|could not determine (?:the )?base repo/i.test(
      message
    )
  ) {
    return { reason: 'not-github' }
  }
  if (failure?.killed === true || failure?.code === 'ETIMEDOUT') {
    return { reason: 'error', error: 'The GitHub CLI timed out while reading the pull request.' }
  }
  const detail = cleanCliError(message) || (typeof failure?.message === 'string' ? failure.message.trim() : '')
  return { reason: 'error', ...(detail ? { error: detail.slice(0, 300) } : {}) }
}

/** Trim the noise `gh` puts around a diagnostic: its prefix and empty lines. */
function cleanCliError(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trim().replace(/^gh:\s*/i, ''))
    .filter(Boolean)
    .slice(0, 3)
    .join(' ')
}

/* ------------------------------------------------------------------ *
 * The sidebar: which pull request each conversation's folder is working on
 * ------------------------------------------------------------------ */

/** How many distinct folders one sidebar read probes at a time. */
const SESSION_READ_CONCURRENCY = 3
/** A sidebar may hold thousands of rows; only the mounted page is read. */
export const MAX_SESSION_PR_CWDS = 48

type BranchRunner = (args: string[], options: GhRunOptions) => Promise<{ stdout: string }>

const defaultBranchRunner: BranchRunner = (args, options) => run('git', args, options)

/** The branch `root` has checked out, or undefined for a detached or missing one. */
async function currentBranchOf(
  root: string,
  runGit: BranchRunner = defaultBranchRunner
): Promise<string | undefined> {
  try {
    const { stdout } = await runGit(['branch', '--show-current'], {
      cwd: root,
      timeout: GH_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      windowsHide: true,
      env: ghEnvironment()
    })
    const branch = stdout.trim()
    return branch || undefined
  } catch {
    return undefined
  }
}

/**
 * The branch a checkout has, read from `.git/HEAD` instead of a process.
 *
 * `git branch --show-current` is 150–200 ms of process start on this machine,
 * and the answer is one line of a file the app already knows how to find: HEAD
 * is `ref: refs/heads/<name>` for a branch and a commit id for a detached one.
 * A linked worktree stores its own HEAD beside its `.git` file, which is why the
 * pointer is resolved first. Anything this walk cannot describe answers
 * `undefined`, the same answer a failing process gives.
 */
async function branchFromCheckout(root: string): Promise<{ isRepo: boolean; branch?: string }> {
  try {
    const dirs = await gitDirectoryFor(root)
    if (!dirs) return { isRepo: false }
    const head = (await readFile(path.join(dirs.gitDir, 'HEAD'), 'utf8')).trim()
    return { isRepo: true, branch: /^ref:\s+refs\/heads\/(\S+)$/.exec(head)?.[1] }
  } catch {
    return { isRepo: false }
  }
}

const sessionInFlight = new Map<string, Promise<GitSessionPullRequestReading>>()

/**
 * The pull request the folder of each conversation in `cwds` is working on.
 *
 * The sidebar's rows belong to conversations in many folders, and a row's
 * branch is its own folder's checkout, not the project on screen. Each folder
 * is probed once — a project with twelve conversations in one folder is one
 * `git branch` and one `gh pr view`, shared by all twelve rows. A probe that
 * fails is that folder's reading, never a thrown error.
 */
export async function readSessionPullRequests(
  cwds: readonly string[],
  runGh: GhRunner = defaultGhRunner,
  runGit: BranchRunner = defaultBranchRunner
): Promise<GitSessionPullRequestReading[]> {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const raw of cwds) {
    if (typeof raw !== 'string') continue
    const cwd = raw.trim()
    if (!cwd) continue
    const key = process.platform === 'win32' ? cwd.toLowerCase() : cwd
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(cwd)
    if (unique.length >= MAX_SESSION_PR_CWDS) break
  }

  const results: GitSessionPullRequestReading[] = []
  for (let start = 0; start < unique.length; start += SESSION_READ_CONCURRENCY) {
    const batch = unique.slice(start, start + SESSION_READ_CONCURRENCY)
    const answered = await Promise.all(
      batch.map((cwd) => readOneSessionPullRequest(cwd, runGh, runGit))
    )
    results.push(...answered)
  }
  return results
}

function readOneSessionPullRequest(
  cwd: string,
  runGh: GhRunner,
  runGit: BranchRunner
): Promise<GitSessionPullRequestReading> {
  const key = process.platform === 'win32' ? cwd.toLowerCase() : cwd
  const existing = sessionInFlight.get(key)
  if (existing) return existing
  const task = (async (): Promise<GitSessionPullRequestReading> => {
    // The app reads the branch from the checkout's own HEAD (no process); a
    // caller that handed in its own runner (a test) gets that runner.
    const checkout = runGit === defaultBranchRunner
      ? await branchFromCheckout(cwd)
      : { isRepo: true, branch: await currentBranchOf(cwd, runGit) }
    const branch = checkout.branch
    // When using the real CLI on a non-git folder or detached HEAD, skip
    // spawning `gh` altogether.
    if (
      runGit === defaultBranchRunner &&
      runGh === defaultGhRunner &&
      !process.env.GIT_DIR &&
      !process.env.GIT_WORK_TREE &&
      !branch
    ) {
      return checkout.isRepo
        ? { cwd, status: 'none' as const }
        : { cwd, status: 'unavailable' as const, reason: 'not-github' as const }
    }
    // The row's card prints the lines changed, so this read asks for them.
    const reading = await readPullRequest(cwd, branch ?? '', runGh, { counts: true })
    return {
      cwd,
      ...(branch ? { branch } : {}),
      ...(reading.status === 'found' && reading.pullRequest
        ? { status: 'found' as const, pullRequest: reading.pullRequest }
        : { status: reading.status }),
      ...(reading.reason ? { reason: reading.reason } : {}),
      ...(reading.error ? { error: reading.error } : {})
    }
  })().finally(() => {
    if (sessionInFlight.get(key) === task) sessionInFlight.delete(key)
  })
  sessionInFlight.set(key, task)
  return task
}

/** How many pull request pages one sidebar read may ask about. */
export const MAX_SESSION_PR_URLS = 48

const urlInFlight = new Map<string, Promise<GitPullRequestReading>>()

/** A pull request page `gh` can resolve from any folder, or undefined. */
function pullRequestPage(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const url = raw.trim()
  if (!url || url.length > MAX_PULL_REQUEST_URL_CHARS) return undefined
  if (!/^https?:\/\/[^\s"'<>]+\/pull\/\d+\b/i.test(url)) return undefined
  return url
}

/** How many pull request pages one sidebar read asks about at once. */
const URL_READ_CONCURRENCY = 6

function normalizedUrlKey(url: string): string {
  return process.platform === 'win32' ? url.toLowerCase() : url
}

/** Authentication is per host; a page-specific failure must not hold its neighbours. */
function urlProbeHostKey(url: string): string {
  try {
    return `url-host:${new URL(url).hostname.toLowerCase()}`
  } catch {
    return `url-host:${url.toLowerCase()}`
  }
}

function urlProbeHoldKey(url: string, reason: ProbeHold['reason']): string {
  if (reason === 'gh-missing') return 'machine'
  if (reason === 'not-authenticated') return urlProbeHostKey(url)
  return `url:${normalizedUrlKey(url)}`
}

function holdUrlProbe(
  runGh: GhRunner,
  url: string,
  reason: ProbeHold['reason'],
  error?: string
): void {
  // Only `gh-missing` is machine-wide and missing sign-in is host-wide. A bad
  // page, a timeout or an unreadable answer holds that one URL: one failing
  // pull request must never blank the header of every other one on GitHub.
  holdsFor(runGh).set(urlProbeHoldKey(url, reason), {
    until: Date.now() + (reason === 'error' ? PROBE_TRANSIENT_HOLD_MS : PROBE_HOLD_MS),
    reason,
    ...(error ? { error } : {})
  })
}

function heldUrlProbe(runGh: GhRunner, url: string): GitPullRequestReading | undefined {
  const holds = holdsFor(runGh)
  const now = Date.now()
  for (const key of ['machine', urlProbeHostKey(url), `url:${normalizedUrlKey(url)}`]) {
    const hold = holds.get(key)
    if (!hold) continue
    if (hold.until <= now) {
      holds.delete(key)
      continue
    }
    if (key === 'machine' && hold.reason !== 'gh-missing') continue
    return {
      status: 'unavailable',
      reason: hold.reason,
      ...(hold.error ? { error: hold.error } : {}),
      readAt: now
    }
  }
  return undefined
}

function releaseUrlProbeHold(runGh: GhRunner, url: string): void {
  const holds = holdsFor(runGh)
  holds.delete(urlProbeHostKey(url))
  holds.delete(`url:${normalizedUrlKey(url)}`)
  if (holds.get('machine')?.reason === 'gh-missing') holds.delete('machine')
}

function readOnePullRequestUrl(
  url: string,
  cwd: string,
  runGh: GhRunner
): Promise<GitPullRequestReading> {
  const key = process.platform === 'win32' ? url.toLowerCase() : url
  const existing = urlInFlight.get(key)
  if (existing) return existing
  const task = (async (): Promise<GitPullRequestReading> => {
    const held = heldUrlProbe(runGh, url)
    if (held) return held
    try {
      const { stdout } = await runGh(['pr', 'view', url, '--json', GH_PR_COUNT_FIELDS], {
        cwd,
        timeout: GH_TIMEOUT_MS,
        maxBuffer: GH_MAX_BUFFER,
        windowsHide: true,
        env: ghEnvironment()
      })
      const pullRequest = parsePullRequestJson(stdout)
      if (!pullRequest) {
        holdUrlProbe(runGh, url, 'error', 'The GitHub CLI answered something unexpected.')
        return {
          status: 'unavailable',
          reason: 'error',
          error: 'The GitHub CLI answered something unexpected.',
          readAt: Date.now()
        }
      }
      releaseUrlProbeHold(runGh, url)
      return { status: 'found', pullRequest, readAt: Date.now() }
    } catch (error) {
      const failure = error as GhFailure
      const stderr = typeof failure?.stderr === 'string' ? failure.stderr : ''
      if (isNoPullRequestError(stderr)) {
        releaseUrlProbeHold(runGh, url)
        return { status: 'none', readAt: Date.now() }
      }
      const classified = classifyPullRequestFailure(error)
      holdUrlProbe(runGh, url, classified.reason, classified.error)
      return { status: 'unavailable', ...classified, readAt: Date.now() }
    }
  })().finally(() => {
    if (urlInFlight.get(key) === task) urlInFlight.delete(key)
  })
  urlInFlight.set(key, task)
  return task
}

/**
 * Read pull requests by their own pages.
 *
 * A conversation can open a pull request in a repository other than the folder
 * it runs in — the run `cd`s into a sibling checkout, or names another repo
 * with `--repo` — so the row cannot ask its own folder's branch. The page the
 * create printed names the pull request and the host, and `gh` resolves it
 * from any working directory. `cwd` only has to exist; it is not the repo.
 */
export async function readPullRequestsByUrl(
  urls: readonly string[],
  cwd: string,
  runGh: GhRunner = defaultGhRunner
): Promise<GitPullRequestUrlReading[]> {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const raw of urls) {
    const url = pullRequestPage(raw)
    if (!url) continue
    const key = process.platform === 'win32' ? url.toLowerCase() : url
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(url)
    if (unique.length >= MAX_SESSION_PR_URLS) break
  }

  const results: GitPullRequestUrlReading[] = []
  for (let start = 0; start < unique.length; start += URL_READ_CONCURRENCY) {
    const batch = unique.slice(start, start + URL_READ_CONCURRENCY)
    results.push(
      ...(await Promise.all(
        batch.map(async (url) => ({
          url,
          reading: await readOnePullRequestUrl(url, cwd, runGh)
        }))
      ))
    )
  }
  return results
}
