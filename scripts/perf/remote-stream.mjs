/**
 * What a growing answer costs the phone.
 *
 * The phone renders an assistant reply through its own markdown component.
 * That component takes the whole text, so while the answer streams, every
 * frame parses everything that arrived so far again — quadratic in the
 * answer's length. This measures the phone's *own* component over the same
 * frame-by-frame answer, and compares it with the shape the desktop uses:
 * the finished blocks parsed once, the live tail again.
 *
 *   node scripts/perf/remote-stream.mjs
 */
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'remote-stream-'))
const bundle = path.join(out, 'bench.cjs')

await esbuild.build({
  stdin: {
    contents: [
      "import { createElement } from 'react'",
      "import { renderToStaticMarkup } from 'react-dom/server'",
      "import { Markdown } from './src/remote/src/lib/markdown'",
      "import { appendStreamingMarkdown } from './src/renderer/src/lib/streaming-markdown'",
      "import ReactMarkdown from 'react-markdown'",
      "import remarkGfm from 'remark-gfm'",
      '',
      'const NL = String.fromCharCode(10)',
      'const TICK = String.fromCharCode(96)',
      '',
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
      '/** The phone: the whole text, every frame. */',
      'function phone(text, frameSize) {',
      '  let total = 0',
      '  const first = process.hrtime.bigint()',
      '  for (let at = 0; at < text.length; at += frameSize) {',
      '    const started = Number(process.hrtime.bigint())',
      '    renderToStaticMarkup(createElement(Markdown, { text: text.slice(0, at + frameSize) }))',
      '    total += Number(process.hrtime.bigint()) - started',
      '  }',
      '  return { totalMs: Number(process.hrtime.bigint() - first) / 1e6, renderMs: total / 1e6 }',
      '}',
      '',
      '/** The desktop shape: a finished block is parsed once, the tail again. */',
      'function desktop(text, frameSize) {',
      '  let split = { blocks: [], tail: "" }',
      '  let parsed = ""',
      '  let parsedBlocks = 0',
      '  let total = 0',
      '  const first = process.hrtime.bigint()',
      '  for (let at = 0; at < text.length; at += frameSize) {',
      '    const started = Number(process.hrtime.bigint())',
      '    split = appendStreamingMarkdown(split, text.slice(at, at + frameSize))',
      '    for (let index = parsedBlocks; index < split.blocks.length; index += 1) {',
      '      renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, split.blocks[index]))',
      '    }',
      '    parsedBlocks = split.blocks.length',
      '    if (split.tail !== parsed) {',
      '      renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, split.tail))',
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
      'const phoneRun = phone(text, frameSize)',
      'const desktopRun = desktop(text, frameSize)',
      'process.stdout.write(JSON.stringify({',
      '  chars: text.length,',
      '  frames: Math.ceil(text.length / frameSize),',
      '  // What the component costs when everything is parsed again — a server',
      '  // render, and what the phone paid before the split.',
      '  wholeText: { renderMs: Math.round(phoneRun.renderMs) },',
      '  // What a browser pays with the split: a finished block is parsed once,',
      '  // and only the live tail is parsed again.',
      '  browserSplit: { renderMs: Math.round(desktopRun.renderMs) },',
      '  ratio: Math.round((phoneRun.renderMs / Math.max(0.001, desktopRun.renderMs)) * 100) / 100',
      '}))'
    ].join(String.fromCharCode(10)),
    resolveDir: root,
    sourcefile: 'remote-stream-bench.tsx',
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
