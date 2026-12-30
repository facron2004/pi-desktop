/**
 * Where a list was left, for the rest of this app run.
 *
 * Opening a conversation unmounts the list; coming back used to rebuild it at
 * the top with an empty search, so a reader who searched, opened the fourth
 * hit and pressed Back lost both. This is presentation-only memory, keyed by
 * the route it belongs to, and it dies with the tab on purpose — a saved
 * scroll that outlives a relaunch would fight the restored route.
 */
export interface ListMemory {
  query: string
  scrollTop: number
}

const memory = new Map<string, ListMemory>()

export function readListMemory(key: string): ListMemory {
  return memory.get(key) ?? { query: '', scrollTop: 0 }
}

export function rememberList(key: string, value: ListMemory): void {
  memory.set(key, value)
}

export function clearListMemory(): void {
  memory.clear()
}
