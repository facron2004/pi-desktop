import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  adjacentTurnIndex,
  applyScroll,
  captureScroll,
  clearScrollMemory,
  clampScrollTop,
  distanceFromBottom,
  isNearBottom,
  migrateScrollMemory,
  readScrollMemory,
  rememberScrollMemory,
  rememberScrollPosition,
  scrollTopForTurnTop,
  MAX_SCROLL_MEMORIES,
  SCROLL_FOLLOW_RANGE,
  TURN_TOP_GUTTER,
  type ScrollMetrics
} from '../src/renderer/src/lib/scroll-memory'

function metrics(scrollHeight: number, scrollTop: number, clientHeight: number): ScrollMetrics {
  return { scrollHeight, scrollTop, clientHeight }
}

test('keyboard steps skip the current turn in both directions, including exact tolerance boundaries', () => {
  const tops = [-120, -8, 0, 8, 50]
  assert.equal(adjacentTurnIndex(tops.length, -1, i => tops[i]), 0)
  assert.equal(adjacentTurnIndex(tops.length, 1, i => tops[i]), 4)
  assert.equal(adjacentTurnIndex(0, 1, () => assert.fail()), -1)
  assert.equal(adjacentTurnIndex(2, -1, i => i * 120), -1)
  assert.equal(adjacentTurnIndex(2, 1, i => i * 120 - 120), -1)
})

test('keyboard steps measure a logarithmic number of turn rectangles in a long conversation', () => {
  for (const direction of [-1, 1] as const) {
    let reads = 0
    const index = adjacentTurnIndex(4096, direction, i => {
      reads++
      return (i - 1735) * 80
    })
    assert.equal(index, 1735 + direction)
    assert.ok(reads <= 13)
  }
})

test('distanceFromBottom never reports a negative distance', () => {
  assert.equal(distanceFromBottom(metrics(1000, 200, 300)), 500)
  assert.equal(distanceFromBottom(metrics(1000, 900, 300)), 0)
})

test('isNearBottom follows only within the range', () => {
  assert.equal(isNearBottom(metrics(1000, 200, 300)), false)
  assert.equal(isNearBottom(metrics(1000, 621, 300)), true)
  assert.equal(isNearBottom(metrics(1000, 200, 300), 1000), true)
  assert.equal(SCROLL_FOLLOW_RANGE, 80)
})

test('captureScroll stores the offset and the follow state', () => {
  assert.deepEqual(captureScroll(metrics(1000, 150, 300)), { top: 150, atBottom: false })
  assert.deepEqual(captureScroll(metrics(1000, 690, 300)), { top: 690, atBottom: true })
})

test('clampScrollTop keeps the offset inside the scrollable range', () => {
  assert.equal(clampScrollTop(metrics(1000, 5000, 300)), 700)
  assert.equal(clampScrollTop(metrics(1000, -20, 300)), 0)
})

test('applyScroll returns to the bottom for a following conversation', () => {
  const result = applyScroll(metrics(1200, 0, 300), { top: 30, atBottom: true })
  assert.deepEqual(result, { stick: true, atBottom: true, top: 900 })
})

test('applyScroll restores a frozen reading position', () => {
  const result = applyScroll(metrics(1200, 0, 300), { top: 240, atBottom: false })
  assert.equal(result.top, 240)
  assert.equal(result.atBottom, false)
  assert.equal(result.stick, false)
})

test('applyScroll clamps a position that the new transcript cannot reach', () => {
  const result = applyScroll(metrics(500, 0, 300), { top: 900, atBottom: false })
  assert.equal(result.top, 200)
  assert.equal(result.atBottom, false)
})

test('applyScroll treats a missing entry as the start of a new conversation', () => {
  const result = applyScroll(metrics(800, 0, 300), undefined)
  assert.deepEqual(result, { stick: true, atBottom: true, top: 500 })
})

test('conversation memories survive the Thread component being unmounted', () => {
  clearScrollMemory()
  rememberScrollMemory('file-a.jsonl', metrics(1000, 250, 300))
  assert.deepEqual(readScrollMemory('file-a.jsonl'), { top: 250, atBottom: false })
  assert.equal(readScrollMemory('file-b.jsonl'), undefined)
})

test('a draft memory migrates to the session file without overwriting a newer entry', () => {
  clearScrollMemory()
  rememberScrollPosition('draft:one', { top: 120, atBottom: false })
  migrateScrollMemory('draft:one', 'session.jsonl')
  assert.equal(readScrollMemory('draft:one'), undefined)
  assert.deepEqual(readScrollMemory('session.jsonl'), { top: 120, atBottom: false })

  rememberScrollPosition('session.jsonl', { top: 700, atBottom: true })
  migrateScrollMemory('draft:two', 'session.jsonl')
  assert.deepEqual(readScrollMemory('session.jsonl'), { top: 700, atBottom: true })
})

test('clearScrollMemory can drop one conversation or all of them', () => {
  clearScrollMemory()
  rememberScrollPosition('a', { top: 1, atBottom: false })
  rememberScrollPosition('b', { top: 2, atBottom: true })
  clearScrollMemory('a')
  assert.equal(readScrollMemory('a'), undefined)
  assert.ok(readScrollMemory('b'))
  clearScrollMemory()
  assert.equal(readScrollMemory('b'), undefined)
})

test('scrollTopForTurnTop puts the prompt at the top of the viewport', () => {
  // 1000px of content in a 300px viewport: a turn 420px down the transcript
  // needs scrollTop 408 (420 - 12 gutter) to sit at the reading top.
  assert.equal(scrollTopForTurnTop(metrics(1000, 0, 300), 420), 408)
  assert.equal(TURN_TOP_GUTTER, 12)
})

test('scrollTopForTurnTop clears a sticky search bar above the prompt', () => {
  assert.equal(scrollTopForTurnTop(metrics(1000, 0, 300), 420, 64), 344)
})

test('scrollTopForTurnTop stays inside the scrollable range', () => {
  // The last turn cannot always reach the top: the transcript ends first.
  assert.equal(scrollTopForTurnTop(metrics(1000, 0, 300), 950), 700)
  // A turn above the current position still never scrolls negative.
  assert.equal(scrollTopForTurnTop(metrics(1000, 0, 300), 4), 0)
})

test('scroll memory enforces an LRU cap and refreshes entries on read', () => {
  clearScrollMemory()
  rememberScrollPosition('session-0', { top: 10, atBottom: false })
  rememberScrollPosition('session-1', { top: 20, atBottom: false })
  // Reading session-0 refreshes its recency ahead of session-1.
  assert.deepEqual(readScrollMemory('session-0'), { top: 10, atBottom: false })
  for (let index = 2; index <= MAX_SCROLL_MEMORIES; index += 1) {
    rememberScrollPosition(`session-${index}`, { top: index, atBottom: false })
  }
  assert.equal(readScrollMemory('session-1'), undefined, 'oldest unaccessed entry is evicted')
  assert.deepEqual(readScrollMemory('session-0'), { top: 10, atBottom: false })
  clearScrollMemory()
})
