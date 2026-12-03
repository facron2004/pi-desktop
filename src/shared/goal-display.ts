import type { GoalState } from './types'

/**
 * What the goal bar's badge says.
 *
 * The bar answers one question — is this objective being worked on right now? —
 * so a live goal has exactly two words. A goal the extension paused and a goal
 * that was restored with nobody running it are the same thing to the reader:
 * both are `Paused`. `blocked` and `complete` keep their own word because they
 * are outcomes, not a run state, and calling a finished goal "paused" would be
 * a lie.
 *
 * `status` is the value the badge writes into `data-status` (the stylesheet's
 * own names), `label` is the i18n key.
 */
export interface GoalBadge {
  status: 'active' | 'paused' | 'blocked' | 'complete'
  label: 'Running' | 'Paused' | 'Blocked' | 'Complete'
}

export function goalBadge(status: GoalState['status'], running: boolean): GoalBadge {
  if (running) return { status: 'active', label: 'Running' }
  if (status === 'blocked') return { status: 'blocked', label: 'Blocked' }
  if (status === 'complete') return { status: 'complete', label: 'Complete' }
  return { status: 'paused', label: 'Paused' }
}

/**
 * Whether the run control can do something to this badge.
 *
 * A blocked goal is resumable. `blocked` is a *condition* — a refused approval,
 * a dead runtime, a spent round budget — and the extension's own `resume`
 * action clears it and continues, which is the only door out of that state; a
 * disabled button here left the bar with no way to continue at all. `complete`
 * is the outcome that is not a run to start again, so it stays out.
 */
export function goalCanToggleRun(badge: GoalBadge): boolean {
  return badge.status === 'active' || badge.status === 'paused' || badge.status === 'blocked'
}

/**
 * Whether the objective still needs a bar above the composer.
 *
 * A finished goal does not: the work is over, and the closing row at the end of
 * the transcript (`GoalCompleteRow`) is where its objective and summary belong.
 * Everything that reacts to "a goal is on screen" reads this, so the composer
 * cannot hide a control for a bar that is still drawn, or reserve room for one
 * that is gone.
 */
export function goalBarVisible(status: GoalState['status'] | undefined): boolean {
  return status !== undefined && status !== 'complete'
}

/**
 * The goal bar's elapsed reading for the run in this conversation.
 *
 * The bar kept this reading in a details popover once; with the popover gone it
 * runs on the bar's own line, so the rule lives here and is testable without a
 * DOM.
 *
 * It has to agree with the turn's own summary (`RunSummary`), because the two
 * lines sit inches apart: a settled run shows the duration the store recorded —
 * with or without a start timestamp, since a restored or failed run can keep the
 * duration and lose the start — and a live run ticks from whichever start the
 * store has, preferring the monotonic clock so a wall-clock jump cannot move it.
 * A run that never started (a goal restored from disk) has no reading here; the
 * caller falls back to what the transcript itself proves.
 */
export function goalElapsedMs(
  run: { startedAt?: number; startedMonotonicAt?: number; settled?: boolean; durationMs?: number },
  now: number,
  nowMonotonic = now
): number | undefined {
  if (run.settled) return run.durationMs
  if (run.startedMonotonicAt !== undefined) return Math.max(0, nowMonotonic - run.startedMonotonicAt)
  if (run.startedAt !== undefined) return Math.max(0, now - run.startedAt)
  return undefined
}

/** The minimum an item needs for the transcript fallback: what it is and when it happened. */
export interface GoalRoundItem {
  kind: string
  timestamp: number
}

/**
 * How long the last round in the transcript took, for a goal whose run state is
 * gone (a conversation reopened after a restart).
 *
 * The clock above is live state and dies with the process; the goal in the bar
 * is durable and comes back long after its run. The transcript still carries
 * every item's timestamp, so the round from the last prompt to the last thing it
 * produced is measurable — the same span the settled run reported while it was
 * on screen. Nothing is invented: no prompt, or a prompt with nothing after it,
 * has no reading at all.
 */
export function goalLastRoundMs(items: readonly GoalRoundItem[]): number | undefined {
  let lastUser = -1
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index].kind === 'user') {
      lastUser = index
      break
    }
  }
  if (lastUser < 0) return undefined
  const startedAt = items[lastUser].timestamp
  let latest = startedAt
  for (let index = lastUser + 1; index < items.length; index += 1) {
    latest = Math.max(latest, items[index].timestamp)
  }
  const duration = latest - startedAt
  return duration > 0 ? duration : undefined
}
