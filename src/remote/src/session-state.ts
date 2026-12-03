import type { AgentMessage, ContentBlock, PiEvent } from '@shared/types'
import {
  applyStreamEventBatch,
  itemsFromMessages,
  type AssistantBlock,
  type AssistantItem,
  type ThreadItem
} from '@renderer/lib/thread'
import { normalizePiEvent, type StreamEvent } from '@renderer/lib/stream-events'

export type RemoteSendRequests = Record<string, number>

export interface ConfirmDialogAction {
  label: string
  response: { confirmed: boolean; cancelled?: boolean }
}

const NEGATIVE_CONFIRM_LABEL = /^(?:cancel|deny|reject|no|abort|decline|取消|拒绝|否)$/i

/**
 * Build explicit approve / reject actions for a `confirm` dialog.
 * Never defaults unknown or non-Chinese cancel/deny labels to `confirmed: true`.
 */
export function confirmDialogActions(options?: readonly string[]): ConfirmDialogAction[] {
  const first = options?.[0]?.trim() || '确认'
  const second = options?.[1]?.trim() || '取消'
  const firstIsNegative = NEGATIVE_CONFIRM_LABEL.test(first) && !NEGATIVE_CONFIRM_LABEL.test(second)
  return [
    {
      label: first,
      response: firstIsNegative ? { confirmed: false, cancelled: true } : { confirmed: true }
    },
    {
      label: second,
      response: firstIsNegative ? { confirmed: true } : { confirmed: false, cancelled: true }
    }
  ]
}

export function beginRemoteSendRequest(
  current: RemoteSendRequests,
  key: string,
  requestId: number
): RemoteSendRequests {
  return { ...current, [key]: requestId }
}

export function finishRemoteSendRequest(
  current: RemoteSendRequests,
  key: string,
  requestId: number
): RemoteSendRequests {
  if (current[key] !== requestId) return current
  const next = { ...current }
  delete next[key]
  return next
}

function stableValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableValue(entry)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function messageIdentity(message: AgentMessage): string {
  return stableValue(message)
}

function assistantBlocks(content: AgentMessage['content']): ContentBlock[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content
}

function assistantMatchesSnapshot(item: AssistantItem, message: AgentMessage): boolean {
  if (message.role !== 'assistant' || item.timestamp !== message.timestamp) return false
  const blocks = assistantBlocks(message.content)
  if (item.blocks.length > blocks.length) return false
  return item.blocks.every((block, index) => {
    const snapshot = blocks[index]
    if (block.type === 'text') {
      return snapshot?.type === 'text' && snapshot.text.startsWith(block.text)
    }
    if (block.type === 'thinking') {
      return snapshot?.type === 'thinking' && snapshot.thinking.startsWith(block.text)
    }
    if (block.type === 'image') {
      return snapshot?.type === 'image' && snapshot.data === block.data && snapshot.mimeType === block.mimeType
    }
    return block.type === 'toolCall' && snapshot?.type === 'toolCall'
      && snapshot.id === block.id
      && snapshot.name === block.name
  })
}

/**
 * Whether a row would draw the same as it did before.
 *
 * A snapshot refresh re-projects the conversation, so every item is a new object
 * even when nothing about it changed. The row's key is its id (stable, because the
 * phone projects with an `idBase`) and its props are the item, so an unchanged row
 * should keep the object it had: React then leaves the DOM, the markdown parse and
 * the scroll position alone, and a refresh that changed one message repaints one
 * row.
 */
