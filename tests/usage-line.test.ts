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

