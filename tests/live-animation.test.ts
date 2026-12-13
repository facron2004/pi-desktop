import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { translate } from '../src/renderer/src/lib/i18n'
import { PROGRESS_ANIMATIONS } from '../src/shared/types'

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

/** The braces of one at-rule block, so a rule cannot be read from a neighbour. */
function blockAt(css: string, from: number): string {
  const open = css.indexOf('{', from)
  if (open < 0) return ''
  let depth = 0
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === '{') depth += 1
    if (css[index] === '}') {
      depth -= 1
      if (depth === 0) return css.slice(open, index + 1)
    }
  }
  return ''
}

function atRuleBlocks(css: string, header: string): string[] {
  const blocks: string[] = []
  for (let at = css.indexOf(header); at >= 0; at = css.indexOf(header, at + header.length)) {
    blocks.push(blockAt(css, at))
  }
  return blocks
}

test('the sidebar running mark can be the spinner or matrix rain', () => {
  const component = read('src/renderer/src/components/RunningMark.tsx')
  const sidebar = read('src/renderer/src/components/Sidebar.tsx')

  assert.match(component, /MATRIX_COLUMNS/, 'the matrix variant needs glyph columns')
  assert.match(component, /animationDelay/, 'the columns must not step together')
  assert.match(
    component,
    /<span className="running-mark running-mark--matrix" aria-hidden="true">/,
    'the rain is decoration: the row says "Running"'
  )
  assert.match(component, /<Loader2 size=\{12\}/, 'the default keeps the old spinner')
  assert.match(sidebar, /state\.settings\.progressAnimation/, 'the row follows the appearance choice')
  assert.equal(
    [...sidebar.matchAll(/<RunningMark variant=\{progressAnimation === 'matrix' \? 'matrix' : 'dots'\}/g)].length,
    3,
    'conversation, folded project and search rows share the one mark'
  )
})

test('the rain steps through a clipped column and stops under reduced motion', () => {
  const css = read('src/renderer/src/styles/sidebar-workspace.css')
  const component = read('src/renderer/src/components/RunningMark.tsx')

  // The travel is derived from the glyph count, not written twice: a column of
  // thirteen glyphs shows twelve steps, and the stream starts one window above.
  const columns = [.../const MATRIX_COLUMNS = \[([\s\S]*?)\]/.exec(component)![1].matchAll(/'([^']*)'/g)]
    .map((match) => [...match[1]])
  assert.equal(columns.length, 3, 'the rain is three columns')
  assert.ok(
    columns.every((glyphs) => glyphs.length === 13),
    'each column carries one glyph for the window and twelve steps'
  )
  const steps = columns[0].length - 1

  assert.match(
    css,
    /\.running-mark \{[^}]*display: grid;[^}]*width: var\(--sidebar-mark-slot\);[^}]*height: var\(--sidebar-mark-slot\)/,
    'the two drawings share one slot, so a running title never moves'
  )
  assert.match(
    css,
    /\.running-mark__rain \{[^}]*overflow: hidden;[^}]*user-select: none;/,
    'one glyph is visible at a time and a selection stays plain'
  )
  assert.match(
    css,
    new RegExp(`\\.running-mark__stream \\{[^}]*animation: matrix-rain-fall 1\\.35s steps\\(${steps}, end\\) infinite`),
    'the stream steps once per glyph instead of sliding'
  )
  assert.match(
    css,
    new RegExp(`@keyframes matrix-rain-fall \\{\\s*from \\{\\s*transform: translateY\\(-${steps}em\\);`),
    'the travel matches the steps, so no glyph is skipped or repeated'
  )

  const reduced = atRuleBlocks(css, '@media (prefers-reduced-motion: reduce)').join('\n')
  assert.match(
    reduced,
    /\.running-mark__rain,/,
    'the system preference hides the rain on a sidebar mark'
  )
  assert.match(
    css,
    /html\[data-reduce-motion='true'\] \.running-mark__rain \{[^}]*display: none/,
    'the app setting hides the rain too'
  )
  assert.match(
    css,
    /html\[data-reduce-motion='true'\] \.running-mark > \.spin \{[^}]*animation-duration: 0\.8s !important/,
    'the spinner behind it keeps turning under reduced motion'
  )
  const ellipsis = read('src/renderer/src/styles/conversation-stream.css')
  assert.doesNotMatch(ellipsis, /ellipsis-anim--matrix/, 'the live label is not the setting')
})

test('the choice is a setting, defaulted and normalised by the main process', () => {
  const types = read('src/shared/types.ts')
  const settings = read('src/main/settings.ts')

  assert.match(types, /export type ProgressAnimation = 'dots' \| 'matrix'/)
  assert.match(types, /progressAnimation\?: ProgressAnimation/)
  assert.match(settings, /progressAnimation: 'dots'/, 'the default keeps the dots')
  assert.match(
    settings,
    /progressAnimation: normalizeChoice\(saved\.progressAnimation, PROGRESS_ANIMATIONS, 'dots'\)/,
    'a hand-edited file cannot select an animation the renderer cannot draw'
  )
  assert.deepEqual([...PROGRESS_ANIMATIONS], ['dots', 'matrix'])
})

test('the appearance page offers both animations beside Reduce motion', () => {
  const page = read('src/renderer/src/components/settings/AppearanceSettings.tsx')

  assert.match(page, /t\('In-progress animation'\)/)
  assert.match(page, /saveChoice\('progress:dots', \{ progressAnimation: 'dots' \}\)/)
  assert.match(page, /saveChoice\('progress:matrix', \{ progressAnimation: 'matrix' \}\)/)
  assert.match(page, /savingKey === 'progress:dots'/)
  assert.match(page, /savingKey === 'progress:matrix'/)
  assert.match(page, /settings\.progressAnimation === 'matrix'/)
  assert.match(
    page,
    /'In-progress animation',\n {2}'Reduce motion'/,
    'searching the label opens the Advanced section that holds it'
  )
})

test('the new labels are translated and searchable', () => {
  assert.equal(translate('In-progress animation', 'zh-CN'), '进行中动效')
  assert.equal(translate('Dots', 'zh-CN'), '三点')
  assert.equal(translate('Matrix', 'zh-CN'), '矩阵雨')
  assert.equal(
    translate('The running mark beside a conversation in the sidebar.', 'zh-CN'),
    '侧边栏中会话旁的运行标记。'
  )
  const search = read('src/renderer/src/lib/settings-search.ts')
  assert.match(search, /label: 'In-progress animation'/)
})
