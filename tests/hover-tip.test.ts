import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  clipTipText,
  expandedPopupHidesTip,
  looksLikePath,
  placeHoverTip,
  readTipText,
  restoreNativeTitle,
  suppressNativeTitle,
  tipIsRedundant,
  tipShape,
  type TipAttrHost
} from '../src/renderer/src/lib/hover-tip'

class Attrs implements TipAttrHost {
  private values = new Map<string, string>()

  constructor(entries: Record<string, string> = {}) {
    for (const [key, value] of Object.entries(entries)) this.values.set(key, value)
  }

  getAttribute(name: string): string | null {
    return this.values.has(name) ? this.values.get(name)! : null
  }

  setAttribute(name: string, value: string): void {
    this.values.set(name, value)
  }

  removeAttribute(name: string): void {
    this.values.delete(name)
  }
}

test('reading transcript text does not trigger a context lookup or open the panel', () => {
  const components = path.resolve(process.cwd(), 'src/renderer/src/components')
  const hover = readFileSync(path.join(components, 'HoverTip.tsx'), 'utf8')
  const thread = readFileSync(path.join(components, 'Thread.tsx'), 'utf8')
  assert.doesNotMatch(hover, /contextTooltip|contextHit|sessions\.context\(/)
  // The ref may precede className and JSX expressions can contain a >.
  const transcript = thread.match(/<div\b[^<>]*\bclassName="thread__inner"[\s\S]*?^\s*>/m)?.[0]
  assert.ok(transcript)
  for (const file of ['Thread', 'MessageItem', 'ToolCard', 'conversation/CommandOutput']) {
    const source = readFileSync(path.join(components, file + '.tsx'), 'utf8')
    assert.doesNotMatch(source, /onInspect\b|onInspectContext|Inspect in context|contextTarget/)
  }
  assert.doesNotMatch(transcript, /data-context-inspection|onClick|onPointerOver|onMouseEnter/)
})

test('suppressing a title disarms the OS tooltip and keeps the text', () => {
  const el = new Attrs({ title: 'Open the folder' })
  suppressNativeTitle(el)
  assert.equal(el.getAttribute('title'), null)
  assert.equal(readTipText(el), 'Open the folder')
  restoreNativeTitle(el)
  assert.equal(el.getAttribute('title'), 'Open the folder')
  assert.equal(el.getAttribute('data-pi-tip'), null)
})

test('a title React wrote while the tip was up is not overwritten on restore', () => {
  const el = new Attrs({ title: 'Copy' })
  suppressNativeTitle(el)
  el.setAttribute('title', 'Copied')
  restoreNativeTitle(el)
  assert.equal(el.getAttribute('title'), 'Copied')
  assert.equal(el.getAttribute('data-pi-tip'), null)
})

test('an icon-only control falls back to its accessible name', () => {
  const iconOnly = new Attrs({ 'aria-label': 'Close' })
  assert.equal(readTipText(iconOnly), 'Close')
  // A real title still wins over the accessible name.
  const both = new Attrs({ title: 'Close the panel', 'aria-label': 'Close' })
  assert.equal(readTipText(both), 'Close the panel')
})

test('a title that repeats a fully visible label is not a bubble', () => {
  assert.equal(tipIsRedundant('Close', 'Close', false), true)
  assert.equal(tipIsRedundant('Close', 'Close', true), false)
  assert.equal(tipIsRedundant('docs/status.md', 'status.md', false), false)
  assert.equal(tipIsRedundant('Close', '', false), false)
})

test('only an expanded popup trigger loses its bubble', () => {
  // An open menu already names the control that opened it.
  assert.equal(expandedPopupHidesTip('true', 'menu'), true)
  assert.equal(expandedPopupHidesTip('true', 'dialog'), true)
  assert.equal(expandedPopupHidesTip('true', ''), true)
  // The tools-panel and sidebar toggles expand a surface elsewhere; their
  // bubble is the only name an icon-only control has. They must keep it.
  assert.equal(expandedPopupHidesTip('true', null), false)
  assert.equal(expandedPopupHidesTip('false', 'menu'), false)
  assert.equal(expandedPopupHidesTip(null, null), false)
})

test('paths wrap in a monospace bubble and short labels stay one line', () => {
  assert.equal(looksLikePath('docs/status.md'), true)
  assert.equal(looksLikePath('C:\\Users\\Facron\\project\\file.ts'), true)
  assert.equal(looksLikePath('src/renderer/src'), true)
  assert.equal(looksLikePath('and/or'), false)
  assert.equal(looksLikePath('Close the panel'), false)
  assert.deepEqual(tipShape('Close'), { wrap: false, mono: false })
  assert.deepEqual(tipShape('docs/status.md'), { wrap: true, mono: true })
  assert.deepEqual(tipShape('https://example.com/file'), { wrap: true, mono: true })
  assert.equal(tipShape('Review the uncommitted changes of the project').wrap, true)
  assert.equal(clipTipText('x'.repeat(20)), 'x'.repeat(20))
  assert.equal(clipTipText('x'.repeat(400)).endsWith('…'), false)
  assert.equal(clipTipText('x'.repeat(401)).length, 400)
})

test('the bubble sits above the control and flips when the top edge is crowded', () => {
  const above = placeHoverTip(
    { left: 40, top: 200, width: 80, height: 28 },
    { width: 40, height: 20 },
    { x: 100, y: 210 },
    { width: 800, height: 600 }
  )
  assert.deepEqual(above, { left: 80, top: 172 })

  const below = placeHoverTip(
    { left: 40, top: 10, width: 80, height: 20 },
    { width: 40, height: 40 },
    { x: 80, y: 16 },
    { width: 800, height: 600 }
  )
  assert.equal(below.top, 38)

  const clamped = placeHoverTip(
    { left: 0, top: 40, width: 20, height: 20 },
    { width: 100, height: 20 },
    { x: 4, y: 48 },
    { width: 200, height: 400 }
  )
  assert.equal(clamped.left, 8)
})

test('a bubble never opens inside the caption-button band', () => {
  const shell = 36
  const inTitleBar = placeHoverTip(
    { left: 700, top: 4, width: 28, height: 28 },
    { width: 120, height: 24 },
    { x: 714, y: 18 },
    { width: 900, height: 600 },
    8,
    8,
    shell
  )
  assert.ok(inTitleBar.top >= shell, `title-bar control placed the bubble in the shell at ${inTitleBar.top}`)
  assert.equal(inTitleBar.top, 40)

  const wouldClip = placeHoverTip(
    { left: 40, top: 50, width: 80, height: 28 },
    { width: 160, height: 30 },
    { x: 80, y: 64 },
    { width: 900, height: 600 },
    8,
    8,
    shell
  )
  assert.ok(wouldClip.top >= shell)
  assert.equal(wouldClip.top, 86)

  const clear = placeHoverTip(
    { left: 40, top: 120, width: 80, height: 28 },
    { width: 40, height: 20 },
    { x: 80, y: 130 },
    { width: 900, height: 600 },
    8,
    8,
    shell
  )
  assert.equal(clear.top, 92)
})

test('a tall control follows the pointer instead of the far edge of the control', () => {
  const placed = placeHoverTip(
    { left: 20, top: 0, width: 40, height: 200 },
    { width: 80, height: 20 },
    { x: 40, y: 80 },
    { width: 800, height: 600 }
  )
  assert.equal(placed.top, 52)
  assert.equal(placed.left, 8)
})

test('HoverTip fast-paths icon controls and floating tips avoid backdrop-filter', () => {
  const component = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/HoverTip.tsx'), 'utf8')
  const hoverCss = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/hover-tip.css'), 'utf8')
  const sidebarCss = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/sidebar-tip.css'), 'utf8')
  assert.match(component, /!button\.textContent\?\.trim\(\)/)
  assert.match(component, /!host\.textContent\?\.trim\(\)/)
  assert.equal(hoverCss.includes('backdrop-filter'), false)
  assert.equal(sidebarCss.includes('backdrop-filter'), false)
})

/**
 * A pointer move never forces layout.
 *
 * `onPointerMove` used to ask `host.getClientRects()`, which runs a synchronous
 * reflow — measured in the app at 0.8 ms median, 3.1 ms at the tail, per event,
 * while a streamed transcript was layout-dirty. The flag read answers the
 * common case; the box check belongs to the frame path, which now also has to
 * see a host hidden by a class/style flip, because the pointer path no longer
 * notices it synchronously.
 */
test('a pointer move reads a flag, and the frame path sees a host hidden by a class', () => {
  const component = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/HoverTip.tsx'), 'utf8')
  const start = component.indexOf('const onPointerMove')
  const end = component.indexOf('const onPointerOut', start)
  assert.ok(start >= 0 && end > start, 'the pointer-move handler was not found')
  const handler = component.slice(start, end)
  // The rule is about code: the comment above the flag read is allowed to name
  // the call it replaced.
  const code = handler
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n')
  assert.match(code, /host\.isConnected/)
  assert.equal(code.includes('getClientRects'), false, 'a pointer move forced layout')
  assert.match(
    component,
    /attributes: true,\s*\n\s*attributeFilter: \['class', 'style', 'hidden'\]/,
    'the frame path does not watch the attributes that hide a host'
  )
  assert.match(
    component,
    /disconnectFrame[\s\S]{0,600}?getClientRects\(\)\.length === 0/,
    'the frame path lost its box check'
  )
})

/**
 * A tooltip is a label, not a card: the light theme shows the inverse sheet
 * (near-black, white ink) and the dark theme lifts one step off the canvas
 * instead of inverting into an invisible black pill.
 */
test('the tooltip bubble consumes the inverted tip pair from the token layer', () => {
  const css = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/hover-tip.css'), 'utf8')
  const tokens = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/tokens.css'), 'utf8')
  assert.match(css, /background: var\(--tip-surface\)/, 'the bubble does not use the tip surface')
  assert.match(css, /color: var\(--tip-ink\)/, 'the bubble does not use the tip ink')
  assert.match(css, /box-shadow: var\(--tip-shadow\)/, 'the bubble does not use the tip elevation')
  assert.match(css, /border: 1px solid var\(--tip-border\)/, 'the bubble still draws the floating-layer hairline')
  assert.doesNotMatch(css, /background: var\(--surface-overlay\)/, 'the bubble went back to the card surface')

  const lightAt = tokens.indexOf(':root[data-theme=\'light\']')
  assert.ok(lightAt > 0, 'the light theme block was not found')
  const dark = tokens.slice(0, lightAt)
  const light = tokens.slice(lightAt)
  assert.match(dark, /--tip-surface: #2c3038;/, 'the dark tooltip is not one step above the overlay')
  assert.match(dark, /--tip-ink: #f6f7fa;/, 'the dark tooltip lost its light ink')
  assert.match(light, /--tip-surface: #1b1b1b;/, 'the light tooltip is not the inverse sheet')
  assert.match(light, /--tip-ink: #ffffff;/, 'the light tooltip is not white ink')
  assert.match(tokens, /--tip-surface: Canvas;/, 'a forced palette does not own the tooltip fill')
})
