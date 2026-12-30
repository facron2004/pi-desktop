import type { AgentMessage, ContextAnchor, ContextCategory, ContextEntry, ContextMeasure, ContextTurn, SessionContextSnapshot } from '@shared/types'
import { GOAL_CONTINUE_CUSTOM_TYPE } from '@shared/types'
import { CONTEXT_IMAGE_CHARS, isSteeringPrompt } from '@shared/context-turns'
import { contextSystem } from '@shared/context-system'

interface Entry {
  id?: string
  type: string
  message?: AgentMessage
  firstKeptEntryId?: string
  systemMessage?: AgentMessage
  summary?: string
  targetId?: string
  replacement?: { content: AgentMessage['content'] } | null
  customType?: string
  content?: AgentMessage['content']
}

/** Pi's saved branch includes history that get_messages has already replaced.
 * Keep the newest checkpoint, its retained suffix and subsequent context edits. */
export function savedContextMessages(branch: Entry[]): AgentMessage[] {
  const cut = branch.findLastIndex((entry) => entry.type === 'compaction')
  const checkpoint = branch[cut]
  const selected: Entry[] = []
  if (checkpoint) {
    selected.push(checkpoint)
    const keep = checkpoint.firstKeptEntryId
    const start = keep ? branch.findIndex((entry) => entry.id === keep) : -1
    for (let i = start; i >= 0 && i < cut; i++) {
      const entry = branch[i]!
      if (entry.type !== 'compaction' && entry.message?.role !== 'system') selected.push(entry)
    }
  }
  const entries = selected.concat(branch.slice(cut + 1))
  const edits = new Map<string, Entry['replacement']>()
  for (const entry of entries) {
    if (entry.type === 'context_edit' && entry.targetId) edits.set(entry.targetId, entry.replacement)
  }
  const messages: AgentMessage[] = []
  for (const entry of entries) {
    const replacement = entry.id ? edits.get(entry.id) : undefined
    if (replacement === null) continue
    if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      if (entry.type === 'compaction' && entry.systemMessage) messages.push(entry.systemMessage)
      if (entry.summary) messages.push({
        role: entry.type === 'compaction' ? 'compactionSummary' : 'branchSummary',
        content: '', summary: entry.summary, timestamp: 0
      })
    } else if (entry.type === 'custom_message') {
      messages.push({
        role: 'custom', customType: entry.customType, timestamp: 0,
        content: replacement?.content ?? entry.content ?? ''
      })
    } else if (entry.type === 'message' && entry.message) {
      const message = entry.message
      messages.push(replacement && ['user', 'assistant', 'toolResult', 'custom'].includes(message.role)
        ? { ...message, content: replacement.content }
        : message)
    }
  }
  return messages
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

// Bound both a single expansion and the whole bridge copy. Keep original
// lengths so a long tool result still stands out when only its prefix fits.
const ENTRY_LIMIT = 64 * 1024
const SNAPSHOT_LIMIT = 3 * 1024 * 1024
const DETAIL_LIMIT = 5000

function toolAnchor(id: unknown, timestamp?: number): ContextAnchor | undefined {
  if (typeof id === 'string' && id && id.length <= 512) return { kind: 'tool', toolCallId: id, timestamp }
}

const SECTION_NAMES = new Set(['preamble', 'rules', 'docs', 'addendum', 'project_context', 'skills', 'model', 'cwd'])

/** Only messages that actually have an inspector row may be opened. Keep
 * their ordered visible blocks without private tool details, signatures,
 * redacted blocks or binary data. The preview size limit does not apply here. */
