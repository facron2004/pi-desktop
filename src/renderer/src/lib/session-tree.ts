/**
 * The session as Pi stores it: a tree of entries.
 *
 * This module turns the `get_tree` payload into rows a dialog can draw — what
 * each entry is, which ones are on the branch that is open, and where a new
 * branch could start. It is a projection: nothing here is stored.
 */

export type TreeRole = 'user' | 'assistant' | 'bash' | 'tool' | 'summary' | 'meta'

export interface SessionEntry {
  type: string
  id?: string
  parentId?: string | null
  timestamp?: string
  name?: string
  modelId?: string
  provider?: string
  thinkingLevel?: string
  command?: string
  summary?: string
  label?: string
  message?: {
    role?: string
    content?: unknown
    command?: string
    output?: string
    toolName?: string
    summary?: string
    [key: string]: unknown
  }
  [key: string]: unknown
}

export interface SessionTreeNode {
  entry: SessionEntry
  children: SessionTreeNode[]
  label?: string
  labelTimestamp?: string
}

export interface SessionTree {
  roots: SessionTreeNode[]
  leafId: string | null
}

/** One line of the dialog. */
export interface TreeRow {
  id: string
  depth: number
  role: TreeRole
  title: string
  detail?: string
  /** The whole prompt, for a row that can start a branch. */
  prompt?: string
  active: boolean
  leaf: boolean
  hasChildren: boolean
  childrenOpen: boolean
  /** True when this entry is the point where the tree splits. */
  branch: boolean
  label?: string
}

export interface TreeStats {
  entries: number
  forkPoints: number
}

interface SearchRow {
  title: string
  prompt: string
  label: string
  detail: string
}

interface TreeIndex {
  leafId: string | null
  entries: number
  forkPoints: number
  branchIds: Set<string>
  parents: Map<string, string>
  active: Set<string>
  tips: string[]
  allRows: TreeRow[]
  /** Index in `allRows` immediately after this row's descendant subtree. */
  subtreeEnd: number[]
  searchRows: SearchRow[] | null
}

const treeIndexCache = new WeakMap<SessionTree, TreeIndex>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object'
}

function asEntry(value: unknown): SessionEntry | null {
  if (!isRecord(value) || typeof value.type !== 'string') return null
  return value as SessionEntry
}

function asNode(value: unknown): SessionTreeNode | null {
  if (!isRecord(value)) return null
  const entry = asEntry(value.entry)
  if (!entry) return null

  interface StackFrame {
    node: SessionTreeNode
    rawChildren: unknown[]
    nextChildIndex: number
  }

  const rootNode: SessionTreeNode = {
    entry,
    children: [],
    label: typeof value.label === 'string' ? value.label : undefined,
    labelTimestamp: typeof value.labelTimestamp === 'string' ? value.labelTimestamp : undefined
  }

  const stack: StackFrame[] = [
    {
      node: rootNode,
      rawChildren: Array.isArray(value.children) ? value.children : [],
      nextChildIndex: 0
    }
  ]

  while (stack.length > 0) {
    const frame = stack[stack.length - 1]
    if (frame.nextChildIndex < frame.rawChildren.length) {
      const childRaw = frame.rawChildren[frame.nextChildIndex++]
      if (!isRecord(childRaw)) continue
      const childEntry = asEntry(childRaw.entry)
      if (!childEntry) continue

      const childNode: SessionTreeNode = {
        entry: childEntry,
        children: [],
        label: typeof childRaw.label === 'string' ? childRaw.label : undefined,
        labelTimestamp: typeof childRaw.labelTimestamp === 'string' ? childRaw.labelTimestamp : undefined
      }
      frame.node.children.push(childNode)
      stack.push({
        node: childNode,
        rawChildren: Array.isArray(childRaw.children) ? childRaw.children : [],
        nextChildIndex: 0
      })
    } else {
      stack.pop()
    }
  }

  return rootNode
}

/** Turn the `get_tree` response into the shape the dialog uses. */
export function normalizeTree(raw: unknown): SessionTree {
  const data = isRecord(raw) ? raw : {}
  const roots = Array.isArray(data.tree)
    ? data.tree.map(asNode).filter((node): node is SessionTreeNode => node !== null)
    : []
  return { roots, leafId: typeof data.leafId === 'string' ? data.leafId : null }
}

const UNICODE_WS = /\s/

function isWhitespaceCode(code: number, text: string, index: number): boolean {
  if (code <= 0x20) {
    return code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09 || code === 0x0c || code === 0x0b
  }
  if (code < 0xa0) return false
  return UNICODE_WS.test(text[index])
}

/**
 * Collapse whitespace and truncate to `limit` without scanning beyond the
 * first `limit + 1` collapsed characters. Matches `shorten(collapse(text), limit)`
 * character-for-character while staying O(limit) on multi-kilobyte messages.
 */
