import { changedThreadItemsFrom, type AssistantItem, type ThreadItem, type ToolItem } from './thread'

export interface PlanEntry {
  text: string
  done: boolean
  /** A step the agent is working on right now. */
  active?: boolean
}

export interface Plan {
  entries: PlanEntry[]
  done: number
  total: number
  sourceId: string
  source: 'todo' | 'markdown'
}

/**
 * A checklist line, as markdown writes it: up to three spaces of indentation,
 * a bullet (`-`, `*`, `+`) or a numbered marker (`1.` / `1)`), a checkbox —
 * `[ ]` open, `[x]` / `[X]` done — and the step itself.
 *
 * Anything deeper is a nested list or an indented code block, and either way
 * not a step of the plan, so it does not match.
 */
const CHECKLIST_LINE = /^ {0,3}(?:[-*+]|\d{1,3}[.)])[ \t]+\[([ xX])\][ \t]+(\S.*?)[ \t]*$/

/** A single checkbox is a sentence with a box in it, not a plan. */
const MIN_ENTRIES = 2

/** A fence opens and closes a code block, where a checklist is an example. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/

const EMPTY_ENTRIES: PlanEntry[] = []

function hasCheckboxCandidate(text: string): boolean {
  return text.includes('[ ]') || text.includes('[x]') || text.includes('[X]')
}

function assistantHasCheckboxCandidate(item: AssistantItem): boolean {
  for (const block of item.blocks) {
    if (block.type === 'text' && hasCheckboxCandidate(block.text)) return true
  }
  return false
}

function assistantText(item: AssistantItem): string {
  let single: string | undefined
  let parts: string[] | undefined
  for (const block of item.blocks) {
    if (block.type !== 'text') continue
    if (single === undefined) {
      single = block.text
    } else {
      if (!parts) parts = [single]
      parts.push(block.text)
    }
  }
  if (parts) return parts.join('\n')
  return single ?? ''
}

/**
 * The step as it is shown, without the inline markdown an agent wraps around
 * it. Only the unambiguous marks are dropped — a backticked path, a bolded
 * verb and a link all read as their own text. Underscores are left alone,
 * because `__init__` is a name and not emphasis.
 */
function stepText(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)\s]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .trim()
}

function parseChecklistLines(
  chunk: string,
  startFence: string | null,
  outEntries: PlanEntry[]
): string | null {
  let fence = startFence
  for (const rawLine of chunk.split(/\r?\n/)) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const open = FENCE.exec(line)
    if (open) {
      // A checklist inside a fence is an example of one, not the plan itself.
      if (!fence) fence = open[1][0]
      else if (open[1][0] === fence) fence = null
      continue
    }
    if (fence) continue
    if (!hasCheckboxCandidate(line)) continue
    const match = CHECKLIST_LINE.exec(line)
    if (!match) continue
    const text = stepText(match[2])
    if (!text) continue
    outEntries.push({ text, done: match[1] !== ' ' })
  }
  return fence
}

function parseTailChecklistLine(rawLine: string, fence: string | null): PlanEntry | null {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
  if (fence || !hasCheckboxCandidate(line)) return null
  const match = CHECKLIST_LINE.exec(line)
  if (!match) return null
  const text = stepText(match[2])
  if (!text) return null
  return { text, done: match[1] !== ' ' }
}

function sameEntry(left: PlanEntry | null, right: PlanEntry | null): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return left.text === right.text && left.done === right.done && left.active === right.active
}

/** Every checklist entry in a piece of markdown, in the order it is written. */
export function parseChecklist(markdown: string): PlanEntry[] {
  if (!hasCheckboxCandidate(markdown)) return EMPTY_ENTRIES
  const entries: PlanEntry[] = []
  parseChecklistLines(markdown, null, entries)
  return entries
}

/**
 * The plan the agent is working through: the checklist of the most recent
 * assistant message that carries one.
 *
 * This is a projection of the thread and not a piece of state — a conversation
 * switch, a branch or a compaction shows the plan of whatever is on screen,
 * and nothing has to keep two copies of it in step.
 *
 * Both the plan strip and the task rail ask for the same plan in the same
 * render; caching one `items` snapshot keeps the second scan free while the
 * first still follows a live answer.
 */
let cachedItems: ThreadItem[] | null = null
let cachedPlan: Plan | null = null
let cachedTodoPlan: Plan | null = null
let cachedPrefixMarkdownPlan: Plan | null | undefined = undefined
let cachedToolsRevision: number | undefined = undefined

