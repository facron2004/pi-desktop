import { Activity, Sigma, Zap } from 'lucide-react'
import { memo, useMemo } from 'react'
import { useAppStore, type AppStore } from '../store/useAppStore'
import { readSessionViewSlice, useConversationScope, type SessionViewSlice } from '../lib/conversation-scope'
import { sessionMetrics } from '../lib/session-metrics'
import { formatTokens } from '../lib/format'
import { useT } from '../lib/i18n'
import { formatNumber } from '../lib/intl'
import { readSessionTiming } from '../lib/session-timing'
import type { AssistantItem, ThreadItem } from '../lib/thread'
import { ContextRing } from './ContextRing'
import { Popover } from './Popover'
import { GenerationPanel, UsagePanel } from './UsagePanel'
import '../styles/usage-bar.css'

interface TailAssistantCache {
  length: number
  lastCompleted: AssistantItem | undefined
}

// Keyed by the penultimate item so 60fps streaming text deltas on the trailing
// assistant message resolve in O(1) without walking `items`.
const tailAssistantCache = new WeakMap<ThreadItem, TailAssistantCache>()

function inspectUsageItems(items: readonly ThreadItem[]): {
  hasAssistant: boolean
  hasStreamingAssistant: boolean
  lastCompleted: AssistantItem | undefined
} {
  const length = items.length
  if (length === 0) {
    return { hasAssistant: false, hasStreamingAssistant: false, lastCompleted: undefined }
  }
  const last = items[length - 1]
  if (last.kind === 'assistant' && last.streaming) {
    if (length === 1) {
      return { hasAssistant: true, hasStreamingAssistant: true, lastCompleted: undefined }
    }
    const prev = items[length - 2]
    const cached = tailAssistantCache.get(prev)
    if (cached && cached.length === length) {
      return {
        hasAssistant: true,
        hasStreamingAssistant: true,
        lastCompleted: cached.lastCompleted
      }
    }
    let lastCompleted: AssistantItem | undefined
    for (let index = length - 2; index >= 0; index -= 1) {
      const item = items[index]
      if (item.kind === 'assistant' && !item.streaming) {
        lastCompleted = item
        break
      }
    }
    tailAssistantCache.set(prev, { length, lastCompleted })
    return { hasAssistant: true, hasStreamingAssistant: true, lastCompleted }
  }
  let lastCompleted: AssistantItem | undefined
  let hasAssistant = false
  let hasStreamingAssistant = false
  for (let index = length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item.kind !== 'assistant') continue
    hasAssistant = true
    if (item.streaming) {
      hasStreamingAssistant = true
    } else if (!lastCompleted) {
      lastCompleted = item
      break
    }
  }
  return { hasAssistant, hasStreamingAssistant, lastCompleted }
}

function usageMetricsSignature(slice: SessionViewSlice, state: AppStore): string {
  const { hasAssistant, hasStreamingAssistant, lastCompleted } = inspectUsageItems(slice.items)
  const toolsRev = slice.surface === 'side' ? state.sideToolsRevision : state.activeToolsRevision
  const run = slice.run
  return [
    slice.sessionKey,
    toolsRev,
    slice.items.length,
    hasAssistant ? 1 : 0,
    hasStreamingAssistant ? 1 : 0,
    lastCompleted?.id ?? '',
    lastCompleted?.durationMs ?? '',
    lastCompleted?.usage?.totalTokens ?? '',
    run.phase,
    run.settled ? 1 : 0,
    run.turns,
    run.durationMs ?? '',
    run.ttftMs ?? '',
    run.generationMs ?? '',
    run.messageGenerationBaseMs ?? '',
    run.runId ?? '',
    hasStreamingAssistant ? '' : (run.lastTokenAt ?? ''),
    slice.hydrating ? 1 : 0,
    slice.historyTruncated ? 1 : 0,
    // The shared timing store can merge records after this panel was drawn
    // (a startup sync, a dev/server origin hand-off); it must read them again.
    state.timingRevision ?? 0
  ].join('\u0000')
}

/**
 * The compact reading centred under the composer once a conversation has an
 * answer: turn/step counts and generation speed, then token usage and cache hit
 * rate, then context.
 *
 * Session statistics and usage are separate controls because they describe
 * different scopes. Their order follows the status line in the reference UI.
 *
 * Each control wears one glyph, and it is the same drawing as the title of the
 * card it opens — the mark on a trigger and the mark on the panel are one
 * vocabulary, the way a tool row and its question card share one. A reading
 * that is a different *kind* from its sibling (the rate, beside the counts)
 * carries a glyph of its own, so the number is labelled where it stands.
 *
 * Every face here was picked by looking at it at 12px, not at 24: `Gauge`,
 * `Database`, `Coins` and `Rabbit` all collapse there (a dial becomes a
 * broken circle, a cylinder three ridges, two coins one blob), while
 * `Activity`, `Zap` and `Sigma` are single strokes that stay legible. `Sigma`
 * is the total the token figure is; `Hash` before it read as a hashtag, which
 * names nothing.
 *
 * It is a running summary of the conversation: the counts and tokens are
 * printed while a turn is still going, because the reader comparing a long run
 * should not lose the figures they were watching. The speed reading keeps its
 * slot when no rate has been measured yet and prints "— tok/s": the unit is
 * what stops the dash being read as a stray separator, and keeping the slot is
 * what stops the centred line jumping sideways when the first rate arrives.
 * The context ring is the live gauge of the window the next prompt has to fit
 * in.
 *
 * Every value is derived by `lib/session-metrics.ts`; nothing here is stored.
 */
