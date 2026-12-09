import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

/**
 * The 「对话」 head is one inline fold control.
 *
 * The caret used to sit at the right end of a full-width head, next to a
 * separate name, and hovering the caret painted a pill of its own. The reader
 * asked for the name and the arrow to be one compact trigger with no bubble:
 * both fold heads now put the label and the caret inside the button, and the
 * button never paints a surface.
 */
const root = path.resolve(process.cwd())
const sidebar = readFileSync(
  path.join(root, 'src/renderer/src/components/Sidebar.tsx'),
  'utf8'
)
const css = readFileSync(path.join(root, 'src/renderer/src/styles/global.css'), 'utf8')

test('both chats heads put the label and the caret inside one fold button', () => {
  const folds = [...sidebar.matchAll(/<button[^>]*className="sidebar__section-fold"[\s\S]*?<\/button>/g)]
  assert.equal(folds.length, 2, 'expected the single list and the projectless list to fold')
  for (const [markup] of folds) {
    assert.match(markup, /className="sidebar__section-title"/, 'the label is not part of the trigger')
    assert.match(markup, /className="sidebar__section-caret"/, 'the caret is not part of the trigger')
    // The row toggles (below), so the button itself must not also fire: its
    // click would bubble into the head and fold twice.
    assert.doesNotMatch(markup, /onClick=/, 'the fold button toggles on its own click as well as the row')
  }
  assert.doesNotMatch(sidebar, /sidebar__section-toggle/, 'the old right-end caret button is still there')
})

test('the whole chats head is the fold trigger, and its actions keep their clicks', () => {
  assert.match(
    sidebar,
    /foldHeadClick\('chats', event\.target\)/,
    'the single list head does not fold on a row click'
  )
  assert.match(
    sidebar,
    /foldHeadClick\('chats-without-project', event\.target\)/,
    'the projectless chats head does not fold on a row click'
  )
  assert.match(
    sidebar,
    /const foldHeadClick = [\s\S]*?closest\('\.sidebar__section-actions'\)/,
    'a click on the right-end actions would fold the list as well'
  )
})

test('every chats head carries a New chat at its right end', () => {
  // Each head's action is the New chat door, though the projectless one takes
  // a detour through the no-project view first (it is the section for chats
  // with no project, so inheriting the project on screen would be wrong).
  const actions = [...sidebar.matchAll(/aria-label=\{t\('New chat'\)\}[\s\S]{0,700}?newChat\(/g)]
  assert.equal(actions.length, 2, 'the flat head and the projectless head each need a New chat action')
  assert.match(
    sidebar,
    /aria-label=\{t\('New chat'\)\}[\s\S]{0,700}?switchProject\(null\)[\s\S]{0,120}?newChat\(/,
    'the Chats head started the new chat in the project on screen'
  )
  // The view menu still owns its slot: the new control is added beside it, not
  // in place of it.
  assert.match(sidebar, /<ViewFilterIcon size=\{14\} \/>/)
})

test('the fold trigger paints no bubble, at rest or while pressed', () => {
  assert.doesNotMatch(css, /\.sidebar__section-toggle/, 'the old caret button styles are still there')
  const rule = (selector: RegExp) => selector.exec(css)?.[1] ?? ''
  const base = rule(/\.sidebar__section-head > \.sidebar__section-fold \{([\s\S]*?)\}/)
  assert.match(base, /background: transparent/, 'the fold trigger has a surface at rest')
  const pressed = rule(
    /\.sidebar__section-head > \.sidebar__section-fold:hover,\s*\.sidebar__section-head > \.sidebar__section-fold:active \{([\s\S]*?)\}/
  )
  assert.match(pressed, /background: transparent/, 'the fold trigger paints a bubble on hover or press')
})

test('a fold head is a pointer row, and its actions wait for the pointer', () => {
  const rule = (selector: RegExp) => selector.exec(css)?.[1] ?? ''
  assert.match(
    rule(/\.sidebar__section-head\[data-fold='true'\] \{([\s\S]*?)\}/),
    /cursor: pointer/,
    'a row that folds does not say so with the pointer'
  )
  assert.match(
    rule(/\.sidebar__section-actions \{([\s\S]*?)\}/),
    /pointer-events: none/,
    'the invisible actions swallow clicks meant for the fold'
  )
  assert.match(
    css,
    /\.sidebar__section-head:hover \.sidebar__section-actions,[\s\S]*?pointer-events: auto/,
    'the actions never become clickable'
  )
  assert.match(
    css,
    /@media \(hover: none\)[\s\S]*?\.sidebar__section-actions button \{\s*opacity: 1;/,
    'a touch reader cannot see the head actions'
  )
})
