import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { translate } from '../src/renderer/src/lib/i18n'
import { PROGRESS_ANIMATIONS } from '../src/shared/types'
import {
  MATRIX_CYCLE_MS,
  MATRIX_PIXELS,
  MATRIX_SIZE,
  matrixDelay,
  matrixTurn
} from '../src/renderer/src/components/RunningMark'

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

test('the sidebar running mark can be the spinner or a pixel matrix', () => {
  const component = read('src/renderer/src/components/RunningMark.tsx')
  const sidebar = read('src/renderer/src/components/Sidebar.tsx')

  assert.match(component, /MATRIX_PIXELS/, 'the matrix variant needs a pixel grid')
  assert.match(component, /animationDelay/, 'the pixels must not light together')
  assert.match(
    component,
    /<span className="running-mark running-mark--matrix" aria-hidden="true">/,
    'the grid is decoration: the row says "Running"'
  )
  assert.match(component, /<Loader2 size=\{12\}/, 'the default keeps the old spinner')
  assert.match(sidebar, /state\.settings\.progressAnimation/, 'the row follows the appearance choice')
  assert.equal(
    [...sidebar.matchAll(/<RunningMark variant=\{progressAnimation === 'matrix' \? 'matrix' : 'dots'\}/g)].length,
    2,
    'conversation and search rows share the one mark; a folded project speaks through its pulsing name'
  )
})

test('the matrix is a pixel grid turning one band of light around the centre, and stops under reduced motion', () => {
  const css = read('src/renderer/src/styles/sidebar-workspace.css')
  const component = read('src/renderer/src/components/RunningMark.tsx')
  const tokens = read('src/renderer/src/styles/tokens.css')

  assert.match(component, /MATRIX_SIZE = 5/, 'the matrix is five pixels square')
  assert.match(component, /Math\.atan2/, 'each pixel takes its phase from its angle around the centre')
  assert.doesNotMatch(component, /row \+ column/, 'the diagonal phase is gone')

  // Twelve o'clock starts the revolution, a quarter turn lands on three, and
  // the centre — which lies on every ray at once — takes the start.
  assert.equal(matrixTurn(0, 2), 0)
  assert.equal(matrixTurn(0, 4), 0.125)
  assert.equal(matrixTurn(2, 4), 0.25)
  assert.equal(matrixTurn(4, 2), 0.5)
  assert.equal(matrixTurn(2, 0), 0.75)
  assert.equal(matrixTurn(2, 2), 0)
  // The pixel further clockwise peaks later, so the band travels clockwise;
  // pixels on one ray share a phase and light as one arm.
  assert.equal(matrixDelay(0, 2), -MATRIX_CYCLE_MS)
  assert.equal(matrixDelay(2, 4), -1350)
  assert.equal(matrixDelay(4, 2), -900)
  assert.equal(matrixDelay(2, 0), -450)
  assert.equal(matrixDelay(0, 2), matrixDelay(1, 2), 'one ray, one phase')
  assert.equal(MATRIX_PIXELS.length, MATRIX_SIZE * MATRIX_SIZE)
  for (const { delay } of MATRIX_PIXELS) {
    assert.ok(
      delay <= 0 && delay >= -MATRIX_CYCLE_MS,
      'every pixel starts inside the one revolution its delay is measured in'
    )
  }
  // The delays are fractions of the clock the stylesheet actually animates, so
  // the two have to agree or the sweep becomes a spiral.
  const duration = css.match(/running-pixel-matrix ([\d.]+)s ease-in-out infinite/)?.[1]
  assert.equal(Number(duration) * 1000, MATRIX_CYCLE_MS, 'the phase and the keyframes share one clock')

  assert.match(
    css,
    /\.running-mark \{[^}]*display: grid;[^}]*width: var\(--sidebar-mark-slot\);[^}]*height: var\(--sidebar-mark-slot\)/,
    'the two drawings share one slot, so a running title never moves'
  )
  assert.match(
    css,
    /\.running-mark--matrix > \.spin \{[^}]*opacity: 0/,
    'the spinner does not paint a ring through the lit pixels'
  )
  assert.match(
    css,
    /\.running-mark__pixels \{[^}]*display: grid;[^}]*grid-template-columns: repeat\(5, 2px\);[^}]*gap: 1px/,
    'five 2px pixels and four 1px gaps fill the 14px slot'
  )
  assert.match(
    css,
    /\.running-mark__pixel \{[^}]*width: 2px;[^}]*height: 2px;[^}]*background: var\(--accent\);[^}]*animation: running-pixel-matrix 1\.8s ease-in-out infinite/,
    'every pixel pulses in the accent ink on the same clock'
  )

  const keyframes = blockAt(css, css.indexOf('@keyframes running-pixel-matrix'))
  assert.match(keyframes, /opacity: 0\.2;/, 'a resting pixel is dim')
  assert.match(keyframes, /opacity: 1;/, 'the peak pixel is lit')
  // One ink, one size: the pixels keep their 2px square and only the ink
  // fades, so the wave cannot shimmer on fractional pixels or flash a second
  // colour.
  assert.doesNotMatch(keyframes, /background-color|transform:/, 'the wave changes more than its ink')
  assert.doesNotMatch(tokens, /--matrix-(ink|glow)/, 'the green matrix ink is gone')

  const reduced = atRuleBlocks(css, '@media (prefers-reduced-motion: reduce)').join('\n')
  assert.match(
    reduced,
    /\.running-mark__pixels,/,
    'the system preference hides the grid on a sidebar mark'
  )
  assert.match(
    css,
    /html\[data-reduce-motion='true'\] \.running-mark__pixels \{[^}]*display: none/,
    'the app setting hides the grid too'
  )
  assert.match(
    css,
    /html\[data-reduce-motion='true'\] \.running-mark--matrix > \.spin \{[^}]*opacity: 1/,
    'the spinner comes back when the grid is hidden'
  )
  assert.match(
    css,
    /html\[data-reduce-motion='true'\] \.running-mark > \.spin \{[^}]*animation-duration: 0\.8s !important/,
    'the spinner keeps turning under reduced motion'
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
  assert.equal(translate('Matrix', 'zh-CN'), '像素矩阵')
  assert.equal(
    translate('The running mark beside a conversation in the sidebar.', 'zh-CN'),
    '侧边栏中会话旁的运行标记。'
  )
  const search = read('src/renderer/src/lib/settings-search.ts')
  assert.match(search, /label: 'In-progress animation'/)
})
