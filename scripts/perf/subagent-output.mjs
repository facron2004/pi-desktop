/**
 * Measure final text extraction on already decoded, oversized Pi replies.
 * This isolates the old character walk from RPC, model and serialization time.
 * Run with node scripts/perf/subagent-output.mjs
 */
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { Type } from 'typebox'

const root = fileURLToPath(new URL('../../', import.meta.url))
const bundle = buildSync({
  absWorkingDir: root,
  entryPoints: ['src/main/pi/subagent.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  alias: { '@shared': fileURLToPath(new URL('../../src/shared', import.meta.url)) }
})
const { subagentExtension } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const source = subagentExtension()
  .replace(/^import .*;$/gm, '')
  .replace('export default function', 'function install')

// Use the production extractor on both sides, changing only how the cut is found.
function characterWalk(text, remaining) {
  let end = 0
  for (const character of text) {
    if (end + character.length > remaining) break
    end += character.length
  }
  return text.slice(0, end)
}
const load = new Function('Type', 'reference', source + `
  if (reference) boundedPrefix = reference;
  return finalAssistantText;
`)
const baseline = load(Type, characterWalk)
const current = load(Type)
const inputs = Array.from({ length: 8 }, (_, index) => {
  const text = String(index) + ['a', '文', '🍵', 'a字🍵'][index % 4].repeat(307200).slice(0, 307200)
  return JSON.parse(JSON.stringify([{ role: 'assistant', content: [{ type: 'text', text }] }]))
})
const expected = inputs.map((messages) => baseline(messages))
for (const [index, messages] of inputs.entries()) {
  assert.equal(expected[index].truncated, true)
  assert.deepEqual(current(messages), expected[index])
}

function sample(extract, batches) {
  let chars = 0
  const start = performance.now()
  for (let i = 0; i < batches; i++) {
    for (const input of inputs) chars += extract(input).text.length
  }
  const elapsed = performance.now() - start
  assert.equal(chars, batches * expected.reduce((sum, output) => sum + output.text.length, 0))
  return elapsed * 1000 / batches
}

// A larger sample for the fast operation keeps the timer overhead small.
sample(baseline, 4)
sample(current, 1000)
const runs = Array.from({ length: 7 }, () => ({
  walk: sample(baseline, 4),
  boundary: sample(current, 25000)
}))
const median = (key) => runs.map((row) => row[key]).sort((a, b) => a - b)[3]
console.log(JSON.stringify({
  replies: inputs.length,
  utf16UnitsPerReply: inputs[0][0].content[0].text.length,
  identical: true,
  walkMicroseconds: median('walk'),
  boundaryMicroseconds: median('boundary'),
  extractionSpeedup: median('walk') / median('boundary')
}, null, 2))
