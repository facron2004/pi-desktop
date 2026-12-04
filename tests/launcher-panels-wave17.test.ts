import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { translate } from '../src/renderer/src/lib/i18n'

/**
 * Wave 17: the palette can open the two side surfaces.
 *
 * The tools panel's only door was the corner toggle, and the task rail's only
 * door was its own small button in the title bar; neither had a chord or a
 * palette entry. Both are now launcher actions that call the same handlers the
 * corner controls use, so the two doors cannot disagree about what "open" means.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the shell exposes the panel and rail state the palette reads', () => {
  const launcher = read('src/renderer/src/components/Launcher.tsx')
  assert.match(launcher, /panelOpen: boolean/)
  assert.match(launcher, /railOpen: boolean/)
  assert.match(launcher, /railAvailable: boolean/)
  assert.match(launcher, /togglePanel: \(\) => void/)
  assert.match(launcher, /toggleRail: \(\) => void/)

  const app = read('src/renderer/src/App.tsx')
  assert.match(app, /panelOpen: changesOpen && !panelConcealed/)
  assert.match(app, /togglePanel: togglePanelFromCorner/)
  assert.match(app, /railOpen: effectiveTaskRailOpen/)
  assert.match(app, /railAvailable: hasItems && !deskPage/)
  assert.match(app, /toggleRail: toggleTaskPanel/)
})

test('the palette lists both toggles and hides a rail that is not there', () => {
  const launcher = read('src/renderer/src/components/Launcher.tsx')
  assert.match(launcher, /id: 'toggle-panel'/)
  assert.match(launcher, /title: shell\.panelOpen \? 'Hide tools panel' : 'Show tools panel'/)
  assert.match(launcher, /id: 'toggle-rail'/)
  assert.match(launcher, /title: shell\.railOpen \? 'Hide task status' : 'Show task status'/)
  assert.match(launcher, /if \(action\.id === 'toggle-rail'\) return shell\.railAvailable/)
  assert.match(launcher, /run: \(\) => shell\.togglePanel\(\)/)
  assert.match(launcher, /run: \(\) => shell\.toggleRail\(\)/)
  assert.equal(translate('Show tools panel', 'zh-CN'), '显示工具栏')
  assert.equal(translate('Hide tools panel', 'zh-CN'), '隐藏工具栏')
})
