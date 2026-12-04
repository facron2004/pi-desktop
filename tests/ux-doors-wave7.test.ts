import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { translate } from '../src/renderer/src/lib/i18n'

/**
 * Wave 7: a cold door answers the press.
 *
 * Every dialog the app can open is a lazy chunk. The first press of
 * `Ctrl+Shift+P`, `Ctrl+,` or `Ctrl+Shift+T` used to render a `null` fallback,
 * so the window looked as if it had missed the key for the ~320 ms the chunk
 * took to arrive (measured with `output/audit/check-door-feedback.mjs`). The
 * fallback is now a small loading pill, delayed just long enough that a warm
 * open (11 ms) never flashes it.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the loading pill is announced and delayed', () => {
  const source = read('src/renderer/src/components/OverlayLoading.tsx')
  assert.match(source, /window\.setTimeout\(\(\) => setVisible\(true\), 120\)/, 'the pill is not delayed')
  assert.match(source, /if \(!visible\) return null/, 'the pill would paint before the delay')
  assert.match(source, /className="overlay-loading" role="status" aria-live="polite"/, 'the pill is not a polite status')
  assert.match(source, /t\('Loading…'\)/, 'the pill has no translated label')
  // The pill is a door's answer, not a page: it must not invent a second
  // translated string for the same wait.
  const i18n = read('src/renderer/src/lib/i18n.ts')
  assert.match(i18n, /'Loading…': '正在加载…'/, 'the loading label has no Chinese reading')
  assert.equal(translate('Loading…', 'zh-CN'), '正在加载…')
})

test('every lazy dialog uses the pill; the question dock does not', () => {
  const app = read('src/renderer/src/App.tsx')
  const fallbacks = [...app.matchAll(/<Suspense fallback=\{<OverlayLoading \/>\}>/g)].length
  assert.equal(fallbacks, 6, `expected the six dialog doors to use the pill, found ${fallbacks}`)
  assert.match(app, /import \{ OverlayLoading \} from '\.\/components\/OverlayLoading'/, 'App does not import the pill')
  // The extension dialog is a blocking question, not a door the reader opened:
  // a question must arrive whole, and its own dock draws the wait.
  assert.match(
    app,
    /extensionDialogMounted \? \([\s\S]{0,160}?<Suspense fallback=\{null\}>/,
    'the extension dialog gained a loading pill'
  )
})

test('the pill is a quiet fixed mark above the page', () => {
  const css = read('src/renderer/src/styles/global.css')
  assert.match(
    css,
    /\.overlay-loading \{[\s\S]{0,600}?position: fixed;[\s\S]{0,400}?z-index: var\(--z-modal\);[\s\S]{0,600}?pointer-events: none;/,
    'the pill is not a fixed, click-through mark above the page'
  )
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))
  assert.match(reduced, /\.overlay-loading,/, 'the pill still fades in under reduced motion')
})
