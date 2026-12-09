/**
 * When a run of the unit suites should be retried.
 *
 * `node --test` reports two kinds of failure: a **test** (`not ok 12 - a test
 * name`) and a **suite file** (`not ok 202 - …\ux-core-wave3.test.mjs`). The
 * second kind also appears next to a real test failure inside that file — but a
 * suite file that fails while reporting **no test at all** never ran its tests:
 * its process died at startup (the Windows runner occasionally cannot spawn one
 * more worker while three other suites are running, and the next attempt on the
 * same machine succeeds). That is a runner hiccup, not a product failure, so the
 * file is run once more before the whole build is called red.
 *
 * A named test failure is never retried: it is a real assertion and must stay
 * red. Neither is a mixed report (a file failure plus a named failure), because
 * the named failure already explains it.
 *
 * @param {string} output Combined stdout and stderr of the `node --test` child.
 * @returns {{ retry: 'all' | 'files' | null, files: string[] }}
 */
export function planTestRetry(output) {
  const failures = []
  for (const line of String(output).split('\n')) {
    const match = /^\s*not ok \d+ - (.*)$/.exec(line)
    if (match) failures.push(match[1].trim())
  }
  if (failures.length === 0) {
    // No TAP at all: the runner was killed or could not start, so nothing was
    // measured. Re-running the whole invocation is the only useful answer.
    return { retry: 'all', files: [] }
  }
  const fileFailures = failures.filter((name) => /\.test\.mjs$/.test(name))
  if (fileFailures.length === failures.length) {
    return { retry: 'files', files: fileFailures }
  }
  return { retry: null, files: [] }
}
