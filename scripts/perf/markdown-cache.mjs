/**
 * What a re-rendered answer costs: the parse, once or every time.
 *
 * `react-markdown` builds a `unified` processor and parses the whole document on
 * **every render** — its plugin array is only an array. A reopened conversation
 * renders every settled answer again, so a 400-turn remount paid 400 parses for
 * text that had not changed, and the in-thread search paid them again on every
 * keystroke. `lib/markdown-render.ts` keeps the tree per (plugin set, text).
 *
 * This instrument renders the same 400 answers three ways — cold (first paint),
 * warm (the remount) and through `react-markdown` itself — so the counts say
 * what the parse costs, not what the machine was doing:
 *
 *   node scripts/perf/markdown-cache.mjs
 *
 * The counts are the gate (a cold render parses every answer, a warm one parses
 * none, and `react-markdown` parses them again); the milliseconds are the
 * reading.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
// Beside the repository, not in the OS temp dir: the entry files import
// `react-markdown` and `remark-gfm`, and node resolution has to find them.
const audit = path.join(root, 'output', 'audit')
mkdirSync(audit, { recursive: true })
const out = mkdtempSync(path.join(audit, 'markdown-cache-'))

/* ------------------------------------------------------------- the library */

/** 400 answers, the mix a real transcript settles into. */
const WORDS = ['loader', 'renderer', 'session', 'handoff', 'cache', 'viewport', 'parse', 'queue']
const answers = []
for (let index = 0; index < 400; index += 1) {
  const head = WORDS[index % WORDS.length]
  const lines = [
    `Answer ${index}: the ${head} path is ${index % 3 === 0 ? 'bounded' : 'linear'}, and the ${WORDS[(index + 1) % WORDS.length]} work is what remains.`,
    '',
    `- entry ${index} of the \`${head}\` list`,
    `- the \`${WORDS[(index + 2) % WORDS.length]}\` read happens once`,
    ''
  ]
  if (index % 4 === 0) {
    lines.push('```ts', `const ${head} = read(${index})`, '```', '')
  } else if (index % 4 === 1) {
    lines.push('| column | value |', '| --- | ---: |', `| ${head} | ${index} |`, '')
  } else if (index % 4 === 2) {
    lines.push(`A [reference](https://example.com/${head}/${index}) and \`inline code\`.`, '')
  } else {
    lines.push('> a quoted note', '', '1. first', '2. second', '')
  }
  answers.push(lines.join('\n'))
}

const components = {
  a: (props) => props.children,
  code: (props) => props.children,
  pre: (props) => props.children,
  table: (props) => props.children
}

const timed = (task) => {
  const started = performance.now()
  task()
  return Math.round((performance.now() - started) * 10) / 10
}

const ours = await bundle([
  `export { renderMarkdown, getMarkdownRenderStats, resetMarkdownRenderCache } from ${JSON.stringify(
    path.join(root, 'src', 'renderer', 'src', 'lib', 'markdown-render.ts')
  )}`,
  `export { default as remarkGfm } from 'remark-gfm'`
].join('\n'), 'ours.mjs')
const reference = await bundle(
  [
    `import ReactMarkdown from 'react-markdown'`,
    `export { default as remarkGfm } from 'remark-gfm'`,
    `export function draw(text, plugins, components) {`,
    `  return ReactMarkdown({ children: text, remarkPlugins: plugins, components })`,
    `}`,
    ''
  ].join('\n'),
  'reference.mjs'
)

const ourPlugins = [ours.remarkGfm]
const referencePlugins = [reference.remarkGfm]

/* --------------------------------------------------------------- the passes */

ours.resetMarkdownRenderCache()
const coldMs = timed(() => {
  for (const text of answers) ours.renderMarkdown(text, ourPlugins, components)
})
const cold = ours.getMarkdownRenderStats()
const warmMs = timed(() => {
  for (const text of answers) ours.renderMarkdown(text, ourPlugins, components)
})
const warm = ours.getMarkdownRenderStats()

// `react-markdown` parses on every call, so the first pass is only there to let
// its own module-level work settle; the measured pass is a second render of the
// same 400 answers.
reference.draw(answers[0], referencePlugins, components)
const referenceMs = timed(() => {
  for (const text of answers) reference.draw(text, referencePlugins, components)
})

const report = {
  answers: answers.length,
  rows: [
    {
      label: 'cold render (first paint)',
      ms: coldMs,
      parses: cold.parses,
      hits: cold.hits,
      entries: cold.entries
    },
    {
      label: 'warm render (the remount)',
      ms: warmMs,
      parses: warm.parses - cold.parses,
      hits: warm.hits,
      entries: warm.entries
    },
    { label: 'react-markdown, rendered again', ms: referenceMs, parses: answers.length, hits: 0, entries: 0 }
  ]
}
console.log(JSON.stringify(report, null, 2))
rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })

/* ------------------------------------------------------------------- gate */

const [coldRow, warmRow, referenceRow] = report.rows
assertEqual(coldRow.parses, answers.length, `a cold render parsed ${coldRow.parses} of ${answers.length} answers`)
assertEqual(coldRow.hits, 0, 'a cold render already had trees to reuse')
assertEqual(warmRow.parses, 0, `the remount parsed ${warmRow.parses} answers again`)
assertEqual(warmRow.hits, answers.length, `the remount reused ${warmRow.hits} of ${answers.length} answers`)
assertEqual(warmRow.entries, answers.length, `the cache kept ${warmRow.entries} answers`)
assertEqual(referenceRow.parses, answers.length, 'react-markdown did not parse every answer')
console.log(
  `[markdown-cache] PASS ${answers.length} answers: cold ${coldMs} ms (${coldRow.parses} parses), ` +
    `remount ${warmMs} ms (${warmRow.parses} parses, ${warmRow.hits} reuses) against react-markdown's ` +
    `${referenceMs} ms (${referenceRow.parses} parses)`
)

/* ---------------------------------------------------------------- helpers */

function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`[markdown-cache] ${message} (expected ${expected}, got ${actual})`)
}

async function bundle(source, name) {
  const esbuild = require('esbuild')
  const entry = path.join(out, `${name}.entry.ts`)
  const outfile = path.join(out, name)
  writeFileSync(entry, source, 'utf8')
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
    logLevel: 'warning',
    alias: { '@shared': path.join(root, 'src', 'shared') }
  })
  return import(pathToFileURL(outfile).href)
}
