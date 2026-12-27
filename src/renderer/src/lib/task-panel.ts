import type { GitStatus } from '@shared/types'
import type { ThreadItem, ToolItem } from './thread'
import { isDelegationTool, subagentCallOf, type SubagentTreeTask } from './subagents'
import { changedFilePaths } from './change-tools'
import { isArtifactName } from './files'
import { relativePath, resolveAgainst } from './path'

const SUBAGENT_TASK_LIMIT = 8

/** Recent dispatched subagents, including their outcomes on session replay. */
export function listSubagentTasks(items: readonly ThreadItem[]): SubagentTreeTask[] {
  // The cutoff can fall inside a parallel batch. Walk both levels backwards
  // and restore transcript order once we have the eight rows the rail shows.
  const recent: SubagentTreeTask[] = []
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.kind !== 'tool' || !isDelegationTool(item.toolName)) continue
    const { tasks } = subagentCallOf(item)
    for (let j = tasks.length - 1; j >= 0; j--) {
      if (tasks[j].status === 'proposed') continue
      recent.push(tasks[j])
      if (recent.length === SUBAGENT_TASK_LIMIT) return recent.reverse()
    }
  }
  return recent.reverse()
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
  const rows: Deliverable[] = []
  const seen = new Set<string>()
  const times = new Map<string, number>()
  for (const file of files) {
    if (seen.has(file.path)) continue
    const segments = file.path.split('/').filter(Boolean)
    if (!segments.length) continue
    seen.add(file.path)
    const name = segments[segments.length - 1]
    times.set(name, (times.get(name) ?? 0) + 1)
    rows.push({
      name,
      dir: segments.length > 1 ? segments.slice(0, -1).join('/') : '',
      path: file.path,
      target: file.target
    })
  }
  for (const row of rows) {
    if (times.get(row.name) === 1) row.dir = ''
  }
  return rows
}

/**
 * What one turn produced, addressed the way the rail's deliverables are.
 *
 * The same projection feeds the rail (the whole conversation) and the closing
 * artifacts card (one turn), so a file's name, folder and open target cannot
 * disagree between the two.
 */
export function deliverablesOfTurn(
  items: readonly ToolItem[],
  workspacePath?: string
): Deliverable[] {
  const files = changedFilePaths(items).map((change) => {
    const relative = relativePath(workspacePath ?? '', change.path).replace(/\\/g, '/')
    return {
      path: relative,
      target: relative === change.path ? change.path : resolveAgainst(workspacePath, change.path)
    }
  })
  return listDeliverables(files)
}

/**
 * The documents and pictures a turn wrote — the artifact card's list.
 *
 * An artifact is what a reader opens (a report, a page, a picture the run
 * wrote), not a source file the run wrote or edited: those are the change
 * card's rows, and the rail's deliverables are the wider list of every
 * produced file. Only a successful `write` produces one, so an edited document
 * is a change rather than a new artifact. **A generated picture is not one
 * either**: the transcript draws the picture itself, so repeating its file in
 * the card only repeated the answer.
 */
export function artifactsOfTurn(
  items: readonly ToolItem[],
  workspacePath?: string
): Deliverable[] {
  const files: DeliverableFile[] = []
  for (const item of items) {
    if (item.status !== 'ok' || item.toolName !== 'write') continue
    const raw = item.args?.path
    if (typeof raw !== 'string' || !raw) continue
    const name = raw.split(/[\\/]/).filter(Boolean).pop() ?? ''
    if (!isArtifactName(name)) continue
    const relative = relativePath(workspacePath ?? '', raw).replace(/\\/g, '/')
    files.push({
      path: relative,
      target: relative === raw ? raw : resolveAgainst(workspacePath, raw)
    })
  }
  return listDeliverables(files)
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
