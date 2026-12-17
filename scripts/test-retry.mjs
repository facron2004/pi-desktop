/**
 * When a run of the unit suites should be retried.
 *
 * `node --test` reports two kinds of failure across both its `spec` (default on
 * Node 22+) and `tap` reporters: a **test** (`✖ a test name (1.2ms)` /
 * `not ok 12 - a test name`) and a **suite file** (`✖ …\ux-core-wave3.test.mjs (120ms)`
 * / `not ok 202 - …\ux-core-wave3.test.mjs`). The second kind also appears next
 * to a real test failure inside that file — but a suite file that fails while
 * reporting **no test at all** never ran its tests: its process died at startup
 * (the Windows runner occasionally cannot spawn one more worker while three
 * other suites are running, and the next attempt on the same machine succeeds).
 * That is a runner hiccup, not a product failure, so the file is run once more
 * before the whole build is called red.
 *
 * A named test failure is never retried: it is a real assertion and must stay
 * red. Neither is a mixed report (a file failure plus a named failure), because
 * the named failure already explains it.
 *
 * @param {string} output Combined stdout and stderr of the `node --test` child.
 * @returns {{ retry: 'all' | 'files' | null, files: string[] }}
 */
export function planTestRetry(output) {
  const clean = String(output).replace(/\u001b\[[0-9;]*m/g, '')
  const lines = clean.split(/\r?\n/)
  const failures = []

  // TAP reporter: `not ok <n> - <name>`.
  for (const line of lines) {
    const match = /^\s*not ok \d+ - (.*)$/.exec(line)
    if (match) failures.push(match[1].trim())
  }

  // Spec reporter (Node 22+ default): prefer the `✖ failing tests:` summary
  // section so nested suite wrappers (`✖ grp (1.7ms)`) and inline duplicates
  // are not double-counted; fall back to inline `✖ <name> (<duration>ms)`
  // lines when given a partial spec snippet without a summary block.
  if (failures.length === 0) {
    const summaryIndex = lines.findIndex((line) => /^✖ failing tests:\s*$/.test(line))
    const specLines = summaryIndex >= 0 ? lines.slice(summaryIndex + 1) : lines
    const pattern = summaryIndex >= 0
      ? /^✖ (.+?) \(\d+(?:\.\d+)?m?s\)\s*$/
      : /^\s*✖ (.+?) \(\d+(?:\.\d+)?m?s\)\s*$/
    for (const line of specLines) {
      const match = pattern.exec(line)
      if (match) failures.push(match[1].trim())
    }
  }

  if (failures.length === 0) {
    // If the runner printed a test summary (`ℹ tests N` or TAP `1..N`), it ran
    // to completion and did not die before reporting — never blindly rerun the
    // whole suite. Only an empty/unreported crash gets a full retry.
    const completedReport = lines.some(
      (line) => /^ℹ tests \d+\s*$/.test(line) || /^1\.\.\d+\s*$/.test(line)
    )
    return completedReport ? { retry: null, files: [] } : { retry: 'all', files: [] }
  }

  const fileFailures = failures.filter((name) => /\.test\.mjs$/.test(name))
  if (fileFailures.length === failures.length) {
    return { retry: 'files', files: [...new Set(fileFailures)] }
  }
  return { retry: null, files: [] }
}