/**
 * Checklist entries per assistant message.
 *
 * The backward walk has to look at every answer until it finds one that
 * carries a plan, and a conversation without checklists makes it look at all
 * of them on every streamed frame. Items are immutable, so one answer's
 * entries are computed once and reused; streaming answers advance incrementally
 * line-by-line so long responses stay O(delta) instead of O(L^2).
 */
const entriesCache = new WeakMap<AssistantItem, PlanEntry[]>()
const planObjectCache = new WeakMap<AssistantItem | ToolItem, Plan>()

interface StreamingParseState {
  /** Index immediately after the last newline already folded into `prefixEntries`. */
  parsedLen: number
  /** Full text length seen on the previous streaming frame. */
  prevLen: number
  /** O(1) prefix anchor (first 32 chars) to detect non-append replacements. */
  headAnchor: string
  /** O(1) boundary anchor (32 chars before `parsedLen`) to verify append continuity. */
  boundaryAnchor: string
  prefixEntries: PlanEntry[]
  prefixFence: string | null
  tailEntry: PlanEntry | null
  entries: PlanEntry[]
}

const STREAMING_CACHE_LIMIT = 8
const streamingParseCache = new Map<string, StreamingParseState>()

function streamingPlanEntries(item: AssistantItem): PlanEntry[] {
  const cachedByRef = entriesCache.get(item)
  if (cachedByRef) return cachedByRef

  const text = assistantText(item)
  if (!text) {
    entriesCache.set(item, EMPTY_ENTRIES)
    return EMPTY_ENTRIES
  }

  const prev = streamingParseCache.get(item.id)
  const canContinue = Boolean(
    prev &&
      text.length >= prev.prevLen &&
      text.startsWith(prev.headAnchor) &&
      (prev.parsedLen === 0 ||
        text.slice(prev.parsedLen - prev.boundaryAnchor.length, prev.parsedLen) === prev.boundaryAnchor)
  )

  let parsedLen = 0
  let prefixEntries: PlanEntry[] = []
  let prefixFence: string | null = null
  let prevTailEntry: PlanEntry | null = null
  let prevEntries: PlanEntry[] = EMPTY_ENTRIES

  if (canContinue && prev) {
    parsedLen = prev.parsedLen
    prefixEntries = prev.prefixEntries
    prefixFence = prev.prefixFence
    prevTailEntry = prev.tailEntry
    prevEntries = prev.entries
  }

  const delta = parsedLen > 0 ? text.slice(parsedLen) : text
  const lastNewline = delta.lastIndexOf('\n')

  let nextPrefixEntries = prefixEntries
  let nextFence = prefixFence
  let nextParsedLen = parsedLen
  let tailSlice = delta
  let prefixChanged = !canContinue

  if (lastNewline >= 0) {
    const completedEnd =
      lastNewline > 0 && delta.charCodeAt(lastNewline - 1) === 13 ? lastNewline - 1 : lastNewline
    const completedChunk = delta.slice(0, completedEnd)
    const added: PlanEntry[] = []
    nextFence = parseChecklistLines(completedChunk, prefixFence, added)
    if (added.length > 0) {
      nextPrefixEntries = prefixEntries.length > 0 ? [...prefixEntries, ...added] : added
      prefixChanged = true
    }
    nextParsedLen = parsedLen + lastNewline + 1
    tailSlice = delta.slice(lastNewline + 1)
  }

  const nextTailEntry = parseTailChecklistLine(tailSlice, nextFence)
  const entries =
    !prefixChanged && sameEntry(prevTailEntry, nextTailEntry)
      ? prevEntries
      : nextTailEntry
        ? [...nextPrefixEntries, nextTailEntry]
        : nextPrefixEntries.length > 0
          ? nextPrefixEntries
          : EMPTY_ENTRIES

  const nextState: StreamingParseState = {
    parsedLen: nextParsedLen,
    prevLen: text.length,
    headAnchor: text.slice(0, 32),
    boundaryAnchor: nextParsedLen > 0 ? text.slice(Math.max(0, nextParsedLen - 32), nextParsedLen) : '',
    prefixEntries: nextPrefixEntries,
    prefixFence: nextFence,
    tailEntry: nextTailEntry,
    entries
  }

  if (streamingParseCache.has(item.id)) streamingParseCache.delete(item.id)
  streamingParseCache.set(item.id, nextState)
  if (streamingParseCache.size > STREAMING_CACHE_LIMIT) {
    const oldest = streamingParseCache.keys().next().value
    if (oldest !== undefined) streamingParseCache.delete(oldest)
  }

  entriesCache.set(item, entries)
  return entries
}

