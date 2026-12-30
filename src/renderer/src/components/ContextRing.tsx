import { memo, useEffect, useId, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { ContextBreakdown, SessionContextSnapshot } from '@shared/types'
import { resolveSavedModel } from '@shared/provider-models'
import { isSideSessionKey } from '@shared/side-chat'
import { useAppStore } from '../store/useAppStore'
import { readSessionViewSlice, useConversationScope } from '../lib/conversation-scope'
import { contextReading, type ContextReading } from '../lib/context-reading'
import { formatTokens } from '../lib/format'
import { useT } from '../lib/i18n'
import { Popover } from './Popover'
import { ContextCard } from './ContextCard'

/**
 * The reading behind the ring: Claude's context card, over Pi's measurements.
 *
 * The snapshot is read when the popover opens — the ring already has Pi's
 * window reading from the store, but the category split needs the session's
 * entries. A failed read keeps the summary and offers a retry; the Session
 * context page in the tool panel is where the entries themselves live.
 */
function ContextDetail({
  sessionKey,
  reading,
  breakdown
}: {
  sessionKey: string
  reading: ContextReading
  breakdown?: ContextBreakdown
}) {
  const [snapshot, setSnapshot] = useState<SessionContextSnapshot>()
  const [loading, setLoading] = useState(Boolean(sessionKey))
  const [failed, setFailed] = useState(false)
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    if (!sessionKey) {
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setFailed(false)
    window.pi.sessions
      .context(sessionKey, { retainRecords: false })
      .then((result) => {
        if (cancelled) return
        // A live snapshot is drawn from Pi's own messages; the statistics the
        // card prints come from the store, so ask for the freshest reading.
        if (result.source === 'live') useAppStore.getState().refreshLiveStats(sessionKey)
        setSnapshot(result)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [sessionKey, refresh])

  return (
    <ContextCard
      reading={reading}
      breakdown={breakdown}
      snapshot={snapshot}
      loading={loading}
      failed={failed}
      onRetry={() => setRefresh(refresh + 1)}
    />
  )
}

/**
 * How full the context window is, as a ring plus its percentage.
 *
 * The arc is the reading and the number beside it says the same thing in
 * digits; one colour, the foreground of the gauge, so the length is what is
 * seen — there is no amber or red state to decode. The reading itself comes
 * from `lib/context-reading.ts`, so a conversation with no live process still
 * shows the transcript's estimate instead of an empty arc at 0%.
 *
 * The ring is the usage line's door into the context: pressing it opens the
 * same breakdown the Session context page explains, split into its measured
 * categories. The page itself keeps the entries and their resource detail.
 */
export const ContextRing = memo(function ContextRing({
  sessionKey: explicitSessionKey
}: {
  sessionKey?: string
} = {}) {
  const scope = useConversationScope()
  // Subscribe narrowly so 60fps streaming text deltas in `state.items` do not
  // re-render the ring or rescan the transcript on every animation frame.
  const {
    sessionKey: resolvedKey,
    stats,
    contextBreakdown,
    liveModel,
    models,
    lastAssistantUsage,
    lastCompletedAssistantId
  } = useAppStore(
    useShallow((state) => {
      const slice = readSessionViewSlice(state, scope, explicitSessionKey)
      let usage: unknown
      let completedId: string | undefined
      for (let index = slice.items.length - 1; index >= 0; index -= 1) {
        const item = slice.items[index]
        if (item.kind !== 'assistant') continue
        if (usage === undefined && item.usage) usage = item.usage
        if (completedId === undefined && !item.streaming) completedId = item.id
        if (usage !== undefined && completedId !== undefined) break
      }
      return {
        sessionKey: explicitSessionKey ?? slice.sessionKey,
        stats: slice.stats,
        contextBreakdown: slice.contextBreakdown,
        liveModel: slice.piState?.model,
        models: slice.models.length > 0 ? slice.models : state.models,
        lastAssistantUsage: usage,
        lastCompletedAssistantId: completedId
      }
    })
  )
  const isSide = Boolean(resolvedKey && isSideSessionKey(resolvedKey))
  const showContextUsage = useAppStore((state) => state.settings.showContextUsage !== false)
  const catalogModels = useAppStore((state) => state.catalogModels)
  const sideOverride = useAppStore((state) =>
    resolvedKey ? state.sideModelOverrides?.[resolvedKey] : undefined
  )
  const mainLiveModel = useAppStore((state) => state.piState?.model)
  const savedModel = useAppStore((state) => state.settings.model)
  const savedProvider = useAppStore((state) => state.settings.provider)
  const t = useT()
  const panelId = useId()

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

  // Pi's own `contextWindow` outranks the saved model: the reading mixes Pi's
  // `percent` with the window, so a stale saved model would print a
  // percentage that does not match the tokens and window beside it.
  const reportedWindow = stats?.contextUsage?.contextWindow
  const modelWindow = reportedWindow ? undefined : fallbackModel

  // Recompute only when usage/completed-message/stat/model inputs change rather
  // than re-scanning the transcript on every streamed text delta frame.
  const reading = useMemo(
    () =>
      showContextUsage
        ? contextReading({
            stats,
            items: readSessionViewSlice(useAppStore.getState(), scope, explicitSessionKey).items,
            model: liveModel,
            fallbackModel: modelWindow
          })
        : null,
    [
      showContextUsage,
      scope,
      explicitSessionKey,
      resolvedKey,
      stats,
      lastAssistantUsage,
      lastCompletedAssistantId,
      liveModel,
      modelWindow
    ]
  )

  if (!showContextUsage || !reading) return null

  const percent = reading.percent
  // The arc and the label both need the percentage; without one there is
  // nothing to draw and the label is a dash, never a fake 0%.
  const known = percent !== null
  const clamped = known ? Math.max(0, Math.min(100, percent)) : 0
  const percentText = known ? `${Math.round(percent)}%` : '—'

  const title = known
    ? `${t('Context window')}: ${formatTokens(reading.tokens)} / ${formatTokens(
        reading.contextWindow
      )} (${Math.round(percent)}%)`
    : t('Waiting for Pi statistics')

  return (
    <Popover
      placement="top"
      align="right"
      width={340}
      maxHeight={520}
      className="usage-popover context-popover"
      panelId={panelId}
      panelRole="dialog"
      panelLabel={t('Context')}
      focusPanel
      renderTrigger={({ open, toggle }) => (
        <button
          type="button"
          className="context-ring"
          data-empty={known ? undefined : 'true'}
          data-active={open || undefined}
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-controls={open ? panelId : undefined}
          aria-label={title}
          title={title}
          onClick={toggle}
        >
          <span className="context-ring__svg" aria-hidden="true">
            <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
              <circle className="context-ring__track" cx="10" cy="10" r="7.6" />
              <circle
                className="context-ring__value"
                cx="10"
                cy="10"
                r="7.6"
                // Circumference of r=7.6 is ~47.75; the dash offset is what
                // paints the arc, and the rotation starts it at twelve.
                strokeDasharray="47.75"
                strokeDashoffset={47.75 * (1 - clamped / 100)}
              />
            </svg>
          </span>
          <span className="context-ring__label">{percentText}</span>
        </button>
      )}
    >
      {() => (
        <ContextDetail
          // A session switch must not keep the old conversation's snapshot
          // under the new headline; a new key remounts the card's state.
          key={resolvedKey ?? ''}
          sessionKey={resolvedKey ?? ''}
          reading={reading}
          breakdown={contextBreakdown}
        />
      )}
    </Popover>
  )
})
