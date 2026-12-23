import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ThreadItem, ToolItem } from '../src/renderer/src/lib/thread'
import {
  assignmentDisplayStatus,
  assignmentsByWorker,
  countAssignments,
  displayStatusOf,
  filterAssignments,
  filterWorkers,
  parseSwarmSnapshots,
  swarmAssignments,
  swarmElapsedMs,
  swarmFeed,
  swarmLanes,
  swarmPreview,
  swarmRetired,
  swarmRosterLine,
  swarmSignalOf,
  swarmSituation,
  swarmSpawnPending,
  swarmTeamSignal,
  rosterForPage,
  swarmStartedAt,
  type SwarmWorkerState
} from '../src/renderer/src/lib/swarm'

/**
 * The Swarm page's projections.
 *
 * The page must tell three different stories from one roster: who is working
 * right now, what each worker was handed over the session, and what happened
 * after a turn when nothing is live any more. These helpers are that reading,
 * kept out of the component so the readings can be asserted.
 */

function swarmTool(id: string, toolName: 'swarm_task' | 'swarm_message', args: Record<string, unknown>, overrides: Partial<ToolItem> = {}): ToolItem {
  return {
    id,
    kind: 'tool',
    toolCallId: id,
    toolName,
    args,
    status: 'ok',
    timestamp: 1,
    order: 1,
    finishedAt: 200,
    ...overrides
  }
}

const items: ThreadItem[] = [
  swarmTool('a', 'swarm_task', { name: 'math-reason', task: 'expand the math direction' }, { startedAt: 100, finishedAt: 200 }),
  swarmTool('b', 'swarm_task', { name: 'code', task: 'add boundary cases', wait: false }, { startedAt: 300, finishedAt: 400 }),
  swarmTool('c', 'swarm_message', { name: 'code', message: 'ping about the report' }, { startedAt: 500, finishedAt: 600 })
]

function worker(overrides: Partial<SwarmWorkerState>): SwarmWorkerState {
  return { name: 'w', status: 'idle', ...overrides }
}

test('a replayed roster says "previously active", a live queued one says "queued"', () => {
  assert.equal(displayStatusOf(worker({ status: 'working' }), true), 'working')
  // The same record after the turn: the process is gone, it did work.
  assert.equal(displayStatusOf(worker({ status: 'working' }), false), 'history')
  assert.equal(displayStatusOf(worker({ status: 'idle', queued: 2 }), true), 'queued')
  // A queued count in a replayed roster is history too: there is no live queue.
  assert.equal(displayStatusOf(worker({ status: 'idle', queued: 2 }), false), 'history')
  assert.equal(displayStatusOf(worker({ status: 'failed' }), true), 'failed')
})

test('dispatch history is projected newest first, one entry per hand-over', () => {
  const assignments = swarmAssignments(items)
  assert.deepEqual(assignments.map((assignment) => assignment.id), ['c:0', 'b:0', 'a:0'])
  assert.equal(assignments[0]?.worker, 'code')
  assert.equal(assignments[0]?.task, 'ping about the report')
  // wait:false answers "dispatched", not "completed".
  assert.equal(assignments[1]?.status, 'dispatched')
  assert.equal(assignments[2]?.status, 'completed')
})

test('assignments group into per-worker lanes in the order the work happened', () => {
  const lanes = assignmentsByWorker(swarmAssignments(items))
  assert.deepEqual([...lanes.keys()], ['math-reason', 'code'])
  assert.deepEqual(lanes.get('code')?.map((assignment) => assignment.id), ['b:0', 'c:0'])
  assert.deepEqual(lanes.get('math-reason')?.map((assignment) => assignment.id), ['a:0'])
})

