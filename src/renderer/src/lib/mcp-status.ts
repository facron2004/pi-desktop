import type { McpServerInfo, McpServerState, McpServerStatus, McpStatusReport } from '@shared/types'

type Translate = (text: string) => string

/**
 * The connection check the reader last ran, per project.
 *
 * The MCP page is a settings page and unmounts when the reader moves on, so a
 * check that took a minute must not leave with it. The cache lives for the app
 * run only: a status is a reading of the network, and one from yesterday is
 * not a status. The check button is the door that refreshes it.
 */
const reports = new Map<string, McpStatusReport>()
const errors = new Map<string, string>()
const autoChecked = new Set<string>()
const listeners = new Map<string, Set<() => void>>()

export type McpStatusKey = string

function publish(projectKey: McpStatusKey): void {
  const set = listeners.get(projectKey)
  if (!set) return
  for (const listener of set) listener()
}

export function readCachedMcpStatus(projectKey: McpStatusKey): McpStatusReport | null {
  return reports.get(projectKey) ?? null
}

/** Why the last check did not answer, kept beside the last good reading. */
export function readCachedMcpStatusError(projectKey: McpStatusKey): string | null {
  return errors.get(projectKey) ?? null
}

export function rememberMcpStatus(projectKey: McpStatusKey, report: McpStatusReport): void {
  reports.set(projectKey, report)
  errors.delete(projectKey)
  publish(projectKey)
}

export function rememberMcpStatusError(projectKey: McpStatusKey, message: string): void {
  errors.set(projectKey, message)
  publish(projectKey)
}

/**
 * Watch one project's reading.
 *
 * The check outlives the page that started it, so a remounted page learns the
 * answer here instead of waiting for a second `pi mcp list`.
 */
export function subscribeMcpStatus(projectKey: McpStatusKey, listener: () => void): () => void {
  const set = listeners.get(projectKey) ?? new Set<() => void>()
  set.add(listener)
  listeners.set(projectKey, set)
  return () => {
    set.delete(listener)
    if (!set.size) listeners.delete(projectKey)
  }
}

/**
 * Whether this project's first look at the MCP page should check on its own.
 *
 * One check per project per app run: reopening the page paints the kept
 * reading, and the button re-checks by hand. Auto-probing on every open would
 * spawn every enabled server each time a settings page is visited.
 */
export function takeMcpStatusAutoCheck(projectKey: McpStatusKey): boolean {
  if (autoChecked.has(projectKey)) return false
  autoChecked.add(projectKey)
  return true
}

/** Drop one server's reading, for when its enabled switch changed what a check sees. */
export function forgetMcpServerStatus(projectKey: McpStatusKey, name: string): McpStatusReport | null {
  const report = reports.get(projectKey)
  if (!report) return null
  const next = { ...report, servers: report.servers.filter((server) => server.name !== name) }
  reports.set(projectKey, next)
  publish(projectKey)
  return next
}

export function mcpStatusOf(
  report: McpStatusReport | null,
  name: string
): McpServerStatus | undefined {
  return report?.servers.find((server) => server.name === name)
}

/**
 * The reading that belongs to one configured row, if any.
 *
 * A status is only about the server the row describes: the same name in a
 * different config file is a different server, and a reading Pi took before
 * the enabled switch moved is not about the row on screen. `pi mcp list` reads
 * the project file only when Pi's own trust store trusts the folder — which
 * this app never writes — so a project row can legitimately have no reading
 * while the global one has.
 */
export function mcpStatusForServer(
  report: McpStatusReport | null,
  server: Pick<McpServerInfo, 'name' | 'enabled' | 'scope' | 'overrideOnly'>
): McpServerStatus | undefined {
  const status = report?.servers.find((candidate) => candidate.name === server.name)
  if (!status || status.enabled !== server.enabled) return undefined
  if (server.scope === 'user') {
    return status.source === 'user' && !status.override ? status : undefined
  }
  if (server.scope === 'project') {
    return status.source === 'project' ? status : undefined
  }
  // `both`: a full project entry replaces the user entry, while an
  // override-only entry keeps Pi's global one and marks it with the project
  // file that overrode it. A missing mark means Pi never read that file.
  return server.overrideOnly
    ? status.source === 'user' && status.override
      ? status
      : undefined
    : status.source === 'project'
      ? status
      : undefined
}

const STATE_LABELS: Record<McpServerState, string> = {
  connected: 'Connected',
  connecting: 'Connecting',
  'needs-auth': 'Needs sign-in',
  failed: 'Failed',
  disconnected: 'Disconnected',
  closed: 'Closed',
  disabled: 'Disabled',
  unknown: 'Unknown'
}

export function mcpStateLabel(state: McpServerState, t: Translate): string {
  return t(STATE_LABELS[state] ?? STATE_LABELS.unknown)
}

/** The lamp's colour, in the vocabulary `status-signal.css` already speaks. */
export type McpSignalState = 'ok' | 'error' | 'warn' | 'running' | 'aborted'

/**
 * A traffic light, not a colour scale: green means it is up, amber means it
 * needs the reader (sign-in, a dropped connection, one still connecting), red
 * means it failed, and grey means there is nothing to connect to.
 */
export function mcpSignalOf(state: McpServerState): McpSignalState {
  switch (state) {
    case 'connected':
      return 'ok'
    case 'failed':
      return 'error'
    case 'needs-auth':
    case 'disconnected':
      return 'warn'
    case 'connecting':
      return 'running'
    default:
      return 'aborted'
  }
}

/** Only the tests need this; the app keeps the readings to the end of the run. */
export function resetMcpStatusCacheForTests(): void {
  reports.clear()
  errors.clear()
  autoChecked.clear()
  listeners.clear()
}
