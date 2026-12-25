import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  applyPatch,
  commitWorkingTree,
  findGitWorktreeRoot,
  formatGitFailure,
  getGitStats,
  isMissingInHeadError,
  isNotGitRepositoryError,
  readBranches,
  readChangeGraph,
  readCommitDetail,
  readCommitFileDiff,
  readCommitWorktreeDiff,
  readFileDiff,
  readLineCounts,
  readLog,
  readPatch,
  readStatus,
  revertFile,
  stageFile,
  unstageAll,
  unstageFile
} from '../src/main/git'
import { stopGitObjectHelpers } from '../src/main/git-objects'

function fixture(): { root: string; git: (...args: string[]) => string; cleanup: () => Promise<void> } {
  const temp = realpathSync(os.tmpdir())
  const root = mkdtempSync(path.join(temp, 'pi-desktop-git-test-'))
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git('init', '--quiet')
  git('config', 'user.name', 'Pi Desktop test')
  git('config', 'user.email', 'pi-desktop-test@example.invalid')
  git('config', 'core.autocrlf', 'true')
  return {
    root,
    git,
    cleanup: async (): Promise<void> => {
      const target = realpathSync(root)
      assert.equal(path.dirname(target), temp)
      assert.ok(path.basename(target).startsWith('pi-desktop-git-test-'))
      // A warm `cat-file` child holds this repository until it is stopped, and
      // Windows refuses a delete while it does.
      await stopGitObjectHelpers()
      await rm(target, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    }
  }
}

test('untracked line counts preserve byte boundaries, empty files and the file limit', async () => {
  const { root, cleanup } = fixture()
  try {
    const samples = [
      Buffer.alloc(0),
      Buffer.from('中文\r\n\n🙂\u2028end'),
      Buffer.from([0xff, 10, 0x80, 10]),
      Buffer.alloc(512 * 1024, 10),
      Buffer.alloc(512 * 1024 + 1, 10)
    ]
    for (let i = 0; i < 61; i++) {
      writeFileSync(path.join(root, String(i).padStart(2, '0')), samples[i] ?? 'a\nb')
    }
    const { files } = await readStatus(root, { counts: false })
    const added = new Map(files.map(file => [file.path, file.added]))
    assert.deepEqual(['00', '01', '02', '03', '04'].map(name => added.get(name)), [1, 3, 2, 524288, 1])
    assert.equal(added.get('59'), 2)
    assert.equal(added.has('60'), true)
    assert.equal(added.get('60'), undefined)
  } finally {
    await cleanup()
  }
})

test('working-tree patches query the object format once for all empty files', async () => {
  const { root, git, cleanup } = fixture()
  try {
    git('commit', '--quiet', '--allow-empty', '-m', 'base')
    writeFileSync(path.join(root, 'middle.txt'), 'hello\n')
    const before = getGitStats().spawns
    await readPatch(root)
    const ordinary = getGitStats().spawns - before
    assert.equal(ordinary, 2)
    for (let i = 0; i < 20; i++) writeFileSync(path.join(root, `empty-${i}`), '')
    const hash = git('hash-object', 'empty-0').trim().slice(0, 7)
    const start = getGitStats().spawns
    const patch = await readPatch(root)
    assert.equal(getGitStats().spawns - start, ordinary + 1)
    assert.equal(patch.text.split(`index 0000000..${hash}\n`).length - 1, 20)
    assert.match(patch.text, /\+hello\n/)
  } finally {
    await cleanup()
  }
})

test('working-tree counts compare HEAD to disk for staged, unstaged, renamed and Unicode paths', async () => {
  const { root, git, cleanup } = fixture()
  try {
    const mixed = '测试 mixed.txt'
    const oldPath = 'old name.txt'
    const newPath = 'renamed 文件.txt'
    const original = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\r\n') + '\r\n'
    writeFileSync(path.join(root, mixed), original)
    writeFileSync(path.join(root, oldPath), original)
    git('add', '.')
    git('commit', '-qm', 'baseline')

    const staged = original.replace('line 3\r\n', 'staged line 3\r\n')
    writeFileSync(path.join(root, mixed), staged)
    git('add', mixed)
    writeFileSync(path.join(root, mixed), staged.replace('line 12\r\n', 'unstaged line 12\r\nextra line\r\n'))
    git('mv', oldPath, newPath)
    writeFileSync(path.join(root, newPath), original + 'new line\r\n')
    writeFileSync(path.join(root, 'untracked.txt'), 'one\ntwo\n')

    const status = await readStatus(root)
    const entries = new Map(status.files.map((file) => [file.path, file]))
    assert.deepEqual([entries.get(mixed)?.added, entries.get(mixed)?.removed], [3, 2])
    assert.deepEqual([entries.get(newPath)?.oldPath, entries.get(newPath)?.added, entries.get(newPath)?.removed], [oldPath, 1, 0])
    assert.deepEqual([entries.get('untracked.txt')?.added, entries.get('untracked.txt')?.removed], [2, 0])
    const renamedDiff = await readFileDiff(root, newPath)
    assert.ok(renamedDiff.oldText.includes('line 1'))
    assert.ok(renamedDiff.newText.includes('new line'))
  } finally {
    await cleanup()
  }
})

test('working-tree counts include unstaged edits in a repository without a first commit', async () => {
  const { root, git, cleanup } = fixture()
  try {
    writeFileSync(path.join(root, 'new.txt'), 'one\ntwo\n')
    git('add', 'new.txt')
    writeFileSync(path.join(root, 'new.txt'), 'one\ntwo\nthree\n')
    const before = getGitStats().spawns
    const status = await readStatus(root)
    // Status, one HEAD attempt, object format and the empty-tree diff.
    assert.equal(getGitStats().spawns - before, 4)
    assert.deepEqual([status.files[0]?.added, status.files[0]?.removed], [3, 0])
  } finally {
    await cleanup()
  }
})

test('commit rename diffs preserve paths containing tabs and newlines', async () => {
  const { root, git, cleanup } = fixture()
  try {
    const oldPath = 'old\tname.txt'
    const newPath = 'new\nname.txt'
    const blob = execFileSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], {
      input: 'original content\n',
      encoding: 'utf8'
    }).trim()
    const writeTree = (file: string) => execFileSync('git', ['-C', root, 'mktree', '-z'], {
      input: Buffer.from(`100644 blob ${blob}\t${file}\0`, 'utf8'),
      encoding: 'utf8'
    }).trim()
    const parentTree = writeTree(oldPath)
    const parent = git('commit-tree', parentTree, '-m', 'baseline').trim()
    const renamedTree = writeTree(newPath)
    const commit = git('commit-tree', renamedTree, '-p', parent, '-m', 'rename').trim()

    const detail = await readCommitDetail(root, commit)
    assert.ok(detail)
    assert.equal(detail.files[0]?.path, newPath)
    assert.equal(detail.files[0]?.oldPath, oldPath)

    const diff = await readCommitFileDiff(root, commit, newPath)
    assert.ok(diff)
    assert.equal(diff.oldText, 'original content\n')
    assert.equal(diff.newText, 'original content\n')
  } finally {
    await cleanup()
  }
})

