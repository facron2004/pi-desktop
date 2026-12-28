import { useMemo } from 'react'
import { useSessionViewSlice } from '../lib/conversation-scope'
import { lastUsageOf, responseCacheHit } from '../lib/context-usage'
import { useT } from '../lib/i18n'
import { formatNumber } from '../lib/intl'
import { formatCost } from '../lib/format'
import type { SessionStats, Usage } from '@shared/types'

function Cost({ stats }: { stats?: SessionStats }) {
  const t = useT()
  return (
    <div className="ctx-usage__figures">
      <div className="ctx-usage__figure">
        <span>{t('Token usage')}</span>
        <strong>{stats ? `${formatNumber(stats.tokens.total)} tok` : '—'}</strong>
      </div>
      <div className="ctx-usage__figure">
        <span>{t('Estimated cost')}</span>
        <strong>{stats ? formatCost(stats.cost) : '—'}</strong>
      </div>
    </div>
  )
}

function LastResponse({ usage }: { usage?: Usage }) {
  const t = useT()
  const rows = [
    { key: 'input', label: 'Input', value: usage ? formatNumber(usage.input) : '—' },
    { key: 'cacheRead', label: 'Cache read', value: usage ? formatNumber(usage.cacheRead) : '—' },
    { key: 'cacheWrite', label: 'Cache write', value: usage ? formatNumber(usage.cacheWrite) : '—' },
    { key: 'output', label: 'Output', value: usage ? formatNumber(usage.output) : '—' },
    { key: 'hit', label: 'Cache hit rate', value: usage ? responseCacheHit(usage) : '—' }
  ]
  return (
    <div className="ctx-usage__response" role="group" aria-label={t('Last response')}>
      <span className="ctx-usage__response-title">{t('Last response')}</span>
      <dl className="ctx-usage__rows">
        {rows.map((row) => (
          <div key={row.key}>
            <dt>{t(row.label)}</dt>
            <dd>{row.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

/**
 * The messages section's ledger, the way the reference inspector opens it: the
 * conversation's whole bill, then the newest response's own reading. Both come
 * from Pi's session statistics where they exist; the answer's usage is the
 * transcript's copy of the same request. A session with no statistics yet
 * prints the dashes rather than a zero, and an older history with no usage on
 * its answers keeps the same dashes.
 */
export function ContextUsageSummary() {
  const slice = useSessionViewSlice()
  const usage = useMemo(() => lastUsageOf(slice.items), [slice.items])
  return (
    <div className="ctx-usage">
      <Cost stats={slice.stats} />
      <LastResponse usage={usage} />
    </div>
  )
}
