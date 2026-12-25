/**
 * What an object read costs: a warm `cat-file` child against a `git show` each.
 *
 * The Review page reads the old side of a changed file from HEAD — one process a
 * file, 150–200 ms each on this machine, of which the read is nothing. One
 * `git cat-file --batch` child answers the same questions in 4–8 ms, so the
 * instrument holds three things:
 *
 * - the bytes are the ones `git show` returns, for a text file and a large one,
 *   a binary side reads as binary, and a path HEAD does not have reads as missing;
 * - a review's worth of file diffs (after the status read the Changes page makes
 *   first) starts **one** child and **no** `git` process, and the child carries
 *   every read (`helpersStarted`, `reads`, `fallbacks`);
 * - a stopped child is replaced on the next read, and a spec it cannot express
 *   (a path with a newline) is refused rather than answered wrong.
 *
 * It also counts what one file inside a *commit* costs now: the name-status read
 * is the single process left — the parent and both sides come from the child —
 * against four before.
 *
 *   node scripts/perf/git-objects.mjs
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
const out = mkdtempSync(path.join(tmpdir(), 'git-objects-'))
const bundle = path.join(out, 'git.cjs')
const entry = path.join(out, 'entry.ts')

// One bundle that re-exports both modules, so the instrument and the code under
// test share one instance of the helper registry.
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
  readFileDiff,
  readCommitFileDiff,
  readGitObject,
  readGitObjects,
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
    helpers: getGitObjectStats().helpersStarted,
    fallbacks: getGitObjectStats().fallbacks
  }
  const reading = await time(task)
  return {
    ...reading,
    spawns: getGitStats().spawns - before.spawns,
    helpers: getGitObjectStats().helpersStarted - before.helpers,
    fallbacks: getGitObjectStats().fallbacks - before.fallbacks
  }
}

const repo = path.join(out, 'repo')
mkdirSync(repo, { recursive: true })
const gitIn = (...args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'buffer', stdio: ['ignore', 'pipe', 'pipe'] })
const text = (count) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n') + '\n'
gitIn('init', '-q', '-b', 'main')
gitIn('config', 'user.name', 'git-objects')
gitIn('config', 'user.email', 'git-objects@example.invalid')
writeFileSync(path.join(repo, 'text.txt'), text(4000))
writeFileSync(path.join(repo, 'binary.bin'), Buffer.from([0, 1, 2, 3, 0, 255]))
writeFileSync(path.join(repo, 'large.txt'), text(20000))
gitIn('add', '.')
gitIn('commit', '-qm', 'first commit')
// A second commit, so a file in HEAD has a parent whose side can be read.
writeFileSync(path.join(repo, 'text.txt'), text(4010))
writeFileSync(path.join(repo, 'large.txt'), text(20010))
gitIn('commit', '-qam', 'second commit')
const head = gitIn('rev-parse', 'HEAD').toString('utf8').trim()
// And a working tree that differs from HEAD, which is what the Review page shows.
writeFileSync(path.join(repo, 'text.txt'), text(4020))
writeFileSync(path.join(repo, 'large.txt'), text(20020))
writeFileSync(path.join(repo, 'untracked.txt'), 'new file\n')

const spawned = async (spec) => {
  const started = process.hrtime.bigint()
  const shown = execFileSync('git', ['-C', repo, 'show', spec], {
    encoding: 'buffer',
    stdio: ['ignore', 'pipe', 'pipe']
  })
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, bytes: shown }
}
const spawnedText = await spawned('HEAD:text.txt')
const spawnedLarge = await spawned('HEAD:large.txt')

// The status read the Changes page makes before it shows a diff: it fills the
// per-file status snapshot the diff then reads, so a file view needs no status
// process of its own.
await readStatus(repo, { counts: false })

const first = await calls(() => readFileDiff(repo, 'text.txt'))
const second = await calls(() => readFileDiff(repo, 'large.txt'))
const again = await calls(() => readFileDiff(repo, 'text.txt'))
const binary = await calls(() => readFileDiff(repo, 'binary.bin'))
const untracked = await calls(() => readFileDiff(repo, 'untracked.txt'))
const statsAfterDiff = getGitObjectStats()

// The same question asked directly: bytes, a missing object, a spec the child
// cannot carry, and two specs in one call.
const direct = await calls(() => readGitObject(repo, 'HEAD:text.txt'))
const absent = await calls(() => readGitObject(repo, 'HEAD:no-such.txt'))
const unexpressible = await calls(() => readGitObject(repo, 'HEAD:odd\nname.txt'))
const pair = await calls(() => readGitObjects(repo, ['HEAD:text.txt', 'HEAD:large.txt']))

// A file inside a commit: name-status is the one process left.
const committed = await calls(() => readCommitFileDiff(repo, head, 'text.txt'))

// A stopped child is replaced, and the answer does not change.
await stopGitObjectHelpers()
const afterStop = await calls(() => readGitObject(repo, 'HEAD:large.txt'))
const finalStats = getGitObjectStats()

const readings = {
  review: {
    first: { ms: Math.round(first.ms), spawns: first.spawns, helpers: first.helpers },
    second: { ms: Math.round(second.ms), spawns: second.spawns, helpers: second.helpers },
    again: { ms: Math.round(again.ms), spawns: again.spawns, helpers: again.helpers },
    binary: { binary: binary.value.binary, spawns: binary.spawns },
    untracked: { untracked: untracked.value.untracked, spawns: untracked.spawns }
  },
  spawned: {
    text: { ms: Math.round(spawnedText.ms), bytes: spawnedText.bytes.length },
    large: { ms: Math.round(spawnedLarge.ms), bytes: spawnedLarge.bytes.length }
  },
  direct: {
    matches: direct.value.buffer?.equals(spawnedText.bytes) === true,
    absent: absent.value.buffer === null && !absent.value.unavailable,
    unexpressible: { unavailable: Boolean(unexpressible.value.unavailable), fallbacks: unexpressible.fallbacks },
    pairMatches:
      pair.value.length === 2 &&
      pair.value[0].buffer?.equals(spawnedText.bytes) === true &&
      pair.value[1].buffer?.equals(spawnedLarge.bytes) === true
  },
  commit: {
    spawns: committed.spawns,
    oldLines: committed.value ? committed.value.oldText.split('\n').length : 0,
    newLines: committed.value ? committed.value.newText.split('\n').length : 0
  },
  afterStop: { ms: Math.round(afterStop.ms), spawns: afterStop.spawns, helpers: afterStop.helpers },
  stats: statsAfterDiff,
  finalStats
}
console.log(JSON.stringify(readings, null, 2))

// A child cannot outlive its repository: stop it before the fixture is removed.
await stopGitObjectHelpers()
try {
  rmSync(out, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
} catch {
  /* a child may still hold the folder on Windows; the reading is what matters */
}

