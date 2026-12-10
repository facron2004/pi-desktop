/**
 * What a conversation row says about itself.
 *
 * MCode puts this in one place — `data-session-indicator` — and the row draws
 * a dot, a pill or nothing from it. Pi Desktop keeps the same vocabulary:
 *
 * - `needs-input` — a blocking dialog is waiting for the user
 * - `error`      — the last run failed
 * - `unread`     — the conversation finished while the reader was elsewhere
 * - `running`    — Pi is working on it
 * - `idle`       — nothing to say
 */
export type SessionNotice = 'error' | 'unread'

export type SessionIndicator =
  | 'error'
  | 'unread'
  | 'needs-input'
  | 'running'
  | 'idle'

export interface SessionIndicatorInput {
  /** True while Pi is producing events for this conversation. */
  isStreaming: boolean
  /** What the last background run left behind, until the user looks at it. */
  notice?: SessionNotice
  /** True while an extension dialog is blocking the agent. */
  needsInput?: boolean
}

/**
 * The one mark a conversation row carries.
 *
 * A waiting dialog outranks everything: the run cannot move on until the user
 * answers. A failure outranks an unread mark, because a conversation that
 * broke needs the user more than one that merely finished.
 */
export function sessionIndicator(input: SessionIndicatorInput): SessionIndicator {
  if (input.needsInput) return 'needs-input'
  if (input.notice === 'error') return 'error'
  if (input.notice === 'unread') return 'unread'
  if (input.isStreaming) return 'running'
  return 'idle'
}

export { listPendingUiSessions, type PendingUiSession } from './live-sessions'

/** The drawing a row uses for its one mark. */
export type SessionMark = 'spinner' | 'alert' | 'dot' | 'badge' | 'none'

/**
 * Why a failure is an alert glyph and an unread answer a dot.
 *
 * The two used to be the same 6px dot in two hues, so the one state a reader
 * must not miss was the one state told apart by colour alone. The failure now
 * wears the same `CircleAlert` the conversation banner wears; an unread answer
 * keeps the accent dot, a running conversation the spinner, and a blocking
 * question the one pill allowed to shout.
 */
export function sessionMark(indicator: SessionIndicator): SessionMark {
  switch (indicator) {
    case 'running':
      return 'spinner'
    case 'error':
      return 'alert'
    case 'unread':
      return 'dot'
    case 'needs-input':
      return 'badge'
    default:
      return 'none'
  }
}

const INDICATOR_RANK: Record<SessionIndicator, number> = {
  idle: 0,
  running: 1,
  unread: 2,
  error: 3,
  'needs-input': 4
}

/**
 * Highest-precedence mark across a collapsed project's sessions.
 *
 * Uses the same precedence as individual rows (`needs-input > error > unread > running > idle`).
 */
export function projectIndicator(inputs: readonly SessionIndicatorInput[]): SessionIndicator {
  let highest: SessionIndicator = 'idle'
  let highestRank = 0
  for (const input of inputs) {
    const indicator = sessionIndicator(input)
    if (indicator === 'needs-input') return 'needs-input'
    const rank = INDICATOR_RANK[indicator]
    if (rank > highestRank) {
      highest = indicator
      highestRank = rank
    }
  }
  return highest
}
