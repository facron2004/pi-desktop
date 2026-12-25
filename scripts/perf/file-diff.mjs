/**
 * What one changed file's diff costs, the first time, again, and after an edit.
 *
 * The Inspector and the Review page ask for the same file's diff when the reader
 * opens it: one `git status` for the file's state and one `git show HEAD:<path>`
 * for the old side — two processes (150–200 ms each on the developer's machine).
 * A tab switch remounts the page, which asks again for a file nobody changed, so
 * the reading is kept while HEAD, the index and the file are unchanged — three
 * `lstat`s — and an edit, a stage or a commit moves that signature.
 *
 * The counts are the gate: the first read starts git, the second starts nothing, an
 * edit starts it again, and every reading answers the same rows.
 *
 *   node scripts/perf/file-diff.mjs
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'file-diff-'))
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

const git = require(bundle)
const repo = path.join(out, 'repo')
mkdirSync(repo, { recursive: true })
const run = (...args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
run('init', '-q', '-b', 'main')
run('config', 'user.name', 'file-diff')
run('config', 'user.email', 'file-diff@example.invalid')
const lines = (count, label = 'line') =>
  Array.from({ length: count }, (_, index) => `${label} ${index + 1}`).join('\n') + '\n'
const tracked = path.join(repo, 'tracked.txt')
writeFileSync(tracked, lines(30))
run('add', '.')
run('commit', '-qm', 'first')
// A working-tree edit and a file git does not track yet.
writeFileSync(tracked, lines(36, 'edited'))
writeFileSync(path.join(repo, 'new.txt'), lines(4, 'new'))

const time = async (task) => {
  const started = process.hrtime.bigint()
  const value = await task()
  return { ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6), value }
}
const calls = async (task) => {
  const before = git.getGitStats().spawns
  const reading = await time(task)
  return { ...reading, spawns: git.getGitStats().spawns - before }
}

const first = await calls(() => git.readFileDiff(repo, tracked))
const again = await calls(() => git.readFileDiff(repo, tracked))
const untracked = await calls(() => git.readFileDiff(repo, path.join(repo, 'new.txt')))
// A tab switch asks again for both: still nothing changed on disk.
const untrackedAgain = await calls(() => git.readFileDiff(repo, path.join(repo, 'new.txt')))
// An edit moves the signature (the mtime is bumped explicitly: a same-tick write
// would keep the one the signature compares).
const future = new Date(Date.now() + 2000)
writeFileSync(tracked, lines(40, 'edited again'))
utimesSync(tracked, future, future)
const edited = await calls(() => git.readFileDiff(repo, tracked))
// And staging moves it through the index.
run('add', 'tracked.txt')
const staged = await calls(() => git.readFileDiff(repo, tracked))
const cachedReads = git.getGitStats().cachedReads

const readings = {
  first: { ms: first.ms, spawns: first.spawns, oldLines: first.value.oldText.split('\n').length, newLines: first.value.newText.split('\n').length },
  again: { ms: again.ms, spawns: again.spawns },
  untracked: { ms: untracked.ms, spawns: untracked.spawns, status: untracked.value.status, untracked: untracked.value.untracked },
  untrackedAgain: { ms: untrackedAgain.ms, spawns: untrackedAgain.spawns },
  edited: { ms: edited.ms, spawns: edited.spawns, newLines: edited.value.newText.split('\n').length },
  staged: { ms: staged.ms, spawns: staged.spawns, status: staged.value.status },
  cachedReads,
  same: {
    again: JSON.stringify(again.value) === JSON.stringify(first.value),
    untrackedAgain: JSON.stringify(untrackedAgain.value) === JSON.stringify(untracked.value),
    edited: JSON.stringify(edited.value) !== JSON.stringify(first.value)
  }
}
console.log(JSON.stringify(readings, null, 2))
// The warm `cat-file` child holds this fixture until it is stopped.
await git.stopGitObjectHelpers()
await rm(out, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })

assert.ok(readings.first.spawns > 0, 'the first read started no git process')
assert.ok(readings.first.oldLines >= 30, `the old side has ${readings.first.oldLines} lines, not the committed 30`)
assert.ok(readings.first.newLines >= 36, `the new side has ${readings.first.newLines} lines, not the edited 36`)
assert.equal(readings.again.spawns, 0, `asking again started ${readings.again.spawns} git processes`)
assert.equal(readings.same.again, true, 'the kept reading differs from the first one')
assert.equal(readings.untrackedAgain.spawns, 0, `asking for the untracked file again started ${readings.untrackedAgain.spawns} processes`)
assert.equal(readings.same.untrackedAgain, true, 'the kept untracked reading differs from the first one')
assert.ok(readings.edited.spawns > 0, 'an edited file was answered from a stale reading')
assert.equal(readings.same.edited, true, 'the edit is visible in the new reading')
assert.ok(readings.staged.spawns > 0, 'a staged file was answered from a stale reading')
console.log(
  `[file-diff] PASS one file's diff costs ${readings.first.spawns} git process(es) once ` +
    `(${readings.first.ms} ms) and none again (${readings.again.ms} ms), an untracked file ` +
    `${readings.untracked.spawns} then 0, an edit starts ${readings.edited.spawns} and a stage ` +
    `${readings.staged.spawns} (${cachedReads} reading(s) kept)`
)
