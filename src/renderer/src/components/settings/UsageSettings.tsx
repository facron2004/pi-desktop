import { useCallback, useEffect, useId, useMemo, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, CircleHelp } from 'lucide-react'
import type { AggregatedUsageStats, DailyUsageStat, ModelUsageStat } from '@shared/types'
import { formatCost, formatTokens, formatUsageTokens } from '../../lib/format'
import { useT } from '../../lib/i18n'
import { dateTimeFormat, formatNumber } from '../../lib/intl'
import { errorTextOr } from '../../lib/ipc-error'
import { usageCacheHitPercent, usageDayHitRate, usageLevelScale } from '../../lib/usage-heatmap'
import { useAppStore } from '../../store/useAppStore'
import { Switch } from '../Switch'
import { PageIntro, SettingsGroup, SettingsSelect } from './SettingsShared'

/**
 * A help mark with the app's own bubble. The usage page is read for numbers,
 * and the native title tooltip is both slower and the one chrome the user asked
 * not to see here. The bubble itself is the app's inverted tooltip sheet.
 */
function UsageHint({ text }: { text: string }) {
  const t = useT()
  const tipId = useId()
  const [tip, setTip] = useState<{ x: number; y: number } | null>(null)
  const show = (target: HTMLElement) => {
    const rect = target.getBoundingClientRect()
    setTip({
      x: Math.min(Math.max(rect.left + rect.width / 2, 150), window.innerWidth - 150),
      y: rect.bottom + 8
    })
  }
  useEffect(() => {
    if (!tip) return
    const dismiss = () => setTip(null)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setTip(null)
    }
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [tip])
  return (
    <>
      <button
        type="button"
        className="usage-metric__hint"
        aria-label={t('Show how this is calculated')}
        aria-describedby={tip ? tipId : undefined}
        aria-expanded={Boolean(tip)}
        onClick={(event) => {
          if (tip) setTip(null)
          else show(event.currentTarget)
        }}
        onMouseEnter={(event) => show(event.currentTarget)}
        onMouseLeave={() => setTip(null)}
        onFocus={(event) => show(event.currentTarget)}
        onBlur={() => setTip(null)}
      >
        <CircleHelp size={11} aria-hidden="true" />
      </button>
      {tip
        ? createPortal(
            <div id={tipId} className="usage-tip" role="tooltip" style={{ left: tip.x, top: tip.y }}>
              {text}
            </div>,
            document.body
          )
        : null}
    </>
  )
}

/**
 * A year of days. The main process already buckets 365 of them, so the calendar
 * shows the whole reading instead of the newest ten months of it; the grid takes
 * the page's width and the cell is capped at 12px, so a wider window breathes
 * instead of growing the squares.
 */
const HEATMAP_DAYS = 365

/** Rows the model list shows before it asks to unfold the rest. */
const MODEL_PREVIEW_COUNT = 8

/** `2026-12-10` as a local calendar day, never as a UTC instant. */
function dayOfKey(key: string): Date {
  const [year, month, day] = key.split('-').map(Number)
  return new Date(year, (month ?? 1) - 1, day ?? 1)
}

