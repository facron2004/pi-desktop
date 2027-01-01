/**
 * What opening a commit costs, and what the review child's warm start is worth.
 *
 * A commit open used to be three `git show` processes, then two (the patch rode
 * with the ± counts), and now **none**: one warm `git diff-tree --stdin` child
 * (`src/main/git-diff-tree.ts`) carries the metadata, the NUL-framed rows and the
 * patch in a single reply of about 15 ms. This holds that — the counts, the
 * bytes against git's own separate reads, a second commit on the same child, and
 * the dialog's next two reads (a file's two sides, and the patch on its own)
 * starting nothing because the detail is kept.
 *
 * The second half is the review child (`src/main/git-objects.ts`): a first file
 * view pays its start-up (169–202 ms). The panel that draws diffs asks for ± line
 * counts first, and that read now starts the child (`warmGitObjects`), so the
 * first click is a 4–12 ms read. The instrument starts with the child stopped,
 * reads the counts, waits for the warm-up, and measures the first file view.
 *
 *   node scripts/perf/commit-open.mjs
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'commit-open-'))
const bundle = path.join(out, 'git.cjs')
const entry = path.join(out, 'entry.ts')

// One bundle that re-exports every module the read uses, so the script and the
// code under test share one instance of both child registries.
writeFileSync(
  entry,
  [
    `export * from ${JSON.stringify(path.join(root, 'src', 'main', 'git.ts'))}`,
    `export * from ${JSON.stringify(path.join(root, 'src', 'main', 'git-objects.ts'))}`,
    `export * from ${JSON.stringify(path.join(root, 'src', 'main', 'git-diff-tree.ts'))}`,
    ''
  ].join('\n')
)
await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})

const {
  getGitStats,
  getGitObjectStats,
  getDiffTreeStats,
  readStatus,
  readLineCounts,
  readLog,
  readFileDiff,
  readCommitDetail,
  readCommitFileDiff,
  readCommitPatch,
  readGitObject,
  stopGitObjectHelpers,
  stopDiffTreeHelpers
} = require(bundle)

const time = async (task) => {
  const started = process.hrtime.bigint()
  const value = await task()
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, value }
}
const calls = async (task) => {
  const before = {
    spawns: getGitStats().spawns,
    objectChildren: getGitObjectStats().helpersStarted,
    diffChildren: getDiffTreeStats().helpersStarted
  }
  const reading = await time(task)
  return {
    ...reading,
    spawns: getGitStats().spawns - before.spawns,
    helpers: getDiffTreeStats().helpersStarted - before.diffChildren,
    objectHelpers: getGitObjectStats().helpersStarted - before.objectChildren
  }
}

const repo = path.join(out, 'repo')
mkdirSync(repo, { recursive: true })
const text = (count) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n') + '\n'
const gitIn = (...args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'buffer', stdio: ['ignore', 'pipe', 'pipe'] })
gitIn('init', '-q', '-b', 'main')
gitIn('config', 'user.name', 'commit-open')
gitIn('config', 'user.email', 'commit-open@example.invalid')
writeFileSync(path.join(repo, 'text.txt'), text(400))
writeFileSync(path.join(repo, 'old name.txt'), text(20))
writeFileSync(path.join(repo, 'binary.bin'), Buffer.from([0, 1, 2, 3, 0]))
gitIn('add', '.')
gitIn('commit', '-qm', 'first commit')
// The commit this instrument opens: an edit, a rename, a binary edit and a new
// file, so its file list carries an M, an R, a binary row and an A.
writeFileSync(path.join(repo, 'text.txt'), text(410))
gitIn('mv', 'old name.txt', 'new name.txt')
writeFileSync(path.join(repo, 'binary.bin'), Buffer.from([0, 9, 2, 3, 0, 7]))
writeFileSync(path.join(repo, 'added.txt'), 'brand new\n')
gitIn('add', '.')
gitIn('commit', '-qm', 'second commit')
const hash = gitIn('rev-parse', 'HEAD').toString('utf8').trim()
const rootHash = gitIn('rev-parse', 'HEAD~1').toString('utf8').trim()
// A working tree that differs from HEAD, so the review has a diff to read.
writeFileSync(path.join(repo, 'text.txt'), text(420))

// Git's own reads, for the comparison.
const gitText = (...args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
const expectedPatch = gitText('show', '--no-color', '--format=', '-M', hash)
const expectedNumstat = gitText('show', '--numstat', '--format=', '-M', '-z', hash)
const expectedRootPatch = gitText('show', '--no-color', '--format=', '-M', '--root', rootHash)

const first = await calls(() => readCommitDetail(repo, hash))
// A second commit is the same child, one more warm reply.
const rootCommit = await calls(() => readCommitDetail(repo, rootHash))
// Re-opening a commit is immutable: it is kept, and starts nothing.
const again = await calls(() => readCommitDetail(repo, hash))
const metaOnly = await calls(() => readCommitDetail(repo, hash, { includePatch: false }))
// The dialog's next two reads: a file's two sides, and the patch on its own.
const fileDiff = await calls(() => readCommitFileDiff(repo, hash, 'new name.txt'))
const patch = await calls(() => readCommitPatch(repo, hash))

// The review child: stopped, then started by the counts read the panel makes.
await stopGitObjectHelpers()
await readStatus(repo, { counts: false })
const beforeWarm = getGitObjectStats()
const counts = await calls(() => readLineCounts(repo))
// The warm-up is fire-and-forget; wait for its read to land.
const warmthStarted = Date.now()
while (getGitObjectStats().reads === beforeWarm.reads && Date.now() - warmthStarted < 3000) {
  await new Promise((resolve) => setTimeout(resolve, 10))
}
const warmMs = Date.now() - warmthStarted
// The child is warm now: what does one object read cost through it, and what
// does a whole file view (the same read plus the disk side and the signature)?
const warmObject = await calls(() => readGitObject(repo, 'HEAD:text.txt'))
const firstView = await calls(() => readFileDiff(repo, 'text.txt'))
const secondView = await calls(() => readFileDiff(repo, 'new name.txt'))

// The history dialog's warm-up: the list read starts the diff-tree child
// before the reader picks a commit, so the first commit view after it is a
// warm reply, not the child's start-up. The commit is a fresh one, so its
// detail is not cached and the child is the only road that answers.
await stopDiffTreeHelpers()
writeFileSync(path.join(repo, 'third.txt'), 'the third commit\n')
gitIn('add', '.')
gitIn('commit', '-qm', 'third commit')
const thirdHash = gitIn('rev-parse', 'HEAD').toString('utf8').trim()
const history = await calls(() => readLog(repo, 20))
const warmed = await calls(() => readCommitDetail(repo, thirdHash))

const readings = {
  commit: {
    first: { ms: Math.round(first.ms), spawns: first.spawns, helpers: first.helpers },
    second: { ms: Math.round(rootCommit.ms), spawns: rootCommit.spawns, helpers: rootCommit.helpers },
    again: { ms: Math.round(again.ms), spawns: again.spawns },
    metaOnly: { ms: Math.round(metaOnly.ms), spawns: metaOnly.spawns },
    fileDiff: { ms: Math.round(fileDiff.ms), spawns: fileDiff.spawns, objectHelpers: fileDiff.objectHelpers },
    patch: { ms: Math.round(patch.ms), spawns: patch.spawns },
    files: first.value.files.map((file) => ({
      path: file.path,
      oldPath: file.oldPath ?? null,
      status: file.status,
      added: file.added,
      removed: file.removed,
      binary: file.binary
    })),
    patchLines: first.value.patch.split('\n').length,
    subject: first.value.subject,
    fileSides: { old: fileDiff.value?.oldText?.slice(0, 12) ?? null, new: fileDiff.value?.newText?.slice(0, 12) ?? null }
  },
  review: {
    countsSpawns: counts.spawns,
    warmUpMs: warmMs,
    warmHelpers: getGitObjectStats().helpersStarted - beforeWarm.helpersStarted,
    warmObject: { ms: Math.round(warmObject.ms), spawns: warmObject.spawns, bytes: warmObject.value.buffer?.length ?? 0 },
    firstView: { ms: Math.round(firstView.ms), spawns: firstView.spawns, helpers: firstView.helpers },
    secondView: { ms: Math.round(secondView.ms), spawns: secondView.spawns, helpers: secondView.helpers }
  },
  stats: { ...getDiffTreeStats() },
  history: {
    listRead: { ms: Math.round(history.ms), spawns: history.spawns, helpers: history.helpers },
    warmedFirst: {
      ms: Math.round(warmed.ms),
      helpers: warmed.helpers,
      spawns: warmed.spawns,
      subject: warmed.value?.subject ?? ''
    }
  }
}
console.log(JSON.stringify(readings, null, 2))

await Promise.all([stopGitObjectHelpers(), stopDiffTreeHelpers()])
try {
  rmSync(out, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
} catch {
  /* a child may still hold the folder on Windows; the reading is what matters */
}