test('Git diff previews and patches stay within their UTF-8 byte budgets', async () => {
  const { root, git, cleanup } = fixture()
  try {
    const file = 'unicode.txt'
    writeFileSync(path.join(root, file), 'baseline\n')
    git('add', file)
    git('commit', '-qm', 'baseline')
    writeFileSync(path.join(root, file), '界'.repeat(400_000))

    const diff = await readFileDiff(root, file)
    assert.equal(diff.truncated, true)
    assert.ok(Buffer.byteLength(diff.newText, 'utf8') <= 512 * 1024)

    const patch = await readPatch(root)
    assert.equal(patch.truncated, true)
    assert.ok(Buffer.byteLength(patch.text, 'utf8') <= 1024 * 1024)
  } finally {
    await cleanup()
  }
})

test('commit patches are byte capped and oversized multibyte patch input is rejected', async () => {
  const { root, git, cleanup } = fixture()
  try {
    const file = 'unicode.txt'
    writeFileSync(path.join(root, file), '界'.repeat(400_000))
    git('add', file)
    git('commit', '-qm', 'large Unicode file')

    const detail = await readCommitDetail(root, git('rev-parse', 'HEAD').trim())
    assert.ok(detail)
    assert.equal(detail.truncated, true)
    assert.ok(Buffer.byteLength(detail.patch, 'utf8') <= 1024 * 1024)

    const oversized = `diff --git a/file b/file\n${'界'.repeat(400_000)}`
    assert.ok(oversized.length < 1024 * 1024)
    assert.ok(Buffer.byteLength(oversized, 'utf8') > 1024 * 1024)
    const result = await applyPatch(root, oversized)
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', /patch is too large/i)
  } finally {
    await cleanup()
  }
})

