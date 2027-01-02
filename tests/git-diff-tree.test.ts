import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { readCommitDetail, readCommitFileDiff, readCommitPatch, stopGitHelpers } from '../src/main/git'
import { getDiffTreeStats, readCommitDiff, stopDiffTreeHelpers, warmGitDiffTree } from '../src/main/git-diff-tree'

/**
 * A fixture whose history exercises the shapes a commit reading has to get right:
 * an edit, a rename, a binary edit, a new file, a deleted file, a mode change, a
 * file with a space in its name, an empty commit, and a root commit.
 */
function repository(): {
  root: string
  git: (...args: string[]) => string
  cleanup: () => Promise<void>
} {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'pi-desktop-diff-tree-'))
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Pi Desktop test')
  git('config', 'user.email', 'pi-desktop-test@example.invalid')
  const lines = (count, label = 'line') =>
    Array.from({ length: count }, (_, index) => `${label} ${index + 1}`).join('\n') + '\n'
  writeFileSync(path.join(root, 'text.txt'), lines(20))
  writeFileSync(path.join(root, 'moved.txt'), lines(5))
  writeFileSync(path.join(root, 'gone.txt'), 'bye\n')
  writeFileSync(path.join(root, 'binary.bin'), Buffer.from([0, 1, 2, 3, 0]))
  writeFileSync(path.join(root, 'space in name.txt'), 'spaced\n')
  git('add', '.')
  git('commit', '-qm', 'root commit')
  writeFileSync(path.join(root, 'text.txt'), lines(24))
  git('mv', 'moved.txt', 'renamed.txt')
  writeFileSync(path.join(root, 'binary.bin'), Buffer.from([0, 9, 2, 3, 0, 7]))
  writeFileSync(path.join(root, 'added.txt'), 'brand new\n')
  git('rm', '-q', 'gone.txt')
  writeFileSync(path.join(root, 'space in name.txt'), 'spaced again\n')
  git('add', '.')
  git('update-index', '--chmod=+x', 'text.txt')
  git('commit', '-qm', 'many shapes')
  git('commit', '-q', '--allow-empty', '-m', 'empty commit')
  return {
    root,
    git,
    cleanup: async () => {
      // Both warm children hold the repository until they are stopped.
      await stopGitHelpers()
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    }
  }
}

/** What git itself says a commit holds, as the rows the reading must match. */
function expectedFiles(root: string, hash: string): string[][] {
  const gitText = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const statuses = new Map<string, { status: string; oldPath?: string }>()
  const nameFields = gitText('-c', 'core.quotepath=false', 'show', '--name-status', '--format=', '-M', '-z', hash).split('\u0000')
  for (let index = 0; index < nameFields.length; ) {
    const code = nameFields[index++] ?? ''
    if (!code) continue
    if (code.startsWith('R') || code.startsWith('C')) {
      const oldPath = nameFields[index++]
      const target = nameFields[index++]
      if (target) statuses.set(target, { status: code[0] ?? 'M', oldPath })
      continue
    }
    const target = nameFields[index++]
    if (target) statuses.set(target, { status: code[0] ?? 'M' })
  }

  const numFields = gitText('show', '--numstat', '--format=', '-M', '-z', hash).split('\u0000')
  const files: string[][] = []
  for (let index = 0; index < numFields.length; index += 1) {
    const field = numFields[index] ?? ''
    if (!field) continue
    const firstTab = field.indexOf('\t')
    const secondTab = field.indexOf('\t', firstTab + 1)
    if (firstTab < 0 || secondTab < 0) continue
    const added = field.slice(0, firstTab)
    const removed = field.slice(firstTab + 1, secondTab)
    let target = field.slice(secondTab + 1)
    if (!target) {
      // A rename spends two more fields: the old path and the new one.
      target = numFields[index + 2] ?? ''
      index += 2
    }
    const known = statuses.get(target)
    files.push([
      target,
      known?.status ?? 'M',
      added === '-' ? 'binary' : added,
      removed === '-' ? 'binary' : removed
    ])
  }
  return files
}