export function sameRowContent(left: ThreadItem, right: ThreadItem): boolean {
  if (left === right) return true
  if (left.kind !== right.kind) return false
  if (left.kind === 'user' && right.kind === 'user') {
    return (
      left.timestamp === right.timestamp &&
      left.text === right.text &&
      left.images.length === right.images.length &&
      left.images.every(
        (image, index) =>
          image.data === right.images[index]?.data && image.mimeType === right.images[index]?.mimeType
      )
    )
  }
  if (left.kind === 'assistant' && right.kind === 'assistant') {
    return (
      left.timestamp === right.timestamp &&
      left.streaming === right.streaming &&
      left.blocks.length === right.blocks.length &&
      left.blocks.every((block, index) => sameBlock(block, right.blocks[index]))
    )
  }
  if (left.kind === 'tool' && right.kind === 'tool') {
    return (
      left.toolCallId === right.toolCallId &&
      left.toolName === right.toolName &&
      left.status === right.status &&
      left.result === right.result &&
      left.progress === right.progress &&
      left.isError === right.isError &&
      left.durationMs === right.durationMs &&
      sameJson(left.args, right.args) &&
      sameJson(left.details, right.details)
    )
  }
  if (left.kind === 'notice' && right.kind === 'notice') {
    return left.level === right.level && left.text === right.text
  }
  if (left.kind === 'roundBreak' && right.kind === 'roundBreak') {
    return left.timestamp === right.timestamp && left.resumed === right.resumed
  }
  return false
}

/** JSON compare cap: a row whose arguments or details are larger is repainted. */
const MAX_COMPARED_JSON_CHARS = 32 * 1024

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  if (typeof left !== 'object' || typeof right !== 'object') return false
  try {
    const leftText = JSON.stringify(left)
    const rightText = JSON.stringify(right)
    if (leftText === undefined || rightText === undefined) return false
    if (leftText.length > MAX_COMPARED_JSON_CHARS || rightText.length > MAX_COMPARED_JSON_CHARS) {
      return false
    }
    return leftText === rightText
  } catch {
    return false
  }
}

function sameBlock(left: AssistantBlock, right: AssistantBlock | undefined): boolean {
  if (!right || left.type !== right.type) return false
  if (left.type === 'text') return right.type === 'text' && left.text === right.text
  if (left.type === 'thinking') {
    return right.type === 'thinking' && left.text === right.text && left.redacted === right.redacted
  }
  if (left.type === 'image') {
    return right.type === 'image' && left.data === right.data && left.mimeType === right.mimeType
  }
  return (
    right.type === 'toolCall' &&
    left.id === right.id &&
    left.name === right.name &&
    left.argsText === right.argsText &&
    sameJson(left.args, right.args)
  )
}

/**
 * Give every row the object it had, when the row did not change.
 *
 * Ids are the alignment key: the phone projects with an `idBase`, so the same
 * message is the same id across snapshots even when the server's window slides.
 * A reused row keeps its `order`; nothing on the phone sorts by it (`order` is
 * only the counter a later live item continues from).
 */
export function reuseUnchangedItems(
  items: ThreadItem[],
  previousItems: readonly ThreadItem[]
): ThreadItem[] {
  if (previousItems.length === 0 || items.length === 0) return items
  const previousById = new Map<string, ThreadItem>()
  for (const item of previousItems) previousById.set(item.id, item)
  let reused = 0
  const next = items.map((item) => {
    const previous = previousById.get(item.id)
    if (!previous || previous === item) return item
    if (!sameRowContent(previous, item)) return item
    reused += 1
    return previous
  })
  return reused > 0 ? next : items
}

