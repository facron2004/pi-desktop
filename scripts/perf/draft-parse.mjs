/**
 * Measures what the composer draft snapshot costs the app's start.
 *
 * The snapshot is one JSON blob in browser storage: every unsent prompt, every
 * attached image (a base64 data URL) and every project's new-chat pointer. The
 * app reads it while it is opening the project, so the parse is on the road
 * between "the settings arrived" and "the conversation is on screen" — and
 * therefore on the road to the warm process.
 *
 * The reading is a micro-benchmark over synthetic snapshots of growing weight:
 *
 *   text      one unsent prompt
 *   drafts    forty unsent prompts (the history-only cap)
 *   image     one prompt with a 2 MB image
 *   heavy     twenty prompts with a 200 KB image each (near the storage quota)
 *
 *   node scripts/perf/draft-parse.mjs
 */
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'draft-parse-'))
const bundle = path.join(out, 'composer-drafts.mjs')

await esbuild.build({
  entryPoints: [path.join(root, 'src', 'renderer', 'src', 'lib', 'composer-drafts.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})

const { loadComposerDrafts } = await import(pathToFileURL(bundle).href)

/** A storage that holds one blob, the way browser storage does. */
function fakeStorage(raw) {
  return { getItem: () => raw, setItem: () => {}, removeItem: () => {} }
}

const text = 'Please review the module and tell me what it exports.'
const imageBytes = (size) => 'A'.repeat(size)

function snapshot(drafts) {
  return JSON.stringify({
    version: 1,
    drafts,
    lastDraftKeys: { 'C:/project': Object.keys(drafts)[0] },
    promotedDrafts: {}
  })
}

const cases = {
  text: snapshot({ 'draft:a': { text, images: [], files: [], history: [] } }),
  drafts: snapshot(
    Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [
        `draft:${index}`,
        { text: `${text} #${index}`, images: [], files: [], history: [text] }
      ])
    )
  ),
  image: snapshot({
    'draft:a': {
      text,
      images: [{ id: 'i1', name: 'shot.png', bytes: 1_500_000, mimeType: 'image/png', data: `data:image/png;base64,${imageBytes(1_500_000)}` }],
      files: [],
      history: []
    }
  }),
  heavy: snapshot(
    Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [
        `draft:${index}`,
        {
          text,
          images: [{ id: `i${index}`, name: 'shot.png', bytes: 150_000, mimeType: 'image/png', data: `data:image/png;base64,${imageBytes(150_000)}` }],
          files: [],
          history: []
        }
      ])
    )
  )
}

const now = () => Number(process.hrtime.bigint() / 1000000n)
const readings = []
for (const [name, raw] of Object.entries(cases)) {
  const storage = fakeStorage(raw)
  const started = now()
  const loaded = loadComposerDrafts(storage)
  const cold = now() - started
  const warmStarted = now()
  loadComposerDrafts(storage)
  const warm = now() - warmStarted
  readings.push({
    name,
    kb: Math.round(raw.length / 1024),
    drafts: Object.keys(loaded.drafts).length,
    coldMs: cold,
    warmMs: warm
  })
}

console.log(JSON.stringify(readings, null, 2))
rmSync(out, { recursive: true, force: true })
