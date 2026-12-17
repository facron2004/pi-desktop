/**
 * What a re-rendered answer costs: the parse, once or every time.
 *
 * `react-markdown` builds a `unified` processor and parses the whole document on
 * **every render** — its plugin array is only an array. A reopened conversation
 * renders every settled answer again, so a 400-turn remount paid 400 parses for
 * text that had not changed, and the in-thread search paid them again on every
 * keystroke. `lib/markdown-render.ts` keeps the tree per (plugin set, text).
 *
 * This instrument renders the same 400 answers in four ways — cold (first
 * paint), warm (the remount), a live tail (1,200 growing prefixes streamed
 * with `keep: false`) and the settled answers again after that stream — plus
 * one pass through `react-markdown` itself — so the counts say what the parse
 * costs, not what the machine was doing:
 *
 *   node scripts/perf/markdown-cache.mjs
 *
 * The counts are the gate (a cold render parses every answer, a warm one parses
 * none, the streamed tails keep nothing, the settled trees survive the stream
 * and `react-markdown` parses them again); the milliseconds are the reading.
 *
 * The live-tail caches are counted too: a megabyte of open fence or indented
 * block must leave a bounded fingerprint behind, not its text. The entry count
 * was always bounded; an entry used to hold the whole growing block, so a
 * settled log or table stayed in memory after its conversation was closed.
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

const tails = await bundle(
  [
    `export {`,
    `  clearTailCaches,`,
    `  getStreamingTailCacheStats,`,
    `  indentedTailPage,`,
    `  parseOpenFenceTail,`,
    `  releaseTailCache`,
    `} from ${JSON.stringify(path.join(root, 'src', 'renderer', 'src', 'lib', 'streaming-markdown.ts'))}`
  ].join('\n'),
  'tails.mjs'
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

// A live tail is a different string on every animation frame. Keeping those
// trees would fill the 4 MB / 1 000-entry cache with text no later render asks
// for again and evict the settled answers — so the streaming transcript parses
// with `keep: false`. 30 answers, 40 growing prefixes each: 1,200 tail renders.
const streamed = answers.slice(0, 30)
const STREAM_STEPS = 40
const streamMs = timed(() => {
  for (let step = 1; step <= STREAM_STEPS; step += 1) {
    for (const text of streamed) {
      const cut = Math.ceil((text.length * step) / STREAM_STEPS)
      ours.renderMarkdown(text.slice(0, cut), ourPlugins, components, false)
    }
  }
})
const streaming = ours.getMarkdownRenderStats()
const SETTLED_AFTER_STREAM = 300
const settledMs = timed(() => {
  for (const text of answers.slice(0, SETTLED_AFTER_STREAM)) {
    ours.renderMarkdown(text, ourPlugins, components)
  }
})
const settled = ours.getMarkdownRenderStats()

// `react-markdown` parses on every call, so the first pass is only there to let
// its own module-level work settle; the measured pass is a second render of the
// same 400 answers.
reference.draw(answers[0], referencePlugins, components)
const referenceMs = timed(() => {
  for (const text of answers) reference.draw(text, referencePlugins, components)
})

/* ------------------------------------------------- live tail memory (samples) */

// A live tail is parsed once and extended; what the cache keeps between frames
// is a fingerprint of the last string (a head, a middle window, the end and the
// last line's head), not the string. A 1.2 MB fence and a 1.5 MB indented block
// therefore leave samples behind, and releasing the slot drops even those.
tails.clearTailCaches()
const logLine = 'a line of a streamed build log\n'
const fenceTail = '```log\n' + logLine.repeat(Math.ceil(1_200_000 / logLine.length))
const indentedTail = '    const value = read()\n'.repeat(60_000) + '    still'
const liveTailsMs = timed(() => {
  tails.parseOpenFenceTail(fenceTail, 'gate-fence')
  tails.indentedTailPage(indentedTail, 'gate-indented')
})
const liveTailStats = tails.getStreamingTailCacheStats()
tails.releaseTailCache('gate-fence')
tails.releaseTailCache('gate-indented')
const releasedStats = tails.getStreamingTailCacheStats()

