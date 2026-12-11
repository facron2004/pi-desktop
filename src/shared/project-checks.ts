export const MAX_PROJECT_CHECKS = 12
export const MAX_CHECK_NAME_LENGTH = 80
export const MAX_CHECK_COMMAND_LENGTH = 2000

export interface ProjectCheck {
  id: string
  name: string
  command: string
}

export interface ProjectCheckResult {
  runId: string
  status: 'running' | 'stopping' | 'stopped' | 'passed' | 'failed' | 'stale'
  staleReason?: 'changedDuringRun' | 'changedAfterRun' | 'unverified'
  startedAt: number
  finishedAt?: number
  exitCode?: number | null
}

export interface ProjectCheckLog {
  output: string
  truncated: boolean
}

export interface ProjectCheckBatch {
  runId: string
  queuedIds: string[]
  stopping: boolean
}

export interface ProjectChecksSnapshot {
  results: Record<string, ProjectCheckResult>
  batch?: ProjectCheckBatch
}

/** Validate saved settings, including hand-edited files and renderer patches. */
export function normalizeProjectChecks(value: unknown): ProjectCheck[] {
  if (!Array.isArray(value)) return []
  const checks = new Map<string, ProjectCheck>()
  for (const item of value.slice(0, MAX_PROJECT_CHECKS)) {
    if (!item || typeof item.id !== 'string' || !/^[\w-]{1,64}$/.test(item.id) ||
        typeof item.name !== 'string' || typeof item.command !== 'string') continue
    const { id } = item
    const name = item.name.trim()
    const command = item.command.trim()
    if (!name || name.length > MAX_CHECK_NAME_LENGTH || !command ||
        command.length > MAX_CHECK_COMMAND_LENGTH || /[\r\n\0]/.test(command)) continue
    if (!checks.has(id)) checks.set(id, { id, name, command })
  }
  return [...checks.values()]
}
