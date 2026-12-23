/**
 * Which pull request a conversation created, kept across restarts.
 *
 * A pull request belongs to a branch, and every conversation in that folder
 * shares the branch — so the branch's pull request is not by itself evidence
 * that *this* conversation made it. The row that made it is the one whose run
 * called `gh pr create`, and that is what this index records: one entry per
 * conversation, naming the pull requests it opened and the page each create
 * printed.
 *
 * The page matters because a run can open a pull request in another repository
 * than the folder it runs in (an agent `cd`s into a sibling checkout); the
 * row then reads that page itself instead of asking its own folder's branch.
 *
 * The value is the smallest thing that answers the row's question, so the
 * storage stays a few bytes per conversation and never grows with history:
 * the entry is dropped when the conversation itself is deleted, and a
 * conversation's own later creation simply replaces its earlier one.
 */
export const CREATED_PULL_REQUESTS_STORAGE_KEY = 'pi-desktop.created-pull-requests.v1'

const MAX_ENTRIES = 500
const MAX_KEY_CHARS = 4096
const MAX_URL_CHARS = 2048

type CreatedStorage = Pick<Storage, 'getItem' | 'setItem'>

/** One pull request a conversation opened, as its own page names it. */
export interface CreatedPullRequest {
  number: number
  /** The pull request's page, when the create's output carried one. */
  url?: string
}

function browserStorage(): CreatedStorage | undefined {
  return typeof localStorage === 'undefined' ? undefined : localStorage
}

/** One stored entry: the current object, or a number written before pages. */
function createdEntryOf(value: unknown): CreatedPullRequest | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? { number: value } : undefined
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const data = value as Record<string, unknown>
  const number = typeof data.number === 'number' ? data.number : NaN
  if (!Number.isInteger(number) || number <= 0) return undefined
  const url = typeof data.url === 'string' ? data.url.trim() : ''
  return url && url.length <= MAX_URL_CHARS && /^https?:\/\//i.test(url)
    ? { number, url }
    : { number }
}

/** The conversation's created pull requests, oldest first. */
export function loadCreatedPullRequests(
  storage = browserStorage()
): Record<string, CreatedPullRequest[]> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(CREATED_PULL_REQUESTS_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const entries: [string, CreatedPullRequest[]][] = []
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key || key.length > MAX_KEY_CHARS) continue
      if (!Array.isArray(value)) continue
      const found: CreatedPullRequest[] = []
      const seen = new Set<number>()
      for (const item of value) {
        const created = createdEntryOf(item)
        if (!created || seen.has(created.number)) continue
        seen.add(created.number)
        found.push(created)
      }
      if (found.length > 0) entries.push([key, found])
    }
    return Object.fromEntries(entries.slice(-MAX_ENTRIES))
  } catch {
    return {}
  }
}

export function saveCreatedPullRequests(
  index: Record<string, CreatedPullRequest[]>,
  storage = browserStorage()
): void {
  if (!storage) return
  try {
    storage.setItem(CREATED_PULL_REQUESTS_STORAGE_KEY, JSON.stringify(index))
  } catch {
    // A full quota loses the attribution, never the conversation.
  }
}

/**
 * The pull request a `gh pr create` command opened, from its own output.
 *
 * `gh` prints the new pull request's page as the last line of a successful
 * create (`https://github.com/owner/repo/pull/42`), so the number and the page
 * are read from the output rather than from a second call. Anything else — a
 * failure, a different host's output shape — answers undefined, and the row
 * simply keeps no attribution.
 */
export function createdPullRequestOf(output: string): CreatedPullRequest | undefined {
  const matches = [...output.matchAll(/https?:\/\/[^\s"'<>]*\/pull\/(\d+)\b/g)]
  if (matches.length === 0) return undefined
  const match = matches[matches.length - 1]
  const number = Number(match[1])
  if (!Number.isInteger(number) || number <= 0) return undefined
  return { number, url: match[0].slice(0, MAX_URL_CHARS) }
}

/** The number alone, for a caller that already knows the pull request's repo. */
export function createdPullRequestNumberOf(output: string): number | undefined {
  return createdPullRequestOf(output)?.number
}

/**
 * Whether a shell command opens a pull request.
 *
 * A bash or powershell tool call carries its command in `args.command`; the
 * test is on the command word pair, so `gh pr view` and a comment that merely
 * mentions `pr create` do not count.
 */
export function commandCreatesPullRequest(toolName: string, args: Record<string, unknown>): boolean {
  if (toolName !== 'bash' && toolName !== 'powershell') return false
  const command = typeof args.command === 'string' ? args.command : ''
  return /\bgh\s+pr\s+create\b/.test(command)
}

/** The smallest shape of a tool item this index reads (a stored transcript). */
interface ShellToolItem {
  kind: string
  toolName?: string
  args?: Record<string, unknown>
  status?: string
  result?: string
  isError?: boolean
}

/**
 * Every pull request a conversation's stored transcript created.
 *
 * A session written before this index recorded pages keeps only a number; the
 * transcript still holds the create's output, so opening the conversation once
 * fills the page in and the row can read the pull request itself.
 */
export function createdPullRequestsInItems(
  items: readonly ShellToolItem[]
): CreatedPullRequest[] {
  const found: CreatedPullRequest[] = []
  const seen = new Set<number>()
  for (const item of items) {
    if (item.kind !== 'tool' || item.status !== 'ok' || item.isError || !item.toolName) continue
    if (!commandCreatesPullRequest(item.toolName, item.args ?? {})) continue
    const created = createdPullRequestOf(item.result ?? '')
    if (!created || seen.has(created.number)) continue
    seen.add(created.number)
    found.push(created)
  }
  return found
}

/** The pull requests a conversation's created index names. */
export function conversationCreated(
  index: Record<string, CreatedPullRequest[]>,
  key: string
): readonly CreatedPullRequest[] {
  return index[key] ?? []
}
