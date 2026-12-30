import assert from 'node:assert/strict'
import { test } from 'node:test'
import fsPromises, { mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  cleanupStorage,
  readStorageUsage,
  resetStorageUsageCachesForTests,
  type StorageUsagePaths
} from '../src/main/storage-usage'

async function writeSized(file: string, size: number): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, 'x'.repeat(size))
}

async function fixture(t: { after: (fn: () => Promise<void>) => void }): Promise<{
  root: string
  paths: StorageUsagePaths
}> {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-storage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const userData = path.join(root, 'userData')
  const sessions = path.join(root, 'sessions')
  const logsDir = path.join(userData, 'logs')
  const piCliDir = path.join(userData, 'pi-cli')
  const updatesDir = path.join(userData, 'updates')

  await writeSized(path.join(sessions, '--C--proj--', 'one.jsonl'), 100)
  await writeSized(path.join(sessions, 'flat.jsonl'), 20)
  await writeSized(path.join(sessions, '_side-chats', '--C--proj--', 'side.jsonl'), 30)
  await writeSized(path.join(userData, 'chats', 'note.txt'), 20)
  await writeSized(path.join(userData, 'memories', 'memories.json'), 10)
  await writeSized(path.join(userData, 'session-search-index', 'a.json'), 30)
  await writeSized(path.join(userData, 'session-index.json'), 40)
  await writeSized(path.join(updatesDir, 'installer.exe'), 50)
  await writeSized(path.join(updatesDir, 'installer.json'), 10)
  await writeSized(path.join(updatesDir, 'download-fresh', 'installer.exe'), 5)
  await mkdir(path.join(piCliDir, 'installed', '1.0.0', 'node_modules'), { recursive: true })
  await writeFile(path.join(piCliDir, 'installed', '1.0.0', 'node_modules', 'x'), 'xxxxxxx')
  await mkdir(path.join(piCliDir, 'installed', '2.0.0', 'node_modules'), { recursive: true })
  await writeFile(path.join(piCliDir, 'installed', '2.0.0', 'node_modules', 'x'), 'xxxxxxxxx')
  await writeFile(path.join(piCliDir, 'current.json'), '{"version":"2.0.0"}')
  await writeSized(path.join(logsDir, 'pi-desktop.log'), 11)
  await writeSized(path.join(userData, 'settings.json'), 3)
  await writeSized(path.join(userData, 'data-imports.json'), 4)

  return {
    root,
    paths: { userData, sessionRoots: [sessions], logsDir, piCliDir, updatesDir }
  }
}

const areaOf = (report: Awaited<ReturnType<typeof readStorageUsage>>, id: string) => {
  const area = report.areas.find((candidate) => candidate.id === id)
  assert.ok(area, `${id} is missing from the report`)
  return area
}

test('the report counts each area and splits user data from rebuildable stores', async (t) => {
  const { paths } = await fixture(t)
  const report = await readStorageUsage(paths)

  assert.equal(areaOf(report, 'conversations').bytes, 120)
  assert.equal(areaOf(report, 'conversations').files, 2)
  assert.equal(areaOf(report, 'conversations').parts?.[0]?.bytes, 120)
  assert.equal(areaOf(report, 'sideChats').bytes, 30)
  assert.equal(areaOf(report, 'chats').bytes, 20)
  assert.equal(areaOf(report, 'memories').bytes, 10)
  assert.equal(areaOf(report, 'indexes').bytes, 70)
  assert.equal(areaOf(report, 'updates').bytes, 65)
  assert.equal(areaOf(report, 'cli').bytes, 35)
  assert.equal(areaOf(report, 'logs').bytes, 11)
  assert.equal(areaOf(report, 'state').bytes, 7)

  assert.equal(report.userBytes, 120 + 30 + 20 + 10 + 7)
  assert.equal(report.rebuildableBytes, 70 + 65 + 35 + 11)
  assert.equal(report.totalBytes, report.userBytes + report.rebuildableBytes)
  assert.equal(report.truncated, false)
  assert.ok(report.scannedAt > 0)
})

