import { useMemo } from 'react'
import type { ContextBreakdown, SessionContextSnapshot } from '@shared/types'
import { alignBreakdown, type ContextReading } from '../lib/context-reading'
import { contextShareLabel, contextStats } from '../lib/context-stats'
import { contextCardRows, type ContextCardRow, type ContextRowKind } from '../lib/context-card'
import { formatNumber } from '../lib/intl'
import { useT } from '../lib/i18n'

/** The card's labels are literal `t` calls so the coverage gate can see them. */
function rowLabel(t: (key: string) => string, kind: ContextRowKind): string {
  switch (kind) {
    case 'messages':
      return t('Messages')
    case 'memory':
      return t('Memory files')
    case 'systemTools':
      return t('System tools')
    case 'systemPrompt':
      return t('System prompt')
    case 'skills':
      return t('Skills')
    case 'mcpTools':
      return t('MCP tools')
    case 'unattributed':
      return t('Unattributed')
  }
}

/** Claude's card prints 968.1K and 1M, not 968,100 and 1,000,000. */
function compactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (value >= 1000) return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}K`
  return formatNumber(Math.round(value))
}

function percentText(percent: number | null): string {
  if (percent === null || !Number.isFinite(percent)) return '—'
  if (percent > 0 && percent < 1) return '<1'
  return String(Math.round(percent))
}

/**
 * The ring's card, in the shape Claude's context card uses.
 *
 * One flat list of the semantic buckets, each with its tokens and its share of
 * the window, then Free space — the remainder the reader can still fill. Every
 * number is the same measurement `ContextPanel` prints above its three groups;
 * only the grouping and the denominator changed: the card divides by the
 * window, so the rows and Free space add up to 100%. The resource detail
 * behind a bucket (which tools, which skills) stays on the Session context
 * page; this card is only the top of the list.
 */
export function ContextCard({
  reading,
  breakdown,
  snapshot,
  loading,
  failed,
  onRetry
}: {
  reading: ContextReading
  breakdown?: ContextBreakdown
  snapshot?: SessionContextSnapshot
  loading: boolean
  failed: boolean
  onRetry: () => void
}) {
  const t = useT()
  const used = reading.tokens
  const window = reading.contextWindow

  // The split was taken at one moment and the headline is the newest reading;
  // apply the proportions to the reading on screen, as the page does.
  const aligned = useMemo(() => alignBreakdown(breakdown, used), [breakdown, used])
  const measured = Boolean(snapshot && snapshot.measures.length > 0)
  const stats = useMemo(
    () => (measured && snapshot ? contextStats(snapshot, aligned, used) : undefined),
    [measured, snapshot, aligned, used]
  )
  // An unscaled split is a chars/4 estimate that does not cover the reading
  // (a partial history, or a group with no reported budget). Dividing it by
  // the window would print shares that never add up and a bar whose segments
  // contradict its rows, so the card falls back to the three group totals the
  // page prints.
  const trusted = stats?.scaled ? stats : undefined

  const rows = useMemo(() => {
    if (trusted) {
      const measuredRows = contextCardRows(trusted)
      if (measuredRows.length) return measuredRows
    }
    const fallback: ContextCardRow[] = []
    if (aligned?.conversationMessages) {
      fallback.push({ kind: 'messages', tokens: aligned.conversationMessages })
    }
    if (aligned?.toolDefinitions) {
      fallback.push({ kind: 'systemTools', tokens: aligned.toolDefinitions })
    }
    if (aligned?.systemPrompt) {
      fallback.push({ kind: 'systemPrompt', tokens: aligned.systemPrompt })
    }
    // A reading with no split at all is still a reading: it is one row of
    // unexplained tokens rather than an empty card beside a filled bar. The
    // same holds for the part a stale breakdown does not explain — a null
    // conversation row must not be silently stretched across the other rows.
    const known =
      (aligned?.systemPrompt ?? 0) +
      (aligned?.toolDefinitions ?? 0) +
      (aligned?.conversationMessages ?? 0)
    if (used !== null && used > 0 && known < used) {
      fallback.push({ kind: 'unattributed', tokens: used - known })
    }
    return fallback.sort((a, b) => b.tokens - a.tokens)
  }, [trusted, aligned, used])

  const allocated = rows.reduce((sum, row) => sum + row.tokens, 0)
  const denominator =
    window !== null && window > 0
      ? window
      : trusted?.denominator || used || allocated || 1
  const free =
    window !== null && used !== null && window > 0 ? Math.max(0, window - used) : null
  const percent =
    reading.percent ??
    (used !== null && window !== null && window > 0 ? (used / window) * 100 : null)
  // No reading, no fill: a full track would claim a window the card cannot
  // measure, and the page paints zero for the same null reading.
  const fill = used !== null && window !== null && window > 0
    ? Math.max(0, Math.min(100, (used / window) * 100))
    : 0

  const headline = percent === null
    ? t('Context used')
    : t('{percent}% used').replace('{percent}', percentText(percent))

  return (
    <div className="ctx-card">
      <div className="ctx-card__head">
        <span className="ctx-card__eyebrow">{t('Context')}</span>
        <div className="ctx-card__reading">
          <strong className="ctx-card__percent">{headline}</strong>
          <span className="ctx-card__tokens">
            {used === null ? '—' : compactTokens(used)}
            {' / '}
            {window === null ? '—' : compactTokens(window)}
          </span>
        </div>
      </div>
      <span className="ctx__bar" aria-hidden="true">
        <span className="ctx__fill" style={{ width: `${fill}%` }}>
          {rows.map((row) => (
            <span
              key={row.kind}
              className="ctx__segment"
              data-kind={row.kind}
              style={{ flexGrow: allocated > 0 ? row.tokens / allocated : 1 }}
            />
          ))}
        </span>
      </span>
      <div className="ctx-card__rows" role="group" aria-label={t('Context breakdown')}>
        {rows.map((row) => (
          <div className="ctx-card__row" data-kind={row.kind} key={row.kind}>
            <span className="ctx__swatch" data-kind={row.kind} aria-hidden="true" />
            <span className="ctx-card__name">{rowLabel(t, row.kind)}</span>
            <span className="ctx-card__value">{compactTokens(row.tokens)}</span>
            <span className="ctx-card__share">
              {contextShareLabel(row.tokens, denominator)}
            </span>
          </div>
        ))}
        {free !== null ? (
          <div className="ctx-card__row" data-kind="free">
            <span className="ctx__swatch" data-kind="free" aria-hidden="true" />
            <span className="ctx-card__name">{t('Free space')}</span>
            <span className="ctx-card__value">{compactTokens(free)}</span>
            <span className="ctx-card__share">{contextShareLabel(free, denominator)}</span>
          </div>
        ) : null}
      </div>
      {loading ? (
        <p className="ctx-card__hint" role="status">{t('Reading session context…')}</p>
      ) : null}
      {failed ? (
        <p className="ctx-card__hint" role="alert">
          {t('Could not read session context')}{' '}
          <button
            type="button"
            className="context-detail__retry"
            onClick={(event) => {
              // Retrying hides this alert and unmounts the button; hand focus
              // back to the popover so keyboard navigation does not drop to body.
              event.currentTarget.closest<HTMLElement>('.context-popover')?.focus()
              onRetry()
            }}
          >
            {t('Try again')}
          </button>
        </p>
      ) : null}
      {!loading && !failed && snapshot && snapshot.measures.length === 0 ? (
        <p className="ctx-card__hint">
          {t('No context has been recorded for this conversation yet.')}
        </p>
      ) : null}
      {snapshot?.partial ? (
        <p className="ctx-card__hint">{t('Only part of this context is available.')}</p>
      ) : null}
    </div>
  )
}
