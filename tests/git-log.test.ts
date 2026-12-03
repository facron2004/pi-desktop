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
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { readChangeGraph, readLog } from '../src/main/git'

function fixture(): {
  root: string
  git: (...args: string[]) => string
  write: (file: string, body: string) => void
  commit: (subject: string) => string
  cleanup: () => void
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
    cleanup: () => {
      const target = realpathSync(root)
      assert.equal(path.dirname(target), temp)
      assert.ok(path.basename(target).startsWith('pi-desktop-git-log-test-'))
      rmSync(target, { recursive: true, force: true })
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
    cleanup()
  }
})

test('an empty folder and a folder without commits read as an empty graph', async () => {
  const { root, cleanup } = fixture()
  try {
    assert.deepEqual(await readChangeGraph(root, 10), [])
    assert.deepEqual(await readLog(root, 10), [])
    assert.deepEqual(await readChangeGraph('', 10), [])
  } finally {
    cleanup()
  }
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
  } finally {
    cleanup()
  }
})
