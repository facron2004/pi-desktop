import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Calendar, ChevronLeft, ChevronRight, Clock } from 'lucide-react'
import { Popover } from './Popover'
import { useT } from '../lib/i18n'
import { useAppStore } from '../store/useAppStore'
import { dateTimeFormat } from '../lib/intl'

/**
 * Date and time for a scheduled task.
 *
 * The value stays in the same local `YYYY-MM-DDTHH:mm` / `HH:mm` shape the
 * form already stores. The control is ours so the picker is not the operating
 * system's calendar.
 */
export function DateTimeField({
  mode,
  value,
  onChange,
  disabled = false
}: {
  mode: 'datetime' | 'time'
  value: string
  onChange: (value: string) => void
  disabled?: boolean
}) {
  const t = useT()
  const language = useAppStore((state) => state.settings.language ?? 'en')
  const locale = language === 'zh-CN' ? 'zh-CN' : 'en'
  const mondayFirst = locale === 'zh-CN'
  const selected = mode === 'datetime' ? parseDateTime(value) : parseTimeOn(value)
  const [cursor, setCursor] = useState(() => new Date(selected.getFullYear(), selected.getMonth(), 1))
  const [focusedDayKey, setFocusedDayKey] = useState<string | null>(null)
  const [wheelScrollSeq, setWheelScrollSeq] = useState(0)
  const gridRef = useRef<HTMLDivElement>(null)
  const pendingDayFocusRef = useRef<string | null>(null)
  const monthKey = mode === 'datetime' ? value.slice(0, 7) : ''

  useEffect(() => {
    if (!monthKey) return
    const [year, month] = monthKey.split('-').map(Number)
    setCursor(new Date(year || 1970, (month || 1) - 1, 1))
  }, [monthKey])

  const days = useMemo(
    () => monthDays(cursor.getFullYear(), cursor.getMonth(), mondayFirst),
    [cursor, mondayFirst]
  )
  const weeks = useMemo(
    () => Array.from({ length: 6 }, (_, row) => days.slice(row * 7, row * 7 + 7)),
    [days]
  )
  const visibleDayKeys = useMemo(() => new Set(days.map(dateKey)), [days])
  const tabbableDayKey = useMemo(() => {
    if (focusedDayKey && visibleDayKeys.has(focusedDayKey)) return focusedDayKey
    const selectedDay = days.find((day) => sameDay(day, selected))
    const firstInMonth = days.find((day) => day.getMonth() === cursor.getMonth())
    return dateKey(selectedDay ?? firstInMonth ?? days[0])
  }, [cursor, days, focusedDayKey, selected, visibleDayKeys])

  useLayoutEffect(() => {
    const pending = pendingDayFocusRef.current
    if (!pending) return
    const button = gridRef.current?.querySelector<HTMLButtonElement>(`[data-day="${CSS.escape(pending)}"]`)
    if (!button) return
    pendingDayFocusRef.current = null
    button.focus()
  }, [days])
  const weekdayLabels = useMemo(() => {
    const start = mondayFirst ? new Date(2024, 0, 1) : new Date(2023, 11, 31)
    return Array.from({ length: 7 }, (_, index) => {
      const day = new Date(start)
      day.setDate(start.getDate() + index)
      return dateTimeFormat(locale, 'weekday-narrow', { weekday: 'narrow' }).format(day)
    })
  }, [locale, mondayFirst])
  const monthLabel = dateTimeFormat(locale, 'month-year-long', { year: 'numeric', month: 'long' }).format(cursor)
  const shown = mode === 'datetime'
    ? dateTimeFormat(locale, 'picked-moment', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(selected)
    : formatClock(selected.getHours(), selected.getMinutes())

  const commit = (next: Date) => {
    onChange(mode === 'datetime' ? formatDateTime(next) : formatClock(next.getHours(), next.getMinutes()))
  }
  const pickDay = (day: Date) => {
    const next = new Date(selected)
    next.setFullYear(day.getFullYear(), day.getMonth(), day.getDate())
    commit(next)
    setFocusedDayKey(dateKey(day))
    setCursor(new Date(day.getFullYear(), day.getMonth(), 1))
  }
  const pickTime = (hours: number, minutes: number) => {
    const next = new Date(selected)
    next.setHours(hours, minutes, 0, 0)
    commit(next)
  }
  const pickNow = () => {
    const now = new Date()
    if (mode === 'datetime') {
      commit(now)
      setFocusedDayKey(dateKey(now))
      setCursor(new Date(now.getFullYear(), now.getMonth(), 1))
    } else {
      pickTime(now.getHours(), now.getMinutes())
    }
    setWheelScrollSeq((seq) => seq + 1)
  }

  return (
    <Popover
      placement="bottom"
      align="left"
      width={mode === 'datetime' ? undefined : 232}
      className="datetime-field__popover"
      focusPanel
      renderTrigger={({ open, toggle }) => (
        <button
          type="button"
          className="input datetime-field__trigger"
          data-open={open || undefined}
          aria-expanded={open}
          aria-haspopup="dialog"
          disabled={disabled}
          onClick={() => {
            if (!disabled) toggle()
          }}
        >
          <span className="datetime-field__trigger-value">{shown}</span>
          {mode === 'datetime' ? <Calendar size={15} /> : <Clock size={15} />}
        </button>
      )}
    >
      {(close) => (
        <div
          className="datetime-field"
          data-mode={mode}
          role="dialog"
          aria-label={mode === 'datetime' ? t('Date and time') : t('Time')}
        >
          {mode === 'datetime' ? (
            <div className="datetime-field__calendar">
              <div className="datetime-field__month">
                <strong>{monthLabel}</strong>
                <div className="datetime-field__month-nav">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={t('Previous month')}
                    title={t('Previous month')}
                    onClick={() => {
                      setFocusedDayKey(null)
                      setCursor(new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1))
                    }}
                  >
                    <ChevronLeft size={15} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={t('Next month')}
                    title={t('Next month')}
                    onClick={() => {
                      setFocusedDayKey(null)
                      setCursor(new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1))
                    }}
                  >
                    <ChevronRight size={15} />
                  </button>
                </div>
              </div>
              <div className="datetime-field__week" aria-hidden="true">
                {weekdayLabels.map((label, index) => <span key={index}>{label}</span>)}
              </div>
              <div
                ref={gridRef}
                className="datetime-field__days"
                role="grid"
                aria-label={monthLabel}
                onKeyDown={(event) => {
                  if (event.altKey || event.ctrlKey || event.metaKey) return
                  const target = event.target
                  if (!(target instanceof HTMLButtonElement) || !target.dataset.day) return
                  const index = days.findIndex((day) => dateKey(day) === target.dataset.day)
                  if (index < 0) return
                  let nextDate: Date | null = null
                  if (event.key === 'ArrowLeft') nextDate = shiftDays(days[index], -1)
                  else if (event.key === 'ArrowRight') nextDate = shiftDays(days[index], 1)
                  else if (event.key === 'ArrowUp') nextDate = shiftDays(days[index], -7)
                  else if (event.key === 'ArrowDown') nextDate = shiftDays(days[index], 7)
                  else if (event.key === 'Home') nextDate = days[index - (index % 7)]
                  else if (event.key === 'End') nextDate = days[index - (index % 7) + 6]
                  else if (event.key === 'PageUp') nextDate = shiftMonth(days[index], -1)
                  else if (event.key === 'PageDown') nextDate = shiftMonth(days[index], 1)
                  if (!nextDate) return
                  event.preventDefault()
                  event.stopPropagation()
                  const nextKey = dateKey(nextDate)
                  setFocusedDayKey(nextKey)
                  if (
                    visibleDayKeys.has(nextKey) &&
                    event.key !== 'PageUp' &&
                    event.key !== 'PageDown'
                  ) {
                    gridRef.current
                      ?.querySelector<HTMLButtonElement>(`[data-day="${CSS.escape(nextKey)}"]`)
                      ?.focus()
                  } else {
                    pendingDayFocusRef.current = nextKey
                    setCursor(new Date(nextDate.getFullYear(), nextDate.getMonth(), 1))
                  }
                }}
              >
                {weeks.map((week, rowIndex) => (
                  <div key={rowIndex} role="row" className="datetime-field__week-row">
                    {week.map((day) => {
                      const outside = day.getMonth() !== cursor.getMonth()
                      const same = sameDay(day, selected)
                      const today = sameDay(day, new Date())
                      const key = dateKey(day)
                      const fullDateLabel = dateTimeFormat(locale, 'day-full', {
                        weekday: 'long',
                        year: 'numeric',
                        month: 'long',
                        day: 'numeric'
                      }).format(day)
                      return (
                        <button
                          key={key}
                          type="button"
                          role="gridcell"
                          className="datetime-field__day"
                          data-day={key}
                          data-outside={outside || undefined}
                          data-selected={same || undefined}
                          data-today={today || undefined}
                          aria-label={fullDateLabel}
                          aria-selected={same}
                          aria-current={today ? 'date' : undefined}
                          tabIndex={key === tabbableDayKey ? 0 : -1}
                          onFocus={() => setFocusedDayKey(key)}
                          onClick={() => pickDay(day)}
                        >
                          <span>{day.getDate()}</span>
                        </button>
                      )
                    })}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          <div className="datetime-field__time">
            <div className="datetime-field__readout">
              {formatClock(selected.getHours(), selected.getMinutes())}
            </div>
            <div className="datetime-field__wheel-head">
              <span>{t('Hour')}</span>
              <span>{t('Minute')}</span>
            </div>
            <div className="datetime-field__wheels">
              <span className="datetime-field__band" aria-hidden="true" />
              <TimeWheel
                label={t('Hour')}
                count={24}
                selected={selected.getHours()}
                scrollTrigger={wheelScrollSeq}
                onPick={(hour) => pickTime(hour, selected.getMinutes())}
              />
              <TimeWheel
                label={t('Minute')}
                count={60}
                selected={selected.getMinutes()}
                scrollTrigger={wheelScrollSeq}
                onPick={(minute) => pickTime(selected.getHours(), minute)}
              />
            </div>
            <div className="datetime-field__foot">
              <button type="button" className="datetime-field__now" onClick={pickNow}>
                {t('Now')}
              </button>
              <button type="button" className="btn btn--primary btn--sm" onClick={close}>
                {t('Confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </Popover>
  )
}

function TimeWheel({
  label,
  count,
  selected,
  scrollTrigger,
  onPick
}: {
  label: string
  count: number
  selected: number
  scrollTrigger: number
  onPick: (value: number) => void
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const [roving, setRoving] = useState<number | null>(null)

  useEffect(() => {
    setRoving(null)
  }, [selected])

  useLayoutEffect(() => {
    const node = listRef.current
    if (!node) return
    const active = node.querySelector<HTMLElement>('[data-selected="true"]')
    if (!active) return
    node.scrollTop = active.offsetTop - node.clientHeight / 2 + active.offsetHeight / 2
  }, [scrollTrigger])

  const tabbable = roving !== null && roving >= 0 && roving < count ? roving : selected

  return (
    <div className="datetime-field__wheel">
      <div
        ref={listRef}
        className="datetime-field__list"
        role="listbox"
        aria-label={label}
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey) return
          const target = event.target
          if (!(target instanceof HTMLButtonElement)) return
          const buttons = [
            ...(listRef.current?.querySelectorAll<HTMLButtonElement>('button[role="option"]') ?? [])
          ]
          const index = buttons.indexOf(target)
          if (index < 0) return
          let next: number | undefined
          if (event.key === 'ArrowDown') next = Math.min(count - 1, index + 1)
          else if (event.key === 'ArrowUp') next = Math.max(0, index - 1)
          else if (event.key === 'Home') next = 0
          else if (event.key === 'End') next = count - 1
          else if (event.key === 'PageUp') next = Math.max(0, index - 5)
          else if (event.key === 'PageDown') next = Math.min(count - 1, index + 5)
          if (next === undefined) return
          event.preventDefault()
          event.stopPropagation()
          setRoving(next)
          const button = buttons[next]
          if (!button) return
          button.focus()
          button.scrollIntoView({ block: 'nearest' })
        }}
      >
        {Array.from({ length: count }, (_, value) => (
          <button
            key={value}
            type="button"
            role="option"
            aria-selected={value === selected}
            tabIndex={value === tabbable ? 0 : -1}
            data-selected={value === selected || undefined}
            onFocus={() => setRoving(value)}
            onClick={() => onPick(value)}
          >
            {pad(value)}
          </button>
        ))}
      </div>
    </div>
  )
}

function dateKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function shiftDays(date: Date, delta: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + delta)
}

function shiftMonth(date: Date, delta: number): Date {
  const targetMonth = new Date(date.getFullYear(), date.getMonth() + delta, 1)
  const lastDay = new Date(targetMonth.getFullYear(), targetMonth.getMonth() + 1, 0).getDate()
  return new Date(targetMonth.getFullYear(), targetMonth.getMonth(), Math.min(date.getDate(), lastDay))
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function parseDateTime(value: string): Date {
  const [date, time] = value.split('T')
  const [year, month, day] = (date ?? '').split('-').map(Number)
  const [hour, minute] = (time ?? '00:00').split(':').map(Number)
  return new Date(year || 1970, (month || 1) - 1, day || 1, hour || 0, minute || 0, 0, 0)
}

function parseTimeOn(value: string): Date {
  const [hour, minute] = value.split(':').map(Number)
  const date = new Date()
  date.setHours(hour || 0, minute || 0, 0, 0)
  return date
}

function formatDateTime(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${formatClock(date.getHours(), date.getMinutes())}`
}

function formatClock(hour: number, minute: number): string {
  return `${pad(hour)}:${pad(minute)}`
}

function sameDay(left: Date, right: Date): boolean {
  return left.getFullYear() === right.getFullYear() && left.getMonth() === right.getMonth() && left.getDate() === right.getDate()
}

function monthDays(year: number, month: number, mondayFirst: boolean): Date[] {
  const first = new Date(year, month, 1)
  const offset = mondayFirst ? (first.getDay() + 6) % 7 : first.getDay()
  const start = new Date(year, month, 1 - offset)
  return Array.from({ length: 42 }, (_, index) => {
    const day = new Date(start)
    day.setDate(start.getDate() + index)
    return day
  })
}
