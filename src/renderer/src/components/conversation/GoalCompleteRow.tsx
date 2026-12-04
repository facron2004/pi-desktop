import { CheckCircle2 } from 'lucide-react'
import { GOAL_STATUS_KEY } from '@shared/types'
import { readGoalStatus } from '@shared/task-mode-state'
import { useSessionViewSlice } from '../../lib/conversation-scope'
import { useT } from '../../lib/i18n'

/**
 * A finished goal, as the conversation's closing statement.
 *
 * Goal Mode owns the objective, so this row only projects the status line the
 * extension publishes. A completed goal needs no controls above the composer:
 * the work is over, and the bar that used to sit there for the rest of the
 * session was a header for a conversation that no longer had a goal running.
 * The finished objective belongs at the end of the transcript, where the turn
 * that completed it ends — the same place a turn's file changes close out.
 *
 * It is **one line**, and the completion summary the extension publishes is not
 * printed: a multi-paragraph block under the last answer read as a second
 * answer, and it repeated what the turn above it already said. The summary
 * stays reachable as the row's tooltip, so nothing is lost.
 *
 * It carries **no clear control**: a finished goal is a closing statement, not
 * a header to dismiss. The extension retires the row when it reports the next
 * goal (or when `/desktop-goal clear` runs), so there is nothing to put a bin
 * on the line for.
 */
export function GoalCompleteRow() {
  const view = useSessionViewSlice()
  const raw = view.uiStatuses.find((entry) => entry.key === GOAL_STATUS_KEY)?.text
  const t = useT()
  const goal = readGoalStatus(raw)
  if (!goal || goal.status !== 'complete') return null
  const summary = goal.summary?.trim()

  return (
    <div
      className="goal-done"
      role="status"
      data-status="complete"
      title={summary ? t(summary) : undefined}
    >
      <span className="goal-done__mark" aria-hidden="true">
        <CheckCircle2 size={13} strokeWidth={1.8} />
      </span>
      <span className="goal-done__label">{t('Goal complete')}</span>
      <p className="goal-done__objective" title={goal.text}>{goal.text}</p>
    </div>
  )
}
