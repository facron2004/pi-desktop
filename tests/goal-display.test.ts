import test from 'node:test'
import assert from 'node:assert/strict'
import { goalBadge, goalBarVisible, goalCanToggleRun, goalElapsedMs } from '../src/shared/goal-display'

test('a live goal has exactly two words: running and paused', () => {
  assert.deepEqual(goalBadge('active', true), { status: 'active', label: 'Running' })
  // The old bar said "Inactive" for an objective whose run was gone; the
  // reader now gets the same word a paused goal gets.
  assert.deepEqual(goalBadge('active', false), { status: 'paused', label: 'Paused' })
  assert.deepEqual(goalBadge('paused', false), { status: 'paused', label: 'Paused' })
  assert.deepEqual(goalBadge('paused', true), { status: 'active', label: 'Running' })
})

test('an outcome keeps its own word instead of claiming to be paused', () => {
  assert.deepEqual(goalBadge('blocked', false), { status: 'blocked', label: 'Blocked' })
  assert.deepEqual(goalBadge('complete', false), { status: 'complete', label: 'Complete' })
})

test('active, paused, and blocked goals can be toggled by the run control, but complete cannot', () => {
  assert.equal(goalCanToggleRun(goalBadge('active', true)), true)
  assert.equal(goalCanToggleRun(goalBadge('paused', false)), true)
  assert.equal(goalCanToggleRun(goalBadge('blocked', false)), true)
  assert.equal(goalCanToggleRun(goalBadge('complete', false)), false)
})

test('a finished goal has no bar: the transcript carries its closing row instead', () => {
  assert.equal(goalBarVisible('active'), true)
  assert.equal(goalBarVisible('paused'), true)
  // A blocker still has to be readable above the composer, because it is a
  // question (resume it, clear it) rather than an outcome.
  assert.equal(goalBarVisible('blocked'), true)
  assert.equal(goalBarVisible('complete'), false)
  assert.equal(goalBarVisible(undefined), false)
})

test('the bar clock ticks while the run is live and holds the settled duration', () => {
  // A goal restored from disk has no run behind it; the bar says nothing rather
  // than starting a clock of its own.
  assert.equal(goalElapsedMs({ settled: true }, 90_000), undefined)
  assert.equal(goalElapsedMs({}, 90_000), undefined)
  // Live: the reading is the elapsed wall clock, and never negative when the
  // clock jumps back.
  assert.equal(goalElapsedMs({ startedAt: 1_000, settled: false }, 4_500), 3_500)
  assert.equal(goalElapsedMs({ startedAt: 5_000, settled: false }, 4_000), 0)
  // Settled: the duration the store recorded, held even as `now` moves on.
  assert.equal(goalElapsedMs({ startedAt: 1_000, settled: true, durationMs: 9_000 }, 60_000), 9_000)
  assert.equal(goalElapsedMs({ startedAt: 1_000, settled: true }, 60_000), undefined)
})
