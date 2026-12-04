import { diffLines } from 'diff'

/** Unchanged lines kept on each side of a change. */
export const CONTEXT_LINES = 3

/** A collapsed run has to hide at least this many lines to be worth a click. */
const MIN_GAP_LINES = 3

/**
 * How much line diffing one file may cost before the pane gives up.
 *
 * jsdiff aligns lines with a Myers diff: its cost grows with the number of
 * edits, so two halves of a wholly rewritten file are the worst case —
 * measured at 3.1 s for 4 000 lines and about 8 s for 8 000, and it grows
 * quadratically from there. `git:fileDiff` caps each side at 512 KB, which is
 * still tens of thousands of short lines, and this runs in the renderer: a
 * file a formatter or a script rewrote would lock the window (the conversation
 * included) until the diff finished. A time budget is the right shape for a
 * pair that does share lines — a large file with a few changes still aligns
 * in milliseconds because the common prefix and suffix are trimmed. A pair
 * that shares almost none is answered by the linear replacement below, which
 * is one pass over the lines; the budget only decides how long Myers may try
 * to be exact before those passes take over.
 */
export const DIFF_TIME_BUDGET_MS = 1_000

/**
 * How long Myers gets before the linear passes take over.
 *
 * Long enough for the shape it is best at — every "a few edits in a large
 * file" reading measured is under 10 ms, even at 46 000 lines — and short
 * enough that a rewritten file does not pay a visible fraction of a second
 * before the pass that can answer it. See `buildDiff`.
 */
const QUICK_MYERS_MS = 60

/**
 * Below this, Myers is cheaper than the bookkeeping of a linear replacement,
 * and its result is what the small-file tests pin.
 */
const LINEAR_REPLACE_MIN_LINES = 1_500

/**
 * A line repeated this often is a blank, a brace or a banner, not content.
 * Two rewritten files still share those, and matching them is exactly what
 * makes Myers explore the whole edit graph.
 */
const NOISE_LINE_CAP = 32

/** Content lines the smaller side must have before a replacement is worth it. */
const LINEAR_REPLACE_MIN_CONTENT = 1_000

/**
 * Split the way `diffLines` does, so a line token keeps its own newline.
 *
 * Equality is on that token: a CRLF line is not an LF line. The row's text
 * drops only the final `\n`, so a CRLF line keeps its `\r` (see
 * `visibleLine`).
 */
function lineTokens(value: string): string[] {
  if (!value) return []
  const parts = value.split(/(\n|\r\n)/)
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop()
  const tokens: string[] = []
  for (let index = 0; index < parts.length; index += 1) {
    if (index % 2 === 1) tokens[tokens.length - 1] += parts[index]
    else tokens.push(parts[index])
  }
  return tokens
}

/**
 * The text a row carries.
 *
 * Only the line's own trailing `\n` comes off. A CRLF line keeps its `\r`,
 * because that `\r` is what the hunk patch writes back to disk: `git apply`
 * matches the file's line endings, and the rows a Myers diff has always
 * produced carry it (`part.value.split('\n')` leaves `line\r`). Dropping it
 * here made "Copy this hunk" and "Revert this hunk" fail to apply on a CRLF
 * file whose diff took a linear pass — and made the two halves of one diff
 * disagree about the same line.
 */
function visibleLine(token: string): string {
  return token.endsWith('\n') ? token.slice(0, -1) : token
}

function lineFrequencies(tokens: readonly string[]): Map<string, number> {
  const freq = new Map<string, number>()
  for (const token of tokens) freq.set(token, (freq.get(token) ?? 0) + 1)
  return freq
}

/**
 * The rows of a wholesale replacement: every old line removed, then every new
 * line added.
 *
 * That is exactly the Myers result when the two sides share no line. When a
 * handful of content lines do match, Myers would weave them in and spend
 * seconds deciding where; the pane would then hit its budget and show nothing.
 * Replacing the whole file is the reading a rewrite already has, and it is
 * available in one pass.
 */
