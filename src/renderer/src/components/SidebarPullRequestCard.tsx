import { memo } from 'react'
import { ExternalLink } from 'lucide-react'
import { pullRequestRepoOf, pullRequestStateOf, type PullRequestView } from '../lib/pull-request'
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
 * The title sits above the same state glyph as the conversation row,
 * followed by the repository, number and line counts.
 */
export const SidebarPullRequestCard = memo(function SidebarPullRequestCard({
  pullRequest
}: {
  pullRequest: PullRequestView
}) {
  const t = useT()
  const state = pullRequestStateOf(pullRequest)
  const stateLabel = state && pullRequestStateLabel(state, t)
  const repo = pullRequestRepoOf(pullRequest.url)
  const lines = pullRequest.additions !== undefined && pullRequest.deletions !== undefined

  return (
    <div className="sidebar-pr" data-state={state}>
      {pullRequest.title || pullRequest.headBranch ? (
        <div className="sidebar-pr__title">{pullRequest.title || pullRequest.headBranch}</div>
      ) : null}

      <div className="sidebar-pr__meta">
        <button
          type="button"
          className="sidebar-pr__link"
          onClick={() => void window.pi.shell.openExternal(pullRequest.url)}
          title={t('Open on GitHub')}
        >
          {state ? (
            <span className="sidebar-pr__state" data-state={state} role="img" aria-label={stateLabel}>
              <PullRequestStateGlyph state={state} />
            </span>
          ) : null}
          {repo ? <span className="sidebar-pr__repo">{repo}</span> : null}
          <span className="sidebar-pr__number">#{pullRequest.number}</span>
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