test('counts and filters separate work in flight from finished work', () => {
  const assignments = swarmAssignments(items)
  // A wait:false hand-over was taken by a worker: it is in flight, not queued.
  assert.deepEqual(countAssignments(assignments), { total: 3, active: 1, queued: 0, completed: 2, failed: 0 })
  assert.deepEqual(filterAssignments(assignments, 'done').map((entry) => entry.id), ['c:0', 'a:0'])
  assert.deepEqual(filterAssignments(assignments, 'active').map((entry) => entry.id), ['b:0'])
  assert.deepEqual(filterAssignments(assignments, 'failed'), [])
  // A closed session is a snapshot: nothing is in flight there.
  assert.equal(countAssignments(assignments, false).active, 0)
  assert.deepEqual(filterAssignments(assignments, 'active', false), [])

  const roster = [worker({ name: 'a', status: 'working' }), worker({ name: 'b', status: 'failed' }), worker({ name: 'c', status: 'stopped' })]
  assert.deepEqual(filterWorkers(roster, true, 'active').map((entry) => entry.name), ['a'])
  assert.deepEqual(filterWorkers(roster, true, 'failed').map((entry) => entry.name), ['b'])
  assert.deepEqual(filterWorkers(roster, true, 'idle').map((entry) => entry.name), ['c'])
  assert.equal(filterWorkers(roster, true, 'all').length, 3)
})

test('the orchestration feed shows live workers first, then the newest hand-overs', () => {
  const workers = [
    worker({ name: 'math-reason', status: 'working', startedAt: 10, task: 'expand math', activity: 'reading tests' }),
    worker({ name: 'code', status: 'idle', startedAt: 20 })
  ]
  const assignments = swarmAssignments(items)
  const feed = swarmFeed(workers, assignments, true, 3)
  assert.equal(feed.length, 3)
  assert.equal(feed[0]?.kind, 'worker')
  assert.equal(feed[0]?.name, 'math-reason')
  assert.equal(feed[0]?.activity, 'reading tests')
  // Then the newest completed hand-over, not the oldest.
  assert.equal(feed[1]?.id, 'assignment:c:0')
  assert.equal(feed[2]?.id, 'assignment:b:0')
})

test('the elapsed reading starts at the earliest worker or hand-over', () => {
  assert.equal(swarmStartedAt([worker({ startedAt: 50 }), worker({ startedAt: 20 })]), 20)
  assert.equal(swarmStartedAt([worker({})]), undefined)
  const assignments = swarmAssignments(items)
  assert.equal(assignments[0]?.at, 600)
})

test('the situation sentence prefers live work, then failures, then a snapshot', () => {
  const summary = { total: 3, working: 2, idle: 0, failed: 1, stopped: 0, tokens: 10 }
  assert.deepEqual(swarmSituation(summary, true, true), { key: '{count} workers are working', count: 2 })
  assert.deepEqual(swarmSituation(summary, true, false), {
    key: 'Swarm Mode is off. {count} workers are still finishing.',
    count: 2
  })
  assert.deepEqual(swarmSituation({ ...summary, working: 0 }, true, true), {
    key: '{count} failed, the team is waiting',
    count: 1
  })
  assert.deepEqual(swarmSituation({ ...summary, working: 0, failed: 0 }, true, true), {
    key: 'The team is idle. More work can be assigned.'
  })
  assert.equal(swarmSituation(summary, false, true).key, 'No live connection. This is the last team snapshot.')
})

test('a roster line shows the live tool, the failure, or the previous task', () => {
  assert.deepEqual(swarmRosterLine(worker({ status: 'working', toolName: 'edit', task: 'retry login' }), true), {
    kind: 'tool',
    tool: 'edit'
  })
  assert.deepEqual(swarmRosterLine(worker({ status: 'failed', errorMessage: 'exit 1', task: 'review' }), true), {
    kind: 'error',
    text: 'exit 1'
  })
  assert.deepEqual(swarmRosterLine(worker({ status: 'idle', task: 'check the lock' }), true), {
    kind: 'last',
    text: 'check the lock'
  })
  assert.equal(swarmRosterLine(worker({ status: 'working', task: 'still going' }), false).kind, 'last')
})

test('hand-overs still name a roster when the saved team is empty', () => {
  const named = rosterForPage([], [], swarmAssignments(items), false)
  assert.deepEqual(named.map((entry) => entry.name), ['math-reason', 'code'])
  assert.deepEqual(rosterForPage([worker({ name: 'live' })], [], [], true).map((entry) => entry.name), ['live'])
  assert.deepEqual(rosterForPage([], [worker({ name: 'saved' })], swarmAssignments(items), false).map((entry) => entry.name), ['saved'])
})

test('an in-flight swarm_spawn is pending until it settles', () => {
  const pending = swarmTool('spawn', 'swarm_task', { name: 'a', task: 't' }, { toolName: 'swarm_spawn', status: 'running' })
  assert.equal(swarmSpawnPending([pending]), true)
  assert.equal(swarmSpawnPending([{ ...pending, status: 'ok' }]), false)
})

