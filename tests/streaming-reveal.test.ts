import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { advanceReveal, revealSpeed } from '../src/renderer/src/lib/streaming-reveal'
import {
  clearAllRevealedOffsets,
  clearRevealedOffset,
  readInitialRevealOffset,
  rememberRevealedOffset,
  safeRevealCut,
  safeRevealSlice
} from '../src/renderer/src/components/conversation/StreamingText'

test('a large incoming chunk is revealed over many frames, not in one', () => {
  let shown = 0
  const target = 10_000
  let frames = 0
  while (shown < target && frames < 10_000) {
    shown = advanceReveal(shown, target, 16, true)
    frames += 1
  }
  assert.equal(shown, target)
  assert.ok(frames > 20, `a 10k chunk needs many frames, got ${frames}`)
})

test('the reveal never overshoots and stops at the full text', () => {
  const target = 42
  let shown = 0
  while (shown < target) shown = advanceReveal(shown, target, 16, false)
  assert.equal(shown, target, 'lands exactly on the target')
  assert.equal(advanceReveal(shown, target, 16, false), target, 'stays there once caught up')
})

test('a lagging tab cannot dump the whole answer in one frame', () => {
  const next = advanceReveal(0, 5_000, 10_000, true)
  assert.ok(next < 200, `elapsed time is clamped per frame, got ${next}`)
})

test('paced text does not build a long queue on high-refresh displays', () => {
  for (const hz of [60, 90, 120, 144, 165, 240]) {
    const interval = 1000 / hz
    let shown = 0
    let target = 16
    for (let i = 0; i < 70; i++) {
      target += String(i).length + 1
      shown = advanceReveal(shown, target, interval, true)
      assert.ok(shown <= target)
    }
    let elapsed = 0
    while (shown < target && elapsed + interval <= 150) {
      shown = advanceReveal(shown, target, interval, true)
      elapsed += interval
    }
    assert.equal(shown, target, `stream still catching up after 150 ms at ${hz} Hz`)
  }
})

test('a slow provider is not slowed further by the reveal cursor', () => {
  // One or two characters per frame closes immediately: the cursor never
  // becomes a queue that delays text the provider already paced out.
  assert.equal(advanceReveal(0, 1, 16, true), 1)
  assert.equal(advanceReveal(0, 2, 16, true), 2)
})

test('a settled reply shows a large backlog on the next frame', () => {
  const shown = 74_000
  const target = 100_000
  assert.equal(advanceReveal(shown, target, 16, false), target)
  assert.ok(advanceReveal(shown, target, 16, true) < target)
})

test('a settled reply still reveals a short tail at the same pace as a live one', () => {
  const target = 100_000
  const shown = target - 2400
  const next = advanceReveal(shown, target, 16, false)
  assert.ok(next > shown && next < target)
  assert.equal(next, advanceReveal(shown, target, 16, true))
  assert.equal(advanceReveal(shown - 1, target, 16, false), target)
})

test('a very long answer accelerates so the reader is not kept waiting', () => {
  assert.ok(revealSpeed(2_000) > revealSpeed(50))
  assert.ok(revealSpeed(600) > revealSpeed(50))
})

test('fast output keeps up with batches of 240 characters every 80 ms without a speed cliff', () => {
  assert.ok(revealSpeed(1201) - revealSpeed(1200) <= 14)
  for (const hz of [60, 120, 144]) {
    const interval = 1000 / hz
    let shown = 0
    for (let frame = 0; frame < 3 * hz; frame++) {
      const target = (1 + Math.floor(frame * interval / 80)) * 240
      shown = advanceReveal(shown, target, interval, true)
      assert.ok(target - shown < 600, `queue grew to ${target - shown} at ${hz} Hz`)
    }
  }
})

test('a medium settled tail is spread across frames with a wall-clock deadline', () => {
  for (const interval of [1000 / 120, 1000 / 60, 32]) {
    let shown = 0
    let elapsed = 0
    while (elapsed < 280 && shown < 2400) {
      shown = advanceReveal(shown, 2400, interval, false, elapsed)
      if (elapsed < 100) assert.ok(shown < 2400)
      elapsed += interval
    }
    assert.equal(advanceReveal(shown, 2400, interval, false, elapsed), 2400)
  }
  assert.equal(advanceReveal(80, 2300, 500, false, 500), 2300)
  assert.ok(advanceReveal(80, 2300, 500, true, 500) < 2300)
})

