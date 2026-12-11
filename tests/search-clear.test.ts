import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const read = (file: string): string => readFileSync(path.resolve(process.cwd(), file), 'utf8')

/**
 * One clear control per search field.
 *
 * A `type="search"` input draws the UA cancel glyph, and the app draws a clear
 * button of its own in the same field — so the marketplace and the settings
 * search showed two × side by side. Every desktop search field has its own
 * control, so the UA mark is hidden once, in the shared controls, rather than
 * by each surface that happens to remember.
 */
test('the UA search cancel is hidden once, in the shared controls', () => {
  const controls = read('src/renderer/src/styles/base/controls.css')
  assert.match(
    controls,
    /input\[type='search'\]::-webkit-search-cancel-button \{\s*display: none;\s*\}/
  )

  // The per-surface hiders are gone; a second rule is a second decision.
  for (const file of [
    'src/renderer/src/styles/archived-settings.css',
    'src/renderer/src/styles/scheduled-tasks.css'
  ]) {
    assert.doesNotMatch(read(file), /::-webkit-search-cancel-button/)
  }
})

test('every desktop search field draws its own clear control', () => {
  assert.match(
    read('src/renderer/src/components/Marketplace.tsx'),
    /type="search"[\s\S]*?aria-label=\{t\('Clear the filter'\)\}/
  )
  assert.match(
    read('src/renderer/src/components/SettingsScreen.tsx'),
    /type="search"[\s\S]*?aria-label=\{t\('Clear the search'\)\}/
  )
  assert.match(
    read('src/renderer/src/components/ArchivedSessionsSettings.tsx'),
    /type="search"[\s\S]*?className="icon-btn archive-search__clear"/
  )
  assert.match(
    read('src/renderer/src/components/ScheduledTasksDialog.tsx'),
    /type="search"[\s\S]*?className="icon-btn scheduled-tasks__search-clear"/
  )
})
