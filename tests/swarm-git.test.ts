import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import test, { type TestContext } from 'node:test'
import { Type } from 'typebox'
import { swarmExtension } from '../src/main/pi/swarm'
import { parseSwarmSnapshots } from '../src/renderer/src/lib/swarm'

type Result = { isError?: boolean; content: { text: string }[] }
type Tool = { name: string; execute: (...args: unknown[]) => Promise<Result> }

// Only the Pi child is simulated. All checkouts, commits, merges, project
// checks and cleanup go through the generated extension and the installed Git.
function fixture(t: TestContext, init = true) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'swarm git '))
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  if (init) {
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'fixture@example.com')
    git('config', 'user.name', 'Fixture')
    git('config', 'commit.gpgsign', 'false')
    git('config', 'core.autocrlf', 'false')
    writeFileSync(path.join(cwd, 'base.txt'), 'initial\n')
    writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { check: 'node fail.cjs' } }))
    writeFileSync(path.join(cwd, 'fail.cjs'), 'process.exit(2)\n')
    writeFileSync(path.join(cwd, 'project.test.cjs'), [
      "const fs = require('node:fs')",
      "if (fs.existsSync('alpha')) for (const f of ['alpha', 'beta', 'follow']) fs.accessSync(f)",
      "if (fs.existsSync('dirty-check')) fs.writeFileSync('extra', 'unsafe')"
    ].join('\n') + '\n')
    git('add', '.')
    git('commit', '-qm', 'base')
  }
  const children: string[] = []
  const launch = (command: string, args: string[], options: { cwd: string }) => {
    if (command !== 'fake-pi') return spawn(command, args)
    const folder = options.cwd
    children.push(folder)
    const stdout = new EventEmitter()
    const emit = (record: object) => stdout.emit('data', Buffer.from(JSON.stringify(record) + '\n'))
    const stdin = Object.assign(new EventEmitter(), {
      writable: true,
      write(line: string) {
        const task = JSON.parse(line).message.split(': ').at(-1)
        if (task === 'resolve') {
          assert.match(readFileSync(path.join(folder, 'base.txt'), 'utf8'), /<<<<<<</)
          writeFileSync(path.join(folder, 'base.txt'), 'resolved by worker\n')
          git('-C', folder, 'add', 'base.txt')
        } else if (task !== 'read') writeFileSync(path.join(folder, task), path.basename(folder) + '\n')
        queueMicrotask(() => {
          emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } })
          emit({ type: 'agent_settled', aborted: task === 'abort' })
        })
      }
    })
    return Object.assign(new EventEmitter(), { stdout, stdin, stderr: new EventEmitter(), kill() {} })
  }
  const tools = new Map<string, Tool>()
  const proc = Object.assign(new EventEmitter(), { argv: [], platform: process.platform })
  const imports = { execFile, spawn: launch, existsSync, realpathSync, mkdtempSync, writeFileSync,
    rmdirSync, unlinkSync, path, StringDecoder, Type, process: proc }
  const source = swarmExtension({ fallbackInvocation: { command: 'fake-pi', prefixArgs: [] } })
    .replace(/^import .*;$/gm, '').replace('export default function', 'return function')
  new Function(...Object.keys(imports), source)(...Object.values(imports))({
    registerTool: (tool: Tool) => tools.set(tool.name, tool), registerCommand() {}, on() {}
  })
  let roster = ''
  const ctx = { cwd, ui: { setStatus(key: string, data: string) { if (key === 'pi-desktop-swarm') roster = data } } }
  const call = (name: string, input = {}) => tools.get('swarm_' + name)!.execute('id', input, undefined, undefined, ctx)
  const head = async () => (await call('status')).content[0].text.match(/Orchestrator HEAD: ([a-f0-9]+)/)?.[1]
  return { cwd, git, children, call, head, workers: () => parseSwarmSnapshots(roster) }
}