function replacementRows(oldTokens: readonly string[], newTokens: readonly string[]): DiffRow[] {
  const rows: DiffRow[] = new Array(oldTokens.length + newTokens.length)
  for (let index = 0; index < oldTokens.length; index += 1) {
    rows[index] = {
      kind: 'del',
      oldLine: index + 1,
      newLine: null,
      text: visibleLine(oldTokens[index])
    }
  }
  for (let index = 0; index < newTokens.length; index += 1) {
    rows[oldTokens.length + index] = {
      kind: 'add',
      oldLine: null,
      newLine: index + 1,
      text: visibleLine(newTokens[index])
    }
  }
  return rows
}

/**
 * A large rewrite, answered without Myers.
 *
 * Returns null when the two sides share enough content that the ordinary
 * alignment is the right one — including a large file with a few edits, which
 * Myers already finishes quickly. The check itself is a pair of frequency
 * maps: linear in the lines, and the reason a 4 000-line rewrite no longer
 * takes the 3 seconds measured above.
 */
function linearReplacement(oldText: string, newText: string): DiffRow[] | null {
  if (oldText === newText) return null
  if (oldText.length < 4_000 || newText.length < 4_000) return null
  const oldTokens = lineTokens(oldText)
  const newTokens = lineTokens(newText)
  const smaller = oldTokens.length <= newTokens.length ? oldTokens : newTokens
  const largerFreq = lineFrequencies(oldTokens.length <= newTokens.length ? newTokens : oldTokens)
  if (smaller.length < LINEAR_REPLACE_MIN_LINES) return null
  const smallerFreq = lineFrequencies(smaller)
  const consumed = new Map<string, number>()
  let content = 0
  let overlap = 0
  for (const token of smaller) {
    const count = smallerFreq.get(token) ?? 0
    const other = largerFreq.get(token) ?? 0
    if (count > NOISE_LINE_CAP || other > NOISE_LINE_CAP) continue
    content += 1
    if (other === 0) continue
    const used = consumed.get(token) ?? 0
    if (used >= other) continue
    consumed.set(token, used + 1)
    overlap += 1
  }
  // Under a twentieth of the content is shared. At that ratio the edit graph
  // is the size of the file, which is the shape that blows the budget.
  if (content < LINEAR_REPLACE_MIN_CONTENT || overlap * 20 >= content) return null
  return replacementRows(oldTokens, newTokens)
}

/** A gap this small is cheaper to hand to Myers than to split again. */
const ANCHOR_MYERS_MAX_LINES = 80

interface LineAnchor {
  oldIndex: number
  newIndex: number
}

/**
 * Lines that occur once on each side, kept in an order both sides agree on.
 *
 * The longest increasing run of those positions is a common subsequence Myers
 * would have to discover by searching. Everything between two anchors is a
 * smaller problem. A 4 000-line file that kept every fifth line measured
 * 1 754 ms in Myers and 3 200 additions; the anchors name those kept lines
 * immediately.
 */
function increasingAnchors(anchors: readonly LineAnchor[]): LineAnchor[] {
  const piles: number[] = []
  const pileAt: number[] = []
  const previous = new Array<number>(anchors.length).fill(-1)
  for (let index = 0; index < anchors.length; index += 1) {
    const value = anchors[index].newIndex
    let lo = 0
    let hi = piles.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (piles[mid] < value) lo = mid + 1
      else hi = mid
    }
    previous[index] = lo > 0 ? pileAt[lo - 1] : -1
    if (lo === piles.length) {
      piles.push(value)
      pileAt.push(index)
    } else {
      piles[lo] = value
      pileAt[lo] = index
    }
  }
  const ordered: LineAnchor[] = []
  let cursor = pileAt.length > 0 ? pileAt[pileAt.length - 1] : -1
  while (cursor >= 0) {
    ordered.push(anchors[cursor])
    cursor = previous[cursor]
  }
  ordered.reverse()
  return ordered
}