test('a missing data folder is an empty report, not an error', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-storage-empty-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const report = await readStorageUsage({
    userData: path.join(root, 'nowhere'),
    sessionRoots: [path.join(root, 'no-sessions')],
    logsDir: path.join(root, 'no-logs')
  })
  assert.equal(report.totalBytes, 0)
  assert.equal(report.areas.length, 9)
})

test('a symlink inside an area is measured as nothing', async (t) => {
  const { root, paths } = await fixture(t)
  const target = path.join(root, 'outside.bin')
  await writeSized(target, 4096)
  try {
    await symlink(target, path.join(paths.userData, 'chats', 'link.bin'), 'file')
  } catch {
    // Windows without the symlink privilege: the walk's refusal is covered by
    // the lint walk and the session reader; there is nothing to measure here.
    return
  }
  const report = await readStorageUsage(paths)
  assert.equal(areaOf(report, 'chats').bytes, 20)
})

test('cleaning indexes removes only the rebuildable sidecars', async (t) => {
  const { paths } = await fixture(t)
  const result = await cleanupStorage('indexes', paths)
  assert.equal(result.freedBytes, 70)
  assert.equal(result.freedFiles, 2)
  assert.equal(areaOf(result.report, 'indexes').bytes, 0)
  // Conversations and memories are user data and stay exactly as they were.
  assert.equal(areaOf(result.report, 'conversations').bytes, 120)
  assert.equal(areaOf(result.report, 'memories').bytes, 10)
  assert.equal(areaOf(result.report, 'chats').bytes, 20)
})

test('cleaning the CLI keeps the active version', async (t) => {
  const { paths } = await fixture(t)
  const result = await cleanupStorage('cli', paths)
  assert.equal(result.freedBytes, 7)
  assert.equal(areaOf(result.report, 'cli').bytes, 35 - 7)
  assert.equal(areaOf(result.report, 'cli').files, 2)
  const report = await readStorageUsage(paths)
  assert.equal(areaOf(report, 'cli').bytes, 28)
})

test('cleaning updates removes the installer but not a live staging folder', async (t) => {
  const { paths } = await fixture(t)
  const first = await cleanupStorage('updates', paths)
  assert.equal(first.freedBytes, 60)
  assert.equal(areaOf(first.report, 'updates').bytes, 5)

  const stale = new Date(Date.now() - 2 * 60 * 60_000)
  const staging = path.join(paths.updatesDir as string, 'download-fresh')
  await utimes(staging, stale, stale)
  // Windows does not bump the folder's mtime when the installer is streamed
  // into it, so the file's own mtime is what says the download is alive.
  await utimes(path.join(staging, 'installer.exe'), new Date(), new Date())
  const freshInside = await cleanupStorage('updates', paths)
  assert.equal(freshInside.freedBytes, 0)
  assert.equal(areaOf(freshInside.report, 'updates').bytes, 5)

  await utimes(path.join(staging, 'installer.exe'), stale, stale)
  const second = await cleanupStorage('updates', paths)
  assert.equal(second.freedBytes, 5)
  assert.equal(areaOf(second.report, 'updates').bytes, 0)
})

test('a nested session root does not count the same conversation twice', async (t) => {
  const { paths } = await fixture(t)
  const nested = path.join(paths.sessionRoots[0] as string, 'archive')
  await writeSized(path.join(nested, 'two.jsonl'), 40)
  const report = await readStorageUsage({
    ...paths,
    sessionRoots: [paths.sessionRoots[0] as string, nested]
  })
  assert.equal(areaOf(report, 'conversations').bytes, 160)
  assert.equal(areaOf(report, 'conversations').files, 3)
})

test('cleaning logs removes the diagnostic file', async (t) => {
  const { paths } = await fixture(t)
  const result = await cleanupStorage('logs', paths)
  assert.equal(result.freedBytes, 11)
  assert.equal(areaOf(result.report, 'logs').bytes, 0)
})

