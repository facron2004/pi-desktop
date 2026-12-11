import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

/**
 * The door to the task rail is one 16px glyph in the title bar. It used to be
 * Lucide's `list-todo` — a 24-unit drawing whose square, check and three rules
 * blur together at 16px — and it never said whether the rail was open. It wears
 * `BookText` now (the notebook-style page the reader picked) and reads pressed
 * while the rail is up.
 */
test('the task-status door wears the notebook page at the shell’s stroke weight', () => {
  const app = read('src/renderer/src/App.tsx')
  // One glyph family for the title bar: the stock mark is gone from the shell.
  assert.doesNotMatch(app, /ListTodo/, 'the 24-unit task glyph is still in the shell')
  assert.match(app, /import \{[^}]*\bBookText\b[^}]*\} from 'lucide-react'/, 'the notebook page is not imported')
  // The size and weight the neighbouring title-bar icons use: 16px, 1.6.
  assert.match(
    app,
    /<BookText size=\{16\} strokeWidth=\{1\.6\} aria-hidden="true" \/>/,
    'the task-status button does not wear the notebook page at the shell’s weight'
  )
  // It is decoration inside a labelled button, so it must not be read twice.
  assert.match(app, /aria-label=\{effectiveTaskRailOpen \? t\('Hide task status'\) : t\('Show task status'\)\}/)
})

test('the door exists only for a conversation with items', () => {
  const app = read('src/renderer/src/App.tsx')
  // The rail answers the conversation on screen, so its door cannot outlive the
  // conversation: a new chat has no rail and therefore no door. A registered
  // project was once enough to draw both, which put conversation empty states
  // on the welcome screen.
  assert.doesNotMatch(app, /hasRegisteredProject/, 'the project-wide rail gate is back')
  assert.match(
    app,
    /\{!deskPage && hasItems \? \(\s*<button\s+type="button"\s+className="icon-btn titlebar__task"/,
    'the task-status door is drawn without conversation items'
  )
})

test('the door shares the corner toggle’s box and line', () => {
  const app = read('src/renderer/src/App.tsx')
  const css = read('src/renderer/src/styles/global.css')
  // The corner toggle hangs in the title bar's reserved corner: its band starts
  // one rule below the bar's top and is 46px tall, so it centres on 60 while the
  // bar centres its own controls on 62. The pair must share one box and one line.
  assert.match(app, /className="icon-btn titlebar__task"/, 'the door does not wear the corner pair class')
  assert.match(
    css,
    /\.titlebar__task \{\s*width: var\(--toolpanel-tab-h\);\s*height: var\(--toolpanel-tab-h\);/,
    'the door does not take the corner toggle’s box'
  )
  assert.match(
    css,
    /\.titlebar__actions \{[\s\S]*?position: relative;\s*top: -2px;/,
    'the actions cluster does not stand on the corner toggle’s line'
  )
})

test('the door reads pressed while the rail is open', () => {
  const app = read('src/renderer/src/App.tsx')
  const controls = read('src/renderer/src/styles/base/controls.css')
  assert.match(app, /data-active=\{effectiveTaskRailOpen\}/, 'the toggle does not carry its pressed state')
  assert.match(app, /aria-pressed=\{effectiveTaskRailOpen\}/)
  assert.match(
    app,
    /withChord\(\s*effectiveTaskRailOpen[\s\S]{0,200}'toggle-task-rail'\s*\)/,
    'the toggle lost its chord hint'
  )
  // The pressed look is the shell's one icon-toggle look, not a second one.
  assert.match(
    controls,
    /\.icon-btn\[data-active='true'\] \{\s*background: var\(--accent-soft\);\s*color: var\(--accent-text\);/,
    'the pressed chip is not the icon-button convention'
  )
})
