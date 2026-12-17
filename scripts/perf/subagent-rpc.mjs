/**
 * Replay interleaved Pi child records locally, without spawning agents.
 * Compare the same byte reader with and without duplicate suppression.
 * Run with node scripts/perf/subagent-rpc.mjs
 */
import assert from 'node:assert/strict'
import { StringDecoder } from 'node:string_decoder'
import { childRpcReader, swarmRpcProjection } from '../../src/main/pi/child-rpc-reader.ts'

const content = [{ type: 'text', text: '测量abc'.repeat(29127) }]
const call = { toolCallId: 'read-1', toolName: 'read' }
const message = { role: 'toolResult', ...call, content }
const records = [
  { type: 'tool_execution_start', ...call },
  ...Array.from({ length: 5 }, () => ({ type: 'tool_execution_update', ...call, partialResult: { content } })),
  { type: 'tool_execution_end', ...call, result: { content } },
  { type: 'message_start', message },
  { type: 'message_end', message },
  { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }] } },
  { type: 'turn_end', toolResults: [message] },
  { type: 'agent_settled', aborted: false }
]
const wire = Buffer.from(records.map((record) => JSON.stringify(record) + '\n').join(''))
const chunks = []
for (let i = 0; i < wire.length; i += 16384) chunks.push(wire.subarray(i, i + 16384))
const streams = 4
const rounds = 8
const omit = new Set(['tool_execution_update', 'turn_end', 'agent_end'])

const project = new Function(swarmRpcProjection + '\nreturn projectSwarmHeader')()
function replay(skip, swarm = false) {
  let parses = 0
  const load = new Function('StringDecoder', 'JSON', childRpcReader +
    (skip ? '' : '\nunusedChildRecord.test = () => false;') + '\nreturn createChildRpcReader;')
  const createReader = load(StringDecoder, { parse(line) { parses++; return JSON.parse(line) } })
  const events = Array.from({ length: streams }, () => [])
  const readers = events.map((seen) => createReader((event) => {
    if (omit.has(event.type)) return
    seen.push(event.type)
    if (event.type === 'tool_execution_end') assert.equal(event.toolCallId, call.toolCallId)
    if (event.message) assert.equal(event.message.content[0].text, event.message.role === 'assistant' ? 'Done' : content[0].text)
  }, () => assert.fail('Unexpected oversized record'), swarm ? project : undefined))
  const start = performance.now()
  for (let round = 0; round < rounds; round++) {
    for (const chunk of chunks) {
      for (const reader of readers) reader.write(chunk)
    }
  }
  const elapsed = performance.now() - start
  const expected = records.filter(record => !omit.has(record.type) && !(swarm && record.message === message)).map(record => record.type)
  for (const seen of events) assert.deepEqual(seen, Array(rounds).fill(expected).flat())
  assert.equal(parses, streams * rounds * (skip ? expected.length - Number(swarm) : records.length))
  return { elapsed, parses }
}

const all = []
const filtered = []
const swarm = []
for (let run = 0; run < 3; run++) {
  all.push(replay(false))
  filtered.push(replay(true))
  swarm.push(replay(true, true))
}
const median = (rows) => rows.map((row) => row.elapsed).sort((a, b) => a - b)[1].toFixed(1)
console.log({
  streams, MiB: (wire.length * streams * rounds / 1024 ** 2).toFixed(1),
  all: { parses: all[0].parses, medianMs: median(all) },
  filtered: { parses: filtered[0].parses, medianMs: median(filtered) },
  swarm: { parses: swarm[0].parses, medianMs: median(swarm) }
})