export function contextMessageRecords(snapshot: SessionContextSnapshot, messages: AgentMessage[]) {
  const records = new Map<number, Record<string, unknown>>()
  for (const { messageIndex } of snapshot.entries) {
    if (messageIndex === undefined || records.has(messageIndex)) continue
    const message = messages[messageIndex]
    if (!message || message.excludeFromContext || message.role === 'system') continue
    const record: Record<string, unknown> = { role: message.role }
    if (Array.isArray(message.content)) {
      const blocks: Record<string, unknown>[] = []
      for (const block of message.content) {
        if (block?.type === 'text') blocks.push({ type: 'text', text: block.text })
        if (block?.type === 'thinking' && !block.redacted) blocks.push({ type: 'thinking', thinking: block.thinking })
        if (block?.type === 'image') blocks.push({ type: 'image', mimeType: block.mimeType })
        if (block?.type === 'toolCall') {
          blocks.push({ type: 'toolCall', id: block.id, name: block.name, namespace: block.namespace, arguments: block.arguments })
        }
      }
      record.content = blocks
    } else if (typeof message.content === 'string') {
      record.content = message.content
    }
    for (const field of ['toolCallId', 'toolName', 'isError', 'command', 'output', 'exitCode', 'cancelled',
      'truncated', 'fullOutputPath', 'summary', 'tokensBefore', 'fromId', 'customType', 'display', 'api', 'provider',
      'model', 'thinkingLevel', 'usage', 'stopReason', 'errorMessage', 'timestamp', 'entryId']) {
      if (message[field] !== undefined) record[field] = message[field]
    }
    records.set(messageIndex, record)
  }
  return records
}

