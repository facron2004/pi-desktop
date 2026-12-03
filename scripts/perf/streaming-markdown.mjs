/**
 * What a growing answer costs to render, two ways.
 *
 * The desktop splits a streamed answer: the finished blocks are parsed once
 * and only the live tail is parsed again. A client that renders the whole
 * text through react-markdown on every frame instead pays for the answer so
 * far, again and again — quadratic in the answer's length.
 *
 * This measures both shapes over the same answer, fed frame by frame the way a
 * provider streams it.
 *
 *   node scripts/perf/streaming-markdown.mjs
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'streaming-markdown-'))
const bundle = path.join(out, 'bench.cjs')

await esbuild.build({
  stdin: {
    contents: [
      "import { createElement } from 'react'",
      "import { renderToStaticMarkup } from 'react-dom/server'",
      "import ReactMarkdown from 'react-markdown'",
      "import remarkGfm from 'remark-gfm'",
      "import { appendStreamingMarkdown } from './src/renderer/src/lib/streaming-markdown'",
      '',
      'const NL = String.fromCharCode(10)',
      'const TICK = String.fromCharCode(96)',
      '',
      '/** A realistic answer: prose, a list, a fenced block, more prose. */',
      'function answer(paragraphs) {',
      '  const lines = ["## What the module does", ""]',
      '  for (let index = 0; index < paragraphs; index += 1) {',
      '    lines.push("Paragraph " + index + ": the loader keeps the parsed result in a cache and the parser reads it back, so the second call is cheaper than the first.")',
      '    lines.push("")',
      '    if (index === 2) {',
      '      lines.push("- the loader is synchronous", "- the parser is not", "")',
      '      lines.push(TICK + TICK + TICK + "js")',
      '      lines.push("const cached = loader.load(path)")',
      '      lines.push(TICK + TICK + TICK)',
      '      lines.push("")',
      '    }',
      '  }',
      '  return lines.join(NL)',
      '}',
      '',
      'const render = (text) => renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, text))',
      '',
      '/** Every frame parses the whole answer so far. */',
      'function plain(text, frameSize) {',
      '  let shown = ""',
      '  let total = 0',
      '  const first = process.hrtime.bigint()',
      '  for (let at = 0; at < text.length; at += frameSize) {',
      '    shown = text.slice(0, at + frameSize)',
      '    const started = Number(process.hrtime.bigint())',
      '    render(shown)',
      '    total += Number(process.hrtime.bigint()) - started',
      '  }',
      '  return { totalMs: Number(process.hrtime.bigint() - first) / 1e6, renderMs: total / 1e6 }',
      '}',
      '',
      '/** The desktop shape: the finished blocks are parsed once, the tail again. */',
      'function split(text, frameSize) {',
      '  let split = { blocks: [], tail: "" }',
      '  let parsed = ""',
      '  let parsedBlocks = 0',
      '  let total = 0',
      '  const first = process.hrtime.bigint()',
      '  for (let at = 0; at < text.length; at += frameSize) {',
      '    const started = Number(process.hrtime.bigint())',
      '    split = appendStreamingMarkdown(split, text.slice(at, at + frameSize))',
      '    for (let index = parsedBlocks; index < split.blocks.length; index += 1) {',
      '      render(split.blocks[index])',
      '    }',
      '    parsedBlocks = split.blocks.length',
      '    if (split.tail !== parsed) {',
      '      render(split.tail)',
      '      parsed = split.tail',
      '    }',
      '    total += Number(process.hrtime.bigint()) - started',
      '  }',
      '  return { totalMs: Number(process.hrtime.bigint() - first) / 1e6, renderMs: total / 1e6 }',
      '}',
      '',
      'const paragraphs = Number(process.argv[2] ?? 40)',
      'const frameSize = Number(process.argv[3] ?? 240)',
      'const text = answer(paragraphs)',
      'const plainRun = plain(text, frameSize)',
      'const splitRun = split(text, frameSize)',
      'process.stdout.write(JSON.stringify({',
      '  chars: text.length,',
      '  frames: Math.ceil(text.length / frameSize),',
      '  plain: { totalMs: Math.round(plainRun.totalMs), renderMs: Math.round(plainRun.renderMs) },',
      '  split: { totalMs: Math.round(splitRun.totalMs), renderMs: Math.round(splitRun.renderMs) },',
      '  ratio: Math.round((plainRun.renderMs / Math.max(0.001, splitRun.renderMs)) * 100) / 100',
      '}))'
    ].join(String.fromCharCode(10)),
    resolveDir: root,
    sourcefile: 'streaming-markdown-bench.tsx',
    loader: 'tsx'
  },
  bundle: true,
  // CommonJS: react-dom/server reaches for Node's 'util' through require.
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  outfile: bundle,
  logLevel: 'warning',
  alias: {
    '@shared': path.join(root, 'src', 'shared'),
    '@renderer': path.join(root, 'src', 'renderer', 'src')
  }
})

const { execFileSync } = await import('node:child_process')

const readings = []
for (const paragraphs of [10, 20, 40]) {
  const raw = execFileSync(process.execPath, [bundle, String(paragraphs)], { encoding: 'utf8' })
  readings.push(JSON.parse(raw))
}
console.log(JSON.stringify(readings, null, 2))
rmSync(out, { recursive: true, force: true })

/**
 * The split has to stay incremental.
 *
 * The desktop renders a streamed answer by parsing the finished blocks once
 * and the live tail again. If the split ever stops being incremental — a lost
 * checkpoint, a tail that grows with the answer — the cost goes back to
 * quadratic, and the reader watches the answer stutter. The ratio between the
 * two shapes is the signal: it was 4.75x at forty paragraphs, and it grows
 * with the answer's length because only the plain shape is quadratic.
 */
const longest = readings[readings.length - 1]
assert.ok(
  longest.ratio >= 2.5,
  `the split shape is only ${longest.ratio}x cheaper than re-parsing the whole answer (budget 2.5x)`
)
console.log(
  `[streaming-markdown] PASS the split shape is ${longest.ratio}x cheaper than a whole-answer re-parse at ` +
    `${longest.chars} characters`
)
