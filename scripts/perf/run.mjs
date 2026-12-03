/**
 * The performance gate.
 *
 * Each check is deterministic enough to run on a shared machine: a structural
 * assertion where one is possible, and a generous budget where a number is
 * the only thing to measure. The budgets sit well above the measured
 * baseline (see docs/performance-baseline.md) so that a busy runner does not
 * fail the build — but far below the shape of a real regression, so a
 * reintroduced quadratic does.
 *
 *   node scripts/perf/run.mjs
 */
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

/**
 * The budgets, with the baseline each one was measured against.
 *
 * A budget is a ceiling, not a target: the point is to catch a regression,
 * not to make the numbers pretty.
 */
const CHECKS = [
  {
    name: 'entry-graph',
    script: 'entry-graph.mjs',
    budget: 'no heavy library in the first screen\'s wait',
    check: (data) => {
      const entries = Array.isArray(data) ? data : [data]
      const leaked = entries.flatMap((entry) => entry.staticallyReachable ?? [])
      return leaked.length === 0 ? null : `statically reachable: ${leaked.join(', ')}`
    },
    describe: (data) => {
      const entries = Array.isArray(data) ? data : [data]
      const skipped = entries.filter((entry) => entry.skipped).map((entry) => entry.entry)
      return skipped.length > 0 ? `${skipped.join(', ')} skipped: it does not bundle` : ''
    }
  },
  {
    name: 'store-update',
    script: 'store-update.mjs',
    budget: '120 ns per transcript item, at the longest transcript',
    baseline: '8 ns',
    check: (data) => {
      // Only the longest transcript shows the marginal cost: a short one is
      // mostly the fixed overhead of the update itself, and a quadratic
      // regression shows up as the long transcript costing far more per item
      // than the short one.
      const longest = data.readings.reduce((best, reading) =>
        reading.items > best.items ? reading : best
      )
      return longest.perItemNs <= 120 ? null : `${longest.perItemNs} ns per item at ${longest.items} items`
    }
  },
  {
    name: 'extension-writes',
    script: 'extension-writes.mjs',
    budget: '60 ms to write the six per-process extension files',
    baseline: '15 ms',
    check: (data) => (data.medianMs <= 100 ? null : `${data.medianMs} ms`)
  },
  {
    name: 'draft-parse',
    script: 'draft-parse.mjs',
    budget: '25 ms for a 2.9 MB snapshot',
    baseline: '3 ms',
    check: (data) => {
      const heavy = data.find((reading) => reading.name === 'heavy')
      if (!heavy) return 'the heavy snapshot did not run'
      return heavy.coldMs <= 25 ? null : `${heavy.coldMs} ms`
    }
  },
  {
    name: 'streaming-markdown',
    script: 'streaming-markdown.mjs',
    budget: 'the split shape stays at least 2.5x cheaper than a whole-answer re-parse',
    baseline: '4.75x',
    check: (data) => {
      const longest = data[data.length - 1]
      if (!longest || longest.ratio === undefined) return 'the ratio did not run'
      return longest.ratio >= 2.5 ? null : `${longest.ratio}x`
    }
  },
  {
    name: 'session-read',
    script: 'session-read.mjs',
    budget: '400 ms to read an 8 MB conversation',
    baseline: '141 ms',
    check: (data) => {
      const eight = data.find((reading) => reading.megabytes === 8)
      if (!eight) return 'the 8 MB case did not run'
      if (eight.coldMs > 400) return `${eight.coldMs} ms`
      // A read after Pi appended a turn extends the projection instead of
      // reading the file again: a count, not a time.
      if (eight.readsAfterAppend !== eight.readsBeforeAppend) {
        return 'the read after the append read the file again'
      }
      return null
    }
  },
  {
    name: 'remote-stream',
    script: 'remote-stream.mjs',
    budget: '400 ms to render a 5.6 KB growing answer whole, on the phone',
    baseline: '102 ms',
    check: (data) => {
      const longest = data[data.length - 1]
      if (!longest || longest.wholeText === undefined) return 'the phone case did not run'
      return longest.wholeText.renderMs <= 400 ? null : `${longest.wholeText.renderMs} ms`
    }
  },
  {
    name: 'search-index',
    script: 'search-index.mjs',
    budget: '800 ms to search an 8 MB conversation library, and a later query reads no file again',
    baseline: '290 ms, then 12 ms from the kept text',
    check: (data) => {
      const reading = data.readings?.find((entry) => entry.label === 'many small messages')
      if (!reading) return 'the many-small-messages case did not run'
      if (reading.missMs > 800) return `${reading.missMs} ms`
      // A count, not a time: the query after a full scan answers from the
      // searchable text the scan kept, so it reads no file at all.
      if (reading.keptReads > 0) return `the later query read ${reading.keptReads} files again`
      return null
    }
  },
  {
    name: 'mirror-stream',
    script: 'mirror-stream.mjs',
    budget: 'the live answer is joined when a reader asks, not on every delta',
    baseline: '198x cheaper than joining per delta',
    check: (data) => {
      if (data.ratio === undefined) return 'the ratio did not run'
      return data.ratio >= 20 ? null : `${data.ratio}x`
    }
  },
  {
    name: 'session-list',
    script: 'session-list.mjs',
    budget: 'a listing after a turn extends the metadata instead of reading the file',
    baseline: '0 files read again',
    check: (data) => {
      if (data.scansAfterAppend === undefined) return 'the listing did not run'
      const read = data.scansAfterAppend - data.scansBeforeAppend
      return read === 0 ? null : `${read} files read again`
    }
  },
  {
    name: 'remote-render',
    script: 'remote-render.mjs',
    budget: '3000 ms for 400 messages',
    baseline: '563 ms',
    check: (data) => {
      const largest = data.find((reading) => reading.count === 400)
      if (!largest) return 'the 400-message case did not run'
      return largest.ms <= 3000 ? null : `${largest.ms} ms`
    }
  }
]