/** Rebuild the disk snapshot, then replay live events buffered while it loaded. */
export function restoreRemoteSessionItems(
  messages: AgentMessage[],
  events: PiEvent[],
  sessionKey: string,
  previousItems: ThreadItem[]
): ThreadItem[] {
  // Named by content: a snapshot re-projects the same messages, and a counter id
  // would make every row look like a different one (React tears the transcript
  // down and the scroll position with it).
  const items = itemsFromMessages(messages, { idBase: `remote-${sessionKey}` })
  const snapshotByTimestamp = new Map<number | undefined, AgentMessage[]>()
  const snapshotIdentities = new Map<AgentMessage, string>()
  for (const message of messages) {
    const bucket = snapshotByTimestamp.get(message.timestamp)
    if (bucket) bucket.push(message)
    else snapshotByTimestamp.set(message.timestamp, [message])
  }
  const matchesSnapshotMessage = (candidate: AgentMessage): boolean => {
    const bucket = snapshotByTimestamp.get(candidate.timestamp)
    if (!bucket) return false
    let candidateId: string | undefined
    for (const existing of bucket) {
      if (existing.role !== candidate.role) continue
      candidateId ??= messageIdentity(candidate)
      let existingId = snapshotIdentities.get(existing)
      if (existingId === undefined) {
        existingId = messageIdentity(existing)
        snapshotIdentities.set(existing, existingId)
      }
      if (existingId === candidateId) return true
    }
    return false
  }
  const representedMessageIds = new Set<string>()
  const normalized: StreamEvent[] = []

  for (const event of events) {
    const streamEvent = normalizePiEvent(event, { sessionKey })
    if (!streamEvent) continue
    normalized.push(streamEvent)
    if (
      streamEvent.type === 'message.completed' &&
      streamEvent.messageId &&
      streamEvent.message &&
      matchesSnapshotMessage(streamEvent.message)
    ) {
      representedMessageIds.add(streamEvent.messageId)
    }
  }

  // A disk snapshot may not include the current partial assistant message.
  // Keep that live tail and its tool calls so later deltas/results have nodes
  // to update, while the timestamp prevents a completed snapshot message from
  // being added a second time.
  const snapshotAssistants = messages.filter((message) => message.role === 'assistant')
  const liveToolIds = new Set<string>()
  const liveAssistants = previousItems.filter(
    (item): item is AssistantItem =>
      item.kind === 'assistant' &&
      item.streaming &&
      !representedMessageIds.has(item.messageId ?? '') &&
      !snapshotAssistants.some((message) => assistantMatchesSnapshot(item, message))
  )
  for (const assistant of liveAssistants) {
    for (const block of assistant.blocks) {
      if (block.type === 'toolCall') liveToolIds.add(block.id)
    }
  }
  // Tool nodes can precede their parent assistant in the event order, so add
  // them after collecting the calls from every preserved assistant.
  const retainedLiveItems = [
    ...liveAssistants,
    ...previousItems.filter((item) => item.kind === 'tool' && liveToolIds.has(item.toolCallId))
  ]
  let nextOrder = items.reduce((maximum, item) => Math.max(maximum, item.order), 0)
  for (const item of retainedLiveItems) {
    items.push({ ...item, order: ++nextOrder })
  }

  // A tool can outlive its assistant message: Pi may have flushed
  // `message_end` while the execution-start/update events were still live-only.
  // Keep that observed running state over a snapshot's proposed tool node.
  const toolIndexByCallId = new Map<string, number>()
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item.kind === 'tool') toolIndexByCallId.set(item.toolCallId, index)
  }
  for (const previous of previousItems) {
    if (previous.kind !== 'tool' || previous.status !== 'running') continue
    const index = toolIndexByCallId.get(previous.toolCallId) ?? -1
    if (index < 0) {
      toolIndexByCallId.set(previous.toolCallId, items.length)
      items.push({ ...previous, order: ++nextOrder })
      continue
    }
    const snapshotTool = items[index]
    if (snapshotTool.kind !== 'tool' || snapshotTool.status !== 'proposed') continue
    items[index] = {
      ...snapshotTool,
      ...previous,
      id: snapshotTool.id,
      order: snapshotTool.order
    }
  }

  const snapshotRoundBreaks = new Map<number, number>()
  for (const item of items) {
    if (item.kind !== 'roundBreak') continue
    snapshotRoundBreaks.set(item.timestamp, (snapshotRoundBreaks.get(item.timestamp) ?? 0) + 1)
  }

  const eventsToReplay: StreamEvent[] = []
  for (const event of normalized) {
    const duplicateMessageLifecycle =
      event.type === 'message.started' ||
      event.type === 'message.block.started' ||
      event.type === 'message.delta' ||
      event.type === 'message.block.completed' ||
      event.type === 'message.completed'
    if (duplicateMessageLifecycle && event.messageId && representedMessageIds.has(event.messageId)) {
      continue
    }
    if (event.type === 'round.continued') {
      const remaining = snapshotRoundBreaks.get(event.timestamp) ?? 0
      if (remaining > 0) {
        snapshotRoundBreaks.set(event.timestamp, remaining - 1)
        continue
      }
    }
    eventsToReplay.push(event)
  }

  // The rows that did not change keep the object they had, so a refresh that
  // changed one message repaints one row instead of the transcript.
  return reuseUnchangedItems(applyStreamEventBatch(items, eventsToReplay), previousItems)
}