const report = {
  answers: answers.length,
  streamedPrefixes: streamed.length * STREAM_STEPS,
  liveTails: {
    blockChars: fenceTail.length + indentedTail.length,
    slots: liveTailStats.slots,
    sampleChars: liveTailStats.sampleChars,
    pageChars: liveTailStats.pageChars,
    releasedSlots: releasedStats.slots,
    ms: liveTailsMs
  },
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
      hits: warm.hits - cold.hits,
      entries: warm.entries
    },
    {
      label: 'live tails (streamed, not kept)',
      ms: streamMs,
      parses: streaming.parses - warm.parses,
      hits: streaming.hits - warm.hits,
      entries: streaming.entries
    },
    {
      label: 'settled answers after the stream',
      ms: settledMs,
      parses: settled.parses - streaming.parses,
      hits: settled.hits - streaming.hits,
      entries: settled.entries
    },
    { label: 'react-markdown, rendered again', ms: referenceMs, parses: answers.length, hits: 0, entries: 0 }
  ]
}
console.log(JSON.stringify(report, null, 2))
rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })

/* ------------------------------------------------------------------- gate */

const [coldRow, warmRow, streamRow, settledRow, referenceRow] = report.rows
assertEqual(coldRow.parses, answers.length, `a cold render parsed ${coldRow.parses} of ${answers.length} answers`)
assertEqual(coldRow.hits, 0, 'a cold render already had trees to reuse')
assertEqual(warmRow.parses, 0, `the remount parsed ${warmRow.parses} answers again`)
assertEqual(warmRow.hits, answers.length, `the remount reused ${warmRow.hits} of ${answers.length} answers`)
assertEqual(warmRow.entries, answers.length, `the cache kept ${warmRow.entries} answers`)
if (streamRow.parses <= 0) throw new Error('[markdown-cache] the streamed tails were not parsed at all')
assertEqual(
  streamRow.entries,
  answers.length,
  `the streamed tails kept ${streamRow.entries - answers.length} trees in the settled cache`
)
assertEqual(
  settledRow.parses,
  0,
  `the stream evicted the settled cache: ${settledRow.parses} of ${SETTLED_AFTER_STREAM} answers parsed again`
)
assertEqual(settledRow.hits, SETTLED_AFTER_STREAM, `the settled answers reused ${settledRow.hits} of ${SETTLED_AFTER_STREAM}`)
assertEqual(referenceRow.parses, answers.length, 'react-markdown did not parse every answer')

const liveTails = report.liveTails
assertEqual(liveTails.slots, 2, `the live-tail caches kept ${liveTails.slots} slots for two blocks`)
if (liveTails.sampleChars >= 4096) {
  throw new Error(
    `[markdown-cache] the live tails kept ${liveTails.sampleChars} chars of a ${liveTails.blockChars}-char block (a whole tail is being retained)`
  )
}
if (liveTails.pageChars >= 8192) {
  throw new Error(`[markdown-cache] the indented page kept ${liveTails.pageChars} chars (its last page should be bounded)`)
}
assertEqual(liveTails.releasedSlots, 0, 'releaseTailCache left a slot behind')

console.log(
  `[markdown-cache] PASS ${answers.length} answers: cold ${coldMs} ms (${coldRow.parses} parses), ` +
    `remount ${warmMs} ms (${warmRow.parses} parses, ${warmRow.hits} reuses), ` +
    `${report.streamedPrefixes} streamed tails ${streamMs} ms (${streamRow.parses} parses, ${streamRow.entries} kept), ` +
    `settled again ${settledMs} ms (${settledRow.parses} parses), against react-markdown's ` +
    `${referenceMs} ms (${referenceRow.parses} parses); ` +
    `${liveTails.blockChars} chars of live block kept ${liveTails.sampleChars} sample chars ` +
    `(${liveTails.pageChars} page chars, ${liveTails.slots} slots, 0 after release)`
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
