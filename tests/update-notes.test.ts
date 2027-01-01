import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  MAX_RELEASE_NOTES_BYTES,
  RELEASE_NOTES_ASSET,
  UPDATE_NOTES_DIR,
  bundledReleaseNotes,
  fetchReleaseNotes,
  isReleaseVersion,
  loadReleaseNotes,
  readCachedReleaseNotes,
  writeCachedReleaseNotes
} from '../src/main/update-notes'

function tempDir(t: { after: (fn: () => void) => void }, prefix = 'pi-update-notes-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const notesUrl = (version: string): string =>
  `https://github.com/facron2004/pi-desktop/releases/download/v${version}/${RELEASE_NOTES_ASSET}`

test('only a plain major.minor.patch version can name release notes', () => {
  assert.equal(isReleaseVersion('0.18.1'), true)
  assert.equal(isReleaseVersion('1.2.3'), true)
  const invalid: unknown[] = [
    '',
    'v0.18.1',
    '0.18',
    '0.18.1.2',
    '../0.18.1',
    '0.18.1/../../etc/passwd',
    '0.18.1-beta.1',
    '0.18.x',
    ' 0.18.1',
    '0.18.1 ',
    '9'.repeat(65),
    null,
    undefined,
    123
  ]
  for (const version of invalid) {
    assert.equal(isReleaseVersion(version), false, `accepted ${String(version)}`)
  }
})

test('reads bundled notes from docs/releases with BOM and white space stripped', (t) => {
  const appPath = tempDir(t)
  const releaseDir = path.join(appPath, 'docs', 'releases')
  mkdirSync(releaseDir, { recursive: true })
  writeFileSync(
    path.join(releaseDir, 'v0.18.1.md'),
    '\uFEFF\n  # Pi Desktop v0.18.1\n\n- fixed things\n\n',
    'utf8'
  )

  assert.equal(bundledReleaseNotes('0.18.1', appPath), '# Pi Desktop v0.18.1\n\n- fixed things')
  assert.equal(bundledReleaseNotes('0.18.2', appPath), null, 'a missing note must be null')

  // A directory or a whitespace-only file is not a note.
  mkdirSync(path.join(releaseDir, 'v0.18.3.md'))
  writeFileSync(path.join(releaseDir, 'v0.18.4.md'), '  \n\t\n', 'utf8')
  assert.equal(bundledReleaseNotes('0.18.3', appPath), null)
  assert.equal(bundledReleaseNotes('0.18.4', appPath), null)

  // Oversized notes are refused whole rather than truncated.
  writeFileSync(path.join(releaseDir, 'v0.18.5.md'), 'a'.repeat(MAX_RELEASE_NOTES_BYTES + 1), 'utf8')
  writeFileSync(path.join(releaseDir, 'v0.18.6.md'), 'a'.repeat(MAX_RELEASE_NOTES_BYTES), 'utf8')
  assert.equal(bundledReleaseNotes('0.18.5', appPath), null)
  assert.equal(bundledReleaseNotes('0.18.6', appPath)?.length, MAX_RELEASE_NOTES_BYTES)

  // Traversal and prefixed versions never reach the filesystem.
  writeFileSync(path.join(appPath, 'secret.md'), 'secret', 'utf8')
  for (const version of ['../secret', '0.18.1/../../secret', 'v0.18.1', 'latest']) {
    assert.equal(bundledReleaseNotes(version, appPath), null, `read through ${version}`)
  }
})

test('caches notes under update-notes/v<version>.md and refuses invalid versions', (t) => {
  const userDataDir = tempDir(t)
  writeCachedReleaseNotes(userDataDir, '0.18.2', '\uFEFF  # Notes for 0.18.2  \n')

  const directory = path.join(userDataDir, UPDATE_NOTES_DIR)
  const file = path.join(directory, 'v0.18.2.md')
  assert.equal(existsSync(file), true)
  assert.equal(readFileSync(file, 'utf8'), '# Notes for 0.18.2')
  assert.equal(readCachedReleaseNotes(userDataDir, '0.18.2'), '# Notes for 0.18.2')
  assert.equal(readCachedReleaseNotes(userDataDir, '0.18.3'), null)
  assert.deepEqual(readdirSync(directory), ['v0.18.2.md'], 'an atomic-write temporary file was left behind')

  for (const invalid of ['../0.18.2', 'v0.18.2', '0.18.2/../../escape', 'latest', '']) {
    writeCachedReleaseNotes(userDataDir, invalid, 'should never be written')
    assert.equal(readCachedReleaseNotes(userDataDir, invalid), null, `cache read through ${invalid}`)
  }
  assert.equal(existsSync(path.join(userDataDir, 'v0.18.2.md')), false)
  assert.equal(existsSync(path.join(userDataDir, 'escape.md')), false)
  assert.deepEqual(readdirSync(directory), ['v0.18.2.md'])

  // Empty and oversized notes are not cached, and an oversized cache file is ignored on read.
  writeCachedReleaseNotes(userDataDir, '0.18.4', '   \n')
  writeCachedReleaseNotes(userDataDir, '0.18.5', 'a'.repeat(MAX_RELEASE_NOTES_BYTES + 1))
  assert.equal(readCachedReleaseNotes(userDataDir, '0.18.4'), null)
  assert.equal(readCachedReleaseNotes(userDataDir, '0.18.5'), null)
  writeFileSync(path.join(directory, 'v0.18.6.md'), 'a'.repeat(MAX_RELEASE_NOTES_BYTES + 1), 'utf8')
  assert.equal(readCachedReleaseNotes(userDataDir, '0.18.6'), null)
})

test('downloads the release note asset with the public URL, redirects followed and a User-Agent', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = []
  const fetcher: typeof fetch = async (input, init) => {
    requests.push({ url: String(input), init })
    return new Response('\n  # Release 0.18.2  \n', { status: 200 })
  }

  const notes = await fetchReleaseNotes('0.18.2', fetcher)
  assert.equal(notes, '# Release 0.18.2')
  assert.equal(requests.length, 1)
  assert.equal(requests[0]!.url, notesUrl('0.18.2'))
  assert.equal(requests[0]!.init?.redirect, 'follow')
  assert.equal(new Headers(requests[0]!.init?.headers).get('user-agent'), 'Pi-Desktop')
  assert.ok(requests[0]!.init?.signal instanceof AbortSignal, 'the request carries a timeout signal')

  let calls = 0
  const unexpected: typeof fetch = async () => {
    calls += 1
    return new Response('nope')
  }
  for (const version of ['../0.18.2', 'v0.18.2', '0.18']) {
    assert.equal(await fetchReleaseNotes(version, unexpected), null)
  }
  assert.equal(calls, 0, 'an invalid version reached the network')
})

