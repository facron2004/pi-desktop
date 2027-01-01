import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDownWideNarrow, ChevronRight, RefreshCw, Search, X } from 'lucide-react'
import type { ContextAnchor, ContextBreakdown, ContextEntry, SessionContextSnapshot } from '@shared/types'
import { categoryLabels, type ContextFilter } from '../lib/context-stats'
import { createContextSearch } from '../lib/context-search'
import { contextRole, contextRoleCounts, type ContextRole } from '../lib/context-overview'
import { useAppStore } from '../store/useAppStore'
import { useSessionMetaSlice } from '../lib/conversation-scope'
import { useT } from '../lib/i18n'
import { rowIndexAfterKey } from '../lib/row-nav'
import { CopyButton } from './conversation/CopyButton'
import { ContextCodeBlock } from './ContextCodeBlock'
import { ContextPanel } from './ContextPanel'
import { ContextOverview } from './ContextOverview'
import { ContextStatistics } from './ContextStatistics'
import { ContextUsageSummary } from './ContextUsage'
import { ContextNavigate } from './ContextRowButton'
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

function ContextMessageJson({ snapshotId, index }: { snapshotId: string; index: number }) {
  const t = useT()
  const [json, setJson] = useState<string | null>()
  useEffect(() => {
    let cancelled = false
    void window.pi.sessions.contextMessageJson(snapshotId, index).then(
      value => { if (!cancelled) setJson(value) },
      () => { if (!cancelled) setJson(null) }
    )
    return () => { cancelled = true }
  }, [snapshotId, index])

  if (json === undefined) return <p role="status">{t('Loading…')}</p>
  if (json === null) return <p role="alert">{t('Could not read session context')}</p>
  return (
    <div className="context-code context-message-json">
      <div className="context-code__bar">
        <span className="context-code__lang">JSON</span>
        <span className="context-code__spacer" />
        <CopyButton text={json} label="Copy" className="context-code__action context-code__copy" />
      </div>
      <pre tabIndex={0} aria-label="JSON">{json}</pre>
    </div>
  )
}

