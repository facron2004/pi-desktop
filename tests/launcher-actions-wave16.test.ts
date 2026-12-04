import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { translate } from '../src/renderer/src/lib/i18n'

/**
 * Wave 16: the palette offers the journeys the shell learnt.
 *
 * Rounds 5 and 7 added `Ctrl+Alt+↑/↓` (walk the sidebar's conversations) and
 * `Ctrl+Tab` (walk the panel's pages), and the project rows gained "show in the
 * file manager" long before that. None of them were listed in the launcher, so
 * a reader who does not know the chord could not find them.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the launcher lists the conversation walk with its chord', () => {
  const source = read('src/renderer/src/components/Launcher.tsx')
  assert.match(source, /id: 'next-conversation'/)
  assert.match(source, /id: 'previous-conversation'/)
  assert.match(source, /detail: \{ step: 1 \}/, 'next conversation sends no direction')
  assert.match(source, /detail: \{ step: -1 \}/, 'previous conversation sends no direction')
  assert.match(source, /hint: chordOf\('next-chat'\)/)
  assert.match(source, /hint: chordOf\('previous-chat'\)/)
  // One conversation would wrap to itself; the palette hides the pair.
  assert.match(source, /action\.id === 'next-conversation' \|\| action\.id === 'previous-conversation'\)/)
  assert.match(source, /return sessions\.length > 1/)
})

test('the launcher offers the project folder and its path', () => {
  const source = read('src/renderer/src/components/Launcher.tsx')
  assert.match(source, /id: 'reveal-project'/)
  assert.match(source, /shell\.openInExplorer\(workspace\.path\)/)
  assert.match(source, /id: 'copy-project-path'/)
  assert.match(source, /navigator\.clipboard\.writeText\(workspace\.path\)/)
  assert.match(source, /return Boolean\(workspace\)/)
  assert.equal(translate('Show the project folder', 'zh-CN'), '在文件管理器中显示项目文件夹')
  assert.equal(translate('Copy the project path', 'zh-CN'), '复制项目路径')
})
