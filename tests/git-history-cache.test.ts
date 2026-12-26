import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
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
  stageFile, stopGitHelpers } from '../src/main/git'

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

function fixture(): { root: string; git: (...args: string[]) => string; cleanup: () => Promise<void> } {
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
    cleanup: async (): Promise<void> => {
      const target = realpathSync(root)
      assert.equal(path.dirname(target), temp)
      assert.ok(path.basename(target).startsWith('pi-desktop-history-test-'))
      // A warm `cat-file` child holds this repository until it is stopped, and
      // Windows refuses a delete while it does.
      await stopGitHelpers()
      await rm(target, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    }
  }
}

/** What one read cost in git processes, and what it returned. */
async function readCost<T>(read: () => Promise<T>): Promise<{ value: T; spawns: number }> {
  const before = getGitStats().spawns
  const value = await read()
  return { value, spawns: getGitStats().spawns - before }
}

test('a file whose name looks like a patch header still splits into rows and patch', async () => {
  const { root, git, cleanup } = fixture()
  try {
    // The rows and the patch come from one read now, and the split walks the
    // NUL-framed rows instead of searching for `diff --git` — so a file called
    // `diff --git …` is a file, not the start of the patch.
    const name = 'diff --git trick.txt'
    writeFileSync(path.join(root, name), 'only one line\n')
    git('add', '.')
    git('commit', '-qm', 'a name that looks like a header')
    const hash = git('rev-parse', 'HEAD').trim()

    const detail = await readCommitDetail(root, hash)
    assert.equal(detail?.files.length, 1)
    assert.equal(detail?.files[0]?.path, name)
    assert.equal(detail?.files[0]?.status, 'A')
    assert.equal(detail?.files[0]?.added, 1)
    assert.equal(detail?.patch, git('show', '--no-color', '--format=', '-M', hash))
  } finally {
    await cleanup()
  }
})

test('history retains recently used roots and pages when older readings are evicted', async () => {
  const { root, cleanup } = fixture()
  try {
    const roots = Array.from({ length: 17 }, (_, index) => {
      const folder = path.join(root, String(index))
      mkdirSync(folder)
      return folder
    })
    for (const folder of roots.slice(0, 16)) await readLog(folder)
    assert.equal((await readCost(() => readLog(roots[0]))).spawns, 0)
    await readLog(roots[16])
    assert.equal((await readCost(() => readLog(roots[0]))).spawns, 0)
    assert.equal((await readCost(() => readLog(roots[1]))).spawns, 1)

    for (let size = 1; size <= 16; size++) await readLog(root, size)
    assert.equal((await readCost(() => readLog(root, 1))).spawns, 0)
    await readLog(root, 17)
    assert.equal((await readCost(() => readLog(root, 1))).spawns, 0)
    assert.equal((await readCost(() => readLog(root, 2))).spawns, 1)
  } finally {
    await cleanup()
  }
})

test('a change graph notices an in-place tag move in the final partial batch', async () => {
  const { root, git, cleanup } = fixture()
  try {
    const first = git('rev-parse', 'HEAD').trim()
    git('commit', '--allow-empty', '-qm', 'second')
    const second = git('rev-parse', 'HEAD').trim()
    const tags = path.join(root, '.git', 'refs', 'tags')
    for (let i = 100; i <= 134; i++) writeFileSync(path.join(tags, String(i)), first + '\n')
    const initial = await readChangeGraph(root)
    assert.equal(initial.find(row => row.fullHash === first)?.refs?.filter(ref => ref.kind === 'tag').length, 35)
    assert.equal((await readCost(() => readChangeGraph(root))).spawns, 0)
    const last = path.join(tags, '134')
    writeFileSync(last, second + '\n')
    utimesSync(last, 1000000000, 1000000000)
    const moved = await readCost(() => readChangeGraph(root))
    assert.ok(moved.spawns > 0)
    assert.ok(moved.value.find(row => row.fullHash === second)?.refs?.some(ref => ref.name === '134'))
  } finally {
    await cleanup()
  }
})

test('a log is kept while the refs are unchanged, and reread when a commit moves them', async () => {
  const { root, cleanup } = fixture()
  try {
    const burst = await readCost(() => Promise.all(Array.from({ length: 8 }, () => readLog(root, 20))))
    assert.equal(burst.spawns, 1, 'concurrent cold reads share one git log')
    const first = burst.value[0]
    assert.equal(first.length, 1)
    for (const rows of burst.value) assert.deepEqual(rows, first)

    const second = await readCost(() => readLog(root, 20))
    assert.deepEqual(second.value, first)
    assert.equal(second.spawns, 0, 'the second read started a process')

    // Staging is not history: the log is still what it was, and still free.
    writeFileSync(path.join(root, 'another.txt'), 'three\n')
    await stageFile(root, 'another.txt')
    const afterStage = await readCost(() => readLog(root, 20))
    assert.deepEqual(afterStage.value, first)
    assert.equal(afterStage.spawns, 0, 'staging invalidated the log')

    // A commit moves the branch, which is the signature.
    await commitWorkingTree(root, 'second', true)
    const afterCommit = await readCost(() => readLog(root, 20))
    assert.equal(afterCommit.value.length, 2)
    assert.equal(afterCommit.value[0]?.subject, 'second')
    assert.ok(afterCommit.spawns > 0, 'the commit did not invalidate the log')

    // A window size is its own reading: asking for more reads.
    const windows = await readCost(() => Promise.all([readLog(root, 1), readLog(root, 40), readLog(root, 1)]))
    assert.deepEqual(windows.value[0], afterCommit.value.slice(0, 1))
    assert.deepEqual(windows.value[1], afterCommit.value)
    assert.deepEqual(windows.value[2], windows.value[0])
    assert.equal(windows.spawns, 2, 'only matching windows share an in-flight read')
  } finally {
    await cleanup()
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
    await cleanup()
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
    // A commit is read through the warm `diff-tree` child: no process at all.
    assert.equal(first.spawns, 0, 'the first read started git')
    const again = await readCost(() => readCommitDetail(root, hash))
    assert.equal(again.spawns, 0, 're-opening the commit started a process')
    assert.deepEqual(again.value, first.value)

    // A file inside the commit: two revisions of one path, immutable as well.
    const fileFirst = await readCost(() => readCommitFileDiff(root, hash, 'tracked.txt'))
    assert.ok(fileFirst.value, 'the file diff was read')
    // Both sides come from the object child, and the rename map from the commit
    // the dialog read first: a file in a commit starts nothing.
    assert.equal(fileFirst.spawns, 0, 'the first file read started git')
    const fileAgain = await readCost(() => readCommitFileDiff(root, hash, 'tracked.txt'))
    assert.equal(fileAgain.spawns, 0, 're-opening the file started a process')
    assert.deepEqual(fileAgain.value, fileFirst.value)

    // A different commit is a different reading.
    const missing = await readCost(() => readCommitDetail(root, '0123456789012345678901234567890123456789'))
    assert.equal(missing.value, null)
    assert.ok(missing.spawns > 0, 'a commit that does not exist is asked for')
  } finally {
    await cleanup()
  }
})
