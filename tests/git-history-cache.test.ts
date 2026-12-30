import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  commitWorkingTree,
  createBranch,
  getGitStats,
  readBranches,
  readChangeGraph,
  readCommitDetail,
  readCommitFileDiff,
  readFileDiff,
  readLog,
  stageFile,
  unstageFile,
  stopGitHelpers } from '../src/main/git'
import { getGitObjectStats, readGitObject } from '../src/main/git-objects'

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

test('a warm commit file view answers added, deleted and space-named sides without processes or helper restarts', async () => {
  const { root, git, cleanup } = fixture()
  const previousChildren = process.env.PI_DESKTOP_GIT_CHILDREN
  try {
    delete process.env.PI_DESKTOP_GIT_CHILDREN
    writeFileSync(path.join(root, 'mod.txt'), 'one\ntwo\n')
    writeFileSync(path.join(root, 'del.txt'), 'remove me\n')
    writeFileSync(path.join(root, 'deleted space.txt'), 'remove me with space\n')
    const renameLines = Array.from({ length: 20 }, (_, i) => `keep line ${i + 1}`).join('\n') + '\n'
    writeFileSync(path.join(root, 'old space name.txt'), renameLines)
    writeFileSync(path.join(root, 'corrupt.txt'), 'corrupt me\n')
    git('add', '.')
    git('commit', '-qm', 'first files')

    writeFileSync(path.join(root, 'mod.txt'), 'one\nchanged\n')
    writeFileSync(path.join(root, 'add.txt'), 'added\n')
    writeFileSync(path.join(root, 'added space.txt'), 'added with space\n')
    git('rm', '-q', 'del.txt', 'deleted space.txt')
    git('mv', 'old space name.txt', 'new name space.txt')
    writeFileSync(path.join(root, 'new name space.txt'), renameLines.replace('keep line 1', 'kept line 1'))
    git('add', '-A')
    git('commit', '-qm', 'mixed additions deletions and rename')
    const hash = git('rev-parse', 'HEAD').trim()
    const parent = git('rev-parse', 'HEAD^').trim()

    // The exact read `git:commitDetail` makes (metadata only, no patch on IPC).
    const detail = await readCommitDetail(root, hash, { includePatch: false })
    assert.ok(detail)
    assert.equal(detail.parentHash, parent)
    // Drain the warm-up queued by the detail read so the object child is idle.
    await readGitObject(root, hash)

    const sides = (rev: string) => {
      try {
        return git('show', rev)
      } catch {
        return ''
      }
    }
    const cases = [
      { file: 'mod.txt', oldPath: 'mod.txt' },
      { file: 'add.txt', oldPath: 'add.txt' },
      { file: 'added space.txt', oldPath: 'added space.txt' },
      { file: 'del.txt', oldPath: 'del.txt' },
      { file: 'deleted space.txt', oldPath: 'deleted space.txt' },
      { file: 'new name space.txt', oldPath: 'old space name.txt' }
    ]
    for (const { file, oldPath } of cases) {
      const beforeSpawns = getGitStats().spawns
      const beforeHelpers = getGitObjectStats().helpersStarted
      const diff = await readCommitFileDiff(root, hash, file)
      assert.ok(diff, `no diff for ${file}`)
      assert.equal(diff.oldText, sides(`${parent}:${oldPath}`), `old side differs for ${file}`)
      assert.equal(diff.newText, sides(`${hash}:${file}`), `new side differs for ${file}`)
      assert.equal(diff.binary, false)
      assert.equal(getGitStats().spawns - beforeSpawns, 0, `opening ${file} started a git process`)
      assert.equal(getGitObjectStats().helpersStarted - beforeHelpers, 0, `opening ${file} restarted the object child`)
    }

    // The rename's old text genuinely came from its pre-rename path.
    const renamed = await readCommitFileDiff(root, hash, 'new name space.txt')
    assert.ok(renamed?.oldText.includes('keep line 1'))
    assert.ok(!renamed?.oldText.includes('kept line 1'))

    // `readFileDiff` keeps its missing-vs-corrupt check: a blob removed from
    // `.git/objects` must surface as an error, never as an all-added empty side.
    const blobSha = git('rev-parse', 'HEAD:corrupt.txt').trim()
    unlinkSync(path.join(root, '.git', 'objects', blobSha.slice(0, 2), blobSha.slice(2)))
    writeFileSync(path.join(root, 'corrupt.txt'), 'edited while blob is missing\n')
    const corrupt = await readFileDiff(root, 'corrupt.txt')
    assert.ok(corrupt.error, 'a missing blob in odb was drawn as an ordinary file diff')
  } finally {
    if (previousChildren === undefined) delete process.env.PI_DESKTOP_GIT_CHILDREN
    else process.env.PI_DESKTOP_GIT_CHILDREN = previousChildren
    await cleanup()
  }
})

