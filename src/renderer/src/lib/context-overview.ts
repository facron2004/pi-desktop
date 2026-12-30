import type { ContextCategory, ContextEntry, ContextTurn } from '@shared/types'
import { contextShareLabel, contextTokenLabel, contextTurnStats } from './context-stats'

/**
 * The context page reads in two registers: what the conversation itself is
 * holding (messages, tool output, terminal, thinking) and what the harness
 * brings to it (rules, tool catalogue, skills, system prompt, MCP). The two
 * sections are the same split the reference context inspector draws, and the
 * blocks above them show the top four rows plus everything else.
 */
export type ContextBucketId =
  | 'outputs'
  | 'terminal'
  | 'thinking'
  | 'messages'
  | 'otherMessages'
  | 'rules'
  | 'tools'
  | 'skills'
  | 'system'
  | 'mcp'

interface BucketSpec {
  id: ContextBucketId
  /** i18n key; looked up at paint time so the label translates. */
  label: string
  section: 'conversation' | 'configuration'
  categories: ContextCategory[]
}

/**
 * One category lives in exactly one row, so the two sections add up to the
 * measured context. A category nobody has measured keeps its place: the row
 * is only drawn when it holds tokens.
 */
const BUCKETS: readonly BucketSpec[] = [
  { id: 'outputs', label: 'Tool outputs', section: 'conversation', categories: ['toolResult', 'toolError'] },
  { id: 'terminal', label: 'Terminal', section: 'conversation', categories: ['bashExecution', 'bashOutput'] },
  { id: 'thinking', label: 'Thinking', section: 'conversation', categories: ['thinking'] },
  { id: 'messages', label: 'Messages', section: 'conversation', categories: ['user', 'assistant'] },
  {
    id: 'otherMessages',
    label: 'Other messages',
    section: 'conversation',
    categories: ['toolCall', 'image', 'custom', 'compactionSummary', 'branchSummary']
  },
  { id: 'rules', label: 'Project rules', section: 'configuration', categories: ['project_context'] },
  { id: 'tools', label: 'Tool definitions', section: 'configuration', categories: ['toolGuide', 'definition'] },
  { id: 'skills', label: 'Skills', section: 'configuration', categories: ['skills'] },
  {
    id: 'system',
    label: 'System instructions',
    section: 'configuration',
    categories: ['system', 'preamble', 'rules', 'docs', 'addendum', 'model', 'cwd', 'otherSection']
  },
  { id: 'mcp', label: 'MCP instructions', section: 'configuration', categories: ['mcpDefinition'] }
]

/** Every row label, for a test that every one of them has a Chinese reading. */
export const CONTEXT_BUCKET_LABELS: readonly string[] = BUCKETS.map((bucket) => bucket.label)

export interface ContextBucket {
  id: ContextBucketId
  /** The i18n key of the row's name. */
  label: string
  tokens: number
  count: number
  /** The row's part of the reading, as the page prints it ("43%"). */
  share: string
  categories: ContextCategory[]
}

export interface ContextBucketSections {
  conversation: ContextBucket[]
  configuration: ContextBucket[]
}

/** A category row as `contextStats` hands it over. */
export interface ContextCategoryTokens {
  category: ContextCategory
  tokens: number
  count: number
}

/**
 * Fold the category table into the two sections. Rows without tokens are
 * dropped — an empty bucket is not a reading — and each row keeps the
 * categories it was built from so a press can filter the entry list.
 */
export function contextBuckets(
  categories: readonly ContextCategoryTokens[],
  denominator: number
): ContextBucketSections {
  const measured = new Map(categories.map((row) => [row.category, row]))
  const build = (spec: BucketSpec): ContextBucket => {
    let tokens = 0
    let count = 0
    for (const category of spec.categories) {
      const row = measured.get(category)
      if (!row) continue
      tokens += row.tokens
      count += row.count
    }
    return {
      id: spec.id,
      label: spec.label,
      tokens,
      count,
      share: contextShareLabel(tokens, denominator),
      categories: spec.categories
    }
  }
  const built = BUCKETS.map((spec) => ({ spec, row: build(spec) }))
  // Heaviest first, the way the reference rows read: the page is answering
  // "what is filling this window", so the biggest answer comes first.
  const section = (kind: BucketSpec['section']) =>
    built
      .filter(({ spec, row }) => spec.section === kind && row.tokens > 0)
      .map(({ row }) => row)
      .sort((a, b) => b.tokens - a.tokens)
  return { conversation: section('conversation'), configuration: section('configuration') }
}

