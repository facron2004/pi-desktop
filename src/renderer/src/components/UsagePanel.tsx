import { Activity, Sigma } from 'lucide-react'
import { useSessionViewSlice } from '../lib/conversation-scope'
import { useT } from '../lib/i18n'
import { formatNumber } from '../lib/intl'
import { formatDuration, formatExactTokens } from '../lib/format'
import type { SessionMetrics } from '../lib/session-metrics'

/**
 * The popover behind the tokens and the cache hit rate: a compact total and
 * token breakdown.
 *
 * Generation is deliberately not here. The output speed and the first-token
 * delay are model measurements over the conversation rather than token totals,
 * so they live in the card behind the session statistics reading
 * (`GenerationPanel`) and must not be printed twice.
 * Everything is derived by `lib/session-metrics.ts`; this panel only formats
 * what that function handed over.
 */
export function UsagePanel({
  metrics,
  hasLiveStats: explicitHasLiveStats
}: {
  metrics: SessionMetrics
  hasLiveStats?: boolean
}) {
  const slice = useSessionViewSlice()
  const t = useT()
  const hasLiveStats = explicitHasLiveStats ?? Boolean(slice.stats?.tokens.total)

  return (
    <div className="usage-panel">
      <div className="usage-panel__rows" role="group" aria-label={t('Token usage')}>
        <div className="usage-panel__row usage-panel__row--strong">
          <span className="usage-panel__title">
            <Sigma size={14} aria-hidden="true" />
            {t('Token usage')}
          </span>
          <span
            title={[
              t(hasLiveStats ? 'From the live session' : 'Estimated from the transcript'),
              metrics.subagentTaskCount > 0 ? t('Includes subagents and swarm workers') : ''
            ].filter(Boolean).join(' · ')}
          >
            <strong>{formatNumber(metrics.totalTokens)}</strong> tok
          </span>
        </div>
        <div className="usage-panel__row">
          <span>{t('Cache hit rate')}</span>
          <span>{metrics.cacheHitPercent !== null ? `${metrics.cacheHitPercent}%` : metrics.unknownCacheInput ? t('Unknown') : '—'}</span>
        </div>
        <div className="usage-panel__row">
          <span>{metrics.unknownCacheInput ? t('Input tokens') : t('Uncached input')}</span>
          <span>{formatExactTokens(metrics.inputTokens)}</span>
        </div>
        <div className="usage-panel__row">
          <span>{t('Cache read')}</span>
          <span>{metrics.unknownCacheInput && metrics.cacheHitPercent === null ? t('Unknown') : formatExactTokens(metrics.cacheReadTokens)}</span>
        </div>
        <div className="usage-panel__row">
          <span>{t('Cache write')}</span>
          <span>{metrics.unknownCacheInput && metrics.cacheHitPercent === null ? t('Unknown') : formatExactTokens(metrics.cacheWriteTokens)}</span>
        </div>
        <div className="usage-panel__row">
          <span>{t('Output')}</span>
          <span>{formatExactTokens(metrics.outputTokens)}</span>
        </div>
        {metrics.subagentTaskCount > 0 && metrics.subagentTokens > 0 ? (
          // A breakdown of the total above, not another charge: the children's
          // tokens are already in every row, and this says how much of them
          // came from delegated work (Swarm workers included).
          <div className="usage-panel__row">
            <span title={t('Includes subagents and swarm workers')}>{t('Subagents and swarm workers')}</span>
            <span>{formatExactTokens(metrics.subagentTokens)}</span>
          </div>
        ) : null}
      </div>
    </div>
  )
}

/**
 * The session-statistics card behind the turn/step and speed reading.
 *
 * Counts, tool duration and generation timing come from `lib/session-metrics.ts`.
 * Model time, TTFT history and tool durations omitted by Pi are measured by
 * the desktop and retained locally for this session.
 */
export function GenerationPanel({ metrics }: { metrics: SessionMetrics }) {
  const t = useT()
  const countLabel =
    t('turns') === '轮'
      ? `${metrics.turnCount}轮 ${metrics.stepCount}步`
      : `${metrics.turnCount} ${metrics.turnCount === 1 ? t('turn') : t('turns')} · ${metrics.stepCount} ${t('steps')}`

  return (
    <div className="usage-panel">
      <div
        className="usage-panel__rows"
        role="group"
        aria-label={t('Session statistics')}
      >
        <div className="usage-panel__row usage-panel__row--strong">
          <span className="usage-panel__title">
            <Activity size={14} aria-hidden="true" />
            {t('Session statistics')}
          </span>
          <span>{countLabel}</span>
        </div>
        <div className="usage-panel__row">
          <span>{t('Model time')}</span>
          <span title={t('Measured by this app; earlier history may be unavailable')}>
            {metrics.modelTimeMs !== null ? formatDuration(metrics.modelTimeMs) : t('Not measured yet')}
          </span>
        </div>
        <div className="usage-panel__row">
          <span>{t('Tool execution time')}</span>
          <span title={`${metrics.timedToolCalls}/${metrics.stepCount} ${t('tool calls timed')}`}>
            {metrics.toolTimeMs !== null ? formatDuration(metrics.toolTimeMs) : t('Not measured yet')}
          </span>
        </div>
        <div className="usage-panel__row">
          <span>{t('Average TTFT')}</span>
          <span title={t('Average of recorded runs; earlier history may be unavailable')}>
            {metrics.averageTtftMs !== null ? formatDuration(metrics.averageTtftMs) : t('Not measured yet')}
          </span>
        </div>
        <div className="usage-panel__row">
          <span>{t('Average output speed (TPS)')}</span>
          <span>
            {metrics.tps !== null ? `${formatNumber(metrics.tps)} ${t('tok/s')}` : '—'}
          </span>
        </div>
      </div>
    </div>
  )
}