test('non-OK, empty, oversized and failing responses answer null without throwing', async () => {
  const fetcherReturning = (response: Response): typeof fetch => async () => response
  assert.equal(await fetchReleaseNotes('0.18.2', fetcherReturning(new Response('missing', { status: 404 }))), null)
  assert.equal(await fetchReleaseNotes('0.18.2', fetcherReturning(new Response('', { status: 200 }))), null)
  assert.equal(await fetchReleaseNotes('0.18.2', fetcherReturning(new Response(' \n\t '))), null)

  // A declared length over the cap is refused before reading the body.
  const declaredOversize = new Response('short', {
    status: 200,
    headers: { 'content-length': String(MAX_RELEASE_NOTES_BYTES + 1) }
  })
  assert.equal(await fetchReleaseNotes('0.18.2', fetcherReturning(declaredOversize)), null)
  const declaredGarbage = new Response('short', {
    status: 200,
    headers: { 'content-length': 'not-a-number' }
  })
  assert.equal(await fetchReleaseNotes('0.18.2', fetcherReturning(declaredGarbage)), null)

  // Without a usable Content-Length the streaming cap still stops the read.
  assert.equal(
    await fetchReleaseNotes('0.18.2', fetcherReturning(new Response('a'.repeat(MAX_RELEASE_NOTES_BYTES + 1)))),
    null
  )
  let pulled = 0
  const huge = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1
      controller.enqueue(new Uint8Array(8 * 1024).fill(0x61))
    }
  })
  assert.equal(await fetchReleaseNotes('0.18.2', fetcherReturning(new Response(huge))), null)
  assert.ok(pulled < 100, `kept pulling ${pulled} chunks past the byte cap`)

  // Network failures never escape; exactly the cap is still a valid note.
  const offline: typeof fetch = async () => {
    throw new Error('offline')
  }
  assert.equal(await fetchReleaseNotes('0.18.2', offline), null)
  const atCap = 'a'.repeat(MAX_RELEASE_NOTES_BYTES)
  assert.equal(await fetchReleaseNotes('0.18.2', fetcherReturning(new Response(atCap))), atCap)
})