test('unstaging all changes preserves a pending merge and its eventual second parent', async (t) => {
  const { root, git, cleanup } = fixture()
  t.after(cleanup)
  git('commit', '--allow-empty', '-qm', 'base')
  const main = git('symbolic-ref', '--short', 'HEAD').trim()
  git('checkout', '-qb', 'merge-source')
  const file = path.join(root, 'from-merge.txt')
  writeFileSync(file, 'merged work\n')
  git('add', '.')
  git('commit', '-qm', 'incoming')
  const incoming = git('rev-parse', 'HEAD').trim()
  git('checkout', '-q', main)
  git('merge', '--no-ff', '--no-commit', 'merge-source')
  const worktreeText = readFileSync(file, 'utf8')

  assert.equal((await unstageAll(root)).ok, true)
  assert.equal(git('diff', '--cached', '--name-only'), '')
  assert.equal(readFileSync(file, 'utf8'), worktreeText)
  assert.equal(git('rev-parse', '--verify', 'MERGE_HEAD').trim(), incoming)
  git('add', '.')
  git('commit', '-qm', 'finish merge')
  assert.equal(git('rev-parse', 'HEAD^2').trim(), incoming)
})

test('unstaging all before the first commit includes files outside the current subdirectory', async (t) => {
  const { root, git, cleanup } = fixture()
  t.after(cleanup)
  const nested = path.join(root, 'nested')
  mkdirSync(nested)
  writeFileSync(path.join(root, 'outside.txt'), 'outside\n')
  writeFileSync(path.join(nested, 'inside.txt'), 'inside\n')
  git('add', '.')
  assert.equal((await unstageAll(nested)).ok, true)
  assert.equal(git('ls-files'), '')
  assert.equal(readFileSync(path.join(root, 'outside.txt'), 'utf8'), 'outside\n')
  assert.equal(readFileSync(path.join(nested, 'inside.txt'), 'utf8'), 'inside\n')
})

test('single-file staging treats pathspec syntax as a literal filename', async () => {
  const { root, git, cleanup } = fixture()
  try {
    writeFileSync(path.join(root, 'one.txt'), 'one\n')
    writeFileSync(path.join(root, 'two.txt'), 'two\n')
    git('add', '-A')
    git('commit', '-qm', 'baseline')
    writeFileSync(path.join(root, 'one.txt'), 'one changed\n')
    writeFileSync(path.join(root, 'two.txt'), 'two changed\n')

    assert.equal((await readPatch(root, ':(glob)**')).text, '')

    await stageFile(root, ':(glob)**')
    let files = (await readStatus(root)).files
    assert.equal(files.length, 2)
    assert.ok(files.every((file) => !file.staged))

    git('add', '-A')
    await unstageFile(root, ':(glob)**')
    files = (await readStatus(root)).files
    assert.ok(files.every((file) => file.staged))
  } finally {
    await cleanup()
  }
})

test('file-scoped Git operations do not expand pathspec magic in a filename', {
  skip: process.platform === 'win32'
}, async () => {
  const { root, git, cleanup } = fixture()
  try {
    const magicFile = ':(glob)**'
    const otherFile = 'other.txt'
    writeFileSync(path.join(root, magicFile), 'magic original\n')
    writeFileSync(path.join(root, otherFile), 'other original\n')
    git('add', '-A')
    git('commit', '-qm', 'baseline')

    writeFileSync(path.join(root, magicFile), 'magic changed\n')
    writeFileSync(path.join(root, otherFile), 'other changed\n')

    const fileDiff = await readFileDiff(root, magicFile)
    assert.equal(fileDiff.oldText, 'magic original\n')
    assert.equal(fileDiff.newText, 'magic changed\n')

    const patch = await readPatch(root, magicFile)
    assert.ok(patch.text.includes('magic changed'))
    assert.ok(!patch.text.includes('other changed'))

    assert.equal((await stageFile(root, magicFile)).ok, true)
    let entries = new Map((await readStatus(root)).files.map((file) => [file.path, file]))
    assert.equal(entries.get(magicFile)?.staged, true)
    assert.equal(entries.get(otherFile)?.staged, false)

    assert.equal((await unstageFile(root, magicFile)).ok, true)
    assert.equal((await revertFile(root, magicFile)).ok, true)
    assert.equal((await readFileDiff(root, magicFile)).newText, 'magic original\n')
    entries = new Map((await readStatus(root)).files.map((file) => [file.path, file]))
    assert.equal(entries.get(magicFile), undefined)
    assert.equal(entries.get(otherFile)?.worktree, 'M')
  } finally {
    await cleanup()
  }
})