function shortenBounded(text: string, limit: number): string {
  let out = ''
  let pendingSpace = false
  let truncated = false
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (isWhitespaceCode(code, text, i)) {
      if (out.length > 0) pendingSpace = true
      continue
    }
    if (pendingSpace) {
      if (out.length >= limit) {
        truncated = true
        break
      }
      out += ' '
      pendingSpace = false
    }
    if (out.length >= limit) {
      truncated = true
      break
    }
    out += text[i]
  }
  if (!truncated) return out
  return `${out.slice(0, limit - 1).trimEnd()}…`
}

/**
 * Bounded equivalent of `shorten(textOf(content), limit)` that avoids joining
 * and collapsing multi-kilobyte assistant messages just to display a 150-char title.
 */
function shortenContent(content: unknown, limit: number): string {
  if (typeof content === 'string') return shortenBounded(content, limit)
  if (!Array.isArray(content)) return ''
  let out = ''
  let pendingSpace = false
  let truncated = false
  for (let b = 0; b < content.length; b += 1) {
    const block = content[b]
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string' || block.text.length === 0) {
      continue
    }
    const text = block.text
    if (out.length > 0) pendingSpace = true
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i)
      if (isWhitespaceCode(code, text, i)) {
        if (out.length > 0) pendingSpace = true
        continue
      }
      if (pendingSpace) {
        if (out.length >= limit) {
          truncated = true
          break
        }
        out += ' '
        pendingSpace = false
      }
      if (out.length >= limit) {
        truncated = true
        break
      }
      out += text[i]
    }
    if (truncated) break
  }
  if (!truncated) return out
  return `${out.slice(0, limit - 1).trimEnd()}…`
}

function shortenCollapsed(clean: string, limit: number): string {
  if (clean.length <= limit) return clean
  return `${clean.slice(0, limit - 1).trimEnd()}…`
}

export function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function shorten(text: string, limit: number): string {
  return shortenBounded(text, limit)
}

export function textOf(content: unknown): string {
  if (typeof content === 'string') return collapse(content)
  if (!Array.isArray(content)) return ''
  let joined = ''
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i]
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string' || block.text.length === 0) {
      continue
    }
    joined = joined ? `${joined} ${block.text}` : block.text
  }
  return joined ? collapse(joined) : ''
}

interface Description {
  role: TreeRole
  title: string
  detail?: string
  prompt?: string
}

/** What a row says, or `null` for an entry that is not worth a row. */
export function describeEntry(entry: SessionEntry): Description | null {
  if (entry.type === 'message' && entry.message) {
    const message = entry.message
    if (message.role === 'user') {
      const text = textOf(message.content)
      return { role: 'user', title: text ? shortenCollapsed(text, 150) : 'Prompt', prompt: text }
    }
    if (message.role === 'assistant') {
      const title = shortenContent(message.content, 150)
      return { role: 'assistant', title: title || 'Reasoning' }
    }
    if (message.role === 'toolResult') {
      return {
        role: 'tool',
        title: typeof message.toolName === 'string' ? message.toolName : 'Tool result'
      }
    }
    if (message.role === 'bashExecution') {
      const command = typeof message.command === 'string' ? message.command : ''
      return { role: 'bash', title: command ? shorten(command, 120) : 'Bash' }
    }
    if (message.role === 'compactionSummary') {
      return { role: 'summary', title: 'Context compacted' }
    }
    if (message.role === 'branchSummary') {
      return { role: 'summary', title: 'Branch summary' }
    }
    return null
  }

  if (entry.type === 'session_info') {
    return { role: 'meta', title: entry.name ? `Named “${shorten(entry.name, 80)}”` : 'Session info' }
  }
  if (entry.type === 'model_change') {
    const model = entry.provider && entry.modelId ? `${entry.provider}/${entry.modelId}` : entry.modelId
    return { role: 'meta', title: `Model: ${shorten(String(model ?? 'unknown'), 80)}` }
  }
  if (entry.type === 'thinking_level_change') {
    return { role: 'meta', title: `Reasoning: ${String(entry.thinkingLevel ?? 'unknown')}` }
  }
  if (entry.type === 'label') {
    return { role: 'meta', title: entry.label ? `Label: ${shorten(entry.label, 80)}` : 'Label' }
  }
  if (entry.type === 'compaction') {
    return { role: 'summary', title: 'Compaction' }
  }
  return null
}

/**
 * Single iterative DFS pass that derives every read-only projection of a
 * `SessionTree` (stats, branch ids, parent pointers, active leaf path, branch
 * tips, and flattened rows with O(1) subtree skip offsets).
 */
