/**
 * Hooks a reader attaches to Pi's events.
 *
 * The app owns this file and the Settings page owns its editor, while Pi's
 * process owns the execution: a generated extension reads the file at event
 * time and spawns the command. The file is therefore the contract between the
 * page and the extension — neither needs to talk to the other directly, and a
 * saved change reaches the next event without restarting Pi.
 *
 * A hook observes; it never blocks a turn and never rewrites a tool call.
 */

/** The events a command can be attached to. */
export const HOOK_EVENTS = [
  'session_start',
  'agent_start',
  'turn_start',
  'tool_call',
  'tool_result',
  'turn_end',
  'agent_settled',
  'session_shutdown'
] as const

export type HookEvent = (typeof HOOK_EVENTS)[number]

/** Events that carry a tool name, and so accept a tool filter. */
export function isToolHookEvent(event: HookEvent): boolean {
  return event === 'tool_call' || event === 'tool_result'
}

export const HOOKS_FILE_NAME = 'hooks.json'
export const MAX_HOOKS = 50
export const MAX_HOOK_COMMAND_LENGTH = 2000
export const MAX_HOOK_TOOL_LENGTH = 64
export const HOOK_TIMEOUT_MIN_MS = 1_000
export const HOOK_TIMEOUT_MAX_MS = 60_000
export const HOOK_TIMEOUT_DEFAULT_MS = 10_000
export const HOOK_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
export const HOOK_TOOL_PATTERN = /^[A-Za-z0-9_.:-]*$/

export interface HookRule {
  id: string
  event: HookEvent
  /** Empty means every tool. Only meaningful on the two tool events. */
  tool: string
  /** A command line, run through the system shell in the project folder. */
  command: string
  /** How long the command may run before its process tree is killed. */
  timeoutMs: number
  enabled: boolean
}

/** What the settings page reads: the rules, or why the file could not be read. */
export interface HookConfig {
  hooks: HookRule[]
  error?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function newHookId(): string {
  const api = globalThis.crypto
  if (api && typeof api.randomUUID === 'function') return api.randomUUID()
  return `hook-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Clean an untrusted list of rules; throws a readable message on a rule that
 * could not be represented, rather than letting a malformed entry reach Pi.
 *
 * The page sends this list on every save, and a hand-edited `hooks.json` goes
 * through the same function on read, so both doors agree on what a hook is.
 */
export function normalizeHookRules(input: unknown): HookRule[] {
  if (!Array.isArray(input)) throw new Error('The hooks list must be an array.')
  if (input.length > MAX_HOOKS) throw new Error('There are too many hooks.')

  const seen = new Set<string>()
  return input.map((raw) => {
    if (!isRecord(raw)) throw new Error('A hook must be an object.')

    const event = HOOK_EVENTS.includes(raw.event as HookEvent) ? (raw.event as HookEvent) : null
    if (!event) throw new Error('Unknown hook event.')

    const command = typeof raw.command === 'string' ? raw.command.trim() : ''
    if (!command) throw new Error('A hook command is required.')
    if (command.length > MAX_HOOK_COMMAND_LENGTH) throw new Error('A hook command is too long.')
    if (command.includes('\0')) throw new Error('A hook command cannot contain a null character.')

    const toolText = typeof raw.tool === 'string' ? raw.tool.trim() : ''
    if (toolText.length > MAX_HOOK_TOOL_LENGTH) throw new Error('A hook tool filter is too long.')
    if (toolText && !HOOK_TOOL_PATTERN.test(toolText)) throw new Error('Invalid hook tool filter.')

    const timeoutNumber = raw.timeoutMs === undefined ? HOOK_TIMEOUT_DEFAULT_MS : Number(raw.timeoutMs)
    if (
      !Number.isFinite(timeoutNumber) ||
      timeoutNumber < HOOK_TIMEOUT_MIN_MS ||
      timeoutNumber > HOOK_TIMEOUT_MAX_MS
    ) {
      throw new Error('A hook timeout must be between 1 and 60 seconds.')
    }

    let id = typeof raw.id === 'string' && HOOK_ID_PATTERN.test(raw.id) ? raw.id : ''
    if (!id || seen.has(id)) id = newHookId()
    seen.add(id)

    return {
      id,
      event,
      tool: isToolHookEvent(event) ? toolText : '',
      command,
      timeoutMs: Math.trunc(timeoutNumber),
      enabled: raw.enabled !== false
    }
  })
}
