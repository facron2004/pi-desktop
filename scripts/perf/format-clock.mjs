/**
 * What the transcript's clocks cost.
 *
 * A 400-turn conversation draws a clock beside every prompt (`formatClock`), and
 * a remount of one spent **131 ms** of its 960 ms inside that function: each call
 * went through `Date#toLocaleTimeString`, which constructs a fresh
 * `Intl.DateTimeFormat` — about 0.3 ms on Windows — to print two digits. The
 * shapes and the locale are fixed, so `format.ts` keeps one instance of each.
 *
 * The order here matters: the counted pass runs **first**, on a module whose
 * cache is still empty, so `formattersBuilt` really is what a cold run builds.
 * The equivalence matrix runs afterwards, because it only has to prove the
 * strings have not changed.
 *
 *   node scripts/perf/format-clock.mjs
 */
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'format-clock-'))
const bundle = path.join(out, 'format.mjs')

await esbuildBuild(path.join(root, 'src', 'renderer', 'src', 'lib', 'format.ts'), bundle)

// Two copies of the same module: counting constructs a `DateTimeFormat`
// subclass, and formatting through a subclass is not the cost a real call pays,
// so the counted pass and the timed pass each get a module whose cache is empty.
const countedBundle = path.join(out, 'format-counted.mjs')
const timedBundle = path.join(out, 'format-timed.mjs')
copyFileSync(bundle, countedBundle)
copyFileSync(bundle, timedBundle)
const counted = await import(pathToFileURL(countedBundle).href)
const intlBundle = path.join(out, 'intl.mjs')
await esbuildBuild(path.join(root, 'src', 'renderer', 'src', 'lib', 'intl.ts'), intlBundle)
const { dateTimeFormat: cachedDate } = await import(pathToFileURL(intlBundle).href)
const timed = await import(pathToFileURL(timedBundle).href)

const now = new Date(2026, 11, 6, 12, 0, 0)
const stamps = []
for (let index = 0; index < 200; index += 1) {
  stamps.push(new Date(2026, 11, 6, 9, 0, 0).getTime() - index * 3_600_000)
}
stamps.push(new Date(2025, 10, 12, 10, 46).getTime())
const languages = ['en', 'zh-CN']
const CALLS = 2_000

/* ---------------------------------------------------- the cold, counted pass */

/** Count the formatters the module builds; it has not been called yet. */
let built = 0
const Real = Intl.DateTimeFormat
Intl.DateTimeFormat = class extends Real {
  constructor(...args) {
    super(...args)
    built += 1
  }
}
for (let index = 0; index < CALLS; index += 1) {
  const timestamp = stamps[index % stamps.length]
  const language = languages[index % 2]
  counted.formatClock(timestamp, now, language)
  if (index % 50 === 0) {
    counted.formatDateTime(timestamp, language)
    counted.formatRelativeTime(timestamp, language, now.getTime())
    counted.formatDayBucket(timestamp, language, now)
  }
}
Intl.DateTimeFormat = Real
const formattersBuilt = built

/* ------------------------------------------------------------ the timed pass */

const started = process.hrtime.bigint()
for (let index = 0; index < CALLS; index += 1) {
  const timestamp = stamps[index % stamps.length]
  const language = languages[index % 2]
  timed.formatClock(timestamp, now, language)
}
const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6

/* ---------------------------------------------- the strings have not changed */

/**
 * The `toLocale*` bodies these functions used to run, restored here so a
 * cheaper format cannot quietly print something else. Every function the cache
 * was threaded through is compared, in both languages, on today's messages, on
 * older ones and across the week/month/year boundaries its branch depends on.
 */
function localeClock(timestamp, language) {
  const date = new Date(timestamp)
  const locale = language === 'zh-CN' ? 'zh-CN' : undefined
  const time = date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) return time
  const day = date.toLocaleDateString(locale, {
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
    month: 'short',
    day: 'numeric'
  })
  return day + ' ' + time
}

