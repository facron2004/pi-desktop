import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Wave 21: the View menu lists every side surface and names its chord.
 *
 * The menu already showed `Ctrl+B` for the sidebar, but the tools panel had no
 * item at all and the task panel's item named no shortcut. The three toggles now
 * sit together, each with the binding the reader recorded, and all three call
 * the same handlers as the corner buttons and the launcher.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the View menu lists the tools panel and both rail/panel chords', () => {
  const menu = read('src/renderer/src/components/AppMenuBar.tsx')
  assert.match(menu, /toolsPanelOpen: boolean/)
  assert.match(menu, /onToggleToolsPanel: \(\) => void/)
  assert.match(menu, /label: toolsPanelOpen \? t\('Hide tools panel'\) : t\('Show tools panel'\)/)
  assert.match(menu, /onSelect: onToggleToolsPanel/)
  assert.match(menu, /shortcut: chord\('toggle-tools-panel'\)/)
  assert.match(menu, /shortcut: chord\('toggle-task-rail'\)/)
  assert.match(menu, /shortcut: chord\('toggle-sidebar'\)/)

  // The shell owns the state and the handlers the menu calls.
  const app = read('src/renderer/src/App.tsx')
  assert.match(app, /toolsPanelOpen=\{changesOpen && !panelConcealed\}/)
  assert.match(app, /onToggleToolsPanel=\{togglePanelFromCorner\}/)
  assert.match(app, /taskRailOpen=\{effectiveTaskRailOpen\}/)
  assert.match(app, /onToggleTaskPanel=\{toggleTaskPanel\}/)
})

test('the View menu groups its rows into surfaces, pages, desk pages and conversation', () => {
  const menu = read('src/renderer/src/components/AppMenuBar.tsx')
  // Terminal closes the pages group; the desk pages follow it after a rule.
  const terminal = menu.indexOf("label: t('Terminal')")
  const scheduled = menu.indexOf("label: t('Scheduled tasks')")
  const marketplace = menu.indexOf("label: t('Plugin and skill marketplace')")
  const tree = menu.indexOf("label: t('Session tree')")
  const compact = menu.indexOf("label: t('Compact')")
  assert.ok(terminal > 0 && terminal < scheduled && scheduled < marketplace && marketplace < tree)
  assert.match(menu.slice(terminal, scheduled), /\{ separator: true \},/)
  assert.match(menu.slice(marketplace, tree), /\{ separator: true \},/)
  // Compact belongs to the conversation group, not its own trailing section.
  assert.ok(compact > tree)
  assert.doesNotMatch(menu.slice(tree, compact), /\{ separator: true \},/)
})

test('the View menu lists the Review page beside its own chord', () => {
  const menu = read('src/renderer/src/components/AppMenuBar.tsx')
  assert.match(menu, /onOpenReview: \(\) => void/)
  assert.match(menu, /label: t\('Review'\), onSelect: onOpenReview, shortcut: chord\('open-review'\)/)

  const app = read('src/renderer/src/App.tsx')
  assert.match(app, /onOpenReview=\{openReview\}/)
})

test('the View menu also lists the other four pages, with their chords', () => {
  const menu = read('src/renderer/src/components/AppMenuBar.tsx')
  for (const [label, id, prop] of [
    ['Images', 'open-images', 'onOpenImages'],
    ['Swarm', 'open-swarm', 'onOpenSwarm'],
    ['Scheduled tasks', 'open-scheduled', 'onOpenScheduledTasks'],
    ['Plugin and skill marketplace', 'open-marketplace', 'onOpenMarketplace']
  ] as const) {
    assert.match(menu, new RegExp(`label: t\\('${label}'\\)[\\s\\S]{0,160}onSelect: ${prop}[\\s\\S]{0,160}shortcut: chord\\('${id}'\\)`))
    assert.match(menu, new RegExp(`${prop}: \\(\\) => void`), `${prop} is not in the props type`)
  }

  const app = read('src/renderer/src/App.tsx')
  assert.match(app, /onOpenImages=\{openImages\}/)
  assert.match(app, /onOpenSwarm=\{openSwarm\}/)
  assert.match(app, /onOpenScheduledTasks=\{openScheduledTasks\}/)
  assert.match(app, /onOpenMarketplace=\{openMarketplace\}/)
})
