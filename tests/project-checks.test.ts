import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { ProjectCheck } from '../src/shared/project-checks'
import type { Workspace } from '../src/shared/types'
import { ProjectCheckService, projectCheckRevision } from '../src/main/project-checks'
import { dedupeWorkspaces } from '../src/main/settings'

const pass: ProjectCheck = { id: 'pass', name: 'Unit tests', command: 'node -e "console.log(process.cwd())"' }
const fail: ProjectCheck = { id: 'fail', name: 'Lint', command: `node -e "console.error('lint fixture failure'); process.exit(7)"` }
const withLock = (action: () => Promise<void>) => action()

async function workspaceFixture(t: TestContext, isGit: boolean): Promise<Workspace> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-project-checks-')))
  t.after(() => rm(root, { force: true, recursive: true }))
  if (isGit) {
    execFileSync('git', ['-C', root, 'init', '-q'], { windowsHide: true })
    await writeFile(path.join(root, '.gitignore'), 'generated.txt\n')
  }
  await writeFile(path.join(root, 'input.txt'), 'before\n')
  return { id: root, name: 'Fixture', path: root, lastOpenedAt: 0, checks: [pass, fail] }
}

test('a check in flight says so, and a blank row says what it still needs', () => {
  const source = readFileSync(path.resolve('src/renderer/src/components/ProjectChecks.tsx'), 'utf8')
  assert.match(source, /saving \? 'Saving…' : 'Save'/)
  assert.match(source, /blank \? t\('Each check needs a name and a command\.'\)/)
  assert.match(source, /result\?\.status === 'stopping' \? 'Stopping…' : 'Stop check'/)
  assert.match(source, /startingAll \? 'Running' : 'Run all checks'/)
  assert.match(source, /launching[\s\S]{0,80}?t\('Running'\)[\s\S]{0,80}?t\('Stop check'\)[\s\S]{0,40}?t\('Run check'\)/)
})

test('project settings keep validated check definitions with their own workspace', () => {
  const [one, two] = dedupeWorkspaces([
    { id: 'one', name: 'one', path: '/test/one', checks: [
      { ...pass, name: ' Unit tests ', command: ' npm test ' },
      { ...pass, name: 'duplicate' },
      { ...fail, command: 'one\ntwo' }
    ] },
    { id: 'two', name: 'two', path: '/test/two', checks: [fail] }
  ])
  assert.deepEqual(one.checks, [{ ...pass, command: 'npm test' }])
  assert.deepEqual(two.checks, [fail])
})

test('project checks run in the project, report the exit code, and keep stdout and stderr', async t => {
  const one = await workspaceFixture(t, false)
  const two = await workspaceFixture(t, false)
  const service = new ProjectCheckService()
  t.after(() => service.dispose())
  assert.deepEqual(await service.list(one), {})
  await service.run(one, pass, withLock)
  await service.run(one, fail, withLock)
  const list = await service.list(one)
  assert.equal(list.pass.status, 'passed')
  assert.equal(list.pass.exitCode, 0)
  assert.equal(list.fail.status, 'failed')
  assert.equal(list.fail.exitCode, 7)
  assert.equal((await service.log(one, pass))?.output.trim(), one.path)
  assert.match((await service.log(one, fail))?.output ?? '', /lint fixture failure/)
  assert.deepEqual(await service.list(two), {})
  assert.equal(await service.log(two, pass), null)
  const edited = { ...pass, command: 'node --version' }
  assert.equal((await service.list({ ...one, checks: [edited] })).pass, undefined)
  assert.equal(await service.log(one, edited), null)
})