function anchorsBetween(
  oldTokens: readonly string[],
  oldFrom: number,
  oldTo: number,
  newTokens: readonly string[],
  newFrom: number,
  newTo: number
): LineAnchor[] {
  const oldCount = new Map<string, number>()
  for (let index = oldFrom; index < oldTo; index += 1) {
    const token = oldTokens[index]
    oldCount.set(token, (oldCount.get(token) ?? 0) + 1)
  }
  const newCount = new Map<string, number>()
  for (let index = newFrom; index < newTo; index += 1) {
    const token = newTokens[index]
    newCount.set(token, (newCount.get(token) ?? 0) + 1)
  }
  const newAt = new Map<string, number>()
  for (let index = newFrom; index < newTo; index += 1) {
    const token = newTokens[index]
    if (newCount.get(token) === 1 && oldCount.get(token) === 1) newAt.set(token, index)
  }
  if (newAt.size === 0) return []
  const found: LineAnchor[] = []
  for (let index = oldFrom; index < oldTo; index += 1) {
    const at = newAt.get(oldTokens[index])
    if (at !== undefined) found.push({ oldIndex: index, newIndex: at })
  }
  return increasingAnchors(found)
}

function sharesToken(
  oldTokens: readonly string[],
  oldFrom: number,
  oldTo: number,
  newTokens: readonly string[],
  newFrom: number,
  newTo: number
): boolean {
  const oldSpan = oldTo - oldFrom
  const newSpan = newTo - newFrom
  if (oldSpan === 0 || newSpan === 0) return false
  const oldIsSmaller = oldSpan <= newSpan
  const set = new Set<string>()
  const setFrom = oldIsSmaller ? oldFrom : newFrom
  const setTo = oldIsSmaller ? oldTo : newFrom + newSpan
  const setTokens = oldIsSmaller ? oldTokens : newTokens
  const probeFrom = oldIsSmaller ? newFrom : oldFrom
  const probeTo = oldIsSmaller ? newTo : oldTo
  const probeTokens = oldIsSmaller ? newTokens : oldTokens
  for (let index = setFrom; index < setTo; index += 1) set.add(setTokens[index])
  for (let index = probeFrom; index < probeTo; index += 1) {
    if (set.has(probeTokens[index])) return true
  }
  return false
}

function appendKind(
  rows: DiffRow[],
  tokens: readonly string[],
  from: number,
  to: number,
  kind: 'add' | 'del',
  oldLine: number,
  newLine: number
): { oldLine: number; newLine: number } {
  for (let index = from; index < to; index += 1) {
    if (kind === 'del') {
      rows.push({ kind: 'del', oldLine, newLine: null, text: visibleLine(tokens[index]) })
      oldLine += 1
    } else {
      rows.push({ kind: 'add', oldLine: null, newLine, text: visibleLine(tokens[index]) })
      newLine += 1
    }
  }
  return { oldLine, newLine }
}

function appendMyers(
  rows: DiffRow[],
  oldText: string,
  newText: string,
  oldLine: number,
  newLine: number,
  budgetMs: number
): { oldLine: number; newLine: number } | null {
  const parts = diffLines(oldText, newText, { timeout: Math.max(1, budgetMs) })
  if (!parts) return null
  for (const part of parts) {
    const lines = part.value.split('\n')
    if (lines[lines.length - 1] === '') lines.pop()
    for (const line of lines) {
      if (part.added) {
        rows.push({ kind: 'add', oldLine: null, newLine, text: line })
        newLine += 1
      } else if (part.removed) {
        rows.push({ kind: 'del', oldLine, newLine: null, text: line })
        oldLine += 1
      } else {
        rows.push({ kind: 'ctx', oldLine, newLine, text: line })
        oldLine += 1
        newLine += 1
      }
    }
  }
  return { oldLine, newLine }
}

/**
 * Align one region. Returns null when the only remaining tool is Myers and
 * the budget is already spent — the caller throws the partial rows away.
 */
