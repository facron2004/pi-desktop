/**
 * What the phone client pays to render a conversation.
 *
 * The remote web UI renders every item it holds: no windowing, no folding, and
 * every assistant text block goes through the shared Markdown pipeline
 * (`lib/markdown-render.ts`, one kept hast tree per answer). A long conversation
 * is one parse per answer on a phone before the reader sees anything — and a
 * phone that reconnects and re-renders the same transcript should parse nothing
 * at all, which is the counted half of this instrument.
 *
 * Each size runs in its own process, so the "first" pass is genuinely cold.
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
const phoneMarkdown = path.join(root, 'src', 'remote', 'src', 'lib', 'markdown')
writeFileSync(
  entry,
  [
    "import { createElement } from 'react'",
    "import { renderToStaticMarkup } from 'react-dom/server'",
    "import ReactMarkdown from 'react-markdown'",
    "import remarkGfm from 'remark-gfm'",
    `import { Markdown, PHONE_COMPONENTS } from ${JSON.stringify(phoneMarkdown)}`,
    "import { getMarkdownRenderStats, renderMarkdown } from '@renderer/lib/markdown-render'",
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
    '          createElement(Markdown, { text: block.text })',
    '        )',
    '      )',
    '    )',
    '  )',
    ')',
    'const started = process.hrtime.bigint()',
    'const html = renderToStaticMarkup(tree)',
    'const ms = Number(process.hrtime.bigint() - started) / 1e6',
    'const first = getMarkdownRenderStats()',
    '// The reconnect: the same transcript rendered again, with nothing changed.',
    'const againStarted = process.hrtime.bigint()',
    'const again = renderToStaticMarkup(tree)',
    'const againMs = Number(process.hrtime.bigint() - againStarted) / 1e6',
    'const second = getMarkdownRenderStats()',
    '// The phone used to draw each answer with react-markdown; the shared',
    '// pipeline must draw the same thing with the phone\'s own components.',
    'const CORPUS = [',
    '  ["## Heading", "", "A paragraph with **bold**, *italic* and " + TICK + "code" + TICK + ".", "", "- one", "- two", ""].join(NL),',
    '  ["| left | right |", "| --- | ---: |", "| a | 1 |", "| b | 2 |", ""].join(NL),',
    '  [TICK + TICK + TICK + "js", "const value = 1", TICK + TICK + TICK, ""].join(NL),',
    '  ["A [link](https://example.com/x?y=1) and an ![image](https://example.com/i.png).", ""].join(NL),',
    '  ["<div class=\\"x\\">raw html</div>", "", "> a quote", ""].join(NL),',
    '  ["- [x] done", "- [ ] not done", "", "~~struck~~", ""].join(NL)',
    ']',
    'let corpusMismatches = 0',
    'for (const text of CORPUS) {',
    '  const ours = renderToStaticMarkup(renderMarkdown(text, [remarkGfm], PHONE_COMPONENTS))',
    '  const reference = renderToStaticMarkup(',
    '    createElement(ReactMarkdown, { remarkPlugins: [remarkGfm], components: PHONE_COMPONENTS }, text)',
    '  )',
    '  if (ours !== reference) corpusMismatches += 1',
    '}',
    'process.stdout.write(',
    '  JSON.stringify({',
    '    count,',
    '    ms: Math.round(ms),',
    '    htmlKb: Math.round(html.length / 1024),',
    '    firstParses: first.parses,',
    '    againMs: Math.round(againMs),',
    '    againParses: second.parses - first.parses,',
    '    sameHtml: again === html,',
    '    corpus: CORPUS.length,',
    '    corpusMismatches',
    '  })',
    ')'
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
  nodePaths: [path.join(root, 'node_modules')],
  // One React for the whole bundle: the phone module imports `react` for its
  // hooks and the pipeline imports `react/jsx-runtime`, and two copies throw
  // "Invalid hook call".
  alias: {
    '@renderer': path.join(root, 'src', 'renderer', 'src'),
    '@shared': path.join(root, 'src', 'shared'),
    react: path.join(root, 'node_modules', 'react'),
    'react-dom': path.join(root, 'node_modules', 'react-dom')
  }
})

const readings = []
for (const count of [25, 100, 400]) {
  const raw = execFileSync(process.execPath, [bundle, String(count)], { encoding: 'utf8' })
  readings.push(JSON.parse(raw))
}
console.log(JSON.stringify(readings, null, 2))
rmSync(out, { recursive: true, force: true })
