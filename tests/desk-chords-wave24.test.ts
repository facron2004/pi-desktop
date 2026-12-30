import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { SHORTCUTS, chordsFor } from '../src/renderer/src/lib/shortcuts'
import { translate } from '../src/renderer/src/lib/i18n'

/**
 * Wave 24: the two desk pages have chords.
 *
 * Scheduled tasks and the plugin marketplace live beside the conversation, not
 * in the panel, and their only doors were two sidebar foot buttons. Ctrl+Shift+S
 * and Ctrl+Shift+M toggle them, the sidebar tooltips name those chords, and the
 * keys call the same toggles as the buttons.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the desk page chords are in the one shortcut table', () => {
  assert.deepEqual(chordsFor('open-scheduled', {}), [['Ctrl', 'Shift', 'S']])
  assert.deepEqual(chordsFor('open-marketplace', {}), [['Ctrl', 'Shift', 'M']])
  assert.ok(SHORTCUTS.find((entry) => entry.id === 'open-scheduled')?.label)
  assert.ok(SHORTCUTS.find((entry) => entry.id === 'open-marketplace')?.label)
  assert.equal(translate('Open scheduled tasks', 'zh-CN'), '打开定时任务')
  assert.equal(translate('Open the plugin marketplace', 'zh-CN'), '打开插件市场')
})

test('the shell toggles both pages from the key, and the sidebar prints the chords', () => {
  const app = read('src/renderer/src/App.tsx')
  assert.match(app, /matches\('open-scheduled'\)\)\s*\{\s*event\.preventDefault\(\)\s*toggleScheduledTasks\(\)/)
  assert.match(app, /matches\('open-marketplace'\)\)\s*\{\s*event\.preventDefault\(\)\s*toggleMarketplace\(\)/)
  assert.match(app, /openSwarm,\n\s+openReview,\n\s+openCommands,\n\s+toggleScheduledTasks,\n\s+toggleMarketplace,/)

  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  assert.match(
    sidebar,
    /title=\{withChordHint\(t\('Scheduled tasks'\), 'open-scheduled', shortcutBindings, platform\)\}/
  )
  assert.match(
    sidebar,
    /title=\{withChordHint\(t\('Plugins & skills'\), 'open-marketplace', shortcutBindings, platform\)\}/
  )
})

test('the launcher lists both desk pages with their chords', () => {
  const launcher = read('src/renderer/src/components/Launcher.tsx')
  assert.match(launcher, /openScheduledTasks: \(\) => void/)
  assert.match(launcher, /id: 'scheduled-tasks'/)
  assert.match(launcher, /title: 'Scheduled tasks'/)
  assert.match(launcher, /hint: chordOf\('open-scheduled'\)/)
  assert.match(launcher, /run: \(\) => shell\.openScheduledTasks\(\)/)
  assert.match(launcher, /title: 'Plugin and skill marketplace'[\s\S]{0,120}hint: chordOf\('open-marketplace'\)/)

  const app = read('src/renderer/src/App.tsx')
  // The opener is an idempotent door, not the toggle, and it takes the shell's
  // attention away from the settings return beat before it opens (the beat is
  // cancelled by opening any page). Pin what it does — open the scheduled page
  // — not the exact one-line shape it had before that beat existed.
  assert.match(
    app,
    /const openScheduledTasks = useCallback\(\(\) => \{[\s\S]{0,200}?setDeskPage\('scheduled'\)[\s\S]{0,200}?\}, \[[^\]]*setDeskPage[^\]]*\]\)/
  )
  assert.match(
    app,
    /const openMarketplace = useCallback\(\(\) => \{[\s\S]{0,200}?setDeskPage\('marketplace'\)[\s\S]{0,200}?\}, \[[^\]]*setDeskPage[^\]]*\]\)/
  )
  assert.match(app, /openMarketplace,\n\s+openScheduledTasks,/)
})