function localeDateTime(timestamp, language) {
  const date = new Date(timestamp)
  const locale = language === 'zh-CN' ? 'zh-CN' : undefined
  const sameYear = date.getFullYear() === new Date().getFullYear()
  return date.toLocaleString(locale, {
    ...(sameYear ? {} : { year: 'numeric' }),
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function localeRelative(timestamp, language, at) {
  const minutes = Math.floor((at - timestamp) / 60_000)
  if (minutes < 1) return language === 'zh-CN' ? '刚刚' : 'just now'
  if (minutes < 60) return language === 'zh-CN' ? `${minutes} 分钟前` : `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return language === 'zh-CN' ? `${hours} 小时前` : `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 7) return language === 'zh-CN' ? `${days} 天前` : `${days}d ago`
  return new Date(timestamp).toLocaleDateString(language === 'zh-CN' ? 'zh-CN' : undefined, {
    month: 'short',
    day: 'numeric'
  })
}

function localeDayBucket(timestamp, language, at) {
  const startOfToday = new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime()
  const day = 86_400_000
  const age = startOfToday - new Date(timestamp).getTime()
  if (age <= 0) return 'Today'
  if (age <= day) return 'Yesterday'
  if (age < day * 7) return 'Earlier this week'
  if (age < day * 30) return 'Earlier this month'
  return new Date(timestamp).toLocaleDateString(language === 'zh-CN' ? 'zh-CN' : undefined, {
    month: 'short',
    year: 'numeric'
  })
}

const cases = [
  ...stamps.length > 0 ? [new Date(2026, 11, 6, 9, 5), new Date(2026, 11, 12, 23, 59)] : [],
  new Date(2026, 10, 30, 8, 15),
  new Date(2026, 9, 20, 18, 40),
  new Date(2026, 0, 4, 0, 0),
  new Date(2025, 10, 12, 10, 46),
  new Date(2024, 2, 1, 7, 7)
].map((date) => date.getTime())

const mismatches = []
const compare = (name, actual, expected, seed) => {
  if (actual !== expected) mismatches.push({ name, ...seed, actual, expected })
}
for (const language of languages) {
  for (const timestamp of cases) {
    compare('formatClock', counted.formatClock(timestamp, now, language), localeClock(timestamp, language), { language, timestamp })
    compare('formatDateTime', counted.formatDateTime(timestamp, language), localeDateTime(timestamp, language), { language, timestamp })
    for (const at of [now.getTime(), now.getTime() - 6 * 86_400_000, now.getTime() - 45 * 86_400_000]) {
      compare(
        'formatRelativeTime',
        counted.formatRelativeTime(timestamp, language, at),
        localeRelative(timestamp, language, at),
        { language, timestamp, at }
      )
    }
    compare(
      'formatDayBucket',
      counted.formatDayBucket(timestamp, language, now),
      localeDayBucket(timestamp, language, now),
      { language, timestamp }
    )
  }
}

/* ------------------------------------------- a settings page's worth of rows */

/**
 * The renderer used to build a formatter per formatted value, so a 300-row
 * memory list or a calendar sheet paid for one each: this compares the shared
 * cache with that shape. `inline` is the code the components ran.
 */
const rowLocales = [undefined, 'zh-CN']
const rows = Array.from({ length: 300 }, (_, index) => now.getTime() - index * 86_400_000)
const weekdays = Array.from({ length: 7 }, (_, index) => new Date(2024, 0, 1 + index))

let rowsBuilt = 0
Intl.DateTimeFormat = class extends Real {
  constructor(...args) {
    super(...args)
    rowsBuilt += 1
  }
}
const rowsStarted = process.hrtime.bigint()
for (const timestamp of rows) {
  for (const locale of rowLocales) {
    cachedDate(locale, 'memory-date', { year: 'numeric', month: 'short', day: 'numeric' }).format(timestamp)
  }
  for (const day of weekdays) cachedDate(undefined, 'weekday-narrow', { weekday: 'narrow' }).format(day)
}
const rowsMs = Number(process.hrtime.bigint() - rowsStarted) / 1e6
Intl.DateTimeFormat = Real

const inlineStarted = process.hrtime.bigint()
for (const timestamp of rows) {
  for (const locale of rowLocales) {
    new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format(timestamp)
  }
  for (const day of weekdays) new Intl.DateTimeFormat(undefined, { weekday: 'narrow' }).format(day)
}
const inlineMs = Number(process.hrtime.bigint() - inlineStarted) / 1e6

console.log(
  JSON.stringify(
    {
      calls: CALLS,
      formattersBuilt,
      perCallUs: Number(((elapsedMs / CALLS) * 1000).toFixed(2)),
      compared: cases.length * languages.length * 4,
      mismatches: mismatches.length,
      samples: mismatches.slice(0, 3),
      rows: {
        values: rows.length * rowLocales.length + weekdays.length,
        formattersBuilt: rowsBuilt,
        ms: Number(rowsMs.toFixed(1)),
        inlineMs: Number(inlineMs.toFixed(1)),
        ratio: Number((inlineMs / Math.max(rowsMs, 0.001)).toFixed(1))
      }
    },
    null,
    2
  )
)
rmSync(out, { recursive: true, force: true })

async function esbuildBuild(entry, outfile) {
  const esbuild = require('esbuild')
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
    logLevel: 'warning',
    alias: { '@shared': path.join(root, 'src', 'shared') }
  })
}
