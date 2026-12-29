#!/usr/bin/env node
/**
 * `translate(text, 'zh-CN')` for non-dictionary strings is pure, yet notice rows,
 * toasts and error cards pass the same `item.text` / `message` through `t()` two
 * or three times per paint and on every re-render.
 *
 * This gate checks:
 *  - exact equality with the uncached implementation (dictionary `zhCN` plus the
 *    untouched `translateZhPatterns` body, exported here through an esbuild
 *    onLoad hook so the comparison never depends on the cache itself);
 *  - deterministic cache counts: 15,000 repeat pass-through lookups and 10,000
 *    repeat pattern lookups cause 0 additional uncached computations;
 *  - exact dictionary keys and non-`zh-CN` languages never touch the cache;
 *  - entry and character ceilings hold throughout a 20,000-string flood of
 *    mixed-length strings, and oversized strings are not retained at all.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-i18n-perf-'))
const outfile = path.join(tempDir, 'i18n.cjs')
const i18nPath = path.join(root, 'src/renderer/src/lib/i18n.ts')

const electronStub = {
  name: 'electron-stub',
  setup(build) {
    build.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'electron-stub' }))
    build.onLoad({ filter: /.*/, namespace: 'electron-stub' }, () => ({
      contents:
        'export const app={getPath:()=>"C:/tmp",isPackaged:false};' +
        'export const ipcRenderer={on(){},removeListener(){},invoke:async()=>({})};'
    }))
  }
}

const exposeUncached = {
  name: 'expose-uncached-zh-patterns',
  setup(build) {
    build.onLoad({ filter: /i18n\.ts$/ }, (args) => {
      const source = fs.readFileSync(args.path, 'utf8')
      return {
        contents: `${source}\nexport { translateZhPatterns as __uncachedZhPatterns, zhCN as __zhCN }\n`,
        loader: 'ts'
      }
    })
  }
}

