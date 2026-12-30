import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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

test('missing paths with spaces or non-ASCII come back as missing without killing the child', async (t) => {
  const { root, git, cleanup: done } = repository()
  t.after(done)
  mkdirSync(path.join(root, 'dir with space'))
  writeFileSync(path.join(root, 'dir with space', 'present file.txt'), 'here\n')
  git('add', '.')
  git('commit', '-qm', 'add a path with spaces')
  await readGitObject(root, 'HEAD:text.txt')
  const helpersBefore = getGitObjectStats().helpersStarted

  const asciiMissing = await readGitObject(root, 'HEAD:dir with space/no such file.txt')
  assert.equal(asciiMissing.buffer, null)
  assert.equal(asciiMissing.missing, true)
  assert.equal(asciiMissing.unavailable, undefined)

  const utf8Missing = await readGitObject(root, 'HEAD:目录 二/缺失 文件.txt')
  assert.equal(utf8Missing.buffer, null)
  assert.equal(utf8Missing.missing, true)
  assert.equal(utf8Missing.unavailable, undefined)

  // The same child must answer the next real read with no restart, even when a
  // missing reply sits right before an ordinary blob reply in the pipe.
  const present = await readGitObject(root, 'HEAD:dir with space/present file.txt')
  assert.equal(present.buffer?.toString('utf8'), 'here\n')
  assert.equal(getGitObjectStats().helpersStarted, helpersBefore, 'a space-named missing path restarted the helper')
})

test('an ambiguous short object id is reported unavailable for the process fallback, not missing', async (t) => {
  const { root, cleanup: done } = repository()
  t.after(done)

  // Find a 4-hex prefix shared by two different blob bodies offline (birthday
  // bound: a few hundred hashes), then write only those two objects.
  const seen = new Map<string, Buffer>()
  let collision: { prefix: string; one: Buffer; two: Buffer } | undefined
  for (let index = 0; index < 200_000 && !collision; index += 1) {
    const body = Buffer.from(`ambiguous-blob-candidate-${index}`)
    const oid = createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex')
    const prefix = oid.slice(0, 4)
    const earlier = seen.get(prefix)
    if (earlier && !earlier.equals(body)) {
      collision = { prefix, one: earlier, two: body }
      break
    }
    seen.set(prefix, body)
  }
  assert.ok(collision, 'expected a 4-hex blob prefix collision within the search bound')
  for (const body of [collision.one, collision.two]) {
    const written = spawnSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], { input: body })
    assert.equal(written.status, 0, written.stderr?.toString())
  }

  await readGitObject(root, 'HEAD:text.txt')
  const helpersBefore = getGitObjectStats().helpersStarted
  const statsBefore = getGitObjectStats()
  const ambiguous = await readGitObject(root, collision.prefix)
  assert.equal(ambiguous.buffer, null)
  assert.notEqual(ambiguous.missing, true, 'an ambiguous spec was reported as a missing object')
  assert.ok(ambiguous.unavailable, 'an ambiguous spec did not keep the spawned process door open')

  const after = await readGitObject(root, 'HEAD:text.txt')
  assert.ok(after.buffer, 'the child stopped framing after an ambiguous reply')
  assert.equal(getGitObjectStats().helpersStarted, helpersBefore, 'an ambiguous reply restarted the child')
  const statsAfter = getGitObjectStats()
  assert.equal(statsAfter.fallbacks - statsBefore.fallbacks, 1, 'the ambiguous read was not counted as a fallback')
  assert.equal(statsAfter.misses - statsBefore.misses, 0, 'the ambiguous read was counted as a miss')
})

test('git-objects guards child.stdin errors and bounds pending requests with a per-request timeout', () => {
  const src = readFileSync(path.resolve(process.cwd(), 'src/main/git-objects.ts'), 'utf8')
  assert.match(src, /const REPLY_TIMEOUT_MS = 10_000/)
  assert.match(src, /child\.stdin\.on\('error',\s*\(\)\s*=>\s*stopHelper\(helper\)\)/)
  assert.match(src, /stopHelper\(helper,\s*'the helper timed out'\)/)
})