test('the history read warms the diff-tree child without asking it anything', async (t) => {
  const { root, git, cleanup } = repository()
  t.after(cleanup)
  const hash = git('rev-parse', 'HEAD~1').trim()

  // A stopped child is the state a fresh history dialog opens in.
  await stopDiffTreeHelpers()
  const before = getDiffTreeStats()
  warmGitDiffTree(root)
  const afterWarm = getDiffTreeStats()
  assert.equal(afterWarm.helpersStarted - before.helpersStarted, 1, 'the warm-up started one child')
  assert.equal(afterWarm.reads - before.reads, 0, 'the warm-up sent a request')
  assert.equal(afterWarm.fallbacks - before.fallbacks, 0, 'the warm-up counted a fallback')
  // A warm-up of a running child is a no-op, not a second process.
  warmGitDiffTree(root)
  assert.equal(getDiffTreeStats().helpersStarted, afterWarm.helpersStarted, 'a second warm-up started another child')

  // The child the list read started is the one the first commit answers
  // through: no new child, and git's own reads are still the only processes.
  const detail = await readCommitDetail(root, hash)
  assert.ok(detail, 'the warmed child did not answer the commit read')
  assert.equal(detail.subject, 'many shapes', 'the warmed child answered the wrong commit')
  assert.equal(
    getDiffTreeStats().helpersStarted - afterWarm.helpersStarted,
    0,
    'the commit read after a warm-up started another child'
  )
  // A folder that is not a repository warms nothing and answers no commit:
  // git exits at once, the helper cleans up after it, and nothing throws.
  const notARepo = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'pi-desktop-not-a-repo-'))
  t.after(async () => {
    await rm(notARepo, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })
  warmGitDiffTree(notARepo)
  const detailOutside = await readCommitDetail(notARepo, hash)
  assert.equal(detailOutside, null, 'a folder without a repository answered a commit read')
  await stopDiffTreeHelpers()
})

test('a commit reading is what git reports, for every shape it has to carry', async (t) => {
  const { root, git, cleanup } = repository()
  t.after(cleanup)

  const subjects: Record<string, string> = {
    HEAD: 'empty commit',
    'HEAD~1': 'many shapes',
    'HEAD~2': 'root commit'
  }
  for (const rev of Object.keys(subjects)) {
    const hash = git('rev-parse', rev).trim()
    const detail = await readCommitDetail(root, hash)
    assert.ok(detail, `${rev} did not read`)
    assert.equal(detail.hash, hash, `${rev}: the hash is not the one read`)
    assert.equal(detail.patch, git('show', '--no-color', '--format=', '-M', hash), `${rev}: the patch differs`)
    assert.equal(detail.subject, subjects[rev], `${rev}: the subject is wrong`)
    // Rows, statuses and counts, against git's own two reads.
    const actual = detail.files.map((file) => [
      file.path,
      file.status,
      file.binary ? 'binary' : String(file.added),
      file.binary ? 'binary' : String(file.removed)
    ])
    assert.deepEqual(actual, expectedFiles(root, hash), `${rev}: the files are not what git reports`)
    if (rev === 'HEAD') {
      assert.deepEqual(detail.files, [], 'an empty commit reported files')
      assert.equal(detail.patch, '', 'an empty commit reported a patch')
    }
    if (rev === 'HEAD~1') {
      const renamed = detail.files.find((file) => file.status === 'R')
      assert.equal(renamed?.oldPath, 'moved.txt', 'the rename lost its old path')
      const spaced = detail.files.find((file) => file.path === 'space in name.txt')
      assert.equal(spaced?.status, 'M', 'a file with a space in its name lost its row')
    }
  }
})

test('two commits in a row share one child, and a re-open starts nothing', async (t) => {
  const { root, git, cleanup } = repository()
  t.after(cleanup)

  const first = git('rev-parse', 'HEAD~1').trim()
  const second = git('rev-parse', 'HEAD~2').trim()
  const before = getDiffTreeStats()
  const one = await readCommitDetail(root, first)
  const two = await readCommitDetail(root, second)
  const again = await readCommitDetail(root, first)
  const after = getDiffTreeStats()
  assert.ok(one && two && again)
  assert.equal(after.helpersStarted - before.helpersStarted, 1, 'two commits started more than one child')
  assert.equal(after.reads - before.reads, 2, 'the re-open was not answered from the kept reading')
  assert.equal(after.fallbacks, before.fallbacks, 'a read fell back to the processes')
})

