import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import test, { type TestContext } from 'node:test'
import { Type } from 'typebox'
import { swarmExtension } from '../src/main/pi/swarm'
import type {
  SwarmAddTreeOptions,
  SwarmPruneOrphansOptions,
  SwarmPruneOrphansResult,
  SwarmRetireTreeResult,
  SwarmRevertWorkerResult,
  SwarmSyncTreeResult,
  SwarmTeamSummary,
  SwarmTree
} from '../src/main/pi/swarm-git'
import { parseSwarmSnapshots } from '../src/renderer/src/lib/swarm'

type Result = { isError?: boolean; content: { text: string }[] }
type Tool = { name: string; execute: (...args: unknown[]) => Promise<Result> }

interface SwarmGitApi {
  getTeam: () => Promise<Record<string, unknown>> | undefined
  workersMap: Map<string, Record<string, unknown>>
  addTree: (team: Record<string, unknown>, name: string, options?: SwarmAddTreeOptions) => Promise<SwarmTree>
  syncTree: (team: Record<string, unknown>, tree: SwarmTree) => Promise<SwarmSyncTreeResult>
  retireWorkerTree: (team: Record<string, unknown>, tree: SwarmTree) => Promise<SwarmRetireTreeResult>
  revertWorker: (team: Record<string, unknown>, name: string, signal?: AbortSignal) => Promise<SwarmRevertWorkerResult>
  teamSummary: (team: Record<string, unknown> | undefined) => SwarmTeamSummary
  pruneOrphanWorktrees: (cwd: string, options?: SwarmPruneOrphansOptions) => Promise<SwarmPruneOrphansResult>
  allowedVerificationCommands: (cwd?: string) => Set<string>
}