test('a spawned commit file view takes the parent from the kept detail instead of rev-parse', async () => {
  const { root, git, cleanup } = fixture()
  const previousChildren = process.env.PI_DESKTOP_GIT_CHILDREN
  try {
    process.env.PI_DESKTOP_GIT_CHILDREN = 'off'
    writeFileSync(path.join(root, 'tracked.txt'), 'one\ntwo\nthree\n')
    writeFileSync(path.join(root, 'spawned added.txt'), 'first\n')
    git('add', '.')
    git('commit', '-qm', 'second with space paths')
    const rootHash = git('rev-parse', 'HEAD~1').trim()
    const hash = git('rev-parse', 'HEAD').trim()

    const detail = await readCommitDetail(root, hash, { includePatch: false })
    assert.ok(detail)
    const modified = await readCost(() => readCommitFileDiff(root, hash, 'tracked.txt'))
    assert.equal(modified.spawns, 2, `expected two side processes on the spawned road, got ${modified.spawns}`)
    assert.equal(modified.value?.oldText, 'one\ntwo\n')
    assert.equal(modified.value?.newText, 'one\ntwo\nthree\n')

    const added = await readCost(() => readCommitFileDiff(root, hash, 'spawned added.txt'))
    assert.equal(added.spawns, 2, `expected two side processes for an added file, got ${added.spawns}`)
    assert.equal(added.value?.oldText, '')
    assert.equal(added.value?.newText, 'first\n')

    // A root commit has no parentHash on its kept detail and reads no old side.
    const rootDetail = await readCommitDetail(root, rootHash, { includePatch: false })
    assert.ok(rootDetail)
    const rootFile = await readCost(() => readCommitFileDiff(root, rootHash, 'tracked.txt'))
    assert.equal(rootFile.spawns, 1, `expected one new-side process on a root commit, got ${rootFile.spawns}`)
    assert.equal(rootFile.value?.oldText, '')
    assert.equal(rootFile.value?.newText, git('show', `${rootHash}:tracked.txt`))
  } finally {
    if (previousChildren === undefined) delete process.env.PI_DESKTOP_GIT_CHILDREN
    else process.env.PI_DESKTOP_GIT_CHILDREN = previousChildren
    await cleanup()
  }
})

test('readChangeGraph invalidates on slashed branches, new remote branches, and in-app branch mutations', async () => {
  const { root, git, cleanup } = fixture()
  try {
    const head = git('rev-parse', 'HEAD').trim()
    git('branch', 'feat/one')
    mkdirSync(path.join(root, '.git', 'refs', 'remotes', 'origin'), { recursive: true })
    writeFileSync(path.join(root, '.git', 'refs', 'remotes', 'origin', 'main'), `${head}\n`)

    const initial = await readChangeGraph(root, 50)
    assert.equal(initial[0]?.refs?.some((r) => r.kind === 'branch' && r.name === 'feat/one'), true)
    assert.equal((await readCost(() => readChangeGraph(root, 50))).spawns, 0)

    // Creating a sibling slashed branch under an existing prefix must bust graphCache.
    git('branch', 'feat/two')
    const afterSlashed = await readCost(() => readChangeGraph(root, 50))
    assert.ok(afterSlashed.spawns > 0, 'new slashed branch under existing prefix did not invalidate graphCache')
    assert.equal(afterSlashed.value[0]?.refs?.some((r) => r.kind === 'branch' && r.name === 'feat/two'), true)

    // Adding a new remote-tracking branch under refs/remotes/origin/ must bust graphCache.
    writeFileSync(path.join(root, '.git', 'refs', 'remotes', 'origin', 'release'), `${head}\n`)
    const afterRemote = await readCost(() => readChangeGraph(root, 50))
    assert.ok(afterRemote.spawns > 0, 'new remote branch did not invalidate graphCache')
    assert.equal(afterRemote.value[0]?.refs?.some((r) => r.kind === 'remote' && r.name === 'origin/release'), true)

    // In-app createBranch(..., false) runs invalidateGitReadCache and must clear graphCache too.
    const created = await createBranch(root, 'feat/three', false)
    assert.equal(created.ok, true)
    const afterMutation = await readCost(() => readChangeGraph(root, 50))
    assert.ok(afterMutation.spawns > 0, 'createBranch did not clear graphCache')
    assert.equal(afterMutation.value[0]?.refs?.some((r) => r.kind === 'branch' && r.name === 'feat/three'), true)
  } finally {
    await cleanup()
  }
})

