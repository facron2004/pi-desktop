import type { PiEvent } from '@shared/types'
import type { RunState } from '../store/useAppStore'

/**
 * What a live event proves about the run it belongs to.
 *
 * `agent_settled` is the only signal that ends a run, but it is a notification
 * about a run, not a fact about the whole conversation: a settle from a runtime
 * that was already being replaced (or a synthetic one written while another
 * process kept the same conversation moving) can land after the work resumed.
 * Any of these events arriving *after* a settle is that work speaking for
 * itself, and it outranks the stale notification.
 */
export type LiveRunActivity = 'message' | 'tool'

function assistantRoleOf(event: PiEvent): string | undefined {
  return (event as { message?: { role?: string } }).message?.role
}

/** The live activity an event carries, or null when it says nothing about a run. */
export function liveRunActivityOf(event: PiEvent): LiveRunActivity | null {
  switch (event.type) {
    case 'message_start':
      return assistantRoleOf(event) === 'assistant' ? 'message' : null
    case 'message_update':
      // Only assistant text/thinking is streamed as deltas; a user message is
      // published whole.
      return 'message'
    case 'message_end':
      return assistantRoleOf(event) === 'assistant' ? 'message' : null
    case 'tool_execution_start':
    case 'tool_execution_update':
    case 'tool_execution_end':
      return 'tool'
    // A manual compaction is bookkeeping inside a conversation that is not
    // answering anything: it carries `run.compaction` for the reading, but it is
    // not model or tool work, so it must not reopen a settled run. A compaction
    // Pi starts on its own happens inside a live run, which is already open.
    default:
      return null
  }
}

/**
 * The run state a settled run must take when a live event follows its settle.
 *
 * Returns null when nothing should change: the run is already open, or the
 * reader asked it to stop and Pi has not finished settling that stop. A stop in
 * flight is not revived by the records it was already emitting.
 *
 * The start clock is kept, never invented. A run this window timed carries
 * one, and the work that a stale settle interrupted keeps its own elapsed
 * reading. A run the store met without a clock (a reload reattached to a run
 * Pi was already doing) stays without one — the live summary says it is
 * working and prints no figure — because minting "now" here is what made a
 * 20-minute turn read "Working 12s" right after a reload.
 *
 * `attached` marks a run that was already in flight when this window met it:
 * it has no run id, so it must not be treated as a prompt about to open its
 * own run (that reading mints a fresh id and a fresh clock).
 */
export function reviveSettledRun(run: RunState, activity: LiveRunActivity): RunState | null {
  if (!run.settled || run.phase === 'aborting') return null
  return {
    ...run,
    phase: activity === 'tool' ? 'tool_running' : 'working',
    settled: false,
    // The old outcome described a run that was not over; the live one has no
    // ending yet, and the previous duration must not be shown as its own.
    outcome: undefined,
    durationMs: undefined,
    hadError: undefined,
    ...(run.runId === undefined || run.attached ? { attached: true } : {})
  }
}
