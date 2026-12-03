/**
 * What the change graph's read costs as a repository's history grows.
 *
 * The dialog draws lanes, and a lane needs a parent never to be listed before
 * its child. `git log --topo-order` promises that — and it is also the one read
 * that cannot stop early, because git sorts every commit reachable from the
 * refs before it prints the first line. So the graph's first paint grew with
 * the repository's whole history. The read now asks for the default order,
 * which stops at the limit, and orders the window itself.
 *
 * Two things are held, and they are different kinds of evidence:
 *
 * - **counts**, which do not move with the runner's load: no `git` the read
 *   starts asks for a whole-history order, and every `git` it starts overlaps
 *   the others (one batch, not three turns);
 * - **a ratio**, which does: the real `readChangeGraph` against the shape it
 *   refuses — the same window read with `--topo-order`, then the labels, one
 *   after the other — in alternating rounds on the same machine. It measures
 *   both wins at once, so it is evidence with a low floor rather than the guard:
 *   putting `--topo-order` back still reads 2.2x, because one batch of git
 *   commands is worth that much on its own. The counts are what pin each
 *   mechanism.
 *
 *   node scripts/perf/change-graph.mjs
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const childProcess = require('node:child_process')
const { promisify } = require('node:util')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'change-graph-'))
const bundle = path.join(out, 'git.cjs')
const ms = () => Number(process.hrtime.bigint()) / 1e6

/* ------------------------------------------- what the real read asks git */

/** Every `git` the read starts, with when it started and when it answered. */
const calls = []
const originalExecFile = childProcess.execFile
const originalPromisified = originalExecFile[promisify.custom]
const record = (args) => {
  const entry = { args: Array.isArray(args) ? args : [], started: ms(), ended: 0 }
  calls.push(entry)
  return entry
}
// `src/main/git.ts` promisifies `execFile` when it loads, so the patch has to
// be in place before the bundle is required — and it has to keep the custom
// promisified form, which resolves to `{ stdout, stderr }`.
const patchedExecFile = function (file, args, options, callback) {
  if (typeof options === 'function') {
    callback = options
    options = undefined
  }
  const entry = record(args)
  const done = (error, stdout, stderr) => {
    entry.ended = ms()
    callback?.(error, stdout, stderr)
  }
  return options === undefined
    ? originalExecFile.call(childProcess, file, args, done)
    : originalExecFile.call(childProcess, file, args, options, done)
}
patchedExecFile[promisify.custom] = function (file, args, options) {
  const entry = record(args)
  const promise = options === undefined
    ? originalPromisified.call(originalExecFile, file, args)
    : originalPromisified.call(originalExecFile, file, args, options)
  return promise.finally(() => {
    entry.ended = ms()
  })
}
childProcess.execFile = patchedExecFile

await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main', 'git.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})

const { readChangeGraph } = require(bundle)

/** The shape the instrument itself runs git with; the patch above is not it. */
const run = promisify(originalExecFile)

/** How many commits the synthetic repository holds. */
const COMMITS = Number(process.env.PI_DESKTOP_AUDIT_COMMITS ?? 50_000)
/** The dialog's own limit (`HISTORY_LIMIT` in CommitHistoryDialog). */
const LIMIT = 50
const ROUNDS = 5
const PRETTY = '--pretty=format:%H%x00%h%x00%s%x00%an%x00%at%x00%P'
const REF_ARGS = ['--branches', '--remotes', '--tags', 'HEAD']
/** The flags that make git sort every reachable commit before it prints one. */
const ORDER_FLAGS = ['--topo-order', '--date-order', '--author-date-order']
/** Commit time spread over five years, so the history is not one afternoon. */
const SPAN_SECONDS = 5 * 365 * 24 * 3600
/** The options `git()` in src/main/git.ts runs with. */
const GIT_OPTIONS = {
  timeout: 10_000,
  maxBuffer: 8 * 1024 * 1024,
  windowsHide: true,
  env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
}

/** A repository of `count` commits: a main line with side branches merged back. */
function build(count) {
  const repo = path.join(out, 'repo')
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  const lines = []
  const step = Math.floor(SPAN_SECONDS / count)
  let mark = 0
  let mainTip = null
  const commit = (ref, message, from, merge) => {
    mark += 1
    lines.push(`commit ${ref}`)
    lines.push(`mark :${mark}`)
    lines.push(`committer A <a@example.com> ${1_600_000_000 + mark * step} +0000`)
    lines.push(`data ${Buffer.byteLength(message)}`)
    lines.push(message)
    if (from) lines.push(`from :${from}`)
    if (merge) lines.push(`merge :${merge}`)
    return mark
  }
  for (let index = 0; index < count; index += 1) {
    if (index > 0 && index % 500 === 0) {
      let tip = mainTip
      for (let side = 0; side < 50; side += 1) {
        tip = commit(`refs/heads/side-${index}`, `side ${index} ${side}\n`, tip)
      }
      mainTip = commit('refs/heads/main', `merge ${index}\n`, mainTip, tip)
      continue
    }
    mainTip = commit('refs/heads/main', `commit ${index}\n`, mainTip)
  }
  execFileSync('git', ['-C', repo, 'fast-import', '--quiet'], {
    input: lines.join('\n') + '\n',
    maxBuffer: 256 * 1024 * 1024
  })
  execFileSync('git', ['-C', repo, 'repack', '-adq'])
  execFileSync('git', ['-C', repo, 'pack-refs', '--all'])
  return repo
}

