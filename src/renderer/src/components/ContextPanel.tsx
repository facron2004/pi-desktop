import { useId, useMemo, type ReactNode } from 'react'
import type { ContextBreakdown } from '@shared/types'
import { resolveSavedModel } from '@shared/provider-models'
import { isSideSessionKey } from '@shared/side-chat'
import { useAppStore } from '../store/useAppStore'
import { readSessionViewSlice, useConversationScope, useSessionMetaSlice } from '../lib/conversation-scope'
import { useT } from '../lib/i18n'
import { formatNumber } from '../lib/intl'
import { contextReading, alignBreakdown, contextShares, type ContextShareKind } from '../lib/context-reading'

/* The right panel owns refresh and renders the breakdown and details from one reading. */
export function ContextPanel({
  sessionKey: explicitSessionKey,
  reading = false,
  renderDetails
}: {
  sessionKey?: string
  reading?: boolean
  renderDetails?: (breakdown: ContextBreakdown | undefined, tokens: number | null) => ReactNode
} = {}) {
  const scope = useConversationScope()
  const slice = useSessionMetaSlice(explicitSessionKey)
  const resolvedKey = explicitSessionKey ?? slice.sessionKey
  const isSide = Boolean(resolvedKey && isSideSessionKey(resolvedKey))
  const stats = slice.stats
  const contextBreakdown = slice.contextBreakdown
  const piState = slice.piState
  const activeToolsRevision = useAppStore((state) =>
    isSide ? state.sideToolsRevision : state.activeToolsRevision
  )
  const mainModels = useAppStore((state) => state.models)
  const models = slice.models.length > 0 ? slice.models : mainModels
  const catalogModels = useAppStore((state) => state.catalogModels)
  const sideOverride = useAppStore((state) =>
    resolvedKey ? state.sideModelOverrides?.[resolvedKey] : undefined
  )
  const mainLiveModel = useAppStore((state) => state.piState?.model)
  const savedModel = useAppStore((state) => state.settings.model)
  const savedProvider = useAppStore((state) => state.settings.provider)
  const t = useT()

  // A conversation with no process has no `piState.model`, so the saved model
  // supplies the window. The live model list wins when Pi has published one;
  // the catalog is what a cold chat has.
  const fallbackModel = useMemo(() => {
    const pool = models.length ? models : catalogModels
    if (isSide) {
      if (sideOverride) {
        const resolved = resolveSavedModel(sideOverride.spec, sideOverride.provider, pool)
        if (resolved) return resolved
      }
      if (mainLiveModel?.id && mainLiveModel.provider) return mainLiveModel
    }
    return resolveSavedModel(savedModel, savedProvider, pool)
  }, [isSide, sideOverride, mainLiveModel, savedModel, savedProvider, models, catalogModels])

  const current = useMemo(
    () =>
      contextReading({
        stats,
        items: readSessionViewSlice(useAppStore.getState(), scope, explicitSessionKey).items,
        model: piState?.model,
        fallbackModel
      }),
    [
      stats,
      scope,
      explicitSessionKey,
      resolvedKey,
      slice.hasItems,
      slice.run.turns,
      slice.run.settled,
      activeToolsRevision,
      piState?.model,
      fallbackModel
    ]
  )

  const clamped = current.percent === null ? 0 : Math.max(0, Math.min(100, current.percent))
  const displayTokens = (value: number | null) =>
    value === null ? '—' : formatNumber(value)
  const percent = current.percent === null ? '—'
    : current.percent > 0 && current.percent < 0.01 ? '<0.01%'
    : `${Number(current.percent.toFixed(2))}%`

  // The split was taken at one moment and the reading is the newest one. Printed
  // as stored, the three rows added up to a number the header never showed, so
  // the shares are applied to the reading on screen — the rows and the headline
  // then describe the same window.
  const breakdown = useMemo(
    () => alignBreakdown(contextBreakdown, current.tokens),
    [contextBreakdown, current.tokens]
  )
  const rescaled = Boolean(
    breakdown &&
      contextBreakdown &&
      (breakdown.systemPrompt !== contextBreakdown.systemPrompt ||
        breakdown.toolDefinitions !== contextBreakdown.toolDefinitions ||
        breakdown.conversationMessages !== contextBreakdown.conversationMessages)
  )
  const breakdownHint = rescaled
    ? t('Category shares applied to the reading above; each value is approximate.')
    : t(
        contextBreakdown?.source === 'request'
          ? 'Estimated from the provider request; category values are approximate.'
          : 'Estimated from the saved session; category values are approximate.'
      )

  // The reading's own bar, split: the filled part is the used context against
  // the window, and each category takes its part of that fill. A split that
  // does not account for the whole reading (prompt scaffolding only) is not
  // painted as a category: the fill falls back to its own accent ink, exactly
  // as it looked before the bar could be split. `painted` is the share of the
  // reading the rows explain; the segments are normalised by it so the fill is
  // fully tiled and no stray accent sliver is left at its end.
  const shares = useMemo(() => contextShares(breakdown, current.tokens), [breakdown, current.tokens])
  const painted = shares.reduce((sum, share) => sum + share.share, 0)
  const split = painted >= 0.995

  // The legend states what each segment of the fill is worth: the share is
  // that row's part of the fill, the same number the bar draws. A split that
  // stops short of the reading prints none — its rows do not add up to the
  // fill, so a percentage beside them would describe a whole they are not.
  const shareLabels = useMemo(() => {
    const labels: Partial<Record<ContextShareKind, string>> = {}
    if (!split) return labels
    for (const { kind, share } of shares) {
      const value = (share / painted) * 100
      labels[kind] = value > 0 && value < 0.1 ? '<0.1%' : `${Number(value.toFixed(1))}%`
    }
    return labels
  }, [shares, painted, split])

  const breakdownTokens = (value: number | null | undefined) =>
    value == null ? '—' : `~${formatNumber(value)}`
  const sourceNoteId = useId()
  const breakdownNoteId = useId()
  const sourceLabel = t(current.source === 'pi' ? 'From the live session' : 'Estimated from the transcript')

  return (
    <>
      <div className="ctx__overview">
        <div className="ctx__head">
          <div className="ctx__headline" role="group" aria-label={t('Context window')}>
            <span className="ctx__title">
              <span className="ctx__label">{t('Context used')}</span>
              <strong
                className="ctx__percent"
                data-empty={current.percent === null ? 'true' : undefined}
              >
                {percent}
              </strong>
            </span>
            <span
              className="ctx__total"
              title={sourceLabel}
              aria-describedby={current.tokens !== null ? sourceNoteId : undefined}
            >
              {current.tokens === null ? '—' : `~${displayTokens(current.tokens)}`}
              {' / '}{displayTokens(current.contextWindow)}
            </span>
          </div>
        </div>
        <span className="ctx__bar" aria-hidden="true">
          <span className="ctx__fill" style={{ width: `${clamped}%` }}>
            {split
              ? shares.map(({ kind, share }) => (
                  <span
                    key={kind}
                    className="ctx__segment"
                    data-kind={kind}
                    style={{ flexGrow: share / painted }}
                  />
                ))
              : null}
          </span>
        </span>
        <div
          className="ctx__breakdown"
          role="group"
          aria-label={t('Context breakdown')}
          aria-describedby={breakdownNoteId}
          title={breakdownHint}
        >
          <div className="ctx__breakdown-row">
            <span className="ctx__swatch" data-kind="system" aria-hidden="true" />
            <span className="ctx__breakdown-name">{t('System prompt')}</span>
            <span className="ctx__breakdown-value">{breakdownTokens(breakdown?.systemPrompt)}</span>
            <span className="ctx__breakdown-share">{shareLabels.system}</span>
          </div>
          <div className="ctx__breakdown-row">
            <span className="ctx__swatch" data-kind="tools" aria-hidden="true" />
            <span className="ctx__breakdown-name">{t('Tool definitions')}</span>
            <span className="ctx__breakdown-value">{breakdownTokens(breakdown?.toolDefinitions)}</span>
            <span className="ctx__breakdown-share">{shareLabels.tools}</span>
          </div>
          <div className="ctx__breakdown-row">
            <span className="ctx__swatch" data-kind="messages" aria-hidden="true" />
            <span className="ctx__breakdown-name">{t('Conversation messages')}</span>
            <span className="ctx__breakdown-value">
              {breakdownTokens(breakdown?.conversationMessages)}
            </span>
            <span className="ctx__breakdown-share">{shareLabels.messages}</span>
          </div>
        </div>
        <p className="ctx__note" id={breakdownNoteId}>{breakdownHint}</p>
        {current.contextWindow !== null && current.tokens !== null ? (
          <div className="ctx__remaining" id={sourceNoteId}>
            <span>
              {t('Remaining tokens')} ·{' '}
              <strong>{formatNumber(Math.max(0, current.contextWindow - current.tokens))}</strong>
            </span>
            <span>{sourceLabel}</span>
          </div>
        ) : current.tokens !== null ? (
          <p className="ctx__note" id={sourceNoteId}>{sourceLabel}</p>
        ) : null}
        {reading ? (
          <p className="ctx__hint" role="status">{t('Reading Pi statistics…')}</p>
        ) : current.tokens === null ? (
          <p className="ctx__hint" role="status">
            {t('Pi has not reported statistics for this conversation yet.')}
          </p>
        ) : null}
      </div>
      {renderDetails?.(breakdown, current.tokens)}
    </>
  )
}