try {
  await esbuild.build({
    entryPoints: [i18nPath],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    outfile,
    plugins: [electronStub, exposeUncached],
    alias: {
      '@shared': path.join(root, 'src/shared'),
      '@renderer': path.join(root, 'src/renderer/src')
    },
    logLevel: 'silent'
  })

  const { translate, getI18nCacheStats, __uncachedZhPatterns, __zhCN } = require(outfile)
  const oracle = (text) => (Object.hasOwn(__zhCN, text) ? __zhCN[text] : __uncachedZhPatterns(text, 'zh-CN'))

  // Seeded PRNG so the generated corpus is identical on every machine and run.
  let seed = 0x5eed1234
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const randInt = (n) => Math.floor(rand() * n)

  const explicitCorpus = [
    'Compacting context (manual)…',
    'Compacting context (threshold)…',
    'Compacting context (overflow)…',
    'Timed out waiting for "compact" response',
    "Timed out waiting for 'compact' response",
    'Model: Timed out waiting for "compact" response',
    'Compaction aborted',
    'Compaction failed: provider 503 upstream',
    'Context compaction failed: rate limit exceeded',
    'Context compaction failed: ',
    'Context compacted',
    'Context compacted — saved 12,400 tokens',
    'Branch summary — switched to topic/auth',
    'Branch summary',
    'Retrying (attempt 2/5)…',
    'Retrying in 1.5s (attempt 1/3)…',
    'Retrying in 320ms (attempt 4/5)…',
    'Retry failed: overloaded_error',
    'Model: claude-sonnet-4-5',
    'Model: custom/model:with-separators',
    'Provider: openrouter',
    'Provider error: HTTP 429 Too Many Requests',
    'Exported 1 file',
    'Exported 14 files',
    'Exported 3 sessions',
    'Exported session',
    'Exported to /tmp/export.jsonl',
    'Exporting session…',
    'Forked session from main',
    'Forked session',
    'Session forked',
    'Loaded 12 tools (3 deferred)',
    'Loaded 5 tools',
    'Loaded 0 tools',
    'Remote access enabled',
    'Remote access enabled at http://192.168.1.20:7311',
    'Remote access disabled',
    'Thought for 3.4s',
    'Worked for 12.3s',
    'Reasoning effort: high',
    'Context: 84% (168k / 200k)',
    'constructor',
    'toString',
    '__proto__',
    '',
    '   spaces  and\ttabs   ',
    '中文动态提示：模型 custom-x 不可用（错误 429）\n第二行保留原文',
    'Line one\nLine two: Model: should-not-match-anchored',
    'Model: multiline\nsecond line'
  ]

  // Trigger prefixes used to synthesize broad combinatorial coverage.
  const prefixes = [
    'Model: ', 'Provider: ', 'Provider error: ', 'Exported ', 'Exporting ', 'Exported to ',
    'Compaction failed: ', 'Context compaction failed: ', 'Compaction ', 'Context compacted',
    'Branch summary', 'Retrying ', 'Retry failed: ', 'Rate limit ', 'Remote access ',
    'Loaded ', 'Reasoning effort: ', 'Context: ', 'Thought for ', 'Worked for ', 'Forked ',
    'Session ', 'subagent', 'Subagent ', 'Background task ', 'Tool ', 'MCP '
  ]
  const bodies = [
    '429 too many requests', 'timed out after 30000ms', 'manual', 'threshold', 'overflow',
    'claude-sonnet-4-5', '3 files', '12 tools (4 deferred)', '(attempt 2/5)…', 'in 1.2s (attempt 1/3)',
    '— saved tokens', 'error code 503 with spaces', '"compact" response', 'path/to/file with space.ts',
    '模型名称-test', '', '  trailing  ', '(manual)…'
  ]
  const corpus = [...explicitCorpus]
  for (let i = 0; i < 25_000; i += 1) {
    const prefix = prefixes[randInt(prefixes.length)]
    const body = bodies[randInt(bodies.length)]
    const extra = rand() < 0.35 ? ` ${randInt(10_000)}` : ''
    corpus.push(`${prefix}${body}${extra}`)
  }

  let oracleMismatches = 0
  let patternTranslatedCount = 0
  // Pass 1 (cold/filling) and pass 2 (cached repeats and evictions) both checked.
  for (let pass = 0; pass < 2; pass += 1) {
    for (const text of corpus) {
      const expected = oracle(text)
      const actual = translate(text, 'zh-CN')
      if (actual !== expected) oracleMismatches += 1
    }
  }
  for (const text of explicitCorpus) {
    if (!Object.hasOwn(__zhCN, text) && oracle(text) !== text) patternTranslatedCount += 1
  }

  // Pure pass-through dynamic strings (the expensive case: every regex runs, none match).
  const warmMissStrings = Array.from({ length: 300 }, (_, i) => {
    const text = i % 3 === 0
      ? `req_${i.toString(36)}_provider_error_503_service_unavailable_${i}`
      : i % 3 === 1
        ? `C:/workspace/src/modules/feature-${i}/component-with-long-name-${i}.tsx`
        : `my-custom-provider/unlisted-model-id-${i}-2026`
    assert.equal(Object.hasOwn(__zhCN, text), false)
    assert.equal(oracle(text), text)
    return text
  })
  const warmPatternStrings = Array.from({ length: 200 }, (_, i) => {
    const text = `Model: warm-unlisted-provider-model-${i}-v2`
    assert.equal(Object.hasOwn(__zhCN, text), false)
    return text
  })
  assert.ok(warmPatternStrings.every((text) => oracle(text) !== text), 'pattern strings must actually translate')

  const warmExpected = [...warmMissStrings.map(oracle), ...warmPatternStrings.map(oracle)]
  const warmAll = [...warmMissStrings, ...warmPatternStrings]
  for (const text of warmAll) translate(text, 'zh-CN') // fill once

  const beforeWarm = getI18nCacheStats()
  let warmValueMismatches = 0
  for (let round = 0; round < 50; round += 1) {
    for (let i = 0; i < warmAll.length; i += 1) {
      if (translate(warmAll[i], 'zh-CN') !== warmExpected[i]) warmValueMismatches += 1
    }
  }
  const afterWarm = getI18nCacheStats()
  const warmHits = afterWarm.hits - beforeWarm.hits
  const warmMisses = afterWarm.misses - beforeWarm.misses

  // Exact dictionary keys and non-zh-CN lookups must bypass the dynamic cache.
  const dictKeys = Object.keys(__zhCN)
  const beforeBypass = getI18nCacheStats()
  for (let round = 0; round < 2; round += 1) {
    for (const key of dictKeys) {
      if (translate(key, 'zh-CN') !== __zhCN[key]) oracleMismatches += 1
    }
    for (const text of warmAll) translate(text, 'en')
  }
  const afterBypass = getI18nCacheStats()
  const bypassTouchedCache =
    afterBypass.hits !== beforeBypass.hits ||
    afterBypass.misses !== beforeBypass.misses ||
    afterBypass.entries !== beforeBypass.entries

  // Oversized strings (>64 KiB) are never stored.
  const oversized = `zzz-unlisted-oversized-${'q'.repeat(80_000)}`
  const beforeOversized = getI18nCacheStats()
  translate(oversized, 'zh-CN')
  translate(oversized, 'zh-CN')
  const afterOversized = getI18nCacheStats()
  const oversizedRetained =
    afterOversized.entries !== beforeOversized.entries ||
    afterOversized.misses - beforeOversized.misses !== 2

  // Flood with mixed-length strings to exercise both ceilings and evictions.
  let boundsViolations = 0
  let maxEntriesSeen = 0
  let maxCharsSeen = 0
  const earlyFlood = []
  for (let index = 0; index < 20_000; index += 1) {
    const padLength = index % 4 === 0 ? 1_200 + (index % 700) : 24 + (index % 90)
    const text = `zzz-flood-unique-${index}-${'p'.repeat(padLength)}`
    translate(text, 'zh-CN')
    if (index < 2_000 && index % 40 === 0) earlyFlood.push(text)
    if (index % 250 === 0 || index === 19_999) {
      const stats = getI18nCacheStats()
      maxEntriesSeen = Math.max(maxEntriesSeen, stats.entries)
      maxCharsSeen = Math.max(maxCharsSeen, stats.chars)
      if (stats.entries > stats.maxEntries || stats.chars > stats.maxChars || stats.chars < 0) {
        boundsViolations += 1
      }
    }
  }
  // Early strings must have been evicted (a bounded cache cannot still hold all 20,000).
  const beforeRecheckEarly = getI18nCacheStats()
  for (const text of earlyFlood) {
    if (translate(text, 'zh-CN') !== text) oracleMismatches += 1
  }
  const earlyRecomputedMisses = getI18nCacheStats().misses - beforeRecheckEarly.misses
  const finalStats = getI18nCacheStats()

  // Reported speedup: cached warm strings vs fresh never-seen cold strings of the same shapes.
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.floor(sorted.length / 2)]
  }
  const coldUsPerRound = []
  const warmUsPerRound = []
  for (let round = 0; round < 13; round += 1) {
    const coldBatch = warmMissStrings.map((text) => `${text}-cold-${round}-${randInt(1_000_000)}`)
    const t0 = performance.now()
    for (const text of coldBatch) translate(text, 'zh-CN')
    const t1 = performance.now()
    for (let pass = 0; pass < 10; pass += 1) {
      for (const text of warmMissStrings) translate(text, 'zh-CN')
    }
    const t2 = performance.now()
    if (round >= 2) {
      coldUsPerRound.push(((t1 - t0) / coldBatch.length) * 1_000)
      warmUsPerRound.push(((t2 - t1) / (warmMissStrings.length * 10)) * 1_000)
    }
  }
  const coldUsPerCall = Number(median(coldUsPerRound).toFixed(3))
  const warmUsPerCall = Number(median(warmUsPerRound).toFixed(4))
  const missSpeedupX = Number((coldUsPerCall / warmUsPerCall).toFixed(1))

  const readings = {
    dictionaryKeysChecked: dictKeys.length,
    corpusEntriesChecked: corpus.length,
    oracleMismatches,
    patternTranslatedExplicitCount: patternTranslatedCount,
    warmRepeat: {
      calls: warmAll.length * 50,
      hits: warmHits,
      uncachedMisses: warmMisses,
      valueMismatches: warmValueMismatches
    },
    bypass: {
      dictionaryAndEnglishUntouched: !bypassTouchedCache
    },
    oversizedRetained,
    bounds: {
      violations: boundsViolations,
      maxEntriesSeen,
      maxCharsSeen,
      maxEntriesLimit: finalStats.maxEntries,
      maxCharsLimit: finalStats.maxChars,
      finalEntries: finalStats.entries,
      finalChars: finalStats.chars,
      earlyEntriesRecomputedAfterEviction: earlyRecomputedMisses
    },
    timing: {
      coldUsPerCall,
      warmUsPerCall,
      missSpeedupX
    }
  }
  console.log(JSON.stringify(readings, null, 2))

  assert.equal(oracleMismatches, 0, 'translate differed from the uncached implementation')
  assert.ok(patternTranslatedCount >= 12, 'explicit corpus did not exercise enough patterns')
  assert.equal(warmValueMismatches, 0)
  assert.equal(warmMisses, 0, `warm repeat lookups still ran ${warmMisses} uncached translations`)
  assert.equal(warmHits, warmAll.length * 50)
  assert.equal(!bypassTouchedCache, true)
  assert.equal(oversizedRetained, false)
  assert.equal(boundsViolations, 0)
  assert.ok(earlyRecomputedMisses > 0, 'bounded cache never evicted early flood entries')

  console.log(
    `[i18n-translate] PASS warm ${warmHits} hits / ${warmMisses} misses; cold ${coldUsPerCall} us -> warm ${warmUsPerCall} us (${missSpeedupX}x); max ${maxEntriesSeen} entries / ${maxCharsSeen} chars`
  )
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true })
}