test('another change to an already dirty Git file marks a completed check stale', async t => {
  const workspace = await workspaceFixture(t, true)
  const service = new ProjectCheckService()
  t.after(() => service.dispose())
  const file = path.join(workspace.path, 'input.txt')
  execFileSync('git', ['-C', workspace.path, 'add', 'input.txt'], { windowsHide: true })
  await writeFile(file, 'manual\n')
  await service.run(workspace, pass, withLock)
  await writeFile(path.join(workspace.path, 'generated.txt'), 'ignored log')
  assert.equal((await service.list(workspace)).pass.status, 'passed')
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 5000 })
  await writeFile(file, 'edited\n')
  assert.equal((await service.list(workspace)).pass.status, 'stale')
  assert.equal((await service.log(workspace, pass))?.output.trim(), workspace.path)
  await service.run(workspace, pass, withLock)
  assert.equal((await service.list(workspace)).pass.status, 'passed')
})

test('a log request for an earlier run cannot retrieve a rerun’s output', async t => {
  const workspace = await workspaceFixture(t, false)
  const service = new ProjectCheckService()
  t.after(() => service.dispose())
  await service.run(workspace, fail, withLock)
  const first = (await service.list(workspace)).fail
  assert.match((await service.log(workspace, fail, first.runId))?.output ?? '', /lint fixture failure/)

  await service.run(workspace, fail, withLock)
  const second = (await service.list(workspace)).fail
  assert.notEqual(first.runId, second.runId)
  assert.equal(await service.log(workspace, fail, first.runId), null)
  assert.match((await service.log(workspace, fail, second.runId))?.output ?? '', /lint fixture failure/)
})

test('an edit during execution is saved as stale with the actual exit code', async t => {
  const workspace = await workspaceFixture(t, true)
  const data = await workspaceFixture(t, false)
  const historyFile = path.join(data.path, 'project-checks.json')
  const command = `node -e "const fs = require('fs'); console.log('check ready'); const timer = setInterval(() => { if (fs.existsSync('generated.txt')) { clearInterval(timer); process.exit(7) } }, 25); setTimeout(() => process.exit(9), 10000).unref()"`
  const check = { ...fail, command }
  workspace.checks = [check]
  const service = new ProjectCheckService({ historyFile })
  t.after(() => service.dispose())

  const running = service.run(workspace, check, withLock)
  const deadline = Date.now() + 5000
  while (!(await service.log(workspace, check))?.output.includes('check ready') && Date.now() < deadline) {
    await delay(25)
  }
  assert.match((await service.log(workspace, check))?.output ?? '', /check ready/)
  await writeFile(path.join(workspace.path, 'input.txt'), 'changed during the check\n')
  await writeFile(path.join(workspace.path, 'generated.txt'), 'continue')
  await running

  // The first persisted outcome is authoritative even without a status poll.
  const recorded = JSON.parse(readFileSync(historyFile, 'utf8')).runs[0][1].result
  assert.equal(recorded.status, 'stale')
  assert.equal(recorded.exitCode, 7)
  assert.equal(recorded.staleReason, 'changedDuringRun')
  assert.equal((await service.list(workspace)).fail.staleReason, 'changedDuringRun')
  const reopened = new ProjectCheckService({ historyFile })
  t.after(() => reopened.dispose())
  assert.deepEqual((await reopened.list(workspace)).fail, recorded)
})

test('temporarily unreadable files cannot appear verified and the result recovers on a fresh read', async t => {
  const workspace = await workspaceFixture(t, false)
  let revision: string | undefined = 'unchanged'
  const service = new ProjectCheckService({ readRevision: async () => revision })
  t.after(() => service.dispose())
  await service.run(workspace, pass, withLock)
  assert.equal((await service.list(workspace)).pass.status, 'passed')

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 5000 })
  revision = undefined
  const unavailable = (await service.list(workspace)).pass
  assert.equal(unavailable.status, 'stale')
  assert.equal(unavailable.staleReason, 'unverified')

  t.mock.timers.tick(5000)
  revision = 'unchanged'
  assert.equal((await service.list(workspace)).pass.status, 'passed')
})

