import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { ScheduledTask, Workspace } from '@shared/types'
import { ScheduledTaskService } from '../src/main/scheduled-tasks'
import {
  ScheduledTaskBridgeServer,
  buildScheduledTaskInput,
  parseScheduledTaskSchedule,
  resolveScheduledTaskWorkspace,
  scheduledTaskMessage
} from '../src/main/scheduled-tasks-bridge'
import type { SettingsStore } from '../src/main/settings'
import type { SessionSupervisor } from '../src/main/pi/supervisor'

class FakeSupervisor extends EventEmitter {
  async ensure(): Promise<{ ok: boolean }> {
    return { ok: true }
  }

  async request<T>(): Promise<T> {
    return {} as T
  }

  sessionInfo(): { cwd: string; externalContext: boolean; running: boolean } {
    return { cwd: '', externalContext: false, running: false }
  }
}

interface Fixture {
  userData: string
  first: Workspace
  second: Workspace
  settings: SettingsStore
  service: ScheduledTaskService
  bridge: ScheduledTaskBridgeServer
  endpoint: { url: string; token: string }
  created: ScheduledTask[]
}

async function fixture(): Promise<Fixture> {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-scheduled-bridge-'))
  const firstPath = path.join(userData, 'alpha')
  const secondPath = path.join(userData, 'beta')
  mkdirSync(firstPath)
  mkdirSync(secondPath)
  const first: Workspace = { id: 'alpha', path: firstPath, name: 'Alpha' }
  const second: Workspace = { id: 'beta', path: secondPath, name: 'Second project' }
  const settings = {
    get: () => ({ workspaces: [first, second] })
  } as unknown as SettingsStore
  const service = new ScheduledTaskService({
    userData,
    settings,
    supervisor: new FakeSupervisor() as unknown as SessionSupervisor,
    customInstructions: () => undefined
  })
  const created: ScheduledTask[] = []
  service.on('changed', (tasks: ScheduledTask[]) => created.splice(0, created.length, ...tasks))
  const bridge = new ScheduledTaskBridgeServer({ service, settings })
  const endpoint = await bridge.start()
  return { userData, first, second, settings, service, bridge, endpoint, created }
}

async function dispose(f: Fixture): Promise<void> {
  await f.bridge.dispose()
  f.service.dispose()
  rmSync(f.userData, { recursive: true, force: true })
}

async function post(
  f: Fixture,
  body: Record<string, unknown>,
  token = f.endpoint.token
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const response = await fetch(`${f.endpoint.url}/v1/schedule`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(body)
  })
  return { status: response.status, payload: (await response.json()) as Record<string, unknown> }
}

test('the bridge files a task under the project the conversation runs in', async () => {
  const f = await fixture()
  try {
    const response = await post(f, {
      cwd: f.first.path,
      title: 'Morning report',
      prompt: 'Summarize yesterday and send the note.',
      kind: 'daily',
      time: '9:30'
    })
    assert.equal(response.status, 200)
    assert.equal(response.payload.error, undefined)
    const task = response.payload.task as ScheduledTask
    assert.equal(task.title, 'Morning report')
    assert.equal(task.workspaceId, 'alpha')
    assert.deepEqual(task.schedule, { kind: 'daily', time: '09:30' })
    assert.equal(typeof task.nextRunAt, 'number')
    assert.equal(response.payload.workspaceName, 'Alpha')
    assert.match(String(response.payload.message), /Created the scheduled task "Morning report"/)
    assert.match(String(response.payload.message), /Project: Alpha/)
    assert.deepEqual(f.service.list().map((entry) => entry.id), [task.id])
    assert.deepEqual(f.created.map((entry) => entry.id), [task.id])
  } finally {
    await dispose(f)
  }
})

test('a project named by the model wins over the conversation folder', async () => {
  const f = await fixture()
  try {
    const response = await post(f, {
      cwd: f.first.path,
      project: 'second PROJECT',
      title: 'Beta sweep',
      prompt: 'Check the beta folder.',
      kind: 'weekly',
      weekday: 'Monday',
      time: '07:05'
    })
    assert.equal(response.status, 200)
    const task = response.payload.task as ScheduledTask
    assert.equal(task.workspaceId, 'beta')
    assert.deepEqual(task.schedule, { kind: 'weekly', weekday: 1, time: '07:05' })
  } finally {
    await dispose(f)
  }
})

