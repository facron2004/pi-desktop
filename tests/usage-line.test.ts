import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * The usage line is a running summary, not a finished-turn report.
 *
 * It used to hide its readings while a run was live, leaving only the context
 * ring. That made the reader lose the token count and speed they were comparing
 * against exactly during the long turn they needed them for. The line now keeps
 * all three controls; the ring is still the live window gauge.
 *
 * The composer's other rule — an interjection always steers the running turn —
 * is pinned from the sources it lives in.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the usage line keeps its readings while a run is live', () => {
  const bar = read('src/renderer/src/components/UsageBar.tsx')
  assert.doesNotMatch(bar, /usageReadingsVisible/, 'a live-run gate still hides the readings')
  assert.equal(
    (bar.match(/className="usage-bar__control/g) ?? []).length,
    2,
    'the turn/speed and token/cache controls are not both rendered'
  )
  assert.match(bar, /<ContextRing sessionKey=\{sessionKey\} \/>/, 'the live window ring is missing')
})

test('the usage line is held open before its first reading', () => {
  const bar = read('src/renderer/src/components/UsageBar.tsx')
  const css = read('src/renderer/src/styles/usage-bar.css')
  // The reading arrives with the first answer. Until then the composer used to
  // sit on the window's floor and jump up by the line's height when the bar
  // appeared; the conversation holds the line from the moment it has a prompt,
  // with a placeholder the bar replaces without moving the box above it.
  assert.match(
    bar,
    /hasConversation: slice\.items\.length > 0 \|\| slice\.run\.phase !== 'idle' \|\| slice\.hydrating,?/,
    'a conversation no longer holds the line from its first prompt or while its history loads'
  )
  assert.match(
    bar,
    /return hasConversation \? <div className="usage-placeholder" aria-hidden="true" \/> : null/,
    'the empty line is either missing or not reserved as a silent placeholder'
  )
  assert.match(
    css,
    /\.usage-placeholder \{[\s\S]*?min-height: var\(--usage-control-height\);[\s\S]*?margin: var\(--sp-2\) auto;/,
    'the placeholder does not take the bar’s own height and margins'
  )
  assert.match(
    css,
    /\.usage-bar,\n\.usage-placeholder \{\n {2}--usage-control-height: calc\(18px \* var\(--font-scale, 1\)\);/,
    'the placeholder and the bar no longer share one control height'
  )
})

test('each reading wears the glyph of the card it opens', () => {
  const bar = read('src/renderer/src/components/UsageBar.tsx')
  const panel = read('src/renderer/src/components/UsagePanel.tsx')
  // Three marks: one per control, plus the rate reading inside the first —
  // turns/steps and tok/s are different kinds of figure, so each is labelled.
  assert.equal(
    (bar.match(/className="usage-bar__icon"/g) ?? []).length,
    3,
    'the bar no longer wears one glyph per control plus one on the rate'
  )
  // A control's mark is also the title glyph of its card: a trigger and its
  // panel are one vocabulary.
  for (const glyph of ['Activity', 'Sigma']) {
    assert.match(bar, new RegExp(`<${glyph} className="usage-bar__icon"`), `${glyph} is not a bar mark`)
    assert.match(panel, new RegExp(`<${glyph} size=\\{14\\}`), `${glyph} is not a card's title mark`)
  }
  // The rate's own glyph labels a reading, not a card, so only the bar wears it.
  assert.match(bar, /<Zap className="usage-bar__icon"/, 'the rate lost its glyph')
  assert.doesNotMatch(panel, /\bZap\b/, 'the rate glyph leaked into a card title')
  // None of these survive a 12px box: a dial reads as a broken circle, a
  // cylinder as three ridges, a hashtag names nothing.
  assert.doesNotMatch(bar, /import \{[^}]*\b(Gauge|Database|Hash)\b/, 'a glyph that blurs at 12px is back in the bar')
})

test('an unmeasured rate keeps its slot and its unit', () => {
  const bar = read('src/renderer/src/components/UsageBar.tsx')
  const css = read('src/renderer/src/styles/usage-bar.css')
  // "· —" alone read as a second separator, and removing the reading shifted
  // the centred line the moment a run reported its first rate. The dash now
  // carries its unit, in the faint ink a label takes.
  assert.match(bar, /metrics\.tps !== null/, 'the speed reading is no longer conditional on a measurement')
  assert.match(
    bar,
    /className="usage-bar__none">— \{t\('tok\/s'\)\}<\/span>/,
    'an unmeasured rate no longer prints its unit beside the dash'
  )
  assert.match(
    css,
    /\.usage-bar__none \{\s*color: var\(--text-faint\);?\s*\}/,
    'the empty reading does not take the label ink'
  )
  assert.equal(
    (bar.match(/className="usage-bar__dot"/g) ?? []).length,
    2,
    'the two controls do not each separate their readings with a dot'
  )
})

test('an interjection always steers the running turn', () => {
  const composer = read('src/renderer/src/components/Composer.tsx')
  assert.match(composer, /const kind: QueueKind = 'steer'/, 'the composer no longer steers every prompt')
  assert.doesNotMatch(composer, /followUpMode/, 'the composer still reads the queue-or-steer preference')
  const settings = read('src/renderer/src/components/settings/GeneralSettings.tsx')
  assert.doesNotMatch(
    settings,
    /Follow-up handling method/,
    'Settings still offers a delivery choice the composer ignores'
  )
  const search = read('src/renderer/src/lib/settings-search.ts')
  assert.doesNotMatch(search, /Follow-up handling method/, 'settings search still lists the retired row')
})

/**
 * The usage cards are a glance, not a sheet.
 *
 * Each of them opens under a number the reader is already reading, and the card
 * used to be 340px wide with 24px rows: it covered the answer it was about. The
 * three cards now share one compact width and rhythm, so the numbers line up
 * whether the card came from the transcript's footer or the composer's bar.
 */
test('the usage cards stay compact', () => {
  const css = read('src/renderer/src/styles/usage-bar.css')
  const row = /\.usage-panel__row \{([\s\S]*?)\}/.exec(css)?.[1] ?? ''
  assert.match(row, /padding: 2px 0;/, 'the usage rows lost their compact vertical rhythm')
  assert.match(row, /gap: var\(--sp-3\);/, 'the usage rows reopened the wide label/value gutter')
  assert.match(row, /line-height: var\(--leading-assist\);/, 'the usage rows no longer sit on the 12px line')
  const stream = read('src/renderer/src/styles/conversation-stream.css')
  assert.match(
    stream,
    /\.usage-popover__body \{\s*padding: 0;/,
    'the turn usage card kept a second padded layer inside the popover'
  )
  const bar = read('src/renderer/src/components/UsageBar.tsx')
  const composerWidths = [...bar.matchAll(/width=\{(\d+)\}/g)].map((match) => Number(match[1]))
  assert.deepEqual(composerWidths, [250, 250], 'the composer usage cards are not both the compact width')
  const thread = read('src/renderer/src/components/Thread.tsx')
  assert.match(
    thread,
    /width=\{250\}\s+className="usage-popover"/,
    'the turn usage card is not the compact width'
  )
})

/**
 * The ring is the usage line's third control, and it wears the same bubble as
 * the two readings beside it: a quiet grey wash under the pointer and the same
 * wash while its card is open. A rewrite once kept only an ink change on hover
 * and painted the open state in the accent, which made the trigger read as
 * intent instead of as a control.
 */
/**
 * The total includes the children, and the card says so.
 *
 * A subagent — and a Swarm worker — is its own Pi process, so its tokens never
 * reach Pi's own session statistics. The reader is still asking what this
 * conversation cost, so the figure is folded into the totals, and the card
 * names the delegated share instead of leaving the difference unexplained. A
 * conversation that delegated nothing must not grow the row.
 */
test('the usage card folds delegated tokens into the total and names their share', () => {
  const panel = read('src/renderer/src/components/UsagePanel.tsx')
  assert.match(
    panel,
    /metrics\.subagentTaskCount > 0 && metrics\.subagentTokens > 0 \?/,
    'the delegated-share row is printed even when there is no delegated spend'
  )
  assert.match(panel, /t\('Subagents and swarm workers'\)/)
  assert.match(panel, /formatExactTokens\(metrics\.subagentTokens\)/)
  assert.match(panel, /t\('Includes subagents and swarm workers'\)/)
  const metrics = read('src/renderer/src/lib/session-metrics.ts')
  assert.match(metrics, /const totalTokens = parentTotal \+ subagents\.tokens/, 'child tokens left the conversation total')
})

test('the context ring wears its grey bubble while hovered and open', () => {
  const css = read('src/renderer/src/styles/global.css')
  const bubble = /button\.context-ring:hover,\s*\nbutton\.context-ring\[data-active='true'\] \{([^}]*)\}/.exec(css)?.[1] ?? ''
  assert.match(bubble, /background: var\(--bg-hover\);/, 'the ring lost its grey hover/open bubble')
  assert.match(bubble, /border-color: var\(--border\);/, 'the ring bubble lost its hairline')
  assert.match(bubble, /color: var\(--text\);/, 'the ring bubble does not lift its ink')
  assert.doesNotMatch(css, /button\.context-ring\[data-active='true'\][^{]*\{[^}]*--accent/, 'the open ring is painted in the accent')
  const label =
    /button\.context-ring:hover \.context-ring__label,\s*\nbutton\.context-ring\[data-active='true'\] \.context-ring__label \{([^}]*)\}/.exec(css)?.[1] ?? ''
  assert.match(label, /color: var\(--text\);/, 'the percentage stays muted inside the bubble')
  const base = /button\.context-ring \{([^}]*)\}/.exec(css)?.[1] ?? ''
  assert.match(base, /border-radius: var\(--r-full\);/, 'the ring bubble is no longer a pill')
  assert.match(base, /transition:[\s\S]*?border-color var\(--dur-fast\)/, 'the bubble appears without its colour transition')
})

