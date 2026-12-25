import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  getGitObjectStats,
  readGitObject,
  readGitObjects,
  stopGitObjectHelpers
} from '../src/main/git-objects'

/**
 * Stop the children and remove a fixture folder.
 *
 * A killed `cat-file` child lets go of the repository a moment after the signal,
 * so the folder is removed on a retry — Windows refuses a delete while the
 * process still holds a handle inside it.
 */
async function cleanup(root: string): Promise<void> {
  await stopGitObjectHelpers()
  // Windows keeps a directory busy for a moment after the process that held it
  // exits, so the delete waits rather than failing on the first attempt.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      rmSync(root, { recursive: true, force: true })
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  rmSync(root, { recursive: true, force: true })
}

function repository(): { root: string; git: (...args: string[]) => Buffer; cleanup: () => Promise<void> } {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'pi-desktop-objects-'))
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'buffer', stdio: ['ignore', 'pipe', 'pipe'] })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Pi Desktop test')
  git('config', 'user.email', 'pi-desktop-test@example.invalid')
  writeFileSync(path.join(root, 'text.txt'), 'first\nsecond\nthird\n')
  writeFileSync(path.join(root, 'binary.bin'), Buffer.from([0, 1, 2, 0, 255]))
  git('add', '.')
  git('commit', '-qm', 'first commit')
  return { root, git, cleanup: () => cleanup(root) }
}

test('a revision read is the bytes git show returns, and a missing object is null', async (t) => {
  const { root, git, cleanup: done } = repository()
  t.after(done)

  const text = await readGitObject(root, 'HEAD:text.txt')
  assert.equal(text.buffer?.toString('utf8'), git('show', 'HEAD:text.txt').toString('utf8'))
  assert.equal(text.unavailable, undefined)

  const binary = await readGitObject(root, 'HEAD:binary.bin')
  assert.deepEqual(binary.buffer, git('show', 'HEAD:binary.bin'))

  const missing = await readGitObject(root, 'HEAD:not-there.txt')
  assert.equal(missing.buffer, null)
  assert.equal(missing.unavailable, undefined, 'a missing object was reported as a failed helper')
})

test('one child carries the reads after the first, and a stopped child is replaced', async (t) => {
  const { root, cleanup: done } = repository()
  t.after(done)

  const before = getGitObjectStats().helpersStarted
  const first = await readGitObject(root, 'HEAD:text.txt')
  assert.ok(first.buffer)
  const started = getGitObjectStats().helpersStarted
  assert.equal(started - before, 1, 'the first read did not start exactly one child')

  for (let index = 0; index < 4; index += 1) {
    const again = await readGitObject(root, 'HEAD:text.txt')
    assert.ok(again.buffer)
  }
  assert.equal(getGitObjectStats().helpersStarted, started, 'a read started another child')

  stopGitObjectHelpers()
  const replaced = await readGitObject(root, 'HEAD:text.txt')
  assert.ok(replaced.buffer, 'a read after the stop came back empty')
  assert.equal(getGitObjectStats().helpersStarted, started + 1, 'the stopped child was not replaced')
})

test('several specs in one call keep their order and their bytes', async (t) => {
  const { root, git, cleanup: done } = repository()
  t.after(done)

  const readings = await readGitObjects(root, ['HEAD:text.txt', 'HEAD:binary.bin', 'HEAD:missing.txt'])
  assert.equal(readings.length, 3)
  assert.equal(readings[0]?.buffer?.toString('utf8'), git('show', 'HEAD:text.txt').toString('utf8'))
  assert.deepEqual(readings[1]?.buffer, git('show', 'HEAD:binary.bin'))
  assert.equal(readings[2]?.buffer, null)
})

test('a spec the child cannot carry, or an empty one, is refused instead of guessed', async (t) => {
  const { root, cleanup: done } = repository()
  t.after(done)

  const before = getGitObjectStats().fallbacks
  const newline = await readGitObject(root, 'HEAD:odd\nname.txt')
  assert.equal(newline.buffer, null)
  assert.match(newline.unavailable ?? '', /newline/)
  const empty = await readGitObject(root, '')
  assert.equal(empty.buffer, null)
  assert.equal(empty.unavailable, 'empty')
  // A refusal is counted, so an instrument can tell "the child could not" from
  // "there is no such object".
  assert.equal(getGitObjectStats().fallbacks - before, 2)

  // The child is still usable after a refusal.
  const after = await readGitObject(root, 'HEAD:text.txt')
  assert.ok(after.buffer, 'a refusal ended the child')
})

test('concurrent reads both answer, and the child is not restarted', async (t) => {
  const { root, git, cleanup: done } = repository()
  t.after(done)

  const before = getGitObjectStats().helpersStarted
  const [one, two] = await Promise.all([
    readGitObject(root, 'HEAD:text.txt'),
    readGitObject(root, 'HEAD:binary.bin')
  ])
  assert.equal(one.buffer?.toString('utf8'), git('show', 'HEAD:text.txt').toString('utf8'))
  assert.deepEqual(two.buffer, git('show', 'HEAD:binary.bin'))
  assert.equal(getGitObjectStats().helpersStarted - before, 1, 'concurrent reads started more than one child')
})

test('a folder that is not a repository answers null rather than throwing', async (t) => {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'pi-desktop-not-a-repo-'))
  t.after(() => cleanup(root))
  // `cat-file` cannot run outside a repository: the child stops, the read says so,
  // and the caller keeps its process. Nothing throws.
  const reading = await readGitObject(root, 'HEAD:x.txt')
  assert.equal(reading.buffer, null)
  assert.ok(reading.unavailable, 'a child that cannot run was reported as a missing object')
})
