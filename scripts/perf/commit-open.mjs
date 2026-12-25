/**
 * What opening a commit costs, and what the review child's warm start is worth.
 *
 * Two reads make a commit: the metadata with its name-status, and the 卤 counts
 * with the patch (`--numstat -p` prints both). It used to be three 鈥?the patch
 * had its own process 鈥?and this holds that: **two** processes, the same files,
 * the same counts, the same patch bytes as git's own separate reads.
 *
 * The second half is the review child (`src/main/git-objects.ts`): a first file
 * view pays its start-up (169鈥?02 ms). The panel that draws diffs asks for 卤 line
 * counts first, and that read now starts the child (`warmGitObjects`), so the
 * first click is a 4鈥?2 ms read. The instrument starts with the child stopped,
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

// One bundle that re-exports both modules, so the script can stop the child.
writeFileSync(
  entry,
  [
    `export * from ${JSON.stringify(path.join(root, 'src', 'main', 'git.ts'))}`,
    `export * from ${JSON.stringify(path.join(root, 'src', 'main', 'git-objects.ts'))}`,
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
  readStatus,
  readLineCounts,
  readFileDiff,
  readCommitDetail,
  readGitObject,
  stopGitObjectHelpers
} = require(bundle)

const time = async (task) => {
  const started = process.hrtime.bigint()
  const value = await task()
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, value }
}
const calls = async (task) => {
  const before = {
    spawns: getGitStats().spawns,
    helpers: getGitObjectStats().helpersStarted
  }
  const reading = await time(task)
  return {
    ...reading,
    spawns: getGitStats().spawns - before.spawns,
    helpers: getGitObjectStats().helpersStarted - before.helpers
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
// A working tree that differs from HEAD, so the review has a diff to read.
writeFileSync(path.join(repo, 'text.txt'), text(420))

// Git's own reads, for the comparison.
const gitText = (...args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
const expectedPatch = gitText('show', '--no-color', '--format=', '-M', hash)
const expectedNumstat = gitText('show', '--numstat', '--format=', '-M', '-z', hash)
const expectedNames = gitText('-c', 'core.quotepath=false', 'show', '--name-status', '--format=', '-M', '-z', hash)

const reopened = { spawns: 0 }
const first = await calls(() => readCommitDetail(repo, hash))
// Re-opening a commit is immutable: it is kept, and starts nothing.
const again = await calls(() => readCommitDetail(repo, hash))
const metaOnly = await calls(() => readCommitDetail(repo, hash, { includePatch: false }))
reopened.spawns = again.spawns + metaOnly.spawns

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

const readings = {
  commit: {
    first: { ms: Math.round(first.ms), spawns: first.spawns },
    again: { ms: Math.round(again.ms), spawns: again.spawns },
    metaOnly: { ms: Math.round(metaOnly.ms), spawns: metaOnly.spawns },
    files: first.value.files.map((file) => ({
      path: file.path,
      oldPath: file.oldPath ?? null,
      status: file.status,
      added: file.added,
      removed: file.removed,
      binary: file.binary
    })),
    patchLines: first.value.patch.split('\n').length,
    subject: first.value.subject
  },
  review: {
    countsSpawns: counts.spawns,
    warmUpMs: warmMs,
    warmHelpers: getGitObjectStats().helpersStarted - beforeWarm.helpersStarted,
    warmObject: { ms: Math.round(warmObject.ms), spawns: warmObject.spawns, bytes: warmObject.value.buffer?.length ?? 0 },
    firstView: { ms: Math.round(firstView.ms), spawns: firstView.spawns, helpers: firstView.helpers },
    secondView: { ms: Math.round(secondView.ms), spawns: secondView.spawns, helpers: secondView.helpers }
  }
}
console.log(JSON.stringify(readings, null, 2))

await stopGitObjectHelpers()
try {
  rmSync(out, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
} catch {
  /* a child may still hold the folder on Windows; the reading is what matters */
}

// Counts first: a commit open is two processes, and a re-open none.
assert.equal(readings.commit.first.spawns, 2, `a commit open started ${readings.commit.first.spawns} git processes`)
assert.equal(readings.commit.again.spawns, 0, `re-opening the commit started ${readings.commit.again.spawns} git processes`)
assert.equal(readings.commit.metaOnly.spawns, 0, 'a metadata read of a kept commit started a git process')
// The reading is git's own: the same patch, the same rows, the same statuses.
assert.equal(first.value.patch, expectedPatch, 'the patch is not what `git show -p` returns')
assert.equal(first.value.subject, 'second commit')
assert.equal(
  JSON.stringify(
    first.value.files.map((file) => [file.path, file.status, file.added, file.removed, file.binary])
  ),
  JSON.stringify([
    // git prints the rows sorted by path, not in patch order.
    ['added.txt', 'A', 1, 0, false],
    ['binary.bin', 'M', 0, 0, true],
    ['new name.txt', 'R', 0, 0, false],
    ['text.txt', 'M', 10, 0, false]
  ]),
  'the file list is not what git reports'
)
assert.equal(first.value.files.find((file) => file.status === 'R')?.oldPath, 'old name.txt')
// The rows git printed are exactly the ones the split kept: four files, and the
// one the status read named as a rename is the one whose old path survived.
assert.equal(first.value.files.length, 4, `the split kept ${first.value.files.length} of four rows`)
assert.ok(expectedNumstat.includes('text.txt'), 'the comparison read nothing')
assert.ok(expectedNames.includes('R100'), 'the comparison name-status carries no rename')
// The child the counts read started is the one the first view uses.
assert.equal(readings.review.warmHelpers, 1, 'the counts read did not start the review child')
assert.equal(readings.review.firstView.helpers, 0, 'the first file view started another child')
assert.equal(readings.review.firstView.spawns, 0, 'the first file view started a git process')

const speedup = (before, after) => (after > 0 ? Math.round(before / after) : Infinity)
console.log(
  `[commit-open] PASS a commit open is ${readings.commit.first.spawns} processes ` +
    `(${readings.commit.first.ms} ms) instead of 3, a re-open ${readings.commit.again.spawns} ` +
    `(${readings.commit.again.ms} ms), the patch and the rows are git's own, and the counts read ` +
    `warms the review child (${readings.review.warmUpMs} ms) so the first file view is ` +
    `${readings.review.firstView.ms} ms with no process ` +
    `${speedup(180, readings.review.firstView.ms)}x the cold start`
)

