import { ASK_USER_TOOL_NAME, SKILL_TOOL_NAME } from '@shared/types'

/**
 * Tools known to stay inside the local Pi session and Pi Desktop bookkeeping.
 * Unknown extension tools are external by default: their results may include
 * account data, pages or delegated work that should not enter future prompts.
 */
export const LOCAL_BUILTIN_TOOL_NAMES = [
  'read',
  'write',
  'edit',
  'bash',
  'powershell',
  'grep',
  'find',
  'ls'
] as const

export const EXTERNAL_TOOL_OVERRIDE_ENTRY = 'pi-desktop-external-tool-override'
export const EXTERNAL_CONTEXT_ENTRY = 'pi-desktop-external-context'
export const EXTERNAL_CONTEXT_CHECKED_ENTRY = 'pi-desktop-external-context-checked'
export const EXTERNAL_CONTEXT_UNKNOWN_ENTRY = 'pi-desktop-external-context-unknown'
/** Bump when classification rules change so cold readers can reject stale checks. */
export const EXTERNAL_CONTEXT_CLASSIFICATION_VERSION = 2

export const LOCAL_TOOL_NAMES = [
  ...LOCAL_BUILTIN_TOOL_NAMES,
  'desktop_goal_finish',
  'desktop_todo',
  // Creating a scheduled task is Pi Desktop bookkeeping, like the todo list:
  // it reads and writes the app's own task file, not outside context.
  'desktop_schedule',
  // Loading a skill reads a local instruction file; it is not outside context.
  SKILL_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  'exit_plan_mode'
] as const

const LOCAL_TOOL_NAME_SET = new Set<string>(LOCAL_TOOL_NAMES)

export function isExternalToolName(name: unknown): boolean {
  return typeof name !== 'string' || !LOCAL_TOOL_NAME_SET.has(name)
}