export interface ContextCard {
  /** `other` is the tail: the smaller rows and whatever the split could not attribute. */
  id: ContextBucketId | 'other'
  label: string
  tokens: number
  share: string
}

/**
 * The four heaviest categories and one segment for the remaining tokens.
 * Subtraction includes the share the breakdown could not attribute.
 */
export function contextCards(sections: ContextBucketSections, denominator: number, top = 4): ContextCard[] {
  const ranked = [...sections.conversation, ...sections.configuration]
    .filter((row) => row.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
  const shown = ranked.slice(0, top)
  const cards: ContextCard[] = shown.map((row) => ({
    id: row.id, label: row.label, tokens: row.tokens, share: row.share
  }))
  const rest = Math.max(0, denominator - shown.reduce((sum, row) => sum + row.tokens, 0))
  if (rest > 0) {
    cards.push({ id: 'other', label: 'Other', tokens: rest, share: contextShareLabel(rest, denominator) })
  }
  return cards
}

export interface ContextTimelinePoint {
  /** The turn's number within the retained context; zero is the unassigned prefix. */
  number: number
  /** Prompt text, for the bar's tooltip. */
  prompt: string
  /** Tokens this turn added to the context. */
  tokens: number
  /** Bytes of the same figure as a label ("~29k"). */
  label: string
  /** Context held after this turn, oldest first. */
  cumulative: number
  count: number
}

/**
 * One bar per turn: how much that turn added. The series is the same
 * apportionment the turn table uses, so the chart and the table cannot
 * disagree about what a turn is worth.
 */
export function contextTimeline(turns: readonly ContextTurn[], messageTokens: number): {
  points: ContextTimelinePoint[]
  peak: number
} {
  const stats = contextTurnStats([...turns], messageTokens)
  // The details table is newest first. Reverse after apportioning so a
  // rounding tie awards the same turn its token in both views.
  if (stats.length && stats[0]!.number > stats[stats.length - 1]!.number) stats.reverse()
  const points: ContextTimelinePoint[] = []
  let cumulative = 0
  for (const turn of stats) {
    const tokens = Math.round(turn.tokens)
    cumulative += tokens
    points.push({
      number: turn.number,
      prompt: turn.prompt,
      tokens,
      label: contextTokenLabel(turn),
      cumulative,
      count: turn.count
    })
  }
  return { points, peak: points.reduce((max, point) => Math.max(max, point.tokens), 0) }
}

/** Each span represents the busiest turn in its range, or the last turn
 * for the cumulative view. Keep the actual turn number for the tooltip. */
export function timelineSamples(points: readonly ContextTimelinePoint[], capacity: number, cumulative: boolean) {
  if (points.length <= capacity) return points
  const samples: ContextTimelinePoint[] = []
  for (let i = 0; i < capacity; i++) {
    const from = Math.floor(i * points.length / capacity)
    const end = Math.floor((i + 1) * points.length / capacity)
    let sample = points[end - 1]!
    if (!cumulative) {
      for (let j = from; j < end - 1; j++) {
        if (points[j]!.tokens > sample.tokens) sample = points[j]!
      }
    }
    samples.push(sample)
  }
  return samples
}

export type ContextRole = 'user' | 'assistant' | 'tool' | 'other'

const ROLE: Record<ContextCategory, ContextRole> = {
  user: 'user',
  assistant: 'assistant',
  thinking: 'assistant',
  toolCall: 'tool',
  toolResult: 'tool',
  toolError: 'tool',
  bashExecution: 'tool',
  bashOutput: 'tool',
  image: 'other',
  custom: 'other',
  compactionSummary: 'other',
  branchSummary: 'other',
  // The harness rows never reach the message list, but the map is total so a
  // new category cannot silently fall through to a role it does not have.
  system: 'other',
  preamble: 'other',
  rules: 'other',
  docs: 'other',
  addendum: 'other',
  project_context: 'other',
  skills: 'other',
  model: 'other',
  cwd: 'other',
  otherSection: 'other',
  toolGuide: 'other',
  definition: 'other',
  mcpDefinition: 'other'
}

export function contextRole(category: ContextCategory): ContextRole {
  return ROLE[category]
}

export interface ContextRoleCounts {
  all: number
  user: number
  assistant: number
  tool: number
  other: number
}

/** The chips above the entry list, counted over the rows the list can show. */
export function contextRoleCounts(entries: readonly ContextEntry[]): ContextRoleCounts {
  const counts: ContextRoleCounts = { all: entries.length, user: 0, assistant: 0, tool: 0, other: 0 }
  for (const entry of entries) counts[contextRole(entry.category)] += 1
  return counts
}
