import type { GitStatus } from '@shared/types'
import type { ThreadItem } from './thread'
import { subagentTasks } from './subagents'
import { commandSummary } from './tools'

/**
 * How long a command must run to be a background task at all.
 *
 * A background task is work that is still going while the reader is looking at
 * something else; a command that comes back in under two seconds was never that,
 * and the transcript already shows it. The same two seconds keep a `git status`
 * from flashing into the rail before its row would mean anything.
 */
const BACKGROUND_COMMAND_DELAY_MS = 2_000
/**
 * How long a finished task keeps its row.
 *
 * Claude Code's task list keeps a finished task for about half a minute and
 * then lets it go; the row is there so the reader sees how the command ended,
 * not to become a second transcript. The conversation itself keeps every command
 * and its output.
 */
export const BACKGROUND_COMMAND_LINGER_MS = 30_000
/**
 * A backstop for a pathological session.
 *
 * Rows now expire on their own, so the list stays short; this only stops a
 * conversation that finished hundreds of long commands inside one half-minute
 * from mounting every one of them. Running tasks are never dropped.
 */
const BACKGROUND_COMMAND_LIMIT = 60
const SUBAGENT_TASK_LIMIT = 8

/** How a shell command the conversation ran ended. */
export type BackgroundCommandStatus = 'running' | 'ok' | 'error' | 'aborted'

export interface BackgroundCommand {
  id: string
  /** The shell that ran it, so the row wears that tool's own glyph. */
  toolName: 'bash' | 'powershell'
  command: string
  label: string
  /** The state the row wears: running, or how it ended. */
  status: BackgroundCommandStatus
  /** When it started; the live elapsed clock reads from here. */
  startedAt?: number
  /** How long it ran, once it ended. */
  durationMs?: number
  /** The shell's exit code, when it reported one. */
  exitCode?: number
  /** When the row may appear: a live task only after the two-second grace. */
  visibleAt: number
  /** When a finished task leaves the rail; absent while it is still running. */
  expiresAt?: number
}

/** The word each task state wears, in the rail and in the task page. */
export const BACKGROUND_COMMAND_LABEL: Record<BackgroundCommandStatus, string> = {
  running: 'Running',
  ok: 'Completed',
  error: 'Failed',
  aborted: 'Stopped'
}

/**
 * The conversation's background tasks, oldest first.
 *
 * A task is a shell command that outlived the two-second grace: it is *running*
 * (so the reader can see it while it works), or it *ended* after at least that
 * long and keeps its outcome for `BACKGROUND_COMMAND_LINGER_MS`. A command that
 * came back sooner never enters the rail at all — that is the difference between
 * a background task and the command log the section used to be.
 */
export function listBackgroundCommands(items: readonly ThreadItem[]): BackgroundCommand[] {
  const commands: BackgroundCommand[] = []
  for (const item of items) {
    if (item.kind !== 'tool') continue
    if (item.toolName !== 'bash' && item.toolName !== 'powershell') continue
    // A call that was named and never ran is not a task the conversation used.
    if (item.status === 'proposed') continue
    const { command } = item.args
    if (typeof command !== 'string' || !command.trim()) continue
    const toolName = item.toolName

    if (item.status === 'running') {
      commands.push({
        id: item.id,
        toolName,
        command,
        label: commandSummary(command),
        status: 'running',
        startedAt: item.startedAt,
        visibleAt: item.startedAt !== undefined ? item.startedAt + BACKGROUND_COMMAND_DELAY_MS : 0
      })
      continue
    }

    // A finished command qualified only if it outlived the grace while it ran.
    // Without a duration it was never observed as a task (a quick replayed
    // command, or one whose timing Pi did not record): not a row.
    const durationMs = backgroundDuration(item)
    if (durationMs === undefined || durationMs < BACKGROUND_COMMAND_DELAY_MS) continue
    // The row leaves after the linger, so it needs the moment it ended.
    if (item.finishedAt === undefined) continue
    commands.push({
      id: item.id,
      toolName,
      command,
      label: commandSummary(command),
      status: item.status,
      durationMs,
      exitCode: item.exitCode,
      visibleAt: 0,
      expiresAt: item.finishedAt + BACKGROUND_COMMAND_LINGER_MS
    })
  }
  if (commands.length <= BACKGROUND_COMMAND_LIMIT) return commands
  // Keep the newest finished rows and every live one, in the conversation's order.
  const kept: BackgroundCommand[] = []
  let settledKept = 0
  for (let index = commands.length - 1; index >= 0; index -= 1) {
    const entry = commands[index]
    if (entry.status !== 'running') {
      if (settledKept >= BACKGROUND_COMMAND_LIMIT) continue
      settledKept += 1
    }
    kept.push(entry)
  }
  return kept.reverse()
}

