/**
 * Keeping a re-projected transcript's rows, so React does not rebuild them.
 *
 * A transcript is projected again whenever its source is re-parsed rather than
 * appended to: a reopened conversation's snapshot refresh, and a running
 * subagent's task, whose `messages` array is rebuilt on every child update. The
 * projection names every row by its content (`idBase`), so an unchanged row has
 * the same id — and this module gives it back the same object, which is also
 * what lets `buildTurns` reuse the turn it belongs to.
 *
 * The rule lives here rather than in the phone or the subagent stage, because
 * both transcripts need it and one implementation of "did this row change" is
 * what keeps them from drifting apart.
 */
import type { AgentMessage } from '@shared/types'
import { itemsFromMessages, type AssistantBlock, type ThreadItem } from './thread'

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
 * Whether a row would draw the same as it did before.
 *
 * A projection that runs again over an appended list (a reopened session's
 * refresh, a live subagent's re-parsed `messages`) makes every item a new object
 * even when nothing about it changed. The row's key is its id (stable, because a
 * re-projectable transcript is projected with an `idBase`) and its props are the
 * item, so an unchanged row should keep the object it had: React then leaves the
 * DOM, the markdown parse and the scroll position alone, and an update that
 * changed one message repaints one row.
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

/**
 * Give every row the object it had, when the row did not change.
 *
 * Ids are the alignment key: a transcript projected with an `idBase` names the
 * same message the same way across projections, even when the source list was
 * re-parsed. A reused row keeps its `order`, which is the position the new
 * projection would have given it anyway — a re-projectable projection counts
 * positions locally instead of from a counter.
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
    // A snapshot window that slid keeps the same ids in new positions: a reused
    // row must still stand where the new projection puts it (`order` is what
    // `buildTurns` uses to place an orphan tool under the turn it belongs to).
    if (previous.order !== item.order) return item
    if (!sameRowContent(previous, item)) return item
    reused += 1
    return previous
  })
  return reused > 0 ? next : items
}

/**
 * Reuse the rows of a projected transcript that did not change.
 *
 * A live child is re-projected for every update because the task carries a
 * freshly parsed `messages` array, so without this every row is a new object and
 * `buildTurns` rebuilds every turn — an O(n²) render over a child run. The ids
 * are content-named (`idBase`), which is what makes the alignment possible.
 */
export function projectReusableItems(
  messages: AgentMessage[],
  previousItems: readonly ThreadItem[],
  idBase: string
): ThreadItem[] {
  return reuseUnchangedItems(itemsFromMessages(messages, { idBase }), previousItems)
}
