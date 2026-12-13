import { memo, useEffect, useRef } from 'react'
import { GitPullRequest } from 'lucide-react'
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
 * A fresh mount and a settled run both deserve a probe that may bypass the
 * reading's age: the agent may have just opened (or merged) the pull request
 * while this conversation was working. Coming back to the window always
 * probes, because that is when a merge made elsewhere has happened.
 */
export const PullRequestWatcher = memo(function PullRequestWatcher() {
  const streaming = useAppStore((state) => state.isStreaming)
  const workspacePath = useAppStore((state) => state.workspace?.path)
  const branch = useAppStore((state) => state.git?.branch)
  const isRepo = useAppStore((state) => state.git?.isRepo)
  const refreshPullRequest = useAppStore((state) => state.refreshPullRequest)
  const wasStreaming = useRef(true)

  useEffect(() => {
    const settled = wasStreaming.current && !streaming
    wasStreaming.current = streaming
    if (streaming) return
    void refreshPullRequest({ maxAgeMs: settled ? 0 : PULL_REQUEST_FRESH_MS })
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
