import type { ContextBreakdown, ContextCategory, ContextEntry, ContextMeasure, ContextTurn, SessionContextSnapshot } from '@shared/types'
import { CONTEXT_IMAGE_CHARS } from '@shared/context-turns'
import { formatNumber } from './intl'

export function contextTokenLabel({ tokens, estimate }: { tokens: number; estimate: number }) {
  return !tokens && estimate > 0 ? '<1' : '~' + formatNumber(tokens)
}

export function contextShareLabel(tokens: number, total: number) {
  if (!total) return '—'
  const percent = tokens * 100 / total
  if (percent > 0 && percent < 0.1) return '<0.1%'
  return Number(percent.toFixed(1)) + '%'
}

export const categoryLabels: Record<ContextCategory, string> = {
  system: 'System instructions',
  preamble: 'Base prompt',
  rules: 'Usage rules',
  docs: 'Pi documentation',
  addendum: 'Additional instructions',
  project_context: 'Project instructions',
  skills: 'Skills',
  model: 'Model',
  cwd: 'Working directory',
  otherSection: 'Other prompt sections',
  toolGuide: 'Tool guide',
  definition: 'Other tool definitions',
  mcpDefinition: 'MCP tool definitions',
  user: 'User message',
  assistant: 'Assistant replies',
  thinking: 'Thinking',
  toolCall: 'Tool calls',
  toolResult: 'Tool result',
  toolError: 'Tool errors',
  bashExecution: 'Shell command',
  bashOutput: 'Shell output',
  custom: 'Extension message',
  compactionSummary: 'Compaction summary',
  branchSummary: 'Branch summary',
  image: 'Images'
}

/**
 * A row's filter into the entry list. A bucket row stands for several
 * categories (tool guide + definitions, say), so it carries the set and the
 * name it was pressed under.
 */
export type ContextFilter =
  | { category: ContextCategory }
  | { tool: string }
  | { categories: ContextCategory[]; label: string }

export function matchesContextFilter(entry: ContextEntry, filter: ContextFilter) {
  if ('tool' in filter) {
    return entry.name === filter.tool && (
      entry.category === 'definition' || entry.category === 'mcpDefinition' ||
      entry.category === 'toolCall' || entry.category === 'toolResult' || entry.category === 'toolError'
    )
  }
  if ('categories' in filter) {
    if (!filter.categories.includes(entry.category)) return false
    return Boolean(entry.images) || entry.chars > 0
  }
  return filter.category === 'image' ? Boolean(entry.images) : entry.category === filter.category && entry.chars > 0
}

interface CategoryStat {
  category: ContextCategory
  count: number
  tokens: number
  group: ContextEntry['group']
}

interface ToolStat {
  tool: string
  calls: number
  definition: number
  input: number
  output: number
  tokens: number
}

// Same relative weights as the bundled Pi compaction estimator. A provider
// reports no per-block token totals, so scale only within a known parent.
function weight(part: ContextMeasure) {
  return part.category === 'image' ? part.count * CONTEXT_IMAGE_CHARS : part.chars
}

export function contextStats(snapshot: SessionContextSnapshot, breakdown?: ContextBreakdown, used?: number | null) {
  const categories = new Map<ContextCategory, CategoryStat>()
  const tools = new Map<string, ToolStat>()
  const parents = {
    system: breakdown?.systemPrompt,
    tools: breakdown?.toolDefinitions,
    messages: breakdown?.conversationMessages
  }
  const weights = { system: 0, tools: 0, messages: 0 }
  for (const part of snapshot.measures) weights[part.group] += weight(part)
  const groups = ['system', 'tools', 'messages'] as const
  // A bounded file tail must not inherit the whole session's token budget.
  const scaled = !snapshot.historyPartial && groups.every(group =>
    !weights[group] || (parents[group] ?? 0) > 0
  )
  const budgets = { system: 0, tools: 0, messages: 0 }
  for (const group of groups) {
    budgets[group] = scaled ? Math.round(parents[group] ?? 0) : Math.ceil(weights[group] / 4)
  }
  const total = budgets.system + budgets.tools + budgets.messages
  const denominator = scaled ? Math.max(total, used ?? 0) : total
  const cumulative = { system: 0, tools: 0, messages: 0 }
  const allocated = { system: 0, tools: 0, messages: 0 }
  for (const part of snapshot.measures) {
    const { group, category, count, tool } = part
    if (!weights[group]) continue
    // Round cumulative boundaries so the final row lands exactly on its
    // parent, even for many tiny definitions sharing a small token budget.
    cumulative[group] += weight(part)
    const end = Math.round(budgets[group] * cumulative[group] / weights[group])
    const tokens = end - allocated[group]
    allocated[group] = end
    const row = categories.get(category) ?? { category, count: 0, tokens: 0, group }
    row.count += count
    row.tokens += tokens
    categories.set(category, row)
    if (!tool) continue
    const item = tools.get(tool) ?? { tool, calls: 0, definition: 0, input: 0, output: 0, tokens: 0 }
    if (group === 'tools') item.definition += tokens
    else if (category === 'toolCall') {
      item.calls += count
      item.input += tokens
    } else item.output += tokens
    item.tokens += tokens
    tools.set(tool, item)
  }
  return {
    categories: [...categories.values()].sort((a, b) => b.tokens - a.tokens),
    tools: [...tools.values()].sort((a, b) => b.tokens - a.tokens),
    messageTokens: allocated.messages,
    denominator,
    unattributed: denominator - allocated.system - allocated.tools - allocated.messages,
    scaled
  }
}

// Use the conversation budget, never the cumulative usage of every request.
// Largest remainders keep children additive without inverting their rank.
function apportion<T extends { weight: number }>(items: T[], tokens: number, weight: number, estimate = tokens) {
  const values = items.map(item => weight ? item.weight * tokens / weight : 0)
  const amounts = values.map(Math.floor)
  const left = Math.round(values.reduce((sum, value) => sum + value, 0)) -
    amounts.reduce((sum, value) => sum + value, 0)
  if (left > 0) {
    const order = values.map((value, i) => ({ i, fraction: value - amounts[i]! }))
    order.sort((a, b) => b.fraction - a.fraction)
    for (const { i } of order.slice(0, left)) amounts[i] = amounts[i]! + 1
  }
  // Shares use the unrounded budget. Even when the integer allocation is
  // zero, a short prompt still has a share of its turn and the context.
  return items.map((item, i) => ({
    ...item, tokens: amounts[i]!, estimate: weight ? item.weight * estimate / weight : 0
  }))
}

export function contextTurnStats(turns: ContextTurn[], messageTokens: number) {
  return apportion(turns, messageTokens, turns.reduce((sum, turn) => sum + turn.weight, 0))
}

export function rankedTurnMessages(turn: ContextTurn & { tokens: number; estimate?: number }) {
  return apportion(turn.messages, turn.tokens, turn.weight, turn.estimate)
    .map((message, i) => ({ ...message, number: turn.count - turn.messages.length + i + 1 }))
    .sort((a, b) => b.weight - a.weight)
}