test('current-version notes prefer bundled, then cache, then remote; other versions skip bundled', async (t) => {
  const userDataDir = tempDir(t)
  const appPath = tempDir(t)
  const releaseDir = path.join(appPath, 'docs', 'releases')
  mkdirSync(releaseDir, { recursive: true })
  writeFileSync(path.join(releaseDir, 'v0.18.1.md'), '# Bundled 0.18.1\n', 'utf8')
  writeFileSync(path.join(releaseDir, 'v0.17.0.md'), '# Bundled 0.17.0\n', 'utf8')
  writeCachedReleaseNotes(userDataDir, '0.18.1', '# Cached 0.18.1\n')

  let fetches = 0
  const fetcher: typeof fetch = async () => {
    fetches += 1
    return new Response('\n# Remote\n\n')
  }

  // Bundled wins for the running version even when cache and remote exist.
  assert.deepEqual(
    await loadReleaseNotes('0.18.1', { userDataDir, appPath, currentVersion: '0.18.1', fetcher }),
    { version: '0.18.1', markdown: '# Bundled 0.18.1', source: 'bundled' }
  )
  assert.equal(fetches, 0)

  // The current version without bundled notes falls back to cache before remote.
  writeCachedReleaseNotes(userDataDir, '0.18.2', '# Cached 0.18.2\n')
  assert.deepEqual(
    await loadReleaseNotes('0.18.2', { userDataDir, appPath, currentVersion: '0.18.2', fetcher }),
    { version: '0.18.2', markdown: '# Cached 0.18.2', source: 'cache' }
  )
  assert.equal(fetches, 0)

  // Another version ignores its bundled file and prefers the cache.
  writeCachedReleaseNotes(userDataDir, '0.17.0', '# Cached 0.17.0\n')
  assert.deepEqual(
    await loadReleaseNotes('0.17.0', { userDataDir, appPath, currentVersion: '0.18.1', fetcher }),
    { version: '0.17.0', markdown: '# Cached 0.17.0', source: 'cache' }
  )
  assert.equal(fetches, 0)

  // A fresh version is fetched once and cached for the next launch.
  assert.deepEqual(
    await loadReleaseNotes('0.17.1', { userDataDir, appPath, currentVersion: '0.18.1', fetcher }),
    { version: '0.17.1', markdown: '# Remote', source: 'remote' }
  )
  assert.equal(fetches, 1)
  assert.equal(readCachedReleaseNotes(userDataDir, '0.17.1'), '# Remote')
  assert.deepEqual(
    await loadReleaseNotes('0.17.1', { userDataDir, appPath, currentVersion: '0.18.1', fetcher }),
    { version: '0.17.1', markdown: '# Remote', source: 'cache' }
  )
  assert.equal(fetches, 1)

  // Invalid versions are refused before any lookup, and a failed fetch caches nothing.
  assert.equal(
    await loadReleaseNotes('../0.18.1', { userDataDir, appPath, currentVersion: '0.18.1', fetcher }),
    null
  )
  assert.equal(
    await loadReleaseNotes('0.18.1/../../secret', { userDataDir, appPath, currentVersion: '0.18.1', fetcher }),
    null
  )
  const offline: typeof fetch = async () => {
    throw new Error('offline')
  }
  assert.equal(
    await loadReleaseNotes('0.17.2', { userDataDir, appPath, currentVersion: '0.18.1', fetcher: offline }),
    null
  )
  assert.equal(readCachedReleaseNotes(userDataDir, '0.17.2'), null)

  // No bundled notes, no cache and no network is simply no notes — never a throw.
  const emptyApp = tempDir(t)
  const emptyData = tempDir(t)
  assert.equal(
    await loadReleaseNotes('0.18.1', { userDataDir: emptyData, appPath: emptyApp, currentVersion: '0.18.1', fetcher: offline }),
    null
  )
})
