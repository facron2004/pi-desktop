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
 * Edit-distance cap for the quick Myers attempt on inputs large enough for
 * `largeDiff`. Myers is O(D^2), so an unaligned rewrite or heavily edited file
 * would otherwise burn the full `QUICK_MYERS_MS` wall-clock budget before
 * handing off to the linear passes, while a large file with a few edits still
 * finishes well inside this cap.
 */
const QUICK_MYERS_MAX_EDIT_LENGTH = 256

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
  const tokens: string[] = []
  let start = 0
  while (start < value.length) {
    const newline = value.indexOf('\n', start)
    const end = newline < 0 ? value.length : newline + 1
    tokens.push(value.slice(start, end))
    start = end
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

function lineFrequencies(tokens: readonly string[], from = 0, to = tokens.length): Map<string, number> {
  const freq = new Map<string, number>()
  for (let i = from; i < to; i++) {
    const token = tokens[i]
    freq.set(token, (freq.get(token) ?? 0) + 1)
  }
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
 * A repeated line can match only as often as it appears on both sides.
 * Count each distinct token once using the same maps as the anchor walk.
 */
function isWholesaleReplacement(smallerFreq: Map<string, number>, largerFreq: Map<string, number>): boolean {
  let content = 0
  let overlap = 0
  for (const [token, count] of smallerFreq) {
    const other = largerFreq.get(token) ?? 0
    if (count > NOISE_LINE_CAP || other > NOISE_LINE_CAP) continue
    content += count
    overlap += Math.min(count, other)
  }
  // Under a twentieth of the content is shared. At that ratio the edit graph
  // is the size of the file, which is the shape that blows the budget.
  return content >= LINEAR_REPLACE_MIN_CONTENT && overlap * 20 < content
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
  newTo: number,
  oldCount = lineFrequencies(oldTokens, oldFrom, oldTo),
  newCount = lineFrequencies(newTokens, newFrom, newTo)
): LineAnchor[] {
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
  if (oldSpan === 1 && newSpan === 1) return oldTokens[oldFrom] === newTokens[newFrom]
  if (oldSpan <= 4 && newSpan <= 4) {
    for (let i = oldFrom; i < oldTo; i += 1) {
      const token = oldTokens[i]
      for (let j = newFrom; j < newTo; j += 1) {
        if (token === newTokens[j]) return true
      }
    }
    return false
  }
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
    // replacement (see `largeDiff`).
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
 * Detect wholesale rewrites and align the remaining files by unique lines.
 *
 * Returns null when neither strategy applies, so the caller falls through to
 * Myers. Returns a degraded block when a leftover region still needs Myers
 * and the budget is gone — the rows built so far are discarded.
 */
function largeDiff(oldText: string, newText: string, budgetMs: number): DiffBlock | null {
  if (oldText === newText) return null
  if (oldText.length < 4_000 || newText.length < 4_000) return null
  const oldTokens = lineTokens(oldText)
  const newTokens = lineTokens(newText)
  if (oldTokens.length < LINEAR_REPLACE_MIN_LINES && newTokens.length < LINEAR_REPLACE_MIN_LINES) return null
  const oldCount = lineFrequencies(oldTokens)
  const newCount = lineFrequencies(newTokens)
  if (Math.min(oldTokens.length, newTokens.length) >= LINEAR_REPLACE_MIN_LINES) {
    const replace = oldTokens.length <= newTokens.length
      ? isWholesaleReplacement(oldCount, newCount)
      : isWholesaleReplacement(newCount, oldCount)
    if (replace) return { rows: replacementRows(oldTokens, newTokens) }
  }
  const anchors = anchorsBetween(oldTokens, 0, oldTokens.length, newTokens, 0, newTokens.length, oldCount, newCount)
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
/** Fast check for whether `text` has at least `limit` line breaks without splitting. */
function hasAtLeastLines(text: string, limit: number): boolean {
  let count = 1
  let at = text.indexOf('\n')
  while (at >= 0) {
    count += 1
    if (count >= limit) return true
    at = text.indexOf('\n', at + 1)
  }
  return false
}

export function buildDiff(
  oldText: string,
  newText: string,
  budgetMs = DIFF_TIME_BUDGET_MS
): DiffBlock {
  // One side empty (a new or deleted file): every line of the other side is an
  // addition or a removal, which one linear pass produces exactly. jsdiff still
  // runs its full line diff there, which costs tens of milliseconds on a large
  // file. A caller that passes a smaller budget keeps the timed path, so a
  // budget too small for even this shape still reports it as degraded.
  if (budgetMs >= DIFF_TIME_BUDGET_MS) {
    if (oldText === '' && newText !== '') return { rows: oneSideRows(newText, 'add') }
    if (newText === '' && oldText !== '') return { rows: oneSideRows(oldText, 'del') }
  }
  const budget = Math.max(1, budgetMs)
  const started = Date.now()
  // Myers first, on a short leash. The common shape — a large file with a few
  // edits — is its best case: its own common prefix/suffix trim leaves only the
  // edit, and it answers in milliseconds (7.5 ms for 46 000 lines measured).
  // The two linear passes below walk both texts in full, so running them first
  // made that shape 6–7× slower than before they existed. They are the fallback
  // for what Myers cannot finish at all.
  const qualifiesForLarge =
    oldText.length >= 4_000 &&
    newText.length >= 4_000 &&
    (hasAtLeastLines(oldText, LINEAR_REPLACE_MIN_LINES) || hasAtLeastLines(newText, LINEAR_REPLACE_MIN_LINES))
  const quickOptions = qualifiesForLarge
    ? { timeout: Math.min(budget, QUICK_MYERS_MS), maxEditLength: QUICK_MYERS_MAX_EDIT_LENGTH }
    : { timeout: Math.min(budget, QUICK_MYERS_MS) }
  const quick = diffLines(oldText, newText, quickOptions)
  if (quick) return { rows: rowsFromParts(quick) }
  const large = largeDiff(oldText, newText, budget)
  if (large) return large
  const remaining = budget - (Date.now() - started)
  if (remaining <= 0) return { rows: [], degraded: true }
  const parts = diffLines(oldText, newText, { timeout: remaining })
  if (!parts) return { rows: [], degraded: true }
  return { rows: rowsFromParts(parts) }
}

/**
 * Every line of the text as an addition or a removal.
 *
 * Split exactly as diffLines splits one changed part: each line keeps its
 * carriage return, and a final newline ends the last line rather than starting
 * an empty one.
 */
function oneSideRows(text: string, kind: 'add' | 'del'): DiffRow[] {
  const rows: DiffRow[] = []
  let start = 0
  let line = 1
  while (start < text.length) {
    const newline = text.indexOf('\n', start)
    const end = newline < 0 ? text.length : newline
    rows.push(
      kind === 'add'
        ? { kind: 'add', oldLine: null, newLine: line, text: text.slice(start, end) }
        : { kind: 'del', oldLine: line, newLine: null, text: text.slice(start, end) }
    )
    line += 1
    if (newline < 0) break
    start = newline + 1
  }
  return rows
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

/**
 * Whether one side writes CRLF while the other writes a bare LF.
 *
 * Only then can the two sides disagree about line endings on lines whose
 * content is otherwise the same, which is the shape that makes the raw Myers
 * attempt run out its quick budget.
 */
function lineEndingsDisagree(oldText: string, newText: string): boolean {
  const scan = (text: string): number => {
    let flags = 0
    let at = text.indexOf('\n')
    while (at >= 0 && flags !== 3) {
      flags |= at > 0 && text.charCodeAt(at - 1) === 13 ? 1 : 2
      at = text.indexOf('\n', at + 1)
    }
    return flags
  }
  const oldFlags = scan(oldText)
  const newFlags = scan(newText)
  return ((oldFlags & 1) !== 0 && (newFlags & 2) !== 0) || ((newFlags & 1) !== 0 && (oldFlags & 2) !== 0)
}

/**
 * The raw diff of two large sides that share no line at all, when the large
 * path answers it with the linear replacement.
 *
 * Returns null when that is not certain: a side too small for the replacement,
 * or a shared line, which Myers or the anchor walk could align differently.
 */
function disjointReplacement(oldText: string, newText: string): DiffBlock | null {
  if (oldText === newText) return null
  if (oldText.length < 4_000 || newText.length < 4_000) return null
  const oldTokens = lineTokens(oldText)
  const newTokens = lineTokens(newText)
  if (Math.min(oldTokens.length, newTokens.length) < LINEAR_REPLACE_MIN_LINES) return null
  const oldCount = lineFrequencies(oldTokens)
  const newCount = lineFrequencies(newTokens)
  const replace = oldTokens.length <= newTokens.length
    ? isWholesaleReplacement(oldCount, newCount)
    : isWholesaleReplacement(newCount, oldCount)
  if (!replace) return null
  for (const token of oldCount.keys()) {
    if (newCount.has(token)) return null
  }
  return { rows: replacementRows(oldTokens, newTokens) }
}

/** Match Git's normalized working-tree counts without hiding real line-ending changes. */
export function buildWorkingTreeDiff(
  oldText: string,
  newText: string,
  added: number | undefined,
  removed: number | undefined,
  budgetMs = DIFF_TIME_BUDGET_MS
): DiffBlock {
  // A file whose line endings were converted shares no raw line with its other
  // side, so the raw attempt spends its whole quick Myers budget before the
  // counts show Git ignored the conversion. When the endings disagree and Git's
  // counts match the normalized diff, and the raw sides share no line and are
  // large enough that the raw attempt is the linear replacement, that
  // replacement is known without running it: its counts are every old line
  // removed and every new line added.
  if (
    added !== undefined &&
    removed !== undefined &&
    oldText !== newText &&
    lineEndingsDisagree(oldText, newText)
  ) {
    const replacement = disjointReplacement(oldText, newText)
    if (replacement) {
      const counts = diffStats(replacement)
      // Git counted the line endings themselves: the raw replacement is the answer.
      if (counts.added === added && counts.removed === removed) return replacement
      const normalized = buildDiff(oldText.replace(/\r\n/g, '\n'), newText.replace(/\r\n/g, '\n'), budgetMs)
      const normalizedCounts = diffStats(normalized)
      if (!normalized.degraded && normalizedCounts.added === added && normalizedCounts.removed === removed) {
        return normalized
      }
    }
  }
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
 * Collapse the long runs of unchanged lines around a change.
 *
 * A diff of a whole file is mostly noise: the reader cares about the lines
 * that moved. Everything but a few lines of context becomes a single row that
 * can be opened on demand.
 */
export function foldDiff(rows: DiffRow[], context = CONTEXT_LINES, scope = '0'): DiffRow[] {
  // Share the input until a real gap needs a different projection.
  const keep = Math.max(0, Math.trunc(context) || 0)
  const out: DiffRow[] = []
  let pending = 0
  let gap = 0
  for (let index = 0; index < rows.length;) {
    if (rows[index].kind !== 'ctx') {
      index += 1
      continue
    }

    const start = index
    while (index < rows.length && rows[index].kind === 'ctx') index += 1
    const hiddenStart = start === 0 ? start : start + keep
    // An entirely unchanged file keeps the last few lines, like a leading run.
    const hiddenEnd = index === rows.length && start !== 0 ? index : index - keep
    if (hiddenEnd - hiddenStart < MIN_GAP_LINES) continue

    // A visible span can exceed the engine's spread argument limit.
    for (; pending < hiddenStart; pending += 1) out.push(rows[pending])
    out.push(gapRow(rows.slice(hiddenStart, hiddenEnd), `${scope}:${gap}`))
    pending = hiddenEnd
    gap += 1
  }

  if (!gap) return rows
  for (; pending < rows.length; pending += 1) out.push(rows[pending])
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
