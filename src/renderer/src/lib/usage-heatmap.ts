/**
 * The usage heatmap's two readings that are easy to get subtly wrong.
 *
 * They live here rather than inside the settings page so they can be pinned
 * without a DOM: the level scale is what makes the calendar readable, and the
 * cache hit rate is what the day bubble prints.
 */

/**
 * The scale of the heatmap's five steps.
 *
 * The steps are a ranking of the days that were used, not fractions of the
 * busiest one: one enormous day used to flatten every other active day into the
 * palest step. A value equal to a threshold steps up, so a single active day is
 * still the strongest square. No used day at all paints the `unused` level.
 */
export function usageLevelScale(values: number[]): (value: number) => number {
  const used = values.filter((value) => value > 0).sort((a, b) => a - b)
  if (used.length === 0) return () => 0
  const threshold = (fraction: number): number =>
    used[Math.min(used.length - 1, Math.floor(used.length * fraction))] ?? 0
  const low = threshold(0.25)
  const middle = threshold(0.5)
  const high = threshold(0.75)
  return (value: number): number => {
    if (value <= 0) return 0
    if (value < low) return 1
    if (value < middle) return 2
    if (value < high) return 3
    return 4
  }
}

/**
 * A cache hit rate as a percentage, or `null` when nothing was asked of the
 * cache. A day with no prompt tokens has no hit rate: printing 0.0% would read
 * as a measured miss.
 */
export function usageCacheHitPercent(
  cacheRead: number | undefined,
  input: number | undefined,
  cacheWrite = 0,
  unknownInput = 0
): number | null {
  const denominator = (cacheRead ?? 0) + cacheWrite + Math.max(0, (input ?? 0) - unknownInput)
  return denominator > 0 ? Math.round(((cacheRead ?? 0) / denominator) * 1000) / 10 : null
}

/** The day bubble's reading: `98.1%`, or an em dash for an unused day. */
export function usageDayHitRate(
  cacheRead: number | undefined,
  input: number | undefined,
  cacheWrite = 0,
  unknownInput = 0
): string {
  const percent = usageCacheHitPercent(cacheRead, input, cacheWrite, unknownInput)
  return percent === null ? '—' : `${percent.toFixed(1)}%`
}
