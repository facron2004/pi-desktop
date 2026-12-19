import { useEffect, useRef, useState } from 'react'
import { Pause, Play, Trash2 } from 'lucide-react'
import { GOAL_STATUS_KEY, type AppLanguage, type GoalState } from '@shared/types'
import { readGoalStatus } from '@shared/task-mode-state'
import {
  goalBadge,
  goalBarClockMs,
  goalBarVisible,
  goalCanToggleRun
} from '@shared/goal-display'
import { useAppStore } from '../store/useAppStore'
import { readSessionViewSlice, useConversationScope, useSessionMetaSlice } from '../lib/conversation-scope'
import { useT } from '../lib/i18n'
import { monotonicNow } from '../lib/session-timing'
import { formatElapsed } from '../lib/elapsed'
import { GoalTargetIcon } from './GoalTargetIcon'
import '../styles/goal.css'

/**
 * The goal's clock, on the bar's own line.
 *
 * It answers how long the goal has been worked on: earlier runs accumulate in
 * the goal's own state, so pausing, resuming or reopening the app continues the
 * same reading instead of starting a new one. A goal restored from disk keeps
 * its total; a goal written before the clock was durable falls back to the
 * transcript's last round rather than inventing one.
 */
function GoalRunElapsed({ goal }: { goal: GoalState }) {
  const scope = useConversationScope()
  const view = useSessionMetaSlice()
  const language = useAppStore((state) => state.settings.language ?? 'en') as AppLanguage
  const t = useT()
  const { startedAt, startedMonotonicAt, settled } = view.run
  const runLive = !settled && (startedMonotonicAt !== undefined || startedAt !== undefined)
  // A paused, blocked or finished goal is not being worked on, so its clock
  // holds — and it is not even re-rendered once a second. The extension closes
  // the segment when the reader pauses; this is the display's own guard for a
  // status that arrives before that close does.
  const working = goal.status === 'active'
  const live = working && (goal.runStartedAt !== undefined || runLive)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!live) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [live])

  const items = readSessionViewSlice(useAppStore.getState(), scope).items
  const elapsedMs = goalBarClockMs(goal, view.run, items, now, monotonicNow())
  if (elapsedMs === undefined) return null

  return (
    <span className="goal-bar__elapsed" title={t('Run duration')}>
      · {formatElapsed(elapsedMs, language)}
    </span>
  )
}

/**
 * Goal Mode's objective, as one line above the composer.
 *
 * The goal itself belongs to the Pi extension and arrives as a status line;
 * this bar only projects it and sends the extension's own commands back
 * through `runTaskCommand`, so the extension stays the single owner.
 *
 * The objective is the editor, the way the conversation title is: pressing it
 * turns it into a field in place of the line, Enter or leaving the field saves,
 * Shift+Enter keeps a line break and Escape puts it back. Beside it are the run
 * control and the bin, and nothing opens a panel. The line itself carries two
 * more readings — the run's clock, and a blocker's reason, because "blocked"
 * without its reason is a dead end — and both are text, not controls.
 *
 * Deleting is allowed while the goal is running. The bar is gone at once; the
 * turn already in progress is left alone, and the settle boundary finds no
 * active goal to continue toward, so the work stops there instead of starting
 * another round. Interrupting the run is the Stop control's business, not this
 * one's.
 */
