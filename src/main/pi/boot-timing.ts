/**
 * Latency marks for the road from "the reader asks for a new conversation" to
 * "Pi is calling the model".
 *
 * The interesting number is not one stage but the first prompt of a fresh
 * conversation: the renderer decides to send, the supervisor ensures a process,
 * the process prepares its extension scratch files, spawns, and answers
 * `get_state`, and only then can the prompt leave. A mark per stage makes that
 * chain readable instead of guessed at.
 *
 * Records carry no prompt text, no tool argument and no session content: a
 * stage name, the conversation key (a draft id or a session path) and a
 * duration. Opt-in (`PI_DESKTOP_BOOT_TRACE=1`), because a line per ensure would
 * otherwise land in every test run and every development boot. They never
 * change what the app does.
 */

let cached: boolean | undefined

export function bootTimingEnabled(): boolean {
  if (cached !== undefined) return cached
  cached = process.env.PI_DESKTOP_BOOT_TRACE === '1'
  return cached
}

export interface BootTimingFields {
  /** The conversation this mark belongs to: a draft id or a session path. */
  key?: string
  cwd?: string
  /** True while the process was started speculatively for a conversation on screen. */
  prewarm?: boolean
  /** True when `ensure` claimed an already-ready main-process standby runtime. */
  standbyClaim?: boolean
  /** Stage duration in milliseconds, measured by the caller. */
  ms?: number
}

export function markBoot(stage: string, fields: BootTimingFields = {}): void {
  if (!bootTimingEnabled()) return
  console.info(`[pi-desktop:boot] ${JSON.stringify({ kind: 'boot-timing', at: Date.now(), stage, ...fields })}`)
}