function alignRegion(
  rows: DiffRow[],
  oldTokens: readonly string[],
  oldFrom: number,
  oldTo: number,
  newTokens: readonly string[],
  newFrom: number,
  newTo: number,
  oldLine: number,
  newLine: number,
  deadline: number,
  depth: number
): { oldLine: number; newLine: number } | null {
  if (oldFrom === oldTo && newFrom === newTo) return { oldLine, newLine }
  if (oldFrom === oldTo) return appendKind(rows, newTokens, newFrom, newTo, 'add', oldLine, newLine)
  if (newFrom === newTo) return appendKind(rows, oldTokens, oldFrom, oldTo, 'del', oldLine, newLine)
  // No line in common: Myers' answer is the replacement, and it is exact.
  if (!sharesToken(oldTokens, oldFrom, oldTo, newTokens, newFrom, newTo)) {
    const removed = appendKind(rows, oldTokens, oldFrom, oldTo, 'del', oldLine, newLine)
    return appendKind(rows, newTokens, newFrom, newTo, 'add', removed.oldLine, removed.newLine)
  }
  const oldSpan = oldTo - oldFrom
  const newSpan = newTo - newFrom
  const small = oldSpan <= ANCHOR_MYERS_MAX_LINES && newSpan <= ANCHOR_MYERS_MAX_LINES
  if (!small && depth < 6) {
    const anchors = anchorsBetween(oldTokens, oldFrom, oldTo, newTokens, newFrom, newTo)
    // A region whose kept lines are a sliver of it is not worth cutting: Myers
    // answers it cheaply, and a cut there would turn a small move into a
    // replacement (see `anchoredReplacement`).
    if (anchors.length * 20 >= Math.min(oldSpan, newSpan)) {
      let cursorOld = oldFrom
      let cursorNew = newFrom
      let lines = { oldLine, newLine }
      for (const anchor of anchors) {
        const gap = alignRegion(
          rows,
          oldTokens,
          cursorOld,
          anchor.oldIndex,
          newTokens,
          cursorNew,
          anchor.newIndex,
          lines.oldLine,
          lines.newLine,
          deadline,
          depth + 1
        )
        if (!gap) return null
        rows.push({
          kind: 'ctx',
          oldLine: gap.oldLine,
          newLine: gap.newLine,
          text: visibleLine(oldTokens[anchor.oldIndex])
        })
        lines = { oldLine: gap.oldLine + 1, newLine: gap.newLine + 1 }
        cursorOld = anchor.oldIndex + 1
        cursorNew = anchor.newIndex + 1
      }
      return alignRegion(
        rows,
        oldTokens,
        cursorOld,
        oldTo,
        newTokens,
        cursorNew,
        newTo,
        lines.oldLine,
        lines.newLine,
        deadline,
        depth + 1
      )
    }
  }
  const budget = deadline - Date.now()
  if (budget <= 0) return null
  return appendMyers(
    rows,
    oldTokens.slice(oldFrom, oldTo).join(''),
    newTokens.slice(newFrom, newTo).join(''),
    oldLine,
    newLine,
    budget
  )
}

/**
 * A large file whose kept lines are unique on both sides.
 *
 * Returns null when there is no such line, so the caller falls through to
 * Myers. Returns a degraded block when a leftover region still needs Myers
 * and the budget is gone — the rows built so far are discarded.
 */
