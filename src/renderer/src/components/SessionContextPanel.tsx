import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDownWideNarrow, RefreshCw, Search, X } from 'lucide-react'
import type { ContextAnchor, ContextBreakdown, ContextEntry, SessionContextSnapshot } from '@shared/types'
import { categoryLabels, matchesContextFilter, type ContextFilter } from '../lib/context-stats'
import { contextRole, contextRoleCounts, type ContextRole } from '../lib/context-overview'
import { useAppStore } from '../store/useAppStore'
import { useSessionMetaSlice } from '../lib/conversation-scope'
import { useT } from '../lib/i18n'
import { formatNumber } from '../lib/intl'
import { ContextPanel } from './ContextPanel'
import { ContextOverview } from './ContextOverview'
import { ContextStatistics } from './ContextStatistics'
import { ContextUsageSummary } from './ContextUsage'
import { ContextNavigate, ContextRowButton } from './ContextRowButton'
import { CONTEXT_JUMP_EVENT, type ContextJumpRequest } from '../lib/context-jump'
import '../styles/session-context.css'

const pageSize = 40

const roleLabels: Record<ContextRole, string> = {
  user: 'User',
  assistant: 'Assistant',
  tool: 'Tool',
  other: 'Other'
}

/** The chips above the entry list, in reading order; empty roles stay out. */
const roleOrder: ContextRole[] = ['user', 'assistant', 'tool', 'other']

function ContextRow({ entry, label, hit }: { entry: ContextEntry; label: string; hit: number }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const role = contextRole(entry.category)
  const start = Math.max(0, hit - 24)
  const preview = entry.text.slice(start, start + 160).trim()
  // A message row reads as the reference log does: the role, then the words.
  // Only a named entry (a rule file, a tool call) spends a second line on its
  // name, with the text under it.
  const showsPreview = !open && preview
  return (
    <div className="context-row" data-role={role}>
      <ContextRowButton anchor={entry.anchor} open={open} toggle={() => setOpen(!open)}>
        <span className="context-row__label">
          <strong>
            <span className="context-row__role" data-role={role}>
              {t(roleLabels[role])}
            </span>
            {label || (showsPreview ? `${start > 0 ? '…' : ''}${preview}` : '')}
          </strong>
          {label && showsPreview ? <span>{start > 0 ? '…' : ''}{preview}</span> : null}
        </span>
        <span className="context-row__size">
          {entry.images ? <span>{t('Images')} × {entry.images}</span> : null}
          {entry.chars > 0 && <span>{formatNumber(entry.chars)} {t('chars')}</span>}
        </span>
      </ContextRowButton>
      {open && (
        <div className="context-row__body">
          {entry.text && <pre>{entry.text}</pre>}
          {entry.chars > entry.text.length && <p>{t('Only the beginning of this entry is shown.')}</p>}
          {entry.images ? <p>{t('Image data is omitted.')}</p> : null}
        </div>
      )}
    </div>
  )
}

/**
 * The context page below the gauge: the used-context cards, the per-turn chart
 * and the two sections, then the message ledger and the entries themselves.
 *
 * One list serves every door: a section row presses a filter into it, a role
 * chip narrows it, and the search box asks for text. The usage table (by
 * category, tool or turn) is the reader's own drill-down, so it waits folded at
 * the bottom — the page is a reading first and a table second.
 */
