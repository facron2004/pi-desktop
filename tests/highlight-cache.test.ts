import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  HIGHLIGHT_CACHE_LIMIT,
  HighlightCache,
  ResolvedHighlightCache,
  MAX_RESOLVED_HIGHLIGHT_UNITS,
  MAX_CACHED_HIGHLIGHT_CODE_UNITS,
  highlightCacheKey
} from '../src/renderer/src/lib/highlight-cache'

test('resolved highlights charge keys and HTML, release replaced entries and preserve recent hits', () => {
  const cache = new ResolvedHighlightCache()
  const half = 'x'.repeat(MAX_RESOLVED_HIGHLIGHT_UNITS / 2 - 1)
  cache.set('a', 1, half)
  cache.set('b', 1, half)
  cache.set('a', 1, half)
  assert.equal(cache.size, 2)
  assert.equal(cache.get('b'), half)
  cache.set('c', 1, '')
  assert.equal(cache.get('a'), undefined)
  assert.equal(cache.get('b'), half)
  cache.set('c', 1, half)
  assert.equal(cache.size, 2)
  cache.set('oversized', 1, half + half)
  assert.equal(cache.size, 2)
  assert.equal(cache.get('oversized'), undefined)
  assert.equal(cache.get('c'), half)
})

test('highlight cache skips oversized source and bounds retained entries', () => {
  assert.equal(highlightCacheKey('small', 'typescript', true), 'dark\u0000typescript\u0000small')
  assert.equal(highlightCacheKey('x'.repeat(MAX_CACHED_HIGHLIGHT_CODE_UNITS + 1), 'text', false), undefined)

  const cache = new HighlightCache()
  const tooLarge = Promise.resolve('large')
  cache.set('large', MAX_CACHED_HIGHLIGHT_CODE_UNITS + 1, tooLarge)
  assert.equal(cache.get('large'), undefined)

  const values = Array.from({ length: HIGHLIGHT_CACHE_LIMIT + 1 }, (_, index) => Promise.resolve(String(index)))
  for (let index = 0; index < HIGHLIGHT_CACHE_LIMIT; index += 1) {
    cache.set(`entry-${index}`, 1, values[index]!)
  }
  assert.equal(cache.get('entry-0'), values[0])
  cache.set('newest', 1, values[HIGHLIGHT_CACHE_LIMIT]!)

  assert.equal(cache.get('entry-0'), values[0])
  assert.equal(cache.get('entry-1'), undefined)
  assert.equal(cache.get('newest'), values[HIGHLIGHT_CACHE_LIMIT])
})

test('a rejected old highlighter request cannot evict a newer request for the same key', () => {
  const cache = new HighlightCache()
  const oldValue = Promise.resolve('old')
  const newValue = Promise.resolve('new')
  cache.set('same', 4, oldValue)
  cache.set('same', 4, newValue)
  cache.deleteIfValue('same', oldValue)
  assert.equal(cache.get('same'), newValue)
  cache.deleteIfValue('same', newValue)
  assert.equal(cache.size, 0)
})
