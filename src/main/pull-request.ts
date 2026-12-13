import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { promisify } from 'node:util'
import type { GitPullRequest, GitPullRequestReading } from '@shared/types'

const run = promisify(execFile)

/** How long `gh pr view` may take before the probe is abandoned. */
export const GH_TIMEOUT_MS = 10_000
const GH_MAX_BUFFER = 1024 * 1024

/** The one query the chip is built from. Exported so a test can pin it. */
export const GH_PR_ARGS = [
  'pr',
  'view',
  '--json',
  'number,title,state,isDraft,url,headRefName,baseRefName'
] as const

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
export async function readPullRequest(
  root: string,
  branch = '',
  runGh: GhRunner = defaultGhRunner
): Promise<GitPullRequestReading> {
  if (!root) return { status: 'unavailable', reason: 'not-github', readAt: Date.now() }
  // The branch never reaches `gh` — it asks the checkout which branch is
  // current — it only keeps a probe for the branch that was left from being
  // handed to the branch that replaced it within the same repository.
  const key = `${process.platform === 'win32' ? root.toLowerCase() : root}\u0000${branch}`
  const existing = inFlight.get(key)
  if (existing) return existing

  const task = probe(root, branch, runGh).finally(() => {
    if (inFlight.get(key) === task) inFlight.delete(key)
  })

  inFlight.set(key, task)
  return task
}

async function probe(
  root: string,
  branch: string,
  runGh: GhRunner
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

  try {
    const { stdout } = await runGh([...GH_PR_ARGS], {
      cwd: root,
      timeout: GH_TIMEOUT_MS,
      maxBuffer: GH_MAX_BUFFER,
      windowsHide: true,
      env: ghEnvironment()
    })
    const pullRequest = parsePullRequestJson(stdout)
    if (!pullRequest) {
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
    return { status: 'found', pullRequest, readAt: Date.now() }
  } catch (error) {
    const failure = error as GhFailure
    const stderr = typeof failure?.stderr === 'string' ? failure.stderr : ''
    if (isNoPullRequestError(stderr)) return { status: 'none', readAt: Date.now() }
    return { status: 'unavailable', ...classifyPullRequestFailure(error), readAt: Date.now() }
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
    ...(typeof data.baseRefName === 'string' && data.baseRefName ? { baseBranch: data.baseRefName } : {})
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
