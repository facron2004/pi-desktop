import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

/**
 * The context bar is one bar, and its filled part is split into the category
 * colours.
 *
 * It used to be a single accent-coloured fill while the three legend rows below
 * it (system prompt, tool definitions, conversation messages) carried colours
 * that appeared nowhere else. A second composition strip was tried and retired:
 * it repeated the same reading under itself. The fill itself now carries the
 * split — one segment per category, in proportion to the category's tokens —
 * and the track behind it is the rest of the window.
 */
test('the filled part of the bar is one segment per category row', () => {
  const panel = read('src/renderer/src/components/ContextPanel.tsx')
  // One bar, and no second composition strip.
  assert.match(panel, /className="ctx__bar"/)
  assert.doesNotMatch(panel, /ctx__composition|ctx__bars/, 'the retired second bar is back')
  // The fill keeps the window reading as its width, and takes its rows from
  // the same shares the legend explains.
  assert.ok(
    panel.includes('style={{ width: `${clamped}%` }}'),
    'the fill no longer measures the reading against the window'
  )
  assert.match(panel, /contextShares\(breakdown, current\.tokens\)/, 'the split ignores the reading it fills')
  assert.match(
    panel,
    /shares\.map\(\(\{ kind, share \}\) => \([\s\S]{0,240}data-kind=\{kind\}[\s\S]{0,120}flexGrow: share \/ painted/,
    'a segment does not carry its category and its normalised part of the fill'
  )
  // A split that stops short of the reading is not painted as categories at
  // all: the fill keeps its own accent ink rather than claiming an unknown
  // remainder is one of the rows.
  assert.match(panel, /const split = painted >= 0\.995/, 'a short split is still painted as categories')
  assert.match(panel, /\{split\s*\?\s*shares\.map\(/, 'the fill draws segments even when the split stops short')
  assert.doesNotMatch(panel, /ctx__segment--rest|unpainted/, 'the retired remainder segment is back')
  // The bar is decoration: the legend below states the values in words.
  assert.match(panel, /className="ctx__bar" aria-hidden="true"/)
})

test('a segment and the legend row it explains wear the same token', () => {
  const css = read('src/renderer/src/styles/global.css')
  const tokens = read('src/renderer/src/styles/tokens.css')
  for (const [kind, token] of [
    ['system', '--ctx-system'],
    ['tools', '--ctx-tools'],
    ['messages', '--ctx-messages']
  ] as const) {
    assert.match(
      css,
      new RegExp(`\\.ctx__segment\\[data-kind='${kind}'\\] \\{\\s*background: var\\(${token}\\);`),
      `the ${kind} segment does not wear ${token}`
    )
    // The base swatch carries the system token; the other two override it by
    // their own kind, exactly as the segments do.
    assert.match(
      css,
      kind === 'system'
        ? /\.ctx__swatch \{[^}]*background: var\(--ctx-system\);/
        : new RegExp(`\\.ctx__swatch\\[data-kind='${kind}'\\] \\{\\s*background: var\\(${token}\\);`),
      `the ${kind} swatch does not wear ${token}`
    )
    assert.match(tokens, new RegExp(`${token}: #[0-9a-f]{6};`), `${token} is not defined`)
  }
  // No literal swatch colour may come back: the bar would then drift from the
  // legend the next time one of them is retuned.
  assert.doesNotMatch(css, /\.ctx__swatch \{[^}]*#[0-9a-f]{3,6}/i, 'a swatch hard-codes its colour again')
})

test('the fill clips its segments and the track stays the window', () => {
  const css = read('src/renderer/src/styles/global.css')
  // The track is the window; the fill is the reading, rounded and clipped so
  // the segments follow its ends.
  assert.match(
    css,
    /\.ctx__bar \{[\s\S]{0,160}?height: 5px;[\s\S]{0,160}?border-radius: var\(--r-xs\);[\s\S]{0,80}?background: var\(--bg-active\);[\s\S]{0,60}?overflow: hidden;/
  )
  assert.match(
    css,
    /\.ctx__fill \{[\s\S]{0,180}?display: flex;[\s\S]{0,240}?overflow: hidden;[\s\S]{0,120}?transition: width var\(--dur-base\) var\(--ease\);/
  )
  // The segments are weighted by their token counts and share the fill, so
  // rounding can never leave a gap of fill ink between two categories.
  assert.match(
    css,
    /\.ctx__segment \{[\s\S]{0,200}?flex-basis: 0;[\s\S]{0,120}?flex-shrink: 1;/,
    'the segments are not weighted by their token counts'
  )
  // A short split leaves the fill without segments, so its own accent ink is
  // what the remainder shows; a separate remainder colour must not come back.
  assert.doesNotMatch(css, /\.ctx__segment--rest/, 'the retired remainder segment is back')
})

test('the light theme deepens the marks until they clear the track', () => {
  const tokens = read('src/renderer/src/styles/tokens.css')
  const light = tokens.slice(tokens.indexOf(":root[data-theme='light']"))
  // The dark theme's mid-tones measured 1.1–1.7:1 on a light track — the first
  // part of the fill merged into the unfilled window. The light block must
  // override all three, and the bar and the swatches keep reading the tokens.
  for (const token of ['--ctx-system', '--ctx-tools', '--ctx-messages']) {
    assert.match(light, new RegExp(`${token}: #[0-9a-f]{6};`), `${token} keeps its dark mid-tone in the light theme`)
  }
})