/** How long a finished command ran, from the reading Pi recorded or its clock. */
function backgroundDuration(item: Extract<ThreadItem, { kind: 'tool' }>): number | undefined {
  if (typeof item.durationMs === 'number') return item.durationMs
  if (item.startedAt !== undefined && item.finishedAt !== undefined) {
    return Math.max(0, item.finishedAt - item.startedAt)
  }
  return undefined
}

/**
 * The rows a rail drawn at `now` shows.
 *
 * A live task appears once it has outlived the grace; a finished one stays for
 * the linger and then leaves. Both edges live here so they can be read without
 * a renderer.
 */
export function visibleBackgroundCommands(
  commands: readonly BackgroundCommand[],
  now: number
): BackgroundCommand[] {
  return commands.filter(
    (task) => task.visibleAt <= now && (task.expiresAt === undefined || now < task.expiresAt)
  )
}

/** Recent dispatched subagents, including their outcomes on session replay. */
export function listSubagentTasks(items: readonly ThreadItem[]) {
  return subagentTasks(items)
    .filter((task) => task.status !== 'proposed')
    .slice(-SUBAGENT_TASK_LIMIT)
}

/** One file the agent produced, addressed relative to the workspace root. */
export interface DeliverableFile {
  /** Path relative to the workspace root, with `/` separators. */
  path: string
  /** The path the file is opened with — absolute when the agent reported one. */
  target?: string
}

/** One row of the deliverables list. */
export interface Deliverable {
  /** The file name, which is what the row shows. */
  name: string
  /** The path relative to the workspace root, for the tooltip and the click. */
  path: string
  /** The folder — only when another produced file shares this name. */
  dir: string
  /** The path the file is opened with. */
  target?: string
}

/**
 * The produced files as one flat list, in the order the run touched them.
 *
 * The section answers "what did this run make", which is a list of files, not a
 * directory tree. A tree made every folder a row, hung a file one indent per
 * level, and turned an absolute path into a chain of `C:` → `Users` → `Facron`
 * rows — so the path is not shown at all: the name is the row, and the tooltip
 * and the click still carry the whole path. Only a name two files share has to
 * say which one it is, and then the folder earns its place.
 */
export function listDeliverables(files: readonly DeliverableFile[]): Deliverable[] {
  const rows = files.reduce<Deliverable[]>((list, file) => {
    const segments = file.path.split('/').filter(Boolean)
    if (!segments.length) return list
    const name = segments[segments.length - 1]
    // The same file can be written twice; the list shows it once.
    if (list.some((row) => row.path === file.path)) return list
    list.push({
      name,
      dir: segments.length > 1 ? segments.slice(0, -1).join('/') : '',
      path: file.path,
      target: file.target
    })
    return list
  }, [])

  const times = new Map<string, number>()
  for (const row of rows) times.set(row.name, (times.get(row.name) ?? 0) + 1)
  return rows.map((row) => (times.get(row.name) === 1 ? { ...row, dir: '' } : row))
}

/** How much the working tree changed, as the environment row shows it. */
export interface DiffSummary {
  /** Files with changes in the working tree. */
  files: number
  /** Lines added, when git reported them. */
  added: number
  /** Lines removed, when git reported them. */
  removed: number
  /** False when git reported no line counts, so only the file count is known. */
  hasLineStats: boolean
}

/**
 * The line counts of the working tree.
 *
 * Git only counts lines for tracked files, so a tree of new files has a file
 * count and no numbers — the row then says how many files changed instead of
 * claiming zero lines.
 */
export function summariseDiff(git: GitStatus | null | undefined): DiffSummary | null {
  if (!git?.isRepo) return null

  let added = 0
  let removed = 0
  let hasLineStats = false

  for (const file of git.files) {
    if (typeof file.added === 'number' || typeof file.removed === 'number') {
      hasLineStats = true
      added += file.added ?? 0
      removed += file.removed ?? 0
    }
  }

  return { files: git.files.length, added, removed, hasLineStats }
}
