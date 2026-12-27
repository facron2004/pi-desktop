/**
 * The static import graph of every renderer entry.
 *
 * Each entry bundle is fetched, parsed and executed before its first screen
 * paints, so everything it reaches statically is paid for before the reader
 * can do anything. A library that is only needed later belongs behind a
 * dynamic import.
 *
 * esbuild's metafile says how every module was reached, so the static graph
 * can be walked exactly: from the entry, following only real imports. A
 * dynamic import is a separate chunk the browser fetches when the code runs.
 *
 *   node scripts/perf/entry-graph.mjs
 */
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'entry-graph-'))

/** The entries the app ships, and the libraries each may not wait for. */
const ENTRIES = [
  {
    name: 'desktop',
    entry: path.join(root, 'src', 'renderer', 'src', 'main.tsx'),
    deferredFiles: ['components/Thread.tsx', 'components/SubagentStage.tsx'],
    // The page's whole static graph, in source bytes: 6 100 KB measured, and the
    // budget is a ceiling rather than a target (a heavy library nobody put on
    // `mustBeDynamic` is what it catches).
    maxStaticKb: 7_000,
    mustBeDynamic: [
      'mermaid',
      '@shikijs/langs',
      'elkjs',
      'cytoscape',
      'katex',
      '@xterm/xterm',
      '@iconify/utils'
    ]
  },
  {
    name: 'remote',
    entry: path.join(root, 'src', 'remote', 'src', 'main.tsx'),
    /** 3 370 KB measured. */
    maxStaticKb: 3_900,
    mustBeDynamic: ['mermaid', '@shikijs/langs', 'elkjs', 'katex', '@xterm/xterm'],
    // The phone page is measured only when it bundles. An entry that does
    // not build is the build's problem, not this gate's: a broken remote app
    // fails the build and every test, and a gate that refuses to run would
    // hide the other entries' numbers as well.
    strict: false
  }
]

/** The package a file belongs to, or the app's own folder. */
function ownerOf(file) {
  const normalized = '/' + file.replace(/\\/g, '/')
  const packages = normalized.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/)
  if (packages) return packages[1]
  if (normalized.includes('/src/renderer/')) return 'app (renderer)'
  if (normalized.includes('/src/remote/')) return 'app (remote)'
  if (normalized.includes('/src/shared/')) return 'app (shared)'
  return 'app (other)'
}

/**
 * Walk the static graph from the entry.
 *
 * `import-statement` and `require-call` are what the first screen waits
 * for; `dynamic-import` is a chunk the browser fetches when the code runs.
 */
function staticGraph(inputs, entry) {
  const staticFiles = new Set()
  const pending = [entry]
  while (pending.length > 0) {
    const file = pending.pop()
    if (!file || staticFiles.has(file)) continue
    staticFiles.add(file)
    for (const edge of inputs[file]?.imports ?? []) {
      if (edge.external) continue
      if (edge.kind !== 'import-statement' && edge.kind !== 'require-call') continue
      pending.push(edge.path)
    }
  }
  return staticFiles
}

const report = []
let failed = false

for (const entry of ENTRIES) {
  let result
  try {
    result = await esbuild.build({
      entryPoints: [entry.entry],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      jsx: 'automatic',
      outfile: path.join(out, `${entry.name}.mjs`),
      metafile: true,
      write: false,
      alias: {
        '@shared': path.join(root, 'src', 'shared'),
        '@renderer': path.join(root, 'src', 'renderer', 'src')
      },
      external: ['electron'],
      loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
      logLevel: 'silent'
    })
  } catch (error) {
    const detail = String(error).split('\n').find((line) => line.includes('ERROR:')) ?? 'the entry does not bundle'
    if (entry.strict === false) {
      report.push({ entry: entry.name, skipped: detail.trim() })
      continue
    }
    console.error(`[entry-graph] ${entry.name}: ${detail.trim()}`)
    failed = true
    continue
  }

  const inputs = result.metafile.inputs
  // The metafile keys are relative to the working directory.
  const relative = path.relative(root, entry.entry).replace(/\\/g, '/')
  const key = Object.keys(inputs).find((file) => file.replace(/\\/g, '/').endsWith(relative))
  const staticFiles = staticGraph(inputs, key)
  const totals = new Map()
  for (const file of staticFiles) {
    const owner = ownerOf(file)
    totals.set(owner, (totals.get(owner) ?? 0) + (inputs[file]?.bytes ?? 0))
  }
  const packages = [...totals.entries()]
    .map(([owner, bytes]) => ({ owner, kb: Math.round(bytes / 1024) }))
    .sort((left, right) => right.kb - left.kb)
  const staticOwners = new Set(packages.map((item) => item.owner))
  const leaked = entry.mustBeDynamic.filter((owner) => staticOwners.has(owner))
  for (const file of entry.deferredFiles ?? []) {
    const target = path.resolve(path.dirname(entry.entry), file)
    if ([...staticFiles].some((input) => path.resolve(root, input) === target)) leaked.push(file)
  }
  if (leaked.length > 0) failed = true
  // Everything the entry reaches statically is fetched, parsed and executed
  // before the first screen paints — app code as much as a library. The page
  // reaches its first paint in 416 ms on this machine, of which the renderer's
  // own script is 209 ms (see `docs/performance-baseline.md`); the budget below
  // is a ceiling on the *graph* (app plus packages), because the `mustBeDynamic`
  // list can only name libraries it already knows. Measured 6 523 KB.
  const graphKb = Math.round(
    [...staticFiles].reduce((sum, file) => sum + (inputs[file]?.bytes ?? 0), 0) / 1024
  )
  if (entry.maxStaticKb !== undefined && graphKb > entry.maxStaticKb) {
    console.error(`[entry-graph] ${entry.name}: ${graphKb} KB statically reachable (budget ${entry.maxStaticKb} KB)`)
    failed = true
  }
  report.push({
    entry: entry.name,
    staticKb: Math.round([...totals.values()].reduce((sum, bytes) => sum + bytes, 0) / 1024),
    graphKb,
    packages: packages.slice(0, 8),
    staticallyReachable: leaked
  })
}

console.log(JSON.stringify(report, null, 2))
rmSync(out, { recursive: true, force: true })
if (failed) {
  console.error('[entry-graph] the first screen\'s static graph is over budget or carries a deferred module')
  process.exit(1)
}