test('a preview prefers live activity while working and the report once idle', () => {
  assert.equal(swarmPreview(worker({ status: 'working', progressText: 'running tests', task: 't' })), 'running tests')
  assert.equal(swarmPreview(worker({ status: 'idle', output: 'done, 6/6 passed', task: 't' })), 'done, 6/6 passed')
  assert.equal(swarmPreview(worker({ status: 'failed', errorMessage: 'exit 1', task: 't' })), 'exit 1')
})

function disbandTool(id: string, retired: Record<string, unknown>[], finishedAt: number): ToolItem {
  return {
    id,
    kind: 'tool',
    toolCallId: id,
    toolName: 'swarm_disband',
    args: {},
    status: 'ok',
    timestamp: finishedAt,
    order: 1,
    finishedAt,
    details: { workers: [], retired }
  }
}

test("a disband's retired roster keeps every worker's final reading", () => {
  const items: ThreadItem[] = [
    disbandTool('d1', [{ name: 'math-reason', uid: 'm:1', tokens: 1200, turns: 3, status: 'working', output: 'six questions' }], 100),
    disbandTool('d2', [{ name: 'code', uid: 'c:1', tokens: 800, turns: 2, status: 'idle' }], 200)
  ]
  const retired = swarmRetired(items)
  // A second disband must not erase the first team's spend.
  assert.deepEqual(retired.map((entry) => entry.name), ['math-reason', 'code'])
  assert.ok(retired.every((entry) => entry.status === 'stopped' && entry.retired))
  assert.equal(retired[0]?.tokens, 1200)
  // The newest snapshot of one instance wins; the report stays reachable.
  const newer = swarmRetired([...items, disbandTool('d3', [{ name: 'math-reason', uid: 'm:1', tokens: 1500 }], 300)])
  assert.equal(newer.find((entry) => entry.name === 'math-reason')?.tokens, 1500)
  assert.equal(newer.length, 2)
  assert.equal(swarmRetired([]).length, 0)
})

test('the board keeps one stable lane per worker and appends the retired team', () => {
  const assignments = swarmAssignments(items)
  const live = [worker({ name: 'math-reason', status: 'working', task: 'expand the math direction' }), worker({ name: 'code', status: 'idle' })]
  const retired = [
    worker({ name: 'know-safety', uid: 'k:1', status: 'stopped', retired: true, tokens: 400 }),
    // The live lane owns the name when the instance still matches; an old
    // retired snapshot must not become a second row beside it.
    worker({ name: 'math-reason', uid: 'old:9', status: 'stopped', retired: true })
  ]
  const lanes = swarmLanes(live, assignments, retired)
  assert.deepEqual(lanes.map((lane) => lane.worker.name), ['math-reason', 'code', 'know-safety'])
  assert.equal(lanes[2]?.retired, true)
  assert.equal(lanes[2]?.worker.status, 'stopped')
  // Lanes read oldest → newest, the order the work happened.
  assert.deepEqual(lanes[1]?.assignments.map((assignment) => assignment.id), ['b:0', 'c:0'])
  assert.deepEqual(lanes[0]?.assignments.map((assignment) => assignment.id), ['a:0'])
  // Same uid: no retired copy either.
  const sameUid = swarmLanes([worker({ name: 'live', uid: 'x:1' })], [], [worker({ name: 'live', uid: 'x:1', retired: true })])
  assert.equal(sameUid.length, 1)
})

test('a worker that only exists in the hand-over history still gets a lane', () => {
  const lanes = swarmLanes([], swarmAssignments(items), [])
  assert.deepEqual(lanes.map((lane) => lane.worker.name), ['math-reason', 'code'])
  assert.ok(lanes.every((lane) => lane.retired === false))
})

test('a disbanded team reopened from disk keeps its final reading', () => {
  const retired = [worker({ name: 'code', uid: 'c:1', status: 'stopped', retired: true, tokens: 5000, turns: 4, output: 'the final report' })]
  const named = rosterForPage([], [], swarmAssignments(items), false, retired)
  const code = named.find((entry) => entry.name === 'code')
  // The hand-over history still gets its workers, but the retired one keeps
  // what it earned instead of being re-synthesized as an idle row.
  assert.equal(code?.tokens, 5000)
  assert.equal(code?.status, 'stopped')
  assert.equal(code?.retired, true)
  assert.equal(named.find((entry) => entry.name === 'math-reason')?.status, 'idle')
  const lanes = swarmLanes(named, swarmAssignments(items), retired)
  assert.equal(lanes.find((lane) => lane.worker.name === 'code')?.retired, true)
  assert.equal(lanes.filter((lane) => lane.worker.name === 'code').length, 1)
})

