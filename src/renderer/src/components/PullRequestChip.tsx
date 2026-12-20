import { memo, useEffect, useRef } from 'react'
import {
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft
} from 'lucide-react'
import type { GitPullRequest as PullRequestInfo } from '@shared/types'
import { PULL_REQUEST_FRESH_MS, useAppStore } from '../store/useAppStore'
import {
  pullRequestKeyOf,
  pullRequestStateOf,
  type PullRequestChipState
} from '../lib/pull-request'
import { useT } from '../lib/i18n'

/** The word a state is printed as, translated. */
export function pullRequestStateLabel(
  state: PullRequestChipState,
  t: (text: string) => string
): string {
  return state === 'draft'
    ? t('draft')
    : state === 'merged'
      ? t('merged')
      : state === 'closed'
        ? t('closed')
        : t('open')
}

/**
 * The one drawing of a pull request's state.
 *
 * The sidebar row and its hover card both wear it, so a pull request reads the
 * same in the column and in the card: open is the pull request glyph, merged
 * the merge arrow, closed the closed glyph, draft the draft glyph. The caller
 * supplies the ink (`data-state` on the wrapping element) and the size.
 */
export function PullRequestStateGlyph({
  state,
  size = 13
}: {
  state: PullRequestChipState
  size?: number
}) {
  const props = { size, strokeWidth: 1.8, 'aria-hidden': true } as const
  if (state === 'merged') return <GitMerge {...props} />
  if (state === 'closed') return <GitPullRequestClosed {...props} />
  if (state === 'draft') return <GitPullRequestDraft {...props} />
  return <GitPullRequest {...props} />
}

/**
 * The pull request the surfaces on screen may paint, or undefined.
 *
 * A reading belongs to one workspace branch. The component compares the key
 * itself so a reading from the branch just left is never painted beside the
 * new branch's name while the next probe is in flight.
 */
export function useVisiblePullRequest(): PullRequestInfo | undefined {
  const git = useAppStore((state) => state.git)
  const workspace = useAppStore((state) => state.workspace)
  const reading = useAppStore((state) => state.pullRequest)
  const readingKey = useAppStore((state) => state.pullRequestKey)
  const pullRequest = reading?.status === 'found' ? reading.pullRequest : undefined
  if (
    !git?.isRepo ||
    !pullRequest ||
    readingKey !== pullRequestKeyOf(workspace?.path, git.branch)
  ) {
    return undefined
  }
  return pullRequest
}

/**
 * Keeps the branch's pull-request reading fresh, and draws nothing itself.
 *
 * The surfaces that paint it are not always mounted — the composer's branch
 * row exists only while a chat is empty, and the task rail can be folded — so
 * the refresh lives in one watcher the composer keeps mounted, and the chip
 * and the rail row are projections of the store.
 *
 * A fresh mount may bypass the reading's age: the agent may have just opened
 * (or merged) the pull request while this conversation was working. Every
 * later question — a project or branch change, a settled run — is asked within
 * the freshness window, so a probe the store already started for the same
 * branch is joined rather than followed by a second one. Coming back to the
 * window always probes, because that is when a merge made elsewhere has
 * happened.
 */
export const PullRequestWatcher = memo(function PullRequestWatcher() {
  const streaming = useAppStore((state) => state.isStreaming)
  const workspacePath = useAppStore((state) => state.workspace?.path)
  const branch = useAppStore((state) => state.git?.branch)
  const isRepo = useAppStore((state) => state.git?.isRepo)
  const refreshPullRequest = useAppStore((state) => state.refreshPullRequest)
  // What the last effect run saw. The effect used to return while a run was
  // live, which skipped the mount and branch probes for the rest of the run.
  const previous = useRef<{
    workspacePath?: string
    branch?: string
    isRepo?: boolean
    streaming: boolean
  } | null>(null)

  useEffect(() => {
    const before = previous.current
    previous.current = { workspacePath, branch, isRepo, streaming }
    if (before === null) {
      void refreshPullRequest({ maxAgeMs: 0 })
      return
    }
    // The folder or branch changed, so the store's reading has a different key
    // (or none), and the freshness window still probes.
    if (before.workspacePath !== workspacePath || before.branch !== branch || before.isRepo !== isRepo) {
      void refreshPullRequest({ maxAgeMs: PULL_REQUEST_FRESH_MS })
      return
    }
    // A run that settles asks within the freshness window: the store's
    // touched-tree hook owns the forced read for the turn that changed the
    // tree, and this call joins it instead of queueing a second probe behind
    // it. A run that starts has nothing new to ask.
    if (before.streaming && !streaming) {
      void refreshPullRequest({ maxAgeMs: PULL_REQUEST_FRESH_MS })
    }
  }, [workspacePath, branch, isRepo, streaming, refreshPullRequest])

  useEffect(() => {
    const onFocus = (): void => {
      void refreshPullRequest({ maxAgeMs: 0 })
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshPullRequest])

  return null
})

/**
 * The pull request beside the branch of a new chat.
 *
 * An active conversation has no project or branch row in the composer, so its
 * pull request is the Environment info row in the task rail instead. This chip
 * is the same reading in the surface that still shows the branch.
 */
export const PullRequestChip = memo(function PullRequestChip() {
  const t = useT()
  const pullRequest = useVisiblePullRequest()
  if (!pullRequest) return null

  const state = pullRequestStateOf(pullRequest)
  const stateLabel = pullRequestStateLabel(state, t)
  const description = `${t('Pull request')} #${pullRequest.number} · ${stateLabel}${
    pullRequest.title ? ` · ${pullRequest.title}` : ''
  }`

  return (
    <button
      type="button"
      className="session-bar__item pr-chip"
      data-state={state}
      aria-label={description}
      title={description}
      onClick={() => {
        void window.pi.shell.openExternal(pullRequest.url)
      }}
    >
      <GitPullRequest size={13} strokeWidth={1.8} className="pr-chip__icon" aria-hidden="true" />
      <span className="pr-chip__number">#{pullRequest.number}</span>
      <span className="pr-chip__state">{stateLabel}</span>
    </button>
  )
})