test('file-scoped Git operations accept filenames beginning with two dots', async () => {
  const { root, git, cleanup } = fixture()
  const file = '..notes.txt'
  try {
    writeFileSync(path.join(root, file), 'before\n')
    git('add', '-A')
    git('commit', '-qm', 'baseline')
    writeFileSync(path.join(root, file), 'after\n')

    const diff = await readFileDiff(root, file)
    assert.equal(diff.oldText, 'before\n')
    assert.equal(diff.newText, 'after\n')
    assert.equal((await stageFile(root, file)).ok, true)
    assert.equal((await unstageFile(root, file)).ok, true)
  } finally {
    await cleanup()
  }
})

test('readStatus coalesces concurrent calls and detects detached HEAD', async () => {
  const { root, git, cleanup } = fixture()
  try {
    writeFileSync(path.join(root, 'tracked.txt'), 'v1\n')
    git('add', 'tracked.txt')
    git('commit', '-qm', 'initial')
    const headHash = git('rev-parse', 'HEAD').trim()
    git('checkout', '--quiet', '--detach', headHash)
    writeFileSync(path.join(root, 'tracked.txt'), 'v1\nv2\n')

    const [a, b] = await Promise.all([readStatus(root), readStatus(root)])
    assert.strictEqual(a, b, 'concurrent readStatus calls for the same repo root share in-flight work')
    assert.equal(a.isRepo, true)
    assert.equal(a.detached, true)
    assert.equal(a.branch, undefined)
    assert.equal(a.head, headHash.slice(0, 7))
    assert.equal(a.files[0]?.worktree, 'M')
    assert.equal(a.files[0]?.added, 1)

    const preWriteRead = readStatus(root)
    const staged = await stageFile(root, 'tracked.txt')
    assert.equal(staged.ok, true)
    const postWriteRead = readStatus(root)
    assert.notStrictEqual(postWriteRead, preWriteRead, 'git writes evict pre-write in-flight status promises')
    const [preResult, postResult] = await Promise.all([preWriteRead, postWriteRead])
    assert.equal(preResult.isRepo, true)
    assert.equal(postResult.files[0]?.staged, true)
    assert.equal(postResult.files[0]?.worktree, ' ')
  } finally {
    await cleanup()
  }
})

test('readCommitWorktreeDiff reads the renamed post-commit path and async applyPatch applies cleanly', async () => {
  const { root, git, cleanup } = fixture()
  try {
    writeFileSync(path.join(root, 'before-rename.txt'), 'line 1\nline 2\n')
    git('add', 'before-rename.txt')
    git('commit', '-qm', 'initial')

    git('mv', 'before-rename.txt', 'after-rename.txt')
    git('commit', '-qm', 'rename file')
    const renameCommit = git('rev-parse', 'HEAD').trim()

    writeFileSync(path.join(root, 'after-rename.txt'), 'line 1\nline 2\nline 3\n')
    const diff = await readCommitWorktreeDiff(root, renameCommit, 'after-rename.txt')
    assert.ok(diff)
    assert.equal(diff.oldText, 'line 1\nline 2\n')
    assert.equal(diff.newText, 'line 1\nline 2\nline 3\n')

    const patch = await readPatch(root, 'after-rename.txt')
    assert.equal((await applyPatch(root, patch.text, true)).ok, true)
    const reverted = await readCommitWorktreeDiff(root, renameCommit, 'after-rename.txt')
    assert.equal(reverted?.newText.replace(/\r\n/g, '\n'), 'line 1\nline 2\n')
  } finally {
    await cleanup()
  }
})

