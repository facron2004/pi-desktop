import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { getGitStats, readFileDiff } from '../src/main/git'

/**
 * A file's worktree diff is kept while HEAD, the index and the file are unchanged.
 *
 * The Inspector and the Review page both ask for it, and a tab switch remounts the
 * page that asked: reading it again started `git status` and `git show HEAD:<path>`
 * (two processes, 150–200 ms each on the developer's machine) for a file nobody
 * changed. An edit, a stage or a commit moves the signature and reads again.
 */

function fixture(): { root: string; git: (...args: string[]) => string; cleanup: () => void } {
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
    cleanup: () => {
      const target = realpathSync(root)
      assert.equal(path.dirname(target), temp)
      assert.ok(path.basename(target).startsWith('pi-desktop-diff-cache-test-'))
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
    cleanup()
  }
})
