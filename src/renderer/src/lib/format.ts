import type { AppLanguage } from '@shared/types'
import { dateTimeFormat, formatNumber } from './intl'

/**
 * The first count a compact token reading spells in billions.
 *
 * The ladder used to end at millions, so a heavy account read `1234.5M`: four
 * digits in front of a unit the reader rescales by hand. One decimal of millions
 * carries three digits before it rolls over — 999.95M would print `1000.0M`,
 * which is a billion written the long way — so the rung changes at the reading
 * that would look like a thousand of the unit below it, and `B` covers
 * everything from there up.
 */
const BILLION_READING = 999_950_000

/** A count past a million: one decimal at whichever rung it belongs to. */
function compactMillions(value: number): string {
  if (value >= BILLION_READING) return `${(value / 1_000_000_000).toFixed(1)}B`
  return `${(value / 1_000_000).toFixed(1)}M`
}

export function formatTokens(value: number | undefined | null): string {
  if (value === undefined || value === null || Number.isNaN(value)) return '—'
  if (value >= 1_000_000) return compactMillions(value)
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}K`
  return String(value)
}

/** An exact count for a usage breakdown, e.g. "4,354,048 tok". */
export function formatExactTokens(value: number | undefined | null): string {
  return typeof value === 'number' && Number.isFinite(value)
    ? `${formatNumber(value)} tok`
    : '—'
}
/**
 * The usage page's measure: one decimal at every scale, so the readings in
 * the overview row line up as a column of digits.
 */
export function formatUsageTokens(value: number | undefined | null): string {
  if (value === undefined || value === null || Number.isNaN(value)) return '—'
  if (value >= 1_000_000) return compactMillions(value)
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`
  return String(Math.round(value))
}

export function formatCost(value: number | undefined | null): string {
  if (value === undefined || value === null || Number.isNaN(value)) return '—'
  if (value === 0) return '$0.00'
  if (value < 0.01) return `$${value.toFixed(4)}`
  return `$${value.toFixed(2)}`
}



/**
 * The clock beside a message. Today stays a short time; older messages carry
 * their date, so reopening an old transcript cannot make it read as if it
 * happened now. The year appears only once the message is from an earlier
 * year, which keeps the common case short. `now` is injectable for tests so a
 * calendar-day boundary does not depend on when the suite happens to run.
 */
export function formatClock(
  timestamp: number | undefined,
  now: Date = new Date(),
  language: AppLanguage = 'en'
): string {
  if (!timestamp) return ''
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  const locale = language === 'zh-CN' ? 'zh-CN' : undefined
  const time = dateTimeFormat(locale, 'time', {
    hour: '2-digit',
    minute: '2-digit'
  }).format(date)
  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (isToday) return time
  const sameYear = date.getFullYear() === now.getFullYear()
  const day = dateTimeFormat(
    locale,
    sameYear ? 'day' : 'day-year',
    sameYear
      ? { month: 'short', day: 'numeric' }
      : { year: 'numeric', month: 'short', day: 'numeric' }
  ).format(date)
  return `${day} ${time}`
}

/**
 * Whether a moment falls on the reader's calendar "today".
 *
 * A turn separator says "Today 16:39" only when the day is actually today: a
 * 24-hour test would call a message sent at 23:59 yesterday "today" at 00:30.
 */
export function isToday(timestamp: number | undefined, now: Date = new Date()): boolean {
  if (!timestamp) return false
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return false
  return (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  )
}

/**
 * A whole moment — date and time — for a card that answers "when".
 *
 * The conversation list already says how long ago something happened, but a
 * hover card is where a reader asks exactly when, and "3 months ago" cannot
 * answer that. The year only appears when it is not the current one, so the
 * common case stays short.
 */
export function formatDateTime(timestamp: number | undefined, language: AppLanguage = 'en'): string {
  if (!timestamp) return ''
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  const sameYear = date.getFullYear() === new Date().getFullYear()
  return dateTimeFormat(
    language === 'zh-CN' ? 'zh-CN' : undefined,
    sameYear ? 'full' : 'full-year',
    sameYear
      ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
      : { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
  ).format(date)
}

/** The compact numeric timestamp used by a conversation hover card: `2026-12-2 19:56`. */
export function formatSessionTimestamp(timestamp: number | undefined): string {
  if (!timestamp) return ''
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  const hour = String(date.getHours()).padStart(2, '0')
  const minute = String(date.getMinutes()).padStart(2, '0')
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()} ${hour}:${minute}`
}

/**
 * A commit's own moment as `2026-12-03 14:52`.
 *
 * The commit strip answers "exactly when" for one commit, so it uses a fixed
 * machine-sortable shape rather than the list's short clock: the row above it
 * already says today's time, and the year is not optional when the history can
 * be older than one.
 */
export function formatCommitMoment(timestamp: number | undefined): string {
  if (!timestamp) return ''
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * `now` is the clock the reading is taken against. A surface that stays open
 * passes the value from `useNow()` so the label moves with time instead of
 * freezing at the moment it first rendered.
 */
export function formatRelativeTime(
  timestamp: number | undefined,
  language: AppLanguage = 'en',
  now = Date.now()
): string {
  if (!timestamp) return ''
  const delta = now - timestamp
  const minutes = Math.floor(delta / 60_000)
  if (minutes < 1) return language === 'zh-CN' ? '刚刚' : 'just now'
  if (minutes < 60) return language === 'zh-CN' ? `${minutes} 分钟前` : `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return language === 'zh-CN' ? `${hours} 小时前` : `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 7) return language === 'zh-CN' ? `${days} 天前` : `${days}d ago`
  return dateTimeFormat(language === 'zh-CN' ? 'zh-CN' : undefined, 'day', {
    month: 'short',
    day: 'numeric'
  }).format(new Date(timestamp))
}

/** A coarse bucket for grouping conversations by when they happened. */
export function formatDayBucket(
  timestamp: number | undefined,
  language: AppLanguage = 'en',
  now: Date = new Date()
): string {
  if (!timestamp) return 'Earlier'
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const day = 86_400_000
  const age = startOfToday - new Date(timestamp).getTime()
  if (age <= 0) return 'Today'
  if (age <= day) return 'Yesterday'
  if (age < day * 7) return 'Earlier this week'
  if (age < day * 30) return 'Earlier this month'
  return dateTimeFormat(language === 'zh-CN' ? 'zh-CN' : undefined, 'month-year', {
    month: 'short',
    year: 'numeric'
  }).format(new Date(timestamp))
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return ''
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return `${minutes}m ${seconds}s`
}

/** A file size, short enough for a tree. Storage totals need the larger steps. */
export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return ''
  if (bytes < 1000) return `${bytes} B`
  if (bytes < 1000_000) return `${Math.round(bytes / 1000)} kB`
  if (bytes < 1000_000_000) return `${(bytes / 1000_000).toFixed(1)} MB`
  if (bytes < 1000_000_000_000) return `${(bytes / 1000_000_000).toFixed(2)} GB`
  return `${(bytes / 1000_000_000_000).toFixed(2)} TB`
}
