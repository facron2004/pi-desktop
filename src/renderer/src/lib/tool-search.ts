import type { SearchableChunk } from './search'
import type { ToolItem } from './thread'
import { describeTool } from './tools'

interface ToolSearchEntry {
  root?: string
  text: string
  lower?: string
  chunk?: SearchableChunk
}

// Tool patches replace the item. A workspace switch can change the displayed
// path even for an unchanged item, so only reuse the entry for the same root.
const entries = new WeakMap<ToolItem, ToolSearchEntry>()

function entryFor(tool: ToolItem, root?: string): ToolSearchEntry {
  const cached = entries.get(tool)
  if (cached && cached.root === root) return cached
  const label = describeTool(tool.toolName).summary(tool.args ?? {}, root)
  const entry = { root, text: `${tool.toolName} ${label}` }
  entries.set(tool, entry)
  return entry
}

export function toolSearchChunk(tool: ToolItem, turnId: string, root?: string): SearchableChunk {
  const entry = entryFor(tool, root)
  if (entry.chunk?.turnId !== turnId) {
    entry.chunk = { turnId, messageId: tool.id, source: 'Tool', text: entry.text }
  }
  return entry.chunk
}

/** The caller has already trimmed and lowercased the search query. */
export function matchesToolGroup(tools: readonly ToolItem[], query: string, root?: string, multiline = false): boolean {
  if (!query) return false
  if (multiline && query.includes('\n')) {
    return tools.map(tool => entryFor(tool, root).text).join('\n').toLowerCase().includes(query)
  }
  for (const tool of tools) {
    const entry = entryFor(tool, root)
    entry.lower ??= entry.text.toLowerCase()
    if (entry.lower.includes(query)) return true
  }
  return false
}
