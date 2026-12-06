/**
 * One cache for every `Intl` formatter the renderer builds.
 *
 * `Date#toLocaleTimeString`, `Number#toLocaleString` and `new Intl.DateTimeFormat`
 * construct a formatter on **every call** — about 0.3 ms each on Windows — and a
 * transcript or a settings page formats hundreds of values per render. A
 * 400-turn remount spent **131 ms** of its 960 ms inside `formatClock` for that
 * reason alone (`scripts/perf/format-clock.mjs` holds the count and the strings).
 *
 * The locale and the options are fixed per surface, so one instance of each shape
 * serves every call for the life of the process. The output is identical: the
 * `toLocale*` methods are specified as exactly "construct this object and format
 * with it", and `tests/renderer-utils.test.ts` compares the readings.
 *
 * Nothing else in the renderer may construct a formatter or call a `toLocale*`
 * string method — `scripts/lint.mjs` refuses it outside this file.
 */

const dateTimeFormats = new Map<string, Intl.DateTimeFormat>()
const numberFormats = new Map<string, Intl.NumberFormat>()

/**
 * One `Intl.DateTimeFormat` per locale and shape.
 *
 * `locale` is `undefined` for the app's default locale, which is fixed for the
 * process. `key` names the options, so two call sites that ask for the same
 * shape share one instance and two that ask for different shapes never collide.
 */
export function dateTimeFormat(
  locale: string | undefined,
  key: string,
  options: Intl.DateTimeFormatOptions
): Intl.DateTimeFormat {
  const cacheKey = `${locale ?? ''}|${key}`
  let formatter = dateTimeFormats.get(cacheKey)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options)
    dateTimeFormats.set(cacheKey, formatter)
  }
  return formatter
}

/** One `Intl.NumberFormat` per locale and options, for grouped digits. */
export function numberFormat(
  locale: string | undefined,
  options: Intl.NumberFormatOptions = {}
): Intl.NumberFormat {
  const cacheKey = `${locale ?? ''}|${JSON.stringify(options)}`
  let formatter = numberFormats.get(cacheKey)
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, options)
    numberFormats.set(cacheKey, formatter)
  }
  return formatter
}

/** `(4354048).toLocaleString()`, without building a formatter to say it. */
export function formatNumber(value: number, locale?: string): string {
  return numberFormat(locale).format(value)
}

/**
 * `date.toLocaleString()`: the reader's date and time at the default width.
 *
 * The fields are spelled out because `Intl.DateTimeFormat(locale, {})` is **not**
 * the same shape: with no options it resolves to date fields only, while
 * `toLocaleString` applies the "all" defaults and keeps the clock. A scheduled
 * task's row would have lost the time it runs at (the unit test compares the two
 * readings).
 */
export function formatDefaultDateTime(date: Date, locale?: string): string {
  return dateTimeFormat(locale, 'date-time', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric'
  }).format(date)
}

/** `date.toLocaleDateString()` at the default width. */
export function formatDefaultDate(date: Date, locale?: string): string {
  return dateTimeFormat(locale, 'default-date', { year: 'numeric', month: 'numeric', day: 'numeric' }).format(date)
}
