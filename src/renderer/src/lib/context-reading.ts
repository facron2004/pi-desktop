import type { AgentMessage, ContextBreakdown, ModelInfo, SessionStats } from '@shared/types'
import type { ThreadItem } from './thread'

/**
 * The one context-window reading the usage line and the context panel share.
 *
 * Pi's `get_session_stats` is the authority: it knows the model's window and
 * its own estimate of what the conversation currently occupies. But that
 * command only answers while a process is running, and a conversation that was
 * merely reopened from disk has no process yet — which used to leave the ring
 * and the panel blank with no way to ask. So the transcript is the fallback:
 * every assistant message carries its own usage, and the newest one is the
 * closest stand-in for "what the last request put in the window".
 *
 * `source` says which side answered, so the UI can be honest about it instead
 * of presenting a derived number as Pi's own.
 */
export interface ContextReading {
  /** Tokens Pi (or the transcript) says are in the window now. */
  tokens: number | null
  contextWindow: number | null
  percent: number | null
  source: 'pi' | 'transcript'
  /** Session totals, for the panels that list the token split. */
  tokensTotal: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** Pi's own cost reading; the transcript cannot derive it. */
  cost: number | null
}

function windowOf(...models: (ModelInfo | { contextWindow?: number } | undefined)[]): number | null {
  for (const model of models) {
    const window = model?.contextWindow
    if (typeof window === 'number' && window > 0) return window
  }
  return null
}

function percentOf(tokens: number | null, window: number | null): number | null {
  if (tokens === null || window === null || window <= 0) return null
  return (tokens / window) * 100
}

function estimateTextTokens(value: string): number {
  // Pi's context estimator also uses the conservative chars/4 heuristic.
  return value ? Math.ceil(value.length / 4) : 0
}

function messageText(message: AgentMessage): string {
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  let text = ''
  for (const block of message.content) {
    let part = ''
    if (block.type === 'text') part = block.text
    else if (block.type === 'thinking') part = block.thinking
    else if (block.type === 'toolCall') {
      part = `${block.name} ${JSON.stringify(block.arguments)}`
    }
    if (text) text += '\n' + part
    else text = part
  }
  return text
}

/**
 * Estimate the visible breakdown from the context messages Pi actually has.
 * Pi reports a single context total, so the individual rows are approximate;
 * when that total exists, the conversation row absorbs provider and image
 * overhead so the three rows still add up to Pi's total.
 */
export function estimateContextBreakdown(
  messages: readonly AgentMessage[],
  reportedContextTokens?: number | null
): ContextBreakdown {
  const sections = new Map<string, string>()
  const tools = new Map<string, unknown>()
  let hasSystemMessage = false
  let hasToolData = false
  let hasConversationMessage = false
  let firstSystemMessage: AgentMessage | undefined
  let newestUsageTokens: number | null = null
  const hasReportedTotal = typeof reportedContextTokens === 'number' && reportedContextTokens > 0

  for (const message of messages) {
    if (message.role !== 'system') {
      hasConversationMessage = true
      if (!hasReportedTotal && message.role === 'assistant' && typeof message.usage?.totalTokens === 'number') {
        newestUsageTokens = message.usage.totalTokens
      }
      continue
    }

    if (!firstSystemMessage) firstSystemMessage = message
    hasSystemMessage = true
    const system = message as AgentMessage & {
      sections?: Record<string, unknown>
      toolsAdded?: unknown[]
      toolsRemoved?: { name?: string }[]
    }
    for (const [name, value] of Object.entries(system.sections ?? {})) {
      if (value === null) sections.delete(name)
      else if (typeof value === 'string') sections.set(name, value)
    }
    for (const tool of system.toolsRemoved ?? []) {
      if (tool.name) tools.delete(tool.name)
    }
    if (Array.isArray(system.toolsAdded)) {
      hasToolData = true
      for (const tool of system.toolsAdded) {
        const name = tool && typeof tool === 'object' && 'name' in tool
          ? String((tool as { name: unknown }).name)
          : ''
        if (name) tools.set(name, tool)
      }
    }
    if (Object.hasOwn(system.sections ?? {}, 'tools')) hasToolData = true
  }

  let promptTokens: number | null = null
  let toolTokens: number | null = null
  if (hasSystemMessage) {
    const sectionText = [...sections.entries()]
      .filter(([name]) => name !== 'tools')
      .map(([name, text]) => `${name}\n${text}`)
      .join('\n')
    const systemContent = sections.size === 0 && firstSystemMessage
      ? messageText(firstSystemMessage)
      : ''
    promptTokens = estimateTextTokens(sectionText || systemContent)

    if (hasToolData) {
      const toolSection = sections.get('tools') ?? ''
      const toolSchemas = JSON.stringify([...tools.values()])
      toolTokens = estimateTextTokens(`${toolSection}\n${toolSchemas}`)
    }
  }

  const totalTokens = hasReportedTotal
    ? reportedContextTokens!
    : newestUsageTokens
  if (totalTokens === null || totalTokens === undefined) {
    let conversationTokens = 0
    if (hasConversationMessage) {
      for (const message of messages) {
        if (message.role !== 'system') {
          conversationTokens += estimateTextTokens(`${message.role}\n${messageText(message)}`)
        }
      }
    }
    const conversation = hasConversationMessage ? conversationTokens : null
    return {
      systemPrompt: promptTokens,
      toolDefinitions: toolTokens,
      conversationMessages: conversation,
      source: 'session',
      total: (promptTokens ?? 0) + (toolTokens ?? 0) + (conversation ?? 0)
    }
  }

  const knownTotal = (promptTokens ?? 0) + (toolTokens ?? 0)
  const scale = knownTotal > totalTokens && knownTotal > 0 ? totalTokens / knownTotal : 1
  const systemPrompt = promptTokens === null ? null : Math.round(promptTokens * scale)
  const toolDefinitions = toolTokens === null ? null : Math.round(toolTokens * scale)
  const knownRows = (systemPrompt ?? 0) + (toolDefinitions ?? 0)
  return {
    systemPrompt,
    toolDefinitions,
    conversationMessages: hasConversationMessage
      ? Math.max(0, totalTokens - knownRows)
      : null,
    source: 'session',
    total: totalTokens
  }
}

