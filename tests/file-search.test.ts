import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { getFileSearchStats, invalidateFileSearchWalk, searchWorkspaceFiles, walkProjectFiles } from '../src/main/file-search'

/**
 * One walk answers the keystrokes after it.
 *
 * The composer asks for the project's files once per keystroke (debounced), and a
 * query walks the workspace — 100–300 ms on a project of a few thousand files on
 * the developer's machine — so typing `@comp` walked it five times. A walk that
 * reached the end of the tree is kept for fifteen seconds and the queries after it
 * are answered in memory; `invalidateFileSearchWalk` drops it (a project switch, a
 * rename) and the next query walks again.
 */

function fixture(): { root: string; cleanup: () => void } {
  const temp = realpathSync(os.tmpdir())
  const root = mkdtempSync(path.join(temp, 'pi-desktop-file-search-test-'))
  mkdirSync(path.join(root, 'src', 'renderer'), { recursive: true })
  mkdirSync(path.join(root, 'node_modules', 'left-pad'), { recursive: true })
  writeFileSync(path.join(root, 'src', 'renderer', 'App.tsx'), 'export const App = 1\n')
  writeFileSync(path.join(root, 'src', 'renderer', 'store.ts'), 'export const store = 1\n')
  writeFileSync(path.join(root, 'src', 'main.ts'), 'export const main = 1\n')
  writeFileSync(path.join(root, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1\n')
  writeFileSync(path.join(root, 'README.md'), '# readme\n')
  return {
    root,
    cleanup: () => {
      const target = realpathSync(root)
      assert.equal(path.dirname(target), temp)
      assert.ok(path.basename(target).startsWith('pi-desktop-file-search-test-'))
      rmSync(target, { recursive: true, force: true })
    }
  }
}

/** What one query cost in walks, and what it returned. */
async function query(root: string, needle: string, limit = 12) {
  const before = getFileSearchStats()
  const value = await searchWorkspaceFiles(root, needle, { limit })
  const after = getFileSearchStats()
  return { value, walks: after.walks - before.walks, reused: after.reused - before.reused }
}

test('cold walks keep exact disk names and normalize only search paths', async () => {
  const { root, cleanup } = fixture()
  try {
    const folder = path.join(root, 'Mixed Case', '中文.Σ')
    mkdirSync(folder, { recursive: true })
    const target = path.join(folder, 'App.TSX')
    writeFileSync(target, 'test')
    const seen = new Map<string, string>()
    await walkProjectFiles(root + path.sep, file => {
      seen.set(file.full, file.relative)
      return true
    })
    assert.equal(seen.size, 5)
    assert.equal(seen.get(target), path.relative(root, target).replace(/\\/g, '/').toLowerCase())
    assert.equal(seen.get(path.join(root, 'README.md')), 'readme.md')
    writeFileSync(path.join(folder, 'other.ts'), '')
    const stopped = await walkProjectFiles(folder, async () => false, { keep: true })
    assert.equal(stopped.entries, 1)
    assert.equal(stopped.truncated, true)
  } finally {
    cleanup()
  }
})

test('idle walks expire without another query and replacement walks get their full lifetime', async t => {
  const { root, cleanup } = fixture()
  invalidateFileSearchWalk()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    await walkProjectFiles(root, () => true, { keep: true })
    t.mock.timers.tick(10_000)
    await walkProjectFiles(root, () => true, { keep: true })
    t.mock.timers.tick(5_000)
    assert.equal(getFileSearchStats().cachedEntries, 4)
    t.mock.timers.tick(10_000)
    assert.equal(getFileSearchStats().cachedEntries, 0)
    assert.equal((await query(root, 'app')).walks, 1)
  } finally {
    invalidateFileSearchWalk()
    cleanup()
  }
})

test('a walk invalidated before completion cannot restore stale paths', async () => {
  const { root, cleanup } = fixture()
  invalidateFileSearchWalk()
  try {
    const pending = walkProjectFiles(root, () => true, { keep: true })
    invalidateFileSearchWalk()
    assert.equal((await pending).complete, true)
    assert.equal(getFileSearchStats().cachedEntries, 0)
  } finally {
    invalidateFileSearchWalk()
    cleanup()
  }
})

test('one walk answers the next queries in memory, and a forgotten walk walks again', async () => {
  const { root, cleanup } = fixture()
  try {
    invalidateFileSearchWalk()
    // The `@` list itself: the walk that fills the kept list.
    const list = await query(root, '')
    assert.equal(list.walks, 1)
    assert.deepEqual(
      list.value.entries.map((entry) => path.relative(root, entry.path).replace(/\\/g, '/')).sort(),
      ['README.md', 'src/main.ts', 'src/renderer/App.tsx', 'src/renderer/store.ts'],
      'the walk lists the project and skips node_modules'
    )

    // Typing: no disk, and the path is what is matched, not only the name.
    const typed = await query(root, 'renderer')
    assert.equal(typed.walks, 0, 'a typed query walked again')
    assert.equal(typed.reused, 1)
    assert.deepEqual(
      typed.value.entries.map((entry) => path.basename(entry.path)).sort(),
      ['App.tsx', 'store.ts']
    )

    // A query that matches nothing is answered from the same list.
    const nothing = await query(root, 'zzz-nothing')
    assert.equal(nothing.walks, 0)
    assert.deepEqual(nothing.value.entries, [])

    // A size limit narrows what is shown, not what is kept.
    const limited = await query(root, 'src', 1)
    assert.equal(limited.walks, 0)
    assert.equal(limited.value.entries.length, 1)
    assert.equal(limited.value.truncated, true)

    // A zero limit is a cancellation record: no walk, no entries.
    const cancelled = await query(root, 'src', 0)
    assert.equal(cancelled.walks, 0)
    assert.deepEqual(cancelled.value.entries, [])

    // A project switch, a rename: the list is dropped and the next query walks.
    invalidateFileSearchWalk()
    const again = await query(root, 'README')
    assert.equal(again.walks, 1, 'a query after forgetting the walk did not walk')
    assert.deepEqual(again.value.entries.map((entry) => path.basename(entry.path)), ['README.md'])
  } finally {
    invalidateFileSearchWalk()
    cleanup()
  }
})

test('the picker keeps the full walk but stops sizing a superseded page', async () => {
  const { root, cleanup } = fixture()
  try {
    invalidateFileSearchWalk()
    for (let i = 0; i < 40; i++) writeFileSync(path.join(root, 'extra-' + i + '.txt'), 'hello')
    const cold = await query(root, '', 12)
    assert.equal(cold.value.truncated, true)
    assert.equal(getFileSearchStats().cachedEntries, 44)
    const warm = await query(root, '', 12)
    assert.deepEqual(warm.value, cold.value)
    const exact = await query(root, 'extra-', 40)
    assert.equal(exact.value.truncated, false)
    assert.equal(exact.value.entries.length, 40)
    assert.ok(exact.value.entries.every((entry) => entry.size === 5))

    let cancelled = false
    const pending = searchWorkspaceFiles(root, 'extra-', { limit: 40, superseded: () => cancelled })
    cancelled = true
    assert.deepEqual(await pending, { entries: [], truncated: false })

    const seen: string[] = []
    const stopped = await walkProjectFiles(root, async (file) => {
      await Promise.resolve()
      seen.push(file.name)
      return seen.length < 2
    }, { preferKept: true })
    assert.equal(stopped.entries, 2)
    assert.equal(stopped.complete, false)
  } finally {
    invalidateFileSearchWalk()
    cleanup()
  }
})

test('the text search reads the kept walk instead of the directories', async () => {
  const { root, cleanup } = fixture()
  try {
    invalidateFileSearchWalk()
    await query(root, '')
    // `preferKept` is what `fs:searchText` passes: the files come from the list the
    // `@` menu just walked, and each one is still opened through its own gate.
    const before = getFileSearchStats()
    const seen: string[] = []
    const walked = await walkProjectFiles(
      root,
      (file) => {
        seen.push(path.relative(root, file.full).replace(/\\/g, '/'))
        return true
      },
      { preferKept: true, keep: true, maxEntries: 10_000 }
    )
    const after = getFileSearchStats()
    assert.equal(after.walks - before.walks, 0, 'the text search walked the project again')
    assert.equal(after.reused - before.reused, 1)
    assert.deepEqual(seen.sort(), ['README.md', 'src/main.ts', 'src/renderer/App.tsx', 'src/renderer/store.ts'])
    assert.equal(walked.complete, true)
  } finally {
    invalidateFileSearchWalk()
    cleanup()
  }
})

test('every size of result page keeps sorted names, sizes and deleted files', async t => {
  const { root, cleanup } = fixture()
  const original = fsPromises.stat
  let active = 0
  let peak = 0
  let calls = 0
  let cancelOnStat = false
  let cancelled = false
  const tracked = t.mock.method(fsPromises, 'stat', (async (target: string) => {
    active += 1
    calls += 1
    peak = Math.max(peak, active)
    if (cancelOnStat) cancelled = true
    try {
      if (String(target).includes('page-000-')) await new Promise(resolve => setImmediate(resolve))
      return await original(target)
    } finally {
      active -= 1
    }
  }) as typeof fsPromises.stat)
  syncBuiltinESMExports()
  try {
    for (let i = 0; i < 200; i++) {
      writeFileSync(path.join(root, 'page-' + String(i).padStart(3, '0') + '-中文.txt'), 'x'.repeat(i))
    }
    invalidateFileSearchWalk()
    await walkProjectFiles(root, () => true, { keep: true })
    const expected = new Map<string, number | undefined>()
    for (let i = 0; i < 200; i++) {
      const file = path.join(root, 'page-' + String(i).padStart(3, '0') + '-中文.txt')
      expected.set(file, i)
    }
    const deleted = [...expected.keys()][0]!
    rmSync(deleted)
    expected.set(deleted, undefined)

    for (const limit of [1, 8, 12, 16, 17, 50, 200]) {
      calls = 0
      peak = 0
      const result = await searchWorkspaceFiles(root, 'page-', { limit })
      assert.equal(result.entries.length, limit)
      assert.equal(result.truncated, limit < 200)
      assert.equal(calls, limit)
      assert.ok(peak <= 16, 'at most sixteen sizes are read at once')
      if (limit === 12) assert.equal(peak, 12, 'the composer page is read in one batch')
      assert.deepEqual(result.entries.map(entry => entry.path), result.entries.map(entry => entry.path).sort((a, b) => a.localeCompare(b)))
      for (const entry of result.entries) {
        assert.deepEqual(entry, { name: path.basename(entry.path), path: entry.path, kind: 'file', size: expected.get(entry.path) })
      }
    }

    for (const limit of [12, 200]) {
      calls = 0
      cancelled = false
      cancelOnStat = true
      const result = await searchWorkspaceFiles(root, 'page-', { limit, superseded: () => cancelled })
      assert.deepEqual(result, { entries: [], truncated: false })
      assert.equal(calls, limit === 12 ? 12 : 1, 'a superseded page starts no further size reads')
      assert.equal(active, 0)
    }
  } finally {
    tracked.mock.restore()
    syncBuiltinESMExports()
    invalidateFileSearchWalk()
    cleanup()
  }
})
