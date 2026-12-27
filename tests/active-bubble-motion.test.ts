import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * A bubble that marks a position does not ease.
 *
 * A selected conversation, a project row, a menu item, a palette hit, a
 * mention, a tree row, a provider row and a dialog option all paint the same
 * rounded highlight, and the pointer (or the arrow keys) moves it from one to
 * the next. They used to inherit the app's 120 ms background fade, so handing
 * the highlight over left both rows half-lit for three frames and the outgoing
 * one still at 17 % a frame after the pointer had arrived. Measured in the
 * renderer, sampling the background every frame while hover moved row to row:
 * 116 ms before the first row cleared.
 *
 * `styles/active-bubble.css` — the file that owns the bubble vocabulary — turns
 * the transition off for exactly those surfaces. This suite holds that rule:
 * the list it names, the `:root` scoping that makes it outrank a component
 * stylesheet loaded after it, and the fact that every named surface still
 * declares the fade it removes (an override of nothing is dead weight that
 * hides the next regression).
 */

const styles = path.resolve(process.cwd(), 'src', 'renderer', 'src', 'styles')
const read = (rel: string) => readFileSync(path.join(styles, rel), 'utf8')

/** The surfaces the rule covers, and the stylesheet that gives each its fade. */
const SURFACES: Record<string, string> = {
  'session-item': 'global.css',
  'project__row': 'global.css',
  'popover__item': 'global.css',
  'palette__item': 'global.css',
  'launcher__item': 'global.css',
  'mention__item': 'global.css',
  'tree__index-row': 'global.css',
  'modal__option': 'global.css',
  'session-search__hit': 'session-search.css',
  'session-search__recent': 'session-search.css',
  'provider-row': 'providers.css'
}

/** Controls stay eased: they change the thing they are about. */
const CONTROLS = ['icon-btn', 'ghost-btn', 'pill', 'model-chip', 'effort-chip', 'btn']

function instantRule(): string[] {
  // Comments go first: the section explains itself with commas, and a search
  // starting inside that prose would read the explanation as selectors.
  const source = read('active-bubble.css').replace(/\/\*[\s\S]*?\*\//g, '')
  const start = source.indexOf(':root .session-item,')
  assert.ok(start > 0, 'the instant-bubble rule is gone from active-bubble.css')
  const match = /^([^{}]*?)\{\s*transition:\s*none;\s*\}/.exec(source.slice(start))
  assert.ok(match, 'the instant-bubble rule no longer says `transition: none`')
  return match[1]
    .split(',')
    .map((selector) => selector.trim())
    .filter(Boolean)
}

test('the bubble that marks a position lands with the pointer, and names every such surface', () => {
  const selectors = instantRule()
  assert.equal(
    selectors.length,
    Object.keys(SURFACES).length,
    `the rule covers ${selectors.length} surfaces, the suite knows ${Object.keys(SURFACES).length}`
  )
  for (const name of Object.keys(SURFACES)) {
    assert.ok(selectors.includes(`:root .${name}`), `${name} lost its instant bubble`)
  }
  // `:root` is the point: a component stylesheet (session-search, providers) is
  // imported after this file, so a plain class selector would lose the tie by
  // source order.
  assert.deepEqual(
    selectors.filter((selector) => !selector.startsWith(':root ')),
    [],
    'every selector in the instant-bubble rule has to be :root-scoped'
  )
})

test('every named surface still fades, so the override is not dead weight', () => {
  for (const [name, file] of Object.entries(SURFACES)) {
    const source = read(file)
    // The base rule only: `.session-item {`, never `.session-item:hover {`.
    const pattern = new RegExp(
      `\\.${name}\\s*\\{(?:(?!\\})[\\s\\S])*?transition:\\s*background var\\(--dur-fast\\)`
    )
    assert.ok(
      pattern.test(source),
      `${file} no longer fades .${name} — drop it from active-bubble.css' instant rule`
    )
  }
})

test('a control keeps its fade: the rule is about a position, not about motion in general', () => {
  assert.match(
    read('base/controls.css'),
    /\.icon-btn\s*\{[\s\S]*?transition:\s*background var\(--dur-fast\)/,
    'the icon button lost the fade every control shares'
  )
  const selectors = instantRule()
  for (const control of CONTROLS) {
    assert.equal(
      selectors.some((selector) => selector === `:root .${control}`),
      false,
      `${control} is a control, not a position — it keeps its fade`
    )
  }
})

test('the design contract carries the exception, so the 120/180/240 rule is not silently broken', () => {
  const contract = readFileSync(path.resolve(process.cwd(), 'docs', 'design-contract.md'), 'utf8')
  assert.match(contract, /标记当前位置的气泡/)
  assert.match(contract, /active-bubble\.css/)
})