test('folder revisions detect additions and edits without Git', async t => {
  const workspace = await workspaceFixture(t, false)
  const first = await projectCheckRevision(workspace.path)
  assert.equal(typeof first, 'string')
  await writeFile(path.join(workspace.path, 'input.txt'), 'edited\n')
  const second = await projectCheckRevision(workspace.path)
  assert.notEqual(second, first)
  await writeFile(path.join(workspace.path, 'new.txt'), 'new')
  assert.notEqual(await projectCheckRevision(workspace.path), second)
})

test('a second check in the same project does not bypass the workspace lock', async t => {
  const workspace = await workspaceFixture(t, false)
  const service = new ProjectCheckService()
  t.after(() => service.dispose())
  let unlock!: () => void
  const locked = new Promise<void>(resolve => { unlock = resolve })
  const first = service.run(workspace, pass, async action => {
    await locked
    await action()
  })
  await assert.rejects(service.run(workspace, fail, withLock), /already running/)
  unlock()
  await first
  assert.equal((await service.list(workspace)).pass.status, 'passed')
})

test('stopping a live check keeps its log and releases the project for another check', async t => {
  const fixture = await workspaceFixture(t, false)
  const long = { ...pass, command: `node -e "console.log('fixture ready'); setInterval(() => {}, 1000)"` }
  const workspace = { ...fixture, checks: [long, fail] }
  const service = new ProjectCheckService()
  t.after(() => service.dispose())
  const running = service.run(workspace, long, withLock)
  const deadline = Date.now() + 10_000
  while (!(await service.log(workspace, long))?.output.includes('fixture ready') && Date.now() < deadline) {
    await delay(30)
  }
  assert.match((await service.log(workspace, long))?.output ?? '', /fixture ready/)
  const beforeStop = (await service.list(workspace)).pass
  service.stop(workspace, long, beforeStop.runId)
  assert.equal((await service.list(workspace)).pass.status, 'stopping')
  await assert.rejects(service.run(workspace, fail, withLock), /already running/)
  await running
  assert.equal((await service.list(workspace)).pass.status, 'stopped')
  assert.equal((await service.log(workspace, long))?.output.trim(), 'fixture ready')
  await service.run(workspace, fail, withLock)
  assert.equal((await service.list(workspace)).fail.exitCode, 7)
})

test('a stop before launch skips the command and a late stop cannot cancel a new run', async t => {
  const workspace = await workspaceFixture(t, false)
  let finishRead!: (revision: string) => void
  let revision = new Promise<string>(resolve => { finishRead = resolve })
  const service = new ProjectCheckService({ readRevision: () => revision })
  t.after(() => service.dispose())
  const first = service.run(workspace, pass, withLock)
  const original = (await service.list(workspace)).pass
  service.stop(workspace, pass, original.runId)
  finishRead('snapshot')
  await first
  assert.equal((await service.list(workspace)).pass.status, 'stopped')
  assert.equal((await service.log(workspace, pass))?.output, '')

  revision = new Promise(resolve => { finishRead = resolve })
  const second = service.run(workspace, pass, withLock)
  const next = (await service.list(workspace)).pass
  assert.notEqual(next.runId, original.runId)
  service.stop(workspace, pass, original.runId)
  finishRead('snapshot')
  await second
  assert.equal((await service.list(workspace)).pass.status, 'passed')
})

test('reopening restores the latest status and log, then detects edits made while closed', async t => {
  const workspace = await workspaceFixture(t, true)
  const data = await workspaceFixture(t, false)
  const options = { historyFile: path.join(data.path, 'project-checks.json') }
  const original = new ProjectCheckService(options)
  await original.run(workspace, pass, withLock)
  await original.run(workspace, fail, withLock)
  const expected = await original.list(workspace)
  await original.dispose()

  const reopened = new ProjectCheckService(options)
  assert.deepEqual(await reopened.list(workspace), expected)
  assert.match((await reopened.log(workspace, fail))?.output ?? '', /lint fixture failure/)
  const changedCommand = { ...pass, command: 'node --version' }
  assert.equal(await reopened.log(workspace, changedCommand), null)
  await reopened.dispose()

  await writeFile(path.join(workspace.path, 'input.txt'), 'changed while closed\n')
  const afterEdit = new ProjectCheckService(options)
  const stale = await afterEdit.list(workspace)
  assert.equal(stale.pass.status, 'stale')
  assert.equal(stale.pass.staleReason, 'changedAfterRun')
  assert.equal(stale.fail.exitCode, 7)
  assert.equal((await afterEdit.log(workspace, pass))?.output.trim(), workspace.path)
  await afterEdit.dispose()
})

