import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, utimesSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { getGitStats, readCommitDetail, readCommitFileDiff, readCommitPatch, readFileDiff, stopGitHelpers } from '../src/main/git'
import { getDiffTreeStats } from '../src/main/git-diff-tree'

/**
 * A file's worktree diff is kept while HEAD, the index and the file are unchanged.
 *
 * The Inspector and the Review page both ask for it, and a tab switch remounts the
 * page that asked: reading it again started `git status` and `git show HEAD:<path>`
 * (two processes, 150–200 ms each on the developer's machine) for a file nobody
 * changed. An edit, a stage or a commit moves the signature and reads again.
 */

function fixture(): { root: string; git: (...args: string[]) => string; cleanup: () => Promise<void> } {
  const temp = realpathSync(os.tmpdir())
  const root = mkdtempSync(path.join(temp, 'pi-desktop-diff-cache-test-'))
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git('init', '--quiet')
  git('config', 'user.name', 'Pi Desktop test')
  git('config', 'user.email', 'pi-desktop-test@example.invalid')
  writeFileSync(path.join(root, 'tracked.txt'), 'one\ntwo\nthree\n')
  git('add', '.')
  git('commit', '-qm', 'first')
  return {
    root,
    git,
    cleanup: async (): Promise<void> => {
      const target = realpathSync(root)
      assert.equal(path.dirname(target), temp)
      assert.ok(path.basename(target).startsWith('pi-desktop-diff-cache-test-'))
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

test('a file diff is read once, and an edit or a stage reads it again', async () => {
  const { root, git, cleanup } = fixture()
  try {
    const file = path.join(root, 'tracked.txt')
    writeFileSync(file, 'one\ntwo\nthree\nfour\n')
    const first = await readCost(() => readFileDiff(root, file))
    assert.ok(first.value.newText.includes('four'), 'the edit is in the diff')
    assert.equal(first.value.oldText, 'one\ntwo\nthree\n')
    assert.ok(first.spawns > 0, 'the first read starts git')

    const again = await readCost(() => readFileDiff(root, file))
    assert.equal(again.spawns, 0, 'asking again started a process')
    assert.deepEqual(again.value, first.value)

    // An untracked file has one side and one process, and is kept the same way.
    const newFile = path.join(root, 'new.txt')
    writeFileSync(newFile, 'brand new\n')
    const untracked = await readCost(() => readFileDiff(root, newFile))
    assert.equal(untracked.value.untracked, true)
    const untrackedAgain = await readCost(() => readFileDiff(root, newFile))
    assert.equal(untrackedAgain.spawns, 0, 'asking again for the untracked file started a process')
    assert.deepEqual(untrackedAgain.value, untracked.value)

    // An edit moves the signature (the mtime is bumped: a write inside one
    // timestamp tick keeps the one the signature compares).
    const future = new Date(Date.now() + 2000)
    writeFileSync(file, 'one\ntwo\nthree\nfour\nfive\n')
    utimesSync(file, future, future)
    const edited = await readCost(() => readFileDiff(root, file))
    assert.ok(edited.spawns > 0, 'an edited file was answered from a stale reading')
    assert.ok(edited.value.newText.includes('five'))

    // Staging moves it through the index, without touching the file.
    git('add', 'tracked.txt')
    const staged = await readCost(() => readFileDiff(root, file))
    assert.ok(staged.spawns > 0, 'a staged file was answered from a stale reading')
    assert.notEqual(staged.value.status, edited.value.status)

    // A commit moves HEAD.
    git('commit', '-qm', 'second')
    writeFileSync(file, 'one\ntwo\nthree\nfour\nfive\nsix\n')
    const afterCommit = await readCost(() => readFileDiff(root, file))
    assert.ok(afterCommit.spawns > 0, 'a commit did not invalidate the reading')
    assert.ok(afterCommit.value.newText.includes('six'))
  } finally {
    await cleanup()
  }
})

test('commit metadata skips eager patch generation, loads commit patches lazily, and coalesces concurrent commit reads', async () => {
  const { root, git, cleanup } = fixture()
  try {
    const file = path.join(root, 'tracked.txt')
    writeFileSync(file, 'one\ntwo\nthree\nfour\n')
    git('add', 'tracked.txt')
    git('commit', '-qm', 'second')
    const hash = git('rev-parse', 'HEAD').trim()

    const readsBefore = getDiffTreeStats().reads
    const beforeDetail = await readCost(() =>
      Promise.all([
        readCommitDetail(root, hash, { includePatch: false }),
        readCommitDetail(root, hash, { includePatch: false })
      ])
    )
    // The warm `diff-tree` child answers a commit without a process, and the two
    // concurrent callers share the one in-flight read: one reply, not two.
    assert.equal(beforeDetail.spawns, 0, 'a commit read started a git process')
    assert.equal(
      getDiffTreeStats().reads - readsBefore,
      1,
      'two concurrent callers did not share one warm reply'
    )
    assert.equal(beforeDetail.value[0]?.patch, '')
    assert.deepEqual(beforeDetail.value[0], beforeDetail.value[1])
    assert.equal(beforeDetail.value[0]?.files[0]?.path, 'tracked.txt')

    const firstPatch = await readCost(() =>
      Promise.all([readCommitPatch(root, hash), readCommitPatch(root, hash)])
    )
    // The warm child carries the patch with the commit, so the lazy read is warm too.\n    assert.equal(firstPatch.spawns, 0, 'a lazy commit patch started a git process')
    assert.match(firstPatch.value[0]?.text ?? '', /\+four/)

    const cachedPatch = await readCost(() => readCommitPatch(root, hash))
    assert.equal(cachedPatch.spawns, 0, 'repeated commit patch hits commitCache')
    assert.equal(cachedPatch.value?.text, firstPatch.value[0]?.text)

    const concurrentFileDiff = await readCost(() =>
      Promise.all([
        readCommitFileDiff(root, hash, 'tracked.txt'),
        readCommitFileDiff(root, hash, 'tracked.txt')
      ])
    )
    // One name-status read for the commit; the parent commit and both sides come
    // from the warm `cat-file` child (`scripts/perf/git-objects.mjs` holds it).
    assert.equal(concurrentFileDiff.spawns, 0, 'concurrent readCommitFileDiff calls started git')
    assert.equal(concurrentFileDiff.value[0]?.newText, 'one\ntwo\nthree\nfour\n')
  } finally {
    await cleanup()
  }
})
