/** Compare only the two synchronous scans formerly run during a text edit.
 * For the Electron edit and frame measurements run composer-input.mjs.
 */
import assert from 'node:assert/strict'
import { countComposerBreaks, detectMention } from '../../src/renderer/src/lib/composer-input.ts'

function previousBreaks(text, limit) {
  let count = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++
  }
  return Math.min(count, limit)
}

function previousMention(text, cursor) {
  const before = text.slice(0, cursor)
  const at = before.lastIndexOf('@')
  if (at === -1 || (at > 0 && !/\s/.test(before[at - 1]))) return null
  const query = before.slice(at + 1)
  return /\s/.test(query) ? null : { query, start: at, cursor }
}

const log = '检查日志\n' + 'worker 12 | task finished in 35 ms\n'.repeat(9999)
const drafts = ['请', '请分', '请分析', '请分析 @src', '请分析 @src/a'].map((suffix) => {
  // Materialize the same strings for both implementations before timing.
  const text = log + suffix
  text.charCodeAt(text.length - 1)
  return text
})
const before = (text) => previousBreaks(text, 5) + (previousMention(text, text.length)?.start ?? 0)
const after = (text) => countComposerBreaks(text, 5) + (detectMention(text, text.length)?.start ?? 0)
const expected = drafts.reduce((sum, text) => sum + before(text), 0)
function batch(scan, repeats) {
  let checksum = 0
  const start = performance.now()
  for (let i = 0; i < repeats; i++) {
    for (const text of drafts) checksum += scan(text)
  }
  const ns = (performance.now() - start) * 1e6 / (repeats * drafts.length)
  assert.equal(checksum, expected * repeats)
  return ns
}
const samples = { before: [], after: [] }
for (let i = 0; i < 10; i++) {
  const order = i % 2 ? ['after', 'before'] : ['before', 'after']
  for (const name of order) {
    const ns = name === 'before' ? batch(before, 10) : batch(after, 40000)
    if (i) samples[name].push(ns)
  }
}
const median = (values) => values.sort((a, b) => a - b)[4]
const oldNs = median(samples.before)
const newNs = median(samples.after)
console.log(JSON.stringify({ oldNs, newNs, speedup: oldNs / newNs }))
