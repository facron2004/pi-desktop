import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  usageCacheHitPercent,
  usageDayHitRate,
  usageLevelScale
} from '../src/renderer/src/lib/usage-heatmap'

/**
 * Wave 40: the usage page is a dashboard.
 *
 * The heatmap used to paint an unused day with `--surface-sunken`, which is the
 * card's own surface in both themes: the year was there and invisible, so the
 * calendar read as a small blob of active days at the right edge of a 620px
 * column. The page is now wide, a full year is drawn, and the unused days are
 * a wash of ink. The three bubbles on the page are also the app's inverted
 * tooltip sheet (`--tip-*`), not a second overlay card.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

/**
 * The last top-level rule for a class. The shared tooltip sheet lists all three
 * classes in one selector list first, so the first match is that sheet and the
 * last is the class's own block.
 */
function lastRule(css: string, selector: string): string {
  const pattern = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g')
  const rules = [...css.matchAll(pattern)]
  return rules[rules.length - 1]?.[1] ?? ''
}

test('the usage page is a wide dashboard showing a full year of days', () => {
  const usage = read('src/renderer/src/components/settings/UsageSettings.tsx')
  assert.match(usage, /const HEATMAP_DAYS = 365/)
  assert.match(usage, /t\('Past 12 months'\)/)
  assert.match(usage, /settings-page settings-page--wide usage-page/)
  // The scale is the ranking of the days that were used, not the fraction of
  // the busiest one: one enormous day must not flatten every other step. The
  // arithmetic lives in the helper, and the next test pins its readings.
  assert.match(usage, /usageLevelScale\(cells\.map\(\(cell\) => cell\.day\.totalTokens\)\)/)

  const globalCss = read('src/renderer/src/styles/global.css')
  const wide = globalCss.match(/\.settings-page--wide\s*\{[^}]*\}/)?.[0] ?? ''
  assert.ok(wide, 'the wide settings page modifier is missing')
  assert.match(wide, /width:\s*min\(100%,\s*820px\)/)
})

test('an unused day is a visible square, and the calendar fills its card', () => {
  const css = read('src/renderer/src/styles/appearance.css')
  const cell = css.match(/\.usage-heatmap__cell\s*\{[^}]*\}/)?.[0] ?? ''
  assert.ok(cell, 'the heatmap cell rule is missing')
  assert.match(cell, /background:\s*color-mix\(in srgb, var\(--text-primary\) 8%, transparent\)/)
  assert.doesNotMatch(cell, /--surface-sunken/, 'the empty day disappears into the card again')
  assert.match(cell, /aspect-ratio:\s*1/, 'the cells no longer take their height from their width')
  assert.match(cell, /border-radius:\s*2px/)
  assert.match(
    css,
    /grid-template-columns:\s*repeat\(var\(--usage-week-count\), minmax\(0, var\(--usage-cell-size\)\)\)/
  )
  const hover = css.match(/\.usage-heatmap__cells \.usage-heatmap__cell:hover\s*\{[^}]*\}/)?.[0] ?? ''
  assert.match(hover, /box-shadow/, 'a hovered day has no outline')
  assert.match(
    css,
    /\.usage-heatmap__totals strong\s*\{[^}]*color:\s*var\(--text-primary\)/,
    'the active-day and token totals are not the line’s strong reading'
  )

  // Every active day has its own step above the unused-day wash; losing one
  // rule makes a quarter of the calendar read as "no usage".
  for (const level of ['1', '2', '3']) {
    const rule =
      css.match(new RegExp(`\\.usage-heatmap__cell\\[data-level='${level}'\\]\\s*\\{[^}]*\\}`))?.[0] ?? ''
    assert.match(
      rule,
      /background:\s*color-mix\(in srgb, var\(--accent\)/,
      `level ${level} lost its accent wash`
    )
  }
  assert.match(
    css,
    /\.usage-heatmap__cell\[data-level='4'\]\s*\{[^}]*background:\s*var\(--accent\)/,
    'the strongest step is no longer the accent itself'
  )
})

test('every usage bubble is the inverted tooltip sheet, not an overlay card', () => {
  const css = read('src/renderer/src/styles/appearance.css')
  const shared =
    css.match(
      /\.usage-tip,\s*\n\.usage-heatmap-tooltip,\s*\n\.usage-model-tooltip\s*\{[^}]*\}/
    )?.[0] ?? ''
  assert.ok(shared, 'the shared usage tooltip surface is missing')
  assert.match(shared, /border:\s*1px solid var\(--tip-border\)/)
  assert.match(shared, /background:\s*var\(--tip-surface\)/)
  assert.match(shared, /box-shadow:\s*var\(--tip-shadow\)/)
  assert.match(shared, /color:\s*var\(--tip-ink\)/)
  assert.match(shared, /animation:\s*usage-tip-in/)
  assert.doesNotMatch(shared, /--surface-overlay|--border\)|--shadow-lg/, 'the bubble kept the overlay card surface')

  // A later single-class block wins the cascade, so each one must stay a
  // layout block: repainting any of them turns a bubble back into a card.
  for (const selector of ['.usage-tip', '.usage-heatmap-tooltip', '.usage-model-tooltip']) {
    const block = lastRule(css, selector)
    assert.ok(block, `${selector} has no layout block`)
    assert.doesNotMatch(
      block,
      /background:|border:|border-radius:|box-shadow:/,
      `${selector} redeclares its surface over the inverted sheet`
    )
  }

  assert.match(css, /\.usage-heatmap-tooltip__row > span\s*\{[^}]*--tip-ink-muted/)
  assert.match(css, /\.usage-heatmap-tooltip__row > strong\s*\{[^}]*--tip-ink/)
  assert.match(css, /\.usage-model-tooltip__row > strong\s*\{[^}]*--tip-ink/)
  // The model bubble is the siblings' sheet and their type step, and its head
  // hairline follows the tip's inverted ink instead of the page border tokens.
  assert.match(css, /\.usage-model-tooltip__name\s*\{[^}]*font-size:\s*var\(--text-assist\)/)
  assert.match(css, /\.usage-model-tooltip__row\s*\{[^}]*font-size:\s*var\(--text-assist\)/)
  assert.match(
    css,
    /\.usage-model-tooltip__head\s*\{[^}]*color-mix\(in srgb, var\(--tip-ink\) 16%, transparent\)/
  )

  // The hint icon's bubble carries the same pair, and no tooltip in this block
  // sits on the raised overlay surface.
  assert.doesNotMatch(css, /\.usage-(?:tip|heatmap-tooltip|model-tooltip)[^{]*\{[^}]*var\(--surface-overlay\)/)
})

