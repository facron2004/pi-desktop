import type { GitCommit } from '@shared/types'

/** A row's height; the graph and the row are the same box, so they cannot drift. */
export const COMMIT_GRAPH_ROW_HEIGHT = 42
/** Distance between two lane columns inside the graph cell. */
export const COMMIT_GRAPH_LANE_STEP = 12
/** Left edge of the first lane. */
export const COMMIT_GRAPH_LANE_INSET = 12

/**
 * How many commits the dialog reads at first, and per "load more".
 *
 * The graph used to stop at one window of 50, so a repository with real history
 * froze at the bottom of the list: the reader could not reach a commit from a
 * month ago. Each press of the footer adds a page, and the read stays one call
 * (the lanes are laid out over the whole window, so re-reading with a bigger
 * one keeps every line continuous).
 */
export const COMMIT_GRAPH_PAGE = 50

/** The ceiling of one read: five pages past the first, about 2 000 commits. */
export const COMMIT_GRAPH_MAX = 2_000

/** The next window after `current`: one page, never past the read's ceiling. */
export function growCommitGraphLimit(current: number): number {
  const base = Number.isFinite(current) ? Math.max(1, Math.floor(current)) : COMMIT_GRAPH_PAGE
  return Math.min(base + COMMIT_GRAPH_PAGE, COMMIT_GRAPH_MAX)
}

/** Whether the graph may still have older commits behind the window it read. */
export function hasOlderCommits(loaded: number, limit: number): boolean {
  return loaded >= limit && limit < COMMIT_GRAPH_MAX
}

/**
 * What a click on a row does to the detail strip below the list.
 *
 * One press brings the picked commit's detail up; pressing the same row again
 * puts it away, so the strip can be dismissed without giving up the selection
 * the keyboard column is standing on. Any other row opens its own detail.
 */
export function detailOpenAfterPick(open: boolean, clicked: string, selected: string | null): boolean {
  return selected === clicked ? !open : true
}

/** One edge of the graph: a lane column and the colour its line wears. */
export interface CommitGraphEdge {
  lane: number
  /** A colour index, not the column: a lane keeps its colour for its lifetime. */
  color: number
}

/**
 * One row of the change graph, in the coordinates the SVG draws in.
 *
 * The rows are the commits, in the same order `git log --topo-order` listed
 * them. A parent never precedes its child, so an edge is always opened by the
 * row above the one that closes it.
 */
export interface CommitGraphRow {
  /** The column this commit's dot sits in. */
  lane: number
  /** The colour of the commit's own lane. */
  color: number
  /** A merge (two or more parents) wears a ring instead of a filled dot. */
  merge: boolean
  /** Whether an edge arrives at this dot from above in its own lane. */
  continues: boolean
  /** Lanes whose edge runs straight through this row. */
  through: CommitGraphEdge[]
  /** Edges arriving from above in another lane, meeting this dot. */
  incoming: CommitGraphEdge[]
  /** Edges leaving this dot below; `lane === row.lane` is drawn straight. */
  outgoing: CommitGraphEdge[]
  /** The highest lane index this row touches. */
  width: number
}

interface Lane {
  /** The full hash of the commit this lane is waiting for. */
  hash: string
  color: number
}

/**
 * Turn a `git log --topo-order` list into lanes, dots and edges.
 *
 * The walk keeps a lane for every edge that is still waiting for a commit:
 *
 * - a commit that some lane is waiting for lands in that lane;
 * - a commit nobody waits for is a tip (the first row, or another branch's
 *   head), so it opens a lane of its own at the first free column;
 * - the first parent stays in the commit's lane — an edge that runs straight
 *   down. When the first parent is already expected in another lane, a tip (a
 *   commit nobody was waiting for) closes its lane and curves into the lane
 *   that owns the parent, the way `git log --graph` draws `|/` under a merged
 *   branch. A lane that was already running keeps its edge instead, and the
 *   two lines meet at the shared parent's row, where the left lane keeps the
 *   dot and the other curves into it: the branch that started lower does not
 *   take over the main line's colour just because it reached the base first;
 * - every further parent either joins the lane already waiting for it (a merge
 *   back into main) or opens the next free lane with the next colour.
 *
 * Colours belong to a lane for its lifetime, not to a column: a column that is
 * closed and reused months later is a new branch and gets a new colour.
 */