// Only the Pi child is simulated. All checkouts, commits, merges, project
// checks and cleanup go through the generated extension and the installed Git.
function fixture(t: TestContext, init = true, procEnv?: Record<string, string | undefined>) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'swarm git '))
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }))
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
  const dispatched: string[] = []
  const prompts: string[] = []
  const launch = (command: string, args: string[], options: { cwd: string }) => {
    if (command !== 'fake-pi') return spawn(command, args)
    const folder = options.cwd
    children.push(folder)
    prompts.push(args[args.indexOf('--append-system-prompt') + 1])
    const stdout = new EventEmitter()
    const emit = (record: object) => stdout.emit('data', Buffer.from(JSON.stringify(record) + '\n'))
    const stdin = Object.assign(new EventEmitter(), {
      writable: true,
      write(line: string) {
        dispatched.push(folder)
        const task = JSON.parse(line).message.split(': ').at(-1)
        if (task === 'resolve') {
          assert.match(readFileSync(path.join(folder, 'base.txt'), 'utf8'), /<<<<<<</)
          writeFileSync(path.join(folder, 'base.txt'), 'resolved by worker\n')
          git('-C', folder, 'add', 'base.txt')
        } else if (task === 'resolve-bad-markers') {
          writeFileSync(path.join(folder, 'base.txt'), '<<<<<<< HEAD\nfoo\n=======\nbar\n>>>>>>> other\n')
          git('-C', folder, 'add', 'base.txt')
        } else if (task === 'resolve-with-ws') {
          writeFileSync(path.join(folder, 'base.txt'), 'resolved cleanly   \r\nsecond line   \r\n\r\n')
          git('-C', folder, 'add', 'base.txt')
        } else if (task === 'trailing-whitespace') {
          writeFileSync(path.join(folder, 'base.txt'), 'line one   \r\nline two   \r\n\r\n')
        } else if (task === 'multiline') {
          writeFileSync(path.join(folder, 'wave1.txt'), 'line1\nline2\nline3\n')
        } else if (task === 'verify-sees-wave1') {
          assert.equal(readFileSync(path.join(folder, 'wave1.txt'), 'utf8'), 'line1\nline2\nline3\n')
        } else if (task === 'overwrite-base') {
          writeFileSync(path.join(folder, 'base.txt'), 'overwritten by ' + path.basename(folder) + '\n')
        } else if (task === 'copy-source') {
          writeFileSync(path.join(folder, 'copy'), readFileSync(path.join(folder, 'source')))
        } else if (task === 'inject-package-script') {
          const pkgPath = path.join(folder, 'package.json')
          const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
          pkg.scripts = { ...(pkg.scripts ?? {}), 'test:injected': 'node -e "process.exit(0)"' }
          writeFileSync(pkgPath, JSON.stringify(pkg))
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
  const proc = Object.assign(new EventEmitter(), {
    argv: [],
    platform: process.platform,
    pid: process.pid,
    kill: process.kill.bind(process),
    ...(procEnv ? { env: procEnv } : {})
  })
  const commands: string[] = []
  const imports = { execFile: (...args: Parameters<typeof execFile>) => {
    commands.push(args[0])
    return execFile(...args)
  }, spawn: launch, existsSync, lstatSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync,
    rmdirSync, unlinkSync, path, StringDecoder, Type, process: proc }
  let api!: SwarmGitApi
  const source = swarmExtension({ fallbackInvocation: { command: 'fake-pi', prefixArgs: [] } })
    .replace(/^import .*;$/gm, '')
    .replace(
      'export default function (pi) {',
      'return function (pi, __expose) { __expose({ getTeam: () => teamPromise, workersMap: workers, addTree, syncTree, retireWorkerTree, revertWorker, teamSummary, pruneOrphanWorktrees, allowedVerificationCommands });'
    )
  new Function(...Object.keys(imports), source)(...Object.values(imports))({
    registerTool: (tool: Tool) => tools.set(tool.name, tool), registerCommand() {}, on() {}
  }, (exposed: SwarmGitApi) => { api = exposed })
  let roster = ''
  const ctx = { cwd, ui: { setStatus(key: string, data: string) { if (key === 'pi-desktop-swarm') roster = data } } }
  const call = (name: string, input = {}) => tools.get('swarm_' + name)!.execute('id', input, undefined, undefined, ctx)
  const head = async () => (await call('status')).content[0].text.match(/Orchestrator HEAD: ([a-f0-9]+)/)?.[1]
  return { cwd, ctx, git, children, dispatched, commands, prompts, call, head, api, workers: () => parseSwarmSnapshots(roster) }
}

test('a verification check runs in a plain environment, not this test run\'s', () => {
  // Node marks every process a test file starts with NODE_TEST_CONTEXT, and a
  // `node --test` that inherits it skips its own files — the check passes
  // without running, and a tree it was meant to dirty stays clean. The check
  // must therefore drop the variable before it spawns the command.
  const source = readFileSync(path.resolve(process.cwd(), 'src', 'main', 'pi', 'swarm-git.ts'), 'utf8')
  // The check runs with the bridge's environment stripped, and the marker is
  // dropped from that copy.
  assert.match(source, /const env = stripBridgeEnv\(process\.env\);\s*delete env\.NODE_TEST_CONTEXT;/)
  // ...and the spawn is handed that cleaned copy.
  assert.match(source, /spawn\(command, \{[^}]*\benv\b/)
  // runCheck unrefs its 30m timer and cleans up timer + abort listener on spawn error.
  assert.match(source, /if \(typeof timer\.unref === 'function'\) timer\.unref\(\);/)
  assert.match(source, /child\.on\('error', error => \{\s*cleanup\(\);/)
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
  assert.equal(f.children.length, 2, 'conflicted worker must stay alive without respawning')
  assert.equal(f.dispatched.at(-1), failed.worktree)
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

test('a plain folder supports spawn, parallel edits, follow-ups and disband without invoking Git', async t => {
  const f = fixture(t, false)
  const root = realpathSync.native(f.cwd)
  writeFileSync(path.join(root, 'source'), 'existing content')
  const ready = await f.call('spawn', { name: 'one' })
  assert.ok(!ready.isError, ready.content[0].text)
  assert.match(ready.content[0].text, /shared folder/i)
  const batch = await f.call('task', { tasks: [
    { name: 'one', task: 'copy-source' },
    { name: 'two', task: 'second', create: {} }
  ], keepAlive: false })
  assert.equal(batch.isError, false, batch.content[0].text)
  assert.equal(readFileSync(path.join(root, 'copy'), 'utf8'), 'existing content')
  const follow = await f.call('message', { name: 'one', message: 'follow' })
  assert.ok(!follow.isError, follow.content[0].text)
  assert.deepEqual(f.children, [root, root, root])
  for (const prompt of f.prompts) {
    assert.match(prompt, /shared folder/i)
    assert.doesNotMatch(prompt, /own Git worktree|Leave staging/)
  }
  const status = await f.call('status', { diffOffset: 0 })
  assert.match(status.content[0].text, /shared folder/i)
  assert.doesNotMatch(status.content[0].text, /Orchestrator HEAD/)
  assert.ok(f.workers().every(worker => worker.sharedFolder === root && !worker.branch))
  const integrate = await f.call('integrate', { head: 'invalid', checks: ['node --test'] })
  assert.match(integrate.content[0].text, /no Git integration/i)
  await f.call('disband')
  assert.deepEqual(f.commands, [])
  assert.deepEqual(readdirSync(root).sort(), ['copy', 'follow', 'second', 'source'])
})

test('a broken Git checkout never silently changes to shared writes', async t => {
  const f = fixture(t, false)
  writeFileSync(path.join(f.cwd, '.git'), 'gitdir: missing\n')
  const result = await f.call('spawn', { name: 'one' })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /worktrees/)
  assert.deepEqual(f.children, [])
})

test('the current branch replaces missing main and stays pinned through review and cleanup', async t => {
  const f = fixture(t)
  f.git('branch', '-m', 'feature/no-main')
  const base = f.git('rev-parse', 'HEAD')
  const task = await f.call('task', { name: 'one', task: 'feature', create: {} })
  assert.equal(task.isError, false, task.content[0].text)
  assert.notEqual(f.children[0], f.cwd)
  assert.match((await f.call('status')).content[0].text, /Base feature\/no-main:/)
  assert.equal(f.git('branch', '--list', 'main'), '')
  f.git('branch', 'main', base)
  const head = await f.head()
  const result = await f.call('integrate', { head, checks: ['node --test'] })
  assert.ok(!result.isError, result.content[0].text)
  assert.match(result.content[0].text, /feature\/no-main/)
  assert.equal(f.git('rev-parse', 'HEAD'), head)
  assert.equal(f.git('rev-parse', 'main'), base)
  assert.ok(existsSync(path.join(f.cwd, 'feature')))
  await f.call('disband')
  assert.equal(f.git('branch', '--list', 'swarm/*'), '')
})

test('a moved fallback branch blocks integration and retains worker changes', async t => {
  const f = fixture(t)
  f.git('branch', '-m', 'master')
  const task = await f.call('task', { name: 'one', task: 'work', create: {} })
  assert.equal(task.isError, false, task.content[0].text)
  f.git('commit', '--allow-empty', '-qm', 'concurrent')
  const concurrent = f.git('rev-parse', 'HEAD')
  const result = await f.call('integrate', { head: await f.head(), checks: ['node --test'] })
  assert.match(result.content[0].text, /master moved/)
  assert.equal(f.git('rev-parse', 'HEAD'), concurrent)
  assert.match((await f.call('disband')).content[0].text, /Preserved/)
})

test('an unborn branch can run isolated workers without touching the index or creating a first commit', async t => {
  const f = fixture(t, false)
  f.git('init', '-q', '-b', 'other')
  writeFileSync(path.join(f.cwd, 'draft'), 'private')
  f.git('add', 'draft')
  const index = f.git('ls-files', '--stage')
  const task = await f.call('task', { name: 'one', task: 'read', create: {} })
  assert.equal(task.isError, false, task.content[0].text)
  assert.ok(f.children[0] && f.children[0] !== f.cwd)
  assert.ok(!existsSync(path.join(f.children[0], 'draft')))
  await f.call('disband')
  assert.equal(f.git('branch', '--list'), '')
  assert.equal(f.git('symbolic-ref', 'HEAD'), 'refs/heads/other')
  assert.equal(f.git('ls-files', '--stage'), index)
})

test('swarm_spawn can start inside a subfolder of an unborn main checkout', async t => {
  const f = fixture(t, false)
  f.git('init', '-q', '-b', 'main')
  f.ctx.cwd = path.join(f.cwd, 'apps', 'desktop')
  mkdirSync(f.ctx.cwd, { recursive: true })
  const result = await f.call('spawn', { name: 'one' })
  assert.ok(!result.isError, result.content[0].text)
  assert.notEqual(f.children[0], f.ctx.cwd)
  assert.equal(f.git('-C', f.children[0], 'rev-parse', '--show-prefix'), 'apps/desktop/')
  await f.call('disband')
  assert.equal(f.git('branch', '--list'), '')
})

test('an empty repository only receives its first commit after review and verification', async t => {
  const f = fixture(t, false)
  f.git('init', '-q', '-b', 'trunk')
  f.git('config', 'user.name', 'Fixture')
  f.git('config', 'user.email', 'fixture@example.com')
  const task = await f.call('task', { name: 'one', task: 'feature', create: {} })
  assert.equal(task.isError, false, task.content[0].text)
  assert.equal(f.git('branch', '--list', 'trunk'), '')
  const head = await f.head()
  writeFileSync(path.join(f.cwd, 'draft'), 'private')
  const dirty = await f.call('integrate', { head, checks: ['node --test'] })
  assert.match(dirty.content[0].text, /Uncommitted changes/)
  assert.equal(f.git('branch', '--list', 'trunk'), '')
  unlinkSync(path.join(f.cwd, 'draft'))
  const result = await f.call('integrate', { head, checks: ['node --test'] })
  assert.ok(!result.isError, result.content[0].text)
  assert.equal(f.git('rev-parse', 'trunk'), head)
  assert.ok(existsSync(path.join(f.cwd, 'feature')))
  await f.call('disband')
  assert.equal(f.git('branch', '--format=%(refname:short)'), 'trunk')
})

test('a detached checkout without main cannot accidentally publish to a newly checked out branch', async t => {
  const f = fixture(t)
  f.git('branch', '-m', 'trunk')
  f.git('switch', '--detach', '-q')
  const base = f.git('rev-parse', 'HEAD')
  const task = await f.call('task', { name: 'one', task: 'work', create: {} })
  assert.equal(task.isError, false, task.content[0].text)
  assert.match((await f.call('status')).content[0].text, /detached HEAD/)
  f.git('switch', '-q', 'trunk')
  const result = await f.call('integrate', { head: await f.head(), checks: ['node --test'] })
  assert.equal(result.isError, true)
  assert.equal(f.git('rev-parse', 'trunk'), base)
  assert.match((await f.call('disband')).content[0].text, /Preserved/)
})

test('an unchanged detached checkout can integrate without moving any named branch', async t => {
  const f = fixture(t)
  f.git('branch', '-m', 'trunk')
  f.git('switch', '--detach', '-q')
  const base = f.git('rev-parse', 'HEAD')
  const task = await f.call('task', { name: 'one', task: 'feature', create: {} })
  assert.equal(task.isError, false, task.content[0].text)
  const head = await f.head()
  const result = await f.call('integrate', { head, checks: ['node --test'] })
  assert.ok(!result.isError, result.content[0].text)
  assert.equal(f.git('rev-parse', 'HEAD'), head)
  assert.equal(f.git('rev-parse', 'trunk'), base)
  assert.equal(f.git('branch', '--show-current'), '')
  await f.call('disband')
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

test('GPG signing, failing git hooks and unset git identity never block internal Swarm commits, merges or reverts', async t => {
  const f = fixture(t)
  f.git('config', 'commit.gpgsign', 'true')
  f.git('config', 'gpg.program', 'nonexistent-gpg-binary-for-test')
  const hooksDir = path.join(f.cwd, '.git', 'hooks')
  mkdirSync(hooksDir, { recursive: true })
  for (const hook of ['pre-commit', 'commit-msg', 'pre-merge-commit']) {
    writeFileSync(path.join(hooksDir, hook), '#!/bin/sh\necho "hook failed" >&2\nexit 1\n', { mode: 0o755 })
  }

  const first = await f.call('task', { name: 'alpha', task: 'alpha-file', create: {} })
  assert.equal(first.isError, false, first.content[0].text)
  const second = await f.call('task', { name: 'beta', task: 'beta-file', create: {} })
  assert.equal(second.isError, false, second.content[0].text)

  const team = await f.api.getTeam()!
  const reverted = await f.api.revertWorker(team, 'alpha')
  assert.equal(reverted.reverted, 1)

  const head = await f.head()
  const integrated = await f.call('integrate', { head, checks: ['node --test'] })
  assert.ok(!integrated.isError, integrated.content[0].text)
  assert.ok(existsSync(path.join(f.cwd, 'beta-file')))
  assert.ok(!existsSync(path.join(f.cwd, 'alpha-file')))
  await f.call('disband')

  // Verify fallback Swarm identity works when no local/global/system git user is configured.
  const emptyConfig = path.join(f.cwd, 'empty-gitconfig')
  writeFileSync(emptyConfig, '')
  const isolatedEnv: Record<string, string | undefined> = {
    ...process.env,
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: '1'
  }
  delete isolatedEnv.GIT_AUTHOR_NAME
  delete isolatedEnv.GIT_AUTHOR_EMAIL
  delete isolatedEnv.GIT_COMMITTER_NAME
  delete isolatedEnv.GIT_COMMITTER_EMAIL
  const noIdent = fixture(t, true, isolatedEnv)
  noIdent.git('config', '--unset', 'user.name')
  noIdent.git('config', '--unset', 'user.email')
  // Two parallel workers with unset git identity must BOTH succeed without racing on identityChecked.
  const parallelRun = await noIdent.call('task', { tasks: [
    { name: 'anon-a', task: 'anon-file-a', create: {} },
    { name: 'anon-b', task: 'anon-file-b', create: {} }
  ] })
  assert.equal(parallelRun.isError, false, parallelRun.content[0].text)
  const author = noIdent.git('log', '-1', '--format=%an <%ae>', (await noIdent.head())!)
  assert.equal(author, 'Swarm <swarm@localhost>')
  await noIdent.call('disband')
})

test('swarm_integrate runs checks inside target.cwd for monorepo subfolders and allows validated package.json scripts', async t => {
  const f = fixture(t)
  const sub = path.join(f.cwd, 'apps', 'desktop')
  mkdirSync(sub, { recursive: true })
  writeFileSync(path.join(sub, 'check-cwd.cjs'), [
    "const fs = require('node:fs')",
    "const path = require('node:path')",
    "const normalized = process.cwd().replace(/\\\\/g, '/')",
    "if (!normalized.endsWith('/apps/desktop')) { console.error('wrong cwd:', process.cwd()); process.exit(3) }",
    "fs.accessSync(path.join(process.cwd(), 'sub-feature'))"
  ].join('\n') + '\n')
  writeFileSync(path.join(sub, 'package.json'), JSON.stringify({
    scripts: {
      'verify:desktop': 'node check-cwd.cjs',
      'lint.fast': 'node check-cwd.cjs',
      deploy: 'node -e "process.exit(0)"',
      publish: 'node -e "process.exit(0)"',
      release: 'node -e "process.exit(0)"',
      dev: 'node -e "process.exit(0)"',
      start: 'node -e "process.exit(0)"',
      'bad; echo pwn': 'node -e "process.exit(0)"',
      '--flag': 'node -e "process.exit(0)"'
    }
  }))
  f.git('add', '.')
  f.git('commit', '-qm', 'add desktop package')

  f.ctx.cwd = sub
  const task = await f.call('task', { name: 'subworker', task: 'sub-feature', create: {} })
  assert.equal(task.isError, false, task.content[0].text)
  const injectTask = await f.call('task', { name: 'injector', task: 'inject-package-script', create: {} })
  assert.equal(injectTask.isError, false, injectTask.content[0].text)
  const head = await f.head()

  const allowed = f.api.allowedVerificationCommands(sub)
  for (const expected of [
    'uv run pytest', 'ruff check', 'mypy', 'npx tsc --noEmit', 'npx vitest run',
    'npm run verify:desktop', 'pnpm run lint.fast', 'yarn run verify:desktop', 'bun run lint.fast'
  ]) {
    assert.ok(allowed.has(expected), 'expected allowlist to contain ' + expected)
  }
  for (const bad of [
    'npm run deploy',
    'npm run publish',
    'pnpm run release',
    'npm run dev',
    'npm run start',
    'npm run test:injected',
    'npm run bad; echo pwn',
    'npm run --flag',
    'npm run unknown-script',
    'npm run verify:desktop && echo pwn',
    'uv run pytest; echo pwn',
    'npm run verify:desktop | cat'
  ]) {
    assert.equal(allowed.has(bad), false, 'expected allowlist to reject ' + bad)
    const denied = await f.call('integrate', { head, checks: [bad] })
    assert.equal(denied.isError, true)
    assert.match(denied.content[0].text, /predefined verification/)
  }

  const ok = await f.call('integrate', { head, checks: ['npm run verify:desktop', 'npm run lint.fast'] })
  assert.ok(!ok.isError, ok.content[0].text)
  assert.ok(existsSync(path.join(sub, 'sub-feature')))
  await f.call('disband')
})

test('trailing whitespace and CRLF do not block conflict resolution or integration, while real conflict markers still fail', async t => {
  const f = fixture(t)
  const ws = await f.call('task', { name: 'ws', task: 'trailing-whitespace', create: {} })
  assert.equal(ws.isError, false, ws.content[0].text)
  const wsHead = await f.head()
  const wsOk = await f.call('integrate', { head: wsHead, checks: ['node --test'] })
  assert.ok(!wsOk.isError, wsOk.content[0].text)
  await f.call('disband')

  const f2 = fixture(t)
  const conflict = await f2.call('task', { tasks: ['a', 'b'].map(name => ({ name, task: 'base.txt', create: {} })) })
  assert.equal(conflict.isError, true)
  const failed = f2.workers().find(worker => worker.status === 'failed')!

  const badResolve = await f2.call('message', { name: failed.name, message: 'resolve-bad-markers' })
  assert.equal(badResolve.isError, true)
  assert.match(badResolve.content[0].text, /conflict marker/i)

  const goodResolve = await f2.call('message', { name: failed.name, message: 'resolve-with-ws' })
  assert.equal(goodResolve.isError, false, goodResolve.content[0].text)
  const ok = await f2.call('integrate', { head: await f2.head(), checks: ['node --test'] })
  assert.ok(!ok.isError, ok.content[0].text)
  assert.match(f2.git('show', 'main:base.txt'), /resolved cleanly/)
  await f2.call('disband')
})

test('retireWorkerTree detaches an unmerged worker to unblock sibling integration while preserving its work on disk', async t => {
  const f = fixture(t)
  const conflict = await f.call('task', { tasks: ['a', 'b'].map(name => ({ name, task: 'base.txt', create: {} })) })
  assert.equal(conflict.isError, true)
  const team = await f.api.getTeam()!
  const beforeSummary = f.api.teamSummary(team)
  assert.equal(beforeSummary.mode, 'git')
  assert.equal(beforeSummary.unmergedCount, 1)
  assert.equal(beforeSummary.conflictCount, 1)

  const failedWorker = [...f.api.workersMap.values()].find(w => w.status === 'failed')!
  const failedName = String(failedWorker.name)
  const failedTree = failedWorker.tree as SwarmTree
  const retired = await f.api.retireWorkerTree(team, failedTree)
  assert.equal(retired.removed, false)
  assert.equal(retired.retainedPath, failedTree.path)
  assert.ok(retired.warning)
  assert.ok(existsSync(failedTree.path))
  f.api.workersMap.delete(failedName)

  const afterSummary = f.api.teamSummary(team)
  assert.equal(afterSummary.unmergedCount, 0)
  assert.equal(afterSummary.conflictCount, 0)

  const integratedHead = await f.head()
  const ok = await f.call('integrate', { head: integratedHead, checks: ['node --test'] })
  assert.ok(!ok.isError, ok.content[0].text)
  assert.equal(f.api.teamSummary(team).integratedHead, integratedHead)

  // Clean merged sibling can be retired with full worktree + branch removal.
  const survivor = [...f.api.workersMap.values()][0]!
  const survivorTree = survivor.tree as SwarmTree
  const cleanRetired = await f.api.retireWorkerTree(team, survivorTree)
  assert.equal(cleanRetired.removed, true)
  assert.equal(existsSync(survivorTree.path), false)

  const disbanded = await f.call('disband')
  assert.match(disbanded.content[0].text, /Preserved:/)
  assert.ok(existsSync(failedTree.path))
  assert.equal(f.git('status', '--porcelain'), '')
})

test('Wave-2 workers branch from orchestrator HEAD by default, syncTree fast-forwards clean peers, and diffStat is recorded', async t => {
  const f = fixture(t)
  const w1 = await f.call('task', { name: 'alpha', task: 'multiline', create: {} })
  assert.equal(w1.isError, false, w1.content[0].text)
  const team = await f.api.getTeam()!
  const alphaTree = f.api.workersMap.get('alpha')!.tree as SwarmTree
  assert.deepEqual(alphaTree.diffStat, { files: 1, insertions: 3, deletions: 0 })

  // Wave-2 worker branches from orchestrator HEAD by default and sees wave1.txt.
  const w2 = await f.call('task', { name: 'beta', task: 'verify-sees-wave1', create: {} })
  assert.equal(w2.isError, false, w2.content[0].text)

  // Explicit base: 'start' starts at team.base (without wave1.txt), then syncTree fast-forwards it.
  const startTree = await f.api.addTree(team, 'w-start', { base: 'start', workerName: 'gamma' })
  assert.equal(existsSync(path.join(startTree.cwd, 'wave1.txt')), false)
  const synced = await f.api.syncTree(team, startTree)
  assert.equal(synced.synced, true)
  assert.equal(synced.head, await f.head())
  assert.equal(existsSync(path.join(startTree.cwd, 'wave1.txt')), true)

  // Dirty tree refuses syncTree cleanly without discarding changes.
  writeFileSync(path.join(startTree.cwd, 'untracked.tmp'), 'keep\n')
  const dirtySync = await f.api.syncTree(team, startTree)
  assert.equal(dirtySync.synced, false)
  assert.match(dirtySync.reason ?? '', /uncommitted/i)
  assert.equal(readFileSync(path.join(startTree.cwd, 'untracked.tmp'), 'utf8'), 'keep\n')
  unlinkSync(path.join(startTree.cwd, 'untracked.tmp'))
  await f.call('disband')
})

test('readOnly verifier worktrees observe orchestrator HEAD, skip commits when clean, and reject writes without mutating orchestrator', async t => {
  const f = fixture(t)
  const w1 = await f.call('task', { name: 'builder', task: 'multiline', create: {} })
  assert.equal(w1.isError, false, w1.content[0].text)
  const orchBefore = await f.head()
  const mergesBefore = f.git('rev-list', '--count', '--merges', orchBefore!)

  await f.call('spawn', { name: 'verifier' })
  const verifier = f.api.workersMap.get('verifier')!
  const verifierTree = verifier.tree as SwarmTree
  verifierTree.readOnly = true

  const cleanVerify = await f.call('task', { name: 'verifier', task: 'verify-sees-wave1' })
  assert.equal(cleanVerify.isError, false, cleanVerify.content[0].text)
  assert.equal(await f.head(), orchBefore)
  assert.equal(f.git('rev-list', '--count', '--merges', orchBefore!), mergesBefore)

  const dirtyVerify = await f.call('task', { name: 'verifier', task: 'illegal-write' })
  assert.equal(dirtyVerify.isError, true)
  assert.match(dirtyVerify.content[0].text, /Read-only worker modified files/)
  assert.equal(await f.head(), orchBefore)
  await f.call('disband')
})

test('revertWorker selectively reverts one worker so sibling work integrates cleanly, and aborts atomically on conflict', async t => {
  const f = fixture(t)
  const batch = await f.call('task', { tasks: [
    { name: 'alpha', task: 'alpha-only', create: {} },
    { name: 'beta', task: 'beta-only', create: {} }
  ] })
  assert.equal(batch.isError, false, batch.content[0].text)

  const team = await f.api.getTeam()!
  const reverted = await f.api.revertWorker(team, 'alpha')
  assert.equal(reverted.reverted, 1)
  assert.equal(reverted.orchestratorHead, await f.head())

  const ok = await f.call('integrate', { head: reverted.orchestratorHead, checks: ['node --test'] })
  assert.ok(!ok.isError, ok.content[0].text)
  assert.equal(existsSync(path.join(f.cwd, 'alpha-only')), false)
  assert.equal(existsSync(path.join(f.cwd, 'beta-only')), true)
  await f.call('disband')

  // Conflict atomicity: Wave-2 overwrites the same line Wave-1 changed, making reverting Wave-1 conflict.
  const f2 = fixture(t)
  assert.equal((await f2.call('task', { name: 'w1', task: 'overwrite-base', create: {} })).isError, false)
  assert.equal((await f2.call('task', { name: 'w2', task: 'overwrite-base', create: {} })).isError, false)
  const team2 = await f2.api.getTeam()!
  const orch = team2.orchestrator as SwarmTree
  const beforeHead = orch.head
  await assert.rejects(
    () => f2.api.revertWorker(team2, 'w1'),
    /Could not cleanly revert worker "w1"/
  )
  assert.equal(orch.head, beforeHead)
  assert.equal(f2.git('-C', orch.path, 'status', '--porcelain'), '')
  await f2.call('disband')
})

test('pruneOrphanWorktrees cleans abandoned clean worktrees, skips live-PID/young/active/dirty/unmerged ones, and avoids git in plain folders', async t => {
  const f = fixture(t)
  await f.call('spawn', { name: 'live' })
  const team = await f.api.getTeam()!
  const activeDir = String(team.dir)
  assert.equal(readFileSync(path.join(activeDir, '.owner-pid'), 'utf8').trim(), String(process.pid))

  let deadPid = 2147483000
  for (;;) {
    try {
      process.kill(deadPid, 0)
      deadPid -= 4
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ESRCH') break
      deadPid -= 4
    }
  }

  // Live peer Swarm session owned by an active OS PID must NEVER be pruned (even with minAgeMs: 0).
  const peerDir = path.join(f.cwd, '.pi-swarm-peer0')
  mkdirSync(peerDir, { recursive: true })
  writeFileSync(path.join(peerDir, '.gitignore'), '*\n')
  writeFileSync(path.join(peerDir, '.owner-pid'), String(process.pid) + '\n')
  const peerWt = path.join(peerDir, 'w1-peer')
  f.git('worktree', 'add', '--no-track', '-b', 'swarm/peer0/w1-peer', '--', peerWt, 'main')

  // Abandoned clean worktree with confirmed dead owner PID is removed even under default minAgeMs.
  const deadDir = path.join(f.cwd, '.pi-swarm-dead0')
  mkdirSync(deadDir, { recursive: true })
  writeFileSync(path.join(deadDir, '.gitignore'), '*\n')
  writeFileSync(path.join(deadDir, '.owner-pid'), String(deadPid) + '\n')
  const deadWt = path.join(deadDir, 'w1-dead')
  f.git('worktree', 'add', '--no-track', '-b', 'swarm/dead0/w1-dead', '--', deadWt, 'main')

  // Fresh lockless directory without .owner-pid is skipped under default 30s grace window.
  const cleanDir = path.join(f.cwd, '.pi-swarm-clean1')
  mkdirSync(cleanDir, { recursive: true })
  writeFileSync(path.join(cleanDir, '.gitignore'), '*\n')
  const cleanWt = path.join(cleanDir, 'w1-done')
  f.git('worktree', 'add', '--no-track', '-b', 'swarm/clean1/w1-done', '--', cleanWt, 'main')

  // Default grace window prunes only the dead-PID orphan, leaving live-PID peer and young lockless dirs intact.
  const defaultPruned = await f.api.pruneOrphanWorktrees(f.cwd)
  assert.equal(defaultPruned.removed.length, 1)
  assert.equal(existsSync(deadDir), false)
  assert.equal(f.git('branch', '--list', 'swarm/dead0/w1-dead'), '')
  assert.equal(existsSync(peerWt), true)
  assert.equal(existsSync(cleanWt), true)

  // Abandoned dirty worktree.
  const dirtyDir = path.join(f.cwd, '.pi-swarm-dirty2')
  mkdirSync(dirtyDir, { recursive: true })
  writeFileSync(path.join(dirtyDir, '.gitignore'), '*\n')
  const dirtyWt = path.join(dirtyDir, 'w1-wip')
  f.git('worktree', 'add', '--no-track', '-b', 'swarm/dirty2/w1-wip', '--', dirtyWt, 'main')
  writeFileSync(path.join(dirtyWt, 'unsaved.txt'), 'draft\n')

  // Abandoned unmerged worktree with a commit not on main.
  const unmergedDir = path.join(f.cwd, '.pi-swarm-unmrg3')
  mkdirSync(unmergedDir, { recursive: true })
  writeFileSync(path.join(unmergedDir, '.gitignore'), '*\n')
  const unmergedWt = path.join(unmergedDir, 'w1-feat')
  f.git('worktree', 'add', '--no-track', '-b', 'swarm/unmrg3/w1-feat', '--', unmergedWt, 'main')
  writeFileSync(path.join(unmergedWt, 'unmerged.txt'), 'commit\n')
  f.git('-C', unmergedWt, 'add', 'unmerged.txt')
  f.git('-C', unmergedWt, 'commit', '-qm', 'unmerged work')

  const pruned = await f.api.pruneOrphanWorktrees(f.cwd, { minAgeMs: 0 })
  assert.equal(pruned.removed.length, 1)
  assert.equal(pruned.skipped.length, 3)
  assert.equal(existsSync(cleanDir), false)
  assert.equal(f.git('branch', '--list', 'swarm/clean1/w1-done'), '')
  assert.equal(existsSync(peerWt), true, 'live peer worktree must stay untouched even with minAgeMs=0')
  assert.equal(existsSync(dirtyWt), true)
  assert.equal(existsSync(path.join(dirtyDir, '.gitignore')), true)
  assert.equal(existsSync(unmergedWt), true)
  assert.equal(existsSync(activeDir), true)
  await f.call('disband')
  assert.equal(existsSync(activeDir), false, 'disband must clean .owner-pid and remove activeDir')

  // Plain folder mode skips git completely.
  const plain = fixture(t, false)
  assert.equal(plain.api.teamSummary({ sharedFolder: plain.cwd }).mode, 'folder')
  const plainPruned = await plain.api.pruneOrphanWorktrees(plain.cwd)
  assert.deepEqual(plainPruned, { removed: [], skipped: [] })
  assert.deepEqual(plain.commands, [])
})

test('revertWorker isolates hyphenated worker names and readOnly reconfiguration updates existing tree.readOnly', async t => {
  const f = fixture(t)
  // Hyphenated sibling `foo-a` must NOT be matched or cleared when reverting `a`.
  assert.equal((await f.call('task', { name: 'foo-a', task: 'foo-a-file', create: {} })).isError, false)
  assert.equal((await f.call('task', { name: 'a', task: 'a-file', create: {} })).isError, false)
  const team = await f.api.getTeam()!
  const fooTree = f.api.workersMap.get('foo-a')!.tree as SwarmTree
  assert.equal(fooTree.mergedCommits?.length, 1)

  const revA = await f.api.revertWorker(team, 'a')
  assert.equal(revA.reverted, 1)
  assert.equal(fooTree.mergedCommits?.length, 1, 'reverting "a" must not wipe "foo-a" mergedCommits')

  // Even if workerMerges has no entry for "a", fallback branch match must never touch "foo-a".
  const revAgain = await f.api.revertWorker(team, 'a')
  assert.equal(revAgain.reverted, 0)
  assert.equal(fooTree.mergedCommits?.length, 1)

  // Reconfiguring a worker from readOnly: true to readOnly: false updates worker.tree.readOnly.
  await f.call('spawn', { name: 'flex', readOnly: true })
  const flexTree = f.api.workersMap.get('flex')!.tree as SwarmTree
  assert.equal(flexTree.readOnly, true)
  const reconf = await f.call('spawn', { name: 'flex', readOnly: false, tools: ['read', 'write', 'edit'] })
  assert.equal(reconf.isError, undefined, reconf.content[0].text)
  assert.equal(flexTree.readOnly, undefined)
  const flexEdit = await f.call('task', { name: 'flex', task: 'flex-edit' })
  assert.equal(flexEdit.isError, false, flexEdit.content[0].text)

  const ok = await f.call('integrate', { head: await f.head(), checks: ['node --test'] })
  assert.ok(!ok.isError, ok.content[0].text)
  assert.equal(existsSync(path.join(f.cwd, 'foo-a-file')), true)
  assert.equal(existsSync(path.join(f.cwd, 'a-file')), false)
  assert.equal(existsSync(path.join(f.cwd, 'flex-edit')), true)
  await f.call('disband')
})

test('git spawn count stays bounded on a normal commit, merge, integrate and disband lifecycle', async t => {
  const f = fixture(t)
  const batch = await f.call('task', { tasks: [
    { name: 'alpha', task: 'alpha-file', create: {} },
    { name: 'beta', task: 'beta-file', create: {} }
  ], keepAlive: false })
  assert.equal(batch.isError, false, batch.content[0].text)
  const head = await f.head()
  const ok = await f.call('integrate', { head, checks: ['node --test'] })
  assert.ok(!ok.isError, ok.content[0].text)
  await f.call('disband')

  const gitCalls = f.commands.filter(cmd => cmd === 'git').length
  // Pre-optimization baseline was ~51 git spawns for 2-worker commit + review + integrate + disband.
  assert.ok(gitCalls <= 36, 'expected <= 36 git spawns, observed ' + gitCalls)
})
