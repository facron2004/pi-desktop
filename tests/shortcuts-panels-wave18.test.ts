import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { SHORTCUTS, chordsFor } from '../src/renderer/src/lib/shortcuts'
import { translate } from '../src/renderer/src/lib/i18n'

/**
 * Wave 18: the two side surfaces have chords.
 *
 * Round 14 put both toggles in the launcher; the corner buttons and the palette
 * were still their only doors. Ctrl+J is the panel chord every editor has, and
 * Ctrl+Alt+T follows the Alt row the app already uses for secondary walks.
 * Both call the corner controls' own handlers.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the panel and rail chords are in the one shortcut table', () => {
  assert.deepEqual(chordsFor('toggle-tools-panel', {}), [['Ctrl', 'J']])
  assert.deepEqual(chordsFor('toggle-task-rail', {}), [['Ctrl', 'Alt', 'T']])
  for (const id of ['toggle-tools-panel', 'toggle-task-rail'] as const) {
    assert.ok(SHORTCUTS.find((entry) => entry.id === id)?.label, `${id} has no label`)
  }
  assert.equal(translate('Open or close the tools panel', 'zh-CN'), '打开或关闭工具栏')
  // Read the row's own label: the dialog renders `t(entry.label)`, so the key to
  // translate is whatever the table says today, not a spelling copied in here
  // (it said `…the task status rail` long after the row was renamed, and the
  // dialog drew one English row because of it).
  const railLabel = SHORTCUTS.find((entry) => entry.id === 'toggle-task-rail')?.label
  assert.ok(railLabel, 'the task rail row has no label')
  assert.equal(translate(railLabel, 'zh-CN'), '打开或关闭任务状态')
})

test('the shell handles both chords with the corner handlers', () => {
  const app = read('src/renderer/src/App.tsx')
  assert.match(app, /matches\('toggle-tools-panel'\)/)
  assert.match(app, /matches\('toggle-task-rail'\)/)
  assert.match(app, /event\.preventDefault\(\)\n\s+togglePanelFromCorner\(\)/)
  assert.match(app, /event\.preventDefault\(\)\n\s+toggleTaskPanel\(\)/)
  // The keydown effect must re-install its listener when either handler changes.
  assert.match(app, /togglePanelFromCorner,\n\s+toggleTaskPanel,/)
})
