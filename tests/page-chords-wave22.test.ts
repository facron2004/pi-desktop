import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { SHORTCUTS, chordsFor } from '../src/renderer/src/lib/shortcuts'
import { translate } from '../src/renderer/src/lib/i18n'

/**
 * Wave 22: the View menu's four pages have chords.
 *
 * Review changes, Project files, Browser and Music were the only View rows
 * without a chord, so opening one meant the menu, the launcher or the panel
 * strip. Each now has a chord in the one SHORTCUTS table and a handler call in
 * the shell, and the menu prints the chord it is bound to.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('every page chord is in the one shortcut table', () => {
  assert.deepEqual(chordsFor('open-changes', {}), [['Ctrl', 'Shift', 'R']])
  assert.deepEqual(chordsFor('open-files', {}), [['Ctrl', 'Shift', 'E']])
  assert.deepEqual(chordsFor('open-browser', {}), [['Ctrl', 'Alt', 'B']])
  assert.deepEqual(chordsFor('open-music', {}), [['Ctrl', 'Alt', 'M']])
  assert.deepEqual(chordsFor('open-images', {}), [['Ctrl', 'Alt', 'I']])
  assert.deepEqual(chordsFor('open-swarm', {}), [['Ctrl', 'Alt', 'S']])
  assert.deepEqual(chordsFor('open-review', {}), [['Ctrl', 'Alt', 'R']])
  for (const id of [
    'open-changes',
    'open-files',
    'open-browser',
    'open-music',
    'open-images',
    'open-swarm',
    'open-review'
  ] as const) {
    assert.ok(SHORTCUTS.find((entry) => entry.id === id)?.label, `${id} has no label`)
  }
  assert.equal(translate('Open the changed files', 'zh-CN'), '打开变更文件页')
  assert.equal(translate('Open the project files', 'zh-CN'), '打开项目文件页')
  assert.equal(translate('Open the browser page', 'zh-CN'), '打开浏览器页')
  assert.equal(translate('Open the music player', 'zh-CN'), '打开音乐播放器')
  assert.equal(translate('Open the images page', 'zh-CN'), '打开图片页')
  assert.equal(translate('Open the swarm page', 'zh-CN'), '打开集群页')
  assert.equal(translate('Open the review page', 'zh-CN'), '打开评审页')
})

test('the shell opens each page from its chord, and the menu prints it', () => {
  const app = read('src/renderer/src/App.tsx')
  for (const [id, opener] of [
    ['open-changes', 'openChanges'],
    ['open-files', 'openFiles'],
    ['open-browser', 'openBrowser'],
    ['open-music', 'openMusic'],
    ['open-images', 'openImages'],
    ['open-swarm', 'openSwarm'],
    ['open-review', 'openReview']
  ] as const) {
    assert.match(app, new RegExp(`matches\\('${id}'\\)`), `${id} is not handled`)
    assert.match(
      app,
      new RegExp(`matches\\('${id}'\\)\\)\\s*\\{\\s*event\\.preventDefault\\(\\)\\s*${opener}\\(\\)`),
      `${id} does not call ${opener}`
    )
  }
  // The keydown effect closes over the openers.
  assert.match(app, /openChanges,\n\s+openFiles,\n\s+openBrowser,\n\s+openMusic,\n\s+openImages,\n\s+openSwarm,\n\s+openReview,/)

  const menu = read('src/renderer/src/components/AppMenuBar.tsx')
  for (const [label, id] of [
    ['Review changes', 'open-changes'],
    ['Project files', 'open-files'],
    ['Browser', 'open-browser'],
    ['Music', 'open-music']
  ] as const) {
    assert.match(
      menu,
      new RegExp(`label: t\\('${label}'\\), onSelect: \\w+, shortcut: chord\\('${id}'\\)`),
      `${label} does not show its chord`
    )
  }
})