function planEntries(item: AssistantItem): PlanEntry[] {
  if (item.streaming) return streamingPlanEntries(item)
  const cached = entriesCache.get(item)
  if (cached) return cached
  streamingParseCache.delete(item.id)
  const entries = assistantHasCheckboxCandidate(item)
    ? parseChecklist(assistantText(item))
    : EMPTY_ENTRIES
  entriesCache.set(item, entries)
  return entries
}

function markdownPlanFor(item: AssistantItem, entries: PlanEntry[]): Plan {
  let nextPlan = planObjectCache.get(item)
  if (!nextPlan) {
    nextPlan = {
      entries,
      done: entries.filter((entry) => entry.done).length,
      total: entries.length,
      sourceId: item.id,
      source: 'markdown'
    }
    planObjectCache.set(item, nextPlan)
  }
  return nextPlan
}

function samePlan(left: Plan | null, right: Plan | null): boolean {
  if (left === right) return true
  if (!left || !right) return false
  if (left.sourceId !== right.sourceId || left.source !== right.source || left.done !== right.done || left.total !== right.total) {
    return false
  }
  if (left.entries === right.entries) return true
  if (left.entries.length !== right.entries.length) return false
  for (let index = 0; index < left.entries.length; index += 1) {
    const a = left.entries[index]
    const b = right.entries[index]
    if (a.text !== b.text || a.done !== b.done || a.active !== b.active) return false
  }
  return true
}

const todoCache = new WeakMap<ToolItem, PlanEntry[] | null>()

/** The list carried by one `desktop_todo` call, in the order it was sent. */
function todoEntries(item: ToolItem): PlanEntry[] | null {
  if (todoCache.has(item)) return todoCache.get(item) ?? null
  const raw = item.args?.items
  let entries: PlanEntry[] | null = null
  if (Array.isArray(raw)) {
    const list: PlanEntry[] = []
    for (const value of raw) {
      if (!value || typeof value !== 'object') continue
      const record = value as { text?: unknown; status?: unknown }
      if (typeof record.text !== 'string') continue
      const text = stepText(record.text)
      if (!text) continue
      list.push({
        text,
        done: record.status === 'completed',
        active: record.status === 'in_progress'
      })
    }
    if (list.length) entries = list
  }
  todoCache.set(item, entries)
  return entries
}

/**
 * The newest checklist the agent maintained with the todo tool.
 *
 * A final reply in the same turn can confirm steps the agent forgot to sync
 * to the tool, provided it explicitly checks off items in the same list.
 */
function todoPlan(items: ThreadItem[]): Plan | null {
  let lastAssistant: AssistantItem | undefined
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item.kind === 'user') lastAssistant = undefined
    if (item.kind === 'assistant') lastAssistant ??= item
    if (item.kind !== 'tool' || item.toolName !== 'desktop_todo') continue
    // A replayed `proposed` call never ran. Its arguments are only a request,
    // so using them here could show progress the tool never recorded.
    if (item.status === 'proposed' || item.status === 'error' || item.status === 'aborted') continue
    const entries = todoEntries(item)
    if (!entries) continue
    // Pi announces the start before it validates a call. Preview a new plan
    // immediately, but keep prior progress until a checkmark is accepted.
    if (item.status === 'running' && entries.some(entry => entry.done)) continue
    let plan = planObjectCache.get(item)
    if (!plan) {
      plan = {
        entries,
        done: entries.filter((entry) => entry.done).length,
        total: entries.length,
        sourceId: item.id,
        source: 'todo'
      }
      planObjectCache.set(item, plan)
    }
    if (item.status !== 'ok' || plan.done === plan.total || lastAssistant?.stopReason !== 'stop' || lastAssistant.streaming) {
      return plan
    }
    const final = planEntries(lastAssistant)
    if (final.length !== entries.length || final.some((entry, i) => entry.text !== entries[i].text)) {
      return plan
    }
    let done = plan.done
    const confirmed = entries.map((entry, i) => {
      if (entry.done || !final[i].done) return entry
      done += 1
      return { ...entry, done: true, active: false }
    })
    return done === plan.done ? plan : { ...plan, done, entries: confirmed }
  }
  return null
}