/**
 * Whether the history never has two lanes open at once: every commit is the one
 * the lane above is waiting for, or a tip that starts after the previous line
 * ended at a root, and no commit has a second parent.
 */
function staysOnOneLane(commits: readonly GitCommit[]): boolean {
  let expected: string | null = null
  for (const commit of commits) {
    if (expected !== null && commit.fullHash !== expected) return false
    const parents = commit.parents
    if (parents.length > 1) return false
    expected = parents.length === 1 ? parents[0] : null
  }
  return true
}

/**
 * The rows of a history that stays on one lane.
 *
 * Every row is the same shape — the dot in column 0, a line up when the row
 * continues the one above, a line down to its parent — so the lane index, the
 * free-column heap and the waiting lists of the general walk have nothing to
 * decide. A root ends its line, and the next tip starts a new one in the same
 * column with the next colour, as the general walk colours a reused column.
 */
function layoutSingleLaneHistory(commits: readonly GitCommit[]): CommitGraphRow[] {
  const rows: CommitGraphRow[] = []
  let color = 0
  let continues = false
  for (const commit of commits) {
    const parents = commit.parents
    rows.push({
      lane: 0,
      color,
      merge: false,
      continues,
      through: [],
      incoming: [],
      outgoing: parents.length === 0 ? [] : [{ lane: 0, color }],
      width: 0
    })
    if (parents.length === 0) {
      continues = false
      color += 1
    } else {
      continues = true
    }
  }
  return rows
}

