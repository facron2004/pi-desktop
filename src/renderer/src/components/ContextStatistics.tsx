import { useMemo, useState, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import type { ContextBreakdown, SessionContextSnapshot } from '@shared/types'
import { categoryLabels, contextShareLabel as share, contextStats, type ContextFilter } from '../lib/context-stats'
import { rowIndexAfterKey } from '../lib/row-nav'
import { ContextTurnRows } from './ContextTurnRows'
import { useT } from '../lib/i18n'
import { formatNumber } from '../lib/intl'

function ratio(tokens: number, total: number) {
  if (!total) return 0
  return Math.max(0, Math.min(100, (tokens * 100) / total))
}

const initialRows = 5

export function ContextStatistics({ snapshot, breakdown, used, onFilter }: {
  snapshot: SessionContextSnapshot
  breakdown?: ContextBreakdown
  used: number | null
  onFilter: (filter: ContextFilter) => void
}) {
  const t = useT()
  const [view, setView] = useState<'category' | 'tool' | 'turn'>('category')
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
    <section
      className="context-stats"
      aria-label={t('Detailed usage')}
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
        const target = event.target
        if (!(target instanceof HTMLButtonElement)) return
        // The three view tabs sit side by side: Left/Right move the focus
        // between them without switching the view, which Enter or Space does.
        const tabs = target.parentElement
        if (tabs?.classList.contains('context-stats__tabs')) {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
          const buttons = Array.from(tabs.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
          const current = buttons.indexOf(target)
          if (current < 0) return
          const next =
            event.key === 'ArrowRight'
              ? Math.min(buttons.length - 1, current + 1)
              : event.key === 'ArrowLeft'
                ? Math.max(0, current - 1)
                : event.key === 'Home'
                  ? 0
                  : buttons.length - 1
          event.preventDefault()
          if (next !== current) buttons[next]?.focus()
          return
        }
        // The turn view also holds controls that are not rows: the "largest
        // turns first" toggle, the message buttons inside an expanded turn and
        // the "show more" buttons. Once the focus is on one of those, Up/Down/
        // Home/End walk every button of the view in document order, again by
        // moving the focus only. A turn row keeps stepping between turn rows.
        if (
          !target.classList.contains('context-stats__row') &&
          event.currentTarget.querySelector('.context-turn__caption')
        ) {
          const controls = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
          ).filter((button) => !button.closest('.context-stats__tabs'))
          const current = controls.indexOf(target)
          if (current < 0) return
          const next = rowIndexAfterKey(event.key, current, controls.length)
          if (next === undefined) return
          event.preventDefault()
          controls[next]?.focus()
          return
        }
        // Category, tool and turn rows: Up/Down/Home/End move the focus only,
        // so passing over a row never applies its filter or expands a turn.
        if (!target.classList.contains('context-stats__row')) return
        const rows = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>('button.context-stats__row:not(:disabled)')
        )
        const current = rows.indexOf(target)
        if (current < 0) return
        const next = rowIndexAfterKey(event.key, current, rows.length)
        if (next === undefined) return
        event.preventDefault()
        rows[next]?.focus()
      }}
    >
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
        <ContextTurnRows snapshot={snapshot} messageTokens={stats.messageTokens} denominator={stats.denominator} scaled={stats.scaled} />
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
