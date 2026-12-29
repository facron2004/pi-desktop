import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import path from 'node:path'
import type { AgentMessage } from '@shared/types'

/**
 * A model answer that took at least this long is written to the stall log.
 *
 * These are recorded, never aborted. On this machine 34 calls of more than five
 * minutes held 19.7% of the accumulated model time (53.5 h), and the two longest
 * — 3.7 h and 2.6 h — produced nothing or a trickle. A stopped run would lose
 * the work it already did, so the record is what a later decision needs: which
 * provider, how long, and how much came back.
 */
export const STALL_RECORD_MS = 5 * 60_000
/** One rotated file is enough history for a decision; the log never grows past this. */
export const MAX_STALL_LOG_BYTES = 1_000_000
const MAX_ERROR_CHARS = 200

export interface ModelStallRecord {
  /** When the answer finished, as the app's clock saw it. */
  at: number
  session: string
  provider?: string
  model?: string
  /** The time Pi measured for the whole request. */
  durationMs: number
  promptTokens: number
  cacheRead: number
  outputTokens: number
  /** How much of the answer was private reasoning, when the provider reported it. */
  reasoningTokens?: number
  stopReason?: string
  /** The provider's own error text, clipped. Never a prompt or a tool argument. */
  error?: string
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const line = value.replace(/\s+/g, ' ').trim()
  if (!line) return undefined
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/**
 * The record for one finished answer, or null when it was not a stall.
 *
 * Only an assistant message carries Pi's own `durationMs`; a tool result, a
 * user message or a message replayed without a duration is never a stall. The
 * threshold is inclusive: a five-minute answer is already the tail.
 */
export function modelStallRecord(
  session: string,
  message: AgentMessage | undefined,
  now = Date.now()
): ModelStallRecord | null {
  if (!message || message.role !== 'assistant') return null
  const durationMs = typeof message.durationMs === 'number' && Number.isFinite(message.durationMs)
    ? message.durationMs
    : 0
  if (durationMs < STALL_RECORD_MS) return null
  const usage = message.usage
  const input = count(usage?.input)
  const cacheRead = count(usage?.cacheRead)
  const cacheWrite = count(usage?.cacheWrite)
  const outputTokens = count(usage?.output)
  const reasoningTokens = count((usage as { reasoning?: unknown } | undefined)?.reasoning)
  const provider = text(message.provider, 120)
  const model = text(message.model, 200)
  const stopReason = text(message.stopReason, 60)
  const error = text(message.errorMessage, MAX_ERROR_CHARS)
  return {
    at: now,
    session,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    durationMs: Math.round(durationMs),
    promptTokens: input + cacheRead + cacheWrite,
    cacheRead,
    outputTokens,
    ...(reasoningTokens ? { reasoningTokens } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(error ? { error } : {})
  }
}

/**
 * Append one record as one JSON line.
 *
 * Best effort by contract: a full disk, a locked file or a read-only profile
 * must never turn a finished answer into a failed one. Past the size cap the log
 * is rotated once (`.1`, replacing the previous one) so the file stays bounded
 * without deleting the record that is about to be written.
 */
export function recordModelStall(record: ModelStallRecord, file: string): boolean {
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    try {
      if (statSync(file).size >= MAX_STALL_LOG_BYTES) renameSync(file, `${file}.1`)
    } catch {
      /* no log yet, or nothing to rotate */
    }
    appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}
