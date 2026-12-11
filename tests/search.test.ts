import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findMatches } from '../src/renderer/src/lib/search'

test('a match carries the block it belongs to and its occurrence inside it', () => {
  const hits = findMatches([
    { turnId: 't1', messageId: 'm1', blockKey: 'm1-0', source: 'Pi', text: 'alpha beta alpha gamma alpha' }
  ], 'alpha')
  assert.deepEqual(hits.map((hit) => hit.occurrence), [0, 1, 2])
  assert.deepEqual(hits.map((hit) => hit.blockKey), ['m1-0', 'm1-0', 'm1-0'])
  assert.deepEqual(hits.map((hit) => hit.index), [0, 11, 23])
})

test('the occurrence count restarts in the next block', () => {
  const hits = findMatches([
    { turnId: 't1', messageId: 'm1', blockKey: 'm1-0', source: 'Pi', text: 'alpha alpha' },
    { turnId: 't1', messageId: 'm1', blockKey: 'm1-1', source: 'Pi', text: 'alpha' }
  ], 'alpha')
  assert.deepEqual(hits.map((hit) => [hit.blockKey, hit.occurrence]), [
    ['m1-0', 0],
    ['m1-0', 1],
    ['m1-1', 0]
  ])
})

test('a prompt without a block key still counts its own occurrences', () => {
  const hits = findMatches([{ turnId: 't1', messageId: 'u1', source: 'You', text: 'one two one' }], 'one')
  assert.deepEqual(hits.map((hit) => hit.occurrence), [0, 1])
  assert.equal('blockKey' in (hits[0] ?? {}), false)
})
