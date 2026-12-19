import type { ContextAnchor, SessionContextSnapshot } from '@shared/types'
import type { SessionViewSlice } from './conversation-scope'
import { contextSelection } from './context-jump'
import { alignBreakdown, contextReading } from './context-reading'
import { contextShareLabel, contextStats, contextTokenLabel, contextTurnStats, rankedTurnMessages } from './context-stats'

type Source = Pick<SessionViewSlice, 'sessionKey' | 'clientKey' | 'items' | 'run'>

/** Share a pending read and keep just the last text-free snapshot. Streamed
 * deltas replace the items array but should not each invalidate a reading. */
export function createUsageReader(load: (key: string) => Promise<SessionContextSnapshot>) {
  let cached: { revision: string; expires: number; value: Promise<SessionContextSnapshot> } | undefined
  return ({ sessionKey, clientKey, items, run }: Source) => {
    const revision = JSON.stringify([sessionKey, clientKey, run.runId, run.turnId, run.turns,
      run.settled, run.compaction?.startedAt, items.length, items.at(-1)?.id])
    if (cached?.revision === revision && Date.now() < cached.expires) return cached.value
    const value = load(sessionKey)
    cached = { revision, expires: Infinity, value }
    value.then(() => {
      if (cached?.value === value) cached.expires = Date.now() + (run.settled && !run.compaction ? 30_000 : 2_000)
    }, () => {
      if (cached?.value === value) cached = undefined
    })
    return value
  }
}

/** Use the same budget, rounding and denominators as the expanded turn. */
export function messageUsage(
  snapshot: SessionContextSnapshot,
  anchor: ContextAnchor,
  source: Pick<SessionViewSlice, 'items' | 'stats' | 'contextBreakdown'>
) {
  const selection = contextSelection(snapshot, anchor)
  if (!selection) return
  const used = contextReading(source).tokens
  const stats = contextStats(snapshot, alignBreakdown(source.contextBreakdown, used), used)
  const turn = contextTurnStats(snapshot.turns, stats.messageTokens).find(row => row.number === selection.turn)
  if (!turn) return
  const message = rankedTurnMessages(turn).find(row => row.number === selection.message)
  if (!message) return
  return {
    tokens: contextTokenLabel(message),
    turn: turn.number,
    turnShare: contextShareLabel(message.estimate, turn.estimate),
    contextShare: contextShareLabel(message.estimate, stats.denominator),
    scaled: stats.scaled
  }
}