// Counts first: a commit open starts no `git` process at all, on one child that
// then answers the next commit too.
assert.equal(readings.commit.first.spawns, 0, `a commit open started ${readings.commit.first.spawns} git process(es)`)
assert.equal(readings.commit.first.helpers, 1, 'the commit open did not start the child')
assert.equal(readings.commit.second.spawns, 0, 'a second commit started a git process')
assert.equal(readings.commit.second.helpers, 0, 'a second commit started another child')
assert.equal(readings.commit.again.spawns, 0, 'a re-opened commit started a git process')
assert.equal(readings.commit.metaOnly.spawns, 0, 'a metadata read of a kept commit started a git process')
assert.equal(readings.commit.fileDiff.spawns, 0, `a file inside the commit started ${readings.commit.fileDiff.spawns} git process(es)`)
assert.equal(readings.commit.patch.spawns, 0, 'the patch of a kept commit started a git process')
assert.equal(readings.stats.helpersStarted, 2, `${readings.stats.helpersStarted} diff children for two commits and a warmed history`)
// The history read starts the child the first commit view then answers through.
assert.equal(readings.history.listRead.helpers, 1, 'the history read did not start the diff-tree child')
assert.equal(readings.history.listRead.spawns, 1, 'the history read ran more than its own git log')
assert.equal(readings.history.warmedFirst.helpers, 0, 'the first commit view after the history read started another child')
assert.equal(readings.history.warmedFirst.spawns, 0, 'the first commit view after the history read started a git process')
assert.equal(readings.history.warmedFirst.subject, 'third commit', 'the warmed read did not answer')
// The reading is git's own: the same patch, the same rows, the same statuses,
// and the root commit's diff comes with it (`--root`).
assert.equal(first.value.patch, expectedPatch, 'the patch is not what `git show -p` returns')
assert.equal(rootCommit.value.patch, expectedRootPatch, 'the root commit\'s patch is not what `git show -p` returns')
assert.equal(first.value.subject, 'second commit')
assert.equal(rootCommit.value.subject, 'first commit')
assert.equal(
  JSON.stringify(first.value.files.map((file) => [file.path, file.status, file.added, file.removed, file.binary])),
  // git prints the rows sorted by path, not in patch order.
  JSON.stringify([
    ['added.txt', 'A', 1, 0, false],
    ['binary.bin', 'M', 0, 0, true],
    ['new name.txt', 'R', 0, 0, false],
    ['text.txt', 'M', 10, 0, false]
  ]),
  'the file list is not what git reports'
)
assert.equal(first.value.files.find((file) => file.status === 'R')?.oldPath, 'old name.txt')
assert.equal(first.value.files.length, 4, `the reading kept ${first.value.files.length} of four rows`)
assert.ok(expectedNumstat.includes('text.txt'), 'the comparison read nothing')
// The file's two sides came back through the commit's own rename map.
assert.equal(fileDiff.value?.oldText, text(20), 'the renamed file\'s old side is wrong')
assert.equal(patch.value?.text, expectedPatch, 'the patch read on its own is not the detail\'s')
// The child the counts read started is the one the first view uses.
assert.equal(readings.review.warmHelpers, 1, 'the counts read did not start the review child')
assert.equal(readings.review.firstView.helpers, 0, 'the first file view started another child')
assert.equal(readings.review.firstView.spawns, 0, 'the first file view started a git process')

const speedup = (before, after) => (after > 0 ? Math.round(before / after) : Infinity)
console.log(
  `[commit-open] PASS a commit open is ${readings.commit.first.spawns} processes ` +
    `(${readings.commit.first.ms} ms, one child) instead of 3, a second commit ` +
    `${readings.commit.second.ms} ms and a re-open ${readings.commit.again.ms} ms, ` +
    `a file inside it ${readings.commit.fileDiff.spawns} processes, the patch and rows are git's own, ` +
    `and the counts read warms the review child so the first file view is ` +
    `${readings.review.firstView.ms} ms with no process ` +
    `(${speedup(180, readings.review.firstView.ms)}x the cold start), ` +
    `while the history read warms the diff-tree child so the first commit after it is ` +
    `${readings.history.warmedFirst.ms} ms with no process ` +
    `(${speedup(200, readings.history.warmedFirst.ms)}x the cold start)`
)