function scanMarkdownPlan(items: ThreadItem[], fromIndex: number): Plan | null {
  for (let index = fromIndex; index >= 0; index -= 1) {
    const item = items[index]
    if (item.kind !== 'assistant') continue
    const entries = planEntries(item)
    // The answer after a plan is prose, not a second plan; keep looking back
    // until a message actually carries one.
    if (entries.length < MIN_ENTRIES) continue
    return markdownPlanFor(item, entries)
  }
  return null
}

export function extractPlan(items: ThreadItem[], toolsRevision?: number): Plan | null {
  if (cachedItems === items) return cachedPlan

  // Fast path for 60fps streaming deltas: when only the trailing assistant item
  // changed in place, no tool changed so we skip rescanning the full transcript.
  const tailIndex = items.length - 1
  if (cachedItems !== null && cachedItems.length === items.length && tailIndex >= 0) {
    const prevTail = cachedItems[tailIndex]
    const nextTail = items[tailIndex]
    const firstChanged = changedThreadItemsFrom(items, cachedItems)
    // A child or shell can report progress on every frame. Only prompts,
    // assistant messages and desktop_todo calls can affect either checklist.
    if (firstChanged !== undefined) {
      let index = firstChanged
      for (; index <= tailIndex; index++) {
        const before = cachedItems[index]
        const after = items[index]
        if (before === after) continue
        if (before.kind !== 'tool' || after.kind !== 'tool' ||
            before.toolName === 'desktop_todo' || after.toolName === 'desktop_todo') break
      }
      if (index > tailIndex) {
        cachedItems = items
        cachedToolsRevision = toolsRevision
        return cachedPlan
      }
    }
    const onlyTailAssistantChanged =
      prevTail?.kind === 'assistant' &&
      nextTail?.kind === 'assistant' &&
      prevTail.id === nextTail.id &&
      (firstChanged === tailIndex ||
        (firstChanged === undefined &&
          toolsRevision !== undefined &&
          toolsRevision === cachedToolsRevision &&
          (tailIndex === 0 || (items[0] === cachedItems[0] && items[tailIndex - 1] === cachedItems[tailIndex - 1]))))

    if (onlyTailAssistantChanged) {
      if (cachedTodoPlan !== null) {
        if (nextTail.streaming || nextTail.stopReason !== 'stop' || cachedTodoPlan.done === cachedTodoPlan.total) {
          cachedItems = items
          cachedToolsRevision = toolsRevision
          return cachedPlan
        }
      } else {
        const entries = planEntries(nextTail)
        let nextPlan: Plan | null
        if (entries.length >= MIN_ENTRIES) {
          nextPlan = markdownPlanFor(nextTail, entries)
        } else {
          if (cachedPrefixMarkdownPlan === undefined) {
            cachedPrefixMarkdownPlan = scanMarkdownPlan(items, tailIndex - 1)
          }
          nextPlan = cachedPrefixMarkdownPlan
        }
        const resolved = samePlan(cachedPlan, nextPlan) ? cachedPlan : nextPlan
        cachedItems = items
        cachedPlan = resolved
        cachedToolsRevision = toolsRevision
        return resolved
      }
    }
  }

  // A todo list is the explicit plan; markdown checklists are the fallback
  // for conversations whose agent never called the tool.
  const todo = todoPlan(items)
  cachedTodoPlan = todo
  if (todo) {
    cachedPrefixMarkdownPlan = undefined
    const resolved = samePlan(cachedPlan, todo) ? cachedPlan : todo
    cachedItems = items
    cachedPlan = resolved
    cachedToolsRevision = toolsRevision
    return resolved
  }

  let plan: Plan | null
  let prefixPlan: Plan | null | undefined
  if (tailIndex >= 0 && items[tailIndex].kind === 'assistant') {
    const tailEntries = planEntries(items[tailIndex] as AssistantItem)
    if (tailEntries.length >= MIN_ENTRIES) {
      plan = markdownPlanFor(items[tailIndex] as AssistantItem, tailEntries)
      prefixPlan = undefined
    } else {
      prefixPlan = scanMarkdownPlan(items, tailIndex - 1)
      plan = prefixPlan
    }
  } else {
    plan = scanMarkdownPlan(items, tailIndex)
    prefixPlan = plan
  }

  const resolved = samePlan(cachedPlan, plan) ? cachedPlan : plan
  cachedItems = items
  cachedPlan = resolved
  cachedPrefixMarkdownPlan = prefixPlan
  cachedToolsRevision = toolsRevision
  return resolved
}