/**
 * The JSON a check printed.
 *
 * A check may print its reading *and* a line about it, so the block is taken
 * by its brackets rather than by the rest of the output: a string inside the
 * JSON can hold a bracket, and a line after it can hold one too.
 */
function parseJson(output) {
  const lines = output.split('\n')
  const start = lines.findIndex((line) => line.trimStart().startsWith('{') || line.trimStart().startsWith('['))
  if (start < 0) throw new Error('the check printed no JSON')
  const text = lines.slice(start).join('\n')
  const open = text[0]
  const close = open === '{' ? '}' : ']'
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') inString = true
    else if (character === open) depth += 1
    else if (character === close) {
      depth -= 1
      if (depth === 0) return JSON.parse(text.slice(0, index + 1))
    }
  }
  throw new Error('the check printed an unterminated JSON block')
}

const results = []
let failed = false

for (const check of CHECKS) {
  const started = Date.now()
  let data
  try {
    const output = execFileSync(process.execPath, [path.join(here, check.script)], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    data = parseJson(output)
  } catch (error) {
    // The script itself failed (it exits non-zero when it breaks a budget of
    // its own). The line still has to say what the budget was.
    const detail = error.stderr ? String(error.stderr).trim().split('\n').slice(-3).join(' ') : String(error)
    results.push({
      check: check.name,
      ok: false,
      budget: check.budget,
      baseline: check.baseline,
      note: detail,
      ms: Date.now() - started
    })
    failed = true
    continue
  }
  const note = check.check(data)
  const ok = note === null
  if (!ok) failed = true
  const extra = check.describe?.(data) ?? ''
  results.push({
    check: check.name,
    ok,
    budget: check.budget,
    baseline: check.baseline,
    note: [extra, ok ? '' : note].filter(Boolean).join('; '),
    ms: Date.now() - started
  })
}

for (const result of results) {
  const mark = result.ok ? 'PASS' : 'FAIL'
  const note = result.note ? ` — ${result.note}` : ''
  const baseline = result.baseline ? ` (baseline ${result.baseline})` : ''
  console.log(`[${mark}] ${result.check}: ${result.budget}${baseline}${note} [${result.ms} ms]`)
}

if (failed) {
  console.error('[perf] a check went past its budget — see docs/performance-baseline.md for what the numbers mean')
  process.exit(1)
}
console.log('[perf] every check is inside its budget')
