import type { DiffRow } from './diff-fold'

/** One line of a side-by-side diff. Either side may be empty. */
export interface SplitRow {
  left: { line: number | null; text: string; kind: 'del' | 'ctx' } | null
  right: { line: number | null; text: string; kind: 'add' | 'ctx' } | null
  /** Set when the row stands for a collapsed run of unchanged lines. */
  gap?: { count: number; key: string }
}

/** Count every paired line, but only build cells for the requested page. */
export function splitDiffPage(blocks: DiffRow[][], limit: number) {
  const visible: SplitRow[][] = []
  let height = 0
  for (const rows of blocks) {
    const page: SplitRow[] = []
    if (height < limit) visible.push(page)
    let index = 0
    while (index < rows.length) {
      const row = rows[index]
      if (row.kind === 'gap' || row.kind === 'ctx') {
        if (height < limit) {
          page.push(row.kind === 'gap'
            ? { left: null, right: null, gap: { count: row.hidden.length, key: row.key } }
            : {
                left: { line: row.oldLine, text: row.text, kind: 'ctx' },
                right: { line: row.newLine, text: row.text, kind: 'ctx' }
              })
        }
        height += 1
        index += 1
        continue
      }

      // Pair by position inside a change run. Its right side may start
      // thousands of source lines beyond the last visible left cell.
      const oldStart = index
      while (index < rows.length && rows[index].kind === 'del') index += 1
      const newStart = index
      while (index < rows.length && rows[index].kind === 'add') index += 1
      const removed = newStart - oldStart
      const added = index - newStart
      const runHeight = Math.max(removed, added)
      const shown = Math.min(runHeight, limit - height)
      for (let line = 0; line < shown; line += 1) {
        const left = line < removed ? rows[oldStart + line] : null
        const right = line < added ? rows[newStart + line] : null
        page.push({
          left: left ? { line: left.oldLine, text: left.text, kind: 'del' } : null,
          right: right ? { line: right.newLine, text: right.text, kind: 'add' } : null
        })
      }
      height += runHeight
    }
  }
  return { visible, hiddenRows: Math.max(0, height - limit) }
}

export function buildSplitDiff(rows: DiffRow[]): SplitRow[] {
  return splitDiffPage([rows], Infinity).visible[0]
}
