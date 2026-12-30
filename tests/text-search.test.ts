/**
 * The text search keeps what a file said, and forgets it when the file changes.
 *
 * `fs:searchText` used to open every candidate through the workspace gate, read
 * up to 512 KB and fold it to lower case on *every* query — so typing one more
 * character paid for the whole project again (1.6–1.8 s on a 59 MB checkout).
 * The text is kept under the file's own identity now, and these tests hold the
 * three things that make that safe rather than merely fast:
 *
 *   - a repeat query answers from the kept text and opens nothing (`filesOpened`
 *     stays put while `cacheHits` climbs), and the hits are the same ones;
 *   - a file rewritten in place is read again — the identity is the contract,
 *     not the path;
 *   - a file the secret-store gate refuses is never kept, so the fast path can
 *     never become a way around the gate;
 *
 * plus the behaviour the cache must not have changed: case-insensitive matching,
 * the per-file hit cap, and a ceiling that still reports `truncated`.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  getTextSearchStats,
  resetTextSearchCache,
  searchWorkspaceText
} from '../src/main/text-search'
import type { DeniedExternalChecker } from '../src/main/workspace-files'

const ALLOW_EVERYTHING: DeniedExternalChecker = { isDenied: () => false }

function makeProject(t: { after: (fn: () => void) => void }, files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-text-search-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(root, name)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }
  return root
}

function query(root: string, text: string, options: { ceiling?: number; deniedChecker?: DeniedExternalChecker } = {}) {
  return searchWorkspaceText({
    root,
    query: text,
    ceiling: options.ceiling ?? 50,
    superseded: () => false,
    deniedChecker: options.deniedChecker ?? ALLOW_EVERYTHING
  })
}

test('a repeated query opens only the files that match and answers the rest from the kept text', async (t) => {
  resetTextSearchCache()
  const root = makeProject(t, {
    'alpha.ts': 'const connectionPool = createPool()\nexport default connectionPool\n',
    'beta.ts': 'export function connect() {\n  return connection()\n}\n',
    'nested/gamma.md': 'The connection is drained by the reader.\n',
    // Two that do not say the needle: those are the ones a repeat saves.
    'quiet.ts': 'export const unrelated = 1\n',
    'nested/quieter.md': 'Nothing to see here.\n'
  })

  const first = await query(root, 'connection')
  const afterFirst = getTextSearchStats()
  assert.ok(first.hits.length >= 3, `the first query found ${first.hits.length} hits`)
  assert.equal(afterFirst.filesOpened, 5)
  assert.equal(afterFirst.cacheHits, 0)

  const second = await query(root, 'connection')
  const afterSecond = getTextSearchStats()
  assert.deepEqual(second, first, 'the kept text answered a different result')
  // A file that matched is read again — its preview comes from its own bytes —
  // and every file that did not is answered from the folded text it kept.
  const matched = new Set(first.hits.map((hit) => hit.path)).size
  assert.equal(afterSecond.filesOpened - afterFirst.filesOpened, matched, 'the repeat read files beyond the matches')
  assert.equal(afterSecond.cacheHits - afterFirst.cacheHits, 5 - matched, 'an unmatched file was read again')
  assert.equal(afterSecond.filesFolded, afterFirst.filesFolded + matched, 'the repeat folded a file it had kept')
})

test('a needle that matches nothing opens no file at all the second time', async (t) => {
  resetTextSearchCache()
  const files: Record<string, string> = {}
  for (let index = 0; index < 30; index += 1) {
    files[`file-${index}.ts`] = `export const value${index} = ${index}\nexport function read${index}() { return value${index} }\n`
  }
  const root = makeProject(t, files)

  assert.equal((await query(root, 'nothing-says-this')).hits.length, 0)
  const afterFirst = getTextSearchStats()
  assert.equal(afterFirst.filesOpened, 30)

  assert.equal((await query(root, 'nothing-says-this')).hits.length, 0)
  const afterSecond = getTextSearchStats()
  // The expensive question — "does any file say this?" — is answered with no
  // read at all once the folded text is kept.
  assert.equal(afterSecond.filesOpened, afterFirst.filesOpened, 'a no-hit repeat read a file again')
  assert.equal(afterSecond.filesFolded, afterFirst.filesFolded, 'a no-hit repeat folded a file again')
  assert.equal(afterSecond.cacheHits - afterFirst.cacheHits, 30)
})

test('a picture and an oversized file are opened once and never again', async (t) => {
  resetTextSearchCache()
  const root = makeProject(t, { 'code.ts': 'export const connectionPool = 1\n' })
  // A picture: bytes that do not decode as text, so a search answers "nothing".
  writeFileSync(
    path.join(root, 'icon.png'),
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(1024, 0)])
  )
  // Past the 512 KB read cap: skipped without being read.
  writeFileSync(path.join(root, 'bundle.min.js'), `${'x'.repeat(1023)}\n`.repeat(600), 'utf8')

  assert.equal((await query(root, 'nothing-says-this')).hits.length, 0)
  const afterFirst = getTextSearchStats()
  assert.equal(afterFirst.filesOpened, 3, 'the first query did not open all three files')

  // Their identity is the whole answer — a picture stays a picture — so the
  // second query does not open them, and the oversized one still reports the
  // scan as incomplete.
  const second = await query(root, 'nothing-says-this')
  const afterSecond = getTextSearchStats()
  assert.equal(afterSecond.filesOpened, afterFirst.filesOpened, 'a skipped file was opened again')
  assert.equal(afterSecond.cacheHits - afterFirst.cacheHits, 3, 'a skipped file was not answered from the cache')
  assert.equal(second.truncated, true, 'the oversized file stopped being reported as unread')
})

test('a file rewritten in place is read again, and its old hit is gone', async (t) => {
  resetTextSearchCache()
  const root = makeProject(t, { 'pool.ts': 'the pool keeps a connection open\n' })
  const first = await query(root, 'connection')
  assert.equal(first.hits.length, 1)

  // A new version, with a timestamp the cache must notice.
  const target = path.join(root, 'pool.ts')
  writeFileSync(target, 'the pool hands back a socket\n', 'utf8')
  const future = new Date(Date.now() + 5_000)
  utimesSync(target, future, future)

  const second = await query(root, 'connection')
  assert.equal(second.hits.length, 0, 'the old text answered for a rewritten file')
  const third = await query(root, 'socket')
  assert.equal(third.hits.length, 1, 'the rewritten file was not read again')
  // Three reads: the first query, the one that noticed the rewrite (its kept
  // text no longer matched), and the one whose needle matched the new text —
  // a matching file is always read, because its preview comes from its bytes.
  assert.equal(getTextSearchStats().filesOpened, 3, 'a rewrite cost a different number of reads')
})

test('a file the gate refuses is never kept', async (t) => {
  resetTextSearchCache()
  const root = makeProject(t, {
    'open.ts': 'connection pool\n',
    'auth.json': 'connection secret\n'
  })
  const refuseAuth: DeniedExternalChecker = { isDenied: (target) => target.endsWith('auth.json') }

  const first = await query(root, 'connection', { deniedChecker: refuseAuth })
  assert.deepEqual(first.hits.map((hit) => path.basename(hit.path)), ['open.ts'])
  assert.equal(getTextSearchStats().cacheEntries, 1, 'the refused file was kept')

  // Even if the next query's gate would allow it, the keystroke before it did
  // not read it — so this one opens it, and only now is it remembered.
  const second = await query(root, 'secret')
  assert.deepEqual(second.hits.map((hit) => path.basename(hit.path)), ['auth.json'])
})

test('matching stays case-insensitive and the ceiling still reports truncation', async (t) => {
  resetTextSearchCache()
  const files: Record<string, string> = {}
  for (let index = 0; index < 12; index += 1) {
    files[`file-${index}.ts`] = `line one\nconst CONNECTION_POOL_${index} = true\nline three\n`
  }
  const root = makeProject(t, files)

  const all = await query(root, 'Connection_Pool_1')
  // `connection_pool_1` is a prefix of `connection_pool_10` and `_11`, so three
  // files answer it — the point is that the upper-case file text matched.
  assert.deepEqual(
    all.hits.map((hit) => path.basename(hit.path)).sort(),
    ['file-1.ts', 'file-10.ts', 'file-11.ts'],
    'the fold lost a hit or reported the wrong files'
  )
  assert.equal(all.truncated, false)

  const capped = await query(root, 'connection_pool', { ceiling: 5 })
  assert.equal(capped.hits.length, 5, 'the ceiling was not applied')
  assert.equal(capped.truncated, true, 'a capped answer did not say it was truncated')
  // One hit per file at most: the row cap is per file, so five hits are five files.
  const perFile = new Map<string, number>()
  for (const hit of capped.hits) perFile.set(hit.path, (perFile.get(hit.path) ?? 0) + 1)
  for (const [file, count] of perFile) assert.equal(count, 1, `${file} reported ${count} hits`)
})
