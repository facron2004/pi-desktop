import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
