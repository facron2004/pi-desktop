import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { addWorktree, createBranch, getGitStats, readBranches, readStatus, readFileDiff, removeWorktree, switchBranch } from '../src/main/git'
import { stopGitObjectHelpers } from '../src/main/git-objects'

function createTempDir(prefix: string): { dir: string; cleanup: () => Promise<void> } {
  const temp = realpathSync(os.tmpdir())
  const dir = mkdtempSync(path.join(temp, prefix))
  return {
    dir,
    cleanup: async (): Promise<void> => {
      try {
        // A warm `cat-file` child holds the repository until it is stopped.
        await stopGitObjectHelpers()
        await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
      } catch {
        /* ignore */
      }
    }
  }
}

function gitRepoFixture(): { root: string; git: (...args: string[]) => string; cleanup: () => void } {
  const { dir: root, cleanup } = createTempDir('pi-desktop-git-branch-test-')
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git('init', '--quiet')
  git('config', 'user.name', 'Pi Desktop test')
  git('config', 'user.email', 'test@example.invalid')
  return { root, git, cleanup }
}

test('readBranches returns { isRepo: false } on non-git directories without throwing', async () => {
  const { dir, cleanup } = createTempDir('pi-desktop-nongit-test-')
  try {
    const result = await readBranches(dir)
    assert.equal(result.isRepo, false)
    assert.equal(result.detached, false)
    assert.deepEqual(result.branches, [])
    assert.deepEqual(result.worktrees, [])
  } finally {
    await cleanup()
  }
})

test('readBranches returns { isRepo: false } on empty root path', async () => {
  const result = await readBranches('')
  assert.equal(result.isRepo, false)
  assert.equal(result.detached, false)
  assert.deepEqual(result.branches, [])
  assert.deepEqual(result.worktrees, [])
})

test('readBranches returns { isRepo: true } and active branches on a real git repository', async () => {
  const { root, git, cleanup } = gitRepoFixture()
  try {
    writeFileSync(path.join(root, 'file.txt'), 'hello world\n')
    git('add', 'file.txt')
    git('commit', '-qm', 'initial commit')

    const result = await readBranches(root)
    assert.equal(result.isRepo, true)
    assert.ok(result.branches.length > 0)
    assert.ok(result.current)
    assert.equal(result.detached, false)
  } finally {
    await cleanup()
  }
})

test('the branch menu reads the worktree root and HEAD from disk, and a detached HEAD has no branch', async () => {
  const { root, git, cleanup } = gitRepoFixture()
  try {
    writeFileSync(path.join(root, 'file.txt'), 'hello world\n')
    git('add', 'file.txt')
    git('commit', '-qm', 'initial commit')

    const started = getGitStats().spawns
    const attached = await readBranches(root)
    // The list (`for-each-ref`), the worktrees (`worktree list`) and the current
    // worktree's dirty count are processes; the worktree root — which is the
    // `.git` walk — and the branch — which is `.git/HEAD` — are not.
    assert.equal(getGitStats().spawns - started, 3)
    assert.equal(attached.current, git('branch', '--show-current').trim())
    assert.equal(attached.detached, false)
    assert.equal(attached.branches.find((branch) => branch.current)?.name, attached.current)

    git('checkout', '--quiet', '--detach', 'HEAD')
    const detached = await readBranches(root)
    assert.equal(detached.isRepo, true)
    assert.equal(detached.detached, true)
    assert.equal(detached.current, undefined)
    assert.ok(detached.branches.every((branch) => branch.current === false))
  } finally {
    await cleanup()
  }
})

test('switching to a deleted branch cannot restore a tracked file of the same name', async (t) => {
  const { root, git, cleanup } = gitRepoFixture()
  t.after(cleanup)
  const file = path.join(root, 'topic')
  writeFileSync(file, 'original\n')
  git('add', 'topic')
  git('commit', '-qm', 'initial')
  const originalBranch = git('symbolic-ref', '--short', 'HEAD').trim()
  git('branch', 'topic')
  assert.equal((await switchBranch(root, 'topic')).ok, true)
  assert.equal(git('symbolic-ref', '--short', 'HEAD').trim(), 'topic')
  assert.equal((await switchBranch(root, originalBranch)).ok, true)
  git('branch', '-d', 'topic')
  writeFileSync(file, 'staged\n')
  git('add', 'topic')
  writeFileSync(file, 'unsaved work\n')

  const result = await switchBranch(root, 'topic')
  assert.equal(readFileSync(file, 'utf8'), 'unsaved work\n')
  assert.equal(git('show', ':topic'), 'staged\n')
  assert.equal(git('symbolic-ref', '--short', 'HEAD').trim(), originalBranch)
  assert.equal(result.ok, false)
})

