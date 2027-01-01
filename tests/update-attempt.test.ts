import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  MAX_UPDATE_ATTEMPT_BYTES,
  UPDATE_ATTEMPT_FILE,
  UPDATE_ATTEMPT_STALE_MS,
  clearUpdateAttempt,
  consumeUpdateAttempt,
  readUpdateAttempt,
  recordUpdateAttempt
} from '../src/main/update-attempt'

function tempDir(t: { after: (fn: () => void) => void }, prefix = 'pi-update-attempt-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const attemptPath = (dir: string): string => path.join(dir, UPDATE_ATTEMPT_FILE)

test('records an attempt atomically and reads it back', (t) => {
  const dir = tempDir(t)
  assert.equal(readUpdateAttempt(dir), null)

  const startedAt = Date.now()
  recordUpdateAttempt(dir, '0.18.0', '0.18.1', startedAt)
  assert.deepEqual(readUpdateAttempt(dir, startedAt + 1_000), {
    fromVersion: '0.18.0',
    targetVersion: '0.18.1',
    startedAt
  })
  assert.deepEqual(readdirSync(dir), [UPDATE_ATTEMPT_FILE], 'an atomic-write temporary file was left behind')

  // A second record replaces the first; no leftover temporary is kept.
  recordUpdateAttempt(dir, '0.18.1', '0.18.2', startedAt + 1)
  assert.deepEqual(readdirSync(dir), [UPDATE_ATTEMPT_FILE])
  assert.equal(readUpdateAttempt(dir, startedAt + 1_000)?.targetVersion, '0.18.2')

  // A BOM is tolerated like every other JSON record on disk.
  writeFileSync(
    attemptPath(dir),
    `\uFEFF${JSON.stringify({ fromVersion: '0.18.0', targetVersion: '0.18.1', startedAt })}`,
    'utf8'
  )
  assert.equal(readUpdateAttempt(dir, startedAt + 1_000)?.targetVersion, '0.18.1')

  clearUpdateAttempt(dir)
  assert.equal(existsSync(attemptPath(dir)), false)
  assert.equal(readUpdateAttempt(dir), null)
  assert.doesNotThrow(() => clearUpdateAttempt(dir), 'clearing a missing record must not throw')
})

test('refuses malformed versions and start times when recording', (t) => {
  const dir = tempDir(t)
  const pairs: Array<[string, string]> = [
    ['../0.18.0', '0.18.1'],
    ['0.18.0', 'v0.18.1'],
    ['0.18', '0.18.1'],
    ['0.18.0', '0.18.1/../../escape'],
    ['', '0.18.1']
  ]
  for (const [fromVersion, targetVersion] of pairs) {
    recordUpdateAttempt(dir, fromVersion, targetVersion)
  }
  recordUpdateAttempt(dir, '0.18.0', '0.18.1', Number.NaN)
  recordUpdateAttempt(dir, '0.18.0', '0.18.1', Number.POSITIVE_INFINITY)
  recordUpdateAttempt(dir, '0.18.0', '0.18.1', 'soon' as unknown as number)
  assert.equal(existsSync(attemptPath(dir)), false)
})

test('consume reports an update that landed once and removes the file', (t) => {
  const dir = tempDir(t)
  const now = 1_800_000_000_000
  recordUpdateAttempt(dir, '0.18.0', '0.18.1', now - 60_000)

  assert.deepEqual(consumeUpdateAttempt(dir, '0.18.1', now), { kind: 'updated', version: '0.18.1' })
  assert.equal(existsSync(attemptPath(dir)), false)
  assert.equal(consumeUpdateAttempt(dir, '0.18.1', now), null, 'the outcome was delivered twice')
})

test('consume reports a failed attempt when the old version comes back', (t) => {
  const dir = tempDir(t)
  const now = 1_800_000_000_000
  recordUpdateAttempt(dir, '0.18.0', '0.18.1', now - 60_000)

  assert.deepEqual(consumeUpdateAttempt(dir, '0.18.0', now), {
    kind: 'failed',
    fromVersion: '0.18.0',
    targetVersion: '0.18.1'
  })
  assert.equal(existsSync(attemptPath(dir)), false)
  assert.equal(consumeUpdateAttempt(dir, '0.18.0', now), null)
})

test('an unrelated running version consumes the record without a verdict', (t) => {
  const dir = tempDir(t)
  recordUpdateAttempt(dir, '0.18.0', '0.18.1', Date.now())
  assert.equal(consumeUpdateAttempt(dir, '0.19.0'), null)
  assert.equal(existsSync(attemptPath(dir)), false)
})

test('attempts older than 30 minutes are removed and yield null', (t) => {
  const dir = tempDir(t)
  const now = 1_800_000_000_000

  recordUpdateAttempt(dir, '0.18.0', '0.18.1', now - UPDATE_ATTEMPT_STALE_MS - 1)
  assert.equal(readUpdateAttempt(dir, now), null)
  assert.equal(existsSync(attemptPath(dir)), false, 'a stale read left the record behind')

  recordUpdateAttempt(dir, '0.18.0', '0.18.1', now - UPDATE_ATTEMPT_STALE_MS - 1)
  assert.equal(consumeUpdateAttempt(dir, '0.18.1', now), null)
  assert.equal(existsSync(attemptPath(dir)), false, 'a stale consume left the record behind')

  // The boundary is strict: exactly 30 minutes old is still this launch's attempt.
  recordUpdateAttempt(dir, '0.18.0', '0.18.1', now - UPDATE_ATTEMPT_STALE_MS)
  assert.deepEqual(consumeUpdateAttempt(dir, '0.18.1', now), { kind: 'updated', version: '0.18.1' })
})

test('corrupt, malformed and oversized records are ignored and consumed away', (t) => {
  const dir = tempDir(t)
  const file = attemptPath(dir)
  const cases: string[] = [
    '{ not json',
    'null',
    '[]',
    JSON.stringify({ fromVersion: '0.18.0', targetVersion: '0.18.1' }),
    JSON.stringify({ fromVersion: '0.18.0', targetVersion: 'v0.18.1', startedAt: 1 }),
    JSON.stringify({ fromVersion: '../0.18.0', targetVersion: '0.18.1', startedAt: 1 }),
    JSON.stringify({ fromVersion: '0.18.0', targetVersion: '0.18.1', startedAt: 'yesterday' }),
    '{"fromVersion":"0.18.0","targetVersion":"0.18.1","startedAt":1e999}'
  ]
  for (const content of cases) {
    writeFileSync(file, content, 'utf8')
    assert.equal(readUpdateAttempt(dir, 1_800_000_000_000), null, `read accepted ${content}`)
    assert.equal(consumeUpdateAttempt(dir, '0.18.1', 1_800_000_000_000), null, `consume accepted ${content}`)
    assert.equal(existsSync(file), false, 'consume left the corrupt record behind')
  }

  // Oversized even when the JSON inside is valid.
  const valid = JSON.stringify({ fromVersion: '0.18.0', targetVersion: '0.18.1', startedAt: 1 })
  writeFileSync(file, valid + ' '.repeat(MAX_UPDATE_ATTEMPT_BYTES), 'utf8')
  assert.equal(readUpdateAttempt(dir, 1_800_000_000_000), null)
  assert.equal(consumeUpdateAttempt(dir, '0.18.1', 1_800_000_000_000), null)
  assert.equal(existsSync(file), false)
})

test('attempt helpers never throw on unusable directories', (t) => {
  // The failing write below is the case under test; its diagnostic is expected.
  t.mock.method(console, 'error', () => {})
  assert.doesNotThrow(() => clearUpdateAttempt(''))
  assert.doesNotThrow(() => recordUpdateAttempt('', '0.18.0', '0.18.1'))
  assert.equal(readUpdateAttempt(''), null)
  assert.equal(consumeUpdateAttempt('', '0.18.1'), null)

  // A plain file where the userData directory should be cannot be written to or read from.
  const parent = tempDir(t)
  const blocker = path.join(parent, 'blocked')
  writeFileSync(blocker, 'not a directory', 'utf8')
  assert.doesNotThrow(() => recordUpdateAttempt(blocker, '0.18.0', '0.18.1'))
  assert.equal(readUpdateAttempt(blocker), null)
  assert.equal(consumeUpdateAttempt(blocker, '0.18.1'), null)
})
