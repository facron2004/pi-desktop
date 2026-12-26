/**
 * What the sidebar's pull-request probe costs, and what it no longer repeats.
 *
 * A settled turn that wrote to the tree asks three questions of `gh` — the
 * project's own pull request, the conversation folder's, and the pages the
 * conversation created — and `gh` is a network client: on this machine an
 * installed but signed-out `gh` takes **1.9 s** to say so (the turn trace shows
 * `git:sessionPullRequests` at 2 070 ms, the worst handler of a turn). Two
 * things changed, and this holds both:
 *
 * - the branch comes from the checkout's own `.git/HEAD` (no `git` process),
 * - a probe that said "no CLI / not signed in / not a GitHub repository" is
 *   remembered for a while instead of being relearned every turn, while a
 *   successful reading is never kept (a forced read still learns a new PR).
 *
 *   node scripts/perf/pull-request.mjs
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
const out = mkdtempSync(path.join(tmpdir(), 'pull-request-'))
const bundle = path.join(out, 'pull-request.cjs')
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main', 'pull-request.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})
const { readPullRequest, readSessionPullRequests, resetPullRequestProbeHolds } = require(bundle)

/** A repository with one commit on `main` and a branch `topic`. */
const repo = path.join(out, 'repo')
mkdirSync(repo, { recursive: true })
const git = (...args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
git('init', '-q', '-b', 'main')
git('config', 'user.name', 'pull-request')
git('config', 'user.email', 'pull-request@example.invalid')
writeFileSync(path.join(repo, 'file.txt'), 'one\n')
git('add', '.')
git('commit', '-qm', 'first')
git('branch', 'topic')
const plain = path.join(out, 'plain')
mkdirSync(plain, { recursive: true })

const PR = {
  number: 12,
  title: 'A pull request',
  state: 'OPEN',
  isDraft: false,
  url: 'https://github.com/example/repo/pull/12',
  headRefName: 'main',
  additions: 3,
  deletions: 1
}

/** A `gh` that answers a pull request, counts its calls, and takes a moment. */
function ghAnswering(calls) {
  return async (args, options) => {
    calls.push({ args: args.join(' '), cwd: options.cwd })
    await new Promise((resolve) => setTimeout(resolve, 120))
    const counts = args.some((arg) => arg.includes('additions'))
    return {
      stdout: JSON.stringify({
        number: PR.number,
        title: PR.title,
        state: PR.state,
        isDraft: PR.isDraft,
        url: PR.url,
        headRefName: PR.headRefName,
        ...(counts ? { additions: PR.additions, deletions: PR.deletions } : {})
      })
    }
  }
}

/** A `gh` that is installed and not signed in. */
function ghSignedOut(calls) {
  return async (args, options) => {
    calls.push({ args: args.join(' '), cwd: options.cwd })
    await new Promise((resolve) => setTimeout(resolve, 120))
    const error = new Error('gh: please run gh auth login')
    error.code = 1
    error.stderr = 'To get started with GitHub CLI, please run: gh auth login'
    throw error
  }
}

const time = async (task) => {
  const started = process.hrtime.bigint()
  const value = await task()
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, value }
}

// 1. The branch a checkout has comes from its own HEAD, not from a process: three
//    folders answer in about the time three file reads cost.
const sessionCalls = []
const branches = await time(() => readSessionPullRequests([repo, repo, plain], ghAnswering(sessionCalls)))
const branchOfRepo = branches.value.find((reading) => reading.cwd === repo)
assert.equal(branchOfRepo?.branch, 'main', 'the checkout\'s branch was not read')
assert.equal(branchOfRepo?.status, 'found')
assert.equal(branchOfRepo?.pullRequest?.additions, PR.additions)
const plainReading = branches.value.find((reading) => reading.cwd === plain)
assert.equal(plainReading?.branch, undefined, 'a folder outside a checkout reported a branch')

// 2. A probe that cannot answer is remembered: the next read of the same folder
//    costs no `gh` call, and neither does another folder (the machine's state is
//    one answer for every folder).
const signedOutCalls = []
const signedOut = ghSignedOut(signedOutCalls)
const first = await time(() => readPullRequest(repo, 'main', signedOut))
assert.equal(first.value.status, 'unavailable')
assert.equal(first.value.reason, 'not-authenticated')
assert.equal(signedOutCalls.length, 1)
const second = await time(() => readPullRequest(repo, 'main', signedOut))
assert.equal(signedOutCalls.length, 1, 'a held probe was asked again')
assert.equal(second.value.reason, 'not-authenticated')
const elsewhere = await time(() => readPullRequest(plain, '', signedOut))
assert.equal(signedOutCalls.length, 1, 'another folder asked a machine that cannot answer')
assert.equal(elsewhere.value.reason, 'not-authenticated', 'another folder lost the held answer')
assert.ok(second.ms < first.ms / 4, `the held probe (${Math.round(second.ms)} ms) is not cheaper than the first`)

// 3. A reading that succeeded is not kept: a forced read (a settled turn) asks
//    again, which is how a newly created pull request is noticed.
resetPullRequestProbeHolds(signedOut)
const freshCalls = []
const fresh = ghAnswering(freshCalls)
const one = await readPullRequest(repo, 'main', fresh)
const two = await readPullRequest(repo, 'main', fresh)
assert.equal(one.status, 'found')
assert.equal(two.status, 'found')
assert.equal(freshCalls.length, 2, 'a successful reading was served from a cache')

// 4. A checkout's own failure does not silence another folder.
const mixedCalls = []
const mixed = async (args, options) => {
  mixedCalls.push({ args: args.join(' '), cwd: options.cwd })
  if (options.cwd.toLowerCase() === plain.toLowerCase()) {
    const error = new Error('gh: not a git repository')
    error.code = 1
    error.stderr = 'none of the defined remotes is a GitHub remote'
    throw error
  }
  return ghAnswering([])(args, options)
}
const notGithub = await readPullRequest(plain, '', mixed)
assert.equal(notGithub.reason, 'not-github')
assert.equal(mixedCalls.length, 1)
const other = await readPullRequest(repo, 'main', mixed)
assert.equal(other.status, 'found', 'a held folder silenced another one')

const readings = {
  branch: { ms: Math.round(branches.ms), folders: 3, ghCalls: sessionCalls.length, branch: branchOfRepo.branch },
  held: {
    firstMs: Math.round(first.ms),
    secondMs: Math.round(second.ms),
    ghCalls: signedOutCalls.length,
    reason: second.value.reason
  },
  fresh: { ghCalls: freshCalls.length, note: 'a successful reading is asked again' },
  mixed: { ghCalls: mixedCalls.length, other: other.status }
}
console.log(JSON.stringify(readings, null, 2))
rmSync(out, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })

console.log(
  `[pull-request] PASS three folders read their branch from HEAD in ${readings.branch.ms} ms ` +
    `(${readings.branch.ghCalls} gh calls), a probe that cannot answer is asked once ` +
    `(${readings.held.firstMs} ms) and then costs ${readings.held.secondMs} ms, a success is asked again ` +
    `(${readings.fresh.ghCalls} calls for two reads), and one folder's failure does not silence another`
)
