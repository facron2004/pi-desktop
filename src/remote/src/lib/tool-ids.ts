/**
 * The tool-call ids of a transcript, as a value a row can be memoized on.
 *
 * Every row of the phone transcript takes the set of tool-call ids as a prop: a
 * tool call that got a result row must not also draw as a chip in the answer
 * above. That set used to be rebuilt whenever `items` changed — and `items`
 * changes on every animation frame while a turn streams — so every row received a
 * new prop and re-rendered on every frame of every answer.
 *
 * The key makes the prop's identity follow what the set means: it changes when a
 * tool call appears or disappears, and not when a text block grows. The rows then
 * memoize as they were written to, and a streaming answer re-renders one row.
 */
import type { ThreadItem } from '@renderer/lib/thread'

const SEPARATOR = '\u0000'

export function toolIdKey(items: readonly ThreadItem[]): string {
  let key = ''
  for (const item of items) {
    if (item.kind !== 'tool' || !item.toolCallId) continue
    key = key ? `${key}${SEPARATOR}${item.toolCallId}` : item.toolCallId
  }
  return key
}

export function toolIdSet(key: string): Set<string> {
  return new Set(key ? key.split(SEPARATOR) : [])
}