export function ContextList({ snapshot, breakdown, used }: {
  snapshot: SessionContextSnapshot
  breakdown?: ContextBreakdown
  used: number | null
}) {
  const t = useT()
  const [query, setQuery] = useState('')
  const [largest, setLargest] = useState(false)
  const [role, setRole] = useState<ContextRole | 'all'>('all')
  const [filter, setFilter] = useState<ContextFilter>()
  const searchRef = useRef<HTMLInputElement>(null)
  const [limit, setLimit] = useState(pageSize)
  const term = query.trim().toLowerCase()

  const rows = useMemo(() => {
    const matches = snapshot.entries.flatMap((entry, index) => {
      if (filter && !matchesContextFilter(entry, filter)) return []
      // A message row wears its role chip and the message itself; only a
      // harness entry (a rule file, a skill) needs a name beside the chip.
      const label = entry.name ?? (entry.group === 'messages' ? '' : t(categoryLabels[entry.category]))
      const hit = term ? entry.text.toLowerCase().indexOf(term) : -1
      if (term && hit < 0 && !label.toLowerCase().includes(term)) return []
      return [{ entry, index, label, hit }]
    })
    if (largest) matches.sort((a, b) => b.entry.chars - a.entry.chars)
    return matches
  }, [snapshot, term, largest, t, filter])

  // The page opens on the conversation itself. A search or a pressed section
  // row widens the scope to whatever it asks for; the chips and the list always
  // describe the same rows.
  const scope = useMemo(
    () => (term || filter ? rows : rows.filter(({ entry }) => entry.group === 'messages')),
    [rows, term, filter]
  )
  const counts = useMemo(() => contextRoleCounts(scope.map((row) => row.entry)), [scope])
  const selected = useMemo(
    () => (role === 'all' ? scope : scope.filter(({ entry }) => contextRole(entry.category) === role)),
    [scope, role]
  )
  const searchLabel = filter ? t('Search filtered entries') : t('Search all context')

  function selectFilter(next?: ContextFilter) {
    setFilter(next)
    setQuery('')
    setRole('all')
    setLimit(pageSize)
    if (next) searchRef.current?.focus({ preventScroll: true })
  }
  const filterLabel = filter
    ? 'tool' in filter
      ? filter.tool
      : 'label' in filter
        ? t(filter.label)
        : t(categoryLabels[filter.category])
    : null

  return (
    <>
      <ContextOverview snapshot={snapshot} breakdown={breakdown} used={used} onFilter={selectFilter} />
      <section className="ctx-messages" aria-label={t('Messages')}>
        <header className="ctx-messages__head">
          <h3 className="ctx-section__title">{t('Messages')}</h3>
          <span className="ctx-messages__count">{t('Recorded')} · {scope.length}</span>
        </header>
        <ContextUsageSummary />
        <div className="context-list__groups" role="group" aria-label={t('Messages')}>
          <button type="button" aria-pressed={role === 'all'} onClick={() => { setRole('all'); setLimit(pageSize) }}>
            {t('All')} <span>{counts.all}</span>
          </button>
          {roleOrder.filter((kind) => counts[kind] > 0).map((kind) => (
            <button
              type="button"
              key={kind}
              aria-pressed={role === kind}
              onClick={() => { setRole(kind); setLimit(pageSize) }}
            >
              {t(roleLabels[kind])} <span>{counts[kind]}</span>
            </button>
          ))}
        </div>
        {filter && (
          <button
            type="button"
            className="context-list__filter"
            title={t('Clear filters')}
            aria-label={`${t('Clear filters')}: ${filterLabel}`}
            onClick={() => selectFilter()}
          >
            <span>{filterLabel}</span>
            <X size={14} aria-hidden="true" />
          </button>
        )}
        <div className="context-list__controls">
          <label className="context-list__search">
            <Search size={14} aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              value={query}
              placeholder={searchLabel}
              aria-label={searchLabel}
              onChange={(event) => { setQuery(event.target.value); setLimit(pageSize) }}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && query) {
                  event.preventDefault()
                  event.stopPropagation()
                  setQuery('')
                }
              }}
            />
          </label>
          <button
            type="button"
            aria-pressed={largest}
            title={t('Largest first')}
            aria-label={t('Largest first')}
            onClick={() => setLargest(!largest)}
          >
            <ArrowDownWideNarrow size={16} aria-hidden="true" />
          </button>
        </div>
        {term && <p role="status">{t('Matching entries')} · {selected.length}</p>}
        {!selected.length && <p>{term ? t('No matches') : t('No entries in this category.')}</p>}
        {selected.slice(0, limit).map(({ entry, index, label, hit }) => (
          <ContextRow
            key={index + ':' + entry.category + ':' + entry.chars + ':' + entry.text.slice(0, 48)}
            entry={entry}
            label={label}
            hit={hit}
          />
        ))}
        {selected.length > limit && (
          <button className="context-list__more" type="button" onClick={() => setLimit(limit + pageSize)}>
            {t('Show more')} · {selected.length - limit}
          </button>
        )}
      </section>
      <details className="ctx-details">
        <summary>{t('Details')}</summary>
        <ContextStatistics snapshot={snapshot} breakdown={breakdown} used={used} onFilter={selectFilter} />
      </details>
    </>
  )
}

