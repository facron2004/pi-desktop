/**
 * The phone's tool-row pager counts lines by append.
 *
 * An open tool row draws one page and a label saying how many lines are still
 * hidden, so it needs the whole text's line count on every frame while a command
 * streams into it. Walking the log each time was 17x the cost of counting only
 * the new lines (`scripts/perf/remote-tool-log.mjs`), and the walk also counted a
 * trailing newline as opening an empty line — a 1 000-line log read "1 001".
 *
 * These hold the two properties that make the cheap count safe: it is the same
 * number `countLines` would give at every step, and it starts over when the text
 * is not the same text growing.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { countLines } from '../src/renderer/src/lib/log-output'
import { createLineCounter, pageToolOutput } from '../src/remote/src/lib/tool-log'

const LOG_LINE = '  worker 7 | task finished in 35 ms | compiled module\n'

test('a counter follows an appending text and matches countLines at every step', () => {
  const counter = createLineCounter()
  let text = ''
  assert.equal(counter(text), countLines(text))
  for (let frame = 0; frame < 50; frame += 1) {
    text += LOG_LINE.repeat(1 + (frame % 3))
    assert.equal(counter(text), countLines(text), `frame ${frame} disagreed with countLines`)
  }
  // The same text again is answered from what the counter already knows.
  assert.equal(counter(text), countLines(text))
})

test('a counter starts over when the text is replaced, shortened, or a new log', () => {
  const counter = createLineCounter()
  const first = LOG_LINE.repeat(20)
  assert.equal(counter(first), 20)
  // Replaced with a text of the same length that is not the same text.
  const replaced = LOG_LINE.repeat(19) + '  worker 7 | a different last line\n'
  assert.equal(counter(replaced), countLines(replaced))
  // Shortened: an append check cannot apply.
  const shorter = LOG_LINE.repeat(5)
  assert.equal(counter(shorter), 5)
  // A text that shares a long prefix but diverges before the boundary.
  const diverged = LOG_LINE.repeat(4) + '  another line entirely\n' + LOG_LINE.repeat(3)
  assert.equal(counter(diverged), countLines(diverged))
})

test('the page is the first N lines and the label counts whole lines, not a trailing one', () => {
  // 1 000 lines, each terminated — so the text ends on a newline.
  const text = LOG_LINE.repeat(1_000)
  const page = pageToolOutput(text, 40, countLines(text))
  assert.equal(page.visible, text.slice(0, LOG_LINE.length * 40 - 1), 'the page did not end at line 40')
  assert.equal(page.visible.endsWith('\n'), false, 'the page kept the newline it was cut at')
  // 1 000 lines, of which 40 are drawn: 960 hidden. The shape this replaced
  // said 961 whenever the log ended on a newline.
  assert.equal(page.remaining, 960)

  // A log shorter than the page draws whole and hides nothing.
  const short = LOG_LINE.repeat(3)
  assert.deepEqual(pageToolOutput(short, 40, countLines(short)), { visible: short, remaining: 0 })

  // Asking for more pages shows more and hides fewer.
  const twoPages = pageToolOutput(text, 80, countLines(text))
  assert.equal(twoPages.visible.split('\n').length, 80)
  assert.equal(twoPages.remaining, 920)
})