test('removeWorktree stops its runtime only after validating the registered target', async () => {
  const { root, git, cleanup } = gitRepoFixture()
  const worktree = path.join(path.dirname(root), `${path.basename(root)}-secondary`)
  try {
    writeFileSync(path.join(root, 'file.txt'), 'initial\n')
    git('add', 'file.txt')
    git('commit', '-qm', 'initial commit')
    const added = await addWorktree(root, worktree, 'secondary', true)
    assert.equal(added.ok, true)
    assert.equal(added.path, worktree)

    let invalidTargetStopped = false
    const invalid = await removeWorktree(root, path.join(root, 'not-a-worktree'), async () => {
      invalidTargetStopped = true
      return { ok: false }
    })
    assert.equal(invalid.ok, false)
    assert.equal(invalidTargetStopped, false)

    const unexpectedStop = async () => assert.fail('an ineligible worktree must leave its processes running')
    const untracked = path.join(worktree, 'draft.txt')
    writeFileSync(untracked, 'keep this draft')
    const dirty = await removeWorktree(root, worktree, unexpectedStop)
    assert.equal(dirty.ok, false)
    assert.match(dirty.error ?? '', /uncommitted changes/)
    assert.equal(existsSync(untracked), true)
    unlinkSync(untracked)

    git('worktree', 'lock', '--reason', 'external device', worktree)
    const locked = await removeWorktree(root, worktree, unexpectedStop)
    assert.equal(locked.ok, false)
    assert.match(locked.error ?? '', /locked/i)
    git('worktree', 'unlock', worktree)

    const main = await removeWorktree(worktree, root, unexpectedStop)
    assert.equal(main.ok, false)
    assert.match(main.error ?? '', /main worktree/i)

    let stoppedPath: string | undefined
    let runtimeStopped = false
    const removalSteps: string[] = []
    const removed = await removeWorktree(root, path.relative(root, worktree), async (target, remove) => {
      stoppedPath = target
      removalSteps.push('stop')
      runtimeStopped = true
      assert.equal(existsSync(target), true)
      removalSteps.push('lock')
      assert.equal(target, worktree)
      assert.equal(runtimeStopped, true, 'stop the target runtime before taking its write lock')
      const result = await remove()
      removalSteps.push('remove')
      return result
    })
    assert.equal(removed.ok, true)
    assert.equal(stoppedPath, worktree)
    assert.deepEqual(removalSteps, ['stop', 'lock', 'remove'])
    assert.equal(existsSync(worktree), false)
  } finally {
    rmSync(worktree, { recursive: true, force: true })
    await cleanup()
  }
})

test('addWorktree rejects a project-local target whose name begins with two dots', async () => {
  const { root, git, cleanup } = gitRepoFixture()
  const target = path.join(root, '..nested-worktree')
  try {
    writeFileSync(path.join(root, 'file.txt'), 'initial\n')
    git('add', 'file.txt')
    git('commit', '-qm', 'initial commit')

    const result = await addWorktree(root, target, 'nested-worktree', true)
    assert.deepEqual(result, {
      ok: false,
      error: 'The worktree has to be outside the project folder.'
    })
    assert.equal(existsSync(target), false)
  } finally {
    rmSync(target, { recursive: true, force: true })
    await cleanup()
  }
})

test('countUntracked bounds reading: large files > 512KB count as 1 line without reading whole file', async () => {
  const { root, cleanup } = gitRepoFixture()
  try {
    // Normal small untracked file (3 lines)
    writeFileSync(path.join(root, 'small.txt'), 'line 1\nline 2\nline 3\n')

    // Large untracked file (> 512 KB, e.g. 600 KB)
    const largeSize = 600 * 1024
    const largeBuffer = Buffer.alloc(largeSize, 0x61) // 'a'
    writeFileSync(path.join(root, 'large.txt'), largeBuffer)

    const status = await readStatus(root)
    const fileMap = new Map(status.files.map((f) => [f.path, f]))

    // Small file lines counted accurately
    const smallFile = fileMap.get('small.txt')
    assert.ok(smallFile)
    assert.equal(smallFile.added, 3)

    // Large file bounded to 1 line count per specification
    const largeFile = fileMap.get('large.txt')
    assert.ok(largeFile)
    assert.equal(largeFile.added, 1)
  } finally {
    await cleanup()
  }
})

