import { useCallback, useRef, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { isSideSessionKey } from '@shared/side-chat'
import { useAppStore } from '../store/useAppStore'
import { useSessionMetaSlice } from '../lib/conversation-scope'
import { useT } from '../lib/i18n'
import { resolveThinkingLevel } from '../lib/thinking'

/**
 * The reasoning effort card with stepped capsule slider.
 *
 * Compact & refined design:
 * - Centered level title in bold accent color
 * - Clickable model switch subtitle
 * - Stepped capsule slider when the model offers more than one effort
 * - At the highest step streams of light cross the fill
 * - A single effort has nothing to slide: one tick, no track
 */

const LEVEL_LABELS: Record<string, string> = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Xhigh',
  max: 'Max'
}

const LEVEL_HINTS: Record<string, string> = {
  off: 'No reasoning',
  minimal: 'Fastest, shortest reasoning',
  low: 'Fast, light reasoning',
  medium: 'Balanced speed and depth',
  high: 'Thorough reasoning',
  xhigh: 'Deepest reasoning',
  max: 'Maximum reasoning effort'
}

function levelLabel(level: string): string {
  return LEVEL_LABELS[level.toLowerCase()] ?? level.charAt(0).toUpperCase() + level.slice(1)
}

function levelHint(level: string): string {
  return LEVEL_HINTS[level.toLowerCase()] ?? 'Pi decides the effort'
}