test('a projectless conversation is told which projects it may choose', async () => {
  const f = await fixture()
  try {
    const response = await post(f, {
      cwd: f.userData,
      title: 'Where',
      prompt: 'Do it.',
      kind: 'daily',
      time: '08:00'
    })
    assert.equal(response.status, 200)
    const error = String(response.payload.error)
    assert.match(error, /not inside a registered project/)
    assert.match(error, /"Alpha"/)
    assert.match(error, /"Second project"/)
    assert.equal(f.service.list().length, 0)
  } finally {
    await dispose(f)
  }
})

test('an invalid schedule comes back to the model instead of becoming a task', async () => {
  const f = await fixture()
  try {
    const past = await post(f, {
      cwd: f.first.path,
      title: 'Too late',
      prompt: 'Do it.',
      kind: 'once',
      at: '2001-01-01T09:00'
    })
    assert.equal(past.status, 200)
    assert.match(String(past.payload.error), /future date and time/)

    const badTime = await post(f, {
      cwd: f.first.path,
      title: 'Bad time',
      prompt: 'Do it.',
      kind: 'daily',
      time: '25:00'
    })
    assert.match(String(badTime.payload.error), /HH:MM/)
    assert.equal(f.service.list().length, 0)
  } finally {
    await dispose(f)
  }
})

test('the bridge refuses a request without its bearer token', async () => {
  const f = await fixture()
  try {
    const response = await post(
      f,
      { cwd: f.first.path, title: 'No token', prompt: 'Do it.', kind: 'daily', time: '09:00' },
      ''
    )
    assert.equal(response.status, 401)
    assert.equal(f.service.list().length, 0)
  } finally {
    await dispose(f)
  }
})

test('the request builder carries the model, effort and conversation mode through', () => {
  const workspace: Workspace = { id: 'alpha', path: 'E:/alpha', name: 'Alpha' }
  const input = buildScheduledTaskInput(
    {
      title: 'Weekly review',
      prompt: 'Review the week.',
      kind: 'weekly',
      weekday: 5,
      time: '18:00',
      model: 'magpie/provider-model',
      thinkingLevel: 'high',
      sessionMode: 'reuse'
    },
    workspace
  )
  assert.equal(input.workspaceId, 'alpha')
  assert.equal(input.model, 'magpie/provider-model')
  assert.equal(input.thinkingLevel, 'high')
  assert.equal(input.sessionMode, 'reuse')
  assert.deepEqual(input.schedule, { kind: 'weekly', weekday: 5, time: '18:00' })
  assert.throws(
    () => parseScheduledTaskSchedule({ kind: 'weekly', weekday: 'Funday', time: '09:00' }),
    /0 \(Sunday\) through 6 \(Saturday\)/
  )
  // A date-only string is UTC midnight, not the local moment anyone chose.
  assert.throws(
    () => parseScheduledTaskSchedule({ kind: 'once', at: '2030-04-05' }),
    /needs a time/
  )
  const oneTime = parseScheduledTaskSchedule({ kind: 'once', at: '2030-04-05T13:45' })
  assert.equal(oneTime.kind, 'once')
  assert.equal(new Date(oneTime.kind === 'once' ? oneTime.at : 0).getHours(), 13)
})

test('two projects with one name need the path, not a guess', () => {
  const workspaces: Workspace[] = [
    { id: 'one', path: 'E:/one', name: 'Shared' },
    { id: 'two', path: 'E:/two', name: 'Shared' }
  ]
  assert.throws(() => resolveScheduledTaskWorkspace(workspaces, { project: 'shared' }), /More than one project/)
  assert.equal(resolveScheduledTaskWorkspace(workspaces, { project: 'E:/two' }).id, 'two')
})

test('the creation message names the schedule, project and next run', () => {
  const workspace: Workspace = { id: 'alpha', path: 'E:/alpha', name: 'Alpha' }
  const task: ScheduledTask = {
    id: 'task',
    title: 'Nightly check',
    prompt: 'Check it.',
    workspaceId: 'alpha',
    schedule: { kind: 'daily', time: '22:15' },
    enabled: true,
    createdAt: 0,
    nextRunAt: new Date(2030, 0, 2, 22, 15).getTime(),
    sessionMode: 'reuse'
  }
  const message = scheduledTaskMessage(task, workspace)
  assert.match(message, /every day at 22:15/)
  assert.match(message, /Next run: 2030-01-02 22:15/)
  assert.match(message, /Project: Alpha/)
  assert.match(message, /continues the same conversation/)
})