// Counts first: one child carries the review, and no `git` process is started
// for a revision read at all.
assert.equal(readings.review.first.helpers, 1, 'the first file view did not start the child')
assert.equal(readings.review.first.spawns, 0, `the first file view started ${readings.review.first.spawns} git process(es)`)
assert.equal(readings.review.second.spawns, 0, `a later file view started ${readings.review.second.spawns} git process(es)`)
assert.equal(readings.review.second.helpers, 0, 'the second file view started another child')
assert.equal(readings.review.again.spawns, 0, 'reading the same file again started a git process')
assert.equal(statsAfterDiff.helpersStarted, 1, `the review started ${statsAfterDiff.helpersStarted} children`)
assert.ok(statsAfterDiff.reads >= 3, `the child answered ${statsAfterDiff.reads} reads for five file views`)
assert.equal(statsAfterDiff.fallbacks, 0, `the child failed ${statsAfterDiff.fallbacks} reads`)
// The bytes are the ones `git show` returns, and the binary/untracked cases read
// the way they did.
assert.equal(first.value.oldText, spawnedText.bytes.toString('utf8'), 'the old side is not what git show returns')
assert.equal(second.value.oldText, spawnedLarge.bytes.toString('utf8'), 'the large old side is not what git show returns')
assert.equal(readings.review.binary.binary, true, 'a binary side did not read as binary')
assert.equal(readings.review.untracked.untracked, true, 'an untracked file did not read as untracked')
assert.equal(readings.direct.matches, true, 'a direct read is not what git show returns')
assert.equal(readings.direct.absent, true, 'a missing object did not read as missing')
assert.equal(readings.direct.pairMatches, true, 'a two-spec read lost or mixed its objects')
assert.equal(readings.direct.unexpressible.unavailable, true, 'an unexpressible spec was answered anyway')
assert.ok(readings.direct.unexpressible.fallbacks > 0, 'an unexpressible spec was not counted as a refusal')
// A file in a commit: both sides from the child, one process for name-status.
assert.equal(readings.commit.spawns, 1, `a commit's file diff started ${readings.commit.spawns} git processes`)
assert.ok(readings.commit.oldLines > 0 && readings.commit.newLines > 0, 'a commit file diff lost a side')
// A stopped child is replaced, and the next read is correct again.
assert.equal(readings.afterStop.helpers, 1, 'a read after the stop did not start a new child')
assert.equal(readings.afterStop.spawns, 0, 'a read after the stop started a git process')
assert.equal(afterStop.value.buffer?.equals(spawnedLarge.bytes), true, 'the read after the stop is not what git show returns')
// Every object this instrument asked for came back through a child.
assert.ok(finalStats.reads >= 8, `the children answered ${finalStats.reads} reads for nine objects`)
assert.equal(finalStats.fallbacks, 1, `the children refused ${finalStats.fallbacks} reads`)

const perRead = Math.max(1, readings.review.second.ms)
console.log(
  `[git-objects] PASS ${readings.review.first.helpers} child carried ${statsAfterDiff.reads} reads ` +
    `(${readings.review.first.ms} ms for the first, ${readings.review.second.ms} ms and ${readings.review.again.ms} ms after) ` +
    `where a \`git show\` costs ${readings.spawned.text.ms} ms (${Math.round(readings.spawned.text.ms / perRead)}x per read), ` +
    `a commit's file diff starts ${readings.commit.spawns} git process (${readings.commit.oldLines} old lines, ` +
    `${readings.commit.newLines} new), and a stopped child is replaced (${readings.afterStop.ms} ms)`
)