export function contextSnapshot(
  messages: AgentMessage[],
  source: SessionContextSnapshot['source'],
  historyPartial = false
): SessionContextSnapshot {
  let partial = historyPartial
  const entries: ContextEntry[] = []
  const measures = new Map<string, ContextMeasure>()
  const names = new Set<string>()
  let messageWeight = 0
  let omitted = 0
  let remaining = SNAPSHOT_LIMIT

  function measure(group: ContextEntry['group'], category: ContextCategory, chars: number, tool?: string, count = 1) {
    if (group === 'messages') messageWeight += category === 'image' ? count * CONTEXT_IMAGE_CHARS : chars
    // Bound the metadata independently of the preview budget, even for a
    // hand-edited session with a different tool name on every line.
    if (tool && !names.has(tool)) {
      if (names.size < 512) names.add(tool)
      else tool = undefined
    }
    const key = category + ':' + (tool ?? '')
    const part = measures.get(key) ?? { group, category, tool, chars: 0, count: 0 }
    part.chars += chars
    part.count += count
    measures.set(key, part)
  }

  function add(group: ContextEntry['group'], category: ContextCategory, name: string, body: string,
    images = 0, chars = body.length, anchor?: ContextAnchor) {
    if (!body && !images) return
    name = name.slice(0, 200)
    const tool = category === 'definition' || category === 'mcpDefinition' || category === 'toolCall' ||
      category === 'toolResult' || category === 'toolError' ? name || undefined : undefined
    if (body) measure(group, category, chars, tool)
    if (images) measure(group, 'image', 0, tool, images)
    if (remaining <= 0 || entries.length >= DETAIL_LIMIT) {
      omitted++
      partial = true
      return
    }
    const text = body.slice(0, Math.min(remaining, ENTRY_LIMIT))
    remaining -= text.length
    entries.push({ group, category, name, text, chars: body.length, images, anchor })
  }

  const { content, sections, tools } = contextSystem(messages)
  add('system', 'system', '', content)
  for (const [key, text] of sections) {
    if (key === 'tools') add('tools', 'toolGuide', key, text)
    else add('system', SECTION_NAMES.has(key) ? key as ContextCategory : 'otherSection', key, text)
  }
  for (const [name, tool] of tools) {
    add('tools', name.startsWith('mcp__') ? 'mcpDefinition' : 'definition', name,
      JSON.stringify(tool, null, 2), 0, JSON.stringify(tool).length)
  }

  // Tool results can arrive out of order. Their ids, not their position or
  // name, identify the original call and its file or command.
  type Call = { turn: number; name: string; target: string }
  const calls = new Map<string, Call>()
  const resultCalls = new Map<number, Call>()
  const turnNumbers = new Uint32Array(messages.length)
  let turnNumber = 0
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (!message || message.excludeFromContext === true) continue
    if ((message.role === 'user' && (!turnNumber || !isSteeringPrompt(messages, i))) ||
      (message.role === 'custom' && message.customType === GOAL_CONTINUE_CUSTOM_TYPE)) turnNumber++
    turnNumbers[i] = turnNumber
    if (message.role === 'toolResult' && message.toolCallId) {
      const call = calls.get(message.toolCallId)
      if (call) resultCalls.set(i, call)
      calls.delete(message.toolCallId)
    }
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type !== 'toolCall' || !block.id) continue
      const args = block.arguments
      const target = [args?.path, args?.file, args?.file_path, args?.command, args?.query, args?.url]
        .find(value => typeof value === 'string' && value)
      calls.set(block.id, { turn: turnNumber, name: string(block.name), target: string(target).slice(0, 160) })
    }
  }

  const byTurn = new Map<number, ContextTurn>()
  const seen = new Map<string, number>()
  let detailed = 0
  // Newest first, so an unusually large conversation keeps its recent work.
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (!message || message.excludeFromContext === true) continue
    const { role, content } = message
    let anchor: ContextAnchor | undefined
    if (role === 'toolResult') {
      anchor = toolAnchor(message.toolCallId, message.timestamp)
    } else if (detailed < DETAIL_LIMIT && (role === 'user' || role === 'assistant' || role === 'bashExecution') &&
      Number.isFinite(message.timestamp)) {
      const key = role + ':' + message.timestamp
      const fromEnd = seen.get(key) ?? 0
      seen.set(key, fromEnd + 1)
      anchor = { kind: role === 'bashExecution' ? 'bash' : role, timestamp: message.timestamp, fromEnd }
    }
    const entryStart = entries.length
    const before = messageWeight
    const omittedBefore = omitted
    const call = resultCalls.get(i)
    let thinking = false
    let prompt = ''
    let category: ContextCategory
    if (role === 'compactionSummary' || role === 'branchSummary') {
      category = role
      add('messages', role, '', string(message.summary))
    } else if (role === 'bashExecution') {
      category = role
      const output = string(message.output)
      const command = string(message.command)
      add('messages', 'bashOutput', '', output, 0, output.length, anchor)
      add('messages', role, '', command, 0, command.length, anchor)
    } else if (role === 'user' || role === 'assistant' || role === 'toolResult' || role === 'custom') {
      const parts: string[] = []
      let firstTool: ContextAnchor | undefined
      let images = 0
      if (typeof content === 'string') parts.push(content)
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'text') parts.push(string(block.text))
          if (block?.type === 'image') images++
          if (block?.type === 'thinking' && !block.redacted && string(block.thinking)) {
            thinking = true
            // Only the length crosses the bridge. Never retain signatures or reasoning text.
            measure('messages', 'thinking', block.thinking.length)
          }
          if (block?.type === 'toolCall') {
            const name = string(block.name)
            const args = block.arguments ?? {}
            const tool = toolAnchor(block.id, message.timestamp)
            firstTool ??= tool
            add('messages', 'toolCall', name, JSON.stringify(args, null, 2), 0,
              name.length + JSON.stringify(args).length, tool)
          }
        }
      }
      category = role === 'toolResult' && message.isError ? 'toolError' : role
      if (role === 'user') prompt = parts[0]?.slice(0, 160) ?? ''
      if (role === 'assistant' && !images && !parts.some(part => part.trim())) anchor = firstTool
      add('messages', category, string(message.toolName ?? call?.name ?? message.customType), parts.join('\n\n'), images,
        parts.reduce((sum, part) => sum + part.length, 0), anchor)
    } else continue

    for (let j = entryStart; j < entries.length; j++) entries[j]!.messageIndex = i
    const weight = messageWeight - before
    if (!weight) continue
    const number = call?.turn ?? turnNumbers[i]!
    // Keep older measurements even when their previews no longer fit.
    const key = turnNumber - number >= DETAIL_LIMIT ? 0 : number
    let turn = byTurn.get(key)
    if (!turn) {
      turn = { number: key, prompt: '', weight: 0, count: 0, messages: [] }
      byTurn.set(key, turn)
    }
    if (role === 'user' && key) turn.prompt = prompt
    if (role === 'custom' && message.customType === GOAL_CONTINUE_CUSTOM_TYPE) turn.goal = true
    turn.weight += weight
    turn.count++
    if (detailed++ < DETAIL_LIMIT) {
      turn.messages.push({
        category, weight, entryStart, entryCount: entries.length - entryStart, anchor,
        name: string(message.toolName ?? call?.name ?? message.customType).slice(0, 200) || undefined,
        target: call?.target || undefined,
        thinking: thinking || undefined,
        incomplete: omitted > omittedBefore || undefined
      })
    } else {
      partial = true
    }
  }
  const turns = [...byTurn.values()].sort((a, b) => b.number - a.number)
  for (const turn of turns) turn.messages.reverse()
  return { source, partial, historyPartial, measures: [...measures.values()], entries, turns }
}
