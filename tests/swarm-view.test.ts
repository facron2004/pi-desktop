import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ThreadItem, ToolItem } from '../src/renderer/src/lib/thread'
import { subagentCallOf } from '../src/renderer/src/lib/subagents'
import { subagentUsage } from '../src/renderer/src/lib/subagent-usage'
import {
  assignmentDisplayStatus,
  assignmentMatchesQuery,
  assignmentsByWorker,
  countAssignments,
  displayStatusOf,
  filterAssignments,
  filterWorkers,
  isWorkerFailed,
  laneMatchesQuery,
  parseSwarmSnapshots,
  parseSwarmStatus,
  projectSwarmAssignments,
  swarmAssignments,
  swarmBacklog,
  swarmElapsedBounds,
  swarmElapsedMs,
  swarmFeed,
  swarmLanes,
  swarmPreview,
  swarmRetired,
  swarmRosterLine,
  swarmSignalOf,
  swarmSituation,
  swarmSpawnPending,
  swarmTeam,
  swarmTeamSignal,
  swarmTotals,
  swarmWorkerHistory,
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

test('live status parsing preserves indentation, object envelopes, and optional telemetry', () => {
  const indented = '```python\ndef run():\n    return 42\n```'
  const status = parseSwarmStatus(JSON.stringify({
    team: {
      mode: 'git',
      base: '11111111aaaaaaaa',
      targetLabel: 'main',
      orchestratorHead: '22222222bbbbbbbb',
      integratedHead: '22222222bbbbbbbb',
      unmergedCount: 1,
      conflictCount: 1
    },
    workers: [{
      name: 'builder',
      uid: 'b:1',
      status: 'working',
      waitingApproval: true,
      pendingApprovalTool: 'bash',
      lastActivityAt: 9_000,
      contextTokens: 18_500,
      output: indented,
      worktree: 'C:/My  Project/.pi-swarm/builder',
      diffStat: { files: 3, insertions: 42, deletions: 7 },
      unmerged: true,
      conflict: true,
      readOnly: true,
      ownedPaths: ['src/lib/swarm.ts'],
      blockedBy: ['schema-ready'],
      filesChanged: ['src/lib/swarm.ts', 'tests/swarm-view.test.ts'],
      recentTools: [{ name: 'edit', summary: 'src/lib/swarm.ts', status: 'ok', at: 8_900 }]
    }]
  }))
  assert.equal(status.team?.mode, 'git')
  assert.equal(status.team?.targetLabel, 'main')
  assert.equal(status.team?.orchestratorHead, '22222222bbbbbbbb')
  assert.equal(status.team?.conflictCount, 1)
  const builder = status.workers[0]!
  assert.equal(builder.output, indented)
  assert.equal(builder.worktree, 'C:/My  Project/.pi-swarm/builder')
  assert.equal(builder.waitingApproval, true)
  assert.equal(builder.pendingApprovalTool, 'bash')
  assert.equal(builder.contextTokens, 18_500)
  assert.deepEqual(builder.diffStat, { files: 3, insertions: 42, deletions: 7 })
  assert.equal(builder.unmerged, true)
  assert.equal(builder.conflict, true)
  assert.equal(builder.readOnly, true)
  assert.deepEqual(builder.ownedPaths, ['src/lib/swarm.ts'])
  assert.deepEqual(builder.blockedBy, ['schema-ready'])
  assert.deepEqual(builder.filesChanged, ['src/lib/swarm.ts', 'tests/swarm-view.test.ts'])
  assert.equal(builder.recentTools?.[0]?.name, 'edit')
  // Approval-blocked workers surface as their own status & warn lamp.
  assert.equal(displayStatusOf(builder, true), 'approval')
  assert.equal(swarmSignalOf('approval'), 'warn')
  assert.deepEqual(swarmRosterLine(builder, true), { kind: 'approval', tool: 'bash' })
  assert.equal(filterWorkers([builder], true, 'active').length, 1)
  // swarmTeam prefers live status team over older tool history.
  const toolTeam = swarmTool('t-team', 'swarm_task', { name: 'builder', task: 'work' }, {
    details: { team: { mode: 'folder' } }
  })
  assert.equal(swarmTeam([toolTeam])?.mode, 'folder')
  assert.equal(swarmTeam([toolTeam], JSON.stringify({ team: { mode: 'git', targetLabel: 'main' }, workers: [] }))?.mode, 'git')
})

test('wait:false dispatches settle cleanly on swarm_collect (turnId and legacy fallback)', () => {
  const dispatchWithTurnId = swarmTool('d-1', 'swarm_task', { name: 'code', task: 'write parser', wait: false }, {
    startedAt: 100,
    finishedAt: 110,
    result: 'Dispatched to "code". Use swarm_collect when you need the report.',
    details: { turnId: 'swarm-code-1', workers: [{ name: 'code', status: 'working', task: 'write parser' }] }
  })
  const collectSettled: ToolItem = {
    id: 'c-1',
    kind: 'tool',
    toolCallId: 'c-1',
    toolName: 'swarm_collect',
    args: { names: ['code'] },
    status: 'ok',
    timestamp: 400,
    order: 2,
    finishedAt: 400,
    result: '[code] idle\n\nParser complete and verified.',
    details: {
      workers: [{ name: 'code', status: 'idle', finishedAt: 395, output: 'Parser complete and verified.' }],
      settled: [{ turnId: 'swarm-code-1', name: 'code', status: 'completed', finishedAt: 395, output: 'Parser complete and verified.' }]
    }
  }
  const settled = swarmAssignments([dispatchWithTurnId, collectSettled])
  assert.equal(settled[0]?.status, 'completed')
  assert.equal(settled[0]?.at, 395)
  assert.equal(settled[0]?.result.output, 'Parser complete and verified.')
  assert.deepEqual(countAssignments(settled, true), { total: 1, active: 0, queued: 0, completed: 1, failed: 0 })

  // Legacy swarm_collect without details.settled still reconciles via worker snapshot.
  const legacyDispatch = swarmTool('d-2', 'swarm_task', { name: 'qa', task: 'run suite', wait: false }, {
    startedAt: 100,
    finishedAt: 105,
    result: 'Dispatched to "qa".'
  })
  const legacyCollect: ToolItem = {
    id: 'c-2',
    kind: 'tool',
    toolCallId: 'c-2',
    toolName: 'swarm_collect',
    args: {},
    status: 'error',
    timestamp: 500,
    order: 2,
    finishedAt: 500,
    result: '[qa] failed\n\n2 tests failed',
    details: {
      workers: [{ name: 'qa', status: 'failed', finishedAt: 490, errorMessage: '2 tests failed' }]
    }
  }
  const legacySettled = swarmAssignments([legacyDispatch, legacyCollect])
  assert.equal(legacySettled[0]?.status, 'failed')
  assert.equal(legacySettled[0]?.result.errorMessage, '2 tests failed')
})

test('projectSwarmAssignments overlays live streaming state and settles finished wait:false dispatches', () => {
  const runningCall = swarmTool('run-1', 'swarm_task', { name: 'alpha', task: 'implement feature' }, {
    status: 'running',
    startedAt: 100,
    finishedAt: undefined,
    details: { workers: [{ name: 'alpha', status: 'working', task: 'implement feature', activity: 'Starting' }] }
  })
  const bgCall = swarmTool('bg-1', 'swarm_task', { name: 'beta', task: 'audit docs', wait: false }, {
    startedAt: 100,
    finishedAt: 105,
    result: 'Dispatched to "beta".'
  })
  const base = swarmAssignments([runningCall, bgCall])
  const liveWorkers = [
    worker({
      name: 'alpha',
      status: 'working',
      task: 'implement feature',
      progressText: 'Editing src/app.ts\n    const ok = true',
      toolName: 'edit',
      activity: 'Running a tool',
      model: 'anthropic/claude-sonnet'
    }),
    worker({
      name: 'beta',
      status: 'idle',
      task: 'audit docs',
      finishedAt: 350,
      output: 'Docs look clean.'
    })
  ]
  const projected = projectSwarmAssignments(base, liveWorkers, true)
  const alphaTurn = projected.find((entry) => entry.worker === 'alpha')!
  const betaTurn = projected.find((entry) => entry.worker === 'beta')!
  assert.equal(alphaTurn.status, 'running')
  assert.equal(alphaTurn.result.progressText, 'Editing src/app.ts\n    const ok = true')
  assert.equal(alphaTurn.result.toolName, 'edit')
  assert.equal(alphaTurn.model, 'anthropic/claude-sonnet')
  assert.equal(betaTurn.status, 'completed')
  assert.equal(betaTurn.result.output, 'Docs look clean.')
  assert.deepEqual(countAssignments(projected, true), { total: 2, active: 1, queued: 0, completed: 1, failed: 0 })
})

test('groupSize > 1 backlog tasks still match their joined worker snapshot', () => {
  const grouped = swarmTool('grp-1', 'swarm_task', {
    tasks: [{ name: 'w1', task: 'lead check' }],
    backlog: ['check file A', 'check file B'],
    groupSize: 2
  }, {
    status: 'running',
    details: {
      workers: [{
        name: 'w1',
        status: 'working',
        model: 'openai/gpt-5',
        task: 'check file A · check file B',
        progressText: 'Scanning A and B',
        toolName: 'read'
      }],
      assignments: [
        { name: 'w1', status: 'completed', startedAt: 10, finishedAt: 20 },
        { name: 'w1', status: 'running', startedAt: 25 },
        { name: 'w1', status: 'running', startedAt: 25 }
      ]
    }
  })
  const parsed = subagentCallOf(grouped)
  assert.equal(parsed.tasks[1]?.model, 'openai/gpt-5')
  assert.equal(parsed.tasks[1]?.progressText, 'Scanning A and B')
  assert.equal(parsed.tasks[2]?.toolName, 'read')
})

test('failed workers retired by disband preserve failure visibility without erasing errorMessage', () => {
  const disband = disbandTool('d-fail', [
    { name: 'broken', uid: 'brk:1', status: 'failed', errorMessage: 'Merge conflict in src/app.ts', tokens: 900 },
    { name: 'healthy', uid: 'hlth:1', status: 'idle', tokens: 600 }
  ], 400)
  const retired = swarmRetired([disband])
  const broken = retired.find((entry) => entry.name === 'broken')!
  const healthy = retired.find((entry) => entry.name === 'healthy')!
  assert.equal(broken.status, 'stopped')
  assert.equal(broken.retired, true)
  assert.equal(broken.lastStatus, 'failed')
  assert.equal(healthy.lastStatus, undefined)
  assert.equal(isWorkerFailed(broken, false), true)
  assert.equal(isWorkerFailed(healthy, false), false)
  assert.deepEqual(filterWorkers(retired, false, 'failed').map((entry) => entry.name), ['broken'])
  assert.deepEqual(filterWorkers(retired, false, 'idle').map((entry) => entry.name), ['healthy'])
  assert.deepEqual(swarmRosterLine(broken, false), { kind: 'error', text: 'Merge conflict in src/app.ts' })
  // Reopening from disk preserves lastStatus through rosterForPage & swarmLanes.
  const reopened = rosterForPage([], [], [
    ...swarmAssignments([swarmTool('t-brk', 'swarm_task', { name: 'broken', task: 'fix bug' })])
  ], false, retired)
  assert.equal(reopened[0]?.lastStatus, 'failed')
  const lanes = swarmLanes([], [], retired)
  assert.equal(lanes.find((lane) => lane.worker.name === 'broken')?.worker.lastStatus, 'failed')
})

test('shared backlog entries surface in swarmBacklog without creating phantom lanes', () => {
  const batch = swarmTool('bl-1', 'swarm_task', {
    tasks: [{ name: 'w1', task: 'first job' }],
    backlog: ['queued job 1', 'queued job 2']
  }, {
    status: 'running',
    details: {
      workers: [{ name: 'w1', status: 'working', task: 'first job' }],
      assignments: [
        { name: 'w1', status: 'running', startedAt: 10 },
        { status: 'queued' },
        { status: 'queued' }
      ]
    }
  })
  const assignments = swarmAssignments([batch])
  const backlog = swarmBacklog(assignments)
  assert.deepEqual(backlog.map((entry) => entry.task), ['queued job 1', 'queued job 2'])
  assert.equal(swarmLanes([], assignments, []).map((lane) => lane.worker.name).length, 1)
  assert.equal(assignmentMatchesQuery(backlog[0]!, 'job 1'), true)
  assert.equal(assignmentMatchesQuery(backlog[0]!, 'job 2'), false)
})

test('swarmTotals aligns with subagentUsage by uid and accumulates team cost', () => {
  const firstRun = disbandTool('d-old', [{
    name: 'worker-a',
    uid: 'a:1',
    status: 'idle',
    tokens: 1000,
    usage: { input: 600, output: 400, cacheRead: 0, cacheWrite: 0, cost: 0.05 },
    cost: 0.05
  }], 100)
  const respawned = swarmTool('t-new', 'swarm_task', { name: 'worker-a', task: 'second team' }, {
    details: {
      workers: [{
        name: 'worker-a',
        uid: 'a:2',
        status: 'idle',
        tokens: 2500,
        usage: { input: 1500, output: 500, cacheRead: 500, cacheWrite: 0, cost: 0.12 },
        cost: 0.12
      }]
    }
  })
  const thread = [firstRun, respawned]
  const totals = swarmTotals(thread, [], false)
  const usage = subagentUsage(thread)
  assert.equal(totals.tokens, usage.tokens)
  assert.equal(totals.tokens, 3500)
  assert.ok(Math.abs(totals.cost - 0.17) < 1e-9)
  // Live newer reading for uid a:2 upgrades the total without double-counting.
  const liveTotals = swarmTotals(thread, [
    worker({ name: 'worker-a', uid: 'a:2', tokens: 3000, cost: 0.15 })
  ], true)
  assert.equal(liveTotals.tokens, 4000)
  assert.ok(Math.abs(liveTotals.cost - 0.20) < 1e-9)
})

test('laneMatchesQuery filters by worker metadata, git branch, changed files, and assignment tasks', () => {
  const lanes = swarmLanes(
    [
      worker({
        name: 'git-author',
        role: 'worktree orchestration',
        branch: 'swarm/abc/w1-git-author',
        filesChanged: ['src/main/pi/swarm-git.ts']
      }),
      worker({
        name: 'ui-author',
        role: 'console panel',
        errorMessage: 'contrast failure'
      })
    ],
    swarmAssignments([
      swarmTool('q1', 'swarm_task', { name: 'ui-author', task: 'add search filter' })
    ])
  )
  assert.equal(laneMatchesQuery(lanes[0]!, 'swarm-git.ts'), true)
  assert.equal(laneMatchesQuery(lanes[0]!, 'worktree'), true)
  assert.equal(laneMatchesQuery(lanes[0]!, 'contrast'), false)
  assert.equal(laneMatchesQuery(lanes[1]!, 'search filter'), true)
  assert.equal(laneMatchesQuery(lanes[1]!, 'contrast'), true)
  assert.equal(laneMatchesQuery(lanes[1]!, ''), true)
})

test('swarmElapsedBounds isolates ticking status for leaf clocks', () => {
  const activeBounds = swarmElapsedBounds([worker({ startedAt: 100, status: 'working' })], true)
  assert.deepEqual(activeBounds, { start: 100, ticking: true })
  const closedBounds = swarmElapsedBounds([worker({ startedAt: 100, finishedAt: 450, status: 'idle' })], false)
  assert.deepEqual(closedBounds, { start: 100, end: 450, ticking: false })
})

test('applyCollectSettlement clears stale dispatch output on failed/aborted turns and settles multi-queued wait:false turns by turnId', () => {
  const d1 = swarmTool('t-q1', 'swarm_task', { name: 'alpha', task: 'first queued job', wait: false }, {
    status: 'ok',
    result: 'Dispatched to "alpha". Use swarm_collect when you need the report.',
    timestamp: 10,
    finishedAt: 12,
    details: { turnId: 'swarm-alpha-1', workers: [{ name: 'alpha', status: 'working', task: 'first queued job' }] }
  })
  const d2 = swarmTool('t-q2', 'swarm_task', { name: 'alpha', task: 'second queued job', wait: false }, {
    status: 'ok',
    result: 'Dispatched to "alpha". Use swarm_collect when you need the report.',
    timestamp: 20,
    finishedAt: 22,
    details: { turnId: 'swarm-alpha-2', workers: [{ name: 'alpha', status: 'working', task: 'first queued job', queued: 1 }] }
  })
  const collect = swarmTool('c-q', 'swarm_collect', { names: ['alpha'] }, {
    status: 'error',
    result: '[alpha] failed\n\ncompile error',
    timestamp: 50,
    finishedAt: 60,
    details: {
      settled: [
        { turnId: 'swarm-alpha-1', name: 'alpha', status: 'completed', finishedAt: 35, output: 'First job done' },
        { turnId: 'swarm-alpha-2', name: 'alpha', status: 'failed', finishedAt: 60, errorMessage: 'compile error' }
      ],
      workers: [{ name: 'alpha', status: 'failed', errorMessage: 'compile error', finishedAt: 60 }]
    }
  })

  const settled = swarmAssignments([d1, d2, collect])
  const first = settled.find((entry) => entry.turnId === 'swarm-alpha-1')!
  const second = settled.find((entry) => entry.turnId === 'swarm-alpha-2')!
  assert.equal(first.status, 'completed')
  assert.equal(first.result.output, 'First job done')
  assert.equal(second.status, 'failed')
  assert.equal(second.result.output, undefined, 'failed wait:false settlement must clear the stale dispatch stub')
  assert.equal(second.result.errorMessage, 'compile error')

  // Unrelated turnId in settled[] must never hijack another dispatched turn with a different turnId.
  const d3 = swarmTool('t-q3', 'swarm_task', { name: 'beta', task: 'still running', wait: false }, {
    status: 'ok',
    result: 'Dispatched to "beta". Use swarm_collect when you need the report.',
    timestamp: 70,
    finishedAt: 72,
    details: { turnId: 'swarm-beta-3', workers: [{ name: 'beta', status: 'working', task: 'still running' }] }
  })
  const mismatchCollect = swarmTool('c-m', 'swarm_collect', { names: ['beta'] }, {
    status: 'ok',
    result: '[beta] idle\n\nold turn',
    timestamp: 80,
    finishedAt: 82,
    details: {
      settled: [{ turnId: 'swarm-beta-old', name: 'beta', status: 'completed', finishedAt: 65, output: 'old' }]
    }
  })
  const afterMismatch = swarmAssignments([d3, mismatchCollect])
  assert.equal(afterMismatch[0]?.status, 'dispatched')
})

test('timed-out swarm_collect with empty settled[] never falls through to legacy settlement and legacy fallback respects singular args.name', () => {
  const dAlpha = swarmTool('d-a', 'swarm_task', { name: 'alpha', task: 'alpha task', wait: false }, {
    startedAt: 10,
    finishedAt: 12,
    details: { turnId: 'turn-a-1', workers: [{ name: 'alpha', status: 'working', task: 'alpha task' }] }
  })
  const dBeta = swarmTool('d-b', 'swarm_task', { name: 'beta', task: 'beta task', wait: false }, {
    startedAt: 15,
    finishedAt: 17,
    details: { turnId: 'turn-b-1', workers: [{ name: 'beta', status: 'working', task: 'beta task' }] }
  })
  const timedOutCollect = swarmTool('c-timeout', 'swarm_collect', { name: 'beta', timeoutMs: 1000 }, {
    status: 'ok',
    timestamp: 100,
    finishedAt: 100,
    result: 'No worker settled within 1000 ms.',
    details: {
      settled: [],
      pending: ['beta'],
      workers: [
        { name: 'alpha', status: 'idle', finishedAt: 90, output: 'Alpha finished' },
        { name: 'beta', status: 'working', task: 'beta task' }
      ]
    }
  })

  const afterTimeout = swarmAssignments([dAlpha, dBeta, timedOutCollect])
  assert.equal(afterTimeout.find((entry) => entry.worker === 'alpha')?.status, 'dispatched')
  assert.equal(afterTimeout.find((entry) => entry.worker === 'beta')?.status, 'dispatched')

  // Legacy swarm_collect (no `details.settled`) with singular `args.name` must only settle that named worker.
  const legacySingle = swarmTool('c-legacy-one', 'swarm_collect', { name: 'beta' }, {
    status: 'ok',
    timestamp: 150,
    finishedAt: 150,
    result: '[beta] idle\n\nBeta done',
    details: {
      workers: [
        { name: 'alpha', status: 'idle', finishedAt: 90, output: 'Alpha finished' },
        { name: 'beta', status: 'idle', finishedAt: 145, output: 'Beta done' }
      ]
    }
  })
  const afterLegacySingle = swarmAssignments([dAlpha, dBeta, legacySingle])
  assert.equal(afterLegacySingle.find((entry) => entry.worker === 'alpha')?.status, 'dispatched')
  assert.equal(afterLegacySingle.find((entry) => entry.worker === 'beta')?.status, 'completed')
  assert.equal(afterLegacySingle.find((entry) => entry.worker === 'beta')?.result.output, 'Beta done')
})

test('wait:false dispatches clear finishedAt while dispatched or promoted to running so elapsed clocks tick', () => {
  const dispatch = swarmTool('d-tick', 'swarm_task', { name: 'alpha', task: 'long build', wait: false }, {
    status: 'ok',
    startedAt: 1000,
    finishedAt: 1005,
    result: 'Dispatched to "alpha".'
  })
  const parsed = subagentCallOf(dispatch)
  assert.equal(parsed.tasks[0]?.status, 'dispatched')
  assert.equal(parsed.tasks[0]?.startedAt, 1000)
  assert.equal(parsed.tasks[0]?.finishedAt, undefined)

  const base = swarmAssignments([dispatch])
  const projected = projectSwarmAssignments(
    base,
    [worker({ name: 'alpha', status: 'working', task: 'long build', progressText: 'Building…', toolName: 'bash' })],
    true
  )
  assert.equal(projected[0]?.status, 'running')
  assert.equal(projected[0]?.result.finishedAt, undefined)
  assert.equal(projected[0]?.result.progressText, 'Building…')
})

test('projectSwarmAssignments overlays live state onto every sibling in a groupSize > 1 turn', () => {
  const batch = swarmTool('grp-live', 'swarm_task', {
    tasks: [{ name: 'w1', task: 'seed' }],
    backlog: ['audit A', 'audit B'],
    groupSize: 2
  }, {
    status: 'running',
    details: {
      assignments: [
        { name: 'w1', status: 'completed', startedAt: 10, finishedAt: 20 },
        { name: 'w1', status: 'running', startedAt: 25 },
        { name: 'w1', status: 'running', startedAt: 25 }
      ]
    }
  })
  const base = swarmAssignments([batch])
  const projected = projectSwarmAssignments(
    base,
    [worker({
      name: 'w1',
      status: 'working',
      task: 'audit A · audit B',
      waitingApproval: true,
      pendingApprovalTool: 'bash',
      progressText: 'Checking A and B'
    })],
    true
  )
  const taskA = projected.find((entry) => entry.task === 'audit A')!
  const taskB = projected.find((entry) => entry.task === 'audit B')!
  assert.equal(taskA.result.activity, 'Waiting for approval')
  assert.equal(taskA.result.toolName, 'bash')
  assert.equal(taskA.result.progressText, 'Checking A and B')
  assert.equal(taskB.result.activity, 'Waiting for approval')
  assert.equal(taskB.result.toolName, 'bash')
  assert.equal(taskB.result.progressText, 'Checking A and B')
})

test('live worker disbanded via /desktop-swarm-disband keeps retired snapshot and failure metrics instead of becoming an idle ghost lane', () => {
  const failedTurn = swarmTool('t-alpha', 'swarm_task', { name: 'alpha', task: 'patch router' }, {
    status: 'error',
    timestamp: 100,
    finishedAt: 200,
    result: 'Typecheck failed',
    details: {
      workers: [{
        name: 'alpha',
        uid: 'a:1',
        status: 'failed',
        errorMessage: 'Typecheck failed',
        tokens: 4200,
        cost: 0.08,
        branch: 'swarm/abc/alpha',
        commit: 'deadbeef1234',
        output: 'Partial report'
      }]
    }
  })
  const laterSibling = swarmTool('t-beta', 'swarm_task', { name: 'beta', task: 'run tests' }, {
    status: 'ok',
    timestamp: 300,
    finishedAt: 400,
    details: {
      // alpha is no longer in this later tool's roster after UI /desktop-swarm-disband.
      workers: [{ name: 'beta', uid: 'b:1', status: 'idle', tokens: 1200 }]
    }
  })
  const thread = [failedTurn, laterSibling]
  const historyWorkers = swarmWorkerHistory(thread)
  const assignments = swarmAssignments(thread)
  const liveWorkers = [worker({ name: 'beta', uid: 'b:1', status: 'idle', tokens: 1200 })]

  const lanes = swarmLanes(liveWorkers, assignments, [], { live: true, historyWorkers })
  const alphaLane = lanes.find((lane) => lane.key === 'alpha')!
  assert.equal(alphaLane.retired, true)
  assert.equal(alphaLane.worker.status, 'stopped')
  assert.equal(alphaLane.worker.retired, true)
  assert.equal(alphaLane.worker.lastStatus, 'failed')
  assert.equal(alphaLane.worker.errorMessage, 'Typecheck failed')
  assert.equal(alphaLane.worker.tokens, 4200)
  assert.equal(alphaLane.worker.cost, 0.08)
  assert.equal(alphaLane.worker.branch, 'swarm/abc/alpha')
  assert.equal(alphaLane.worker.commit, 'deadbeef1234')
  assert.equal(isWorkerFailed(alphaLane.worker, true), true)
})

test('normalizeWorker rejects negative tokens and cost to stay aligned with subagentUsage', () => {
  const parsed = parseSwarmStatus(JSON.stringify({
    workers: [{
      name: 'malformed',
      tokens: -50,
      cost: -2,
      usage: { input: -10, output: 20, cost: -1 }
    }]
  }))
  assert.equal(parsed.workers[0]?.tokens, undefined)
  assert.equal(parsed.workers[0]?.cost, undefined)
  assert.deepEqual(parsed.workers[0]?.usage, {
    input: undefined,
    output: 20,
    cacheRead: undefined,
    cacheWrite: undefined,
    cost: undefined
  })
})
