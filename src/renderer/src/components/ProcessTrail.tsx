import { memo, useContext } from 'react'
import { ContextReveal, useRevealDisclosure } from './conversation/ContextReveal'
import { ToolCard } from './ToolCard'
import { Ban, ChevronRight, CircleAlert } from 'lucide-react'
import type { ToolItem } from '../lib/thread'
import { matchesToolGroup } from '../lib/tool-search'
import { toneIconOf } from '../lib/tool-icons'
import { useSearchQuery } from '../lib/search-context'
import { readProcessOpen, writeProcessOpen } from '../lib/view-state'
import { useConversationValue } from '../hooks/useConversationValue'
import { useDelayedUnmount } from '../hooks/useDelayedUnmount'
import { activityHeadline } from './ToolGroup'
import { useT } from '../lib/i18n'
import { useThreadEnv } from './conversation/ThreadEnvContext'

/** A consecutive group of tool calls with one disclosure in the reading column. */
export const ProcessTrail = memo(function ProcessTrail({
  tools,
  live
}: {
  tools: ToolItem[]
  live: boolean
}) {
  const t = useT()
  const { workspacePath, threadKey, autoFoldProcess: autoFold, toolCallSummary: gatherCalls } = useThreadEnv()
  const query = useSearchQuery().trim().toLowerCase()
  const activity = activityHeadline(tools, t)
  const processId = tools[0]?.id ?? ''
  const [manualOpen, setManualOpen] = useConversationValue(
    `${threadKey}\0${processId}`,
    () => readProcessOpen(threadKey, processId)
  )

  const jump = useContext(ContextReveal)
  const reveal = jump?.kind === 'tool' && tools.some(tool => tool.id === jump.key)
  useRevealDisclosure(reveal, setManualOpen, threadKey, processId, 'process')
  const busy = live && activity.busy
  // Collapsed groups only need the headline. Build the rows on disclosure.
  const rows = () => tools.map(tool => <ToolCard key={tool.id} item={tool} presentation="link" />)
  // A completed group can fold as soon as its calls finish, even if the
  // agent is still writing the rest of the turn.
  const earlyFold = tools.length === 0 || (busy && !gatherCalls)
  // The fold's own hook runs above its early return, so the search match —
  // a scan of every call's texts — stays unpaid by that branch.
  const searchMatch = earlyFold ? false : matchesToolGroup(tools, query, workspacePath, true)
  const open = reveal || searchMatch || (manualOpen ?? (!busy && !autoFold))
  // The rows stay mounted one exit beat after the fold closes (see
  // `useDelayedUnmount`), so the body fades out instead of vanishing.
  const bodyMounted = useDelayedUnmount(open)
  if (earlyFold) {
    return (
      <div className={live ? 'process process--live' : 'process'} data-status={activity.status}>
        {rows()}
      </div>
    )
  }
  const toggleOpen = () => {
    const next = !open
    setManualOpen(next)
    writeProcessOpen(threadKey, processId, next)
  }
  const status = busy && activity.status === 'proposed' ? 'running' : activity.status
  // The head wears the glyph of the work the batch is mostly made of: a pen
  // for edits, a prompt for commands, a page for reads, a magnifier for
  // searches — the group is findable by shape before its label is read.
  const Icon =
    status === 'error'
      ? CircleAlert
      : status === 'aborted'
        ? Ban
        : toneIconOf(activity.tone)
  const label = status !== activity.status ? t('Working…') : activity.label
  const stateLabel = status === 'aborted' ? t('Stopped') : status === 'proposed' ? t('Not run') : ''

  return (
    <div
      className="process"
      data-open={open}
      data-status={status}
      data-live={busy || undefined}
    >
      <button
        type="button"
        className="process__head"
        aria-expanded={open}
        onClick={toggleOpen}
      >
        {/* The icon sits in its own span so the slot owns the size and the
            running row's accent ink, instead of the <svg> carrying both. */}
        <span className="process__icon" aria-hidden="true">
          <Icon size={14} />
        </span>
        <span className="process__label">{label}{stateLabel ? ` · ${stateLabel}` : ''}</span>
        {activity.failedCount > 0 ? (
          <span className="process__failure">
            {t(`${activity.failedCount} ${activity.failedCount === 1 ? 'failed call' : 'failed calls'}`)}
          </span>
        ) : null}
        <ChevronRight size={13} className="caret" data-open={open} aria-hidden="true" />
      </button>
      {bodyMounted ? (
        <div className="process__body" data-closing={!open || undefined}>
          {rows()}
        </div>
      ) : null}
    </div>
  )
})
