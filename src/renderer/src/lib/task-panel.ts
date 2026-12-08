import type { GitStatus } from '@shared/types'
import type { ThreadItem } from './thread'
import { subagentTasks } from './subagents'
import { commandSummary } from './tools'

const BACKGROUND_COMMAND_DELAY_MS = 2_000
/**
 * How many finished commands the rail keeps behind the running ones.
 *
 * The section is the conversation's own record of what it ran, so it keeps them
 * all in principle; a very long session would otherwise mount hundreds of rows
 * in a narrow column, so the oldest finished ones fall off the front. Running
 * commands are never dropped.
 */
const BACKGROUND_COMMAND_LIMIT = 60
const SUBAGENT_TASK_LIMIT = 8

/** How a shell command the conversation ran ended. */
export type BackgroundCommandStatus = 'running' | 'ok' | 'error' | 'aborted'

export interface BackgroundCommand {
  id: string
  command: string
  label: string
  /** The state the row wears: running, or how it ended. */
  status: BackgroundCommandStatus
  /** When the row may appear: finished rows at once, a running one after the grace delay. */
  visibleAt: number
}

/**
 * Every shell command the conversation ran, oldest first.
 *
 * This used to hold only what was *running*, so a task disappeared the moment it
 * finished and the section emptied itself as the work completed — the reader
 * could no longer see what the run had done. The conversation's own record keeps
 * them, and the row's status is what tells a live command from a finished one.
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
    const status: BackgroundCommandStatus = item.status
    commands.push({
      id: item.id,
      command,
      label: commandSummary(command),
      status,
      // A finished command is worth showing at once; a live one waits out the
      // grace so a two-second `git status` never flashes into the rail.
      visibleAt:
        status === 'running' && item.startedAt !== undefined
          ? item.startedAt + BACKGROUND_COMMAND_DELAY_MS
          : 0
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
