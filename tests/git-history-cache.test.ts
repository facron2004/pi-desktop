import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  commitWorkingTree,
  getGitStats,
  readChangeGraph,
  readCommitDetail,
  readCommitFileDiff,
  readLog,
  stageFile
} from '../src/main/git'

/**
 * The commit dialog and the history dialog read history, and a git process start
 * is most of what a read costs (150–200 ms on the developer's machine, measured
 * with `git --version`). A reading is kept while the refs it was read from are
 * unchanged, so re-opening a dialog costs no process at all; a commit, a branch
 * change or a packed-refs rewrite moves the signature and reads again.
 *
 * The counts are the gate: the second read starts no process, and a moved ref
 * starts one.
 */

function fixture(): { root: string; git: (...args: string[]) => string; cleanup: () => void } {
  const temp = realpathSync(os.tmpdir())
  const root = mkdtempSync(path.join(temp, 'pi-desktop-history-test-'))
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git('init', '--quiet')
  git('config', 'user.name', 'Pi Desktop test')
  git('config', 'user.email', 'pi-desktop-test@example.invalid')
  writeFileSync(path.join(root, 'tracked.txt'), 'one\ntwo\n')
  git('add', '.')
  git('commit', '-qm', 'first')
  return {
    root,
    git,
    cleanup: () => {
      const target = realpathSync(root)
      assert.equal(path.dirname(target), temp)
      assert.ok(path.basename(target).startsWith('pi-desktop-history-test-'))
      rmSync(target, { recursive: true, force: true })
    }
  }
}

/** What one read cost in git processes, and what it returned. */
async function readCost<T>(read: () => Promise<T>): Promise<{ value: T; spawns: number }> {
  const before = getGitStats().spawns
  const value = await read()
  return { value, spawns: getGitStats().spawns - before }
}

test('a log is kept while the refs are unchanged, and reread when a commit moves them', async () => {
  const { root, cleanup } = fixture()
  try {
    const first = await readCost(() => readLog(root, 20))
    assert.equal(first.value.length, 1)
    assert.equal(first.spawns, 1, 'the first read starts one git process')

    const second = await readCost(() => readLog(root, 20))
    assert.deepEqual(second.value, first.value)
    assert.equal(second.spawns, 0, 'the second read started a process')

    // Staging is not history: the log is still what it was, and still free.
    writeFileSync(path.join(root, 'another.txt'), 'three\n')
    await stageFile(root, 'another.txt')
    const afterStage = await readCost(() => readLog(root, 20))
    assert.deepEqual(afterStage.value, first.value)
    assert.equal(afterStage.spawns, 0, 'staging invalidated the log')

    // A commit moves the branch, which is the signature.
    await commitWorkingTree(root, 'second', true)
    const afterCommit = await readCost(() => readLog(root, 20))
    assert.equal(afterCommit.value.length, 2)
    assert.equal(afterCommit.value[0]?.subject, 'second')
    assert.ok(afterCommit.spawns > 0, 'the commit did not invalidate the log')

    // A window size is its own reading: asking for more reads.
    const two = await readCost(() => readLog(root, 40))
    assert.deepEqual(two.value, afterCommit.value)
    assert.equal(two.spawns, 1, 'a different window is a different reading')
  } finally {
    cleanup()
  }
})

test('a change graph is kept while the refs are unchanged, and reread when a branch moves', async () => {  const { root, git, cleanup } = fixture()
  try {
    const first = await readCost(() => readChangeGraph(root, 50))
    assert.equal(first.value.length, 1)
    assert.equal(first.value[0]?.refs?.some((ref) => ref.kind === 'head'), true, 'the head ref is on the row')
    assert.ok(first.spawns > 0, 'the first graph read starts git processes')

    const second = await readCost(() => readChangeGraph(root, 50))
    assert.deepEqual(second.value, first.value)
    assert.equal(second.spawns, 0, 'the second graph read started a process')

    // A new branch is a new ref: the graph is read again.
    git('checkout', '-q', '-b', 'feature')
    writeFileSync(path.join(root, 'tracked.txt'), 'one\ntwo\nthree\n')
    git('commit', '-qam', 'on a branch')
    const third = await readCost(() => readChangeGraph(root, 50))
    assert.equal(third.value.length, 2)
    assert.equal(third.value[0]?.subject, 'on a branch')
    assert.equal(
      third.value[0]?.refs?.some((ref) => ref.kind === 'branch' && ref.name === 'feature'),
      true,
      'the new branch is labelled'
    )
    assert.ok(third.spawns > 0, 'the branch did not invalidate the graph')
  } finally {
    cleanup()
  }
})

test('a commit is read once: the hash names one tree forever', async () => {
  const { root, git, cleanup } = fixture()
  try {
    writeFileSync(path.join(root, 'tracked.txt'), 'one\ntwo\nthree\n')
    await commitWorkingTree(root, 'second', true)
    const hash = git('rev-parse', 'HEAD').trim()

    const first = await readCost(() => readCommitDetail(root, hash))
    assert.ok(first.value, 'the commit detail was read')
    assert.equal(first.value?.subject, 'second')
    assert.ok(first.spawns > 0, 'the first read starts git')
    const again = await readCost(() => readCommitDetail(root, hash))
    assert.equal(again.spawns, 0, 're-opening the commit started a process')
    assert.deepEqual(again.value, first.value)

    // A file inside the commit: two revisions of one path, immutable as well.
    const fileFirst = await readCost(() => readCommitFileDiff(root, hash, 'tracked.txt'))
    assert.ok(fileFirst.value, 'the file diff was read')
    assert.ok(fileFirst.spawns > 0, 'the first file read starts git')
    const fileAgain = await readCost(() => readCommitFileDiff(root, hash, 'tracked.txt'))
    assert.equal(fileAgain.spawns, 0, 're-opening the file started a process')
    assert.deepEqual(fileAgain.value, fileFirst.value)

    // A different commit is a different reading.
    const missing = await readCost(() => readCommitDetail(root, '0123456789012345678901234567890123456789'))
    assert.equal(missing.value, null)
    assert.ok(missing.spawns > 0, 'a commit that does not exist is asked for')
  } finally {
    cleanup()
  }
})
