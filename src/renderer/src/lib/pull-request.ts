import type { GitPullRequest } from '@shared/types'

/** The state the chip prints: a draft is open on GitHub, but it is not ready. */
export type PullRequestChipState = GitPullRequest['state'] | 'draft'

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