/** The shape the read refuses: a topological order, then the labels, in turn. */
async function refusedRead(repo) {
  await run('git', ['-C', repo, 'log', `-n${LIMIT}`, '--topo-order', ...REF_ARGS, PRETTY], GIT_OPTIONS)
  await run(
    'git',
    [
      '-C',
      repo,
      'for-each-ref',
      '--format=%(objectname)%00%(*objectname)%00%(refname)',
      'refs/heads',
      'refs/remotes',
      'refs/tags'
    ],
    GIT_OPTIONS
  )
  await run('git', ['-C', repo, 'rev-parse', '--verify', 'HEAD'], GIT_OPTIONS)
}

/** How many of the read's git processes were in flight at the same moment. */
function maxConcurrent(entries) {
  const events = entries
    .flatMap((entry) => [
      { at: entry.started, delta: 1 },
      { at: entry.ended, delta: -1 }
    ])
    .sort((left, right) => left.at - right.at || left.delta - right.delta)
  let running = 0
  let most = 0
  for (const event of events) {
    running += event.delta
    if (running > most) most = running
  }
  return most
}

const median = (values) => {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]
}

const buildStarted = ms()
const repo = build(COMMITS)
const buildMs = Math.round(ms() - buildStarted)

/**
 * Move the reading's signature without changing the repository.
 *
 * The graph is kept while the refs are unchanged, so a round that wants the cold
 * read again writes the current branch's ref file back with the same bytes: the
 * mtime moves, the history does not, and the next read pays what a launch's first
 * open pays. The write waits a few milliseconds first — a same-size write inside
 * one timestamp tick keeps the mtime the signature compares.
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function touchRefs(repo) {
  const gitDir = path.join(repo, '.git')
  const candidates = []
  try {
    const head = readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()
    const symbolic = /^ref:\s*(\S+)$/.exec(head)
    if (symbolic?.[1]) candidates.push(symbolic[1])
  } catch {
    /* a detached HEAD has no branch file */
  }
  // `git pack-refs --all` leaves no loose ref behind, and that is the file the
  // signature reads next: rewriting it with the same bytes moves its mtime.
  candidates.push('packed-refs')
  for (const relative of candidates) {
    try {
      const file = path.join(gitDir, relative)
      const content = readFileSync(file, 'utf8')
      await sleep(5)
      writeFileSync(file, content)
      return
    } catch {
      /* try the next file the signature reads */
    }
  }
}

const refused = []
const cold = []
const warm = []
let graph = []
let readCalls = []
for (let round = 0; round < ROUNDS; round += 1) {
  await touchRefs(repo)
  let started = ms()
  await refusedRead(repo)
  refused.push(ms() - started)
  calls.length = 0
  started = ms()
  graph = await readChangeGraph(repo, LIMIT)
  cold.push(ms() - started)
  if (round === 0) readCalls = calls.map((entry) => ({ ...entry }))
  // And the read a re-opened dialog makes: the same window, the refs untouched.
  calls.length = 0
  started = ms()
  await readChangeGraph(repo, LIMIT)
  warm.push({ ms: ms() - started, calls: calls.length })
}
const warmMs = Math.round(median(warm.map((entry) => entry.ms)))
const warmCalls = Math.max(...warm.map((entry) => entry.calls))

// The read is only cheaper if it still lists what the lanes need: no parent
// above the child that names it.
const position = new Map(graph.map((commit, index) => [commit.fullHash, index]))
for (const commit of graph) {
  for (const parent of commit.parents) {
    const parentIndex = position.get(parent)
    if (parentIndex === undefined) continue
    assert.ok(
      position.get(commit.fullHash) < parentIndex,
      `the read lists ${parent} above the child that names it`
    )
  }
}

const orderFlags = readCalls.filter((entry) =>
  entry.args.some((arg) => ORDER_FLAGS.includes(arg))
).length
/** The read's own git time, added up: well above its wall clock when they overlap. */
const partsMs = Math.round(readCalls.reduce((total, entry) => total + (entry.ended - entry.started), 0))
const readings = {
  commits: COMMITS,
  limit: LIMIT,
  rows: graph.length,
  buildMs,
  gitCalls: readCalls.length,
  orderFlags,
  maxConcurrent: maxConcurrent(readCalls),
  partsMs,
  refusedMs: Math.round(median(refused)),
  readMs: Math.round(median(cold)),
  coldReadings: cold.map((value) => Math.round(value)),
  warmReadings: warm.map((entry) => Math.round(entry.ms)),
  warmMs,
  warmCalls,
  ratio: Math.round((median(refused) / Math.max(0.001, median(cold))) * 100) / 100
}
console.log(JSON.stringify(readings, null, 2))
rmSync(out, { recursive: true, force: true })

assert.equal(readings.rows, LIMIT, `the read returned ${readings.rows} rows, not the limit of ${LIMIT}`)
assert.equal(
  readings.orderFlags,
  0,
  `the read asked git for a whole-history order ${readings.orderFlags} times`
)
assert.equal(
  readings.maxConcurrent,
  readings.gitCalls,
  `the read ran its ${readings.gitCalls} git commands ${readings.maxConcurrent} at a time`
)
assert.ok(
  readings.ratio >= 1.5,
  `the read is only ${readings.ratio}x cheaper than asking git for a topological order (budget 1.5x)`
)
// The reading is kept while the refs do not move: re-opening the dialog is what
// the reader does, and it must not start a process at all.
assert.equal(
  readings.warmCalls,
  0,
  `a re-opened graph started ${readings.warmCalls} git processes`
)
console.log(
  `[change-graph] PASS ${readings.ratio}x cheaper than a topological order ` +
    `(${readings.readMs} ms against ${readings.refusedMs} ms for ${COMMITS} commits), ` +
    `${readings.gitCalls} git commands in one batch, no whole-history order; ` +
    `a re-opened graph starts no process (${readings.warmMs} ms)`
)