test('the spawned read answers the same thing when the warm children are off', async (t) => {
  const { root, git, cleanup } = repository()
  t.after(cleanup)
  const before = getDiffTreeStats()
  const previous = process.env.PI_DESKTOP_GIT_CHILDREN
  process.env.PI_DESKTOP_GIT_CHILDREN = 'off'
  try {
    const hash = git('rev-parse', 'HEAD~1').trim()
    const cold = await readCommitDetail(root, hash)
    assert.ok(cold, 'the spawned read did not answer')
    assert.equal(cold.patch, git('show', '--no-color', '--format=', '-M', hash), 'the spawned patch differs')
    assert.equal(cold.subject, 'many shapes')
    assert.deepEqual(
      cold.files.map((file) => [file.path, file.status]),
      expectedFiles(root, hash).map(([file, status]) => [file, status]),
      'the spawned read reports different files'
    )
    assert.equal(getDiffTreeStats().helpersStarted, before.helpersStarted, 'a child started while it was off')
  } finally {
    if (previous === undefined) delete process.env.PI_DESKTOP_GIT_CHILDREN
    else process.env.PI_DESKTOP_GIT_CHILDREN = previous
    stopDiffTreeHelpers()
  }
})

test('a folder that is not a repository answers null rather than throwing', async (t) => {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'pi-desktop-not-a-repo-'))
  t.after(() => {
    stopDiffTreeHelpers()
    return rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => {})
  })
  const detail = await readCommitDetail(root, '0'.repeat(40))
  assert.equal(detail, null)
})

test('a large multi-chunk UTF-8 commit frames identically to git show, and metadata read warms readCommitPatch', async (t) => {
  const { root, git, cleanup } = repository()
  t.after(cleanup)

  // Produce a >600 KB UTF-8 file so diff-tree output spans dozens of pipe chunks
  // and exercises multi-byte characters across chunk boundaries.
  const line = 'const msg = "héllo — 日本語 — 🚀"; // padding 0123456789abcdef0123456789abcdef\n'
  writeFileSync(path.join(root, 'large-utf8.ts'), line.repeat(8500), 'utf8')
  git('add', 'large-utf8.ts')
  git('commit', '-qm', 'large utf8 commit')
  const hash = git('rev-parse', 'HEAD').trim()

  const before = getDiffTreeStats()
  const metaOnly = await readCommitDetail(root, hash, { includePatch: false })
  assert.ok(metaOnly)
  assert.equal(metaOnly.patch, '')
  assert.equal(metaOnly.files.length, 1)
  assert.equal(metaOnly.files[0]?.path, 'large-utf8.ts')
  assert.equal(metaOnly.files[0]?.added, 8500)

  const afterMeta = getDiffTreeStats()
  assert.equal(afterMeta.reads - before.reads, 1)
  assert.equal(afterMeta.fallbacks, before.fallbacks)

  // Opening the patch after the metadata read must reuse the warmed patch cache
  // without issuing a second diff-tree read.
  const patch = await readCommitPatch(root, hash)
  const afterPatch = getDiffTreeStats()
  assert.equal(afterPatch.reads, afterMeta.reads, 'readCommitPatch did not reuse the warmed patch cache')
  assert.ok(patch)
  assert.equal(patch.truncated, false)
  assert.equal(patch.text, git('show', '--no-color', '--format=', '-M', hash))
})