export const UsageBar = memo(function UsageBar({
  sessionKey: explicitSessionKey
}: {
  sessionKey?: string
} = {}) {
  // Text deltas do not change usage. Subscribe only to stats and a compact
  // revision signature that omits live streaming text deltas, so UsageBar does
  // not re-render or walk the transcript at 60fps while a reply streams.
  const scope = useConversationScope()
  const stats = useAppStore((state) => readSessionViewSlice(state, scope, explicitSessionKey).stats)
  const metricsSig = useAppStore((state) =>
    usageMetricsSignature(readSessionViewSlice(state, scope, explicitSessionKey), state)
  )
  const t = useT()

  const { sessionKey, hasAssistant, hasConversation, metrics } = useMemo(() => {
    const slice = readSessionViewSlice(useAppStore.getState(), scope, explicitSessionKey)
    const key = explicitSessionKey ?? slice.sessionKey
    const { hasAssistant: foundAssistant } = inspectUsageItems(slice.items)
    return {
      sessionKey: key,
      hasAssistant: foundAssistant,
      // A conversation exists the moment it has a prompt or is being read from
      // disk: the transcript holds it, the run that will answer it is already
      // open, or its history is on the way. A chat with nothing sent yet keeps
      // the composer on the floor.
      hasConversation: slice.items.length > 0 || slice.run.phase !== 'idle' || slice.hydrating,
      metrics: sessionMetrics(
        slice.items,
        stats,
        // A start left on a settled or idle run must not be read as live model
        // time. While a turn is live the line still reports what the
        // conversation has used so far; the model clock waits for the answer.
        { ...slice.run, modelTurnStartedAt: undefined },
        readSessionTiming(key),
        { historyTruncated: slice.historyTruncated }
      )
    }
  }, [scope, explicitSessionKey, stats, metricsSig])
  const hasRun =
    hasAssistant || (stats?.tokens.total ?? 0) > 0
  if (!hasRun) {
    // The reading arrives with the first answer, and the composer above it must
    // not move when it does: a turn waiting for its first token sat on the
    // window's floor and then jumped up by this line's height. A conversation
    // therefore holds the line from the moment it has a prompt (or is loading
    // its history), as a placeholder with the same box the reading will take.
    return hasConversation ? <div className="usage-placeholder" aria-hidden="true" /> : null
  }
  const countLabel =
    t('turns') === '轮'
      ? `${metrics.turnCount}轮 ${metrics.stepCount}步`
      : `${metrics.turnCount} ${metrics.turnCount === 1 ? t('turn') : t('turns')} · ${metrics.stepCount} ${t('steps')}`

  return (
    <div className="usage-bar" role="group" aria-label={t('Usage')}>
      <Popover
        placement="top"
        align="left"
        width={250}
        className="usage-popover"
        renderTrigger={({ open, toggle }) => (
          <button
            type="button"
            className="usage-bar__control usage-bar__generation"
            data-active={open || undefined}
            aria-expanded={open}
            aria-label={t('Session statistics')}
            title={t('Session statistics')}
            onClick={toggle}
          >
            <span className="usage-bar__item" title={t('Session statistics')}>
              <Activity className="usage-bar__icon" size={12} aria-hidden="true" />
              {countLabel}
            </span>
            <span className="usage-bar__dot" aria-hidden="true">·</span>
            <span className="usage-bar__item" title={t('Output tokens per second')}>
              <Zap className="usage-bar__icon" size={12} aria-hidden="true" />
              {metrics.tps !== null ? (
                <>
                  <strong>{formatNumber(metrics.tps)}</strong> {t('tok/s')}
                </>
              ) : (
                // The slot is kept, and the unit with it: a bare "—" after the
                // separator read as a second separator, and dropping the whole
                // reading would shift the centred line sideways the moment a
                // run reports its first rate.
                <span className="usage-bar__none">— {t('tok/s')}</span>
              )}
            </span>
          </button>
        )}
      >
        {() => <GenerationPanel metrics={metrics} />}
      </Popover>

      <Popover
        placement="top"
        align="right"
        width={250}
        className="usage-popover"
        renderTrigger={({ open, toggle }) => (
          <button
            type="button"
            className="usage-bar__control usage-bar__summary"
            data-active={open || undefined}
            aria-expanded={open}
            aria-label={t('Usage details')}
            title={t('Usage details')}
            onClick={toggle}
          >
            <span className="usage-bar__item" title={t('Tokens used in this conversation')}>
              <Sigma className="usage-bar__icon" size={12} aria-hidden="true" />
              <span className="usage-bar__label">{t('Tokens')}</span>
              <strong>{formatTokens(metrics.totalTokens)}</strong>
            </span>
            <span className="usage-bar__dot" aria-hidden="true">·</span>
            <span className="usage-bar__item" title={t('Cache hit rate')}>
              <span className="usage-bar__label">{t('Cache')}</span>
              <strong>
                {metrics.cacheHitPercent !== null ? `${metrics.cacheHitPercent}%` : metrics.unknownCacheInput ? t('Unknown') : '—'}
              </strong>
            </span>
          </button>
        )}
      >
        {() => <UsagePanel metrics={metrics} hasLiveStats={Boolean(stats?.tokens.total)} />}
      </Popover>

      {/* The ring owns the window reading, including its percentage label. */}
      <ContextRing sessionKey={sessionKey} />
    </div>
  )
})
