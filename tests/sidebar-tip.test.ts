import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  decidePointerMoveDismiss,
  decideScrollDismiss,
  isAnchorRectVisible,
  rectContainsPoint,
  tipTimerAction,
  type TipRect
} from '../src/renderer/src/lib/sidebar-tip'

const rect = (left: number, top: number, width: number, height: number): TipRect => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
  width,
  height
})

/** The declarations of one CSS rule, so the card's size is asserted exactly. */
function extractBlock(css: string, selector: string): string {
  const idx = css.indexOf(selector)
  assert.ok(idx >= 0, `selector not found: ${selector}`)
  const open = css.indexOf('{', idx)
  assert.ok(open >= 0, `opening brace not found for ${selector}`)
  let depth = 0
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1
    else if (css[i] === '}') {
      depth -= 1
      if (depth === 0) return css.slice(open + 1, i)
    }
  }
  throw new Error(`unterminated block for ${selector}`)
}

test('the conversation card is a fixed, compact size', () => {
  const css = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/styles/sidebar-tip.css'),
    'utf8'
  )
  const card = extractBlock(css, '.sidebar-tip--conversation {')
  // A fixed width, narrower than the 280px sidebar, that only follows the
  // reader's UI scale (and the window as a last resort) — never the title.
  assert.match(card, /width:\s*calc\(248px \* var\(--font-scale, 1\)\);/)
  assert.match(card, /max-width:\s*calc\(100vw - 24px\);/)
  assert.match(card, /padding:\s*var\(--sp-3\);/)
  assert.match(card, /border-radius:\s*var\(--r-md\);/)
  assert.match(card, /box-shadow:\s*var\(--shadow-card\);/)

  const title = extractBlock(css, '.sidebar-tip--conversation .sidebar-tip__title {')
  assert.match(title, /font-size:\s*var\(--text-small\);/)
  assert.match(title, /line-height:\s*var\(--leading-small\);/)
  assert.match(title, /padding-bottom:\s*var\(--sp-2\);/)
  assert.match(title, /margin-bottom:\s*var\(--sp-2\);/)

  const rows = extractBlock(css, '.sidebar-tip--conversation .sidebar-tip__rows {')
  assert.match(rows, /gap:\s*var\(--sp-1\);/)

  // Only the conversation variant is pinned; the project card still sizes to
  // its content, and both stay inside the window.
  const base = extractBlock(css, '.sidebar-tip {')
  assert.match(base, /width:\s*max-content;/)
  assert.match(base, /max-width:\s*320px;/)
})

test('the conversation card puts its last change at the title right and ticks it', () => {
  const component = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/SidebarTip.tsx'),
    'utf8'
  )
  assert.match(component, /updatedAt\?: number/)
  assert.match(component, /formatRelativeTime\(when, language, now\)/)
  assert.match(component, /useNow\(30_000, when !== undefined\)/)
  assert.match(component, /className="sidebar-tip__title-text">\{title\}/)
  assert.match(component, /className="sidebar-tip__time" dateTime=\{new Date\(when\)\.toISOString\(\)\}/)

  const sidebar = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/Sidebar.tsx'),
    'utf8'
  )
  assert.equal((sidebar.match(/updatedAt=\{session\.updatedAt\}/g) ?? []).length, 2,
    'both the pull-request and the ordinary conversation card show the row last change')

  const css = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/styles/sidebar-tip.css'),
    'utf8'
  )
  const title = extractBlock(css, '.sidebar-tip__title {')
  assert.match(title, /display:\s*flex;/)
  assert.match(title, /justify-content:\s*space-between;/)
  assert.match(extractBlock(css, '.sidebar-tip__title-text {'), /text-overflow:\s*ellipsis;/)
  const time = extractBlock(css, '.sidebar-tip__time {')
  assert.match(time, /flex:\s*0 0 auto;/)
  assert.match(time, /white-space:\s*nowrap;/)
  assert.match(time, /color:\s*var\(--text-tertiary\);/)
})

test('arriving on the card cancels the close its row scheduled', () => {
  // A row's `mouseleave` schedules the 120 ms close. Reaching the row again or
  // reaching the card is the reader taking the card, not leaving it, so that
  // timer has to be cancelled — "keep does nothing" closed the card under the
  // pointer, which is why a card that takes the pointer (the pull request's,
  // which scrolls) could never be read.
  assert.equal(tipTimerAction(decidePointerMoveDismiss('pointer', true, true)), 'cancel-close')
  // Off both: keep the countdown running.
  assert.equal(tipTimerAction(decidePointerMoveDismiss('pointer', true, false)), 'schedule-close')
  // The row it describes is gone: no grace period is worth anything.
  assert.equal(tipTimerAction(decidePointerMoveDismiss('pointer', false, false)), 'dismiss')
  // A card opened by focus has no pointer to lose; cancelling an absent timer
  // is what keeps it on screen while the mouse moves elsewhere.
  assert.equal(tipTimerAction(decidePointerMoveDismiss('focus', true, false)), 'cancel-close')
  // A scroll that keeps the card keeps its timer too.
  assert.equal(tipTimerAction(decideScrollDismiss('pointer', true, false, null, null)), 'cancel-close')
  assert.equal(
    tipTimerAction(decideScrollDismiss('pointer', true, true, rect(0, 0, 10, 10), { x: 40, y: 40 })),
    'schedule-close'
  )
})

test('the card watcher acts on that decision instead of ignoring it', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/SidebarTip.tsx'),
    'utf8'
  )
  // Both watchers (pointermove and scroll) route their decision through the
  // vocabulary, and the "arrived" half cancels the timer rather than doing
  // nothing — that nothing was the bug.
  assert.equal((source.match(/tipTimerAction\(/g) ?? []).length, 2)
  assert.equal((source.match(/else stopClose\(\)/g) ?? []).length, 2)
})

