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
import {
  readFileSync } from 'node:fs'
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
  filterCommitGraph,
  growCommitGraphLimit,
  hasOlderCommits,
  layoutCommitGraph,
  COMMIT_GRAPH_OVERSCAN,
  COMMIT_GRAPH_ROW_HEIGHT,
  commitGraphScrollTopForRow,
  commitGraphVisibleRange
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
  assert.match(dialog, /const pickCommit = useCallback\(\(hash: string\) => \{/)
  assert.match(dialog, /setDetailOpen\(detailOpenAfterPick\(detailOpenRef\.current, hash, selectedRef\.current\)\)/)
  assert.match(dialog, /onClick=\{\(\) => onPick\(commit\.fullHash\)\}/)
  assert.match(dialog, /onPick=\{pickCommit\}/)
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


test('a column freed between two running lanes is the one the next tip reuses', () => {
  // Three tips open lanes 0, 1 and 2. The middle branch ends at a root, which
  // frees column 1 while column 2 is still running; the next tip takes column 1
  // (the first free column) with a fresh colour, and column 2 keeps passing.
  const rows = layoutCommitGraph([
    commit('a', ['b']),
    commit('c', ['d']),
    commit('e', ['f']),
    commit('d'),
    commit('g', ['b']),
    commit('b'),
    commit('f')
  ])
  assert.equal(rows[1].lane, 1)
  assert.equal(rows[2].lane, 2)
  assert.equal(rows[3].lane, 1)
  assert.deepEqual(rows[3].outgoing, [], 'a root closes its own lane')
  const tip = rows[4]
  assert.equal(tip.lane, 1, 'the freed middle column is reused before a new one opens')
  assert.equal(tip.color, 3, 'a reused column is a new branch and takes the next colour')
  assert.deepEqual(tip.through, [
    { lane: 0, color: 0 },
    { lane: 2, color: 2 }
  ])
  assert.equal(tip.width, 2)
})

test('an octopus merge opens one lane per parent that nobody expects yet', () => {
  const rows = layoutCommitGraph([
    commit('m', ['a', 'b', 'c']),
    commit('a', ['z']),
    commit('b', ['z']),
    commit('c', ['z']),
    commit('z')
  ])
  const merge = rows[0]
  assert.equal(merge.merge, true)
  assert.deepEqual(
    merge.outgoing.map((edge) => edge.lane),
    [1, 2, 0],
    'the later parents are handed out first, and the first parent keeps the lane'
  )
  assert.equal(merge.width, 2)
  // b and c arrive from the right and curve into z; a stays on its lane.
  assert.deepEqual(rows[4].incoming.map((edge) => edge.lane), [1, 2])
  assert.equal(rows[4].lane, 0)
})

test('two lanes waiting for the same commit both curve into its dot', () => {
  // A commit reached by three children: the leftmost lane keeps the dot and the
  // other two arrive as incoming edges, in lane order.
  const rows = layoutCommitGraph([
    commit('x', ['p', 'q']),
    commit('y', ['q']),
    commit('p', ['q']),
    commit('q')
  ])
  const q = rows[3]
  assert.equal(q.lane, 0)
  assert.equal(q.continues, true)
  assert.deepEqual(q.incoming.map((edge) => edge.lane), [1])
  assert.deepEqual(q.through, [])
})

test('lines that end at a root and start again stay on one lane, each with a new colour', () => {
  // Two unrelated straight histories listed one after the other: the second
  // tip reuses column 0 after the first root closed it, with the next colour.
  const rows = layoutCommitGraph([
    commit('a', ['b']),
    commit('b'),
    commit('c', ['d']),
    commit('d', ['e']),
    commit('e')
  ])
  for (const row of rows) {
    assert.equal(row.lane, 0)
    assert.equal(row.merge, false)
    assert.deepEqual(row.through, [])
    assert.deepEqual(row.incoming, [])
  }
  assert.deepEqual(rows.map((row) => row.color), [0, 0, 1, 1, 1])
  assert.deepEqual(rows.map((row) => row.continues), [false, true, false, true, true])
  assert.deepEqual(rows[1].outgoing, [], 'a root has no line below it')
  assert.deepEqual(rows[2].outgoing, [{ lane: 0, color: 1 }])
  assert.deepEqual(rows.map((row) => row.width), [0, 0, 0, 0, 0])
})

test('a long straight history lays out exactly as the general walk would draw it', () => {
  const commits: GitCommit[] = []
  for (let index = 0; index < 300; index += 1) {
    commits.push(commit('h' + index, index + 1 < 300 ? ['h' + (index + 1)] : []))
  }
  const rows = layoutCommitGraph(commits)
  assert.equal(rows.length, 300)
  rows.forEach((row, index) => {
    assert.equal(row.lane, 0)
    assert.equal(row.color, 0)
    assert.equal(row.continues, index > 0)
    assert.deepEqual(row.outgoing, index === 299 ? [] : [{ lane: 0, color: 0 }])
  })
})

test('a second tip listed while the first line is still open leaves the single-lane path', () => {
  // b is still waiting for a when d, another branch's head, is listed.
  const rows = layoutCommitGraph([commit('b', ['a']), commit('d', ['a']), commit('a')])
  assert.equal(rows[1].lane, 1, 'the second tip opens its own column')
  assert.equal(rows[1].continues, false)
  assert.deepEqual(rows[1].through, [{ lane: 0, color: 0 }], 'the first line passes the second tip')
  assert.deepEqual(rows[1].outgoing, [{ lane: 0, color: 1 }], 'and the tip curves back into it')
})

test('picking a row redraws only the rows whose selection changed', () => {
  const dialog = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/CommitHistoryDialog.tsx'), 'utf8')
  assert.match(dialog, /const CommitGraphListRow = memo\(function CommitGraphListRow\(/)
  // Stable callbacks: the press reads the latest selection through refs.
  assert.match(dialog, /detailOpenRef\.current = detailOpen/)
  assert.match(dialog, /selectedRef\.current = selected/)
  assert.match(dialog, /const openCommit = useCallback\(\(hash: string\) => setDetailHash\(hash\), \[\]\)/)
  assert.match(dialog, /onOpen=\{openCommit\}/)
  assert.match(dialog, /onDoubleClick=\{\(\) => onOpen\(commit\.hash\)\}/)
  // The list renders the memoized row, not an inline element per commit.
  assert.match(dialog, /<CommitGraphListRow\n\s+key=\{commit\.fullHash\}/)
})

test('commitGraphVisibleRange windows fixed-height rows with overscan and spacer heights', () => {
  assert.deepEqual(commitGraphVisibleRange(0, 420, 0), { start: 0, end: 0, topPad: 0, bottomPad: 0 })

  const top = commitGraphVisibleRange(0, 420, 1000, 5)
  assert.equal(top.start, 0)
  assert.equal(top.end, 15)
  assert.equal(top.topPad, 0)
  assert.equal(top.bottomPad, 985 * COMMIT_GRAPH_ROW_HEIGHT)

  const mid = commitGraphVisibleRange(500 * COMMIT_GRAPH_ROW_HEIGHT, 420, 1000, 5)
  assert.equal(mid.start, 495)
  assert.equal(mid.end, 515)
  assert.equal(mid.topPad, 495 * COMMIT_GRAPH_ROW_HEIGHT)
  assert.equal(mid.bottomPad, 485 * COMMIT_GRAPH_ROW_HEIGHT)

  const tail = commitGraphVisibleRange(995 * COMMIT_GRAPH_ROW_HEIGHT, 420, 1000, 5)
  assert.equal(tail.start, 990)
  assert.equal(tail.end, 1000)
  assert.equal(tail.bottomPad, 0)
  assert.equal(COMMIT_GRAPH_OVERSCAN > 0, true)
})

test('commitGraphScrollTopForRow only scrolls when the target row leaves the viewport', () => {
  const vh = 420
  assert.equal(commitGraphScrollTopForRow(5, 0, vh), 0)
  assert.equal(commitGraphScrollTopForRow(12, 0, vh), 13 * COMMIT_GRAPH_ROW_HEIGHT - vh)
  assert.equal(commitGraphScrollTopForRow(3, 200, vh), 3 * COMMIT_GRAPH_ROW_HEIGHT)
})

test('CommitHistoryDialog windows mounted rows and keeps keyboard navigation across off-screen rows', () => {
  const dialog = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/CommitHistoryDialog.tsx'), 'utf8')
  assert.match(dialog, /commitGraphVisibleRange\(/)
  assert.match(dialog, /commitGraphScrollTopForRow\(/)
  assert.match(dialog, /event\.key === 'PageDown' \|\| event\.key === 'PageUp'/)
  assert.match(dialog, /list\.slice\(start, end\)\.map/)
  assert.match(dialog, /aria-posinset=\{posInSet\}/)
  assert.match(dialog, /aria-setsize=\{setSize\}/)
})

test('filterCommitGraph matches subject, author, ref names, and hash prefixes without copying on blank query', () => {
  const sample: GitCommit[] = [
    {
      hash: '52130cd',
      fullHash: '52130cd89abcdef0123456789abcdef012345678',
      parents: ['81a6f7e000000000000000000000000000000000'],
      subject: 'perf(commit-graph): faster lane layout and virtualized rows',
      author: 'Kelong Feng',
      date: 1_700_000_300_000,
      refs: [{ name: 'main', kind: 'head' }, { name: 'origin/main', kind: 'remote' }]
    },
    {
      hash: '81a6f7e',
      fullHash: '81a6f7e99887766554433221100ffeeddccbbaa9',
      parents: ['0363248000000000000000000000000000000000'],
      subject: 'feat(sidebar): ArrowUp moves to last visible result',
      author: 'Alice Chen',
      date: 1_700_000_200_000,
      refs: [{ name: 'v0.18.1', kind: 'tag' }]
    },
    {
      hash: '0363248',
      fullHash: '0363248112233445566778899aabbccddeeff001',
      parents: [],
      subject: 'perf(search): reuse lowercased transcript chunks',
      author: 'Bob Lin',
      date: 1_700_000_100_000,
      refs: []
    }
  ]

  // Blank / whitespace query returns the exact same array reference.
  assert.equal(filterCommitGraph(sample, ''), sample)
  assert.equal(filterCommitGraph(sample, '   '), sample)

  // Subject (case-insensitive)
  assert.deepEqual(filterCommitGraph(sample, 'ARROWUP').map((c) => c.hash), ['81a6f7e'])

  // Author
  assert.deepEqual(filterCommitGraph(sample, 'kelong').map((c) => c.hash), ['52130cd'])

  // Ref / branch / tag name
  assert.deepEqual(filterCommitGraph(sample, 'v0.18').map((c) => c.hash), ['81a6f7e'])
  assert.deepEqual(filterCommitGraph(sample, 'origin/main').map((c) => c.hash), ['52130cd'])

  // Hash prefix (short & full), while mid-hash substrings do not falsely match
  assert.deepEqual(filterCommitGraph(sample, '52130').map((c) => c.hash), ['52130cd'])
  assert.deepEqual(filterCommitGraph(sample, '03632481122').map((c) => c.hash), ['0363248'])
  assert.deepEqual(filterCommitGraph(sample, '998877'), [])

  // Multi-term query across fields
  assert.deepEqual(filterCommitGraph(sample, 'perf bob').map((c) => c.hash), ['0363248'])
  assert.deepEqual(filterCommitGraph(sample, 'main virtualized').map((c) => c.hash), ['52130cd'])

  // Non-matching query
  assert.deepEqual(filterCommitGraph(sample, 'does-not-exist'), [])

  // Filtered subset still lays out and windows cleanly
  const filtered = filterCommitGraph(sample, 'perf')
  const rows = layoutCommitGraph(filtered)
  assert.equal(rows.length, 2)
  assert.deepEqual(commitGraphVisibleRange(0, 420, filtered.length), {
    start: 0,
    end: 2,
    topPad: 0,
    bottomPad: 0
  })
})

test('CommitHistoryDialog wires quick filter shortcuts, Escape clearing, and empty state', () => {
  const dialog = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/CommitHistoryDialog.tsx'), 'utf8')
  assert.ok(dialog.includes('filterCommitGraph(commits, filter)'))
  assert.ok(dialog.includes('data-escape-clears=""'))
  assert.ok(dialog.includes("event.key === '/'"))
  assert.ok(dialog.includes("event.key.toLowerCase() === 'f'"))
  assert.ok(dialog.includes("t('Filter commits')"))
  assert.ok(dialog.includes("t('No matching commits')"))
  assert.ok(dialog.includes('if (!canLoadOlder || isFiltering) return'))
  assert.ok(dialog.includes("t(loading ? 'Loading older commits…' : 'Load older commits')"))
  assert.ok(dialog.includes('change-graph__filter-more'))
  assert.ok(dialog.includes('onClick={loadOlder}'))
})

test('CommitHistoryDialog filter input supports ArrowUp and Enter into the commit list', () => {
  const dialog = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/CommitHistoryDialog.tsx'), 'utf8')
  assert.ok(dialog.includes("event.key === 'Enter' && !event.shiftKey"))
  assert.ok(dialog.includes("event.key !== 'ArrowDown' && event.key !== 'ArrowUp'"))
  assert.ok(dialog.includes('setDetailHash(first.hash)'))
})

test('ScheduledTasksDialog wires / quick search focus and ArrowDown/ArrowUp/Enter from search', () => {
  const dialog = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/ScheduledTasksDialog.tsx'), 'utf8')
  assert.ok(dialog.includes("event.key !== '/'"))
  assert.ok(dialog.includes('searchInputRef.current?.select()'))
  assert.ok(dialog.includes('handleSearchNavKey(event)'))
  assert.ok(dialog.includes("event.key !== 'ArrowDown' && event.key !== 'ArrowUp'"))
})
