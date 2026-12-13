import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server.browser'
import { CUSTOM_THEME_ID, DEFAULT_THEME_ID, THEME_PRESETS } from '../src/shared/theme-presets'
import { ThemeBrandMark } from '../src/renderer/src/components/settings/ThemeBrandMark'

const read = (relPath: string): string => readFileSync(path.resolve(process.cwd(), relPath), 'utf8')

const render = (theme: string, color = '#D97757'): string =>
  renderToStaticMarkup(createElement(ThemeBrandMark, { theme, color }))

test('every theme row wears a mark of its own', () => {
  const productIds = THEME_PRESETS.map((preset) => preset.id)
  const ids = [DEFAULT_THEME_ID, ...productIds, CUSTOM_THEME_ID]
  const markup = new Map(ids.map((id) => [id, render(id)]))
  for (const id of ids) {
    assert.match(markup.get(id)!, /<svg/, `${id} draws nothing`)
  }
  // The product themes must not quietly share one fallback drawing.
  assert.equal(
    new Set(productIds.map((id) => markup.get(id))).size,
    productIds.length,
    'two product themes render the same mark'
  )
})

test('a mark carries the theme accent and is decoration beside a named row', () => {
  const html = render('claude', '#D97757')
  assert.match(html, /class="appearance-brand"/)
  assert.match(html, /aria-hidden="true"/)
  assert.match(html, /color:#D97757/i)
  assert.match(html, /fill="currentColor"/)
})

// Pi Classic wears pi.dev's own pixel mark, in the three colours the site
// serves at /logo-auto.svg; the theme accent must not tint it.
test('Pi Classic wears pi.dev’s mark in its own coral, blue and yellow', () => {
  const html = render('pi', '#D95B26')
  assert.match(html, /#F09082/)
  assert.match(html, /#4D9ABF/)
  assert.match(html, /#F1BE58/)
  assert.match(html, /viewBox="165\.29 165\.29 469\.43 469\.43"/)
  assert.doesNotMatch(html, /color:#D95B26/i)
})

test('the theme menu and its pill draw the brand mark, not a colour swatch', () => {
  const page = read('src/renderer/src/components/settings/AppearanceSettings.tsx')
  assert.match(page, /<ThemeBrandMark theme=\{themeMenuValue\} color=\{themeMenuAccent\} \/>/)
  assert.match(page, /swatch=\{\s*<ThemeBrandMark theme=\{choice\.value\} color=\{choice\.accent\} \/>\s*\}/)
  assert.doesNotMatch(page, /ThemeSwatch|appearance-swatch__dot|appearance-swatch--empty/)

  const CSS = read('src/renderer/src/styles/appearance.css')
  assert.match(CSS, /\.appearance-brand \{/)
  assert.match(CSS, /\.appearance-menu \.appearance-brand svg \{/)
})