test('git error classification distinguishes non-repo folders from operational failures and staged additions', async () => {
  // Plain non-repo folder preserves AGENTS.md non-repo contract (isRepo: false, no operational error).
  const plainDir = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'pi-desktop-non-repo-'))
  try {
    const status = await readStatus(plainDir)
    assert.equal(status.isRepo, false)
    assert.equal(status.error, undefined)

    const committed = await commitWorkingTree(plainDir, 'msg', true)
    assert.equal(committed.ok, false)
    assert.equal(committed.error, 'This folder is not a git repository.')

    const diff = await readFileDiff(plainDir, 'missing.txt')
    assert.equal(diff.error, 'This folder is not a git repository.')
  } finally {
    rmSync(plainDir, { recursive: true, force: true })
  }

  // Operational child-process errors are normalized into clear messages.
  assert.match(formatGitFailure({ code: 'ENOENT', message: 'spawn git ENOENT' }), /Git is not installed/i)
  assert.match(formatGitFailure({ killed: true, signal: 'SIGTERM', stderr: '', message: 'Command failed: git -C /repo push' }), /Git timed out/i)
  assert.match(formatGitFailure({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stderr: '' }), /size limit/i)
  assert.equal(formatGitFailure({ code: 128, stderr: '', message: 'Command failed: git -C /repo push' }), '')
  assert.equal(isNotGitRepositoryError('fatal: not a git repository (or any of the parent directories): .git'), true)
  assert.equal(isNotGitRepositoryError('fatal: detected dubious ownership in repository at /repo'), false)
  assert.equal(isMissingInHeadError("fatal: path 'new.txt' exists on disk, but not in 'HEAD'"), true)
  assert.equal(isMissingInHeadError("fatal: invalid object name 'HEAD'."), true)
  assert.equal(isMissingInHeadError('Git timed out while reading the repository.'), false)

  // A folder outside every repository starts no git at all: the disk walk that
  // finds a worktree answers the question first, so the process a read used to
  // start (14 across a project refresh, about 1.5 s of process starts measured)
  // only ever said what the walk already knew.
  const outsideDir = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'pi-desktop-outside-'))
  try {
    const before = getGitStats()
    const plain = await readStatus(outsideDir)
    const counts = await readLineCounts(outsideDir)
    const branches = await readBranches(outsideDir)
    const log = await readLog(outsideDir)
    const graph = await readChangeGraph(outsideDir)
    const after = getGitStats()
    assert.equal(after.spawns, before.spawns)
    assert.ok(after.ruledOut > before.ruledOut, 'the walk did not answer any read')
    assert.equal(plain.isRepo, false)
    assert.equal(plain.error, undefined)
    assert.deepEqual(counts, {})
    assert.deepEqual(branches, { isRepo: false, detached: false, branches: [], worktrees: [] })
    assert.deepEqual(log, [])
    assert.deepEqual(graph, [])
    // A folder that becomes a repository is read as one again: the fast path
    // rules a folder out, it does not remember the answer.
    execFileSync('git', ['init', '--quiet', outsideDir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const started = getGitStats().spawns
    const adopted = await readStatus(outsideDir)
    assert.ok(getGitStats().spawns > started, 'a folder that became a repository was answered without git')
    assert.equal(adopted.isRepo, true)
  } finally {
    rmSync(outsideDir, { recursive: true, force: true })
  }

  // Staged brand-new files in both unborn and committed repos still read cleanly without error.
  const { root, git, cleanup } = fixture()
  try {
    writeFileSync(path.join(root, 'unborn-staged.txt'), 'hello\n')
    git('add', 'unborn-staged.txt')
    const unbornDiff = await readFileDiff(root, 'unborn-staged.txt')
    assert.equal(unbornDiff.error, undefined)
    assert.equal(unbornDiff.oldText, '')
    assert.equal(unbornDiff.newText, 'hello\n')

    git('commit', '-qm', 'initial')
    writeFileSync(path.join(root, 'staged-new.txt'), 'world\n')
    git('add', 'staged-new.txt')
    const addedDiff = await readFileDiff(root, 'staged-new.txt')
    assert.equal(addedDiff.error, undefined)
    assert.equal(addedDiff.oldText, '')
    assert.equal(addedDiff.newText, 'world\n')

    // Corrupting the HEAD blob for a tracked modified file surfaces an error instead of an all-added diff.
    const blobHash = git('rev-parse', 'HEAD:unborn-staged.txt').trim()
    const blobFile = path.join(root, '.git', 'objects', blobHash.slice(0, 2), blobHash.slice(2))
    rmSync(blobFile, { force: true })
    writeFileSync(path.join(root, 'unborn-staged.txt'), 'hello modified\n')
    const brokenDiff = await readFileDiff(root, 'unborn-staged.txt')
    assert.ok(brokenDiff.error, 'failed git show HEAD must surface diff.error instead of an all-added diff')
  } finally {
    await cleanup()
  }
})

