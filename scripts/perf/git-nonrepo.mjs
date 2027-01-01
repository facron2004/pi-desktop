/**
 * What a folder outside every repository asks git.
 *
 * The app opens projects that are not checkouts all the time — a folder of
 * documents, a scratch directory, a project whose repository was never
 * initialised — and every git read started a process to be told "not a git
 * repository": 168–199 ms of process start on the developer's machine for the
 * status read, two processes on the counts path, and four for the branch menu
 * (`rev-parse`, `branch --show-current`, `for-each-ref`, `worktree list`).
 *
 * The walk that finds a worktree already answers the question from a few `stat`
 * calls, so a read in a folder it has ruled out is answered without starting
 * anything. This instrument holds the count — a count does not move with the
 * runner's load — and it holds the door the other way as well: a real repository
 * must still start git, and a folder that becomes a repository after a `git init`
 * must be read as one again (the fast path may not cache "not a repository"
 * past the moment that stops being true).
 *
 *   node scripts/perf/git-nonrepo.mjs
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'git-nonrepo-'))
const bundle = path.join(out, 'git.cjs')

await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main', 'git.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})

const {
  getGitStats,
  readStatus,
  readLineCounts,
  readBranches,
  readLog,
  readChangeGraph,
  stopGitHelpers
} = require(bundle)

const time = async (task) => {
  const started = process.hrtime.bigint()
  const value = await task()
  return { ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6), value }
}
const calls = async (task) => {
  const before = getGitStats().spawns
  const reading = await time(task)
  return { ...reading, spawns: getGitStats().spawns - before }
}

const plain = path.join(out, 'plain')
mkdirSync(plain, { recursive: true })
writeFileSync(path.join(plain, 'notes.md'), '# not a checkout\n')

const repo = path.join(out, 'repo')
mkdirSync(repo, { recursive: true })
const git = (...args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
git('init', '-q', '-b', 'main')
git('config', 'user.name', 'git-nonrepo')
git('config', 'user.email', 'git-nonrepo@example.invalid')
writeFileSync(path.join(repo, 'file.txt'), 'one\n')
git('add', '.')
git('commit', '-qm', 'first commit')

// A folder outside every repository, read the way the panels read it.
const plainStatusCounts = await calls(() => readStatus(plain))
const plainStatus = await calls(() => readStatus(plain, { counts: false }))
const plainCounts = await calls(() => readLineCounts(plain))
const plainBranches = await calls(() => readBranches(plain))
const plainLog = await calls(() => readLog(plain))
const plainGraph = await calls(() => readChangeGraph(plain))

// The same reads in a repository: the fast path must not swallow a real one.
const repoStatus = await calls(() => readStatus(repo))
const repoBranches = await calls(() => readBranches(repo))
const repoLog = await calls(() => readLog(repo))

// A folder that becomes a repository between two reads is a repository again.
const becameStatus = await calls(() => readStatus(plain))
execFileSync('git', ['init', '-q', '-b', 'main', plain], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const afterInit = await calls(() => readStatus(plain))

const readings = {
  plain: {
    statusCounts: { ms: plainStatusCounts.ms, spawns: plainStatusCounts.spawns },
    status: { ms: plainStatus.ms, spawns: plainStatus.spawns },
    lineCounts: { ms: plainCounts.ms, spawns: plainCounts.spawns },
    branches: { ms: plainBranches.ms, spawns: plainBranches.spawns },
    log: { ms: plainLog.ms, spawns: plainLog.spawns },
    changeGraph: { ms: plainGraph.ms, spawns: plainGraph.spawns },
    spawns: [
      plainStatusCounts,
      plainStatus,
      plainCounts,
      plainBranches,
      plainLog,
      plainGraph
    ].reduce((total, reading) => total + reading.spawns, 0),
    ms: [plainStatusCounts, plainCounts, plainBranches, plainLog, plainGraph].reduce(
      (total, reading) => total + reading.ms,
      0
    )
  },
  repo: {
    status: { ms: repoStatus.ms, spawns: repoStatus.spawns, isRepo: repoStatus.value.isRepo },
    branches: { ms: repoBranches.ms, spawns: repoBranches.spawns, count: repoBranches.value.branches.length },
    log: { ms: repoLog.ms, spawns: repoLog.spawns, count: repoLog.value.length }
  },
  becameRepository: {
    beforeInit: { spawns: becameStatus.spawns, isRepo: becameStatus.value.isRepo },
    afterInit: { spawns: afterInit.spawns, isRepo: afterInit.value.isRepo }
  },
  contract: {
    plainIsRepo: plainStatus.value.isRepo,
    plainError: plainStatus.value.error ?? null,
    plainClean: plainStatus.value.clean
  }
}

console.log(JSON.stringify(readings, null, 2))
// The history read warms the diff-tree child for the repository; it holds the
// fixture folder until it is stopped, and Windows refuses the delete while it does.
await stopGitHelpers()
rmSync(out, { recursive: true, force: true })

// Counts first: the fast path is the absence of a process, whatever the machine's load.
for (const [name, reading] of Object.entries(readings.plain)) {
  if (!reading || typeof reading !== 'object' || !('spawns' in reading)) continue
  assert.equal(reading.spawns, 0, `a ${name} read in a non-repository folder started ${reading.spawns} git process(es)`)
}
assert.ok(readings.repo.status.spawns > 0, 'a repository read started no git process')
assert.ok(readings.repo.branches.spawns > 0, 'a repository branch read started no git process')
assert.ok(readings.repo.log.spawns > 0, 'a repository log read started no git process')
// The branch menu's two on-disk reads (the worktree root and HEAD's branch name)
// are the point: a menu that starts `rev-parse --show-toplevel` and
// `branch --show-current` again is the shape this replaced.
assert.ok(
  readings.repo.branches.spawns <= 3,
  `a repository's branch menu started ${readings.repo.branches.spawns} git processes`
)
assert.equal(readings.repo.branches.count, 1, 'the branch menu found the one branch')
assert.equal(readings.repo.status.isRepo, true, 'a repository read did not report itself')
assert.equal(readings.becameRepository.beforeInit.isRepo, false, 'a plain folder reported itself as a repository')
assert.ok(
  readings.becameRepository.afterInit.spawns > 0,
  'a folder that became a repository was still answered without git'
)
assert.equal(readings.becameRepository.afterInit.isRepo, true, 'a folder that became a repository was not read as one')
assert.equal(readings.contract.plainIsRepo, false, 'a plain folder reported itself as a repository')
assert.equal(readings.contract.plainError, null, 'a plain folder reported an operational error')
assert.equal(readings.contract.plainClean, true, 'a plain folder did not read as clean')

console.log(
  `[git-nonrepo] PASS a folder outside every repository asks git nothing ` +
    `(${readings.plain.spawns} processes for six reads, ${readings.plain.ms} ms against ` +
    `${readings.repo.branches.ms} ms for the branch menu of a repository), a repository still ` +
    `starts git (${readings.repo.status.spawns} for status, ${readings.repo.branches.spawns} for ` +
    `branches), and a folder that becomes a repository is read as one again ` +
    `(${readings.becameRepository.afterInit.spawns} processes)`
)