test('StreamingText keeps its RAF loop continuous across deltas and defers splitSettledMarkdown until reveal settles', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/conversation/StreamingText.tsx'),
    'utf8'
  )
  assert.match(source, /frameRef\.current !== 0/)
  assert.match(source, /targetRef\.current/)
  assert.match(source, /useStreamingMarkdown\(visible, revealing\)/)
  const phone = readFileSync(path.resolve(process.cwd(), 'src/remote/src/lib/markdown.tsx'), 'utf8')
  assert.match(phone, /useStreamingMarkdown\(text, streaming\)/)
  const hook = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/lib/use-streaming-markdown.ts'), 'utf8')
  assert.match(hook, /cached\.revealing && revealing && visible\.startsWith\(cached\.text\)/)
  assert.match(hook, /:\s*revealing\s*\?\s*splitStreamingMarkdown\(visible\)\s*:\s*splitSettledMarkdown\(visible\)/)
})

test('StreamingText reveal cache starts fresh blocks at 0, resumes remounted live blocks, clamps on shrink, and evicts past 128 entries', () => {
  clearAllRevealedOffsets()
  try {
    // First mount of a new streaming block always starts at 0 (single-delta reveal guarantee).
    assert.equal(readInitialRevealOffset('asst-1-0', 3000, true, false), 0)

    // Remounting an already-seen live block resumes from the remembered offset instead of blanking.
    rememberRevealedOffset('asst-1-0', 2400)
    assert.equal(readInitialRevealOffset('asst-1-0', 3200, true, false), 2400)

    // If authoritative text_end shortened the text while unmounted, clamp to the new length.
    assert.equal(readInitialRevealOffset('asst-1-0', 1800, true, false), 1800)

    // Settled or reduced-motion mounts always render full text immediately.
    assert.equal(readInitialRevealOffset('asst-1-0', 3200, false, false), 3200)
    assert.equal(readInitialRevealOffset('asst-1-0', 3200, true, true), 3200)

    // Clearing on settle resets the key.
    clearRevealedOffset('asst-1-0')
    assert.equal(readInitialRevealOffset('asst-1-0', 3200, true, false), 0)

    // Bounded to 128 entries (oldest evicted).
    for (let i = 0; i < 140; i += 1) {
      rememberRevealedOffset(`block-${i}`, 100 + i)
    }
    assert.equal(readInitialRevealOffset('block-0', 500, true, false), 0, 'oldest entry evicted')
    assert.equal(readInitialRevealOffset('block-11', 500, true, false), 0, 'first 12 entries evicted')
    assert.equal(readInitialRevealOffset('block-12', 500, true, false), 112, '128 newest entries retained')
    assert.equal(readInitialRevealOffset('block-139', 500, true, false), 239)

    // AssistantMessage passes a stable revealKey to StreamingText.
    const assistantSource = readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/conversation/AssistantMessage.tsx'),
      'utf8'
    )
    assert.match(assistantSource, /revealKey=\{`\$\{assistant\.id\}-\$\{index\}`\}/)
  } finally {
    clearAllRevealedOffsets()
  }
})

test('safeRevealCut and safeRevealSlice never split UTF-16 surrogate pairs and StreamingText watches reduced-motion reactively', () => {
  const sample = 'hi 🚀 ok 🎉 你好 👩‍💻!'
  // '🚀' sits at UTF-16 code units 3 (0xd83d) and 4 (0xde80).
  assert.equal(safeRevealCut(sample, 3), 3)
  assert.equal(safeRevealCut(sample, 4), 5)
  assert.equal(safeRevealSlice(sample, 4), 'hi 🚀')
  assert.equal(safeRevealCut(sample, 0), 0)
  assert.equal(safeRevealCut(sample, -5), 0)
  assert.equal(safeRevealCut(sample, sample.length + 10), sample.length)
  // A lone high surrogate at end of text cannot be paired further.
  assert.equal(safeRevealCut('a\ud83d', 2), 2)

  // Every possible cut offset produces a well-formed prefix (no trailing lone high surrogate).
  for (let i = 0; i <= sample.length; i += 1) {
    const sliced = safeRevealSlice(sample, i)
    if (sliced.length > 0) {
      const last = sliced.charCodeAt(sliced.length - 1)
      assert.equal(last >= 0xd800 && last <= 0xdbff, false, `cut ${i} left lone high surrogate`)
    }
  }

  const source = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/conversation/StreamingText.tsx'),
    'utf8'
  )
  assert.match(source, /function useReducedMotion\(\): boolean/)
  assert.match(source, /new MutationObserver\(/)
  assert.match(source, /attributeFilter: \['data-reduce-motion'\]/)
  assert.match(source, /safeRevealSlice\(text, shown\)/)
})
