import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { planTestRetry } from '../scripts/test-retry.mjs'

/**
 * The unit runner retries one thing only: a suite process that died before it
 * could report a single test. Everything a test asserts stays red on the first
 * failure, and a file failure beside a named failure is not a runner hiccup.
 */
test('a suite that reports no test is rerun once, by file', () => {
  const output = [
    'ok 201 - a test in another suite',
    'not ok 202 - C:\\\\Users\\\\runneradmin\\\\AppData\\\\Local\\\\Temp\\\\pi-desktop-tests-x\\\\ux-core-wave3.test.mjs',
    '  ---',
    "  error: 'test failed'",
    '  ...',
    '1..2409'
  ].join('\n')
  const plan = planTestRetry(output)
  assert.equal(plan.retry, 'files')
  assert.deepEqual(plan.files, [
    'C:\\\\Users\\\\runneradmin\\\\AppData\\\\Local\\\\Temp\\\\pi-desktop-tests-x\\\\ux-core-wave3.test.mjs'
  ])
})

test('a named test failure is never retried', () => {
  const output = [
    'not ok 12 - a project keeps the icon and the tint it was given',
    '  ---',
    '  error: expected true',
    '  ...'
  ].join('\n')
  assert.deepEqual(planTestRetry(output), { retry: null, files: [] })
})

test('a file failure beside a named test failure is not a runner hiccup', () => {
  const output = [
    'not ok 12 - a project keeps the icon and the tint it was given',
    'not ok 202 - C:\\\\tmp\\\\turns.test.mjs'
  ].join('\n')
  assert.deepEqual(planTestRetry(output), { retry: null, files: [] })
})

test('a run without any test report is retried whole', () => {
  assert.deepEqual(planTestRetry(''), { retry: 'all', files: [] })
  assert.deepEqual(planTestRetry('Error: spawn EPERM\n    at ChildProcess.spawn'), {
    retry: 'all',
    files: []
  })
})

test('a completed test summary with no recognized failure line is not retried whole', () => {
  const specSummary = ['✔ ok (1.0ms)', 'ℹ tests 1', 'ℹ fail 0'].join('\n')
  assert.deepEqual(planTestRetry(specSummary), { retry: null, files: [] })
  const tapSummary = ['ok 1 - ok', '1..1'].join('\n')
  assert.deepEqual(planTestRetry(tapSummary), { retry: null, files: [] })
})

test('several dying suites are retried together, and passing lines are ignored', () => {
  const output = [
    'ok 1 - a test',
    'not ok 3 - C:\\\\tmp\\\\a.test.mjs',
    'not ok 9 - D:\\\\a\\\\b.test.mjs'
  ].join('\n')
  assert.deepEqual(planTestRetry(output), {
    retry: 'files',
    files: ['C:\\\\tmp\\\\a.test.mjs', 'D:\\\\a\\\\b.test.mjs']
  })
})

test('spec reporter output with ANSI codes is parsed accurately', () => {
  const coloredFail = [
    '\u001b[31m✖ failing tests:\u001b[39m',
    '',
    'test at C:\\tmp\\settings.test.mjs:1:1',
    '\u001b[31m✖ a settings lock held by another instance (661.4ms)\u001b[39m',
    '  AssertionError: expected < 500ms'
  ].join('\n')
  assert.deepEqual(planTestRetry(coloredFail), { retry: null, files: [] })
})

test('real node --test spec output: named failure is never retried, dying suite retries only that file, mixed stays red', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-test-retry-real-'))
  try {
    const passFile = path.join(dir, 'pass.test.mjs')
    const failFile = path.join(dir, 'fail.test.mjs')
    const dieFile = path.join(dir, 'die.test.mjs')
    writeFileSync(passFile, "import { test } from 'node:test'\ntest('ok', () => {})\n")
    writeFileSync(
      failFile,
      "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\ntest('deliberate failure', () => { assert.equal(1, 2) })\n"
    )
    writeFileSync(dieFile, 'process.exit(1)\n')

    const childEnv = { ...process.env }
    delete childEnv.NODE_TEST_CONTEXT
    // The runner this test targets is the one a loaded Windows runner trips:
    // `spawnSync` can fail to start one more child (EPERM/EAGAIN) and report no
    // output at all. That is the hiccup `planTestRetry` exists for, so the test
    // must not call it a product failure — try the same child again, and fail
    // with the spawn error only after three silent attempts.
    const runSpec = (files: string[]) => {
      let lastError: Error | undefined
      let lastOutput = ''
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const res = spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...files], {
          encoding: 'utf8',
          env: childEnv
        })
        if (res.error) lastError = res.error
        lastOutput = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
        if (res.status !== null && lastOutput.trim()) {
          assert.notEqual(res.status, 0)
          return lastOutput
        }
      }
      throw lastError ?? new Error(`node --test produced no report: ${lastOutput.slice(0, 500)}`)
    }

    // Real named test failure must NOT trigger a retry.
    const namedOutput = runSpec([passFile, failFile])
    assert.deepEqual(planTestRetry(namedOutput), { retry: null, files: [] }, namedOutput)

    // A suite process dying before reporting any test retries ONLY that file.
    const diePlan = planTestRetry(runSpec([passFile, dieFile]))
    assert.equal(diePlan.retry, 'files')
    assert.equal(diePlan.files.length, 1)
    assert.equal(path.basename(diePlan.files[0]), 'die.test.mjs')

    // A dying suite alongside a real named failure must NOT trigger a retry.
    const mixedOutput = runSpec([failFile, dieFile])
    assert.deepEqual(planTestRetry(mixedOutput), { retry: null, files: [] }, mixedOutput)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
