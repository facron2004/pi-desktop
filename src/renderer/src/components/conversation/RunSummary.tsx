import { memo, useEffect, useState } from 'react'
import { ChevronRight, CircleAlert, X } from 'lucide-react'
import { LabelWithEllipsis } from '../AnimatedEllipsis'
import type { RunState } from '../../store/useAppStore'
import { useThreadEnv } from './ThreadEnvContext'
import { useT } from '../../lib/i18n'
import { monotonicNow } from '../../lib/session-timing'
import { formatElapsed } from '../../lib/elapsed'

const SLOW_MODEL_RESPONSE_MS = 10_000

/** Whether a run currently has a live summary line in its turn's head. */
export function isLiveRunSummary(run: RunState): boolean {
  return Boolean(
    !run.settled &&
      (run.startedMonotonicAt !== undefined ||
        run.startedAt !== undefined ||
        run.phase !== 'idle' ||
        Boolean(run.compaction))
  )
}

export interface RunSummaryProps {
  run: RunState
  /**
   * Whether the wait label may be drawn: this live turn has produced nothing
   * yet, and no queue, retry or connection notice takes precedence.
   */
  showWaitStatus?: boolean
  /** Whether the turn has a process that the reader can fold away. */
  foldable?: boolean
  open?: boolean
  onToggle?: () => void
  /** Whether this turn is a Goal Mode round, whose reading is the elapsed time. */
  goalRound?: boolean
}

/**
 * The elapsed-time line under the reader's messages, live until the run settles.
 *
 * It sits below the turn's reader messages — the prompt and any interjection
 * that arrived before the response — and heads the answer, because the reading
 * describes the whole run, not one bubble: the prompt, any interjection and
 * the answer all belong to the same clock. The chevron folds tool/thinking
 * process without hiding the answer itself.
 */
export const RunSummary = memo(function RunSummary({
  run,
  showWaitStatus = false,
  foldable = false,
  open = true,
  onToggle,
  goalRound = false
}: RunSummaryProps) {
  const t = useT()
  const { language } = useThreadEnv()
  const startedAt = run.startedMonotonicAt ?? run.startedAt
  const isRunning = isLiveRunSummary(run)
  const readNow = run.startedMonotonicAt !== undefined ? monotonicNow : Date.now
  const describeWait = isRunning && showWaitStatus && !run.compaction
  // A new model turn has its own clock. Reasoning or tool arguments can
  // arrive before visible text, so the first generation block also ends the wait.
  //
  // `showWaitStatus` is the caller's "this turn has produced nothing yet": the
  // label answers an empty screen, so it may not outlive the first block. The
  // two run checks below are the timing side of the same window — they hold the
  // counter to this request's own clock rather than the run's.
  const modelWaitingSince = describeWait && run.phase === 'working' &&
    run.firstTokenAt === undefined && run.messageGenerationStartedAt === undefined
    ? run.modelTurnStartedAt
    : undefined
  const tickClock = isRunning && (startedAt !== undefined || modelWaitingSince !== undefined)
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!tickClock) return
    const timer = window.setInterval(() => setTick((tick) => tick + 1), 1000)
    return () => window.clearInterval(timer)
  }, [tickClock])
  if (!run.settled && !isRunning) return null
  const aborted = run.outcome === 'aborted'
  const failed = run.outcome === 'failed'
  const canFold = run.settled && foldable && !aborted
  const elapsedMs = isRunning
    ? startedAt !== undefined
      ? Math.max(0, readNow() - startedAt)
      : undefined
    : run.durationMs
  const duration = elapsedMs !== undefined && !aborted
    ? formatElapsed(elapsedMs, language)
    : undefined
  const roundTurns = run.roundTurns ?? run.turns
  const preparing = describeWait && (
    run.phase === 'queued' || (run.phase === 'working' && run.runId !== undefined && roundTurns === 0)
  )
  const modelWaitMs = modelWaitingSince === undefined
    ? 0
    : monotonicNow() - modelWaitingSince
  const liveLabel = modelWaitingSince !== undefined
    ? modelWaitMs >= SLOW_MODEL_RESPONSE_MS
      ? 'Still waiting for model response…'
      : 'Waiting for model response…'
    : preparing ? 'Preparing request…' : 'Working'
  const label = aborted
    ? t('Stopped by you')
    : failed
      ? t('Failed')
      : isRunning
        ? t(liveLabel)
        : goalRound && duration !== undefined
          // A Goal Mode round is read the same way whether Pi started it or it
          // continued on its own: how long it took. The scheduler's own words
          // described the scheduler, not the work, and printed the same clock
          // under a different name.
          ? t('Elapsed')
          : duration !== undefined
            ? t('Worked for')
            : t('Finished')

  return (
    <button
      type="button"
      className="run-outcome"
      data-outcome={run.outcome}
      data-has-duration={duration !== undefined || undefined}
      data-running={isRunning || undefined}
      data-foldable={canFold || undefined}
      data-open={canFold ? open || undefined : undefined}
      disabled={!canFold}
      aria-expanded={canFold ? open : undefined}
      onClick={canFold ? onToggle : undefined}
    >
      {aborted ? <X size={12} aria-hidden="true" /> : null}
      {failed ? <CircleAlert size={12} aria-hidden="true" /> : null}
      <span className="run-outcome__label">
        <span aria-live={isRunning ? 'polite' : undefined}>
          <LabelWithEllipsis text={label} />
        </span>
        {duration !== undefined ? <span className="run-outcome__meta">{duration}</span> : null}
      </span>
      {canFold ? <ChevronRight size={14} className="run-outcome__chevron" aria-hidden="true" /> : null}
    </button>
  )
})

/** The name the stream used before the component was extracted. */
export const RunOutcome = RunSummary