export function layoutCommitGraph(commits: readonly GitCommit[]): CommitGraphRow[] {
  if (staysOnOneLane(commits)) return layoutSingleLaneHistory(commits)
  const lanes: Array<Lane | null> = []
  let nextColor = 0
  const colorOf = (index: number): number => lanes[index]?.color ?? 0

  /**
   * The lanes waiting for each hash, ascending, so the first entry is the
   * leftmost lane a scan of `lanes` would have found. Scanning every lane for
   * the commit and again for each parent made a wide graph grow with the
   * square of its lane count; this answers both from the hash.
   */
  const waitingFor = new Map<string, number[]>()
  /** Columns that are closed, as a min-heap: the root is the first free column. */
  const free: number[] = []
  const release = (index: number): void => {
    let at = free.length
    free.push(index)
    while (at > 0) {
      const parent = (at - 1) >> 1
      if (free[parent] <= free[at]) break
      const swap = free[parent]
      free[parent] = free[at]
      free[at] = swap
      at = parent
    }
  }
  const takeFree = (): number => {
    const top = free[0]
    const last = free.pop() as number
    if (free.length > 0) {
      free[0] = last
      let at = 0
      for (;;) {
        const left = at * 2 + 1
        const right = left + 1
        let smallest = at
        if (left < free.length && free[left] < free[smallest]) smallest = left
        if (right < free.length && free[right] < free[smallest]) smallest = right
        if (smallest === at) break
        const swap = free[smallest]
        free[smallest] = free[at]
        free[at] = swap
        at = smallest
      }
    }
    return top
  }
  const forget = (index: number): void => {
    const previous = lanes[index]
    if (!previous) return
    const list = waitingFor.get(previous.hash)
    if (!list) return
    const at = list.indexOf(index)
    if (at >= 0) list.splice(at, 1)
    if (list.length === 0) waitingFor.delete(previous.hash)
  }
  const expect = (index: number, hash: string, color: number): void => {
    forget(index)
    lanes[index] = { hash, color }
    const list = waitingFor.get(hash)
    if (!list) {
      waitingFor.set(hash, [index])
      return
    }
    let at = list.length
    while (at > 0 && list[at - 1] > index) at -= 1
    list.splice(at, 0, index)
  }
  const close = (index: number): void => {
    if (lanes[index] === null) return
    forget(index)
    lanes[index] = null
    release(index)
  }
  /** The leftmost lane waiting for `hash`, or -1. */
  const laneWaitingFor = (hash: string): number => {
    const list = waitingFor.get(hash)
    return list && list.length > 0 ? list[0] : -1
  }
  const open = (hash: string, color?: number): number => {
    let index: number
    if (free.length > 0) {
      index = takeFree()
    } else {
      index = lanes.length
      lanes.push(null)
    }
    expect(index, hash, color ?? nextColor++)
    return index
  }

  const rows: CommitGraphRow[] = []
  for (const commit of commits) {
    // Copied: the lanes this commit closes are removed from the stored list.
    const waiting = waitingFor.get(commit.fullHash)?.slice() ?? []
    const lane = waiting.length > 0 ? waiting[0] : open(commit.fullHash)
    const color = colorOf(lane)
    const waitingSet = waiting.length > 1 ? new Set(waiting) : null

    // Lanes that are waiting for someone further down pass through this row;
    // a lane that is waiting for this very commit curves into the dot instead.
    const through: CommitGraphEdge[] = []
    for (let index = 0; index < lanes.length; index += 1) {
      const entry = lanes[index]
      if (index === lane || entry === null) continue
      if (waitingSet ? waitingSet.has(index) : waiting.length === 1 && waiting[0] === index) continue
      through.push({ lane: index, color: entry.color })
    }
    const incoming: CommitGraphEdge[] = waiting.slice(1).map((index) => {
      const edge = { lane: index, color: colorOf(index) }
      close(index)
      return edge
    })

    const parents = commit.parents
    const outgoing: CommitGraphEdge[] = []
    if (parents.length === 0) {
      close(lane)
    } else {
      // Every parent but the first is resolved before the first parent's lane
      // is decided: the column this commit occupies stays taken while the
      // branch's own lanes are handed out, so a new lane can never reuse it.
      for (let index = parents.length - 1; index >= 1; index -= 1) {
        const parent = parents[index]
        const existing = laneWaitingFor(parent)
        if (existing >= 0) {
          outgoing.push({ lane: existing, color })
          continue
        }
        const opened = open(parent)
        outgoing.push({ lane: opened, color: colorOf(opened) })
      }
      const first = parents[0]
      const existing = laneWaitingFor(first)
      if (existing === lane) {
        outgoing.push({ lane, color })
      } else if (existing >= 0 && waiting.length === 0) {
        // A tip whose parent is already expected elsewhere (a branch that was
        // merged back): close the lane here and curve into the lane that owns
        // the parent, the way `git log --graph` draws `|/` under the tip.
        outgoing.push({ lane: existing, color })
        close(lane)
      } else {
        // Keep the edge in this lane. When nothing expected the parent yet it
        // simply runs down; when another lane already expects it (this commit
        // had a child above, so its lane was already running), the two lines
        // meet at the shared parent's row, where the left lane keeps the dot
        // and this one curves into it. That keeps the checked-out branch on its
        // own colour through a merge base instead of handing the rest of its
        // history to the branch that happened to reach the base first.
        expect(lane, first, color)
        outgoing.push({ lane, color })
      }
    }

    let width = lane
    for (const edge of through) if (edge.lane > width) width = edge.lane
    for (const edge of incoming) if (edge.lane > width) width = edge.lane
    for (const edge of outgoing) if (edge.lane > width) width = edge.lane
    rows.push({
      lane,
      color,
      merge: parents.length > 1,
      continues: waiting.length > 0,
      through,
      incoming,
      outgoing,
      width
    })
  }
  return rows
}

/** The x centre of a lane column inside the graph cell. */
export function commitGraphLaneX(lane: number): number {
  return COMMIT_GRAPH_LANE_INSET + lane * COMMIT_GRAPH_LANE_STEP
}

