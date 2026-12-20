import type { ContextAnchor } from '@shared/types'
import { replyStartOf, type Turn } from './turns'

export const CONTEXT_JUMP_EVENT = 'pi:jump-context-message'
export interface ContextJumpRequest {
  sessionKey: string
  anchor: ContextAnchor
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
