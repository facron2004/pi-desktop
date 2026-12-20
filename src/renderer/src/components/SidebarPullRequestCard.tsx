import { memo } from 'react'
import { ExternalLink } from 'lucide-react'
import type { GitPullRequest } from '@shared/types'
import { pullRequestRepoOf, pullRequestStateOf } from '../lib/pull-request'
import { PullRequestStateGlyph, pullRequestStateLabel } from './PullRequestChip'
import { useT } from '../lib/i18n'
import '../styles/sidebar-pull-request.css'

/** A thousands-separated count, the way the diff badge prints its numbers. */
function count(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/**
 * The pull request a conversation row's folder is working on, as a hover card.
 *
 * A glance, not a report: the title, then `state · owner/repo #N` with the
 * lines it adds and removes at the right — the state drawn by the same glyph
 * the row wears, beside its word. Everything deeper (the description, the
 * diffs) is one press away on the pull request's own page, which the meta line
 * opens. Nothing here reads beyond the reading the sidebar already asked for.
 */
export const SidebarPullRequestCard = memo(function SidebarPullRequestCard({
  pullRequest
}: {
  pullRequest: GitPullRequest
}) {
  const t = useT()
  const state = pullRequestStateOf(pullRequest)
  const stateLabel = pullRequestStateLabel(state, t)
  const repo = pullRequestRepoOf(pullRequest.url)
  const lines = pullRequest.additions !== undefined && pullRequest.deletions !== undefined

  return (
    <div className="sidebar-pr" data-state={state}>
      <div className="sidebar-pr__title">{pullRequest.title || pullRequest.headBranch}</div>

      {/* The meta line names the pull request the way its own page does —
          state, `owner/repo #N` — and carries the lines it changes on the
          right. A press anywhere on it opens the page. */}
      <div className="sidebar-pr__meta" data-state={state}>
        <button
          type="button"
          className="sidebar-pr__link"
          onClick={() => void window.pi.shell.openExternal(pullRequest.url)}
          title={t('Open on GitHub')}
        >
          <span className="sidebar-pr__state" data-state={state} aria-hidden="true">
            <PullRequestStateGlyph state={state} />
          </span>
          <span className="sidebar-pr__state-word">{stateLabel}</span>
          <span className="sidebar-pr__dot" aria-hidden="true">·</span>
          <span className="sidebar-pr__repo">
            {repo ? `${repo} ` : ''}#{pullRequest.number}
          </span>
          <ExternalLink
            size={11}
            strokeWidth={1.6}
            className="sidebar-pr__open-mark"
            aria-hidden="true"
          />
        </button>
        {lines ? (
          <span className="sidebar-pr__lines">
            <span className="sidebar-pr__add">+{count(pullRequest.additions ?? 0)}</span>
            <span className="sidebar-pr__del">−{count(pullRequest.deletions ?? 0)}</span>
          </span>
        ) : null}
      </div>
    </div>
  )
})
