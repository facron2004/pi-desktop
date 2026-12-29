/**
 * Opening files inside an open commit dialog, the order a reader actually uses:
 * first `git:commitDetail` (metadata only, `{ includePatch: false }`), then one
 * `git:commitFileDiff` per file the reader clicks.
 *
 * The fixture has the shapes a commit really has and a benchmark of only
 * modified files never sees: a modified file, an added file (old side absent),
 * a deleted file (new side absent), added and deleted files whose names carry
 * spaces, a rename from a space-named path, and a commit-to-worktree view of a
 * path that is not in the commit at all.
 *
 * What the gate holds are counts, not wall-clock hopes:
 * - On the warm road (the `cat-file` object child): **0** `git` processes and
 *   **0** object-helper starts (no child killed by a `<spec> missing` header
 *   containing a space) for every view, with both sides byte-for-byte equal to
 *   `git show`'s own reads (or empty for an absent side).
 * - On the spawned road (`PI_DESKTOP_GIT_CHILDREN=off`): **2** processes per file
 *   view (new side and old side), not 3 — the first parent is read from the
 *   commit detail that is already in memory, not re-asked of `git rev-parse`.
 *
 *   node scripts/perf/commit-file-sides.mjs
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'commit-file-sides-'))
const bundle = path.join(out, 'git.cjs')
const entry = path.join(out, 'entry.ts')

// One bundle so the script and the code under test share one child registry.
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
  readCommitDetail,
  readCommitFileDiff,
  readCommitWorktreeDiff,
  readGitObject,
  stopGitHelpers
} = require(bundle)

const repo = path.join(out, 'repo')
mkdirSync(repo, { recursive: true })
const git = (...args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const sideText = (spec) => {
  try {
    return execFileSync('git', ['-C', repo, 'show', spec], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024
    })
  } catch {
    return ''
  }
}

try {
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'commit-file-sides')
  git('config', 'user.email', 'commit-file-sides@example.invalid')
  const renameText = Array.from({ length: 30 }, (_, i) => `rename line ${i + 1}`).join('\n') + '\n'
  writeFileSync(path.join(repo, 'mod.txt'), 'one\ntwo\n')
  writeFileSync(path.join(repo, 'spawned mod.txt'), 'spawn one\n')
  writeFileSync(path.join(repo, 'del.txt'), 'remove me\n')
  writeFileSync(path.join(repo, 'deleted file.txt'), 'remove me with space\n')
  writeFileSync(path.join(repo, 'old space name.txt'), renameText)
  git('add', '.')
  git('commit', '-qm', 'first commit')

  writeFileSync(path.join(repo, 'mod.txt'), 'one\nchanged\n')
  writeFileSync(path.join(repo, 'spawned mod.txt'), 'spawn one\nspawn changed\n')
  writeFileSync(path.join(repo, 'add.txt'), 'brand new\n')
  writeFileSync(path.join(repo, 'added file.txt'), 'brand new with space\n')
  writeFileSync(path.join(repo, 'spawned-add.txt'), 'spawn added\n')
  writeFileSync(path.join(repo, 'worktree-only.txt'), 'committed only\n')
  git('rm', '-q', 'del.txt', 'deleted file.txt')
  git('mv', 'old space name.txt', 'renamed space name.txt')
  writeFileSync(path.join(repo, 'renamed space name.txt'), renameText.replace('rename line 1', 'renamed line 1'))
  git('add', '-A')
  git('commit', '-qm', 'second commit: additions, deletions, rename, edit')

  const hash = git('rev-parse', 'HEAD')
  const parent = git('rev-parse', 'HEAD^')

  const matchesSides = (value, expectedOld, expectedNew) =>
    Boolean(value) &&
    value.oldText === expectedOld &&
    value.newText === expectedNew &&
    value.binary === false &&
    value.truncated === false

  // -------------------------------------------------------------------------
  // 1. The spawned road, on files the warm phase below never reads from cache.
  // -------------------------------------------------------------------------
  await stopGitHelpers()
  process.env.PI_DESKTOP_GIT_CHILDREN = 'off'
  let spawnedLegs
  try {
    await readCommitDetail(repo, hash, { includePatch: false })
    spawnedLegs = []
    for (const [file, oldPath] of [
      ['spawned mod.txt', 'spawned mod.txt'],
      ['spawned-add.txt', 'spawned-add.txt']
    ]) {
      const before = getGitStats().spawns
      const started = process.hrtime.bigint()
      const value = await readCommitFileDiff(repo, hash, file)
      const ms = Number(process.hrtime.bigint() - started) / 1e6
      spawnedLegs.push({
        path: file,
        ms: Math.round(ms * 10) / 10,
        spawns: getGitStats().spawns - before,
        same: matchesSides(value, sideText(`${parent}:${oldPath}`), sideText(`${hash}:${file}`))
      })
    }
  } finally {
    delete process.env.PI_DESKTOP_GIT_CHILDREN
  }

  // -------------------------------------------------------------------------
  // 2. The warm road, first click on each file after a metadata-only detail read.
  // -------------------------------------------------------------------------
  await stopGitHelpers()
  const detail = await readCommitDetail(repo, hash, { includePatch: false })
  assert.ok(detail && detail.parentHash === parent, 'the kept metadata detail did not carry the first parent')
  // Wait behind the detail's own `warmGitObjects` prewarm so the child is idle
  // before the first measured click.
  await readGitObject(repo, hash)

  const warmLegs = []
  for (const [file, oldPath] of [
    ['mod.txt', 'mod.txt'],
    ['add.txt', 'add.txt'],
    ['added file.txt', 'added file.txt'],
    ['del.txt', 'del.txt'],
    ['deleted file.txt', 'deleted file.txt'],
    ['renamed space name.txt', 'old space name.txt']
  ]) {
    const before = {
      spawns: getGitStats().spawns,
      helpers: getGitObjectStats().helpersStarted,
      reads: getGitObjectStats().reads,
      misses: getGitObjectStats().misses
    }
    const started = process.hrtime.bigint()
    const value = await readCommitFileDiff(repo, hash, file)
    const ms = Number(process.hrtime.bigint() - started) / 1e6
    warmLegs.push({
      path: file,
      ms: Math.round(ms * 100) / 100,
      spawns: getGitStats().spawns - before.spawns,
      objectHelpers: getGitObjectStats().helpersStarted - before.helpers,
      objectReads: getGitObjectStats().reads - before.reads,
      misses: getGitObjectStats().misses - before.misses,
      same: matchesSides(value, sideText(`${parent}:${oldPath}`), sideText(`${hash}:${file}`))
    })
  }

  // Commit -> working tree on the same warm object child: a file in the commit
  // and a path that never existed in it (whose commit side is an absent blob).
  writeFileSync(path.join(repo, 'worktree-only.txt'), 'edited on disk after the commit\n')
  writeFileSync(path.join(repo, 'never in commit.txt'), 'only on disk\n')
  const measureWorktree = async (file) => {
    const before = { spawns: getGitStats().spawns, helpers: getGitObjectStats().helpersStarted }
    const started = process.hrtime.bigint()
    const value = await readCommitWorktreeDiff(repo, hash, file)
    const ms = Number(process.hrtime.bigint() - started) / 1e6
    return {
      ms: Math.round(ms * 100) / 100,
      spawns: getGitStats().spawns - before.spawns,
      objectHelpers: getGitObjectStats().helpersStarted - before.helpers,
      value
    }
  }
  const wtPresent = await measureWorktree('worktree-only.txt')
  const wtAbsent = await measureWorktree('never in commit.txt')
  const worktree = {
    present: {
      ms: wtPresent.ms,
      spawns: wtPresent.spawns,
      objectHelpers: wtPresent.objectHelpers,
      same: matchesSides(wtPresent.value, sideText(`${hash}:worktree-only.txt`), 'edited on disk after the commit\n')
    },
    absent: {
      ms: wtAbsent.ms,
      spawns: wtAbsent.spawns,
      objectHelpers: wtAbsent.objectHelpers,
      same: matchesSides(wtAbsent.value, '', 'only on disk\n')
    }
  }

  const readings = { spawned: { legs: spawnedLegs }, warm: { legs: warmLegs, worktree } }
  console.log(JSON.stringify(readings, null, 2))

  for (const leg of spawnedLegs) {
    assert.equal(leg.spawns, 2, `spawned road opened ${leg.path} with ${leg.spawns} processes, expected 2`)
    assert.equal(leg.same, true, `spawned road sides differ for ${leg.path}`)
  }
  for (const leg of warmLegs) {
    assert.equal(leg.spawns, 0, `warm road opened ${leg.path} with ${leg.spawns} git process(es)`)
    assert.equal(leg.objectHelpers, 0, `warm road opening ${leg.path} restarted the object child`)
    assert.equal(leg.same, true, `warm road sides differ from git's own reads for ${leg.path}`)
  }
  for (const [label, leg] of Object.entries(worktree)) {
    assert.equal(leg.spawns, 0, `warm worktree ${label} view started ${leg.spawns} git process(es)`)
    assert.equal(leg.objectHelpers, 0, `warm worktree ${label} view restarted the object child`)
    assert.equal(leg.same, true, `warm worktree ${label} sides differ from git's own reads`)
  }

  const worstWarmMs = Math.max(...warmLegs.map((leg) => leg.ms))
  console.log(
    `[commit-file-sides] PASS ${warmLegs.length} warm file views (modified, added, deleted, space-named, renamed) ` +
      `and 2 worktree views started 0 git processes and restarted 0 object children ` +
      `(slowest warm view ${worstWarmMs} ms); spawned road took 2 processes per file view instead of 3`
  )
} finally {
  delete process.env.PI_DESKTOP_GIT_CHILDREN
  await stopGitHelpers()
  await rm(out, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
}
