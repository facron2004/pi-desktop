import { previousThreadSnapshot, type ThreadItem, type ToolItem } from './thread'
import { buildDiff, type DiffBlock } from './diff-fold'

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

function pathOf(args: Record<string, unknown> | undefined): string {
  if (!args) return ''
  const value = args.path
  return typeof value === 'string' ? value : ''
}

function successfulFileTool(item: ThreadItem | undefined): item is ToolItem & { toolName: 'edit' | 'write' } {
  return item?.kind === 'tool' && item.status === 'ok' &&
    (item.toolName === 'edit' || item.toolName === 'write')
}

const fileTools = new WeakMap<readonly ThreadItem[], readonly ToolItem[]>()

/**
 * The rail and Inspector subscribe to this slice of the live transcript.
 * A command or child reporting progress leaves both lists mounted as they are.
 * Check both sides of replacements so a removed edit also invalidates the slice.
 * Replay and snapshots with no cached predecessor take the full filter.
 */
export function fileChangeTools(items: readonly ThreadItem[]): readonly ToolItem[] {
  const cached = fileTools.get(items)
  if (cached) return cached
  const previous = previousThreadSnapshot(items)
  if (previous) {
    const { base, firstChangedIndex } = previous
    const tools = fileTools.get(base)
    if (tools) {
      const end = Math.max(base.length, items.length)
      let index = firstChangedIndex
      for (; index < end; index++) {
        if (base[index] === items[index]) continue
        if (successfulFileTool(base[index]) || successfulFileTool(items[index])) break
      }
      if (index === end) {
        fileTools.set(items, tools)
        return tools
      }
    }
  }
  const tools = items.filter(successfulFileTool)
  fileTools.set(items, tools)
  return tools
}

/** Count distinct files changed by successful edit/write tool calls without building diffs. */
export function countChangedFiles(items: readonly ThreadItem[]): number {
  const paths = new Set<string>()

  for (const item of items) {
    if (!successfulFileTool(item)) continue
    const path = pathOf(item.args)
    if (path) paths.add(path)
  }

  return paths.size
}

export interface ChangedFilePath {
  path: string
  /** Wall-clock time of the first change. */
  at: number
}

/**
 * The changed files without their diffs.
 *
 * The task rail only needs the paths; building a line diff for every edit on
 * every animation frame is pure waste while the agent is working. Anything
 * that shows the diff itself can call `collectChanges` instead.
 *
 * A generated picture is not one of these: the transcript already shows the
 * picture itself, so listing the file again as an artifact of the turn (in the
 * 产物 card and the rail's deliverables) only repeated the answer.
 */
export function changedFilePaths(items: readonly ThreadItem[]): ChangedFilePath[] {
  const changes = new Map<string, ChangedFilePath>()

  for (const item of items) {
    if (!successfulFileTool(item)) continue
    const path = pathOf(item.args)
    if (!path) continue
    if (!changes.has(path)) changes.set(path, { path, at: item.timestamp })
  }

  return Array.from(changes.values()).sort((a, b) => a.at - b.at)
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
    const path = pathOf(item.args)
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
