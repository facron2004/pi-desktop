import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ContextEntry, ContextTurn } from '../src/shared/types'
import {
  contextBuckets,
  contextCards,
  contextRole,
  contextRoleCounts,
  contextTimeline,
  timelineSamples,
  type ContextCategoryTokens
} from '../src/renderer/src/lib/context-overview'

/**
 * The readings the reference context inspector draws: two sections of rows, the
 * blocks above them, the per-turn chart and the role chips over the entry list.
 * The numbers here are the ones from a real session's context (a 309k window).
 */
const categories: ContextCategoryTokens[] = [
  { category: 'toolResult', tokens: 134_000, count: 40 },
  { category: 'bashOutput', tokens: 48_000, count: 12 },
  { category: 'thinking', tokens: 22_000, count: 9 },
  { category: 'user', tokens: 8, count: 2 },
  { category: 'assistant', tokens: 4, count: 2 },
  { category: 'project_context', tokens: 96_000, count: 5 },
  { category: 'toolGuide', tokens: 4_000, count: 1 },
  { category: 'definition', tokens: 600, count: 18 },
  { category: 'skills', tokens: 3_900, count: 6 },
  { category: 'system', tokens: 680, count: 2 },
  { category: 'mcpDefinition', tokens: 497, count: 3 }
]

test('the context splits into the conversation it holds and the harness behind it', () => {
  const { conversation, configuration } = contextBuckets(categories, 309_000)

  assert.deepEqual(
    conversation.map((row) => [row.id, row.tokens, row.share]),
    [
      ['outputs', 134_000, '43.4%'],
      ['terminal', 48_000, '15.5%'],
      ['thinking', 22_000, '7.1%'],
      ['messages', 12, '<0.1%']
    ],
    'heaviest row first, and every category lands in exactly one row'
  )
  assert.deepEqual(
    configuration.map((row) => [row.id, row.tokens]),
    [
      ['rules', 96_000],
      ['tools', 4_600],
      ['skills', 3_900],
      ['system', 680],
      ['mcp', 497]
    ],
    'a row sums the categories it stands for (tool guide + definitions)'
  )
})

test('an empty row is not a reading', () => {
  const { conversation } = contextBuckets([{ category: 'toolResult', tokens: 500, count: 1 }], 1_000)
  assert.deepEqual(conversation.map((row) => row.id), ['outputs'], 'unmeasured rows are dropped')
})

test('the blocks contain the four heaviest rows plus the rest of the reading', () => {
  const sections = contextBuckets(categories, 309_000)
  const cards = contextCards(sections, 309_000)

  assert.deepEqual(
    cards.map((card) => card.id),
    ['outputs', 'rules', 'terminal', 'thinking', 'other'],
    'four rows, then one segment for everything they left out'
  )
  assert.equal(
    cards.reduce((sum, card) => sum + card.tokens, 0),
    309_000,
    'the segments add up to the reading they describe'
  )
  assert.equal(cards.at(-1)?.tokens, 9_000, 'the tail is a subtraction, not another bucket')
})

test('the blocks distinguish other messages from the remainder and keep tiny shares', () => {
  const sections = contextBuckets([
    { category: 'toolResult', tokens: 3540, count: 1 },
    { category: 'toolCall', tokens: 2020, count: 1 },
    { category: 'definition', tokens: 1860, count: 1 },
    { category: 'thinking', tokens: 1520, count: 1 },
    { category: 'user', tokens: 1000, count: 1 }
  ], 10_000)
  const segments = contextCards(sections, 10_000)
  assert.deepEqual(segments.map(({ share }) => share), ['35.4%', '20.2%', '18.6%', '15.2%', '10.6%'])
  assert.equal(segments[1].label, 'Other messages')
  assert.equal(segments[4].label, 'Other')
  const tiny = contextBuckets([{ category: 'user', tokens: 1, count: 1 }], 100_000)
  assert.deepEqual(contextCards(tiny, 100_000).map(s => s.tokens), [1, 99_999])
  assert.deepEqual(contextCards(contextBuckets([], 0), 0), [])
})

test('the timeline adds one bar per turn and never loses the tail', () => {
  const turns: ContextTurn[] = [
    { number: 0, prompt: '', weight: 10, count: 2, messages: [] },
    { number: 1, prompt: 'first prompt', weight: 20, count: 3, messages: [] },
    { number: 2, prompt: 'second prompt', weight: 30, count: 4, messages: [] }
  ]
  const { points, peak } = contextTimeline(turns, 600)

  assert.deepEqual(
    points.map((point) => [point.number, point.tokens, point.cumulative]),
    [
      [0, 100, 100],
      [1, 200, 300],
      [2, 300, 600]
    ],
    'bars follow the turn order, and the running total ends on the message budget'
  )
  assert.equal(peak, 300, 'the chart labels its highest bar')
  assert.equal(points[1]!.prompt, 'first prompt', 'a bar can say what the turn asked')
  const newestFirst = [...turns].reverse()
  assert.deepEqual(contextTimeline(newestFirst, 600).points, points)
  assert.equal(newestFirst[0].number, 2, 'details retain their newest-first ordering')
})

test('timeline sampling preserves the largest spike and the end of each cumulative range', () => {
  const turns = [1, 20, 3, 40, 5, 6, 7].map((weight, number) => ({
    number, prompt: '', weight, count: 1, messages: []
  }))
  const { points } = contextTimeline(turns, 82)
  assert.equal(timelineSamples(points, 7, false), points)
  assert.deepEqual(timelineSamples(points, 3, false).map(p => p.number), [1, 3, 6])
  assert.deepEqual(timelineSamples(points, 3, true).map(p => p.cumulative), [21, 64, 82])
  assert.equal(timelineSamples(points, 1, false)[0].tokens, 40)
  assert.equal(timelineSamples(points, 1, true)[0].cumulative, 82)
})

test('the chips count the rows the list can show', () => {
  const entry = (category: ContextEntry['category']): ContextEntry => ({
    group: 'messages', category, text: '', chars: 0
  })
  const entries = [
    entry('user'),
    entry('assistant'),
    entry('thinking'),
    entry('toolCall'),
    entry('toolResult'),
    entry('bashOutput'),
    entry('compactionSummary')
  ]

  assert.equal(contextRole('thinking'), 'assistant', 'thinking is the assistant working')
  assert.equal(contextRole('bashOutput'), 'tool', 'a shell result is tool work')
  assert.deepEqual(
    contextRoleCounts(entries),
    { all: 7, user: 1, assistant: 2, tool: 3, other: 1 },
    'every row is counted once, and the summaries are neither side'
  )
})