test('merge commits, short hashes, uppercase hashes, and repeated same-hash reads never hang 10s or leak frames', async (t) => {
  const { root, git, cleanup } = repository()
  t.after(cleanup)

  // Create a true 2-parent merge commit with a conflict resolution so `git show` has diff output.
  git('checkout', '-q', '-b', 'side', 'HEAD~1')
  writeFileSync(path.join(root, 'merge-file.txt'), 'from side\n')
  git('add', 'merge-file.txt')
  git('commit', '-qm', 'side branch work')
  git('checkout', '-q', 'main')
  writeFileSync(path.join(root, 'main-file.txt'), 'from main\n')
  git('add', 'main-file.txt')
  git('commit', '-qm', 'main branch work')
  git('merge', '--no-ff', '-qm', 'merge side into main', 'side')

  const mergeHash = git('rev-parse', 'HEAD').trim()
  const normalHash = git('rev-parse', 'HEAD~1').trim()
  const emptyHash = git('rev-parse', 'HEAD~2').trim()

  // 1. Merge commit resolves well under the 10s REPLY_TIMEOUT_MS, reports its
  // first-parent changed files/diffs (essential for Swarm --no-ff merges), and keeps the warm helper healthy.
  const startedMerge = Date.now()
  const mergeDetail = await readCommitDetail(root, mergeHash)
  const mergePatch = await readCommitPatch(root, mergeHash)
  assert.ok(Date.now() - startedMerge < 5_000, 'merge commit read stalled on diff-tree timeout')
  assert.ok(mergeDetail)
  assert.equal(mergeDetail.subject, 'merge side into main')
  assert.ok(mergeDetail.files.length > 0, 'clean --no-ff merge commit must report first-parent changed files')
  const mergedFile = mergeDetail.files.find((file) => file.path === 'merge-file.txt')
  assert.ok(mergedFile, 'merge commit detail must include merge-file.txt')
  assert.equal(mergedFile.status, 'A')
  assert.equal(mergedFile.added, 1)
  assert.ok(mergePatch)
  assert.equal(mergePatch.text, git('show', '-m', '--first-parent', '--no-color', '--format=', '-M', mergeHash))
  assert.match(mergePatch.text, /merge-file\.txt/)
  const mergeFileDiff = await readCommitFileDiff(root, mergeHash, 'merge-file.txt')
  assert.ok(mergeFileDiff, 'readCommitFileDiff must return the diff for a file introduced in a merge commit')
  assert.equal(mergeFileDiff.oldText, '')
  assert.equal(mergeFileDiff.newText, 'from side\n')
  assert.equal(mergeFileDiff.binary, false)

  // 2. Empty commit resolves warmly without hanging.
  const startedEmpty = Date.now()
  const emptyReply = await readCommitDiff(root, emptyHash)
  assert.ok(Date.now() - startedEmpty < 5_000, 'empty commit stalled on diff-tree')
  assert.ok(emptyReply, 'empty commit should be answered warmly with --always')
  assert.equal(emptyReply.rows, '')
  assert.equal(emptyReply.patch, '')

  // 3. Uppercase full hash is normalized and answered warmly; short hash falls back immediately.
  const startedUpper = Date.now()
  const upperReply = await readCommitDiff(root, normalHash.toUpperCase())
  assert.ok(Date.now() - startedUpper < 5_000)
  assert.ok(upperReply, 'uppercase full hash should be normalized and answered warmly')
  assert.equal(upperReply.meta.startsWith(`${normalHash}\u001f`), true)

  const startedShort = Date.now()
  const shortDetail = await readCommitDetail(root, normalHash.slice(0, 8))
  assert.ok(Date.now() - startedShort < 5_000, 'short hash stalled on diff-tree')
  assert.ok(shortDetail)
  assert.equal(shortDetail.hash, normalHash)

  // 4. Repeated direct `readCommitDiff` calls for the exact same hash must return identical frames
  // without restarting the helper or leaking duplicate replies into the buffer.
  const helpersBefore = getDiffTreeStats().helpersStarted
  const r1 = await readCommitDiff(root, normalHash)
  const r2 = await readCommitDiff(root, normalHash)
  const r3 = await readCommitDiff(root, normalHash)
  assert.ok(r1 && r2 && r3)
  assert.deepEqual(r2, r1)
  assert.deepEqual(r3, r1)
  assert.equal(getDiffTreeStats().helpersStarted, helpersBefore, 'same-hash repeat restarted helper')

  // 5. Pin stdin error listener to prevent uncaught EPIPE crashes.
  const src = readFileSync(path.resolve(process.cwd(), 'src/main/git-diff-tree.ts'), 'utf8')
  assert.match(src, /child\.stdin\.on\('error',\s*\(\)\s*=>\s*stopHelper\(helper\)\)/)
})
