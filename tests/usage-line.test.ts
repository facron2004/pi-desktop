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
