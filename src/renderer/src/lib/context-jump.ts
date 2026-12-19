import type { ContextAnchor, InspectorRequest, SessionContextSnapshot } from '@shared/types'
import type { ThreadItem } from './thread'
import { replyStartOf, type Turn } from './turns'

export const CONTEXT_JUMP_EVENT = 'pi:jump-context-message'
export type ContextJumpRequest = NonNullable<InspectorRequest['contextTarget']>

/** Build the same identity as the snapshot from the full projected history,
 * including folded messages and steering prompts. No transcript text is sent. */
export function transcriptAnchor(items: ThreadItem[], id: string): ContextAnchor | undefined {
  const index = items.findLastIndex(item => item.id === id)
  const item = items[index]
  if (!item) return
  if (item.kind === 'tool') {
    if (!item.toolCallId) return
    return { kind: 'tool', toolCallId: item.toolCallId, timestamp: item.finishedAt }
  }
  if (item.kind !== 'user' && item.kind !== 'assistant' && item.kind !== 'bash') return
  if ((item.kind === 'user' && item.pending) || (item.kind === 'bash' && item.excludeFromContext)) return
  let fromEnd = 0
  for (let i = index + 1; i < items.length; i++) {
    const later = items[i]!
    if (later.kind !== item.kind || later.timestamp !== item.timestamp) continue
    if ((later.kind === 'user' && later.pending) || (later.kind === 'bash' && later.excludeFromContext)) continue
    fromEnd++
  }
  return { kind: item.kind, timestamp: item.timestamp, fromEnd }
}

export interface ContextSelection {
  turn: number
  message: number
}

/** A call-only assistant message and the output share the same call ID.
 * Only an actual output may answer a click on the result panel. */
export function contextSelection(snapshot: SessionContextSnapshot, anchor: ContextAnchor): ContextSelection | undefined {
  let match: ContextSelection | undefined
  let ambiguous = false
  for (const turn of snapshot.turns) {
    for (const [index, message] of turn.messages.entries()) {
      const key = message.anchor
      if (!key) continue
      if (anchor.kind === 'tool') {
        if (key.kind !== 'tool' || key.toolCallId !== anchor.toolCallId) continue
        if (message.category !== 'toolResult' && message.category !== 'toolError') continue
      } else {
        if (key.kind !== anchor.kind || key.timestamp !== anchor.timestamp || key.fromEnd !== anchor.fromEnd) continue
      }
      const row = { turn: turn.number, message: turn.count - turn.messages.length + index + 1 }
      if (key.kind !== 'tool' || (anchor.timestamp !== undefined && key.timestamp === anchor.timestamp)) return row
      // A live tool's completion clock and the persisted timestamp may differ.
      if (match) ambiguous = true
      match = row
    }
  }
  return ambiguous ? undefined : match
}

export interface ContextDestination {
  turnId: string
  kind: ContextAnchor['kind']
  key: string
  commentary?: boolean
}

/** Look up the actual projected row. A retained turn number or a snippet is
 * ambiguous after compaction, repeated prompts or parallel tool calls. */
export function contextDestination(turns: Turn[], anchor: ContextAnchor): ContextDestination | undefined {
  if (anchor.kind === 'tool') {
    let match: ContextDestination | undefined
    let ambiguous = false
    for (const turn of turns) {
      for (const tool of turn.tools) {
        if (tool.toolCallId !== anchor.toolCallId) continue
        const row = { turnId: turn.id, kind: anchor.kind, key: tool.id }
        if (anchor.timestamp !== undefined &&
          (tool.timestamp === anchor.timestamp || tool.finishedAt === anchor.timestamp)) return row
        if (match) ambiguous = true
        match = row
      }
    }
    // Live execution timestamps can differ from the persisted result time.
    return ambiguous ? undefined : match
  }
  const { kind, timestamp } = anchor
  let skip = anchor.fromEnd
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!
    const rows = kind === 'assistant' ? turn.assistants : kind === 'bash' ? turn.bash
      : turn.user ? [turn.user, ...turn.steers] : turn.steers
    for (let j = rows.length - 1; j >= 0; j--) {
      const item = rows[j]!
      if (item.timestamp !== timestamp) continue
      if (skip-- > 0) continue
      if (item.kind !== 'assistant') return { turnId: turn.id, kind, key: item.id }
      const index = item.blocks.findIndex(block => block.type === 'image' || (block.type === 'text' && block.text.trim()))
      if (index < 0) return undefined
      // Only commentary needs the process fold. Jumping to the final answer
      // should leave a collapsed execution record alone.
      const start = replyStartOf(turn)
      const commentary = Boolean(start && turn.assistants.slice(j).some(assistant =>
        assistant.blocks.some((block, k) => block === start && (assistant !== item || k > index))
      ))
      return { turnId: turn.id, kind, key: item.id + '-' + index, commentary }
    }
  }
}