function buildTreeIndex(tree: SessionTree): TreeIndex {
  let entries = 0
  let forkPoints = 0
  const branchSet = new Set<string>()
  const parents = new Map<string, string>()
  const tips: string[] = []
  const seenTips = new Set<string>()
  const allRows: TreeRow[] = []
  const subtreeEnd: number[] = []

  interface VisitFrame {
    node: SessionTreeNode
    depth: number
    parentId: string | undefined
    lastRowId: string | null
  }

  const stack: VisitFrame[] = []
  const openRows: { rowIndex: number; targetStackLen: number }[] = []

  for (let i = tree.roots.length - 1; i >= 0; i -= 1) {
    stack.push({ node: tree.roots[i], depth: 0, parentId: undefined, lastRowId: null })
  }

  while (stack.length > 0) {
    const frame = stack.pop()!
    const remaining = stack.length
    while (openRows.length > 0 && remaining < openRows[openRows.length - 1].targetStackLen) {
      subtreeEnd[openRows.pop()!.rowIndex] = allRows.length
    }

    const { node, depth, parentId, lastRowId } = frame
    entries += 1
    const childCount = node.children.length
    if (childCount > 1) forkPoints += 1

    const rawId = node.entry.id
    const id = rawId ?? ''
    if (rawId) {
      if (childCount > 0) branchSet.add(rawId)
      if (parentId) parents.set(rawId, parentId)
    }

    const description = describeEntry(node.entry)
    const nextRowId = id && description ? id : lastRowId

    if (description) {
      const rowIndex = allRows.length
      allRows.push({
        id,
        depth,
        role: description.role,
        title: description.title,
        detail: description.detail,
        prompt: description.prompt,
        active: false,
        leaf: tree.leafId !== null && tree.leafId === id,
        hasChildren: childCount > 0,
        childrenOpen: false,
        branch: childCount > 1,
        label: node.label
      })
      subtreeEnd.push(rowIndex + 1)
      openRows.push({ rowIndex, targetStackLen: remaining })
    }

    if (childCount === 0) {
      if (nextRowId && !seenTips.has(nextRowId)) {
        seenTips.add(nextRowId)
        tips.push(nextRowId)
      }
      continue
    }

    const childDepth = description ? depth + 1 : depth
    const nextParentId = rawId ?? parentId
    for (let i = childCount - 1; i >= 0; i -= 1) {
      stack.push({
        node: node.children[i],
        depth: childDepth,
        parentId: nextParentId,
        lastRowId: nextRowId
      })
    }
  }

  while (openRows.length > 0) {
    subtreeEnd[openRows.pop()!.rowIndex] = allRows.length
  }

  const active = new Set<string>()
  let cursor = tree.leafId
  while (cursor && !active.has(cursor)) {
    active.add(cursor)
    cursor = parents.get(cursor) ?? null
  }

  if (active.size > 0) {
    for (let i = 0; i < allRows.length; i += 1) {
      if (active.has(allRows[i].id)) allRows[i].active = true
    }
  }

  return {
    leafId: tree.leafId,
    entries,
    forkPoints,
    branchIds: branchSet,
    parents,
    active,
    tips,
    allRows,
    subtreeEnd,
    searchRows: null
  }
}

function indexFor(tree: SessionTree): TreeIndex {
  const cached = treeIndexCache.get(tree)
  if (cached && cached.leafId === tree.leafId) return cached
  const built = buildTreeIndex(tree)
  treeIndexCache.set(tree, built)
  return built
}

function searchRowsFor(index: TreeIndex): SearchRow[] {
  if (index.searchRows) return index.searchRows
  const rows = index.allRows
  const built = new Array<SearchRow>(rows.length)
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    built[i] = {
      title: row.title.toLowerCase(),
      prompt: row.prompt ? row.prompt.toLowerCase() : '',
      label: row.label ? row.label.toLowerCase() : '',
      detail: row.detail ? row.detail.toLowerCase() : ''
    }
  }
  index.searchRows = built
  return built
}

/** Every entry id on the path from the open leaf back to the root. */
export function pathToLeaf(tree: SessionTree): Set<string> {
  return new Set(indexFor(tree).active)
}

/** Count the entries and the places where more than one branch continues. */
export function treeStats(tree: SessionTree): TreeStats {
  const index = indexFor(tree)
  return { entries: index.entries, forkPoints: index.forkPoints }
}

/** Ids of every node that has children, so the tree can start fully open. */
export function branchIds(tree: SessionTree): Set<string> {
  return new Set(indexFor(tree).branchIds)
}

/**
 * Flatten the tree into rows, in the order the tree is read.
 *
 * Metadata entries get no row of their own, but their children keep the depth
 * they would have had, so a model switch between two prompts does not leave a
 * visual hole.
 */