test('same-tick atomic ref replacement invalidates logCache and graphCache via ino/ctimeNs, while stage/unstage keep history and branches warm', async () => {
  const { root, git, cleanup } = fixture()
  try {
    const branch = git('symbolic-ref', '--short', 'HEAD').trim()
    const firstHash = git('rev-parse', 'HEAD').trim()
    // Create a second commit on a temporary branch, then reset back so its object exists.
    git('branch', 'other')
    git('checkout', '-q', 'other')
    writeFileSync(path.join(root, 'tracked.txt'), 'one\ntwo\namended\n')
    git('commit', '-qam', 'amended commit')
    const secondHash = git('rev-parse', 'HEAD').trim()
    git('checkout', '-q', branch)
    git('branch', '-D', 'other')

    // Pin the loose ref's mtime to a whole-second timestamp BEFORE warming caches so the
    // replacement below can stamp the exact same mtimeNs (deterministic on NTFS 100ns FILETIME).
    const refFile = path.join(root, '.git', 'refs', 'heads', branch)
    const pinned = new Date(Math.floor(Date.now() / 1000) * 1000 - 2000)
    utimesSync(refFile, pinned, pinned)
    const beforeStat = lstatSync(refFile, { bigint: true })

    // Warm logCache, graphCache, and branchesCache.
    const log1 = await readLog(root, 20)
    const graph1 = await readChangeGraph(root, 20)
    const branches1 = await readBranches(root)
    assert.equal(log1[0]?.fullHash, firstHash)
    assert.equal(graph1[0]?.fullHash, firstHash)
    assert.equal(branches1.current, branch)

    // Index-only stage & unstage must NOT bust logCache, graphCache, or branchesCache.
    writeFileSync(path.join(root, 'staged.txt'), 'staging\n')
    assert.equal((await stageFile(root, 'staged.txt')).ok, true)
    assert.equal((await readCost(() => readLog(root, 20))).spawns, 0, 'stageFile must not bust logCache')
    assert.equal((await readCost(() => readChangeGraph(root, 20))).spawns, 0, 'stageFile must not bust graphCache')
    assert.equal((await readCost(() => readBranches(root))).spawns, 0, 'stageFile must not bust branchesCache')
    assert.equal((await unstageFile(root, 'staged.txt')).ok, true)
    assert.equal((await readCost(() => readBranches(root))).spawns, 0, 'unstageFile must not bust branchesCache')

    // Simulate an atomic loose-ref replace (41 bytes -> 41 bytes) within the exact same mtime tick:
    // write a new temp file, stamp it with the exact pinned timestamp, and rename over refs/heads/<branch>.
    const tmpRef = path.join(root, '.git', 'refs', 'heads', `${branch}.tmp-replace`)
    writeFileSync(tmpRef, `${secondHash}\n`, 'utf8')
    utimesSync(tmpRef, pinned, pinned)
    renameSync(tmpRef, refFile)
    const afterStat = lstatSync(refFile, { bigint: true })
    assert.equal(afterStat.size, beforeStat.size, 'loose SHA-1 ref size stays 41 bytes')
    assert.equal(afterStat.mtimeNs, beforeStat.mtimeNs, 'mtime matches old clock tick')

    const logAfter = await readCost(() => readLog(root, 20))
    assert.ok(logAfter.spawns > 0, 'same-tick atomic ref replacement must invalidate logCache')
    assert.equal(logAfter.value[0]?.fullHash, secondHash)

    const graphAfter = await readCost(() => readChangeGraph(root, 20))
    assert.ok(graphAfter.spawns > 0, 'same-tick atomic ref replacement must invalidate graphCache')
    assert.equal(graphAfter.value[0]?.fullHash, secondHash)
  } finally {
    await cleanup()
  }
})