test('a verification check runs in a plain environment, not this test run\'s', () => {
  // Node marks every process a test file starts with NODE_TEST_CONTEXT, and a
  // `node --test` that inherits it skips its own files — the check passes
  // without running, and a tree it was meant to dirty stays clean. The check
  // must therefore drop the variable before it spawns the command.
  const source = readFileSync(path.resolve(process.cwd(), 'src', 'main', 'pi', 'swarm-git.ts'), 'utf8')
  assert.match(source, /delete checkEnv\.NODE_TEST_CONTEXT;/)
  assert.match(source, /spawn\(command, \{[^}]*env: checkEnv/)
})

test('parallel workers commit separately, reuse a checkout and only publish the reviewed and tested combination', async t => {
  const f = fixture(t)
  const base = f.git('rev-parse', 'HEAD')
  const tasks = ['alpha', 'beta'].map(name => ({ name, task: name, create: {} }))
  const result = await f.call('task', { tasks, keepAlive: false })
  assert.equal(result.isError, false, result.content[0].text)
  assert.equal(new Set(f.children).size, 2)
  assert.ok(!f.children.includes(f.cwd))
  const [a, b] = f.workers()
  assert.notEqual(a.branch, b.branch)
  assert.equal(a.orchestrator, b.orchestrator)
  assert.ok(a.commit && b.commit && a.orchestrator)
  assert.equal(f.git('rev-list', '--count', '--merges', a.orchestrator), '2')
  assert.equal(f.git('rev-parse', 'main'), base)
  assert.equal(f.git('status', '--porcelain'), '')
  const first = await f.head()
  await f.call('message', { name: 'alpha', message: 'follow', wait: false })
  await f.call('collect')
  assert.equal(f.children.at(-1), a.worktree)
  const head = await f.head()
  assert.ok(head && first && head !== first)
  const review = (await f.call('status', { diffOffset: 0 })).content[0].text
  for (const name of ['alpha', 'beta', 'follow']) assert.ok(review.includes('diff --git a/' + name))
  const checks = ['node --test']
  assert.equal((await f.call('integrate', { head: first, checks })).isError, true)
  assert.equal((await f.call('integrate', { head, checks: [] })).isError, true)
  for (const command of ['node -e "process.exit(0)"', 'npm test && echo bypass', 'node --test\necho bypass']) {
    const denied = await f.call('integrate', { head, checks: [command] })
    assert.equal(denied.isError, true)
    assert.match(denied.content[0].text, /predefined verification/)
  }
  const fail = await f.call('integrate', { head, checks: ['npm run check'] })
  assert.match(fail.content[0].text, /Check failed/)
  assert.equal(f.git('rev-parse', 'main'), base)
  const success = await f.call('integrate', { head, checks })
  assert.ok(!success.isError, success.content[0].text)
  assert.equal(f.git('rev-parse', 'main'), head)
  assert.ok(existsSync(path.join(f.cwd, 'follow')))
  await f.call('disband')
  assert.equal(f.git('branch', '--format=%(refname:short)'), 'main')
  assert.equal(f.git('status', '--porcelain'), '')
})

test('a dirty main or changes made by a check cannot be published', async t => {
  const f = fixture(t)
  const base = f.git('rev-parse', 'main')
  await f.call('task', { name: 'one', task: 'dirty-check', create: {} })
  const head = await f.head()
  const draft = path.join(f.cwd, 'draft')
  writeFileSync(draft, 'keep')
  const checks = ['node --test']
  const dirty = await f.call('integrate', { head, checks })
  assert.match(dirty.content[0].text, /Uncommitted changes/)
  assert.equal(readFileSync(draft, 'utf8'), 'keep')
  unlinkSync(draft)
  const changed = await f.call('integrate', { head, checks })
  assert.match(changed.content[0].text, /Uncommitted changes/)
  assert.equal(f.git('rev-parse', 'main'), base)
  assert.match((await f.call('disband')).content[0].text, /Preserved/)
})

test('conflicts go back to the responsible worker, leaving the orchestrator clean for review', async t => {
  const f = fixture(t)
  const base = f.git('rev-parse', 'main')
  const tasks = ['a', 'b'].map(name => ({ name, task: 'base.txt', create: {} }))
  const result = await f.call('task', { tasks })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /CONFLICT|conflict/i)
  const checks = ['node --test']
  assert.equal((await f.call('integrate', { head: await f.head(), checks })).isError, true)
  const failed = f.workers().find(worker => worker.status === 'failed')!
  const orchestrator = path.join(path.dirname(failed.worktree!), 'orchestrator')
  assert.equal(f.git('-C', orchestrator, 'status', '--porcelain'), '')
  const repair = await f.call('message', { name: failed.name, message: 'resolve' })
  assert.equal(repair.isError, false, repair.content[0].text)
  assert.equal(f.children.at(-1), failed.worktree)
  assert.equal(readFileSync(path.join(orchestrator, 'base.txt'), 'utf8').trim(), 'resolved by worker')
  assert.equal(f.git('rev-parse', 'main'), base)
  const success = await f.call('integrate', { head: await f.head(), checks })
  assert.ok(!success.isError, success.content[0].text)
  assert.equal(f.git('show', 'main:base.txt'), 'resolved by worker')
  await f.call('disband')
  assert.equal(f.git('status', '--porcelain'), '')
})