function anchoredReplacement(oldText: string, newText: string, budgetMs: number): DiffBlock | null {
  if (oldText === newText) return null
  if (oldText.length < 4_000 || newText.length < 4_000) return null
  const oldTokens = lineTokens(oldText)
  const newTokens = lineTokens(newText)
  if (oldTokens.length < LINEAR_REPLACE_MIN_LINES && newTokens.length < LINEAR_REPLACE_MIN_LINES) return null
  const anchors = anchorsBetween(oldTokens, 0, oldTokens.length, newTokens, 0, newTokens.length)
  if (anchors.length === 0) return null
  // A unique line or two in a big file is not an anchor set — it is a moved
  // line. Splitting there forbids Myers from matching the blocks on either
  // side of it, so a "move one line" pair came out as a whole-file replacement
  // (1 000 added and 1 000 removed where git counts 1 and 1). The anchor walk
  // is for a file that kept a real share of its lines.
  if (anchors.length * 20 < Math.min(oldTokens.length, newTokens.length)) return null
  const rows: DiffRow[] = []
  const deadline = Date.now() + budgetMs
  let oldLine = 1
  let newLine = 1
  let oldCursor = 0
  let newCursor = 0
  for (const anchor of anchors) {
    const gap = alignRegion(
      rows,
      oldTokens,
      oldCursor,
      anchor.oldIndex,
      newTokens,
      newCursor,
      anchor.newIndex,
      oldLine,
      newLine,
      deadline,
      0
    )
    if (!gap) return { rows: [], degraded: true }
    rows.push({
      kind: 'ctx',
      oldLine: gap.oldLine,
      newLine: gap.newLine,
      text: visibleLine(oldTokens[anchor.oldIndex])
    })
    oldLine = gap.oldLine + 1
    newLine = gap.newLine + 1
    oldCursor = anchor.oldIndex + 1
    newCursor = anchor.newIndex + 1
  }
  const tail = alignRegion(
    rows,
    oldTokens,
    oldCursor,
    oldTokens.length,
    newTokens,
    newCursor,
    newTokens.length,
    oldLine,
    newLine,
    deadline,
    0
  )
  if (!tail) return { rows: [], degraded: true }
  return { rows }
}

export type DiffRow =
  | {
      kind: 'add' | 'del' | 'ctx'
      oldLine: number | null
      newLine: number | null
      text: string
    }
  | {
      kind: 'gap'
      oldLine: number | null
      newLine: number | null
      text: string
      /** The unchanged rows this gap stands for. */
      hidden: DiffRow[]
      /** Identifies the gap inside its diff, so it can be opened and closed. */
      key: string
    }

export interface DiffBlock {
  rows: DiffRow[]
  /**
   * The two sides were too expensive to align, so `rows` is empty and the pane
   * says so. Only ever set with `rows: []` — never claim a change that was not
   * computed, and never build a hunk patch out of a placeholder.
   */
  degraded?: boolean
}

/**
 * Build a line diff for a single edit pair.
 *
 * `budgetMs` is the wall-clock limit for the work that can grow without bound:
 * the quick Myers attempt, the anchor walk's gaps and the Myers fallback. The
 * two linear passes before them are bounded by the input (`git:fileDiff` caps
 * each side at 512 KB). A test can shrink the budget to exercise the degraded
 * path without building a file large enough to time out on a fast machine.
 */
export function buildDiff(
  oldText: string,
  newText: string,
  budgetMs = DIFF_TIME_BUDGET_MS
): DiffBlock {
  const budget = Math.max(1, budgetMs)
  const started = Date.now()
  // Myers first, on a short leash. The common shape — a large file with a few
  // edits — is its best case: its own common prefix/suffix trim leaves only the
  // edit, and it answers in milliseconds (7.5 ms for 46 000 lines measured).
  // The two linear passes below walk both texts in full, so running them first
  // made that shape 6–7× slower than before they existed. They are the fallback
  // for what Myers cannot finish at all.
  const quick = diffLines(oldText, newText, { timeout: Math.min(budget, QUICK_MYERS_MS) })
  if (quick) return { rows: rowsFromParts(quick) }
  const replaced = linearReplacement(oldText, newText)
  if (replaced) return { rows: replaced }
  const anchored = anchoredReplacement(oldText, newText, budget)
  if (anchored) return anchored
  const remaining = budget - (Date.now() - started)
  if (remaining <= 0) return { rows: [], degraded: true }
  const parts = diffLines(oldText, newText, { timeout: remaining })
  if (!parts) return { rows: [], degraded: true }
  return { rows: rowsFromParts(parts) }
}

