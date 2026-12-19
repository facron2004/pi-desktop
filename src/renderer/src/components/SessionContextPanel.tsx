import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDownWideNarrow, RefreshCw, Search, X } from 'lucide-react'
import type { ContextAnchor, ContextBreakdown, ContextEntry, SessionContextSnapshot } from '@shared/types'
import { categoryLabels, matchesContextFilter, type ContextFilter } from '../lib/context-stats'
import { useAppStore } from '../store/useAppStore'
import { useSessionMetaSlice } from '../lib/conversation-scope'
import { useT } from '../lib/i18n'
import { formatNumber } from '../lib/intl'
import { ContextPanel } from './ContextPanel'
import { ContextStatistics } from './ContextStatistics'
import { ContextNavigate, ContextRowButton } from './ContextRowButton'
import { CONTEXT_JUMP_EVENT, contextSelection, type ContextJumpRequest, type ContextSelection } from '../lib/context-jump'
import '../styles/session-context.css'

const groupLabels = {
  system: 'System prompt',
  tools: 'Tool definitions',
  messages: 'Conversation messages'
}
const groups = ['system', 'tools', 'messages'] as const
const pageSize = 40

function ContextRow({ entry, label, hit }: { entry: ContextEntry; label: string; hit: number }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const start = Math.max(0, hit - 24)
  const preview = entry.text.slice(start, start + 160).trim()
  return (
    <div className="context-row">
      <ContextRowButton anchor={entry.anchor} open={open} toggle={() => setOpen(!open)}>
        <span className="context-row__label">
          <strong>{label}</strong>
          {preview && !open && <span>{start > 0 ? '…' : ''}{preview}</span>}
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

function ContextList({ snapshot, breakdown, used, selection }: {
  snapshot: SessionContextSnapshot
  breakdown?: ContextBreakdown
  used: number | null
  selection?: ContextSelection
}) {
  const t = useT()
  const [query, setQuery] = useState('')
  const [largest, setLargest] = useState(false)
  const [group, setGroup] = useState<ContextEntry['group']>('messages')
  const [filter, setFilter] = useState<ContextFilter>()
  const searchRef = useRef<HTMLInputElement>(null)
  const [limit, setLimit] = useState(pageSize)
  useLayoutEffect(() => {
    if (!selection) return
    setFilter(undefined)
    setQuery('')
    setLimit(pageSize)
  }, [selection])
  const term = query.trim().toLowerCase()
  const rows = useMemo(() => {
    const matches = snapshot.entries.flatMap((entry, index) => {
      if (filter && !matchesContextFilter(entry, filter)) return []
      const role = t(categoryLabels[entry.category])
      const label = entry.name
        ? entry.group === 'messages' ? role + ' · ' + entry.name : entry.name
        : role
      const hit = term ? entry.text.toLowerCase().indexOf(term) : -1
      if (term && hit < 0 && !label.toLowerCase().includes(term)) return []
      return [{ entry, index, label, hit }]
    })
    if (largest) matches.sort((a, b) => b.entry.chars - a.entry.chars)
    return matches
  }, [snapshot, term, largest, t, filter])

  const selected = term || filter ? rows : rows.filter(({ entry }) => entry.group === group)
  const searchLabel = filter ? t('Search filtered entries') : t('Search all context')

  function selectFilter(next?: ContextFilter) {
    setFilter(next)
    setQuery('')
    setLimit(pageSize)
    if (next) searchRef.current?.focus({ preventScroll: true })
  }
  return (
    <>
      <div hidden={Boolean(filter)}>
        <ContextStatistics snapshot={snapshot} breakdown={breakdown} used={used} onFilter={selectFilter} selection={selection} />
      </div>
      {filter && (
        <button
          type="button"
          className="context-list__filter"
          title={t('Clear filters')}
          aria-label={`${t('Clear filters')}: ${'tool' in filter ? filter.tool : t(categoryLabels[filter.category])}`}
          onClick={() => selectFilter()}
        >
          <span>{'tool' in filter ? filter.tool : t(categoryLabels[filter.category])}</span>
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
      {term || filter ? (
        <p role="status">{t('Matching entries')} · {rows.length}</p>
      ) : (
        <div className="context-list__groups" role="group" aria-label={t('Context breakdown')}>
          {groups.map((kind) => (
            <button
              type="button"
              key={kind}
              aria-pressed={kind === group}
              onClick={() => { setGroup(kind); setLimit(pageSize) }}
            >
              {t(groupLabels[kind])} <span>{rows.filter(({ entry }) => entry.group === kind).length}</span>
            </button>
          ))}
        </div>
      )}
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
    </>
  )
}

export function SessionContextPanel({ onNavigate, target }: {
  onNavigate?: () => void
  target?: ContextJumpRequest
}) {
  const t = useT()
  const { sessionKey, run, hydrating } = useSessionMetaSlice()
  const [snapshot, setSnapshot] = useState<SessionContextSnapshot>()
  const [failed, setFailed] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [reading, setReading] = useState(false)
  const busy = !run.settled || Boolean(run.compaction)
  const request = target?.sessionKey === sessionKey ? target : undefined
  // The settled snapshot already covers every retained message. During a
  // run a clicked tool may have finished since the last explicit refresh.
  const liveRequest = busy ? request : undefined
  const match = useMemo(() => snapshot && request ? contextSelection(snapshot, request.anchor) : undefined,
    [snapshot, request])
  // A refresh updates the reading without undoing a manual fold, tab switch
  // or filter. A second click on the same message is a fresh navigation.
  const turn = match?.turn
  const message = match?.message
  const selection = useMemo(() => request && turn !== undefined && message !== undefined
    ? { turn, message } : undefined, [turn, message, request])
  const panel = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (request && !selection) panel.current?.scrollTo({ top: 0, behavior: 'instant' })
  }, [selection, request])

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
  }, [sessionKey, hydrating, busy, refresh, liveRequest])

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
    <section ref={panel} className="session-context" aria-label={t('Session context')}>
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
      {request && snapshot && !reading && !selection && (
        <p role="status" className="context-list__missing">
          {t('This message is not in the available context. It may have been compacted or not yet recorded.')}
        </p>
      )}
      <ContextPanel embedded renderDetails={(breakdown, used) => (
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
                <ContextList snapshot={snapshot} breakdown={breakdown} used={used} selection={selection} />
              </ContextNavigate.Provider>
            : <p>{t('No context has been recorded for this conversation yet.')}</p>)}
        </>
      )} />
    </section>
  )
}
