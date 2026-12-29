/**
 * What opening a commit costs, the first time and after.
 *
 * The commit history dialog reads one commit when the reader picks it: metadata
 * and the file list, the per-file ± counts, and the patch — two or three `git`
 * processes for one click (150–200 ms each on the developer's machine). A hash
 * names one tree forever, so the reading cannot go stale: opening the same commit
 * again, or a file inside it, must cost no process at all.
 *
 * The counts are the gate: the first read starts what it needs, the second starts
 * nothing, and both return the same rows.
 *
 *   node scripts/perf/commit-read.mjs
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
const out = mkdtempSync(path.join(tmpdir(), 'commit-read-'))
const bundle = path.join(out, 'git.cjs')
const entry = path.join(out, 'entry.ts')

// One bundle that re-exports both modules, so the script can stop the warm
// `cat-file` child before it removes the repository the child holds.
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

const { getGitStats, readCommitDetail, readCommitFileDiff, stopGitObjectHelpers } = require(bundle)
// This instrument holds the *spawned* road — what a machine without the warm
// children, or a repository the child cannot read, still pays. `commit-open.mjs`
// holds the warm road.
process.env.PI_DESKTOP_GIT_CHILDREN = 'off'
const repo = path.join(out, 'repo')
mkdirSync(repo, { recursive: true })
const git = (...args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
git('init', '-q', '-b', 'main')
git('config', 'user.name', 'commit-read')
git('config', 'user.email', 'commit-read@example.invalid')
const lines = (count) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n') + '\n'
writeFileSync(path.join(repo, 'alpha.txt'), lines(40))
writeFileSync(path.join(repo, 'beta.txt'), lines(20))
git('add', '.')
git('commit', '-qm', 'first commit')
writeFileSync(path.join(repo, 'alpha.txt'), lines(60))
git('commit', '-qam', 'grow alpha')
const hash = git('rev-parse', 'HEAD').trim()

const time = async (task) => {
  const started = process.hrtime.bigint()
  const value = await task()
  return { ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6), value }
}
const calls = async (task) => {
  const before = getGitStats().spawns
  const reading = await time(task)
  return { ...reading, spawns: getGitStats().spawns - before }
}

const detail = await calls(() => readCommitDetail(repo, hash))
const detailAgain = await calls(() => readCommitDetail(repo, hash))
const file = await calls(() => readCommitFileDiff(repo, hash, 'alpha.txt'))
const fileAgain = await calls(() => readCommitFileDiff(repo, hash, 'alpha.txt'))
const untouched = await calls(() => readCommitDetail(repo, '0'.repeat(40)))
const cachedReads = getGitStats().cachedReads

const readings = {
  hash,
  detail: { ms: detail.ms, spawns: detail.spawns, files: detail.value?.files.length ?? 0, patchKb: Math.round((detail.value?.patch.length ?? 0) / 1024) },
  detailAgain: { ms: detailAgain.ms, spawns: detailAgain.spawns },
  file: { ms: file.ms, spawns: file.spawns, oldLines: file.value ? file.value.oldText.split('\n').length : 0 },
  fileAgain: { ms: fileAgain.ms, spawns: fileAgain.spawns },
  missing: { ms: untouched.ms, spawns: untouched.spawns },
  cachedReads,
  same: {
    detail: JSON.stringify(detail.value) === JSON.stringify(detailAgain.value),
    file: JSON.stringify(file.value) === JSON.stringify(fileAgain.value)
  }
}
console.log(JSON.stringify(readings, null, 2))
// The warm `cat-file` child holds this fixture until it is stopped.
await stopGitObjectHelpers()
await rm(out, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })

assert.ok(detail.value, 'the commit detail was not read')
assert.ok(file.value, 'the commit file diff was not read')
assert.ok(detail.spawns > 0, 'the first detail read started no git process')
assert.equal(detailAgain.spawns, 0, `re-opening the commit started ${detailAgain.spawns} git processes`)
assert.equal(file.spawns, 2, `opening a file in a kept commit started ${file.spawns} git processes, expected 2`)
assert.equal(fileAgain.spawns, 0, `re-opening the file started ${fileAgain.spawns} git processes`)
assert.equal(readings.same.detail, true, 'the cached detail differs from the first reading')
assert.equal(readings.same.file, true, 'the cached file diff differs from the first reading')
assert.equal(untouched.value, null, 'a commit that does not exist was answered with a value')
console.log(
  `[commit-read] PASS opening a commit costs ${detail.spawns} git process(es) once (${detail.ms} ms, ` +
    `${readings.detail.files} files, ${readings.detail.patchKb} KB patch) and none after ` +
    `(${detailAgain.ms} ms), a file inside it ${file.spawns} once and none after ` +
    `(${fileAgain.ms} ms), and ${cachedReads} reading(s) were answered from the kept commits`
)
