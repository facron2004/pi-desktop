import type { AgentMessage } from './types'

// Pi delivers a steering prompt between a tool result and the next response.
// The replayed transcript and the inspector see the same message sequence.
export function isSteeringPrompt(messages: readonly AgentMessage[], index: number) {
  return messages[index - 1]?.role === 'toolResult'
}

/** Same relative image weight as Pi's compaction estimator. */
export const CONTEXT_IMAGE_CHARS = 4800