test('readFileDiff treats large file > 2MB gracefully as binary', async () => {
  const { root, cleanup } = gitRepoFixture()
  try {
    const hugeSize = 2.5 * 1024 * 1024 // 2.5MB > MAX_DIFF_FILE_BYTES (2MB)
    const hugeBuffer = Buffer.alloc(hugeSize, 0x78) // 'x'
    const hugePath = 'huge-file.txt'
    writeFileSync(path.join(root, hugePath), hugeBuffer)

    const diff = await readFileDiff(root, hugePath)
    assert.equal(diff.binary, true)
    assert.equal(diff.oldText, '')
    assert.equal(diff.newText, '')
  } finally {
    await cleanup()
  }
})

test('readFileDiff does not follow a directory link outside the repository', async (t) => {
  const { root, cleanup } = gitRepoFixture()
  const outside = mkdtempSync(path.join(path.dirname(root), 'pi-desktop-git-outside-'))
  try {
    writeFileSync(path.join(outside, 'secret.txt'), 'private external content\n')
    try {
      symlinkSync(outside, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
        t.diagnostic(`directory links are unavailable (${code})`)
        return
      }
      throw error
    }

    const diff = await readFileDiff(root, path.join('linked', 'secret.txt'))
    assert.equal(diff.newText, '')
    assert.doesNotMatch(diff.newText, /private external content/)
  } finally {
    await cleanup()
    rmSync(outside, { recursive: true, force: true })
  }
})

test('readFileDiff does not read a hard link to a file outside the repository', async (t) => {
  const { root, cleanup } = gitRepoFixture()
  const outside = path.join(path.dirname(root), `${path.basename(root)}-private.txt`)
  try {
    writeFileSync(outside, 'private external content\n')
    try {
      linkSync(outside, path.join(root, 'alias.txt'))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP' || code === 'EXDEV') {
        t.skip(`hard links are unavailable (${code})`)
        return
      }
      throw error
    }

    const diff = await readFileDiff(root, 'alias.txt')
    assert.equal(diff.newText, '')
    assert.doesNotMatch(diff.newText, /private external content/)
  } finally {
    await cleanup()
    rmSync(outside, { force: true })
  }
})

test('readBranches never reuses a pre-write in-flight promise after a git branch mutation', async () => {
  const { root, git, cleanup } = gitRepoFixture()
  try {
    writeFileSync(path.join(root, 'file.txt'), 'initial\n')
    git('add', 'file.txt')
    git('commit', '-qm', 'initial commit')

    const preWrite = readBranches(root)
    const created = await createBranch(root, 'feature/post-write', true)
    assert.equal(created.ok, true)
    const postWrite = readBranches(root)
    assert.notStrictEqual(postWrite, preWrite, 'branch writes must evict pre-write in-flight readBranches promises')
    const [, postResult] = await Promise.all([preWrite, postWrite])
    assert.equal(postResult.current, 'feature/post-write')
    assert.equal(postResult.branches.some((branch) => branch.name === 'feature/post-write'), true)
  } finally {
    await cleanup()
  }
})

test('removeWorktree matches registered worktree paths case-insensitively on Windows', {
  skip: process.platform !== 'win32'
}, async () => {
  const { root, git, cleanup } = gitRepoFixture()
  const worktree = path.join(path.dirname(root), `${path.basename(root)}-CaseWt`)
  try {
    writeFileSync(path.join(root, 'file.txt'), 'initial\n')
    git('add', 'file.txt')
    git('commit', '-qm', 'initial commit')
    const added = await addWorktree(root, worktree, 'case-wt', true)
    assert.equal(added.ok, true)

    const flippedDrive =
      worktree[0] === worktree[0]!.toUpperCase()
        ? worktree[0]!.toLowerCase() + worktree.slice(1)
        : worktree[0]!.toUpperCase() + worktree.slice(1)
    const removed = await removeWorktree(root, flippedDrive)
    assert.equal(removed.ok, true, removed.error)
    assert.equal(existsSync(worktree), false)
  } finally {
    rmSync(worktree, { recursive: true, force: true })
    await cleanup()
  }
})