/** Myers' parts as rows. The line break is part of the part, not the row. */
function rowsFromParts(parts: ReadonlyArray<{ value: string; added?: boolean; removed?: boolean }>): DiffRow[] {
  const rows: DiffRow[] = []
  let oldLine = 1
  let newLine = 1

  for (const part of parts) {
    const lines = part.value.split('\n')
    if (lines[lines.length - 1] === '') lines.pop()
    for (const line of lines) {
      if (part.added) {
        rows.push({ kind: 'add', oldLine: null, newLine, text: line })
        newLine += 1
      } else if (part.removed) {
        rows.push({ kind: 'del', oldLine, newLine: null, text: line })
        oldLine += 1
      } else {
        rows.push({ kind: 'ctx', oldLine, newLine, text: line })
        oldLine += 1
        newLine += 1
      }
    }
  }

  return rows
}

/** Match Git's normalized working-tree counts without hiding real line-ending changes. */
export function buildWorkingTreeDiff(
  oldText: string,
  newText: string,
  added: number | undefined,
  removed: number | undefined,
  budgetMs = DIFF_TIME_BUDGET_MS
): DiffBlock {
  const direct = buildDiff(oldText, newText, budgetMs)
  if (direct.degraded || added === undefined || removed === undefined) return direct
  const matches = (block: DiffBlock) => {
    const counts = diffStats(block)
    return counts.added === added && counts.removed === removed
  }
  if (matches(direct)) return direct
  // The first attempt already spent most of the budget the reader tolerates;
  // a second one is only worth it while the text still has a chance to align.
  const normalized = buildDiff(oldText.replace(/\r\n/g, '\n'), newText.replace(/\r\n/g, '\n'), budgetMs)
  return !normalized.degraded && matches(normalized) ? normalized : direct
}

function gapRow(hidden: DiffRow[], key: string): DiffRow {
  const first = hidden[0]
  return {
    kind: 'gap',
    oldLine: first?.oldLine ?? null,
    newLine: first?.newLine ?? null,
    text: '',
    hidden,
    key
  }
}

/**
 * Append one array onto another without `push(...items)`.
 *
 * A file can carry a hundred thousand rows under the preview cap, and spreading
 * that many arguments throws `RangeError: Maximum call stack size exceeded`
 * (measured at ~125 000) instead of appending them.
 */
function append<T>(target: T[], items: T[]): void {
  for (const item of items) target.push(item)
}

/**
 * Collapse the long runs of unchanged lines around a change.
 *
 * A diff of a whole file is mostly noise: the reader cares about the lines
 * that moved. Everything but a few lines of context becomes a single row that
 * can be opened on demand.
 */
export function foldDiff(rows: DiffRow[], context = CONTEXT_LINES, scope = '0'): DiffRow[] {
  const out: DiffRow[] = []
  let index = 0
  let gap = 0

  while (index < rows.length) {
    if (rows[index].kind !== 'ctx') {
      out.push(rows[index])
      index += 1
      continue
    }

    let end = index
    while (end < rows.length && rows[end].kind === 'ctx') end += 1

    const run = rows.slice(index, end)
    const keep = Math.min(context, run.length)
    const leading = out.length === 0
    const trailing = end === rows.length

    let head: DiffRow[] = []
    let tail: DiffRow[] = []
    let hidden: DiffRow[]

    if (leading) {
      hidden = run.slice(0, run.length - keep)
      tail = run.slice(run.length - keep)
    } else if (trailing) {
      head = run.slice(0, keep)
      hidden = run.slice(keep)
    } else {
      const tailKeep = Math.min(keep, run.length - keep)
      head = run.slice(0, keep)
      hidden = run.slice(keep, run.length - tailKeep)
      tail = run.slice(run.length - tailKeep)
    }

    append(out, head)
    if (hidden.length >= MIN_GAP_LINES) {
      out.push(gapRow(hidden, `${scope}:${gap}`))
      gap += 1
    } else {
      append(out, hidden)
    }
    append(out, tail)

    index = end
  }

  return out
}

/** Count the lines that were added and removed. */
export function diffStats(block: DiffBlock): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const row of block.rows) {
    if (row.kind === 'add') added += 1
    else if (row.kind === 'del') removed += 1
  }
  return { added, removed }
}
