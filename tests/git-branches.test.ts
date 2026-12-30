import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import fsPromises, { rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { addWorktree, createBranch, getGitStats, readBranches, readCommitDetail, readCommitPatch, readStatus, readFileDiff, removeWorktree, switchBranch, stopGitHelpers } from '../src/main/git'

function createTempDir(prefix: string): { dir: string; cleanup: () => Promise<void> } {
  const temp = realpathSync(os.tmpdir())
  const dir = mkdtempSync(path.join(temp, prefix))
  return {
    dir,
    cleanup: async (): Promise<void> => {
      try {
        // A warm `cat-file` child holds the repository until it is stopped.
        await stopGitHelpers()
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
    // The list (`for-each-ref`) is the one process; the worktree root (the
    // `.git` walk), the branch (`.git/HEAD`) and the worktree list (no linked
    // worktree, so `.git/worktrees` says so) are not. The menu reads the working
    // tree from nothing at all: its changed-file badge is the status the app
    // already holds.
    assert.equal(getGitStats().spawns - started, 1)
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

test('a branch list is kept until a ref moves, and a working-tree edit costs nothing', async (t) => {
  const { root, git, cleanup } = gitRepoFixture()
  t.after(cleanup)
  writeFileSync(path.join(root, 'file.txt'), 'one\n')
  git('add', '.')
  git('commit', '-qm', 'base')
  git('branch', 'topic')

  const spawns = async <T>(read: () => Promise<T>): Promise<{ value: T; spawns: number }> => {
    const before = getGitStats().spawns
    const value = await read()
    return { value, spawns: getGitStats().spawns - before }
  }

  // The first open is one process: `for-each-ref`. The worktree list is on disk
  // because `.git/worktrees` is empty, and HEAD's branch is `.git/HEAD`.
  const first = await spawns(() => readBranches(root))
  assert.equal(first.spawns, 1, 'the first open is the branch list alone')
  const head = git('branch', '--show-current').trim()
  assert.deepEqual(
    first.value.branches.map((branch) => branch.name),
    [head, 'topic'].sort(),
    'the list is not what git reports'
  )
  // A re-open keeps the list: nothing costs a process. The menu's changed-file
  // count is the status reading the app already has, never a process of its own
  // (a `dirty` count here was computed on every open and drawn by no surface).
  const reopen = await spawns(() => readBranches(root))
  assert.equal(reopen.spawns, 0, 'a re-open read the list again')
  assert.deepEqual(reopen.value.branches, first.value.branches)
  assert.equal(
    'dirty' in (reopen.value.worktrees[0] ?? {}),
    false,
    'the menu carries a changed-file count nothing draws'
  )
  // An edit is working-tree truth the branch list does not depend on: no ref
  // moved, so the kept list answers and no process is started for it.
  writeFileSync(path.join(root, 'file.txt'), 'one\ntwo\n')
  const edited = await spawns(() => readBranches(root))
  assert.equal(edited.spawns, 0, 'an edit cost a process')
  assert.deepEqual(edited.value.branches, first.value.branches)
  // A ref moves the signature: the list is read again, then kept again.
  git('branch', 'feature')
  const created = await spawns(() => readBranches(root))
  assert.equal(created.spawns, 1, 'a created branch did not move the signature')
  assert.equal(created.value.branches.some((branch) => branch.name === 'feature'), true)
  assert.equal((await spawns(() => readBranches(root))).spawns, 0, 'the list was not kept again')

  // A linked worktree puts `worktree list` back on git, and both folders are
  // reported — the list is read again because the worktrees folder is part of
  // the signature.
  const second = path.join(root, '.second-worktree')
  git('worktree', 'add', '-q', '-b', 'linked', second)
  try {
    const linked = await spawns(() => readBranches(root))
    assert.equal(linked.spawns, 2, 'a linked worktree did not read the worktree list')
    assert.equal(linked.value.worktrees.length, 2, 'the linked worktree is missing')
    assert.equal(linked.value.worktrees.filter((worktree) => worktree.current).length, 1)
  } finally {
    rmSync(second, { recursive: true, force: true })
  }
})

test('readFileDiff refuses outside-worktree and UNC paths before invoking lstat', async (t) => {
  const { root, git, cleanup } = gitRepoFixture()
  t.after(cleanup)
  writeFileSync(path.join(root, 'tracked.txt'), 'ok\n')
  git('add', '.')
  git('commit', '-qm', 'init')

  const lstatPaths: string[] = []
  const origLstat = fsPromises.lstat
  const mocked = t.mock.method(fsPromises, 'lstat', (target: Parameters<typeof origLstat>[0], ...rest: unknown[]) => {
    lstatPaths.push(String(target))
    return (origLstat as (...a: unknown[]) => unknown)(target, ...rest)
  })
  syncBuiltinESMExports()
  try {
    const escaped = await readFileDiff(root, '../outside-probe.txt')
    assert.match(escaped.error ?? '', /outside the project/i)
    const unc = await readFileDiff(root, '\\\\attacker.invalid\\share\\secret.txt')
    assert.match(unc.error ?? '', /outside the project/i)
    assert.equal(
      lstatPaths.some((p) => p.includes('outside-probe') || p.includes('attacker.invalid')),
      false,
      `lstat must never be called on untrusted outside paths: ${lstatPaths.join(', ')}`
    )
  } finally {
    mocked.mock.restore()
    syncBuiltinESMExports()
  }
})

test('readFileDiff refuses readlink on a symlink inside an escaping directory link', async (t) => {
  const { root, cleanup } = gitRepoFixture()
  const outside = mkdtempSync(path.join(path.dirname(root), 'pi-desktop-git-symparent-'))
  try {
    const secretTarget = path.join(outside, 'secret-target.txt')
    writeFileSync(secretTarget, 'secret\n')
    try {
      symlinkSync(secretTarget, path.join(outside, 'inner-link.txt'), 'file')
      symlinkSync(outside, path.join(root, 'linked-dir'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
        t.diagnostic(`symlinks unavailable (${code})`)
        return
      }
      throw error
    }

    const diff = await readFileDiff(root, path.join('linked-dir', 'inner-link.txt'))
    assert.equal(diff.newText, '')
    assert.doesNotMatch(diff.newText, /secret-target/)
  } finally {
    await cleanup()
    rmSync(outside, { recursive: true, force: true })
  }
})

test('readBranches detects a new slashed branch under an already-existing prefix', async (t) => {
  const { root, git, cleanup } = gitRepoFixture()
  t.after(cleanup)
  writeFileSync(path.join(root, 'file.txt'), 'one\n')
  git('add', '.')
  git('commit', '-qm', 'init')
  git('branch', 'feat/alpha')

  const first = await readBranches(root)
  assert.equal(first.branches.some((b) => b.name === 'feat/alpha'), true)
  const beforeSecond = getGitStats().spawns
  const cached = await readBranches(root)
  assert.equal(getGitStats().spawns - beforeSecond, 0)
  assert.equal(cached.branches.some((b) => b.name === 'feat/beta'), false)

  // Creating `feat/beta` only touches `refs/heads/feat/`, not top-level `refs/heads/`.
  git('branch', 'feat/beta')
  const updated = await readBranches(root)
  assert.equal(updated.branches.some((b) => b.name === 'feat/beta'), true)
})

test('readCommitDetail and readCommitPatch accept 64-character SHA-256 commit hashes', async (t) => {
  const { dir: root, cleanup } = createTempDir('pi-desktop-git-sha256-')
  t.after(cleanup)
  const runGit = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    runGit('init', '--quiet', '--object-format=sha256', '-b', 'main')
  } catch {
    t.skip('git on this machine does not support --object-format=sha256')
    return
  }
  runGit('config', 'user.name', 'Pi Desktop test')
  runGit('config', 'user.email', 'test@example.invalid')
  writeFileSync(path.join(root, 'hello.txt'), 'sha256\n')
  runGit('add', '.')
  runGit('commit', '-qm', 'sha256 commit')
  const hash = runGit('rev-parse', 'HEAD').trim()
  assert.equal(hash.length, 64)

  const detail = await readCommitDetail(root, hash)
  assert.ok(detail, 'SHA-256 commit detail must not be rejected by isHash')
  assert.equal(detail.hash, hash)
  assert.equal(detail.subject, 'sha256 commit')

  const patch = await readCommitPatch(root, hash)
  assert.ok(patch, 'SHA-256 commit patch must not be rejected by isHash')
  assert.match(patch.text, /\+sha256/)
})

test('readBranches detects a branch switch inside an existing linked worktree', async (t) => {
  const { root, git, cleanup } = gitRepoFixture()
  const worktree = path.join(path.dirname(root), `${path.basename(root)}-linked-head`)
  t.after(async () => {
    rmSync(worktree, { recursive: true, force: true })
    await cleanup()
  })
  writeFileSync(path.join(root, 'file.txt'), 'init\n')
  git('add', '.')
  git('commit', '-qm', 'initial')
  const added = await addWorktree(root, worktree, 'wt-branch-a', true)
  assert.equal(added.ok, true)

  const initial = await readBranches(root)
  assert.equal(
    initial.worktrees.some((wt) => path.resolve(wt.path) === path.resolve(worktree) && wt.branch === 'wt-branch-a'),
    true
  )
  const beforeCached = getGitStats().spawns
  await readBranches(root)
  assert.equal(getGitStats().spawns - beforeCached, 0, 'unchanged linked worktree should hit branchesCache')

  // Switch branch inside the existing linked worktree: only .git/worktrees/<name>/HEAD changes.
  execFileSync('git', ['-C', worktree, 'checkout', '-q', '-b', 'wt-branch-b'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const afterSwitch = await readBranches(root)
  assert.equal(
    afterSwitch.worktrees.some((wt) => path.resolve(wt.path) === path.resolve(worktree) && wt.branch === 'wt-branch-b'),
    true,
    'branchesSignature must stat linked worktree HEAD files and notice branch switches'
  )
})

test('readBranches from a linked worktree detects a branch switch in the main worktree', async (t) => {
  const { root, git, cleanup } = gitRepoFixture()
  const worktree = path.join(path.dirname(root), `${path.basename(root)}-main-head`)
  t.after(async () => {
    rmSync(worktree, { recursive: true, force: true })
    await cleanup()
  })
  writeFileSync(path.join(root, 'file.txt'), 'init\n')
  git('add', '.')
  git('commit', '-qm', 'initial')
  const mainBranch = git('rev-parse', '--abbrev-ref', 'HEAD').trim()
  const added = await addWorktree(root, worktree, 'wt-branch-a', true)
  assert.equal(added.ok, true)

  const initial = await readBranches(worktree)
  assert.equal(
    initial.worktrees.some((wt) => path.resolve(wt.path) === path.resolve(root) && wt.branch === mainBranch),
    true
  )
  const beforeCached = getGitStats().spawns
  await readBranches(worktree)
  assert.equal(getGitStats().spawns - beforeCached, 0, 'unchanged main worktree should hit branchesCache')

  // Switch branch in the main worktree: only commonDir/HEAD changes, while the linked worktree's gitDir/HEAD is untouched.
  git('checkout', '-q', '-b', 'main-branch-b')
  const afterSwitch = await readBranches(worktree)
  assert.equal(
    afterSwitch.worktrees.some((wt) => path.resolve(wt.path) === path.resolve(root) && wt.branch === 'main-branch-b'),
    true,
    'branchesSignature must stat commonDir/HEAD when reading from a linked worktree'
  )
})
