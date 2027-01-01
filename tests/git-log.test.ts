/**
 * What the change graph reads from git.
 *
 * The dialog draws branches, tags and remotes, so the main process has to hand
 * it full hashes, parents and the refs that point at each commit — not just the
 * abbreviated log line the commit form needs. These tests run against a real
 * repository because the shapes come from `git log`, `for-each-ref` and
 * `rev-parse`, which cannot be mocked into proving anything.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { GitCommit } from '../src/shared/types'
import { getGitStats, orderParentsAfterChildren, readChangeGraph, readLog, stopGitHelpers } from '../src/main/git'

function fixture(): {
  root: string
  git: (...args: string[]) => string
  write: (file: string, body: string) => void
  commit: (subject: string) => string
  cleanup: () => Promise<void>
} {
  const temp = realpathSync(os.tmpdir())
  const root = mkdtempSync(path.join(temp, 'pi-desktop-git-log-test-'))
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git('init', '--quiet', '--initial-branch=main')
  git('config', 'user.name', 'Pi Desktop test')
  git('config', 'user.email', 'pi-desktop-test@example.invalid')
  const write = (file: string, body: string) => writeFileSync(path.join(root, file), body)
  const commit = (subject: string) => {
    git('add', '.')
    git('commit', '-qm', subject)
    return git('rev-parse', 'HEAD').trim()
  }
  return {
    root,
    git,
    write,
    commit,
    cleanup: async () => {
      const target = realpathSync(root)
      assert.equal(path.dirname(target), temp)
      assert.ok(path.basename(target).startsWith('pi-desktop-git-log-test-'))
      // A readLog the test ran warms the diff-tree child, and it holds the
      // fixture until it is stopped; Windows refuses the delete while it does,
      // and releases the handles a moment after the kill — hence the retries.
      await stopGitHelpers()
      await rm(target, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    }
  }
}

test('the change graph reads every ref, its parents and the chips that label it', async () => {
  const { root, git, write, commit, cleanup } = fixture()
  try {
    write('a.txt', 'a\n')
    const first = commit('first')
    write('b.txt', 'b\n')
    const second = commit('second')
    git('tag', '-a', 'v1.0.0', '-m', 'release one')
    git('checkout', '-q', '-b', 'feature/graph')
    write('c.txt', 'c\n')
    const side = commit('side work')
    git('checkout', '-q', 'main')
    write('d.txt', 'd\n')
    const fourth = commit('fourth')
    git('merge', '--no-ff', 'feature/graph', '-m', "Merge commit 'feature/graph'")
    const merge = git('rev-parse', 'HEAD').trim()
    // Remote-tracking refs without a remote, the way a clone leaves them.
    git('update-ref', 'refs/remotes/origin/main', merge)
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    git('update-ref', 'refs/remotes/origin/feature', side)
    // A branch that is not merged: the graph shows it, the commit form does not.
    git('checkout', '-q', '-b', 'unmerged')
    write('e.txt', 'e\n')
    const unmerged = commit('unmerged work')
    git('checkout', '-q', 'main')

    const graph = await readChangeGraph(root, 50)
    const byHash = new Map(graph.map((entry) => [entry.fullHash, entry]))
    const tip = byHash.get(merge)
    assert.ok(tip, 'the merge commit is in the graph')
    assert.deepEqual(tip.parents, [fourth, side], 'both parents, first parent first')
    assert.equal(tip.hash, merge.slice(0, 7), 'the short hash is the one git abbreviates')
    assert.deepEqual(
      tip.refs.map((ref) => `${ref.kind}:${ref.name}`),
      ['branch:main', 'head:HEAD', 'remote:origin/HEAD', 'remote:origin/main'],
      'branch, then HEAD, then remotes, alphabetically'
    )
    assert.deepEqual(
      byHash.get(second)?.refs.map((ref) => `${ref.kind}:${ref.name}`),
      ['tag:v1.0.0'],
      'an annotated tag labels the commit it peels to'
    )
    assert.deepEqual(
      byHash.get(unmerged)?.refs.map((ref) => `${ref.kind}:${ref.name}`),
      ['branch:unmerged'],
      'an unmerged branch tip carries its own chip'
    )
    assert.ok(byHash.has(side), 'a branch tip that is not on main still shows')

    const mergeIndex = graph.findIndex((entry) => entry.fullHash === merge)
    const fourthIndex = graph.findIndex((entry) => entry.fullHash === fourth)
    const sideIndex = graph.findIndex((entry) => entry.fullHash === side)
    assert.ok(mergeIndex < fourthIndex && mergeIndex < sideIndex, 'a parent is never listed above its child')

    for (const entry of graph) {
      assert.equal(entry.fullHash.length, 40, 'parents and lanes are matched by the full object name')
      assert.equal(entry.hash, entry.fullHash.slice(0, 7))
      for (const parent of entry.parents) assert.equal(parent.length, 40)
    }

    const log = await readLog(root, 50)
    const logHashes = new Set(log.map((entry) => entry.fullHash))
    assert.ok(logHashes.has(merge))
    assert.ok(!logHashes.has(unmerged), 'readLog still lists the checked-out branch only')
    assert.ok(logHashes.has(first))
    assert.deepEqual(log[0].refs, [], 'the commit form does not ask for chips')
    assert.ok(log[0].parents.length > 0, 'the log rows carry their parents too')
  } finally {
    await cleanup()
  }
})

test('an empty folder and a folder without commits read as an empty graph', async () => {
  const { root, cleanup } = fixture()
  try {
    assert.deepEqual(await readChangeGraph(root, 10), [])
    assert.deepEqual(await readLog(root, 10), [])
    assert.deepEqual(await readChangeGraph('', 10), [])
  } finally {
    await cleanup()
  }
})


test('a parent another ref still points at is listed after its child', async () => {
  const { root, git, write, cleanup } = fixture()
  try {
    const commitAt = (subject: string, when: string) => {
      write(`${subject}.txt`, `${subject}\n`)
      git('add', '.')
      execFileSync('git', ['-C', root, 'commit', '-qm', subject], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when }
      })
      return git('rev-parse', 'HEAD').trim()
    }
    commitAt('base', '2020-01-01T00:00:00Z')
    const parent = commitAt('parent', '2030-01-01T00:00:00Z')
    const child = commitAt('child', '2020-06-01T00:00:00Z')
    // Another ref still points at the parent, and its clock runs ahead of the
    // child's — a rebase, an amend or a skewed machine. The walk starts from
    // both tips and prints the newer one first, so the parent lands above its
    // child: the one order a lane cannot draw.
    git('branch', 'stale', parent)

    const printed = git(
      'log',
      '-n50',
      '--branches',
      '--remotes',
      '--tags',
      'HEAD',
      '--pretty=format:%H'
    )
      .split('\n')
      .filter(Boolean)
    assert.equal(printed[0], parent, 'the default order really does list the parent first')

    const graph = await readChangeGraph(root, 50)
    const order = graph.map((entry) => entry.fullHash)
    assert.ok(
      order.indexOf(child) < order.indexOf(parent),
      'the graph lists the child before the parent it names'
    )
    assert.deepEqual(graph.find((entry) => entry.fullHash === child)?.parents, [parent])
    assert.deepEqual(
      graph.find((entry) => entry.fullHash === parent)?.refs.map((ref) => `${ref.kind}:${ref.name}`),
      ['branch:stale'],
      'the parent keeps the chip that points at it'
    )
  } finally {
    await cleanup()
  }
})

test('ordering a window lists no parent before its child', () => {
  const entry = (name: string, date: number, parents: string[] = []): GitCommit => ({
    hash: name.slice(0, 7),
    fullHash: name.repeat(40),
    subject: name,
    author: 'a',
    date,
    parents,
    refs: []
  })
  const order = (commits: GitCommit[]) =>
    orderParentsAfterChildren(commits).map((commit) => commit.subject)

  // git printed the parent first: a skewed clock, not a broken history.
  const parent = entry('p', 3_000)
  const child = entry('c', 2_000, [parent.fullHash])
  assert.deepEqual(order([parent, child]), ['c', 'p'])

  // A merge: every parent waits for the child that names it.
  const left = entry('l', 1_000)
  const right = entry('r', 1_500)
  const merge = entry('m', 2_000, [left.fullHash, right.fullHash])
  assert.deepEqual(order([left, right, merge]), ['m', 'r', 'l'])

  // A parent outside the window constrains nothing, exactly as it does not
  // constrain `git log`: the window stays as it was printed.
  const outside = entry('o', 9_000)
  const tip = entry('t', 1_000, [outside.fullHash])
  assert.deepEqual(order([tip]), ['t'])

  // A plain history is already ordered, and stays newest first.
  const plain = [entry('a', 3_000, ['b'.repeat(40)]), entry('b', 2_000, ['c'.repeat(40)]), entry('c', 1_000)]
  assert.deepEqual(order(plain), ['a', 'b', 'c'])

  // Commits that share a timestamp keep the order git printed them in.
  const tied = [entry('x', 1_000), entry('y', 1_000)]
  assert.deepEqual(order(tied), ['x', 'y'])

  // A cycle cannot exist in a git history; a window that has one keeps every
  // row rather than dropping one.
  const loopA = entry('a', 1_000, ['b'.repeat(40)])
  const loopB = entry('b', 2_000, ['a'.repeat(40)])
  assert.deepEqual(order([loopA, loopB]).sort(), ['a', 'b'])
})

test('the graph honours its limit', async () => {
  const { root, write, commit, cleanup } = fixture()
  try {
    for (const name of ['one', 'two', 'three']) {
      write(`${name}.txt`, `${name}\n`)
      commit(name)
    }
    const graph = await readChangeGraph(root, 2)
    assert.equal(graph.length, 2)
    assert.equal(graph[0].subject, 'three')
    assert.equal(graph[1].subject, 'two')

    // Growing/shrinking pages under the same ref signature preserve cached page counts,
    // and concurrent uncached calls coalesce.
    const beforeCoalesce = getGitStats().spawns
    const [g1, g2] = await Promise.all([readChangeGraph(root, 3), readChangeGraph(root, 3)])
    assert.equal(g1.length, 3)
    assert.deepEqual(g1, g2)
    const coalesceSpawns = getGitStats().spawns - beforeCoalesce

    const beforeSmallerPage = getGitStats().spawns
    const smallerAgain = await readChangeGraph(root, 2)
    assert.equal(getGitStats().spawns - beforeSmallerPage, 0, 'caching larger page must preserve prior page sizes')
    assert.equal(smallerAgain.length, 2)
    assert.ok(coalesceSpawns <= 3, `concurrent readChangeGraph should coalesce spawns (saw ${coalesceSpawns})`)
  } finally {
    await cleanup()
  }
})

test('graph ordering preserves ready ties and checks both date and ancestry', () => {
  const row = (hash: string, date: number, ...parents: string[]): GitCommit => ({
    hash, fullHash: hash, date, parents, author: 'a', subject: hash, refs: []
  })
  const merge = row('merge', 3, 'left', 'right')
  const left = row('left', 2, 'outside')
  const right = row('right', 2)
  const input = [merge, right, left]
  const result = orderParentsAfterChildren(input)
  assert.deepEqual(result, input)
  assert.notEqual(result, input)
  const newer = row('newer', 4)
  assert.deepEqual(orderParentsAfterChildren([...input, newer]), [newer, ...input])
  const olderChild = row('child', 1, 'left')
  assert.deepEqual(orderParentsAfterChildren([...input, olderChild]), [merge, right, olderChild, left])
})

test('ordering handles 2000 out-of-order commits in topological order', () => {
  const count = 2000
  const hash = (i: number) => i.toString(16).padStart(40, '0')
  const commits: GitCommit[] = []
  // Emit oldest/parents first with reversed timestamps to stress the heap sort.
  for (let i = 0; i < count; i += 1) {
    commits.push({
      hash: hash(i).slice(0, 7),
      fullHash: hash(i),
      subject: `c-${i}`,
      author: 'a',
      date: (count - i) * 1000,
      parents: i > 0 ? [hash(i - 1)] : [],
      refs: []
    })
  }
  const ordered = orderParentsAfterChildren(commits)
  assert.equal(ordered.length, count)
  assert.equal(ordered[0].fullHash, hash(count - 1))
  assert.equal(ordered[count - 1].fullHash, hash(0))
})