export function SessionContextPanel({ onNavigate }: {
  onNavigate?: () => void
}) {
  const t = useT()
  const { sessionKey, run, hydrating } = useSessionMetaSlice()
  const [snapshot, setSnapshot] = useState<SessionContextSnapshot>()
  const [failed, setFailed] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [reading, setReading] = useState(false)
  const busy = !run.settled || Boolean(run.compaction)

  useEffect(() => {
    if (hydrating) return
    let cancelled = false
    // Read on open, explicit refresh, and settlement. A tool-heavy run
    // must not copy the whole context on each stats tick or streamed delta.
    const timer = window.setTimeout(async () => {
      setReading(true)
      setFailed(false)
      try {
        const result = await window.pi.sessions.context(sessionKey)
        if (cancelled) return
        if (result.source === 'live') useAppStore.getState().refreshLiveStats(sessionKey)
        setSnapshot(result)
      } catch {
        if (!cancelled) {
          setFailed(true)
        }
      } finally {
        if (!cancelled) setReading(false)
      }
    }, 0)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [sessionKey, hydrating, busy, refresh])

  function navigate(anchor: ContextAnchor) {
    const event = new CustomEvent<ContextJumpRequest>(CONTEXT_JUMP_EVENT, {
      detail: { sessionKey, anchor }, cancelable: true
    })
    // Only the matching main transcript can accept a jump. Leave the
    // inspector open if the entry has disappeared since the last snapshot.
    window.dispatchEvent(event)
    if (event.defaultPrevented) onNavigate?.()
    else useAppStore.getState().showToast('This message is unavailable in the current conversation.')
  }

  return (
    <section className="session-context" aria-label={t('Session context')}>
      <header>
        <strong>{t('Session context')}</strong>
        <span role="status">
          {reading || hydrating ? t('Refreshing…') : snapshot?.source === 'live'
            ? t('Live snapshot') : snapshot?.source === 'saved' ? t('Saved session') : null}
        </span>
        <button
          type="button"
          title={t('Refresh')}
          aria-label={t('Refresh')}
          disabled={reading || hydrating}
          onClick={() => setRefresh(refresh + 1)}
        >
          <RefreshCw size={15} aria-hidden="true" />
        </button>
      </header>
      <ContextPanel reading={reading || hydrating} renderDetails={(breakdown, used) => (
        <>
          {failed && (
            <p role="alert">
              {t('Could not read session context')}{' '}
              <button type="button" onClick={() => setRefresh(refresh + 1)}>{t('Try again')}</button>
            </p>
          )}
          {busy && <p>{t('The list updates when the turn ends. Refresh to check now.')}</p>}
          {snapshot?.partial && <p>{t('Only part of this context is available.')}</p>}
          {snapshot && (snapshot.measures.length
            ? <ContextNavigate.Provider value={navigate}>
                <ContextList snapshot={snapshot} breakdown={breakdown} used={used} />
              </ContextNavigate.Provider>
            : <p>{t('No context has been recorded for this conversation yet.')}</p>)}
        </>
      )} />
    </section>
  )
}
