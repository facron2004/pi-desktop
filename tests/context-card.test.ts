import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ContextBreakdown, SessionContextSnapshot } from '@shared/types'
import { contextBucketOf, contextCardRows } from '../src/renderer/src/lib/context-card'
import { contextStats } from '../src/renderer/src/lib/context-stats'

const snapshot: SessionContextSnapshot = {
  source: 'live',
  partial: false,
  historyPartial: false,
  measures: [
    { group: 'system', category: 'preamble', count: 1, chars: 400 },
    { group: 'system', category: 'project_context', count: 1, chars: 200 },
    { group: 'system', category: 'skills', count: 1, chars: 300 },
    { group: 'tools', category: 'definition', tool: 'read', count: 1, chars: 200 },
    { group: 'tools', category: 'definition', tool: 'bash', count: 1, chars: 100 },
    { group: 'tools', category: 'mcpDefinition', tool: 'mcp__github__create_issue', count: 1, chars: 100 },
    { group: 'tools', category: 'toolGuide', count: 1, chars: 100 },
    { group: 'messages', category: 'user', count: 1, chars: 100 },
    { group: 'messages', category: 'toolResult', tool: 'read', count: 1, chars: 300 }
  ],
  turns: [],
  entries: []
}

const breakdown: ContextBreakdown = {
  systemPrompt: 500,
  toolDefinitions: 300,
  conversationMessages: 200,
  source: 'request',
  total: 1000
}

const stats = contextStats(snapshot, breakdown, 1000)

test('the card folds Pi’s categories onto the reader’s buckets', () => {
  assert.equal(contextBucketOf('preamble'), 'systemPrompt')
  // The tool guide is prompt text: counting it under System tools would make
  // that row promise tool schemas it does not contain.
  assert.equal(contextBucketOf('toolGuide'), 'systemPrompt')
  assert.equal(contextBucketOf('project_context'), 'memory')
  assert.equal(contextBucketOf('addendum'), 'systemPrompt')
  assert.equal(contextBucketOf('definition'), 'systemTools')
  assert.equal(contextBucketOf('mcpDefinition'), 'mcpTools')
  assert.equal(contextBucketOf('skills'), 'skills')
  for (const category of ['user', 'assistant', 'thinking', 'toolCall', 'toolResult', 'image'] as const) {
    assert.equal(contextBucketOf(category), 'messages')
  }
})

test('the rows are the measured buckets, largest first', () => {
  const rows = contextCardRows(stats)
  assert.deepEqual(
    rows.map((row) => row.kind),
    ['systemPrompt', 'messages', 'systemTools', 'skills', 'memory', 'mcpTools']
  )
  // Every token the groups measured lands in exactly one bucket.
  const total = rows.reduce((sum, row) => sum + row.tokens, 0)
  assert.equal(total, 1000)
  assert.equal(rows.find((row) => row.kind === 'messages')?.tokens, 200)
})
