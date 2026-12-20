import type { ContextCategory } from '@shared/types'
import { contextStats } from './context-stats'

/**
 * The semantic buckets the ring's card reads.
 *
 * Pi measures three groups; a reader asks what those groups are made of. The
 * card regroups the same measurements the way Claude's context card does —
 * Messages, Memory files, System tools, System prompt, Skills, MCP tools — so
 * the row order follows the tokens instead of the protocol's plumbing. The page
 * keeps the three groups and the entry detail; this is a second reading of one
 * measurement, never a second measurement.
 */
export type ContextBucketKind =
  | 'messages'
  | 'memory'
  | 'systemTools'
  | 'systemPrompt'
  | 'skills'
  | 'mcpTools'

export type ContextRowKind = ContextBucketKind | 'unattributed'

const BUCKET_BY_CATEGORY: Record<ContextCategory, ContextBucketKind> = {
  system: 'systemPrompt',
  preamble: 'systemPrompt',
  rules: 'systemPrompt',
  docs: 'systemPrompt',
  addendum: 'systemPrompt',
  // Pi's tool guide is prompt text, not a tool schema.
  toolGuide: 'systemPrompt',
  project_context: 'memory',
  skills: 'skills',
  model: 'systemPrompt',
  cwd: 'systemPrompt',
  otherSection: 'systemPrompt',
  definition: 'systemTools',
  mcpDefinition: 'mcpTools',
  user: 'messages',
  assistant: 'messages',
  thinking: 'messages',
  toolCall: 'messages',
  toolResult: 'messages',
  toolError: 'messages',
  bashExecution: 'messages',
  bashOutput: 'messages',
  custom: 'messages',
  compactionSummary: 'messages',
  branchSummary: 'messages',
  image: 'messages'
}

export function contextBucketOf(category: ContextCategory): ContextBucketKind {
  return BUCKET_BY_CATEGORY[category]
}

export interface ContextCardRow {
  kind: ContextRowKind
  tokens: number
}

type ContextStatsView = ReturnType<typeof contextStats>

/** The measured categories folded onto the card's buckets, largest first. */
export function contextCardRows(stats: ContextStatsView): ContextCardRow[] {
  const totals = new Map<ContextRowKind, number>()
  for (const row of stats.categories) {
    if (row.tokens <= 0) continue
    const kind = contextBucketOf(row.category)
    totals.set(kind, (totals.get(kind) ?? 0) + row.tokens)
  }
  // A remainder the measured groups do not explain is a row of its own; the
  // card never hides it by stretching the buckets over it.
  if (stats.unattributed > 0) totals.set('unattributed', stats.unattributed)
  return [...totals.entries()]
    .map(([kind, tokens]) => ({ kind, tokens }))
    .sort((a, b) => b.tokens - a.tokens)
}
