import { memo, useEffect, useMemo, useRef } from 'react'
import GitMergeIcon from '@primer/octicons-react/GitMergeIcon'
import GitPullRequestIcon from '@primer/octicons-react/GitPullRequestIcon'
import GitPullRequestClosedIcon from '@primer/octicons-react/GitPullRequestClosedIcon'
import GitPullRequestDraftIcon from '@primer/octicons-react/GitPullRequestDraftIcon'
import type { GitPullRequest as PullRequestInfo } from '@shared/types'
import { draftKeyOf, PULL_REQUEST_FRESH_MS, SESSION_PULL_REQUESTS_FRESH_MS, useAppStore } from '../store/useAppStore'
import {
  createdPullRequestViews,
  sessionPullRequestKey,
  pullRequestKeyOf,
  pullRequestStateOf,
  type PullRequestChipState
} from '../lib/pull-request'
import { useT } from '../lib/i18n'

/** Localized state for tooltips and accessible names. */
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
 * Shared by the sidebar and the active conversation's task panel.
 *
 * `revalidate` is bumped when a row's hover card opens: the pages are read
 * fresh if they have aged out, while a card opened inside the freshness window
 * joins the prefetch that already ran when the row mounted.
 */
export function useCreatedPullRequests(file: string, cwd?: string, revalidate = false) {
  const created = useAppStore((state) => state.createdPullRequests[file])
  const readings = useAppStore((state) => created?.length ? state.createdPullRequestReadings : undefined)
  const folderKey = cwd && created?.some((entry) => !entry.url) ? sessionPullRequestKey(cwd) : undefined
  const branch = useAppStore((state) => folderKey ? state.sessionPullRequests[folderKey] : undefined)
  const refresh = useAppStore((state) => state.refreshCreatedPullRequests)
  useEffect(() => {
    // Read every page the conversation opened, newest first so the row's own
    // mark and the top of the hover card fill before the rest. Asking only for
    // the newest left the first open of a multi-PR card showing one full row
    // and a stack of bare repository links until every page had been probed.
    const urls = created
      ? [...created].reverse().flatMap((entry) => entry.url ? [entry.url] : [])
      : []
    if (urls.length) void refresh(urls)
  }, [created, refresh, revalidate])
  return useMemo(() => created && readings
    ? createdPullRequestViews(created, readings, branch)
    : [], [created, readings, branch])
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
  size = 16,
  className
}: {
  state: PullRequestChipState
  size?: number
  className?: string
}) {
  const props = { size, className, 'aria-hidden': true } as const
  if (state === 'merged') return <GitMergeIcon {...props} />
  if (state === 'closed') return <GitPullRequestClosedIcon {...props} />
  if (state === 'draft') return <GitPullRequestDraftIcon {...props} />
  return <GitPullRequestIcon {...props} />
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
  const created = useAppStore((state) => state.createdPullRequests[draftKeyOf(state)])
  const refreshCreated = useAppStore((state) => state.refreshCreatedPullRequests)

  // Only the active conversation polls. Inactive rows refresh on mount.
  useEffect(() => {
    const urls = created?.flatMap((pr) => pr.url ? [pr.url] : []) ?? []
    if (!urls.length) return
    const refresh = () => {
      if (!document.hidden) void refreshCreated(urls)
    }
    refresh()
    window.addEventListener('focus', refresh)
    const timer = window.setInterval(refresh, SESSION_PULL_REQUESTS_FRESH_MS)
    return () => {
      window.removeEventListener('focus', refresh)
      window.clearInterval(timer)
    }
  }, [created, refreshCreated])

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
      // Within the freshness window, a focus reuses the reading: the launch
      // focuses the window moments after the chip mounted and asked, and a
      // forced read there was a second `git:pullRequest` for the same branch
      // (4 and 72 ms in the launch trace; 1.8 s with `gh` on a signed-out
      // machine). Past the window a focus still asks, which is what "a pull
      // request changed somewhere else" needs.
      void refreshPullRequest({ maxAgeMs: PULL_REQUEST_FRESH_MS })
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
      <PullRequestStateGlyph state={state} size={13} className="pr-chip__icon" />
    </button>
  )
})