const ContextRow = memo(function ContextRow({ entry, label, hit, snapshotId }: {
  entry: ContextEntry; label: string; hit: number; snapshotId?: string
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const role = contextRole(entry.category)
  const start = Math.max(0, hit - 24)
  const preview = entry.text.slice(start, start + 160).trim()
  const snippet = preview ? (start > 0 ? '…' : '') + preview : ''
  const images = entry.images ? t('Images') + ' × ' + entry.images : ''
  return (
    <div className="context-row" data-role={role}>
      <div className="context-row__actions" data-pi-tip-ignore>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="context-row__role" data-role={role}>{t(roleLabels[role])}</span>
          <span className="context-row__label">{[label, snippet, images].filter(Boolean).join(' · ')}</span>
          <ChevronRight size={14} aria-hidden="true" />
        </button>
      </div>
      {open && (
        <div className="context-row__body">
          {snapshotId && entry.messageIndex !== undefined ? (
            <ContextMessageJson key={snapshotId + ':' + entry.messageIndex} snapshotId={snapshotId} index={entry.messageIndex} />
          ) : (
            <>
              {entry.text && <ContextCodeBlock text={entry.text} />}
              {entry.chars > entry.text.length && <p>{t('Only the beginning of this entry is shown.')}</p>}
            </>
          )}
          {entry.images ? <p>{t('Image data is omitted.')}</p> : null}
        </div>
      )}
    </div>
  )
})

const Overview = memo(ContextOverview)
const Usage = memo(ContextUsageSummary)
const Statistics = memo(ContextStatistics)

/**
 * The context page below the gauge: the used-context blocks, the per-turn chart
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
  const messagesRef = useRef<HTMLElement>(null)
  const [limit, setLimit] = useState(pageSize)
  const [detailsLoaded, setDetailsLoaded] = useState(false)
  const term = query.trim().toLowerCase()

  const search = useMemo(() => createContextSearch(snapshot.entries, filter, t), [snapshot.entries, filter, t])
  const scope = useMemo(() => search(term), [search, term])
  const counts = useMemo(() => contextRoleCounts(scope.map((row) => row.entry)), [scope])
  const selected = useMemo(() => {
    const rows = role === 'all' ? scope : scope.filter(({ entry }) => contextRole(entry.category) === role)
    return largest ? [...rows].sort((a, b) => b.entry.chars - a.entry.chars) : rows
  }, [scope, role, largest])
  const searchLabel = filter ? t('Search filtered entries') : t('Search all context')

  const selectFilter = useCallback((next?: ContextFilter) => {
    setFilter(next)
    setQuery('')
    setRole('all')
    setLimit(pageSize)
    if (next) searchRef.current?.focus({ preventScroll: true })
  }, [])
  const filterLabel = filter
    ? 'tool' in filter
      ? filter.tool
      : 'label' in filter
        ? t(filter.label)
        : t(categoryLabels[filter.category])
    : null

  return (
    <>
      <Overview snapshot={snapshot} breakdown={breakdown} used={used} onFilter={selectFilter} />
      <section
        ref={messagesRef}
        className="ctx-messages"
        aria-label={t('Messages')}
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey) return
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          const target = event.target
          if (event.key === '/' && !event.shiftKey) {
            const editable =
              target instanceof HTMLElement &&
              (target.tagName === 'INPUT' ||
                target.tagName === 'TEXTAREA' ||
                target.tagName === 'SELECT' ||
                target.isContentEditable)
            if (editable || !searchRef.current) return
            event.preventDefault()
            searchRef.current.focus()
            searchRef.current.select()
            return
          }
          if (!(target instanceof HTMLElement)) return
          if (!target.matches('.context-row__actions > button:first-child')) return
          const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('.context-row__actions > button:first-child')]
          const next = rowIndexAfterKey(event.key, rows.indexOf(target), rows.length)
          if (next === undefined) return
          event.preventDefault()
          rows[next].focus()
        }}
      >
        <header className="ctx-messages__head">
          <h3 className="ctx-section__title">{t('Messages')}</h3>
          <span className="ctx-messages__count">{t('Recorded')} · {scope.length}</span>
        </header>
        <Usage />
        <div className="context-list__groups" role="group" aria-label={t('Messages')}>
          <button type="button" aria-pressed={role === 'all'} onClick={() => { setRole('all'); setLimit(pageSize) }}>
            {t('All')} <span>{counts.all}</span>
          </button>
          {roleOrder.filter((kind) => counts[kind] > 0 || kind === role).map((kind) => (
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
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                if (event.key === 'Escape' && query) {
                  event.preventDefault()
                  event.stopPropagation()
                  setQuery('')
                  return
                }
                if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === 'ArrowUp') {
                  const rows = messagesRef.current?.querySelectorAll<HTMLElement>('.context-row__actions > button:first-child')
                  if (!rows || rows.length === 0) return
                  event.preventDefault()
                  ;(event.key === 'ArrowUp' ? rows[rows.length - 1] : rows[0]).focus()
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
            snapshotId={snapshot.snapshotId}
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
      <details className="ctx-details" onToggle={event => {
        if (event.currentTarget.open) setDetailsLoaded(true)
      }}>
        <summary>{t('Details')}</summary>
        {detailsLoaded && <Statistics snapshot={snapshot} breakdown={breakdown} used={used} onFilter={selectFilter} />}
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
    const id = snapshot?.snapshotId
    return () => { if (id) void window.pi.sessions.releaseContext(id) }
  }, [snapshot?.snapshotId])

  useLayoutEffect(() => {
    if (hydrating) return
    let cancelled = false
    // Read on open, explicit refresh, and settlement. A tool-heavy run
    // must not copy the whole context on each stats tick or streamed delta.
    // Start the async read alongside the first paint. A discarded mount
    // still gets to cancel before a get_messages request leaves the window.
    queueMicrotask(async () => {
      if (cancelled) return
      setReading(true)
      setFailed(false)
      try {
        const result = await window.pi.sessions.context(sessionKey)
        if (cancelled) {
          if (result.snapshotId) void window.pi.sessions.releaseContext(result.snapshotId)
          return
        }
        if (result.source === 'live') useAppStore.getState().refreshLiveStats(sessionKey)
        setSnapshot(result)
      } catch {
        if (!cancelled) {
          setFailed(true)
        }
      } finally {
        if (!cancelled) setReading(false)
      }
    })
    return () => {
      cancelled = true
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