export function flattenTree(tree: SessionTree, expanded: ReadonlySet<string>): TreeRow[] {
  const { allRows, subtreeEnd } = indexFor(tree)
  const rows: TreeRow[] = []
  let sawLeaf = false
  let lastActiveRowIndex = -1

  for (let i = 0; i < allRows.length; ) {
    const row = allRows[i]
    const childrenOpen = expanded.has(row.id)
    if (row.leaf) sawLeaf = true
    if (row.active) lastActiveRowIndex = rows.length
    rows.push({ ...row, childrenOpen })
    if (row.hasChildren && !childrenOpen) {
      i = subtreeEnd[i]
    } else {
      i += 1
    }
  }

  // The leaf itself can be a bookkeeping entry (a model or reasoning switch)
  // that has no row of its own; the last row on the active path is then the
  // tip the reader can see.
  if (tree.leafId && !sawLeaf && lastActiveRowIndex >= 0) {
    rows[lastActiveRowIndex] = { ...rows[lastActiveRowIndex], leaf: true }
  }
  return rows
}

/** The ids from a root down to `id`, the entry itself included. */
export function pathToEntry(tree: SessionTree, id: string): string[] {
  const parents = indexFor(tree).parents
  const path: string[] = []
  let cursor: string | undefined = id
  while (cursor) {
    path.push(cursor)
    cursor = parents.get(cursor)
  }
  return path.reverse()
}

/**
 * The deepest visible row of every branch, in the order the tree is read.
 *
 * A branch ends at a node without children. When that node is a bookkeeping
 * entry with no row of its own, the tip is the closest row above it — the same
 * fallback the open leaf gets.
 */
export function branchTips(tree: SessionTree): string[] {
  return indexFor(tree).tips.slice()
}

function searchRowMatches(row: SearchRow, needle: string): boolean {
  return (
    row.title.includes(needle) ||
    (row.prompt !== '' && row.prompt.includes(needle)) ||
    (row.label !== '' && row.label.includes(needle)) ||
    (row.detail !== '' && row.detail.includes(needle))
  )
}

export interface TreeView {
  rows: TreeRow[]
  /** False when a filter matched nothing at all. */
  matched: boolean
}

/**
 * The rows a filter leaves on screen.
 *
 * A row stays when it matches, and so do its ancestors — they are the only way
 * to reach it. The branches on those paths are opened for as long as the filter
 * is on; the reader's folds themselves are never changed.
 */
export function filterTree(
  tree: SessionTree,
  expanded: ReadonlySet<string>,
  query: string
): TreeView {
  const needle = query.trim().toLowerCase()
  if (!needle) return { rows: flattenTree(tree, expanded), matched: true }

  const index = indexFor(tree)
  const { allRows, subtreeEnd, parents } = index
  const searchRows = searchRowsFor(index)

  // Every row is tested, including the ones a fold hides: a match has to be
  // able to open its own path.
  const matched = new Set<string>()
  for (let i = 0; i < searchRows.length; i += 1) {
    if (searchRowMatches(searchRows[i], needle)) matched.add(allRows[i].id)
  }
  if (matched.size === 0) return { rows: [], matched: false }

  const visible = new Set(matched)
  const openIds = new Set<string>()
  for (const id of matched) {
    let cursor = parents.get(id)
    // A previously opened ancestor already has its entire path open.
    while (cursor && !openIds.has(cursor)) {
      visible.add(cursor)
      openIds.add(cursor)
      cursor = parents.get(cursor)
    }
  }

  // Only the paths of the matches are open on top of the reader's folds.
  const rows: TreeRow[] = []
  let sawLeaf = false
  let lastActiveAllIdx = -1
  let lastActiveOutIdx = -1

  for (let i = 0; i < allRows.length; ) {
    const row = allRows[i]
    const childrenOpen = openIds.has(row.id) || expanded.has(row.id)
    if (row.leaf) sawLeaf = true
    const isVisible = visible.has(row.id)
    if (row.active) {
      lastActiveAllIdx = i
      lastActiveOutIdx = isVisible ? rows.length : -1
    }
    if (isVisible) {
      rows.push({ ...row, childrenOpen })
    }
    if (row.hasChildren && !childrenOpen) {
      i = subtreeEnd[i]
    } else {
      i += 1
    }
  }

  if (tree.leafId && !sawLeaf && lastActiveAllIdx >= 0 && lastActiveOutIdx >= 0) {
    rows[lastActiveOutIdx] = { ...rows[lastActiveOutIdx], leaf: true }
  }

  // A matching branch can have every child filtered out. Its chevron then
  // reads as open although nothing is below it, so it says closed instead.
  for (let indexPos = 0; indexPos < rows.length; indexPos += 1) {
    const row = rows[indexPos]
    if (!row.hasChildren) continue
    const next = rows[indexPos + 1]
    const openBelow = Boolean(next && next.depth > row.depth)
    if (row.childrenOpen !== openBelow) rows[indexPos] = { ...row, childrenOpen: openBelow }
  }
  return { rows, matched: true }
}
