import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { goalBadge, goalBarClockMs, goalBarVisible, goalCanToggleRun, goalElapsedMs, goalLastRoundMs, goalRunElapsedMs } from '../src/shared/goal-display'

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

test('a paused or blocked goal can be resumed; only a finished one cannot', () => {
  assert.equal(goalCanToggleRun(goalBadge('active', true)), true)
  assert.equal(goalCanToggleRun(goalBadge('paused', false)), true)
  // Blocked is a condition the extension's own `resume` clears — a disabled
  // button here was the bar's dead end: the one state that needs a door out had
  // none. This is the screenshot the reader sent with a dead Resume control.
  assert.equal(goalCanToggleRun(goalBadge('blocked', false)), true)
  assert.equal(goalCanToggleRun(goalBadge('complete', false)), false)
})

test('the goal bar is a line, not a gray bubble, in every state', () => {
  const css = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/goal.css'), 'utf8')
  const bar = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/GoalBar.tsx'), 'utf8')

  // Every state is flattened: the reader's bar sits above the composer, and a
  // pill there was a second rounded box stacked on the composer's own. The
  // editor keeps its surface while it is open.
  const flat = css.match(/\.goal-bar\s+\.goal-bar__inner:not\(\[data-editing='true'\]\)\s*\{[^}]*\}/)
  assert.ok(flat, 'the bar must be flattened in every state')
  assert.match(flat[0], /background:\s*transparent/)
  assert.match(flat[0], /box-shadow:\s*none/)
  // The fill is gone; the edge stays. A bar with no outline at all read as a
  // missing element rather than as a line.
  assert.doesNotMatch(flat[0], /border[^:]*:\s*(transparent|none)/, 'the edge must stay')
  const outlined = css.match(/\.goal-bar__inner\s*\{[^}]*\}/)
  assert.ok(outlined, 'the bar keeps its frame rule')
  assert.match(outlined[0], /border:\s*1px solid var\(--border\)/)
  assert.doesNotMatch(flat[0], /display:\s*none/, 'the line is flattened, not hidden')
  assert.doesNotMatch(flat[0], /data-status=/, 'flattening is not one state\'s exception')

  // The editor keeps the composer's radius and specular edge.
  const editor = css.match(/\.goal-bar__inner\[data-editing='true'\]\s*\{[^}]*\}/)
  assert.ok(editor, 'the editor keeps a surface')
  assert.match(editor[0], /border-radius:\s*var\(--composer-radius\)/)

  // Hovering a control must not paint a bubble either. The bar's surface is
  // gone, and a gray square under the pointer was that card in miniature — the
  // reader asked for it twice.
  for (const [selector, label] of [
    ['.goal-bar__action:hover', 'the run/edit/delete control'],
    ['.goal-bar__action--icon:hover', 'an icon control'],
    [".goal-bar__action[data-tone='danger']:hover:not(:disabled)", 'the delete control']
  ]) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const rule = css.match(new RegExp(`${escaped}\\s*\\{[^}]*\\}`))
    assert.ok(rule, `${label} keeps its hover rule`)
    assert.doesNotMatch(rule[0], /background:(?!\s*none\b)/, `${label} still paints a background on hover`)
  }

  // The status the stylesheet keys on is the badge's own value.
  assert.match(bar, /<div className="goal-bar" data-status=\{displayStatus\}/)
  // Saving a goal runs a command. The button has to say so; a disabled Save
  // reads as a control that ignored the click.
  assert.match(bar, /aria-busy=\{pending === 'edit' \|\| undefined\}/)
  assert.match(bar, /t\(pending === 'edit' \? 'Saving…' : 'Save'\)/)
  assert.match(bar, /pending === 'pause'[\s\S]{0,80}?'Pausing…'/)
  assert.match(bar, /pending === 'resume'[\s\S]{0,80}?'Resuming…'/)
  assert.match(bar, /pending === 'clear'[\s\S]{0,40}?'Deleting…'/)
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

test('the bar clock survives a settled run without its start, and a live run only has its own', () => {
  // A settled run holds the duration the store recorded. The start timestamp is
  // not required: a failed or restored run can keep the duration and lose the
  // start, and the reader's bar must still say how long it took.
  assert.equal(goalElapsedMs({ settled: true, durationMs: 956_000 }, 90_000), 956_000)
  assert.equal(goalElapsedMs({ startedAt: 1_000, settled: true, durationMs: 9_000 }, 60_000), 9_000)
  assert.equal(goalElapsedMs({ settled: true }, 60_000), undefined)
  // Live: the monotonic start wins (a wall-clock jump cannot move it), then the
  // wall clock, and a run with neither has no reading rather than a fake one.
  assert.equal(goalElapsedMs({ startedMonotonicAt: 1_000, settled: false }, 60_000, 4_500), 3_500)
  assert.equal(goalElapsedMs({ startedAt: 1_000, settled: false }, 4_500), 3_500)
  assert.equal(goalElapsedMs({ startedMonotonicAt: 5_000, settled: false }, 60_000, 4_000), 0)
  assert.equal(goalElapsedMs({ settled: false }, 60_000), undefined)
})

