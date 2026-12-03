import type { AppLanguage } from '@shared/types'

const SECONDS_PER_DAY = 86_400
const SECONDS_PER_HOUR = 3_600
const SECONDS_PER_MINUTE = 60

/**
 * A duration the way a reader reads a clock, in the units it actually has.
 *
 * The old reading printed everything above a minute as minutes, so a goal left
 * running overnight said `4012分钟 7秒` — a number nobody converts in their head.
 * Days and hours are the units that answer "how long has this been going", so
 * they are printed when they exist: `42秒`, `3分 12秒`, `1小时 9分 21秒`,
 * `2天 3小时 5分 12秒`.
 *
 * Units after the first non-zero one keep their place even at zero
 * (`1小时 0分 5秒`), so the reading has a stable shape while it ticks, and the
 * trailing zeros of a round reading are dropped (`1小时`, not `1小时 0分 0秒`).
 * The two components that show a duration — the run summary's "Worked for" and
 * the goal bar's clock — share this one formatter.
 */
export function formatElapsed(ms: number, language: AppLanguage = 'en'): string {
  // A duration that has started is at least one second old: "0秒" reads as
  // nothing having happened, which is exactly what a just-started run is not.
  const total = Math.max(1, Math.round(ms / 1000))
  const zh = language === 'zh-CN'
  const values = [
    Math.floor(total / SECONDS_PER_DAY),
    Math.floor(total / SECONDS_PER_HOUR) % 24,
    Math.floor(total / SECONDS_PER_MINUTE) % 60,
    total % 60
  ]
  const labels = zh ? ['天', '小时', '分', '秒'] : ['d', 'h', 'm', 's']
  // Leading zero units are dropped, so the largest unit that carries the
  // reading comes first.
  const start = Math.max(0, values.findIndex((value) => value > 0))
  // Trailing zeros are dropped too — but never the unit the reader is looking
  // at, and never one in the middle: `1小时 0分 5秒` keeps the zero minute
  // between the hour and the seconds.
  let end = values.length
  while (end > start + 1 && values[end - 1] === 0) end -= 1
  return labels
    .slice(start, end)
    .map((label, index) => `${values[start + index]}${label}`)
    .join(' ')
}