test('a backlog entry no worker claimed does not become a lane', () => {
  const unclaimed: ThreadItem[] = [
    swarmTool('u', 'swarm_task', { wait: false }, {
      result: 'Backlog task 2 did not start. No worker remained available.',
      details: { workers: [], assignments: [{ status: 'aborted', finishedAt: 700 }] }
    })
  ]
  const assignments = swarmAssignments(unclaimed)
  assert.equal(assignments[0]?.worker, '')
  assert.deepEqual(swarmLanes([], assignments, []), [])
  // It is still counted: the header's total must include what was handed over.
  assert.equal(countAssignments(assignments).total, 1)
})

test('the team clock runs to now while work is live and to the last finish otherwise', () => {
  const team = [worker({ startedAt: 100, finishedAt: 900 }), worker({ startedAt: 300, finishedAt: 700 })]
  assert.equal(swarmElapsedMs(team, 1000, false), 800)
  assert.equal(swarmElapsedMs([team[0]!, worker({ startedAt: 300, status: 'working' })], 1000, true), 900)
  assert.equal(swarmElapsedMs([worker({})], 1000, true), undefined)
  // No finish recorded anywhere: nothing to measure, not a zero.
  assert.equal(swarmElapsedMs([worker({ startedAt: 100 })], 1000, false), undefined)
  // A worker snapshot rewrites startedAt on every turn; the hand-over record
  // is the stable anchor, so a follow-up must not reset the team clock.
  const followUp = swarmAssignments(items)
  const resetTeam = [worker({ name: 'math-reason', status: 'working', startedAt: 5000 })]
  assert.equal(swarmElapsedMs(resetTeam, 6000, true, followUp), 6000 - 100)
})

test('the lamp maps each reading to one signal and the team to one verdict', () => {
  assert.equal(swarmSignalOf('working'), 'running')
  assert.equal(swarmSignalOf('starting'), 'running')
  assert.equal(swarmSignalOf('queued'), 'warn')
  assert.equal(swarmSignalOf('failed'), 'error')
  assert.equal(swarmSignalOf('stopped'), 'aborted')
  assert.equal(swarmSignalOf('history'), 'aborted')
  assert.equal(swarmSignalOf('idle'), undefined)
  const idle = { total: 2, working: 0, idle: 2, failed: 0, stopped: 0, tokens: 0 }
  assert.equal(swarmTeamSignal(idle, true), 'ok')
  assert.equal(swarmTeamSignal({ ...idle, working: 1, idle: 1 }, true), 'running')
  assert.equal(swarmTeamSignal({ ...idle, failed: 1 }, true), 'error')
  assert.equal(swarmTeamSignal(idle, false), 'aborted')
})

test('a replayed running hand-over reads as a snapshot', () => {
  assert.equal(assignmentDisplayStatus('running', true), 'running')
  assert.equal(assignmentDisplayStatus('running', false), 'snapshot')
  assert.equal(assignmentDisplayStatus('completed', false), 'completed')
})

test('the live snapshot parses the instance and the usage split the console reads', () => {
  const parsed = parseSwarmSnapshots(JSON.stringify([{
    name: 'math-reason',
    uid: 'm:1',
    thinking: 'high',
    usage: { input: 100, output: 200, cacheRead: 300, cacheWrite: 40, cost: 0.02 },
    tokens: 640,
    status: 'working'
  }]))
  assert.equal(parsed[0]?.uid, 'm:1')
  assert.equal(parsed[0]?.thinking, 'high')
  assert.deepEqual(parsed[0]?.usage, { input: 100, output: 200, cacheRead: 300, cacheWrite: 40, cost: 0.02 })
  // A snapshot written before those fields existed still loads.
  const old = parseSwarmSnapshots(JSON.stringify([{ name: 'old', status: 'idle' }]))
  assert.equal(old[0]?.usage, undefined)
  assert.equal(old[0]?.uid, undefined)
})
