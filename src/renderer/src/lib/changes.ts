import { type ThreadItem, type ToolItem } from './thread'
import { buildDiff, type DiffBlock } from './diff-fold'
import { fileToolPath, successfulFileTool } from './change-tools'

export {
  changedFilePaths,
  countChangedFiles,
  fileChangeTools,
  type ChangedFilePath
} from './change-tools'

export interface FileChange {
  path: string
  /** How the file was touched. */
  kind: 'edit' | 'write'
  /** Number of tool calls that touched this file. */
  edits: number
  diffs: DiffBlock[]
  /** The whole file content, for files that were created or overwritten. */
  content?: string
  /** Wall-clock time of the first change. */
  at: number
}

/**
 * Collect the files the agent changed during this session.
 *
 * Derived from the tool calls in the thread, so the session file on disk stays
 * the single source of truth.
 *
 * A line diff is the expensive part, and the reducer replaces a tool node
 * instead of mutating it (`patchTool`), so a node's diffs are built once and
 * kept under the node itself. When a successful write invalidates the list,
 * earlier edits still reuse their blocks. An edit whose arguments changed is
 * a new object, so its entry is rebuilt automatically.
 */
const editDiffs = new WeakMap<ToolItem, FileChange['diffs']>()

function diffsOfEdit(item: ToolItem): FileChange['diffs'] {
  const cached = editDiffs.get(item)
  if (cached) return cached
  const edits = (item.args.edits as { oldText?: string; newText?: string }[] | undefined) ?? []
  const built = edits
    .map((edit) => buildDiff(edit?.oldText ?? '', edit?.newText ?? ''))
    .filter((block) => block.rows.length > 0)
  editDiffs.set(item, built)
  return built
}

export function collectChanges(items: readonly ThreadItem[]): FileChange[] {
  const changes = new Map<string, FileChange>()

  for (const item of items) {
    if (!successfulFileTool(item)) continue
    const path = fileToolPath(item.args)
    if (!path) continue

    const existing = changes.get(path)
    const diffs = item.toolName === 'edit' ? diffsOfEdit(item) : []

    const content =
      item.toolName === 'write' && typeof item.args.content === 'string'
        ? item.args.content
        : existing?.content

    if (existing) {
      existing.kind = item.toolName
      existing.edits += 1
      if (diffs.length > 0) existing.diffs.push(...diffs)
      existing.content = content
      continue
    }

    changes.set(path, {
      path,
      kind: item.toolName,
      edits: 1,
      // The cached array belongs to the node; the change gets its own list so
      // no caller can grow the cache by mutating it.
      diffs: diffs.slice(),
      content,
      at: item.timestamp
    })
  }

  return Array.from(changes.values()).sort((a, b) => a.at - b.at)
}
