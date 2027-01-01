import { memo, useContext, type KeyboardEvent } from 'react'
import { ContextReveal, useRevealDisclosure } from './conversation/ContextReveal'
import { ToolCard } from './ToolCard'
import { Ban, ChevronRight, CircleAlert } from 'lucide-react'
import type { ToolItem } from '../lib/thread'
import { matchesToolGroup } from '../lib/tool-search'
import { rowIndexAfterKey } from '../lib/row-nav'
import { toneIconOf } from '../lib/tool-icons'
import { useSearchQuery } from '../lib/search-context'
import { readProcessOpen, writeProcessOpen } from '../lib/view-state'
import { useConversationValue } from '../hooks/useConversationValue'
import { useDelayedUnmount } from '../hooks/useDelayedUnmount'
import { activityHeadline } from './ToolGroup'
import { useT } from '../lib/i18n'
import { useThreadEnv } from './conversation/ThreadEnvContext'

/** Move between the disclosure and its own tool rows without opening anything. */
function moveProcessFocus(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
  const key = event.key
  if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return
  const target = event.target
  if (!(target instanceof HTMLElement)) return
  const root = event.currentTarget
  // React portals and nested tool results bubble here too; only direct rows
  // belong to this group.
  const rows: HTMLButtonElement[] = []
  for (const child of Array.from(root.children)) {
    if (child.matches('.process__head')) {
      rows.push(child as HTMLButtonElement)
    } else if (child.matches('.process__body') && !child.hasAttribute('data-closing')) {
      for (const tool of Array.from(child.children)) addTool(tool, rows)
    } else {
      addTool(child, rows)
    }
  }
  const available = rows.filter(row => !row.disabled && !row.closest('[hidden], [inert]'))
  let index = available.indexOf(target as HTMLButtonElement)
  if (index < 0) {
    // The file name beside a tool is part of the same row.
    const line = target.parentElement
    if (!target.matches('.tool-link__target') || !line?.matches('.tool-link')) return
    const toggle = line.querySelector<HTMLButtonElement>(':scope > .tool-link__toggle')
    if (!toggle) return
    index = available.indexOf(toggle)
  }
  const next = rowIndexAfterKey(key, index, available.length)
  if (next === undefined) return
  event.preventDefault()
  available[next]?.focus()
}

function addTool(element: Element, rows: HTMLButtonElement[]): void {
  const toggle = element.matches('.tool--link')
    ? element.querySelector<HTMLButtonElement>(':scope > .tool-link > .tool-link__toggle')
    : null
  if (toggle) rows.push(toggle)
}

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
      <div className={live ? 'process process--live' : 'process'} data-status={activity.status} onKeyDown={moveProcessFocus}>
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
      onKeyDown={moveProcessFocus}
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
