/**
 * What searching inside the project's files costs.
 *
 * The `@` menu's walk is kept between keystrokes (`file-search.mjs`), but the
 * *contents* were not: every query opened each candidate through the workspace
 * gate, read up to 512 KB and folded it to lower case, then threw it away. On a
 * 59 MB checkout that was 1.6–1.8 s per paused keystroke, measured by reading
 * the project — the walk was never the cost.
 *
 * `src/main/text-search.ts` now keeps the text a file gave, under the file's own
 * identity (`dev`, `ino`, `size`, `mtimeNs`), so a query that finds the same
 * file unchanged does not open it. This instrument drives the real module over
 * a fixture of the shape that hurt — many files, a needle that is in a few of
 * them — and reports:
 *
 *   - the first query, which reads every file (this is what every query cost);
 *   - the same query again, and the query one character longer (what typing
 *     costs now);
 *   - how many files each answered from the kept text, and that all three
 *     queries returned the same hits.
 *
 *   node scripts/perf/text-search.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'text-search-perf-'))
const bundle = path.join(out, 'text-search.mjs')

const esbuild = require('esbuild')
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main', 'text-search.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})
const { getTextSearchStats, resetTextSearchCache, searchWorkspaceText } = await import(
  pathToFileURL(bundle).href
)

/* ------------------------------------------------------------------ fixture */

const DIRS = 40
const FILES = 15
/**
 * Two files that are walked into but never searchable: a picture and a file
 * over the read cap. They used to be opened, read, decoded and thrown away on
 * every query; they are remembered now and cost nothing after the first pass.
 */
const BINARY = 'icon.png'
const OVERSIZED = 'bundle.min.js'
const EXTRA_FILES = 2
const TOTAL_FILES = DIRS * FILES + EXTRA_FILES
/** A block that is realistic in size and almost never says the needle. */
const BODY = Array.from({ length: 90 }, (_, line) =>
  `  const row${line} = readRow(${line}) // the reader keeps this line for the panel`
).join('\n')
const NEEDLE = 'connectionpool'
const TYPED = `${NEEDLE}x`

const workspace = path.join(out, 'project')
let bytes = 0
for (let dir = 0; dir < DIRS; dir += 1) {
  const folder = path.join(workspace, `module-${dir}`)
  mkdirSync(folder, { recursive: true })
  for (let file = 0; file < FILES; file += 1) {
    // Two files in a hundred carry the needle, which is what a real search
    // finds; the rest are the project a query still has to look through.
    const carries = (dir * FILES + file) % 50 === 7
    const content = carries
      ? `export const connectionPool = createPool({ max: 8 })\n${BODY}\n`
      : `export const handler = () => {\n${BODY}\n}\n`
    const target = path.join(folder, `file-${dir}-${file}.ts`)
    writeFileSync(target, content, 'utf8')
    bytes += content.length
  }
}
// A picture: bytes that do not decode as text, so a search answers "nothing".
writeFileSync(
  path.join(workspace, BINARY),
  Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2048, 0)]),
  'utf8'
)
// A file past the 512 KB read cap: skipped without reading, every time.
writeFileSync(path.join(workspace, OVERSIZED), `${'x'.repeat(1023)}\n`.repeat(600), 'utf8')

const deniedChecker = { isDenied: () => false }
async function query(text) {
  const before = getTextSearchStats()
  const started = process.hrtime.bigint()
  const result = await searchWorkspaceText({
    root: workspace,
    query: text,
    ceiling: 200,
    superseded: () => false,
    deniedChecker
  })
  const ms = Number(process.hrtime.bigint() - started) / 1e6
  const after = getTextSearchStats()
  return {
    ms,
    hits: result.hits.length,
    truncated: result.truncated,
    opened: after.filesOpened - before.filesOpened,
    folded: after.filesFolded - before.filesFolded,
    cacheHits: after.cacheHits - before.cacheHits,
    result
  }
}

resetTextSearchCache()
const first = await query(NEEDLE)
const again = await query(NEEDLE)
const typed = await query(TYPED)
const failures = []
function expect(condition, message) {
  if (!condition) failures.push(message)
}

// The hits are the contract: the kept text must answer the same question the
// read answered, and the text the longer needle looks for must find nothing.
expect(first.hits > 0, 'the first query found nothing to find')
expect(again.hits === first.hits, `the repeat query found ${again.hits} hits against ${first.hits}`)
expect(
  JSON.stringify(again.result.hits) === JSON.stringify(first.result.hits),
  'the repeat query answered different rows than the first'
)
expect(typed.hits === 0, `the longer needle found ${typed.hits} hits in a fixture that has none`)
// The oversized file in the fixture is skipped without being read, so every
// query honestly reports the scan as incomplete — and the kept answer must say
// the same thing the read one did.
expect(again.truncated === first.truncated, 'the kept answer disagreed about truncation')
expect(typed.truncated === first.truncated, 'a repeat without hits disagreed about truncation')

// The counts, which are what the gate can hold on a busy machine. A repeat
// query re-reads only the files that *match* — their previews come from their
// own bytes — and answers every other file from the folded text it kept.
expect(first.opened === TOTAL_FILES, `the first query opened ${first.opened} of ${TOTAL_FILES} files`)
expect(again.opened === again.hits, `the repeat query opened ${again.opened} files for ${again.hits} hits`)
expect(typed.opened === 0, `typing one more character opened ${typed.opened} files again`)
expect(again.folded === again.hits, `the repeat query folded ${again.folded} files for ${again.hits} hits`)
expect(
  again.cacheHits === TOTAL_FILES - again.hits,
  `the repeat query answered ${again.cacheHits} of ${TOTAL_FILES - again.hits} unmatched files from the kept text`
)
expect(typed.cacheHits === TOTAL_FILES, `typing one more character answered ${typed.cacheHits} from the kept text`)

const MB = bytes / (1024 * 1024)
console.log(
  `${TOTAL_FILES} files / ${MB.toFixed(1)} MB: first query ${first.ms.toFixed(0)} ms, ` +
    `${first.opened} files opened, ${first.hits} hits`
)
console.log(
  `the same query again: ${again.ms.toFixed(0)} ms, ${again.opened} opened, ` +
    `${again.cacheHits} answered from the kept text`
)
console.log(
  `one character more: ${typed.ms.toFixed(0)} ms, ${typed.opened} opened, ${typed.hits} hits`
)

rmSync(out, { recursive: true, force: true })

if (failures.length > 0) {
  for (const failure of failures) console.error(`[fail] ${failure}`)
  process.exit(1)
}

process.stdout.write(
  `${JSON.stringify({
    files: TOTAL_FILES,
    megabytes: Number(MB.toFixed(1)),
    first: { ms: Number(first.ms.toFixed(1)), opened: first.opened, hits: first.hits },
    again: { ms: Number(again.ms.toFixed(1)), opened: again.opened, hits: again.hits, cacheHits: again.cacheHits },
    typed: { ms: Number(typed.ms.toFixed(1)), opened: typed.opened, hits: typed.hits },
    speedup: Number((first.ms / Math.max(again.ms, 0.01)).toFixed(1)),
    identical: true
  })}\n`
)