export function UsageSettings() {
  const settings = useAppStore((state) => state.settings)
  const piState = useAppStore((state) => state.piState)
  const setAutoCompaction = useAppStore((state) => state.setAutoCompaction)
  const setAutoRetry = useAppStore((state) => state.setAutoRetry)
  const showToast = useAppStore((state) => state.showToast)
  const t = useT()

  const [usageStats, setUsageStats] = useState<AggregatedUsageStats | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [savingAutoCompaction, setSavingAutoCompaction] = useState(false)
  const [savingAutoRetry, setSavingAutoRetry] = useState(false)
  const [selectedPeriod, setSelectedPeriod] = useState<'today' | 'week' | 'month' | 'allTime'>('today')
  const [showAllModels, setShowAllModels] = useState(false)
  const [hoveredDay, setHoveredDay] = useState<{
    day: DailyUsageStat
    dateLabel: string
    x: number
    y: number
  } | null>(null)
  // The bar chart's own bubble, anchored above the hovered row. The native
  // title tooltip is exactly the system chrome this page must not show.
  const [hoveredModel, setHoveredModel] = useState<{
    stat: ModelUsageStat
    share: number
    x: number
    y: number
    below: boolean
  } | null>(null)

  const hasFloatingTip = hoveredDay !== null || hoveredModel !== null
  useEffect(() => {
    if (!hasFloatingTip) return
    const dismiss = () => {
      setHoveredDay(null)
      setHoveredModel(null)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      dismiss()
    }
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [hasFloatingTip])

  const handleToggleAutoCompaction = async (value: boolean) => {
    if (savingAutoCompaction) return
    setSavingAutoCompaction(true)
    try {
      await setAutoCompaction(value)
    } catch (error) {
      showToast(t(errorTextOr(error, 'Could not update setting')), 'error')
    } finally {
      setSavingAutoCompaction(false)
    }
  }

  const handleToggleAutoRetry = async (value: boolean) => {
    if (savingAutoRetry) return
    setSavingAutoRetry(true)
    try {
      await setAutoRetry(value)
    } catch (error) {
      showToast(t(errorTextOr(error, 'Could not update setting')), 'error')
    } finally {
      setSavingAutoRetry(false)
    }
  }

  const loadStats = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      const res = await window.pi.sessions.usageStats()
      setUsageStats(res)
    } catch (err) {
      console.error('Failed to load usage stats:', err)
      setLoadError(errorTextOr(err, 'Could not load usage statistics'))
    } finally {
      setLoading(false)
    }
  }, [settings.externalChatFolder])

  useEffect(() => {
    void loadStats()
  }, [loadStats])

  const periods: Array<{ key: 'today' | 'week' | 'month' | 'allTime'; title: string }> = [
    { key: 'today', title: t('Period Day') },
    { key: 'week', title: t('Period Week') },
    { key: 'month', title: t('Period Month') },
    { key: 'allTime', title: t('Period All') }
  ]

  const activeData = usageStats ? usageStats[selectedPeriod] : null
  const activeTokens = activeData?.tokens
  const activeMsgs = activeData?.messageCount ?? 0
  const activeRequests = activeMsgs
  const activeCacheRead = activeTokens?.cacheRead ?? 0
  const activeCacheHitRate =
    usageCacheHitPercent(activeTokens?.cacheRead, activeTokens?.input, activeTokens?.cacheWrite, activeTokens?.unknownCacheInput)
  const cacheMissing = activeCacheHitRate === null && Boolean(activeTokens?.unknownCacheInput)

  const heatmap = useMemo(() => {
    const locale = settings.language === 'zh-CN' ? 'zh-CN' : 'en'
    const now = new Date()
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (HEATMAP_DAYS - 1))
    const leadingDays = (start.getDay() + 6) % 7
    const weekCount = Math.ceil((leadingDays + HEATMAP_DAYS) / 7)
    const gridStart = new Date(start)
    gridStart.setDate(gridStart.getDate() - leadingDays)
    const usageByDate = new Map(
      (usageStats?.heatmapDays ?? usageStats?.recentDays ?? []).map((day) => [day.date, day])
    )
    const dateKey = (date: Date) =>
      `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    const cells: Array<{
      date: Date
      day: NonNullable<typeof usageStats>['recentDays'][number]
      week: number
      weekday: number
      level: number
    }> = []
    const monthLabels: Array<{ week: number; label: string; fullLabel: string }> = []
    const monthFormatter = dateTimeFormat(locale, 'month-short', { month: 'short' })
    const fullDateFormatter = dateTimeFormat(locale, 'day-long', {
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    })
    const weekdayFormatter = dateTimeFormat(locale, 'weekday-short', { weekday: 'short' })
    let rangeTokens = 0
    let activeDays = 0

    for (let week = 0; week < weekCount; week++) {
      for (let weekday = 0; weekday < 7; weekday++) {
        const date = new Date(gridStart)
        date.setDate(gridStart.getDate() + week * 7 + weekday)
        if (date < start || date > today) continue
        const key = dateKey(date)
        const day = usageByDate.get(key) ?? {
          date: key,
          totalTokens: 0,
          conversationsCount: 0,
          messageCount: 0
        }
        rangeTokens += day.totalTokens
        if (day.totalTokens > 0) activeDays += 1
        if (date.getDate() === 1) {
          monthLabels.push({
            week,
            label: monthFormatter.format(date),
            fullLabel: dateTimeFormat(locale, 'month-year-long', { year: 'numeric', month: 'long' }).format(date)
          })
        }
        cells.push({ date, day, week, weekday, level: 0 })
      }
    }

    // The scale is a ranking of the days that were used, not a fraction of the
    // busiest one: one enormous day used to flatten every other day into the
    // palest step. `usageLevelScale` owns the arithmetic and is unit-tested.
    const levelOf = usageLevelScale(cells.map((cell) => cell.day.totalTokens))
    for (const cell of cells) cell.level = levelOf(cell.day.totalTokens)

    const weekdays = Array.from({ length: 7 }, (_, day) => {
      const date = new Date(2024, 0, 1 + day)
      return weekdayFormatter.format(date)
    })

    return { cells, monthLabels, weekdays, weekCount, rangeTokens, activeDays, fullDateFormatter, locale }
  }, [settings.language, usageStats])

  // Two rows of four: what the period cost and how much it moved, then the
  // token split underneath it. The real-token reading is the one to look at,
  // so it is the only cell carrying an emphasis.
  const overviewMetrics: Array<{
    key: string
    label: string
    value: string
    hint?: string
    emphasis?: boolean
  }> = [
    { key: 'cost', label: t('Total cost'), value: formatCost(activeTokens?.cost) },
    { key: 'requests', label: t('Total requests'), value: String(activeRequests) },
    {
      key: 'tokens',
      label: t('Real tokens'),
      value: formatUsageTokens(activeTokens?.totalTokens),
      hint: t('Every token billed in this period: input, output and cache reads and writes.'),
      emphasis: true
    },
    {
      key: 'hit-rate',
      label: t('Cache hit rate'),
      value: activeCacheHitRate === null ? (cacheMissing ? t('Unknown') : '—') : `${activeCacheHitRate.toFixed(1)}%`,
      hint: t('Cache reads divided by prompt tokens with reported cache usage. Requests without cache data are excluded.')
    },
    { key: 'input', label: activeTokens?.unknownCacheInput ? t('Input tokens') : t('New input'), value: formatUsageTokens(activeTokens?.input) },
    { key: 'output', label: t('Output'), value: formatUsageTokens(activeTokens?.output) },
    {
      key: 'cache-write',
      label: t('Cache write'),
      value: cacheMissing ? t('Unknown') : formatUsageTokens(activeTokens?.cacheWrite),
      hint: t('Tokens written into the prompt cache.')
    },
    { key: 'cache-hit', label: t('Cache hit'), value: cacheMissing ? t('Unknown') : formatUsageTokens(activeCacheRead) }
  ]

  const models = usageStats?.byModel ?? []
  // Every bar is scaled against the busiest model, so the row's length answers
  // "how much of the leader" and the printed share answers "how much of all".
  const modelPeak = Math.max(1, ...models.map((model) => model.totalTokens))
  const modelTotal = usageStats?.allTime.tokens.totalTokens || 1
  const visibleModels = showAllModels ? models : models.slice(0, MODEL_PREVIEW_COUNT)
  const recentDays = usageStats ? [...usageStats.recentDays].reverse() : []
  const recentPeak = Math.max(1, ...recentDays.map((day) => day.totalTokens))
  const tableDayFormatter = dateTimeFormat(heatmap.locale, 'usage-table-day', {
    weekday: 'short',
    month: 'short',
    day: 'numeric'
  })
  const tableDay = (key: string): string => tableDayFormatter.format(dayOfKey(key))

  return (
    <div className="settings-page settings-page--wide usage-page">
      <PageIntro
        description={t('Global token consumption statistics and conversation activity across time horizons.')}
      />

      {loadError ? (
        <div className="usage-status" data-tone="error" role="alert">
          <span>{t(loadError)}</span>
          <button type="button" className="btn btn--sm" onClick={() => void loadStats()}>
            {t('Try again')}
          </button>
        </div>
      ) : loading && !usageStats ? (
        <div className="usage-status" role="status">
          <span className="spinner" aria-hidden="true" />
          <span>{t('Loading…')}</span>
        </div>
      ) : null}

      <SettingsGroup title={t('Usage heatmap')}>
        <div
          className="usage-heatmap"
          style={{ '--usage-week-count': heatmap.weekCount } as CSSProperties}
        >
          <div className="usage-heatmap__summary">
            <span>{t('Past 12 months')}</span>
            <span className="usage-heatmap__totals">
              <strong>{heatmap.activeDays}</strong>
              <span>{t('Active days')}</span>
              <span className="usage-heatmap__totals-sep" aria-hidden="true">
                ·
              </span>
              <strong>{formatTokens(heatmap.rangeTokens)}</strong>
              <span>{t('Total tokens')}</span>
            </span>
          </div>
          <div className="usage-heatmap__viewport">
            <div className="usage-heatmap__layout">
              <div className="usage-heatmap__weekdays" aria-hidden="true">
                <span />
                {heatmap.weekdays.map((day, index) => (
                  <span key={index}>{index === 0 || index === 2 || index === 4 ? day : ''}</span>
                ))}
              </div>
              <div className="usage-heatmap__calendar">
                <div
                  className="usage-heatmap__months"
                  aria-hidden="true"
                >
                  {heatmap.monthLabels.map(({ week, label, fullLabel }) => (
                    <span key={`${week}-${label}`} style={{ gridColumn: week + 1 }} title={fullLabel}>
                      {label}
                    </span>
                  ))}
                </div>
                <div
                  className="usage-heatmap__cells"
                  // A grid needs row children and a 2-D keyboard model; this is
                  // a picture of the year, so it is announced as one summary and
                  // the hover tooltip stays the per-day reading.
                  role="img"
                  aria-label={`${t('Usage heatmap')}: ${heatmap.activeDays} ${t('Active days')} · ${formatTokens(heatmap.rangeTokens)} ${t('Total tokens')}`}
                >
                  {heatmap.cells.map(({ date, day, week, weekday, level }) => {
                    const dateLabel = heatmap.fullDateFormatter.format(date)
                    const description = `${dateLabel} · ${t('Total tokens')}: ${formatNumber(day.totalTokens, heatmap.locale)} · ${t('Cache hit rate')}: ${usageDayHitRate(day.cacheRead, day.input, day.cacheWrite, day.unknownCacheInput)}`
                    return (
                      <span
                        key={day.date}
                        className="usage-heatmap__cell"
                        data-level={level}
                        aria-label={description}
                        style={{ gridColumn: week + 1, gridRow: weekday + 1 }}
                        onMouseEnter={(event) => {
                          const rect = event.currentTarget.getBoundingClientRect()
                          setHoveredDay({
                            day,
                            dateLabel,
                            x: Math.min(rect.right + 10, window.innerWidth - 214),
                            y: Math.min(
                              Math.max(rect.top + rect.height / 2, 104),
                              window.innerHeight - 104
                            )
                          })
                        }}
                        onMouseLeave={() => setHoveredDay(null)}
                      />
                    )
                  })}
                </div>
              </div>
            </div>
          </div>
          <div className="usage-heatmap__legend" aria-label={t('Usage intensity')}>
            <span>{t('Less')}</span>
            {[0, 1, 2, 3, 4].map((level) => (
              <span key={level} className="usage-heatmap__cell" data-level={level} aria-hidden="true" />
            ))}
            <span>{t('More')}</span>
          </div>
        </div>
      </SettingsGroup>

      {/* Compact overview: one period selector, eight readings in two rows. */}
      <SettingsGroup
        title={t('Token usage overview')}
        action={
          <SettingsSelect
            label={t('Period')}
            value={selectedPeriod}
            options={periods.map(({ key, title }) => ({ value: key, label: title }))}
            onChange={(value) => setSelectedPeriod(value as typeof selectedPeriod)}
            menuWidth={180}
            className="usage-period-select"
          />
        }
      >
        <div className="usage-overview">
          {overviewMetrics.map((metric) => (
            <div
              key={metric.key}
              className="usage-overview__metric"
              data-emphasis={metric.emphasis ? 'true' : undefined}
            >
              <span className="usage-overview__label">
                <span className="usage-overview__label-text">{metric.label}</span>
                {metric.hint ? <UsageHint text={metric.hint} /> : null}
              </span>
              <span className="usage-overview__value">{metric.value}</span>
            </div>
          ))}
        </div>
      </SettingsGroup>

      {/* Model distribution: one ranked row per model. The bar is scaled to the
          busiest model and the printed share to every token ever billed, so the
          shape is comparable and the number is exact. Rows are focusable: the
          chart's per-model detail (turns and cost) is a reading, and a reading
          must not live only under the pointer. */}
      {usageStats && usageStats.byModel.length > 0 && (
        <SettingsGroup
          title={t('Model distribution')}
          action={
            models.length > MODEL_PREVIEW_COUNT ? (
              <button
                type="button"
                className="usage-toggle"
                aria-expanded={showAllModels}
                aria-controls="usage-model-list"
                onClick={() => setShowAllModels((value) => !value)}
              >
                <span>
                  {showAllModels
                    ? t('Show fewer models')
                    : t('Show all {count} models').replace('{count}', String(models.length))}
                </span>
                <ChevronDown
                  size={13}
                  className="usage-toggle__chevron"
                  data-open={showAllModels ? 'true' : undefined}
                  aria-hidden="true"
                />
              </button>
            ) : undefined
          }
        >
          <div className="usage-model-list" id="usage-model-list">
            {visibleModels.map((m) => {
              const share = Math.min(100, (m.totalTokens / modelTotal) * 100)
              const width = Math.max(m.totalTokens > 0 ? 2 : 0, (m.totalTokens / modelPeak) * 100)
              const labelParts = [
                m.model,
                `${t('Total tokens')}: ${formatUsageTokens(m.totalTokens)}`,
                `${t('Share')}: ${share.toFixed(1)}%`,
                `${t('Turns')}: ${m.messageCount}`,
                ...(m.cost > 0 ? [`${t('Cost')}: ${formatCost(m.cost)}`] : [])
              ]
              const showModelTip = (target: HTMLElement) => {
                const rect = target.getBoundingClientRect()
                // The bubble hangs above the row, but a row high on the page —
                // the first one after the group is scrolled to the top — has no
                // room up there, and above the shell is off-screen. Flip it
                // below that row instead; a row near the bottom keeps it above.
                const below = rect.top < 232 && window.innerHeight - rect.bottom > 232
                setHoveredModel({
                  stat: m,
                  share,
                  x: Math.min(
                    Math.max(rect.left + rect.width / 2, 150),
                    window.innerWidth - 150
                  ),
                  y: below ? rect.bottom + 8 : Math.max(124, rect.top - 8),
                  below
                })
              }
              return (
                <div
                  key={m.model}
                  className="usage-model-row"
                  tabIndex={0}
                  role="img"
                  aria-label={labelParts.join(' · ')}
                  onMouseEnter={(event) => showModelTip(event.currentTarget)}
                  onMouseLeave={() => setHoveredModel(null)}
                  onFocus={(event) => showModelTip(event.currentTarget)}
                  onBlur={() => setHoveredModel(null)}
                >
                  <span className="usage-model-row__name">{m.model.split('/').pop() ?? m.model}</span>
                  <span className="usage-model-row__track" aria-hidden="true">
                    <span className="usage-model-row__fill" style={{ width: `${width}%` }} />
                  </span>
                  <span className="usage-model-row__value">{formatUsageTokens(m.totalTokens)}</span>
                  <span className="usage-model-row__share">{share.toFixed(1)}%</span>
                </div>
              )
            })}
          </div>
        </SettingsGroup>
      )}

      {/* Recent 7 Days Trend */}
      {usageStats && usageStats.recentDays.some((d) => d.totalTokens > 0 || d.conversationsCount > 0) && (
        <SettingsGroup title={t('Recent daily trend')}>
          <table className="usage-days-table">
            <thead>
              <tr>
                <th>{t('Date')}</th>
                <th className="usage-days-table__num">{t('Token consumption')}</th>
                <th className="usage-days-table__num">{t('Active conversations')}</th>
                <th className="usage-days-table__num">{t('Message turns')}</th>
              </tr>
            </thead>
            <tbody>
              {/* Newest day first. The reader opens this block to see what the
                  last day cost, so that row must not sit under six older ones;
                  `recentDays` itself stays in time order, because it is a series
                  (and the heatmap reads it as one) — only the table reverses. */}
              {recentDays.map((d) => {
                const width = d.totalTokens > 0 ? Math.max(2, (d.totalTokens / recentPeak) * 100) : 0
                return (
                  <tr key={d.date}>
                    <td className="usage-days-table__date">{tableDay(d.date)}</td>
                    <td className="usage-days-table__num">
                      <span className="usage-days-table__tokens">
                        <span className="usage-days-table__value">{formatTokens(d.totalTokens)}</span>
                        <span className="usage-days-table__bar" aria-hidden="true">
                          <span style={{ width: `${width}%` }} />
                        </span>
                      </span>
                    </td>
                    <td className="usage-days-table__num">{d.conversationsCount}</td>
                    <td className="usage-days-table__num">{d.messageCount}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </SettingsGroup>
      )}

      {/* Automation & context policy */}
      <SettingsGroup title={t('Automation & context policy')}>
        <div className="settings-item-row">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Compact automatically')}</span>
            <span className="settings-item-row__desc">
              {savingAutoCompaction ? t('Updating…') : t('when the context window fills up')}
            </span>
          </div>
          <Switch
            checked={piState?.autoCompactionEnabled !== false}
            onChange={(value) => void handleToggleAutoCompaction(value)}
            busy={savingAutoCompaction}
            label={savingAutoCompaction ? `${t('Compact automatically')} · ${t('Updating…')}` : t('Compact automatically')}
            disabled={savingAutoCompaction}
          />
        </div>
        <div className="settings-item-row">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Retry automatically')}</span>
            <span className="settings-item-row__desc">
              {savingAutoRetry ? t('Updating…') : t('on transient provider errors')}
            </span>
          </div>
          <Switch
            checked={piState?.autoRetryEnabled !== false}
            onChange={(value) => void handleToggleAutoRetry(value)}
            busy={savingAutoRetry}
            label={savingAutoRetry ? `${t('Retry automatically')} · ${t('Updating…')}` : t('Retry automatically')}
            disabled={savingAutoRetry}
          />
        </div>
      </SettingsGroup>

      {hoveredDay
        ? createPortal(
            <div
              className="usage-heatmap-tooltip"
              role="tooltip"
              style={{ left: hoveredDay.x, top: hoveredDay.y }}
            >
              <div className="usage-heatmap-tooltip__date">{hoveredDay.dateLabel}</div>
              <div className="usage-heatmap-tooltip__row">
                <span>{t('Total tokens')}</span>
                <strong>{formatUsageTokens(hoveredDay.day.totalTokens)}</strong>
              </div>
              <div className="usage-heatmap-tooltip__row">
                <span>{t('Cache hit rate')}</span>
                <strong>{usageDayHitRate(hoveredDay.day.cacheRead, hoveredDay.day.input, hoveredDay.day.cacheWrite, hoveredDay.day.unknownCacheInput)}</strong>
              </div>
              <div className="usage-heatmap-tooltip__row">
                <span>{t('Conversations')}</span>
                <strong>{hoveredDay.day.conversationsCount}</strong>
              </div>
              <div className="usage-heatmap-tooltip__row">
                <span>{t('Message turns')}</span>
                <strong>{hoveredDay.day.messageCount}</strong>
              </div>
            </div>,
            document.body
          )
        : null}

      {hoveredModel
        ? createPortal(
            <div
              className="usage-model-tooltip"
              role="tooltip"
              data-placement={hoveredModel.below ? 'below' : 'above'}
              style={{ left: hoveredModel.x, top: hoveredModel.y }}
            >
              <div className="usage-model-tooltip__head">
                <span className="usage-model-tooltip__name">{hoveredModel.stat.model}</span>
              </div>
              <div className="usage-model-tooltip__row">
                <span>{t('Total tokens')}</span>
                <strong>{formatUsageTokens(hoveredModel.stat.totalTokens)}</strong>
              </div>
              <div className="usage-model-tooltip__row">
                <span>{t('Share')}</span>
                <strong>{hoveredModel.share.toFixed(1)}%</strong>
              </div>
              <div className="usage-model-tooltip__row">
                <span>{t('Turns')}</span>
                <strong>{hoveredModel.stat.messageCount}</strong>
              </div>
              {hoveredModel.stat.cost > 0 ? (
                <div className="usage-model-tooltip__row">
                  <span>{t('Cost')}</span>
                  <strong>{formatCost(hoveredModel.stat.cost)}</strong>
                </div>
              ) : null}
            </div>,
            document.body
          )
        : null}
    </div>
  )
}