export type ContextShareKind = 'system' | 'tools' | 'messages'

export interface ContextShare {
  kind: ContextShareKind
  /** The row's token count, as the legend prints it. */
  tokens: number
  /** The part of the bar's filled width this row paints, 0–1. */
  share: number
}

/**
 * The context split as shares of the bar's filled width.
 *
 * The panel draws one bar: its filled part is the reading against the window,
 * and inside that fill each category takes its part of the reading. The shares
 * therefore divide by the reading itself, not by the sum of the rows, so a
 * split that describes only the prompt scaffolding (no conversation row) leaves
 * the rest of the fill unpainted instead of stretching two categories across a
 * reading they do not explain — the fill's own ink shows in that leftover. A
 * stale split that adds up to more than the reading divides by its own sum so
 * the fill is never overflowed. A row with no reading is unknown, not zero, and
 * stays out of the bar rather than painting a segment that claims it is empty.
 */
export function contextShares(
  breakdown: ContextBreakdown | undefined,
  readingTokens?: number | null
): ContextShare[] {
  if (!breakdown) return []
  const rows: Array<{ kind: ContextShareKind; tokens: number | null }> = [
    { kind: 'system', tokens: breakdown.systemPrompt },
    { kind: 'tools', tokens: breakdown.toolDefinitions },
    { kind: 'messages', tokens: breakdown.conversationMessages }
  ]
  let total = 0
  for (const row of rows) {
    if (typeof row.tokens === 'number' && Number.isFinite(row.tokens) && row.tokens > 0) {
      total += row.tokens
    }
  }
  if (total <= 0) return []
  const base =
    typeof readingTokens === 'number' && Number.isFinite(readingTokens) && readingTokens > total
      ? readingTokens
      : total
  const shares: ContextShare[] = []
  for (const row of rows) {
    if (typeof row.tokens !== 'number' || !Number.isFinite(row.tokens) || row.tokens <= 0) continue
    shares.push({ kind: row.kind, tokens: row.tokens, share: row.tokens / base })
  }
  return shares
}

/**
 * Print the rows against the reading on screen.
 *
 * The split is a snapshot of one moment — the provider request that carried
 * it, or the read that built it — while the headline comes from the newest
 * statistics. A panel that prints both without reconciling them shows rows
 * that add up to a number the header never mentions. The proportions are the
 * part that is worth keeping, so they are applied to the current reading and
 * the conversation row absorbs the rounding.
 */
