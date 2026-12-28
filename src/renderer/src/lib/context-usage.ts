import type { Usage } from '@shared/types'
import type { ThreadItem } from './thread'

/** The newest answer's own usage reading, or nothing before the first one. */
export function lastUsageOf(items: readonly ThreadItem[]): Usage | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!
    if (item.kind === 'assistant' && item.usage) return item.usage
  }
  return undefined
}

/**
 * The cache hit of one response: the share of the prompt that came back from
 * the cache. Tokens whose cache state the provider did not report are taken out
 * of the base rather than counted as misses — the same reading the session-wide
 * percentage uses. A response with no prompt tokens has no reading at all.
 */
export function responseCacheHit(usage: Usage): string {
  if (usage.cacheUnknown) return '—'
  const unknown = usage.unknownCacheInput ?? 0
  const base = usage.input + usage.cacheRead + usage.cacheWrite - unknown
  if (base <= 0) return '—'
  const percent = (usage.cacheRead * 100) / base
  if (percent > 0 && percent < 0.1) return '<0.1%'
  return `${Number(percent.toFixed(1))}%`
}