test('closing during a rerun preserves the last completed result', async t => {
  const workspace = await workspaceFixture(t, false)
  const data = await workspaceFixture(t, false)
  let release!: (revision: string) => void
  const baseline = 'a'.repeat(64)
  let revision = Promise.resolve(baseline)
  const options = { historyFile: path.join(data.path, 'project-checks.json'), readRevision: () => revision }
  const service = new ProjectCheckService(options)
  await service.run(workspace, pass, withLock)
  const previous = (await service.list(workspace)).pass
  revision = new Promise(resolve => { release = resolve })
  const rerun = service.run(workspace, pass, withLock)
  // Read the log, since list also checks the workspace revision.
  assert.equal((await service.log(workspace, pass))?.output, '')
  const closing = service.dispose()
  release(baseline)
  await Promise.all([rerun, closing])
  const reopened = new ProjectCheckService(options)
  assert.deepEqual((await reopened.list(workspace)).pass, previous)
  await reopened.dispose()
})

test('running all checks holds one workspace lock and continues in order after a failure', async t => {
  const fixture = await workspaceFixture(t, false)
  const first = { ...fail, command: `node -e "require('fs').writeFileSync('sequence.txt', 'first'); process.exit(7)"` }
  const second = { ...pass, command: `node -e "console.log(require('fs').readFileSync('sequence.txt', 'utf8'))"` }
  const workspace = { ...fixture, checks: [first, second] }
  const service = new ProjectCheckService({ readRevision: async () => 'revision' })
  t.after(() => service.dispose())
  const verified: string[] = []
  let locks = 0
  await service.runAll(workspace, action => {
    locks++
    return action()
  }, check => verified.push(check.id))
  const snapshot = await service.snapshot(workspace)
  assert.equal(locks, 1)
  assert.deepEqual(verified, [first.id, second.id])
  assert.equal(snapshot.batch, undefined)
  assert.equal(snapshot.results.fail.exitCode, 7)
  assert.equal(snapshot.results.pass.status, 'passed')
  assert.equal((await service.log(workspace, second))?.output.trim(), 'first')
})

test('stopping a batch cancels queued commands and keeps their previous result', async t => {
  const workspace = await workspaceFixture(t, false)
  let finishRead!: (revision: string) => void
  let pendingRevision: Promise<string> | undefined
  const service = new ProjectCheckService({ readRevision: () => {
    const revision = pendingRevision ?? Promise.resolve('revision')
    pendingRevision = undefined
    return revision
  } })
  t.after(() => service.dispose())
  await service.run(workspace, fail, withLock)
  const previous = (await service.snapshot(workspace)).results.fail
  pendingRevision = new Promise(resolve => { finishRead = resolve })
  const running = service.runAll(workspace, withLock)
  const started = await service.snapshot(workspace)
  assert.ok(started.batch)
  assert.deepEqual(started.batch.queuedIds, [fail.id])
  assert.equal(started.results.pass.status, 'running')
  service.stopAll(workspace, 'previous batch')
  assert.equal((await service.snapshot(workspace)).batch?.stopping, false)
  service.stopAll(workspace, started.batch.runId)
  const stopping = (await service.snapshot(workspace)).batch
  assert.equal(stopping?.stopping, true)
  assert.deepEqual(stopping.queuedIds, [])
  finishRead('revision')
  await running
  const final = await service.snapshot(workspace)
  assert.equal(final.batch, undefined)
  assert.equal(final.results.pass.status, 'stopped')
  assert.deepEqual(final.results.fail, previous)
})
