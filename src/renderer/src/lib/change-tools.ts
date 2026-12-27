import { previousThreadSnapshot, type ThreadItem, type ToolItem } from './thread'

function pathOf(args: Record<string, unknown> | undefined): string {
  if (!args) return ''
  const value = args.path
  return typeof value === 'string' ? value : ''
}

export function successfulFileTool(
  item: ThreadItem | undefined
): item is ToolItem & { toolName: 'edit' | 'write' } {
  return (
    item?.kind === 'tool' &&
    item.status === 'ok' &&
    (item.toolName === 'edit' || item.toolName === 'write')
  )
}

export function fileToolPath(args: Record<string, unknown> | undefined): string {
  return pathOf(args)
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
