import assert from 'node:assert/strict'
import { test } from 'node:test'
import { REVEAL_MARGIN, revealDelta, revealTarget } from '../src/renderer/src/lib/reveal-scroll'

const view = { top: 100, bottom: 300 }
const row = (top: number, height = 32) => ({ top, bottom: top + height })

/**
 * The list holds the highlighted row between its edges and nothing else moves:
 * `scrollIntoView({ block: 'nearest' })` used to drag the popover card with it.
 */
test('a row inside the band asks for no scroll at all', () => {
  assert.equal(revealDelta(view, row(150)), 0)
  assert.equal(revealDelta(view, row(100 + REVEAL_MARGIN)), 0)
  assert.equal(revealDelta(view, row(300 - REVEAL_MARGIN - 32)), 0)
})

test('a row past either edge asks for the least movement that shows it', () => {
  // Below the band: the list scrolls down by exactly the overflow.
  assert.equal(revealDelta(view, row(290)), 290 + 32 - (300 - REVEAL_MARGIN))
  // Above it: negative, the list scrolls up.
  assert.equal(revealDelta(view, row(90)), 90 - (100 + REVEAL_MARGIN))
  // The air stays on the edge the row arrives at.
  assert.equal(revealDelta(view, row(290), 12), 290 + 32 - (300 - 12))
})

test('a row taller than the band is shown from its top', () => {
  const tall = { top: 90, bottom: 380 }
  assert.equal(revealDelta(view, tall), 90 - (100 + REVEAL_MARGIN))
})

test('the target stays inside the list’s own scroll range', () => {
  const list = { scrollTop: 0, scrollHeight: 1000, clientHeight: 200 }
  // The last row cannot scroll the list past its end.
  assert.equal(revealTarget(list, view, { top: 2000, bottom: 2032 }), 800)
  // The first row cannot scroll above the top.
  assert.equal(revealTarget({ ...list, scrollTop: 60 }, view, row(0)), 0)
  // A row already in view leaves the offset alone.
  assert.equal(revealTarget({ ...list, scrollTop: 120 }, view, row(250)), 120)
})
