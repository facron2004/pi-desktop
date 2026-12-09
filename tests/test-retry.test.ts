import assert from 'node:assert/strict'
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

test('a run without any TAP report is retried whole', () => {
  assert.deepEqual(planTestRetry(''), { retry: 'all', files: [] })
  assert.deepEqual(planTestRetry('Error: spawn EPERM\n    at ChildProcess.spawn'), {
    retry: 'all',
    files: []
  })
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
