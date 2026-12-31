import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extractSearchSelection, findMatches, hasMatch } from '../src/renderer/src/lib/search'
import { matchesToolGroup, toolSearchChunk } from '../src/renderer/src/lib/tool-search'
import type { ToolItem } from '../src/renderer/src/lib/thread'

test('fold checks and full search share matches without truncating later results', () => {
  const chunk = { turnId: 'turn', source: 'Pi' as const, text: 'One two ONE one' }
  assert.equal(hasMatch([chunk], '  '), false)
  assert.equal(hasMatch([chunk], ' ONE '), true)
  assert.deepEqual(findMatches([chunk], 'one').map(hit => hit.index), [0, 8, 12])
  assert.equal(hasMatch([chunk], 'One'), true)
  assert.equal(hasMatch([chunk], 'none'), false)
  assert.deepEqual(findMatches([chunk], 'none'), [])
  chunk.text = 'none'
  assert.equal(hasMatch([chunk], 'none'), true)
  chunk.text = ''
  assert.equal(hasMatch([chunk], 'none'), false)
})

test('a cached miss only rules out extensions of the same query over unchanged text', () => {
  const chunk = { turnId: 't', source: 'Pi' as const, text: 'aab aaab' }
  assert.equal(hasMatch([chunk], 'xyz'), false)
  assert.equal(hasMatch([chunk], 'XYZ!'), false)
  assert.equal(hasMatch([chunk], 'axyz'), false)
  assert.equal(hasMatch([chunk], 'aa'), true)
  assert.deepEqual(findMatches([chunk], 'aab').map(hit => hit.index), [0, 5])
  assert.equal(hasMatch([chunk], 'xyz'), false)
  chunk.text = 'xyz!'
  assert.equal(hasMatch([chunk], 'XYZ!'), true)
})

function readTool(path: string): ToolItem {
  return { kind: 'tool', id: path, toolCallId: path, toolName: 'read', args: { path }, status: 'ok', order: 1, timestamp: 0 }
}

test('tool search shares the index with folds and stops at the first matching row', () => {
  let reads = 0
  const first = readTool('Alpha.ts')
  const second = readTool('Beta.ts')
  second.args = { get path() { reads++; return 'Beta.ts' } }
  const tools = [first, second]
  assert.equal(matchesToolGroup(tools, ''), false)
  assert.ok(matchesToolGroup(tools, 'alpha'))
  assert.equal(reads, 0)
  const chunk = toolSearchChunk(second, 't')
  assert.ok(matchesToolGroup(tools, 'beta'))
  assert.equal(matchesToolGroup(tools, 'absent'), false)
  assert.equal(toolSearchChunk(second, 't'), chunk)
  assert.equal(reads, 1)
  assert.equal(findMatches([chunk], 'beta')[0].messageId, second.id)
  assert.equal(matchesToolGroup(tools, 'alpha.ts\nread beta'), false)
  assert.ok(matchesToolGroup(tools, 'alpha.ts\nread beta', undefined, true))
})

test('tool search keeps workspace paths, replacement calls and hit destinations current', () => {
  const tool = readTool('/work/src/Example.ts')
  const old = toolSearchChunk(tool, 'old', '/work')
  assert.equal(old.text, 'read src/Example.ts')
  assert.equal(toolSearchChunk(tool, 'new', '/work').turnId, 'new')
  assert.equal(old.turnId, 'old')
  assert.equal(toolSearchChunk(tool, 'new').text, 'read /work/src/Example.ts')
  const patch = { ...tool, args: { path: 'Other.ts', content: 'not indexed' } }
  assert.equal(matchesToolGroup([patch], 'example'), false)
  assert.equal(matchesToolGroup([patch], 'not indexed'), false)
  assert.ok(matchesToolGroup([patch], 'other.ts'))
})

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

test('incremental prefix searches reuse cached lowercased text and handle extending and backspacing', () => {
  const chunk = { turnId: 't1', source: 'Pi' as const, text: 'Alpha Beta Gamma AlphaBeta' }
  assert.deepEqual(findMatches([chunk], 'alp').map(h => h.index), [0, 17])
  assert.deepEqual(findMatches([chunk], 'alphab').map(h => h.index), [17])
  assert.deepEqual(findMatches([chunk], 'alphabeta').map(h => h.index), [17])
  assert.deepEqual(findMatches([chunk], 'beta').map(h => h.index), [6, 22])
  // Prefix starting after earlier matches still finds matches when extending from a single hit
  assert.deepEqual(findMatches([chunk], 'ga').map(h => h.index), [11])
  assert.deepEqual(findMatches([chunk], 'gamma').map(h => h.index), [11])
})

test('extractSearchSelection accepts short single-line selections and rejects multiline or oversized ones', () => {
  assert.equal(extractSearchSelection('  useAppStore  ', 200), 'useAppStore')
  assert.equal(extractSearchSelection('', 200), null)
  assert.equal(extractSearchSelection('   ', 200), null)
  assert.equal(extractSearchSelection(null, 200), null)
  assert.equal(extractSearchSelection('line1\nline2', 200), null)
  assert.equal(extractSearchSelection('line1\rline2', 200), null)
  assert.equal(extractSearchSelection('a'.repeat(201), 200), null)
  assert.equal(extractSearchSelection('a'.repeat(200), 200), 'a'.repeat(200))
})