test('model distribution is a ranked row list, and the row is the reading', () => {
  const usage = read('src/renderer/src/components/settings/UsageSettings.tsx')
  assert.match(usage, /const MODEL_PREVIEW_COUNT = 8/)
  assert.match(
    usage,
    /className="usage-model-row"[\s\S]{0,200}?tabIndex=\{0\}[\s\S]{0,200}?aria-label=\{labelParts\.join\(' · '\)\}[\s\S]{0,240}?onFocus=/
  )
  assert.match(
    usage,
    /className="usage-model-row__track"[\s\S]{0,120}?className="usage-model-row__fill"/
  )
  assert.match(
    usage,
    /t\('Show all \{count\} models'\)\.replace\('\{count\}', String\(models\.length\)\)/
  )
  assert.match(usage, /aria-expanded=\{showAllModels\}/)
  assert.match(usage, /const width = Math\.max\(m\.totalTokens > 0 \? 2 : 0/)

  const css = read('src/renderer/src/styles/appearance.css')
  assert.match(
    css,
    /\.usage-model-row\s*\{[^}]*grid-template-columns:\s*minmax\(110px, 1fr\) minmax\(120px, 1\.8fr\) 64px 48px/
  )
  assert.match(css, /\.usage-model-row__fill\s*\{[^}]*background:\s*var\(--accent\)/)
  assert.match(css, /\.usage-model-row__name\s*\{[^}]*font-family:\s*var\(--font-mono\)/)
  assert.doesNotMatch(css, /\[data-series=/, 'the rainbow series table is back')
})

test('the recent-days table pairs each token count with a bar, and dates read as days', () => {
  const usage = read('src/renderer/src/components/settings/UsageSettings.tsx')
  assert.match(usage, /className="usage-days-table__bar" aria-hidden="true"/)
  assert.match(usage, /const tableDayFormatter = dateTimeFormat\(heatmap\.locale/)
  assert.match(usage, /weekday: 'short',\s*\n\s*month: 'short',\s*\n\s*day: 'numeric'/)

  const css = read('src/renderer/src/styles/appearance.css')
  assert.match(css, /\.usage-days-table__bar\s*\{[^}]*height:\s*4px/)
  assert.match(css, /\.usage-days-table__bar > span\s*\{[^}]*background:\s*var\(--accent\)/)
  assert.match(css, /\.usage-days-table td\.usage-days-table__num\s*\{[^}]*text-align:\s*right/)
})

test('the overview’s two rows are divided by one continuous rule', () => {
  const css = read('src/renderer/src/styles/appearance.css')
  const overview = css.match(/\.usage-overview\s*\{[^}]*\}/)?.[0] ?? ''
  assert.doesNotMatch(overview, /column-gap/, 'a grid gap cuts the divider into dashes')
  const metric = css.match(/\.usage-overview__metric\s*\{[^}]*\}/)?.[0] ?? ''
  assert.match(metric, /padding:\s*0 var\(--sp-5\) var\(--sp-4\) 0/)
  assert.match(metric, /border-bottom:\s*1px solid var\(--border-soft\)/)
  assert.match(css, /\.usage-overview__metric:nth-child\(4n\)\s*\{\s*padding-right:\s*0/)
})

test('the heatmap ranks used days, and an unused day has no hit rate', () => {
  const levelOf = usageLevelScale([0, 0, 1, 2, 3, 4, 5, 6, 7, 1_000_000])
  assert.equal(levelOf(0), 0)
  assert.equal(levelOf(1_000_000), 4)
  assert.ok(levelOf(1) < 4, 'the biggest day flattened every other day into the palest step')
  assert.ok(new Set([1, 2, 4, 7].map(levelOf)).size >= 2, 'the scale collapsed to one colour')
  assert.equal(usageLevelScale([5])(5), 4, 'one active day is not the strongest square')
  assert.equal(usageLevelScale([])(5), 0, 'a calendar with no usage paints a level')

  assert.equal(usageDayHitRate(undefined, undefined), '—')
  assert.equal(usageDayHitRate(0, 0), '—')
  assert.equal(usageDayHitRate(98, 2), '98.0%')
  assert.equal(usageCacheHitPercent(0, 0), null)
  assert.equal(usageCacheHitPercent(98, 2), 98)
  assert.equal(usageCacheHitPercent(0, 900, 0, 900), null)
  assert.equal(usageCacheHitPercent(50, 930, 20, 900), 50)
  assert.equal(usageDayHitRate(0, 900, 0, 900), '—')
  assert.equal(usageDayHitRate(0, 900), '0.0%')
})
