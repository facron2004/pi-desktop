/**
 * What the `@` menu costs per keystroke.
 *
 * The composer asks for the project's files once per keystroke (debounced), and a
 * query walks the workspace: one `opendir` per directory and one check per entry —
 * on a project of a few thousand files that is 100–300 ms on this machine, so
 * typing `@comp` walked the project five times.
 *
 * The walk is now kept when it reached the end of the tree, and the queries after
 * it are answered in memory. The gate holds the counts: the first query walks, the
 * next ones do not, and a project too large to enumerate is never kept (it keeps
 * walking, as before).
 *
 *   node scripts/perf/file-search.mjs
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'file-search-'))
const bundle = path.join(out, 'file-search.cjs')

await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main', 'file-search.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})

const { getFileSearchStats, invalidateFileSearchWalk, searchWorkspaceFiles, walkProjectFiles } = require(bundle)

const DIRS = 20
const FILES = 120
const workspace = path.join(out, 'project')
for (let dir = 0; dir < DIRS; dir += 1) {
  const folder = path.join(workspace, `module-${dir}`)
  mkdirSync(path.join(folder, 'nested'), { recursive: true })
  for (let file = 0; file < FILES; file += 1) {
    const target = file % 3 === 0 ? path.join(folder, 'nested') : folder
    writeFileSync(path.join(target, `file-${dir}-${file}.ts`), 'export const value = 1\n')
  }
}

const time = async (task) => {
  const started = process.hrtime.bigint()
  const value = await task()
  return { ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6), value }
}
const calls = async (task) => {
  const before = getFileSearchStats()
  const reading = await time(task)
  const after = getFileSearchStats()
  return {
    ...reading,
    walks: after.walks - before.walks,
    reused: after.reused - before.reused,
    cachedEntries: after.cachedEntries
  }
}

// `@` with nothing typed: the walk, which keeps the tree.
const first = await calls(() => searchWorkspaceFiles(workspace, '', { limit: 12 }))
// Then the letters: five keystrokes, five conversations with the list.
const typed = []
for (const query of ['m', 'mo', 'mod', 'modu', 'module-3']) {
  typed.push(await calls(() => searchWorkspaceFiles(workspace, query, { limit: 12 })))
}
const walkTotal = first.walks + typed.reduce((sum, entry) => sum + entry.walks, 0)
const reusedTotal = typed.reduce((sum, entry) => sum + entry.reused, 0)
// The text search reads the same tree: it takes the kept list instead of walking
// the directories again, and still opens every file through its verified gate.
const textFiles = []
const beforeText = getFileSearchStats()
const textWalk = await walkProjectFiles(
  workspace,
  (file) => {
    textFiles.push(file.full)
    return true
  },
  { preferKept: true, keep: true, maxEntries: 10_000 }
)
const afterText = getFileSearchStats()
const textWalks = afterText.walks - beforeText.walks
const textReused = afterText.reused - beforeText.reused

// A narrowed query with no kept walk walks again, the way it always did.
invalidateFileSearchWalk()
const afterForget = await calls(() => searchWorkspaceFiles(workspace, 'module-7', { limit: 12 }))
const fileCount = DIRS * FILES
const found = afterForget.value.entries.length


const readings = {
  workspace: { dirs: DIRS, files: fileCount },
  first: { ms: first.ms, walks: first.walks, entries: first.value.entries.length, cachedEntries: first.cachedEntries },
  typed: typed.map((entry, index) => ({
    query: ['m', 'mo', 'mod', 'modu', 'module-3'][index],
    ms: entry.ms,
    walks: entry.walks,
    retired: entry.reused,
    entries: entry.value.entries.length
  })),
  walkTotal,
  reusedTotal,
  afterForget: { ms: afterForget.ms, walks: afterForget.walks, entries: found },
  textWalk: { walks: textWalks, reused: textReused, files: textFiles.length, complete: textWalk.complete },
  totalMsFirstAndTyped: first.ms + typed.reduce((sum, entry) => sum + entry.ms, 0)
}
console.log(JSON.stringify(readings, null, 2))
rmSync(out, { recursive: true, force: true })

assert.ok(first.value.entries.length > 0, 'the empty query returned no files')
assert.equal(first.walks, 1, `the first query walked ${first.walks} times`)
assert.equal(typed.length, 5)
assert.equal(walkTotal, 1, `five keystrokes walked the project ${walkTotal} times`)
assert.equal(reusedTotal, 5, `${reusedTotal} of the five keystrokes were answered from the kept walk`)
assert.ok(found > 0, 'a narrowed query after forgetting the walk returned no files')
assert.equal(afterForget.walks, 1, 'a query after forgetting the kept walk did not walk')
assert.ok(
  typed.every((entry) => entry.value.entries.length > 0),
  'a typed query returned no files'
)
assert.equal(textWalks, 0, `the text search walked the project ${textWalks} time(s) after the kept list`)
assert.equal(textFiles.length, fileCount, `the text search saw ${textFiles.length} of ${fileCount} files`)
assert.equal(textWalk.complete, true, 'the text search walk was not complete')
console.log(
  `[file-search] PASS one walk answers ${fileCount} files and five keystrokes ` +
    `(${first.ms} ms first, ${typed.map((entry) => entry.ms).join('/')} ms after; ${walkTotal} walk(s), ` +
    `${reusedTotal} answered from the kept list of ${first.cachedEntries} entries), the text search takes that list ` +
    `(${textWalks} walks, ${textFiles.length} files), and a forgotten walk walks again ` +
    `(${afterForget.ms} ms, ${found} files)`
)
