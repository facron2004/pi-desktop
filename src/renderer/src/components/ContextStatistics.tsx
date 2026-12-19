import { useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import type { ContextSelection } from '../lib/context-jump'
import { ChevronRight } from 'lucide-react'
import type { ContextBreakdown, SessionContextSnapshot } from '@shared/types'
import { categoryLabels, contextShareLabel as share, contextStats, type ContextFilter } from '../lib/context-stats'
import { ContextTurnRows } from './ContextTurnRows'
import { useT } from '../lib/i18n'
import { formatNumber } from '../lib/intl'

function ratio(tokens: number, total: number) {
  if (!total) return 0
  return Math.max(0, Math.min(100, (tokens * 100) / total))
}

const initialRows = 5

export function ContextStatistics({ snapshot, breakdown, used, onFilter, selection }: {
  snapshot: SessionContextSnapshot
  breakdown?: ContextBreakdown
  used: number | null
  onFilter: (filter: ContextFilter) => void
  selection?: ContextSelection
}) {
  const t = useT()
  const [view, setView] = useState<'category' | 'tool' | 'turn'>(selection ? 'turn' : 'category')
  useLayoutEffect(() => {
    if (selection) setView('turn')
  }, [selection])
  const byTool = view === 'tool'
  const [limit, setLimit] = useState(initialRows)
  const stats = useMemo(() => contextStats(snapshot, breakdown, used), [snapshot, breakdown, used])
  const rows = byTool ? stats.tools : stats.categories

  function renderRow(key: string, title: string, tokens: number, filter?: ContextFilter, extra?: ReactNode) {
    const reading = (
      <>
        <span className="context-stats__title">{title}</span>
        <span>{'~' + formatNumber(tokens)}</span>
        <span>{share(tokens, stats.denominator)}</span>
        {filter && <ChevronRight size={13} aria-hidden="true" />}
        {extra && <span className="context-stats__extra">{extra}</span>}
        {/* The share as a length, under the numbers: the column says how much
            of the context a row is, the hairline shows it. */}
        <span className="context-stats__meter" aria-hidden="true">
          <span style={{ width: `${ratio(tokens, stats.denominator)}%` }} />
        </span>
      </>
    )
    return filter ? (
      <button type="button" className="context-stats__row" key={key} onClick={() => onFilter(filter)}>
        {reading}
      </button>
    ) : (
      <div className="context-stats__row" key={key}>{reading}</div>
    )
  }

  return (
    <section className="context-stats" aria-label={t('Detailed usage')}>
      <div className="context-stats__tabs">
        <button type="button" aria-pressed={view === 'category'} onClick={() => { setView('category'); setLimit(initialRows) }}>
          {t('By category')} · {stats.categories.length}
        </button>
        <button type="button" aria-pressed={byTool} onClick={() => { setView('tool'); setLimit(initialRows) }}>
          {t('By tool')} · {stats.tools.length}
        </button>
        <button type="button" aria-pressed={view === 'turn'} onClick={() => setView('turn')}>
          {t('By turn')} · {snapshot.turns.filter(turn => turn.number > 0).length}
        </button>
      </div>
      {view === 'turn' ? (
        <ContextTurnRows snapshot={snapshot} messageTokens={stats.messageTokens} denominator={stats.denominator} selection={selection} />
      ) : (
        <>
          <div className="context-stats__head">
            <span>{byTool ? t('Tool / calls') : t('Category / count')}</span>
            <span>{t('Est. tokens')}</span>
            <span>{t('Share')}</span>
          </div>
          {rows.slice(0, limit).map((row) => {
            if ('tool' in row) {
              return renderRow(row.tool, row.tool + ' · ' + row.calls, row.tokens, { tool: row.tool }, (
                <>
                  <span>{t('Schema')} {formatNumber(row.definition)}</span>
                  <span>{t('Arguments')} {formatNumber(row.input)}</span>
                  <span>{t('Output')} {formatNumber(row.output)}</span>
                </>
              ))
            }
            const { category } = row
            return renderRow(category, t(categoryLabels[category]) + ' · ' + formatNumber(row.count),
              row.tokens, category === 'thinking' ? undefined : { category })
          })}
          {!byTool && stats.unattributed > 0 && renderRow('unattributed', t('Unattributed'), stats.unattributed)}
          {!rows.length && <p>{t('No entries in this category.')}</p>}
          {rows.length > initialRows && (
            <button type="button" className="context-stats__more"
              onClick={() => setLimit(limit >= rows.length ? initialRows : limit + 30)}>
              {limit >= rows.length ? t('Show less') : t('Show more') + ' · ' + (rows.length - limit)}
            </button>
          )}
        </>
      )}
      <div className="context-stats__note">
        {stats.scaled
          ? t('Estimated from text length and image count. Shares use the occupied context.')
          : t('Estimates and shares cover only the measured content.')}
        {byTool && ' ' + t('Tool totals include definitions, arguments and results.')}
      </div>
    </section>
  )
}
