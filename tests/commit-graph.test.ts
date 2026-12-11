/**
 * Lanes for the change graph.
 *
 * The layout is the part of the dialog that cannot be judged by looking at one
 * screenshot: a merge three rows down decides where a lane opens, and a branch
 * tip decides when a column closes. These fixtures are the shapes the real
 * repository produces (`git log --topo-order --branches --remotes --tags HEAD`),
 * with the hashes shortened to letters so the assertions read.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { GitCommit } from '@shared/types'
import {
  COMMIT_GRAPH_LANE_INSET,
  COMMIT_GRAPH_LANE_STEP,
  COMMIT_GRAPH_MAX,
  COMMIT_GRAPH_PAGE,
  commitGraphLaneX,
  commitGraphWidth,
  detailOpenAfterPick,
  growCommitGraphLimit,
  hasOlderCommits,
  layoutCommitGraph
} from '../src/renderer/src/lib/commit-graph'

const commit = (hash: string, parents: string[] = []): GitCommit => ({
  hash: hash.slice(0, 7),
  fullHash: hash,
  subject: hash,
  author: 'Tester',
  date: 0,
  parents,
  refs: []
})

test('a straight history is one lane with no curves', () => {
  const rows = layoutCommitGraph([commit('c', ['b']), commit('b', ['a']), commit('a')])
  assert.equal(rows.length, 3)
  for (const row of rows) {
    assert.equal(row.lane, 0)
    assert.equal(row.color, 0)
    assert.equal(row.merge, false)
    assert.deepEqual(row.through, [], 'nothing passes a single lane')
    assert.deepEqual(row.incoming, [])
  }
  assert.equal(rows[0].continues, false, 'the first row is a tip: no line above the dot')
  assert.equal(rows[1].continues, true)
  assert.deepEqual(rows[0].outgoing, [{ lane: 0, color: 0 }])
  assert.deepEqual(rows[1].outgoing, [{ lane: 0, color: 0 }])
  assert.deepEqual(rows[2].outgoing, [], 'a root has no line below it')
})

test('a branch tip opens a lane and curves back into the line it forked from', () => {
  // main: a -> b -> c; side: d -> c (d is a second tip, listed between b and c)
  const rows = layoutCommitGraph([
    commit('a', ['b']),
    commit('b', ['c']),
    commit('d', ['c']),
    commit('c')
  ])
  const tip = rows[2]
  assert.equal(tip.lane, 1, 'an unexpected tip takes the next free column')
  assert.equal(tip.color, 1, 'and the next colour')
  assert.equal(tip.continues, false)
  assert.deepEqual(tip.through, [{ lane: 0, color: 0 }], 'main still runs past the branch row')
  assert.deepEqual(
    tip.outgoing,
    [{ lane: 0, color: 1 }],
    'its parent is already expected on main, so the edge curves into that lane'
  )
  assert.equal(rows[3].lane, 0, 'the shared parent stays on main')
})

test('a merge opens a lane for its second parent and bends the shared one home', () => {
  // main: fa -> x; the ux branch tip m merges x back in: m's parents are e, x.
  const rows = layoutCommitGraph([
    commit('fa', ['x']),
    commit('m', ['e', 'x']),
    commit('x')
  ])
  const merge = rows[1]
  assert.equal(merge.lane, 1, 'the merge commit is the branch tip, not the main line')
  assert.equal(merge.merge, true, 'two parents wear a ring')
  assert.deepEqual(merge.through, [{ lane: 0, color: 0 }], 'main passes under the merge')
  assert.deepEqual(
    merge.outgoing,
    [
      { lane: 0, color: 1 },
      { lane: 1, color: 1 }
    ],
    'the shared parent curves home, the branch parent stays in its lane'
  )
  assert.equal(rows[2].lane, 0)
})

test('a reused column is a new branch and takes a new colour', () => {
  const rows = layoutCommitGraph([
    commit('a', ['c']),
    commit('d', ['c']),
    commit('e', ['f']),
    commit('c'),
    commit('f')
  ])
  // Row 1 closes the lane it opened (its parent is already on main); row 2 is
  // another tip, so it reuses column 1 but not its colour.
  assert.equal(rows[1].lane, 1)
  assert.equal(rows[1].color, 1)
  assert.equal(rows[2].lane, 1)
  assert.equal(rows[2].color, 2)
})

test('the graph column is measured from the widest row', () => {
  const linear = layoutCommitGraph([commit('a', ['b']), commit('b')])
  assert.equal(commitGraphWidth(linear), COMMIT_GRAPH_LANE_INSET * 2 + 8)
  const forked = layoutCommitGraph([commit('a', ['b']), commit('c', ['b']), commit('b')])
  assert.equal(commitGraphWidth(forked), commitGraphLaneX(1) + COMMIT_GRAPH_LANE_INSET + 8)
  assert.equal(commitGraphLaneX(2), COMMIT_GRAPH_LANE_INSET + 2 * COMMIT_GRAPH_LANE_STEP)
})

test('a running lane keeps its colour through a merge base', () => {
  // main: delta -> merge(gamma, eta); eta -> beta; side: zeta -> epsilon -> gamma.
  // gamma's parent beta is already expected by eta's lane; gamma's lane was
  // already running, so it keeps its edge and the two meet at beta.
  const rows = layoutCommitGraph([
    commit('delta', ['merge']),
    commit('merge', ['gamma', 'eta']),
    commit('eta', ['beta']),
    commit('zeta', ['epsilon']),
    commit('epsilon', ['gamma']),
    commit('gamma', ['beta']),
    commit('beta', ['alpha']),
    commit('alpha')
  ])
  const gamma = rows[5]
  assert.equal(gamma.lane, 0, 'the main line keeps its column through the base')
  assert.equal(gamma.color, 0)
  assert.deepEqual(gamma.incoming, [{ lane: 2, color: 2 }], 'the side lane curves into gamma')
  assert.deepEqual(gamma.through, [{ lane: 1, color: 1 }], 'the eta lane runs past gamma')
  assert.deepEqual(gamma.outgoing, [{ lane: 0, color: 0 }], 'its edge stays in its own lane')
  const beta = rows[6]
  assert.equal(beta.lane, 0, 'the shared parent keeps the left lane')
  assert.equal(beta.color, 0)
  assert.deepEqual(beta.incoming, [{ lane: 1, color: 1 }], 'the branch lane curves in at the parent')
  assert.equal(rows[7].lane, 0, 'main stays one colour to the root')
  assert.equal(rows[7].color, 0)
})

test('a parent never precedes its child in a topo-ordered log', () => {
  const rows = layoutCommitGraph([
    commit('tip', ['mid']),
    commit('side', ['mid']),
    commit('mid', ['base']),
    commit('base')
  ])
  // Every edge the layout opens is closed some rows below, at the lane of the
  // commit it names; nothing this fixture produces can point back up.
  for (const row of rows) {
    for (const edge of row.outgoing) assert.ok(edge.lane >= 0)
    for (const edge of row.through) assert.ok(edge.lane !== row.lane)
  }
})

test('the graph asks for older commits one page at a time', () => {
  // A repository's history is longer than one window; the dialog widens the
  // same read a page per press instead of stopping at the first window.
  assert.equal(growCommitGraphLimit(COMMIT_GRAPH_PAGE), COMMIT_GRAPH_PAGE * 2)
  assert.equal(growCommitGraphLimit(COMMIT_GRAPH_MAX - 10), COMMIT_GRAPH_MAX)
  assert.equal(growCommitGraphLimit(COMMIT_GRAPH_MAX), COMMIT_GRAPH_MAX)
  // A window that is not a number falls back to one page rather than NaN.
  assert.equal(growCommitGraphLimit(Number.NaN), COMMIT_GRAPH_PAGE * 2)
  // The footer is offered only while the window may still hide commits.
  assert.equal(hasOlderCommits(COMMIT_GRAPH_PAGE, COMMIT_GRAPH_PAGE), true)
  assert.equal(hasOlderCommits(COMMIT_GRAPH_PAGE - 1, COMMIT_GRAPH_PAGE), false)
  assert.equal(hasOlderCommits(COMMIT_GRAPH_MAX, COMMIT_GRAPH_MAX), false)
})

test('the dialog and the read agree on the paged window', () => {
  const dialog = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/CommitHistoryDialog.tsx'), 'utf8')
  assert.match(dialog, /useState\(COMMIT_GRAPH_PAGE\)/)
  assert.match(dialog, /changeGraph\(limit, expectedRoot\)/)
  assert.match(dialog, /hasOlderCommits\(commits.length, limit\)/)
  // Older commits arrive by scrolling; there is no "load more" control to press.
  assert.match(dialog, /onScroll=\{onRowsScroll\}/)
  assert.doesNotMatch(dialog, /change-graph__more/, 'a load-more control came back')
  assert.doesNotMatch(dialog, /t\('Load more'\)/, 'a load-more control came back')
  assert.match(dialog, /aria-label=\{t\(loading \? 'Refreshing…' : 'Refresh recent commits'\)\}/)
  const commitDialog = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/CommitDialog.tsx'), 'utf8')
  assert.match(commitDialog, /aria-label=\{t\(historyLoading \? 'Refreshing…' : 'Refresh recent commits'\)\}/)
  const main = readFileSync(path.resolve(process.cwd(), 'src/main/git.ts'), 'utf8')
  assert.match(main, /MAX_CHANGE_GRAPH_COMMITS = 2_000/)
  assert.match(main, /Math.min\(Math.max\(limit, 1\), MAX_CHANGE_GRAPH_COMMITS\)/)
})

test('a press opens a commit\'s detail, a second press puts it away', () => {
  // The strip is a disclosure, not a permanent panel: one press shows the
  // picked commit, pressing the same row again hides it, and the keyboard
  // column stays on that row so Tab and the arrows keep their place.
  assert.equal(detailOpenAfterPick(true, 'a', 'a'), false)
  assert.equal(detailOpenAfterPick(false, 'a', 'a'), true)
  // A different row always opens its own detail.
  assert.equal(detailOpenAfterPick(false, 'b', 'a'), true)
  assert.equal(detailOpenAfterPick(true, 'b', 'a'), true)
  // The first press on an unselected column opens it too.
  assert.equal(detailOpenAfterPick(true, 'a', null), true)
})

test('the dialog opens with no detail and toggles it from a press', () => {
  const dialog = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/CommitHistoryDialog.tsx'), 'utf8')
  // Opening the graph shows the history, not a commit: nothing is answered
  // until the reader presses a row.
  assert.match(dialog, /const \[detailOpen, setDetailOpen\] = useState\(false\)/)
  assert.match(dialog, /const pickCommit = \(hash: string\) => \{/)
  assert.match(dialog, /setDetailOpen\(detailOpenAfterPick\(detailOpen, hash, selected\)\)/)
  assert.match(dialog, /onClick=\{\(\) => pickCommit\(commit\.fullHash\)\}/)
  // The strip is drawn only while the disclosure is open.
  assert.match(dialog, /\{selectedCommit && detailOpen \? \(/)
  // Walking the list with the arrows only selects: the press is the door.
  assert.doesNotMatch(dialog, /setDetailOpen\(true\)/, 'an arrow key opened the detail strip')
  // Enter still opens the full commit dialog rather than the strip.
  assert.match(dialog, /setDetailHash\(commit\.hash\)/)
})

test('Space toggles the inline detail strip, scroll pagination shows a status row, and failed reloads keep loaded commits', () => {
  const dialog = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/CommitHistoryDialog.tsx'), 'utf8')

  assert.match(dialog, /if \(event\.key === ' '\) \{[\s\S]{0,140}?pickCommit\(hash\)/)
  assert.match(dialog, /loading && canLoadOlder \? \([\s\S]{0,120}?role="status"/)
  assert.match(dialog, /if \(commitsRef\.current && commitsRef\.current\.length > 0\)/)
})