export function GoalBar() {
  const scope = useConversationScope()
  const view = useSessionMetaSlice()
  const rawGoal = view.uiStatuses.find((entry) => entry.key === GOAL_STATUS_KEY)?.text
  const isStreaming = view.isStreaming
  const agentMode = view.agentMode
  const t = useT()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState<'pause' | 'resume' | 'clear' | 'edit' | null>(null)
  const objectiveRef = useRef<HTMLButtonElement>(null)
  const restoreFocusRef = useRef(false)

  const goal = readGoalStatus(rawGoal)
  const goalText = goal?.text

  // A recalled branch or another command can replace the goal in this chat.
  // An editor opened for the previous objective must close with it.
  useEffect(() => {
    setEditing(false)
    setDraft('')
  }, [goalText])

  useEffect(() => {
    if (editing || !restoreFocusRef.current) return
    restoreFocusRef.current = false
    const frame = requestAnimationFrame(() => objectiveRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [editing])

  if (!goal) return null
  // A finished goal is not a bar. The work is over, so the objective belongs at
  // the end of the transcript (`GoalCompleteRow`), where the turn that finished
  // it ends — a header above the composer would outlive the goal it describes.
  if (!goalBarVisible(goal.status)) return null

  // A restored objective may still say active even though its run is gone.
  const running = goal.status === 'active' && agentMode === 'goal' && isStreaming
  // Two words, because the bar answers one question: is this goal being worked
  // on right now? A goal the extension paused and a goal nobody is running are
  // the same thing to the reader, so both read "Paused". `blocked` and
  // `complete` keep their own word — they are outcomes, not a run state.
  const badge = goalBadge(goal.status, running)
  const displayStatus = badge.status
  const canToggleRun = goalCanToggleRun(badge)
  // `complete` never reaches here: a finished goal is a closing row in the
  // transcript, not a bar. Only a blocker still needs its reason on screen.
  const summary = goal.status === 'blocked' ? goal.summary : undefined
  // Extension-authored reasons arrive in English; translate the ones the
  // desktop itself wrote and leave a model-written blocker exactly as it is.
  const summaryText = summary ? t(summary) : undefined

  // Opening the editor is the title's own gesture: the text becomes the field,
  // and a command already on its way holds it closed.
  const startEdit = () => {
    if (pending) return
    setDraft(goal.text)
    setEditing(true)
  }

  const cancelEdit = () => {
    setEditing(false)
    setDraft('')
  }

  const goalActionKey = scope.surface === 'main' ? scope.sessionKey : (scope.sessionKey ?? '')
  const runGoalAction = async (action: 'pause' | 'resume' | 'clear' | 'edit', command: string = action) => {
    if (pending) return
    setPending(action)
    try {
      return await useAppStore.getState().runTaskCommand('/desktop-goal ' + command, goalActionKey)
    } finally {
      setPending(null)
    }
  }

  const saveEdit = async () => {
    if (pending) return
    const text = draft.trim()
    // An empty or unchanged field is not a new goal: the editor closes and the
    // bar keeps the objective it had, as the title's own field does.
    if (!text || text === goal.text) {
      cancelEdit()
      return
    }
    try {
      const savedGoal = readGoalStatus(await runGoalAction('edit', 'edit ' + text))
      if (savedGoal?.text === text) {
        cancelEdit()
      } else {
        restoreFocusRef.current = false
        useAppStore.getState().showToast(t('Could not update that goal'), 'error')
      }
    } catch {
      restoreFocusRef.current = false
      useAppStore.getState().showToast(t('Could not update that goal'), 'error')
    }
  }

  return (
    <div className="goal-bar" data-status={displayStatus} role="group" aria-label={t('Goal')}>
      <div className="goal-bar__inner" data-editing={editing ? 'true' : undefined}>
        <div className="goal-bar__head">
          <span className="goal-bar__label">
            <span className="goal-bar__mark" data-status={displayStatus}>
              <GoalTargetIcon size={15} />
            </span>
            <span className="goal-bar__status">
              {t(
                pending === 'pause'
                  ? 'Pausing…'
                  : pending === 'resume'
                    ? 'Resuming…'
                    : pending === 'clear'
                      ? 'Deleting…'
                      : pending === 'edit'
                        ? 'Saving…'
                        : badge.label
              )}
            </span>
          </span>

          {editing ? (
            <textarea
              className="goal-bar__input"
              value={draft}
              rows={1}
              autoFocus
              readOnly={pending !== null}
              aria-label={t('Edit')}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setDraft(event.target.value)}
              onBlur={() => void saveEdit()}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  if (!pending) restoreFocusRef.current = true
                  event.preventDefault()
                  if (!pending) cancelEdit()
                  return
                }
                if (event.key !== 'Enter') return
                // Enter confirming an IME candidate is composition, not a save.
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                // A plain Enter (or Ctrl/Cmd+Enter) saves; Shift+Enter keeps
                // the line break for a goal that needs several lines.
                if (event.shiftKey) return
                event.preventDefault()
                restoreFocusRef.current = true
                void saveEdit()
              }}
            />
          ) : (
            <>
              <button
                ref={objectiveRef}
                type="button"
                className="goal-bar__objective"
                title={`${goal.text} (${t('Click to edit')})`}
                aria-label={`${goal.text} (${t('Click to edit')})`}
                disabled={pending !== null}
                onClick={startEdit}
              >
                <span className="goal-bar__objective-text">{goal.text}</span>
              </button>
              <GoalRunElapsed goal={goal} />
              {summaryText ? (
                <span className="goal-bar__summary" title={summaryText}>
                  · {summaryText}
                </span>
              ) : null}
              <div className="goal-bar__actions">
                <button
                  type="button"
                  className="goal-bar__action goal-bar__action--icon"
                  title={t(
                    pending === 'pause' ? 'Pausing…' : pending === 'resume' ? 'Resuming…' : running ? 'Pause' : 'Resume'
                  )}
                  aria-label={t(
                    pending === 'pause' ? 'Pausing…' : pending === 'resume' ? 'Resuming…' : running ? 'Pause' : 'Resume'
                  )}
                  aria-busy={pending === 'pause' || pending === 'resume' || undefined}
                  disabled={!canToggleRun || pending !== null || (!running && isStreaming)}
                  onClick={() => void runGoalAction(running ? 'pause' : 'resume')}
                >
                  {running ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
                </button>
                <button
                  type="button"
                  className="goal-bar__action goal-bar__action--icon"
                  title={t(pending === 'clear' ? 'Deleting…' : 'Delete')}
                  aria-label={t(pending === 'clear' ? 'Deleting…' : 'Delete')}
                  aria-busy={pending === 'clear' || undefined}
                  data-tone="danger"
                  disabled={pending !== null}
                  onClick={() => void runGoalAction('clear')}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
