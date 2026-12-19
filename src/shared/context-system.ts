import type { AgentMessage } from './types'

/** Each system record can append text, patch named sections and change tools. */
export function contextSystem(messages: readonly AgentMessage[]) {
  const sections = new Map<string, string>()
  const tools = new Map<string, unknown>()
  const content: string[] = []
  let hasSystemMessage = false
  let hasToolData = false
  for (const message of messages) {
    if (message?.role !== 'system') continue
    hasSystemMessage = true
    if (typeof message.content === 'string') {
      if (message.content) content.push(message.content)
    } else if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type === 'text' && typeof block.text === 'string') content.push(block.text)
      }
    }
    for (const [key, value] of Object.entries(message.sections ?? {})) {
      if (key === 'tools') hasToolData = true
      if (value === null) sections.delete(key)
      else if (typeof value === 'string') sections.set(key, value)
    }
    if (Array.isArray(message.toolsRemoved)) {
      for (const tool of message.toolsRemoved) {
        if (typeof tool?.name === 'string') tools.delete(tool.name)
      }
    }
    if (Array.isArray(message.toolsAdded)) {
      hasToolData = true
      for (const tool of message.toolsAdded) {
        if (typeof tool?.name === 'string' && tool.name) tools.set(tool.name, tool)
      }
    }
  }
  return { sections, tools, content: content.join('\n\n'), hasSystemMessage, hasToolData }
}
