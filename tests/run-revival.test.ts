/**
 * A settle is a notification, not a wall against later events.
 *
 * These pin the reading of a live event that arrives after its run settled:
 * the work is still running, so the run reopens instead of the conversation
 * showing a finished turn while the backend keeps going.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  liveRunActivityOf,
  reviveSettledRun,
  type LiveRunActivity
} from '../src/renderer/src/lib/run-revival.ts'
import type { RunState } from '../src/renderer/src/store/useAppStore.ts'

const settledRun = (patch: Partial<RunState> = {}): RunState => ({
  phase: 'idle',
  turns: 1,
  settled: true,
  outcome: 'completed',
  startedAt: 1_000,
  startedMonotonicAt: 500,
  durationMs: 2_400,
  ...patch
})

test('a live event after a settle reopens the run instead of leaving a finished turn', () => {
  const run = settledRun()
  const revived = reviveSettledRun(run, 'message', 9_000, 8_000)
  assert.ok(revived)
  assert.equal(revived.settled, false)
  assert.equal(revived.phase, 'working')
  assert.equal(revived.outcome, undefined)
  assert.equal(revived.durationMs, undefined)
  assert.equal(revived.hadError, undefined)
  // The running turn keeps its start, so the elapsed counter describes the
  // work that was already happening before the stale settle.
  assert.equal(revived.startedAt, 1_000)
  assert.equal(revived.startedMonotonicAt, 500)
  // The input is not mutated: the store projects a new value.
  assert.equal(run.settled, true)
})

test('tool activity reopens the run as tool_running, compaction as working', () => {
  const tool = reviveSettledRun(settledRun(), 'tool', 2_000, 2_000)
  assert.equal(tool?.phase, 'tool_running')
  const compacting = reviveSettledRun(settledRun(), 'compaction', 2_000, 2_000)
  assert.equal(compacting?.phase, 'working')
})

test('an open run and a stop in flight are never reopened by a late record', () => {
  assert.equal(reviveSettledRun(settledRun({ settled: false }), 'message', 1, 1), null)
  assert.equal(reviveSettledRun(settledRun({ phase: 'aborting' }), 'message', 1, 1), null)
})

test('a stale finish with no start time gets the revival clock', () => {
  const revived = reviveSettledRun(
    settledRun({ startedAt: undefined, startedMonotonicAt: undefined }),
    'message',
    9_000,
    8_900
  )
  assert.equal(revived?.startedAt, 9_000)
  assert.equal(revived?.startedMonotonicAt, 8_900)
})

test('only live activity is read as proof the run goes on', () => {
  const types: Array<[Parameters<typeof liveRunActivityOf>[0], LiveRunActivity | null]> = [
    [{ type: 'message_start', message: { role: 'assistant' } } as never, 'message'],
    [{ type: 'message_start', message: { role: 'user' } } as never, null],
    [{ type: 'message_update' } as never, 'message'],
    [{ type: 'message_end', message: { role: 'assistant' } } as never, 'message'],
    [{ type: 'message_end', message: { role: 'user' } } as never, null],
    [{ type: 'tool_execution_start' } as never, 'tool'],
    [{ type: 'tool_execution_update' } as never, 'tool'],
    [{ type: 'tool_execution_end' } as never, 'tool'],
    [{ type: 'compaction_start' } as never, 'compaction'],
    [{ type: 'compaction_end' } as never, null],
    [{ type: 'agent_end' } as never, null],
    [{ type: 'session_info_changed' } as never, null]
  ]
  for (const [event, expected] of types) {
    assert.equal(liveRunActivityOf(event), expected, JSON.stringify(event))
  }
})

test('the store asks the helper before it projects a live event', () => {
  const store = read('src/renderer/src/store/useAppStore.ts')
  assert.match(store, /const lateActivity = liveRunActivityOf\(event\)/)
  assert.match(store, /reviveSettledRun\(state\.run, lateActivity, Date\.now\(\), monotonicNow\(\)\)/)
  assert.match(store, /revived \? \{ run: revived, isStreaming: true, notice: undefined \} : \{\}/)
})

function read(relative: string): string {
  return readFileSync(path.resolve(process.cwd(), relative), 'utf8')
}
