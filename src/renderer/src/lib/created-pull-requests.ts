/**
 * Which pull request a conversation created, kept across restarts.
 *
 * A pull request belongs to a branch, and every conversation in that folder
 * shares the branch — so the branch's pull request is not by itself evidence
 * that *this* conversation made it. The row that made it is the one whose run
 * called `gh pr create`, and that is what this index records: one entry per
 * conversation, naming the pull requests it opened.
 *
 * The value is the smallest thing that answers the row's question, so the
 * storage stays a few bytes per conversation and never grows with history:
 * the entry is dropped when the conversation itself is deleted, and a
 * conversation's own later creation simply replaces its earlier one.
 */
export const CREATED_PULL_REQUESTS_STORAGE_KEY = 'pi-desktop.created-pull-requests.v1'

const MAX_ENTRIES = 500
const MAX_KEY_CHARS = 4096

type CreatedStorage = Pick<Storage, 'getItem' | 'setItem'>

function browserStorage(): CreatedStorage | undefined {
  return typeof localStorage === 'undefined' ? undefined : localStorage
}

/** The conversation's created pull-request numbers, oldest first. */
export function loadCreatedPullRequests(
  storage = browserStorage()
): Record<string, number[]> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(CREATED_PULL_REQUESTS_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const entries: [string, number[]][] = []
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key || key.length > MAX_KEY_CHARS) continue
      if (!Array.isArray(value)) continue
      const numbers = value.filter(
        (entry): entry is number => typeof entry === 'number' && Number.isInteger(entry) && entry > 0
      )
      if (numbers.length > 0) entries.push([key, [...new Set(numbers)]])
    }
    return Object.fromEntries(entries.slice(-MAX_ENTRIES))
  } catch {
    return {}
  }
}

export function saveCreatedPullRequests(
  index: Record<string, number[]>,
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
 * create (`https://github.com/owner/repo/pull/42`), so the number is read from
 * the output rather than from a second call. Anything else — a failure, a
 * different host's output shape — answers undefined, and the row simply keeps
 * no attribution.
 */
export function createdPullRequestNumberOf(output: string): number | undefined {
  const matches = [...output.matchAll(/\/pull\/(\d+)\b/g)]
  if (matches.length === 0) return undefined
  const number = Number(matches[matches.length - 1][1])
  return Number.isInteger(number) && number > 0 ? number : undefined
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

/** The number of pull requests a conversation's created index names. */
export function conversationCreated(
  index: Record<string, number[]>,
  key: string
): readonly number[] {
  return index[key] ?? []
}