test('the goal clock carries its earlier runs across pause and restart', () => {
  // A goal that has accrued four minutes and is thirty seconds into a new run
  // reads its total, not just the new run: the reading belongs to the goal.
  assert.equal(goalRunElapsedMs({ elapsedMs: 240_000, runStartedAt: 60_000 }, 90_000), 270_000)
  // Paused (no live segment) keeps the accrued total, wherever the wall clock is.
  assert.equal(goalRunElapsedMs({ elapsedMs: 240_000 }, 999_999), 240_000)
  // A paused goal holds its clock even if a segment is somehow still open: the
  // status decides whether `now` counts, not the field. This is the bar that
  // kept counting after Pause (the extension closes the segment, but the status
  // can arrive first, and a stored goal can still carry one).
  assert.equal(goalRunElapsedMs({ elapsedMs: 240_000, runStartedAt: 60_000 }, 999_999, false), 240_000)
  assert.equal(goalRunElapsedMs({ runStartedAt: 60_000 }, 999_999, false), 0)
  // A clock that moved backwards never subtracts work already done.
  assert.equal(goalRunElapsedMs({ elapsedMs: 240_000, runStartedAt: 90_000 }, 60_000), 240_000)
  // A goal whose first run is still going is its own segment.
  assert.equal(goalRunElapsedMs({ runStartedAt: 1_000 }, 4_500), 3_500)
  // A record written before the clock was durable has no reading to invent;
  // the caller falls back to the transcript's last round.
  assert.equal(goalRunElapsedMs({}, 60_000), undefined)
  assert.equal(goalRunElapsedMs({ elapsedMs: 0 }, 60_000), 0)
})

test('the bar clock holds while the goal is paused, whatever the segment says', () => {
  const items = [
    { kind: 'user', timestamp: 1_000 },
    { kind: 'assistant', timestamp: 5_000 }
  ]
  const liveRun = { startedAt: 1_000, settled: false }
  // The reader paused: a segment the extension had not closed yet must not be
  // counted, however far the wall clock has moved. This is the bar that kept
  // counting above a Paused badge.
  const stale = { status: 'paused' as const, elapsedMs: 240_000, runStartedAt: 60_000 }
  assert.equal(goalBarClockMs(stale, liveRun, items, 999_999), 240_000)
  assert.equal(goalBarClockMs(stale, liveRun, items, 1_000_000), 240_000)
  // No durable total either: the bar falls back to a frozen reading, not to
  // the live run's clock.
  const paused = { status: 'paused' as const }
  const early = goalBarClockMs(paused, liveRun, items, 60_000)
  const later = goalBarClockMs(paused, liveRun, items, 90_000)
  assert.equal(early, later)
  // The settled run's recorded duration is the frozen reading when there is one.
  assert.equal(goalBarClockMs(paused, { settled: true, durationMs: 9_000 }, items, 90_000), 9_000)
  // Then the transcript's last round.
  assert.equal(goalBarClockMs(paused, { settled: true }, items, 90_000), 4_000)
  // A running goal still ticks: the same call with an active status moves.
  const active = { status: 'active' as const, elapsedMs: 240_000, runStartedAt: 60_000 }
  assert.equal(goalBarClockMs(active, liveRun, items, 90_000), 270_000)
  assert.equal(goalBarClockMs(active, liveRun, items, 120_000), 300_000)
  // A blocked goal is a question, not work: it holds too.
  const blocked = { status: 'blocked' as const, elapsedMs: 240_000, runStartedAt: 60_000 }
  assert.equal(goalBarClockMs(blocked, liveRun, items, 999_999), 240_000)
})

test('a restored goal measures its last round from the transcript', () => {
  // Nothing to measure without a prompt.
  assert.equal(goalLastRoundMs([]), undefined)
  assert.equal(goalLastRoundMs([{ kind: 'assistant', timestamp: 5_000 }]), undefined)
  // Only the last round counts: the prompt's own timestamp to the last thing
  // the round produced. A prompt with nothing after it has no reading.
  const items = [
    { kind: 'user', timestamp: 1_000 },
    { kind: 'assistant', timestamp: 4_000 },
    { kind: 'user', timestamp: 10_000 },
    { kind: 'tool', timestamp: 13_000 },
    { kind: 'assistant', timestamp: 16_000 }
  ]
  assert.equal(goalLastRoundMs(items), 6_000)
  assert.equal(goalLastRoundMs([{ kind: 'user', timestamp: 10_000 }]), undefined)
  // A notice carrying an older stamp never shortens the span.
  assert.equal(
    goalLastRoundMs([
      { kind: 'user', timestamp: 10_000 },
      { kind: 'assistant', timestamp: 16_000 },
      { kind: 'notice', timestamp: 9_000 }
    ]),
    6_000
  )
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
