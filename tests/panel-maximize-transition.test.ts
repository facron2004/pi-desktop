import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * The workspace panel grows into the full work area.
 *
 * A divider drag used to stop dead at 760px: the panel had a maximize button,
 * but the gesture a reader already had under the pointer ended at an invisible
 * wall. The drag now reads its raw distance and, 24px past the ceiling, the
 * panel eases into the maximized state. The panel is pinned by its right edge
 * in both states, so the move is one width transition — and a restore keeps the
 * fixed box until the width has shrunk back onto the docked column, which is
 * what keeps the left edge from jumping to the grid first.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('dragging past the maximum eases the panel into the full work area', () => {
  const panel = read('src/renderer/src/components/ToolPanel.tsx')
  const css = read('src/renderer/src/styles/global.css')

  // The clamped width cannot see the gesture: the raw distance can.
  assert.match(panel, /const rawWidth = startWidth - \(moveEvent\.clientX - startX\)/)
  assert.match(panel, /rawWidth > MAX_PANEL_WIDTH \+ MAXIMIZE_DRAG_PAST_MAX/)
  assert.match(panel, /finish\(\)\s*\n\s*maximizePanel\(\)/)

  // The button and Escape use the same animated path rather than setting the
  // state directly, so all three doors look alike.
  assert.match(panel, /onClick=\{toggleMaximizedPanel\}/)
  assert.match(panel, /event\.preventDefault\(\)\s*\n\s*restorePanel\(\)/)
  assert.match(panel, /if \(mode === 'restore'\) setMaximized\(false\)/)

  // Reduced motion lands the state change without a timer or a transition.
  // The helper is shared with the Appearance page's own switch, so the panel
  // imports it instead of keeping a local copy of the media query.
  assert.match(panel, /import \{ prefersReducedMotion \} from '\.\.\/lib\/motion'/)
  assert.doesNotMatch(panel, /const prefersReducedMotion = \(\) =>/)
  assert.match(panel, /if \(prefersReducedMotion\(\)\) \{/)

  // A transition that never reports still settles on the fallback timer.
  assert.match(panel, /widthTransitionTimer\.current = window\.setTimeout/)
  assert.match(panel, /event\.propertyName !== 'width'/)
  assert.match(panel, /if \(event\.target !== panelRef\.current \|\| event\.propertyName !== 'width'\) return/)

  assert.match(
    css,
    /\.tool-panel\[data-width-transition\] \{\s*transition: width var\(--dur-slow\) var\(--ease\);/
  )
  const maximized = css.match(/\.tool-panel--maximized \{[\s\S]*?\n\}/)?.[0] ?? ''
  assert.match(maximized, /right: 0;/)
  // The right edge is the anchor. A `left` here would over-constrain the box
  // and CSS would drop `right`, so the panel would grow from the wrong edge.
  assert.match(maximized, /left: auto;/)
  assert.match(
    maximized,
    /width: calc\(100vw - var\(--sidebar-track\) - var\(--shell-inset\)\) !important;/
  )
  assert.doesNotMatch(maximized, /width: auto !important/)
  assert.match(
    css,
    /\.tool-panel--maximized\[data-width-transition='restore'\] \{\s*width: min\(var\(--drawer-w, 420px\), calc\(100vw - var\(--shell-inset\)\)\) !important;/
  )
  // The main column keeps its docked width while the panel is moving; the
  // three-column collapse (or its return) happens under the full panel, so the
  // conversation never reflows in view.
  assert.match(
    css,
    /:has\(\s*\.tool-panel--maximized:not\(\[data-width-transition\]\)\s*\)/
  )
})