export function EffortSlider({
  disabled = false,
  modelLabel,
  availableLevels,
  levelsLoading = false,
  onOpenModelList,
  onBusyChange,
  sessionKey,
  rememberDefaults
}: {
  disabled?: boolean
  modelLabel?: string
  availableLevels: string[]
  levelsLoading?: boolean
  onOpenModelList?: () => void
  onBusyChange: (busy: boolean) => void
  sessionKey?: string
  rememberDefaults?: boolean
}) {
  const slice = useSessionMetaSlice(sessionKey)
  const isSide = Boolean(sessionKey && isSideSessionKey(sessionKey))
  const piState = slice.piState
  const liveLevel = piState?.thinkingLevel
  const sideOverrideLevel = useAppStore((state) =>
    sessionKey ? state.sideThinkingOverrides?.[sessionKey] : undefined
  )
  const mainLiveLevel = useAppStore((state) => state.piState?.thinkingLevel)
  const savedLevel = useAppStore((state) => state.settings.thinkingLevel)
  const fallbackLevel = isSide
    ? (sideOverrideLevel ?? mainLiveLevel ?? savedLevel)
    : savedLevel
  const levels = availableLevels
  // A saved level can belong to another model. Never position the slider on a
  // level this model does not offer; fall back to the closest supported one.
  const current =
    liveLevel || fallbackLevel
      ? resolveThinkingLevel(levels, liveLevel, fallbackLevel)
      : undefined
  const setThinkingLevel = useAppStore((state) => state.setThinkingLevel)
  const ready = slice.status.phase === 'ready' || isSide || availableLevels.length > 0
  const t = useT()

  const trackRef = useRef<HTMLDivElement>(null)
  const isDraggingRef = useRef(false)
  const busyRef = useRef(false)
  const previewIndexRef = useRef<number | null>(null)
  const queuedIndexRef = useRef<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)
  const [dragRatio, setDragRatio] = useState<number | null>(null)

  const last = Math.max(0, levels.length - 1)
  const levelsRef = useRef(levels)
  levelsRef.current = levels
  const onlyLevel = levels.length === 1 ? levels[0] : undefined
  // A lone level is already the choice. Matching it exactly means the click
  // already happened (or the session restored it); anything else is one click.
  const onlyApplied = Boolean(
    onlyLevel &&
      ((liveLevel && liveLevel.toLowerCase() === onlyLevel.toLowerCase()) ||
        (!piState && fallbackLevel && fallbackLevel.toLowerCase() === onlyLevel.toLowerCase()))
  )
  const applyOnly = useCallback(async () => {
    if (!onlyLevel || onlyApplied || busyRef.current || !ready || disabled) return
    busyRef.current = true
    setBusy(true)
    onBusyChange(true)
    try {
      await setThinkingLevel(
        onlyLevel,
        sessionKey ? { sessionKey, rememberDefaults } : undefined
      )
    } finally {
      busyRef.current = false
      setBusy(false)
      onBusyChange(false)
    }
  }, [disabled, onlyApplied, onlyLevel, onBusyChange, ready, rememberDefaults, sessionKey, setThinkingLevel])
  const hasSelection = current !== undefined || previewIndex !== null
  const currentIndex = current
    ? Math.max(0, levels.findIndex((level) => level === current))
    : Math.floor(last / 2)
  const index = previewIndex ?? currentIndex
  const interactive = ready && !disabled && levels.length > 1
  const interactiveRef = useRef(interactive)
  interactiveRef.current = interactive
  const shownLevel = previewIndex === null ? current : levels[previewIndex]
  const label = shownLevel ? t(levelLabel(shownLevel)) : t('Automatic (Pi default)')
  const activeRatio = dragRatio !== null ? dragRatio : last > 0 && hasSelection ? index / last : 0
  const modelButtonTitle = modelLabel ? `${t('Select model')}: ${modelLabel}` : t('Select model')

  const commit = useCallback(
    async (next: number) => {
      if (!interactiveRef.current) {
        previewIndexRef.current = null
        setPreviewIndex(null)
        setDragRatio(null)
        return
      }
      const clamped = Math.max(0, Math.min(last, next))
      if (busyRef.current) {
        // Coalesce rapid consecutive keyboard/pointer steps while IPC is in flight
        // so only the latest target is dispatched once the current request finishes.
        queuedIndexRef.current = clamped
        return
      }
      const startLevelsKey = levelsRef.current.join('\0')
      const initialLevel = levelsRef.current[clamped]
      if (!initialLevel || initialLevel === current) {
        previewIndexRef.current = null
        setPreviewIndex(null)
        setDragRatio(null)
        return
      }
      busyRef.current = true
      setBusy(true)
      onBusyChange(true)
      let targetIndex: number | null = clamped
      let lastSent: string | undefined = current
      try {
        while (targetIndex !== null) {
          if (!interactiveRef.current || levelsRef.current.join('\0') !== startLevelsKey) break
          const level = levelsRef.current[targetIndex]
          if (level && level !== lastSent) {
            lastSent = level
            await setThinkingLevel(
              level,
              sessionKey ? { sessionKey, rememberDefaults } : undefined
            )
          }
          targetIndex = queuedIndexRef.current
          queuedIndexRef.current = null
        }
      } finally {
        queuedIndexRef.current = null
        busyRef.current = false
        setBusy(false)
        if (!isDraggingRef.current) {
          previewIndexRef.current = null
          setPreviewIndex(null)
          setDragRatio(null)
        }
        onBusyChange(false)
      }
    },
    [current, last, onBusyChange, rememberDefaults, sessionKey, setThinkingLevel]
  )

  const fromPointer = (clientX: number): { ratio: number; index: number } => {
    const track = trackRef.current
    if (!track || last < 1) return { ratio: 0, index: 0 }
    const box = track.getBoundingClientRect()
    const thumbRadius = 12
    const availableWidth = box.width - thumbRadius * 2
    if (availableWidth <= 0) return { ratio: 0, index: 0 }
    const relX = clientX - box.left - thumbRadius
    const ratio = Math.max(0, Math.min(1, relX / availableWidth))
    const stepIndex = Math.round(ratio * last)
    return { ratio, index: stepIndex }
  }

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !interactive) return
    event.preventDefault()
    event.currentTarget.focus()
    event.currentTarget.setPointerCapture(event.pointerId)
    isDraggingRef.current = true
    const { ratio, index: nextIndex } = fromPointer(event.clientX)
    setDragRatio(ratio)
    previewIndexRef.current = nextIndex
    setPreviewIndex(nextIndex)
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingRef.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return
    const { ratio, index: nextIndex } = fromPointer(event.clientX)
    setDragRatio(ratio)
    previewIndexRef.current = nextIndex
    setPreviewIndex(nextIndex)
  }

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingRef.current) return
    isDraggingRef.current = false
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // Ignore
    }
    const { index: nextIndex } = fromPointer(event.clientX)
    setDragRatio(null)
    previewIndexRef.current = nextIndex
    setPreviewIndex(nextIndex)
    void commit(nextIndex)
  }

  const handlePointerCancel = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingRef.current) return
    isDraggingRef.current = false
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // Ignore
    }
    setDragRatio(null)
    previewIndexRef.current = null
    setPreviewIndex(null)
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const key = event.key
    const baseIndex = previewIndexRef.current ?? currentIndex
    let next: number | undefined
    if (key === 'ArrowRight' || key === 'ArrowUp') {
      next = baseIndex + 1
    } else if (key === 'ArrowLeft' || key === 'ArrowDown') {
      next = baseIndex - 1
    } else if (key === 'Home') {
      next = 0
    } else if (key === 'End') {
      next = last
    }
    if (next === undefined) return
    event.preventDefault()
    event.stopPropagation()
    if (!interactive) return
    const clamped = Math.max(0, Math.min(last, next))
    setDragRatio(null)
    previewIndexRef.current = clamped
    setPreviewIndex(clamped)
    void commit(clamped)
  }

  if (levels.length === 0) {
    // No reading has produced a level list: the conversation has not asked Pi
    // yet, or neither Pi nor the model catalogue knows this model. The card must
    // not turn that into a verdict about the model — `piState` is not an answer,
    // it is what the picker painted to answer a click (`setModel` writes the
    // model before Pi hears it), and a model that genuinely cannot reason comes
    // back as `off` and is drawn by the single-level branch below. Reading the
    // paint as an answer is what made this card say "No reasoning" and "This
    // model has no reasoning levels" for a model that does reason.
    const coldTitle = fallbackLevel ? t(levelLabel(fallbackLevel)) : t('Automatic (Pi default)')
    const coldOff = !fallbackLevel || fallbackLevel.toLowerCase() === 'off'
    return (
      <div className="effort-card">
        <div className="effort-card__header">
          <div className="effort-card__title" data-off={coldOff ? 'true' : undefined}>
            {levelsLoading ? coldTitle : t('Unavailable')}
          </div>
          <button
            type="button"
            className="effort-card__model-btn"
            onClick={onOpenModelList}
            disabled={disabled}
            title={modelButtonTitle}
          >
            <span className="effort-card__model-name">{modelLabel || t('Select model')}</span>
            <ChevronRight size={12} className="effort-card__model-chevron" />
          </button>
        </div>
        <div className="effort-card__empty-hint">
          {levelsLoading
            ? t('Loading model reasoning levels…')
            : t('No reasoning levels available for this model.')}
        </div>
      </div>
    )
  }

  const isOff = shownLevel?.toLowerCase() === 'off'
  const singleNeedsClick = Boolean(onlyLevel) && !onlyApplied && ready && !disabled
  const atPeak = hasSelection && index === last && !isOff
  const fillWidth = !hasSelection
    ? '0%'
    : last > 0
      ? activeRatio <= 0.001
        ? '0%'
        : activeRatio >= 0.999
          ? '100%'
          : `calc(12px + (100% - 24px) * ${activeRatio})`
      : '100%'
  const thumbLeft = last > 0 ? `calc(12px + (100% - 24px) * ${hasSelection ? activeRatio : 0.5})` : '50%'

  return (
    <div className="effort-card" data-single={onlyLevel ? 'true' : undefined}>
      <div className="effort-card__header">
        <div className="effort-card__title" data-off={isOff ? 'true' : undefined}>
          {label}
        </div>
        <button
          type="button"
          className="effort-card__model-btn"
          onClick={onOpenModelList}
          disabled={disabled}
          title={modelButtonTitle}
        >
          <span className="effort-card__model-name">{modelLabel || t('Select model')}</span>
          <ChevronRight size={12} className="effort-card__model-chevron" />
        </button>
      </div>

      {onlyLevel ? (
        <button
          type="button"
          className="effort-card__point"
          aria-label={label}
          title={t(levelHint(onlyLevel))}
          disabled={!singleNeedsClick || busy}
          onClick={() => {
            if (singleNeedsClick) void applyOnly()
          }}
        >
          <span className="effort-card__dot" data-filled="false" aria-hidden="true" />
        </button>
      ) : (
        <div
          ref={trackRef}
          className="effort-card__slider"
          data-disabled={interactive ? undefined : 'true'}
          data-dragging={dragRatio !== null ? 'true' : undefined}
          data-peak={atPeak ? 'true' : undefined}
          role="slider"
          tabIndex={ready && !disabled && levels.length > 1 ? 0 : -1}
          aria-label={t('Reasoning effort')}
          aria-valuemin={0}
          aria-valuemax={Math.max(0, last)}
          aria-valuenow={index}
          aria-valuetext={label}
          aria-disabled={!interactive}
          aria-busy={busy || undefined}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onKeyDown={handleKeyDown}
          title={shownLevel ? t(levelHint(shownLevel)) : undefined}
        >
          <div className="effort-card__track">
            <div className="effort-card__fill" style={{ width: fillWidth }} />
            {atPeak ? (
              <span className="effort-card__meteors" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
            ) : null}
            {levels.map((lvl, i) => {
              const dotPosition = last > 0 ? `calc(12px + (100% - 24px) * ${i / last})` : '50%'
              const filled = hasSelection && activeRatio > 0.001 && i <= index
              return (
                <span
                  key={lvl}
                  className="effort-card__dot"
                  data-filled={filled ? 'true' : 'false'}
                  style={{ left: dotPosition }}
                  aria-hidden="true"
                />
              )
            })}
          </div>
          <div className="effort-card__thumb" style={{ left: thumbLeft }} aria-hidden="true" />
        </div>
      )}
    </div>
  )
}
