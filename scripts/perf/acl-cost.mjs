/**
 * Measures what the private-data-folder check costs a launch.
 *
 * The check is two Windows tools — `whoami` for the SID and `icacls` for the
 * folder's ACL — and, on a folder that is not restricted yet, three more
 * `icacls` writes. The old launch path ran them one after another on the main
 * thread, before the window could exist. The new one runs the two reads
 * together and overlaps the whole check with Electron's own start-up.
 *
 * This measures the two shapes of the same work on two identical fresh
 * folders, so the difference is the difference the launch pays:
 *
 *   serial    whoami, then icacls /L, then the writes
 *   parallel  whoami and icacls /L together, then the writes
 *
 *   node scripts/perf/acl-cost.mjs
 */
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const systemDirectory = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
const whoami = path.join(systemDirectory, 'whoami.exe')
const icacls = path.join(systemDirectory, 'icacls.exe')

const now = () => Number(process.hrtime.bigint() / 1000000n)

async function tool(command, args) {
  const { stdout } = await run(command, args, {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true
  })
  return stdout
}

/** The grants the app writes when the folder is not restricted yet. */
async function writes(directory, sid) {
  const allowed = [`*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F']
  await tool(icacls, [directory, '/reset', '/Q', '/L'])
  await tool(icacls, [directory, '/inheritance:r', '/Q', '/L'])
  await tool(icacls, [directory, '/grant:r', ...allowed, '/Q', '/L'])
}

async function sidOf() {
  const output = await tool(whoami, ['/user', '/fo', 'csv', '/nh'])
  const match = output.match(/(?:^|,)\s*"?(S-1-\d+(?:-\d+)+)"?\s*$/im)
  if (!match) throw new Error(`could not read the SID from: ${output.slice(0, 200)}`)
  return match[1]
}

/** The old shape: every tool in its own turn. */
async function serial(directory) {
  const sid = await sidOf()
  await tool(icacls, [directory, '/L'])
  await writes(directory, sid)
}

/** The new shape: the two reads together, the writes after them. */
async function parallel(directory) {
  const [sid] = await Promise.all([sidOf(), tool(icacls, [directory, '/L'])])
  await writes(directory, sid)
}

async function measure(label, run_) {
  const directory = mkdtempSync(path.join(tmpdir(), `acl-${label}-`))
  const started = now()
  try {
    await run_(directory)
    return { label, ms: now() - started }
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

if (process.platform !== 'win32') {
  console.log('[acl-cost] the ACL pass is a Windows path; nothing to measure here')
  process.exit(0)
}

/**
 * Can this machine run the check at all?
 *
 * `icacls` is a privileged tool: some agent sandboxes refuse to start it, and a
 * run that threw a stack trace from inside it said "the instrument is broken"
 * when the truth was "this machine cannot ask the question". A check that cannot
 * run has to say so and stop — the same rule `entry-graph` follows for an entry
 * that does not bundle.
 */
try {
  await tool(icacls, ['/?'])
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error)
  console.log(
    `[acl-cost] skipped: this machine cannot run icacls (${detail.split('\n')[0]}), ` +
      'so the ACL pass cannot be measured here'
  )
  process.exit(0)
}

// Three rounds each, alternating, so the reading is not the cold-cache round
// alone and neither shape gets the warm one.
const serialRuns = []
const parallelRuns = []
for (let round = 0; round < 3; round += 1) {
  serialRuns.push((await measure(`serial-${round}`, serial)).ms)
  parallelRuns.push((await measure(`parallel-${round}`, parallel)).ms)
}

const median = (values) => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)]
const fastest = (values) => Math.min(...values)

console.log(JSON.stringify({
  // What the launch used to add to its own start-up: the whole check, run
  // one tool at a time on the main thread.
  serialRuns,
  serialMedianMs: median(serialRuns),
  // The shape the app runs now. The two reads do not wait for each other,
  // but on this machine that difference is inside the noise — the reading
  // that matters is the total, because the launch no longer pays it.
  parallelRuns,
  parallelMedianMs: median(parallelRuns),
  parallelFastestMs: fastest(parallelRuns),
  addedLatencyRemovedMs: median(serialRuns) - median(parallelRuns)
}, null, 2))
