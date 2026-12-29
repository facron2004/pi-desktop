import type { ModelInfo } from '@shared/types'

/** Lowercase, treat separators as spaces, so "sonnet 4" finds "claude-sonnet-4". */
export function normalizeModelSearchText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[_\-./:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Model search ran two regex normalizations per model on every keystroke (about
 * 3 ms for 800 models, 6 ms for 2 000 — most of a frame budget). A WeakMap keyed
 * by the model object keeps its normalized haystack; the raw `source` is stored
 * beside it and compared on each lookup so an in-place field edit still rebuilds.
 */
const modelHaystackCache = new WeakMap<object, { source: string; haystack: string }>()
let haystackHits = 0
let haystackMisses = 0

function modelHaystack(model: ModelInfo): string {
  const source = `${model.name ?? ''} ${model.id} ${model.provider}`
  const kept = modelHaystackCache.get(model)
  if (kept && kept.source === source) {
    haystackHits += 1
    return kept.haystack
  }
  haystackMisses += 1
  const haystack = normalizeModelSearchText(source)
  modelHaystackCache.set(model, { source, haystack })
  return haystack
}

/** WeakMap size is not inspectable; hits and misses show what keystrokes reuse. */
export function getModelSearchCacheStats(): { hits: number; misses: number } {
  return { hits: haystackHits, misses: haystackMisses }
}

/** Every query token must match somewhere in name, id or provider. */
export function filterModels(models: readonly ModelInfo[], query: string): ModelInfo[] {
  const tokens = normalizeModelSearchText(query).split(' ').filter(Boolean)
  if (tokens.length === 0) return [...models]
  return models.filter((model) => {
    const haystack = modelHaystack(model)
    return tokens.every((token) => haystack.includes(token))
  })
}
