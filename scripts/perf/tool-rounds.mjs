/** Live tool calls in an already open thread. No network or model required. */
import assert from 'node:assert/strict'
import path from 'node:path'
import { buildSync } from 'esbuild'

const build = buildSync({
  entryPoints: ['src/renderer/src/lib/thread.ts'],
  alias: { '@shared': path.resolve('src/shared') },
  bundle: true, format: 'esm', platform: 'node', write: false
})
const { applyEvents, indexedToolPosition } = await import(
  'data:text/javascript;base64,' + Buffer.from(build.outputFiles[0].contents).toString('base64')
)

function measure(size, rounds) {
  let items = Array.from({ length: size }, (_, i) => i % 2
    ? { kind: 'tool', id: 't' + i, toolCallId: 'old' + i, toolName: 'read', args: {}, status: 'ok' }
    : { kind: 'assistant', id: 'a' + i, messageId: 'm' + i, blocks: [], streaming: false })
  const update = (type, extra) => ({ type: 'message_update', assistantMessageEvent: { type, contentIndex: 0, ...extra } })
  const context = { sessionKey: 'perf-' + size + '-' + performance.now() }
  const emit = event => { items = applyEvents(items, [event], context) }
  emit({ type: 'message_start', message: { role: 'assistant', content: [] } })
  const original = items
  const start = performance.now()
  for (let i = 0; i < rounds; i++) {
    const id = 'new' + i
    const toolCall = { id, name: 'read', arguments: { path: 'file-' + i } }
    if (i > 0) emit({ type: 'message_start', message: { role: 'assistant', content: [] } })
    emit(update('toolcall_start', { id, toolName: 'read' }))
    for (let frame = 0; frame < 8; frame++) emit(update('toolcall_delta', { delta: 'x' }))
    emit(update('toolcall_end', { toolCall }))
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', ...toolCall }] } })
    emit({ type: 'tool_execution_start', toolCallId: id, toolName: 'read', args: toolCall.arguments })
    emit({ type: 'tool_execution_end', toolCallId: id, toolName: 'read', isError: false, result: 'ok' })
  }
  const ms = performance.now() - start
  assert.equal(items.length, size + 2 * rounds)
  assert.equal(indexedToolPosition(original, 'new0'), -1)
  assert.equal(indexedToolPosition(items, 'old1'), 1)
  for (let i = 0; i < rounds; i++) {
    const tool = items[indexedToolPosition(items, 'new' + i)]
    assert.equal(tool.status, 'ok')
    assert.equal(tool.args.path, 'file-' + i)
  }
  return ms
}

measure(100, 50)
for (const size of [200, 2000, 12000]) {
  const rounds = 100
  const samples = Array.from({ length: 5 }, () => measure(size, rounds)).sort((a, b) => a - b)
  console.log(JSON.stringify({ size, rounds, medianMs: +samples[2].toFixed(2) }))
}