test('the CLI tree is measured once per change and re-measured when it changes', async (t) => {
  resetStorageUsageCachesForTests()
  const { paths } = await fixture(t)
  assert.equal(areaOf(await readStorageUsage(paths), 'cli').bytes, 35)
  // Nothing changed: the kept reading answers with the same totals.
  assert.equal(areaOf(await readStorageUsage(paths), 'cli').bytes, 35)
  // Writing into a version folder moves that folder's own mtime, which is the
  // signature the cache trusts; the next read walks and counts the new file.
  const version = path.join(paths.piCliDir as string, 'installed', '2.0.0')
  await writeSized(path.join(version, 'extra'), 5)
  const moved = new Date()
  await utimes(version, moved, moved)
  assert.equal(areaOf(await readStorageUsage(paths), 'cli').bytes, 40)
  resetStorageUsageCachesForTests()
})

test('an unknown cleanup id is refused', async (t) => {
  const { paths } = await fixture(t)
  await assert.rejects(cleanupStorage('state' as never, paths), /Unknown storage category/)
})

test('cleanupStorage("cli") keeps all installed CLI copies when lstat(current.json) hits a non-ENOENT error', async (t) => {
  resetStorageUsageCachesForTests()
  const { paths } = await fixture(t)
  const recordFile = path.join(paths.piCliDir as string, 'current.json')
  const origLstat = fsPromises.lstat
  const mocked = t.mock.method(fsPromises, 'lstat', (target: Parameters<typeof origLstat>[0], ...rest: unknown[]) => {
    if (path.resolve(String(target)).toLowerCase() === path.resolve(recordFile).toLowerCase()) {
      return Promise.reject(Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }))
    }
    return (origLstat as (...a: unknown[]) => unknown)(target, ...rest)
  })
  syncBuiltinESMExports()
  try {
    const result = await cleanupStorage('cli', paths)
    assert.equal(result.freedBytes, 0)
    assert.equal(result.freedFiles, 0)
    assert.ok(result.skipped.includes(recordFile), 'unreadable current.json must be recorded in skipped')
  } finally {
    mocked.mock.restore()
    syncBuiltinESMExports()
  }
  // Both installed versions (including the active 2.0.0) must remain intact on disk.
  await stat(path.join(paths.piCliDir as string, 'installed', '2.0.0', 'node_modules', 'x'))
  await stat(path.join(paths.piCliDir as string, 'installed', '1.0.0', 'node_modules', 'x'))
})

test('cleanupStorage("cli") invalidates cliCache and removes storage-cli-cache.json even when version folder mtime stays unchanged', async (t) => {
  resetStorageUsageCachesForTests()
  const { paths } = await fixture(t)
  // Populate both in-memory cliCache and persisted storage-cli-cache.json.
  const initial = await readStorageUsage(paths)
  assert.equal(areaOf(initial, 'cli').bytes, 35)
  const cacheFile = path.join(paths.userData, 'storage-cli-cache.json')
  await stat(cacheFile)

  // Simulate a deep partial delete inside installed/1.0.0/node_modules whose
  // top-level version directory mtime stays pinned (as on Windows NTFS).
  const oldVerDir = path.join(paths.piCliDir as string, 'installed', '1.0.0')
  const verMtime = (await stat(oldVerDir)).mtime
  await writeSized(path.join(oldVerDir, 'node_modules', 'extra'), 10)
  await utimes(oldVerDir, verMtime, verMtime)

  // Even if cliCleanup deletes old versions or partially deletes, cliCache and
  // storage-cli-cache.json are dropped so readStorageUsage re-walks accurately.
  const result = await cleanupStorage('cli', paths)
  assert.equal(areaOf(result.report, 'cli').bytes, 28)
  // Concurrent readStorageUsage calls must not collide on temp files or leak .tmp files.
  resetStorageUsageCachesForTests()
  await Promise.all([readStorageUsage(paths), readStorageUsage(paths), readStorageUsage(paths)])
  const rootFiles = await readdir(paths.userData)
  assert.equal(
    rootFiles.some((name) => name.includes('storage-cli-cache.json') && name.endsWith('.tmp')),
    false,
    'concurrent persisted CLI cache writes must not leak .tmp files'
  )
})
