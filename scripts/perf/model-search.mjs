#!/usr/bin/env node
/**
 * `filterModels` normalizes `${name} ${id} ${provider}` with lowercase and two
 * regex replaces on every model for every keystroke. The haystack now lives in a
 * WeakMap beside the raw source string, so repeat keystrokes do 0 normalizations
 * while in-place field edits still re-normalize on the next lookup.
 *
 * This gate checks deterministic `normalizeModelSearchText` cache counts (via
 * `getModelSearchCacheStats`), exact equality with the pre-change filter logic
 * for every query, in-place edit invalidation, and empty-query copy semantics.
 * The uncached pre-change logic also supplies the reference timing numbers.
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
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-model-search-perf-'))
const outfile = path.join(tempDir, 'model-search.cjs')

try {
  esbuild.buildSync({
    entryPoints: [path.join(root, 'src/renderer/src/lib/model-search.ts')],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    outfile,
    alias: { '@shared': path.join(root, 'src/shared') },
    logLevel: 'silent'
  })

  const { filterModels, normalizeModelSearchText, getModelSearchCacheStats } = require(outfile)

  // Exact pre-change implementation, used both as correctness oracle and timing baseline.
  const uncachedFilter = (models, query) => {
    const tokens = normalizeModelSearchText(query).split(' ').filter(Boolean)
    if (tokens.length === 0) return [...models]
    return models.filter((model) => {
      const haystack = normalizeModelSearchText(`${model.name ?? ''} ${model.id} ${model.provider}`)
      return tokens.every((token) => haystack.includes(token))
    })
  }

  const makeCatalog = (count) => {
    const families = [
      ['Claude Sonnet 4.5', 'anthropic'],
      ['Claude Opus 4.5', 'anthropic'],
      ['GPT-5.2 Codex', 'openai'],
      ['GPT-4.1 mini', 'openai'],
      ['Gemini 3 Pro Preview', 'google'],
      ['DeepSeek V3.2', 'deepseek']
    ]
    return Array.from({ length: count }, (_, index) => {
      const [family, vendor] = families[index % families.length]
      const routed = index % 4 === 0
      const provider = routed ? 'openrouter' : vendor
      return {
        id: routed ? `${vendor}/${family.toLowerCase().replace(/\s+/g, '-')}-rev-${index}` : `${family.toLowerCase().replace(/\s+/g, '-')}-${index}`,
        name: `${family}${index % 10 === 0 ? ' Experimental' : ''} #${index}`,
        provider,
        api: 'messages',
        reasoning: index % 2 === 0,
        input: ['text'],
        contextWindow: 200_000,
        maxTokens: 8_192
      }
    })
  }

  const keystrokes = [
    'c', 'cl', 'cla', 'clau', 'claud', 'claude', 'claude ', 'claude s', 'claude so',
    'claude son', 'claude sonnet', 'sonnet 4', 'openrouter claude', 'gpt codex', 'anthropic sonnet 4'
  ]

  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.floor(sorted.length / 2)]
  }

  const legs = []
  for (const count of [800, 2_000]) {
    const models = makeCatalog(count)
    const beforeFirst = getModelSearchCacheStats()
    const firstResult = filterModels(models, keystrokes[0])
    const afterFirst = getModelSearchCacheStats()
    const firstKeystrokeMisses = afterFirst.misses - beforeFirst.misses

    let mismatches = firstResult.length === uncachedFilter(models, keystrokes[0]).length ? 0 : 1
    const beforeRepeat = getModelSearchCacheStats()
    for (const query of keystrokes.slice(1)) {
      const got = filterModels(models, query)
      const expected = uncachedFilter(models, query)
      if (got.length !== expected.length || got.some((model, i) => model !== expected[i])) mismatches += 1
    }
    const afterRepeat = getModelSearchCacheStats()
    const repeatKeystrokeMisses = afterRepeat.misses - beforeRepeat.misses
    const repeatKeystrokeHits = afterRepeat.hits - beforeRepeat.hits

    // In-place edits on two models re-normalize once each on the next keystroke, then hit again.
    models[11].name = `${models[11].name} zzzeditedname`
    models[37].id = 'zzz-edited-in-place-id'
    const beforeEdit = getModelSearchCacheStats()
    const editResults = [
      filterModels(models, 'zzzeditedname'),
      filterModels(models, 'claude sonnet'),
      filterModels(models, 'zzz-edited-in-place-id')
    ]
    const editMisses = getModelSearchCacheStats().misses - beforeEdit.misses
    let editMismatches = 0
    const editQueries = ['zzzeditedname', 'claude sonnet', 'zzz-edited-in-place-id']
    editResults.forEach((got, i) => {
      const expected = uncachedFilter(models, editQueries[i])
      if (got.length !== expected.length || got.some((model, idx) => model !== expected[idx])) editMismatches += 1
    })

    const emptyResult = filterModels(models, '  ')
    const emptyReturnsFreshCopy =
      emptyResult.length === models.length && emptyResult !== models && emptyResult.every((m, i) => m === models[i])

    // Timing: warm keystrokes on `filterModels` vs the uncached pre-change filter on fresh queries.
    const beforeUncached = uncachedFilter(models, keystrokes[0])
    assert.ok(beforeUncached.length > 0)
    const warmMs = []
    const uncachedMs = []
    for (let round = 0; round < 32; round += 1) {
      const batch = [keystrokes[(round * 5) % keystrokes.length], keystrokes[(round * 5 + 3) % keystrokes.length], 'claude sonnet']
      const t0 = performance.now()
      for (const query of batch) filterModels(models, query)
      const t1 = performance.now()
      for (const query of batch) uncachedFilter(models, query)
      const t2 = performance.now()
      if (round >= 4) {
        warmMs.push((t1 - t0) / batch.length)
        uncachedMs.push((t2 - t1) / batch.length)
      }
    }
    const warmMsPerKeystroke = Number(median(warmMs).toFixed(3))
    const uncachedMsPerKeystroke = Number(median(uncachedMs).toFixed(3))
    const keystrokeSpeedupX = Number((uncachedMsPerKeystroke / warmMsPerKeystroke).toFixed(1))

    legs.push({
      count,
      firstKeystrokeMisses,
      repeatKeystrokeMisses,
      repeatKeystrokeHits,
      mismatches,
      editMisses,
      editMismatches,
      emptyReturnsFreshCopy,
      warmMsPerKeystroke,
      uncachedMsPerKeystroke,
      keystrokeSpeedupX
    })
  }

  console.log(JSON.stringify({ legs }, null, 2))

  for (const leg of legs) {
    assert.equal(leg.firstKeystrokeMisses, leg.count, 'first keystroke must normalize each model once')
    assert.equal(leg.repeatKeystrokeMisses, 0, 'later keystrokes re-normalized model haystacks')
    assert.equal(leg.mismatches, 0, 'filterModels differed from reference results')
    assert.equal(leg.editMisses, 2, 'in-place edits did not invalidate exactly the two changed models')
    assert.equal(leg.editMismatches, 0, 'in-place edits returned stale results')
    assert.equal(leg.emptyReturnsFreshCopy, true)
  }

  console.log(
    `[model-search] PASS ` +
      legs.map((leg) => `${leg.count} models: ${leg.uncachedMsPerKeystroke} ms -> ${leg.warmMsPerKeystroke} ms (${leg.keystrokeSpeedupX}x), ${leg.repeatKeystrokeMisses} repeat normalizations`).join('; ')
  )
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true })
}
