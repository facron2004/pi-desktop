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

/** Active, paused, and blocked goals can be paused or resumed; only a completed goal is finished. */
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
 * DOM. A live run ticks from its start, a settled run holds the duration the
 * store recorded when it finished, and a run that never started (a goal
 * restored from disk, or one that has not been picked up yet) has no reading at
 * all rather than a made-up one.
 */
export function goalElapsedMs(
  run: { startedAt?: number; settled?: boolean; durationMs?: number },
  now: number
): number | undefined {
  if (run.startedAt === undefined) return undefined
  if (run.settled) return run.durationMs
  return Math.max(0, now - run.startedAt)
}
