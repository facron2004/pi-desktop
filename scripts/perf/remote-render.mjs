/**
 * What the phone client pays to render a conversation.
 *
 * The remote web UI renders every item it holds: no windowing, no folding, and
 * every assistant text block goes through react-markdown. A long conversation
 * is therefore one markdown parse per message, on a phone, before the reader
 * sees anything.
 *
 * This renders the same shape with the same plugins (react-markdown +
 * remark-gfm) and reports the cost per message count.
 *
 *   node scripts/perf/remote-render.mjs
 */
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'remote-render-'))

/* The entry is written as a real file: no nested template literals. */
const entry = path.join(out, 'entry.tsx')
writeFileSync(
  entry,
  [
    "import { createElement } from 'react'",
    "import { renderToStaticMarkup } from 'react-dom/server'",
    "import ReactMarkdown from 'react-markdown'",
    "import remarkGfm from 'remark-gfm'",
    '',
    'const NL = String.fromCharCode(10)',
    'const TICK = String.fromCharCode(96)',
    "const PARAGRAPH = 'The module exports a loader and a parser, and the loader keeps the parsed result in a cache that the parser reads. This paragraph is a realistic answer paragraph.'",
    '',
    'function message(index) {',
    '  const code = [TICK, TICK, TICK, "js", "const value = " + index, TICK, TICK, TICK].join("")',
    '  const text = ["## Heading " + index, "", PARAGRAPH, "", "- one", "- two", "", code, ""].join(NL)',
    '  return {',
    '    id: "item-" + index,',
    "    kind: 'assistant',",
    '    timestamp: index,',
    '    blocks: [',
    '      { type: "text", text },',
    '      { type: "text", text: PARAGRAPH }',
    '    ]',
    '  }',
    '}',
    '',
    'const count = Number(process.argv[2] ?? 100)',
    'const items = Array.from({ length: count }, (_, index) => message(index))',
    'const tree = createElement(',
    "  'div',",
    '  null,',
    '  items.map((item) =>',
    '    createElement(',
    "      'article',",
    '      { key: item.id },',
    '      item.blocks.map((block, index) =>',
    '        createElement(',
    "          'div',",
    '          { key: index },',
    '          createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, block.text)',
    '        )',
    '      )',
    '    )',
    '  )',
    ')',
    'const started = process.hrtime.bigint()',
    'const html = renderToStaticMarkup(tree)',
    'const ms = Number(process.hrtime.bigint() - started) / 1e6',
    'process.stdout.write(JSON.stringify({ count, ms: Math.round(ms), htmlKb: Math.round(html.length / 1024) }))'
  ].join(String.fromCharCode(10)),
  'utf8'
)

const bundle = path.join(out, 'render.cjs')
await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  // CommonJS: react-dom/server reaches for Node's 'util' through require.
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  outfile: bundle,
  logLevel: 'warning',
  mainFields: ['module', 'main'],
  conditions: ['import', 'module', 'default'],
  // The entry lives in a temp folder, so the packages resolve from the repo.
  nodePaths: [path.join(root, 'node_modules')]
})

const readings = []
for (const count of [25, 100, 400]) {
  const raw = execFileSync(process.execPath, [bundle, String(count)], { encoding: 'utf8' })
  readings.push(JSON.parse(raw))
}
console.log(JSON.stringify(readings, null, 2))
rmSync(out, { recursive: true, force: true })