/**
 * The worktree root is found on disk, not by starting git.
 *
 * A status read used to spawn git rev-parse --show-toplevel for it, which is a
 * whole process (150-200 ms on the developer machine, measured) on every project
 * switch. The walk answers it from a few stat calls: a .git directory for an
 * ordinary checkout, a .git file for a linked worktree, nothing for a folder
 * that is not in one.
 */
test('the worktree root is found by walking up for .git', async () => {
  const { root, git, cleanup } = fixture()
  let worktree = ''
  try {
    const nested = path.join(root, 'a', 'b', 'c')
    mkdirSync(nested, { recursive: true })
    writeFileSync(path.join(root, 'tracked.txt'), 'hello\n')
    git('add', '.')
    git('commit', '-qm', 'baseline')

    // The root, its real path, and a directory nested three levels down all
    // name the same worktree.
    assert.equal(await findGitWorktreeRoot(root), realpathSync(root))
    assert.equal(await findGitWorktreeRoot(nested), realpathSync(root))

    // A linked worktree records its git directory in a .git file.
    worktree = path.join(path.dirname(root), 'pi-desktop-git-wt-' + path.basename(root))
    git('worktree', 'add', worktree)
    assert.equal(await findGitWorktreeRoot(worktree), realpathSync(worktree))

    // A folder outside any repository has no root, and the status read says so
    // without starting a process for it.
    const outside = path.join(path.dirname(root), 'pi-desktop-git-outside-' + path.basename(root))
    mkdirSync(outside, { recursive: true })
    assert.equal(await findGitWorktreeRoot(outside), undefined)
    const status = await readStatus(outside)
    assert.equal(status.isRepo, false)
    rmSync(outside, { recursive: true, force: true })
  } finally {
    if (worktree) {
      try {
        git('worktree', 'remove', '--force', worktree)
      } catch {
        rmSync(worktree, { recursive: true, force: true })
      }
    }
    await cleanup()
  }
})

test('a status read can skip the line counts, and a second read fills them', async () => {
  const { root, git, cleanup } = fixture()
  try {
    writeFileSync(path.join(root, 'tracked.txt'), 'one\ntwo\n')
    git('add', '.')
    git('commit', '-qm', 'baseline')
    writeFileSync(path.join(root, 'tracked.txt'), 'one\ntwo changed\nthree\n')

    // The background read starts one git process fewer and says so.
    const plain = await readStatus(root, { counts: false })
    const changed = plain.files.find((file) => file.path === 'tracked.txt')
    assert.equal(plain.countsPending, true)
    assert.equal(changed?.added, undefined)
    assert.equal(changed?.removed, undefined)

    // The counts are one more read, and they land on the same paths.
    const before = getGitStats().spawns
    const batch = await Promise.all(Array.from({ length: 8 }, () => readLineCounts(root)))
    assert.equal(getGitStats().spawns - before, 1)
    for (const result of batch) assert.deepEqual(result['tracked.txt'], { added: 2, removed: 1 })
    writeFileSync(path.join(root, 'tracked.txt'), 'one\ntwo changed\nthree\nfour\n')
    const counts = await readLineCounts(root)
    assert.equal(getGitStats().spawns - before, 2)
    assert.deepEqual(counts['tracked.txt'], { added: 3, removed: 1 })
    writeFileSync(path.join(root, 'tracked.txt'), 'one\ntwo changed\nthree\n')

    // A read that asks for them answers in one pass, as before.
    const mixedStart = getGitStats().spawns
    const [filled, concurrent] = await Promise.all([readStatus(root), readLineCounts(root)])
    assert.equal(getGitStats().spawns - mixedStart, 2, 'one status and one shared HEAD diff')
    assert.deepEqual(concurrent['tracked.txt'], { added: 2, removed: 1 })
    const withCounts = filled.files.find((file) => file.path === 'tracked.txt')
    assert.equal(filled.countsPending, undefined)
    assert.equal(withCounts?.added, 2)
    assert.equal(withCounts?.removed, 1)
  } finally {
    await cleanup()
  }
})
