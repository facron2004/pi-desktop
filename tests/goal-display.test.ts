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


test('a running goal bar breathes on its edge, and holds still when it should', () => {
  const css = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/goal.css'), 'utf8')

  // One motion, on the bar's own edge: the hairline pulses toward the accent
  // line and back, so the bar reads as work in progress without moving a word
  // of the objective. Text that pulses would read as a blinking error.
  const breathe = css.match(/@keyframes goal-bar-run-breathe\s*\{[\s\S]*?\n\}/)
  assert.ok(breathe, 'the running bar must breathe')
  assert.match(breathe[0], /border-color:\s*var\(--border\)/)
  assert.match(breathe[0], /border-color:\s*var\(--accent-line\)/)

  // It belongs to the running bar alone, at the live dot's own rhythm (1.6s);
  // an open editor is not a running bar, so the field keeps its surface without
  // a pulse under the reader's typing.
  const running = css.match(
    /\.goal-bar\[data-status='active'\]\s+\.goal-bar__inner:not\(\[data-editing='true'\]\)\s*\{[^}]*\}/
  )
  assert.ok(running, 'the pulse belongs to the active bar and not to an open editor')
  assert.match(running[0], /animation:\s*goal-bar-run-breathe\s+1\.6s\s+ease-in-out\s+infinite/)
  // One motion, in one place: no second surface picks the same keyframes up.
  assert.equal(css.match(/animation:\s*goal-bar-run-breathe/g)?.length ?? 0, 1)

  // Reduced motion keeps the accent edge and drops the pulse, the way the live
  // dot and its halo rest. The bar's own block is the last one in the sheet.
  const calmAt = css.lastIndexOf('@media (prefers-reduced-motion: reduce)')
  assert.ok(calmAt >= 0, 'the bar must answer prefers-reduced-motion')
  const calm = css.slice(calmAt)
  assert.match(calm, /\.goal-bar\[data-status='active'\]/)
  assert.match(calm, /animation:\s*none/)
  assert.match(calm, /border-color:\s*var\(--accent-line\)/)
})
