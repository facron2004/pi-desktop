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

test('a live label can draw the dots or the matrix rain', () => {
  const component = read('src/renderer/src/components/AnimatedEllipsis.tsx')

  assert.match(component, /ProgressAnimation/, 'the variant is typed')
  assert.match(component, /ellipsis-anim--\$\{variant\}/, 'the variant names the block')
  assert.match(component, /MATRIX_COLUMNS/, 'the rain needs its glyph columns')
  assert.match(component, /ellipsis-anim__rain-glyph/)
  assert.match(component, /animationDelay/, 'the columns must not step together')
  assert.match(
    component,
    /\{variant === 'matrix' \? \(\s*<span className="ellipsis-anim__rain" aria-hidden="true">/,
    'the rain itself is decoration, and only the matrix variant draws it'
  )
  assert.match(component, /ellipsis-anim__text/, 'the ellipsis stays in the text')
  assert.match(component, /ellipsis-anim__dots/, 'the dots stay as the reduced-motion fallback')
  assert.match(
    component,
    /state\.settings\.progressAnimation/,
    'the label must follow the appearance choice'
  )
  assert.match(component, /variant=\{animation === 'matrix' \? 'matrix' : 'dots'\}/)
})

test('the rain steps through a clipped column and stops under reduced motion', () => {
  const css = read('src/renderer/src/styles/conversation-stream.css')
  const component = read('src/renderer/src/components/AnimatedEllipsis.tsx')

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

  assert.match(css, /\.ellipsis-anim--matrix \.ellipsis-anim__dots \{[^}]*display: none/)
  assert.match(
    css,
    /\.ellipsis-anim__dots,\s*\.ellipsis-anim__rain \{\s*user-select: none;/,
    'the moving marks stay out of a copied selection; the clipped ellipsis does not'
  )
  assert.match(
    css,
    /\.ellipsis-anim--matrix \{[^}]*display: inline-block;[^}]*vertical-align: -0\.2em/,
    'the rain owns a one-line box at the text baseline'
  )
  assert.match(
    css,
    /\.ellipsis-anim__rain-col \{[^}]*height: 1em;[^}]*overflow: hidden/,
    'one glyph is visible at a time'
  )
  assert.match(
    css,
    new RegExp(`\\.ellipsis-anim__rain-stream \\{[^}]*animation: matrix-rain-fall 1\\.35s steps\\(${steps}, end\\) infinite`),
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
    /\.ellipsis-anim--matrix \{[^}]*display: inline-flex[^}]*width: auto[^}]*vertical-align: baseline/,
    'the reduced-motion box goes back to the dots layout'
  )
  assert.match(
    reduced,
    /\.ellipsis-anim--matrix \.ellipsis-anim__rain \{[^}]*display: none/,
    'the system preference hides the rain'
  )
  assert.match(
    reduced,
    /\.ellipsis-anim--matrix \.ellipsis-anim__dots \{[^}]*display: inline-flex/,
    'and shows the static dots instead'
  )
  assert.match(
    css,
    /html\[data-reduce-motion='true'\] \.ellipsis-anim--matrix \{[^}]*display: inline-flex[^}]*width: auto/,
    'the app setting resets the matrix box too'
  )
  assert.match(
    css,
    /html\[data-reduce-motion='true'\] \.ellipsis-anim--matrix \.ellipsis-anim__rain \{[^}]*display: none/,
    'the app setting hides the rain too'
  )
  assert.match(
    css,
    /html\[data-reduce-motion='true'\] \.ellipsis-anim--matrix \.ellipsis-anim__dots \{[^}]*display: inline-flex/,
    'the app setting falls back to the dots'
  )
  assert.match(
    css,
    /html\[data-reduce-motion='true'\] \.ellipsis-anim--matrix \.ellipsis-anim__dots > span \{[^}]*opacity: 0\.65/,
    'the static fallback is not left at the animation’s dimmest frame'
  )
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
    translate('The animation beside a live label while Pi is working.', 'zh-CN'),
    'Pi 工作时，活动标签旁播放的动画。'
  )
  const search = read('src/renderer/src/lib/settings-search.ts')
  assert.match(search, /label: 'In-progress animation'/)
})
