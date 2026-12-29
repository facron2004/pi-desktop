import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  MAX_STALL_LOG_BYTES,
  STALL_RECORD_MS,
  modelStallRecord,
  recordModelStall
} from '../src/main/pi/model-stalls'
import type { AgentMessage } from '../src/shared/types'

function directory(t: { after: (cleanup: () => void) => void }) {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-model-stalls-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

const answer = (overrides: Partial<AgentMessage> = {}): AgentMessage => ({
  role: 'assistant',
  content: 'ok',
  timestamp: 1_798_443_000_000,
  provider: 'magpie',
  model: 'marvis/deepseek-v4.1-flash-external',
  stopReason: 'toolUse',
  usage: { input: 23_095, output: 510, cacheRead: 4_096, cacheWrite: 0, totalTokens: 27_701 },
  durationMs: 4_774,
  ...overrides
})

test('a stalled answer is recorded and a normal one is not', () => {
  assert.equal(modelStallRecord('s1', answer()), null, 'a 4.8 s answer is not a stall')
  assert.equal(modelStallRecord('s1', answer({ role: 'user' } as Partial<AgentMessage>)), null)
  assert.equal(modelStallRecord('s1', answer({ durationMs: undefined })), null,
    'a message replayed without a duration has no reading to record')
  const record = modelStallRecord('s1', answer({ durationMs: STALL_RECORD_MS }), 42)!
  assert.equal(record.at, 42)
  assert.equal(record.session, 's1')
  assert.equal(record.durationMs, STALL_RECORD_MS)
  assert.equal(record.promptTokens, 27_191, 'the prompt is every input token, cached or not')
  assert.equal(record.cacheRead, 4_096)
  assert.equal(record.outputTokens, 510)
  assert.equal(record.stopReason, 'toolUse')
  assert.equal(record.provider, 'magpie')
})

test('the record keeps the failure text and the reasoning count without the prompt', () => {
  const record = modelStallRecord('s2', answer({
    durationMs: 13_227_700,
    stopReason: 'error',
    errorMessage: '  429   rate\nlimited  ' + 'x'.repeat(400),
    usage: { input: 1_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000, reasoning: 309 } as AgentMessage['usage']
  }))!
  assert.equal(record.durationMs, 13_227_700)
  assert.equal(record.error!.startsWith('429 rate limited'), true, 'whitespace is folded to one line')
  assert.ok(record.error!.length <= 200)
  assert.equal(record.reasoningTokens, 309)
  assert.equal(JSON.stringify(record).includes('"prompt"'), false, 'no prompt text travels with a stall')
})

test('recording appends one JSON line per stall and creates its folder', t => {
  const root = directory(t)
  const file = path.join(root, 'nested', 'model-stalls.jsonl')
  const record = modelStallRecord('s3', answer({ durationMs: 600_000 }))!
  assert.equal(recordModelStall(record, file), true)
  assert.equal(recordModelStall({ ...record, at: 43 }, file), true)
  const lines = readFileSync(file, 'utf8').trim().split('\n')
  assert.equal(lines.length, 2)
  assert.equal(JSON.parse(lines[1]).at, 43)
})

test('the log rotates once at its cap and a failed write never throws', t => {
  const root = directory(t)
  const file = path.join(root, 'model-stalls.jsonl')
  writeFileSync(file, 'x'.repeat(MAX_STALL_LOG_BYTES))
  const record = modelStallRecord('s4', answer({ durationMs: 900_000 }))!
  assert.equal(recordModelStall(record, file), true)
  assert.equal(statSync(`${file}.1`).size, MAX_STALL_LOG_BYTES, 'the full log is kept as .1')
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1, 'the new log starts with this record')
  const blocker = path.join(root, 'blocker')
  writeFileSync(blocker, 'file, not a folder')
  assert.equal(recordModelStall(record, path.join(blocker, 'model-stalls.jsonl')), false,
    'a log that cannot be written must not fail the answer')
})