/** The width the graph column needs for every row it holds. */
export function commitGraphWidth(rows: readonly CommitGraphRow[]): number {
  const lanes = rows.reduce((widest, row) => Math.max(widest, row.width), 0)
  return commitGraphLaneX(lanes) + COMMIT_GRAPH_LANE_INSET + 8
}

/** Rows kept mounted above and below the scrollport so wheel steps never flash blank. */
export const COMMIT_GRAPH_OVERSCAN = 8

export interface CommitGraphWindow {
  start: number
  end: number
  topPad: number
  bottomPad: number
}

/**
 * The slice of commit rows the scrollport needs mounted right now.
 *
 * Every row has the fixed height `COMMIT_GRAPH_ROW_HEIGHT`, so the scroll
 * position names the visible slice directly without measuring individual rows.
 */
export function commitGraphVisibleRange(
  scrollTop: number,
  viewportHeight: number,
  total: number,
  overscan = COMMIT_GRAPH_OVERSCAN
): CommitGraphWindow {
  if (total <= 0) return { start: 0, end: 0, topPad: 0, bottomPad: 0 }
  const clampedTop = Math.max(0, scrollTop)
  const visibleRows = Math.max(
    1,
    Math.ceil(Math.max(COMMIT_GRAPH_ROW_HEIGHT, viewportHeight) / COMMIT_GRAPH_ROW_HEIGHT)
  )
  const firstVisible = Math.floor(clampedTop / COMMIT_GRAPH_ROW_HEIGHT)
  const start = Math.max(0, Math.min(total, firstVisible - overscan))
  const end = Math.max(start, Math.min(total, firstVisible + visibleRows + overscan))
  return {
    start,
    end,
    topPad: start * COMMIT_GRAPH_ROW_HEIGHT,
    bottomPad: (total - end) * COMMIT_GRAPH_ROW_HEIGHT
  }
}

/**
 * The scrollTop that brings `index` into the scrollport without moving it
 * when it is already completely visible.
 */
export function commitGraphScrollTopForRow(
  index: number,
  scrollTop: number,
  viewportHeight: number
): number {
  if (viewportHeight <= 0) return Math.max(0, index * COMMIT_GRAPH_ROW_HEIGHT)
  const rowTop = index * COMMIT_GRAPH_ROW_HEIGHT
  const rowBottom = rowTop + COMMIT_GRAPH_ROW_HEIGHT
  if (rowTop < scrollTop) return rowTop
  if (rowBottom > scrollTop + viewportHeight) return Math.max(0, rowBottom - viewportHeight)
  return scrollTop
}

/**
 * Whether one commit matches every whitespace-separated term in a normalized
 * (trimmed, lowercased) filter query against its subject, author, ref names,
 * or hash prefix.
 */
export function matchesCommitFilter(commit: GitCommit, terms: readonly string[]): boolean {
  if (terms.length === 0) return true
  const subject = commit.subject.toLowerCase()
  const author = commit.author.toLowerCase()
  const fullHash = commit.fullHash.toLowerCase()
  const hash = commit.hash.toLowerCase()
  const refs = commit.refs.map((ref) => ref.name.toLowerCase())
  for (const term of terms) {
    if (
      subject.includes(term) ||
      author.includes(term) ||
      fullHash.startsWith(term) ||
      hash.startsWith(term) ||
      refs.some((name) => name.includes(term))
    ) {
      continue
    }
    return false
  }
  return true
}

/**
 * Filter loaded commits by subject, author, ref/branch name, or hash prefix.
 *
 * Returns the original array reference when the query is blank so callers do
 * not re-layout or re-render the unfiltered graph.
 */
export function filterCommitGraph(commits: readonly GitCommit[], query: string): readonly GitCommit[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return commits
  const terms = normalized.split(/\s+/)
  return commits.filter((commit) => matchesCommitFilter(commit, terms))
}