test('aborted work is never committed, and read-only work leaves no branches after disband', async t => {
  const f = fixture(t)
  const result = await f.call('task', { name: 'one', task: 'read', create: {} })
  assert.equal(result.isError, false, result.content[0].text)
  await f.call('disband')
  assert.equal(f.git('branch', '--format=%(refname:short)'), 'main')
  assert.equal((await f.call('task', { name: 'two', task: 'abort', create: {} })).isError, true)
  assert.match((await f.call('disband')).content[0].text, /Preserved/)
  assert.equal(f.git('rev-list', '--count', '--all'), '1')
  assert.ok(existsSync(path.join(f.children[1], 'abort')))
})

test('missing repository or local main cannot fall back to the shared cwd', async t => {
  const f = fixture(t, false)
  assert.equal((await f.call('spawn', { name: 'one' })).isError, true)
  f.git('init', '-q', '-b', 'other')
  assert.equal((await f.call('task', { name: 'one', task: 'x' })).isError, true)
  assert.deepEqual(f.children, [])
})

test('a different lead branch stays checked out and a concurrent main commit blocks publication', async t => {
  const f = fixture(t)
  f.git('switch', '-qc', 'lead')
  const original = f.git('rev-parse', 'lead')
  writeFileSync(path.join(f.cwd, 'draft'), 'private')
  const task = await f.call('task', { name: 'one', task: 'feature', create: {} })
  assert.equal(task.isError, false, task.content[0].text)
  const head = await f.head()
  const checks = ['node --test']
  const publish = await f.call('integrate', { head, checks })
  assert.ok(!publish.isError, publish.content[0].text)
  assert.equal(f.git('rev-parse', 'main'), head)
  assert.equal(f.git('branch', '--show-current'), 'lead')
  assert.equal(f.git('rev-parse', 'HEAD'), original)
  assert.equal(readFileSync(path.join(f.cwd, 'draft'), 'utf8'), 'private')
  assert.ok(!existsSync(path.join(f.cwd, 'feature')))
  await f.call('message', { name: 'one', message: 'more' })
  const next = await f.head()
  const mainDir = path.join(f.cwd, 'main checkout')
  f.git('worktree', 'add', '-q', mainDir, 'main')
  f.git('-C', mainDir, 'commit', '--allow-empty', '-qm', 'concurrent')
  const moved = f.git('rev-parse', 'main')
  const stale = await f.call('integrate', { head: next, checks })
  assert.match(stale.content[0].text, /main moved/)
  assert.equal(f.git('rev-parse', 'main'), moved)
  await f.call('disband')
})