test('detached, hidden or scroll-clipped anchors are treated as invisible', () => {
  const viewport = { width: 1280, height: 800 }
  const listClip = rect(500, 200, 340, 280)
  const visibleRow = rect(508, 260, 320, 32)

  assert.equal(isAnchorRectVisible(true, visibleRow, [listClip], viewport), true)
  assert.equal(isAnchorRectVisible(false, visibleRow, [listClip], viewport), false)
  assert.equal(isAnchorRectVisible(true, null, [listClip], viewport), false)
  assert.equal(isAnchorRectVisible(true, rect(508, 260, 0, 0), [listClip], viewport), false)

  // Scrolled completely above or below the model list's clip box
  assert.equal(isAnchorRectVisible(true, rect(508, 160, 320, 32), [listClip], viewport), false)
  assert.equal(isAnchorRectVisible(true, rect(508, 482, 320, 32), [listClip], viewport), false)

  // Partially visible inside the clip box still counts as visible
  assert.equal(isAnchorRectVisible(true, rect(508, 185, 320, 32), [listClip], viewport), true)

  // Outside the window viewport
  assert.equal(isAnchorRectVisible(true, rect(508, 820, 320, 32), [], viewport), false)
})

test('pointermove dismisses detached anchors and recovers from dropped mouseleave', () => {
  assert.equal(decidePointerMoveDismiss('pointer', false, false), 'dismiss')
  assert.equal(decidePointerMoveDismiss('focus', false, false), 'dismiss')
  assert.equal(decidePointerMoveDismiss('pointer', true, true), 'keep')
  assert.equal(decidePointerMoveDismiss('pointer', true, false), 'leave')
  // A keyboard-focused card is not dismissed merely because the mouse moved elsewhere
  assert.equal(decidePointerMoveDismiss('focus', true, false), 'keep')
})

test('scroll dismisses clipped anchors and leaves when a row scrolls away from the cursor', () => {
  const row = rect(500, 300, 300, 32)
  assert.equal(rectContainsPoint(row, { x: 600, y: 315 }), true)
  assert.equal(rectContainsPoint(row, { x: 600, y: 360 }), false)

  // Completely clipped out of view dismisses immediately for both pointer and focus
  assert.equal(decideScrollDismiss('pointer', false, true, row, { x: 600, y: 315 }), 'dismiss')
  assert.equal(decideScrollDismiss('focus', false, true, row, { x: 600, y: 315 }), 'dismiss')

  // Scrolled away from the stationary cursor closes a pointer-triggered card
  assert.equal(decideScrollDismiss('pointer', true, true, row, { x: 600, y: 360 }), 'leave')
  assert.equal(decideScrollDismiss('pointer', true, true, row, { x: 600, y: 315 }), 'keep')

  // Keyboard-focused card keeps following the row while it remains visible
  assert.equal(decideScrollDismiss('focus', true, true, row, { x: 600, y: 360 }), 'keep')
})

test('ModelPicker and SidebarTip tear down the hover card whenever the picker or anchor closes', () => {
  const topBar = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/TopBar.tsx'),
    'utf8'
  )
  const sidebarTip = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/SidebarTip.tsx'),
    'utf8'
  )

  // ModelPicker must keep SidebarTip inside the Popover and dismiss on list unmount / pick
  const popoverCloseIndex = topBar.indexOf('</Popover>')
  const sidebarTipIndex = topBar.indexOf('<SidebarTip')
  assert.ok(sidebarTipIndex > 0 && sidebarTipIndex < popoverCloseIndex, 'SidebarTip must render inside Popover')
  assert.match(topBar, /if \(!list\) modelTip\.dismiss\(\)/)
  assert.match(topBar, /pickModel[\s\S]*?modelTip\.dismiss\(\)/)

  // SidebarTip guards against detached anchors, clicks, blur, Escape and dropped mouseleave
  // Mutation checks are coalesced onto one animation frame, so a streaming
  // transcript cannot force a layout read per DOM mutation batch.
  assert.match(sidebarTip, /new MutationObserver\(scheduleAnchorCheck\)/)
  assert.match(
    sidebarTip,
    /requestAnimationFrame\(\(\) => \{\s*anchorCheckFrame = 0\s*checkAnchor\(\)/
  )
  assert.match(sidebarTip, /cancelAnimationFrame\(anchorCheckFrame\)/)
  assert.match(sidebarTip, /addEventListener\('pointerdown', onPointerDown, true\)/)
  assert.match(sidebarTip, /addEventListener\('pointermove', onPointerMove, true\)/)
  assert.match(sidebarTip, /addEventListener\('blur', onWindowBlur\)/)
  assert.match(sidebarTip, /addEventListener\('mouseleave', onDocumentMouseLeave\)/)
  assert.match(sidebarTip, /if \(!anchor\.isConnected\) return null/)
  // SidebarTip observes panel size changes so growing PR/update cards reposition
  assert.match(sidebarTip, /new ResizeObserver\(place\)/)
  assert.match(sidebarTip, /observer\?\.observe\(panel\)/)
  assert.match(sidebarTip, /observer\?\.disconnect\(\)/)

  // ConversationMenu safe-triangle bridge handles left-flipped flyouts too
  const conversationMenu = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/ConversationMenu.tsx'),
    'utf8'
  )
  assert.match(conversationMenu, /const openedLeft = panelRect\.right <= triggerRect\.left/)
  assert.match(conversationMenu, /const edgeX = openedLeft \? panelRect\.right : panelRect\.left/)
  assert.match(conversationMenu, /if \(openedLeft \? from\.x <= edgeX : from\.x >= edgeX\)/)
})
