import type { GitPullRequest } from '@shared/types'
import { normalisePathKey } from './path'

/** The state the chip prints: a draft is open on GitHub, but it is not ready. */
export type PullRequestChipState = GitPullRequest['state'] | 'draft'

/**
 * The key one conversation folder's pull-request reading is kept under.
 *
 * Every row of a project shares the folder, so the sidebar asks once per
 * folder rather than once per conversation; this is the identity of that ask.
 */
export function sessionPullRequestKey(cwd: string): string {
  return normalisePathKey(cwd)
}

/**
 * The `owner/repo` a pull request's page names, or undefined.
 *
 * `gh pr view` answers a URL (`https://github.com/owner/repo/pull/7`, and the
 * same path on a GitHub Enterprise host), and that is the only place the
 * repository's name reaches the card. Anything else — a URL that is not a pull
 * request's page — is left out rather than guessed at.
 */
export function pullRequestRepoOf(url: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
  const match = /^\/([^/]+)\/([^/]+)\/pull\/\d+\/?$/.exec(parsed.pathname)
  return match ? `${match[1]}/${match[2]}` : undefined
}

/**
 * A pull-request reading describes one workspace's branch, not the app.
 *
 * The store keeps one reading because one branch is on screen at a time; this
 * key is what keeps a reading from one branch from being painted beside
 * another's chip while the next probe is in flight.
 */
export function pullRequestKeyOf(workspacePath: string | undefined, branch: string | undefined): string {
  return `${workspacePath ?? ''}\u0000${branch ?? ''}`
}

/**
 * The state the chip prints.
 *
 * A draft pull request is `OPEN` on GitHub, but "open" is the wrong reading
 * for one still being written: it is a draft until it is closed, and a closed
 * draft reads as closed.
 */
export function pullRequestStateOf(
  pullRequest: Pick<GitPullRequest, 'state' | 'isDraft'>
): PullRequestChipState {
  return pullRequest.state === 'open' && pullRequest.isDraft ? 'draft' : pullRequest.state
}
