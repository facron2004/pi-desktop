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
export function layoutCommitGraph(commits: readonly GitCommit[]): CommitGraphRow[] {
  const lanes: Array<Lane | null> = []
  let nextColor = 0
  const colorOf = (index: number): number => lanes[index]?.color ?? 0
  const open = (hash: string, color?: number): number => {
    let index = lanes.indexOf(null)
    if (index < 0) {
      lanes.push(null)
      index = lanes.length - 1
    }
    lanes[index] = { hash, color: color ?? nextColor++ }
    return index
  }

  const rows: CommitGraphRow[] = []
  for (const commit of commits) {
    const waiting: number[] = []
    for (let index = 0; index < lanes.length; index += 1) {
      if (lanes[index]?.hash === commit.fullHash) waiting.push(index)
    }
    const lane = waiting.length > 0 ? waiting[0] : open(commit.fullHash)
    const color = colorOf(lane)

    // Lanes that are waiting for someone further down pass through this row;
    // a lane that is waiting for this very commit curves into the dot instead.
    const through: CommitGraphEdge[] = []
    for (let index = 0; index < lanes.length; index += 1) {
      if (index === lane || lanes[index] === null || waiting.includes(index)) continue
      through.push({ lane: index, color: colorOf(index) })
    }
    const incoming: CommitGraphEdge[] = waiting.slice(1).map((index) => {
      const edge = { lane: index, color: colorOf(index) }
      lanes[index] = null
      return edge
    })

    const parents = commit.parents
    const outgoing: CommitGraphEdge[] = []
    if (parents.length === 0) {
      lanes[lane] = null
    } else {
      // Every parent but the first is resolved before the first parent's lane
      // is decided: the column this commit occupies stays taken while the
      // branch's own lanes are handed out, so a new lane can never reuse it.
      for (let index = parents.length - 1; index >= 1; index -= 1) {
        const parent = parents[index]
        const existing = lanes.findIndex((entry) => entry?.hash === parent)
        if (existing >= 0) {
          outgoing.push({ lane: existing, color })
          continue
        }
        const opened = open(parent)
        outgoing.push({ lane: opened, color: colorOf(opened) })
      }
      const first = parents[0]
      const existing = lanes.findIndex((entry) => entry?.hash === first)
      if (existing === lane) {
        outgoing.push({ lane, color })
      } else if (existing >= 0 && waiting.length === 0) {
        // A tip whose parent is already expected elsewhere (a branch that was
        // merged back): close the lane here and curve into the lane that owns
        // the parent, the way `git log --graph` draws `|/` under the tip.
        outgoing.push({ lane: existing, color })
        lanes[lane] = null
      } else {
        // Keep the edge in this lane. When nothing expected the parent yet it
        // simply runs down; when another lane already expects it (this commit
        // had a child above, so its lane was already running), the two lines
        // meet at the shared parent's row, where the left lane keeps the dot
        // and this one curves into it. That keeps the checked-out branch on its
        // own colour through a merge base instead of handing the rest of its
        // history to the branch that happened to reach the base first.
        lanes[lane] = { hash: first, color }
        outgoing.push({ lane, color })
      }
    }

    const touched = [lane, ...through.map((edge) => edge.lane)]
    for (const edge of [...incoming, ...outgoing]) touched.push(edge.lane)
    rows.push({
      lane,
      color,
      merge: parents.length > 1,
      continues: waiting.length > 0,
      through,
      incoming,
      outgoing,
      width: Math.max(...touched)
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