export function alignBreakdown(
  breakdown: ContextBreakdown | undefined,
  readingTokens: number | null
): ContextBreakdown | undefined {
  if (!breakdown || readingTokens === null || !Number.isFinite(readingTokens) || readingTokens <= 0) {
    return breakdown
  }
  const system = breakdown.systemPrompt
  const tools = breakdown.toolDefinitions
  const conversation = breakdown.conversationMessages
  // Without a conversation row there is nothing to hold the reading: the split
  // describes only the prompt scaffolding, and stretching it would claim the
  // whole window is system and tools.
  if (conversation === null || conversation === undefined) return breakdown
  const sum = (system ?? 0) + (tools ?? 0) + conversation
  if (sum <= 0) return breakdown
  if (Math.abs(sum - readingTokens) <= Math.max(1, readingTokens * 0.005)) {
    return { ...breakdown, total: readingTokens }
  }
  const scale = readingTokens / sum
  const scaledSystem = system === null ? null : Math.round(system * scale)
  const scaledTools = tools === null ? null : Math.round(tools * scale)
  return {
    systemPrompt: scaledSystem,
    toolDefinitions: scaledTools,
    conversationMessages: Math.max(
      0,
      Math.round(readingTokens - (scaledSystem ?? 0) - (scaledTools ?? 0))
    ),
    source: breakdown.source,
    total: readingTokens
  }
}

export function parseRequestContextBreakdown(value: string | undefined): ContextBreakdown | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as Partial<ContextBreakdown>
    const validCount = (count: unknown): count is number | null =>
      count === null || (typeof count === 'number' && Number.isFinite(count) && count >= 0)
    if (
      !validCount(parsed.systemPrompt) ||
      !validCount(parsed.toolDefinitions) ||
      !validCount(parsed.conversationMessages)
    ) return null
    const reportedTotal = typeof parsed.total === 'number' && Number.isFinite(parsed.total) && parsed.total > 0
      ? parsed.total
      : null
    return {
      systemPrompt: parsed.systemPrompt,
      toolDefinitions: parsed.toolDefinitions,
      conversationMessages: parsed.conversationMessages,
      source: 'request',
      total: reportedTotal
    }
  } catch {
    return null
  }
}

export function contextReading(input: {
  stats?: SessionStats
  items: readonly ThreadItem[]
  /** The model the live session reported, when there is one. */
  model?: ModelInfo
  /** The model the app would start with, for a conversation with no process. */
  fallbackModel?: ModelInfo
}): ContextReading {
  const { stats, items, model, fallbackModel } = input

  const statsTokens = stats?.tokens
  const hasStats = Boolean(statsTokens && statsTokens.total > 0)
  const context = stats?.contextUsage
  const reportedTokens = typeof context?.tokens === 'number' ? context.tokens : null

  let inputTokens = 0
  let outputTokens = 0
  let cacheRead = 0
  let cacheWrite = 0
  let total = 0
  let newestContext: number | null = null

  if (!hasStats) {
    for (const item of items) {
      if (item.kind !== 'assistant' || !item.usage) continue
      const usage = item.usage
      inputTokens += usage.input
      outputTokens += usage.output
      cacheRead += usage.cacheRead
      cacheWrite += usage.cacheWrite
      total += usage.totalTokens
      // The newest message is the closest thing the transcript knows to "what
      // the last request actually put in the window". A message that reported
      // zero usage (a failed or cut-off answer) cannot erase a real reading.
      if (usage.totalTokens > 0) newestContext = usage.totalTokens
    }
  } else if (reportedTokens === null) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index]
      if (item.kind !== 'assistant' || !item.usage) continue
      if (item.usage.totalTokens > 0) {
        newestContext = item.usage.totalTokens
        break
      }
    }
  }

  const totals = hasStats
    ? {
        tokensTotal: statsTokens!.total,
        input: statsTokens!.input,
        output: statsTokens!.output,
        cacheRead: statsTokens!.cacheRead,
        cacheWrite: statsTokens!.cacheWrite
      }
    : {
        tokensTotal: total,
        input: inputTokens,
        output: outputTokens,
        cacheRead,
        cacheWrite
      }

  const reportedWindow =
    typeof context?.contextWindow === 'number' && context.contextWindow > 0
      ? context.contextWindow
      : null
  const window = reportedWindow ?? windowOf(model, fallbackModel)

  // Pi reporting `null` tokens means it has no valid usage yet (right after a
  // compaction). The transcript's newest message is then the honest estimate.
  const tokens = reportedTokens ?? newestContext
  const percent = context?.percent ?? percentOf(tokens, window)

  return {
    tokens,
    contextWindow: window,
    percent,
    source: reportedTokens !== null || context?.percent != null ? 'pi' : 'transcript',
    ...totals,
    cost: typeof stats?.cost === 'number' ? stats.cost : null
  }
}
