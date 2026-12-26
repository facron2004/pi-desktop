/**
 * What the branch menu costs: the first open, a re-open, and what it keeps.
 *
 * The menu used to start three `git` processes — `for-each-ref refs/heads`,
 * `worktree list --porcelain` and one `status` per worktree for a dirty count —
 * 150–200 ms each on this machine, on every open. All three were walked back:
 *
 * - **the worktree list is on disk** when the repository has no linked worktree
 *   (`.git/worktrees` is empty, so the only one is the folder the walk found),
 * - **the branch list is kept** under a signature of HEAD, `packed-refs`, the
 *   `refs/heads` folder, each branch's own ref file, the config and the
 *   worktrees folder — so a re-open starts nothing at all,
 * - **the dirty count is gone**: no surface drew it (the menu's changed-file
 *   badge reads `git.files`, the status the app already holds), so it was a
 *   `git status` process per worktree for a number nobody saw.
 *
 * A re-open therefore costs nothing, an edit in the working tree costs nothing
 * (no ref moved, and the kept list is not working-tree truth), and the kept list
 * still has to invalidate on a ref move or a new worktree. The list itself is
 * compared with git's own `for-each-ref` and `worktree list`, and the rows are
 * held to carrying no changed-file count.
 *
 *   node scripts/perf/branch-menu.mjs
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
const out = mkdtempSync(path.join(tmpdir(), 'branch-menu-'))
const bundle = path.join(out, 'git.cjs')
const entry = path.join(out, 'entry.ts')
writeFileSync(
  entry,
  [
    `export * from ${JSON.stringify(path.join(root, 'src', 'main', 'git.ts'))}`,
    `export * from ${JSON.stringify(path.join(root, 'src', 'main', 'git-objects.ts'))}`,
    `export * from ${JSON.stringify(path.join(root, 'src', 'main', 'git-diff-tree.ts'))}`,
    ''
  ].join('\n')
)
await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})
const { getGitStats, readBranches, stopGitHelpers } = require(bundle)

const time = async (task) => {
  const started = process.hrtime.bigint()
  const value = await task()
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, value }
}
const calls = async (task) => {
  const before = { spawns: getGitStats().spawns, cached: getGitStats().cachedReads }
  const reading = await time(task)
  return {
    ...reading,
    spawns: getGitStats().spawns - before.spawns,
    cached: getGitStats().cachedReads - before.cached
  }
}

const repo = path.join(out, 'repo')
mkdirSync(repo, { recursive: true })
const gitIn = (...args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const worktreeCount = () =>
  gitIn('worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree ')).length
gitIn('init', '-q', '-b', 'main')
gitIn('config', 'user.name', 'branch-menu')
gitIn('config', 'user.email', 'branch-menu@example.invalid')
writeFileSync(path.join(repo, 'a.txt'), 'one\n')
gitIn('add', '.')
gitIn('commit', '-qm', 'first')
gitIn('branch', 'topic')
gitIn('branch', 'release/1.0')
// The repository's own answers, for the comparison.
const expectedBranches = gitIn('for-each-ref', '--format=%(refname:short)', 'refs/heads').trim().split('\n').sort()
const expectedWorktrees = worktreeCount()

const first = await calls(() => readBranches(repo))
const reopen = await calls(() => readBranches(repo))
// A file written between two opens moves no ref: the kept list still answers,
// and no surface of the menu depends on the working tree.
writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n')
const edited = await calls(() => readBranches(repo))
// A branch created in between moves the signature, so the list is read again.
gitIn('branch', 'feature')
const afterBranch = await calls(() => readBranches(repo))
const again = await calls(() => readBranches(repo))
// A linked worktree puts the worktree list back on git (the disk shortcut needs
// `.git/worktrees` to be empty), and the menu still reports every folder.
const linked = path.join(out, 'linked')
gitIn('worktree', 'add', '-q', '-b', 'linked-branch', linked)
const withLinked = await calls(() => readBranches(repo))

const readings = {
  first: {
    ms: Math.round(first.ms),
    spawns: first.spawns,
    branches: first.value.branches.map((branch) => branch.name),
    worktrees: first.value.worktrees.length,
    current: first.value.current
  },
  reopen: { ms: Math.round(reopen.ms), spawns: reopen.spawns, cached: reopen.cached },
  edited: {
    spawns: edited.spawns,
    cached: edited.cached,
    branches: edited.value.branches.map((branch) => branch.name),
    dirtyField: 'dirty' in (edited.value.worktrees[0] ?? {})
  },
  afterBranch: { spawns: afterBranch.spawns, branches: afterBranch.value.branches.map((branch) => branch.name) },
  againAfterBranch: { spawns: again.spawns, cached: again.cached },
  withLinked: {
    spawns: withLinked.spawns,
    worktrees: withLinked.value.worktrees.map((worktree) => path.basename(worktree.path))
  },
  expected: { branches: expectedBranches, worktrees: expectedWorktrees }
}
console.log(JSON.stringify(readings, null, 2))

await stopGitHelpers()
try {
  rmSync(out, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
} catch {
  /* a child may still hold the folder on Windows; the reading is what matters */
}

// Counts first: one process on the first open, none on a re-open.
assert.equal(readings.first.spawns, 1, `the first open started ${readings.first.spawns} git processes`)
assert.equal(readings.first.worktrees, expectedWorktrees, 'the worktree list is not the one git reports')
assert.equal(readings.first.current, 'main')
assert.deepEqual(readings.first.branches, expectedBranches, 'the branch list is not what git reports')
assert.ok(!readings.first.branches.includes('feature'), 'the comparison saw a branch created later')
assert.equal(readings.reopen.spawns, 0, `a re-open started ${readings.reopen.spawns} git processes`)
assert.equal(readings.reopen.cached, 1, 'the re-open did not answer from the kept list')
// An edit moves no ref, and the menu has no process of its own to spend on it.
assert.equal(readings.edited.spawns, 0, `a re-open after an edit started ${readings.edited.spawns} git processes`)
assert.deepEqual(readings.edited.branches, expectedBranches, 'the kept list lost its branches after an edit')
assert.equal(readings.edited.dirtyField, false, 'the menu carries a changed-file count nothing draws')
// A branch moves the signature: the list is read again, then kept again.
assert.equal(readings.afterBranch.spawns, 1, `a new branch cost ${readings.afterBranch.spawns} git processes`)
assert.equal(readings.afterBranch.branches.includes('feature'), true, 'a created branch was not in the list')
assert.equal(readings.againAfterBranch.spawns, 0, 'the list was not kept after being read again')
// A linked worktree puts `worktree list` back on git: one for the list, one for
// the worktree list, and nothing per folder.
assert.equal(readings.withLinked.spawns, 2, `a linked worktree cost ${readings.withLinked.spawns} git processes`)
assert.equal(readings.withLinked.worktrees.length, 2, 'the linked worktree is missing from the menu')

console.log(
  `[branch-menu] PASS the first open is ${readings.first.spawns} processes (${readings.first.ms} ms) ` +
    `instead of 3, a re-open ${readings.reopen.spawns} (${readings.reopen.ms} ms, the list kept) ` +
    `and an edit after it also ${readings.edited.spawns} (no changed-file process is spent), a new branch ` +
    `reads the list again (${readings.afterBranch.spawns} then ${readings.againAfterBranch.spawns}), and a ` +
    `linked worktree puts the worktree list back on git (${readings.withLinked.spawns} for two worktrees)`
)
