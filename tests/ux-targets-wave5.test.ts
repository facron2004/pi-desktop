import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * The pointer targets of the app's dense chrome.
 *
 * `output/audit/check-ux-wave5.mjs` walks every surface the app can put on
 * screen — the main view, the launcher, all eleven settings pages, the session
 * tree, the shortcut list, search, the desk pages, all eight tool-panel pages,
 * the side chat and the model picker — and measures, among other things, the
 * WCAG 2.5.8 pointer rule: a target is at least 24x24 CSS pixels, or a
 * 24px-diameter circle centered on it does not touch another target. At the
 * default window it read two crowded targets in the main surface (a 20px project
 * icon control, and the project chip whose folder/X glyph was 13px and whose
 * name button was only its 18.57px line box) and 58 in the diff views (hunk
 * actions 23px tall and 22px line-number links that sit in adjacent rows). The
 * styles below are what brought every probed surface to zero.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

/** The declarations of every rule with this exact selector. */
function rules(css: string, selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return [...css.matchAll(new RegExp(escaped + '\\s*\\{([^}]*)\\}', 'g'))].map((match) => match[1])
}

test('the migration source toggle is a 24px pointer target', () => {
  const css = read('src/renderer/src/styles/storage-settings.css')
  const toggle = rules(css, '.storage-source__toggle')
  // The label is one 20px line; the hit area is padded to the WCAG 2.5.8 floor
  // without painting a surface (the control stays a quiet link).
  assert.ok(toggle.some((body) => /min-height:\s*24px/.test(body)))
  assert.ok(toggle.some((body) => /display:\s*inline-flex/.test(body)))
  assert.ok(toggle.some((body) => /background:\s*none/.test(body)))
})

test('a diff row is a 24px pointer target', () => {
  const tokens = read('src/renderer/src/styles/tokens.css')
  const leading = /--leading-diff:\s*([0-9.]+);/.exec(tokens)
  assert.ok(leading, 'the diff leading token is gone')
  const code = /--text-code-block:\s*calc\(([0-9.]+)px/.exec(tokens)
  assert.ok(code, 'the diff code size token is gone')
  const row = Number(leading[1]) * Number(code[1])
  assert.ok(row >= 24, `a diff row is ${row}px tall; a line-number link needs 24`)
  // The line-number links inherit that line box; only the hunk actions set a
  // height of their own, and they had to be lifted from 23px to 24.
  const actions = read('src/renderer/src/styles/diff-actions.css')
  const copy = rules(actions, '.diff__hunk-copy')[0] ?? ''
  assert.match(copy, /box-sizing:\s*border-box;/, 'a hunk action does not count its border and padding in its height')
  assert.match(copy, /height:\s*24px;/, 'a hunk action is not 24px tall')
})

test('the project chip is two 24px targets', () => {
  const css = read('src/renderer/src/styles/global.css')
  const padding = /\.session-bar__item\.project-chip,[\s\S]{0,240}?padding-left:\s*0;[\s\S]{0,120}?gap:\s*0;/.test(css)
  assert.ok(padding, 'the chip still pads the glyph cell away from the WCAG floor')
  const glyph = rules(css, '.project-chip__glyph').find((body) => /width:\s*24px/.test(body))
  assert.ok(glyph, 'the folder/X glyph still has a 13px box')
  assert.match(glyph, /height:\s*24px;/, 'the folder/X glyph box is not square')
  const label = rules(css, '.project-chip__label').find((body) => /align-self/.test(body))
  assert.ok(label, 'the chip name only covers its line box, not the chip height')
  assert.match(label, /align-self:\s*stretch;/, 'the chip name does not stretch to the chip height')
})

test('the sidebar project icon control is 24px', () => {
  const css = read('src/renderer/src/styles/sidebar-workspace.css')
  const wrap = rules(css, '.project__icon-wrap')[0] ?? ''
  assert.match(wrap, /width:\s*24px;/, 'the icon wrap still reserves a 20px cell')
  assert.match(wrap, /left:\s*calc\(var\(--sp-3\) - 2px\);/, 'the icon wrap is not centered on the 20px drawing')
  const control = rules(css, '.project__icon-control')[0] ?? ''
  assert.match(control, /width:\s*24px;/, 'the icon control is narrower than the target floor')
  assert.match(control, /height:\s*24px;/, 'the icon control is shorter than the target floor')
})
