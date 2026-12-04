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

/**
 * The goal's own run duration: what earlier runs accrued plus the live segment.
 *
 * The reading belongs to the goal, not to the current run. A goal can be
 * paused, resumed, or reopened after the app restarts, and each of those starts
 * a new run — a clock that only knew the current run dropped everything the
 * goal had already worked. The extension keeps `elapsedMs` in the goal's
 * session entry and opens `runStartedAt` while a run is live, so the total is
 * available before Pi boots again and continues from where it stopped.
 *
 * **Only a goal that is being worked on ticks.** `running` is false for a
 * paused, blocked or finished goal, and then an open segment is not counted:
 * the extension closes the segment when the reader pauses, but a status can
 * reach the bar before that close does (or a stored goal can still carry one),
 * and charging `now` to a goal nobody is working on is exactly the clock that
 * kept counting after Pause.
 *
 * A goal written before those fields existed has neither, which is what makes
 * the caller fall back to the transcript's last round rather than invent a
 * duration.
 */
export function goalRunElapsedMs(
  goal: Pick<GoalState, 'elapsedMs' | 'runStartedAt'>,
  now: number,
  running = true
): number | undefined {
  if (goal.elapsedMs === undefined && goal.runStartedAt === undefined) return undefined
  const accumulated = Math.max(0, goal.elapsedMs ?? 0)
  if (goal.runStartedAt === undefined || !running) return accumulated
  return accumulated + Math.max(0, now - goal.runStartedAt)
}

/** The minimum a turn's clock needs: what the run recorded and what the transcript proves. */
export interface GoalClockRun {
  startedAt?: number
  startedMonotonicAt?: number
  settled?: boolean
  durationMs?: number
}

/**
 * The goal bar's clock, as the bar reads it.
 *
 * The goal's own total comes first: it is the one reading that survives a
 * pause, a resume and a restart. The live segment is added only while the goal
 * is actually being worked on — `status === 'active'` **and** a run the store
 * still holds — so a paused, blocked or finished goal can never show a number
 * that climbs, whatever the segment field says.
 *
 * Without a durable total the reading is whatever the transcript can prove: a
 * live run's clock while the goal runs, then the settled run's recorded
 * duration, then the last round measured from the items. Those fallbacks are
 * frozen for a goal nobody is working on.
 */
export function goalBarClockMs(
  goal: Pick<GoalState, 'status' | 'elapsedMs' | 'runStartedAt'>,
  run: GoalClockRun,
  items: readonly GoalRoundItem[],
  now: number,
  nowMonotonic = now
): number | undefined {
  const runLive = !run.settled && (run.startedMonotonicAt !== undefined || run.startedAt !== undefined)
  const working = goal.status === 'active'
  const durable = goalRunElapsedMs(goal, now, working && runLive)
  if (durable !== undefined) return durable
  if (working && runLive) {
    const liveMs = goalElapsedMs(run, now, nowMonotonic)
    if (liveMs !== undefined) return liveMs
  }
  const settledMs = goalElapsedMs({ ...run, settled: true }, now)
  if (settledMs !== undefined) return settledMs
  return goalLastRoundMs(items)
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
