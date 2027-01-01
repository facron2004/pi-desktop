import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { artifactsOfTurn, deliverablesOfTurn, listDeliverables, listSubagentTasks, summariseDiff } from '../src/renderer/src/lib/task-panel'
import {
  TASK_STATE_LABEL,
  backgroundTasksAt,
  backgroundTasksTicking,
  signalStatusOf,
  taskRecordsOfThread
} from '../src/renderer/src/lib/task-registry'
import { extractPlan } from '../src/renderer/src/lib/plan'
import { subagentTaskTool } from '../src/renderer/src/lib/subagents'
import { isArtifactName, isImageName } from '../src/renderer/src/lib/files'
import type { GitStatus } from '../src/shared/types'
import { applyEvent, applyEvents, type AssistantItem, type BashItem, type ToolItem } from '../src/renderer/src/lib/thread'

function tool(overrides: Partial<ToolItem> & Pick<ToolItem, 'id' | 'toolName'>): ToolItem {
  return {
    kind: 'tool',
    toolCallId: overrides.id,
    args: {},
    status: 'running',
    timestamp: 1,
    order: 1,
    ...overrides
  }
}

function repo(overrides: Partial<GitStatus> = {}): GitStatus {
  return {
    isRepo: true,
    root: 'C:/project',
    branch: 'main',
    detached: false,
    ahead: 0,
    behind: 0,
    files: [],
    staged: 0,
    unstaged: 0,
    clean: true,
    ...overrides
  }
}

test('a folded Environment section still names its folder', () => {
  const panel = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskPanel.tsx'), 'utf8')
  const css = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/task-panel.css'), 'utf8')
  // The header has a slot that only draws while the body is closed.
  assert.match(panel, /foldedMeta\?: ReactNode/, 'the section header has no folded slot')
  assert.match(panel, /\{open \? null : foldedMeta\}/, 'the folded slot is not gated on the closed body')
  // The Environment section hands it the folder's own name, with the path in
  // the tooltip — the rail is narrower than most paths.
  assert.match(
    panel,
    /foldedMeta=\{[\s\S]{0,240}?className="task-panel__section-folder" title=\{workspacePath\}/,
    'the folded header does not name the folder'
  )
  assert.match(panel, /basename\(workspacePath\)/, 'the header shows a path it never resolved to a name')
  assert.match(
    css,
    /\.task-panel__section-folder-name \{[^}]*text-overflow: ellipsis;/,
    'a long folder name is not ellipsized'
  )
})

test('the deliverables are one flat list, in the order the run touched them', () => {
  const rows = listDeliverables([
    { path: 'audit/shot.png' },
    { path: 'note.md' },
    { path: 'src/renderer/app.tsx' }
  ])
  assert.deepEqual(
    rows.map((row) => row.name),
    ['shot.png', 'note.md', 'app.tsx']
  )
  // The row shows a name; the path stays on the row for the tooltip and the click.
  assert.deepEqual(
    rows.map((row) => row.path),
    ['audit/shot.png', 'note.md', 'src/renderer/app.tsx']
  )
})

test('a path is never shown, so an absolute one is not a chain of folders', () => {
  const rows = listDeliverables([
    {
      path: 'C:/Users/Facron/AppData/Roaming/pi-desktop/chats/gen_pelican.js',
      target: 'C:/Users/Facron/AppData/Roaming/pi-desktop/chats/gen_pelican.js'
    }
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].name, 'gen_pelican.js')
  assert.equal(rows[0].dir, '')
  assert.equal(rows[0].target, 'C:/Users/Facron/AppData/Roaming/pi-desktop/chats/gen_pelican.js')
})

test('only a name two files share has to say which folder it is in', () => {
  const rows = listDeliverables([
    { path: 'server/store.js' },
    { path: 'web/store.js' },
    { path: 'server/routes.js' }
  ])
  assert.deepEqual(
    rows.map((row) => `${row.name} ${row.dir}`),
    ['store.js server', 'store.js web', 'routes.js ']
  )
})

test('a file that was written twice is listed once', () => {
  const rows = listDeliverables([
    { path: 'src/app.ts', target: 'first' },
    { path: 'src/app.ts', target: 'second' }
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].path, 'src/app.ts')
  assert.equal(rows[0].target, 'first')
  assert.equal(rows[0].dir, '')
})

test('a file with no path is not a row', () => {
  assert.deepEqual(listDeliverables([{ path: '' }, { path: '/' }]), [])
})

test('a turn’s artifacts are the files it made, addressed from the workspace', () => {
  const items = [
    tool({
      id: 'edit',
      toolName: 'edit',
      status: 'ok',
      args: { path: 'C:/work/src/a.ts', edits: [{ oldText: 'a', newText: 'b' }] },
      timestamp: 1
    }),
    tool({
      id: 'write',
      toolName: 'write',
      status: 'ok',
      args: { path: 'C:/work/src/b.ts', content: 'one' },
      timestamp: 2
    }),
    tool({
      id: 'image',
      toolName: 'generate_image',
      status: 'ok',
      args: { prompt: 'lighthouse' },
      details: { paths: ['C:/work/output/shot.png'] },
      timestamp: 3
    })
  ]
  const rows = deliverablesOfTurn(items, 'C:/work')
  // A generated picture is not an artifact: the transcript shows the picture
  // itself, so the 产物 card and the rail's deliverables do not repeat its file.
  assert.deepEqual(
    rows.map((row) => row.name),
    ['a.ts', 'b.ts']
  )
  assert.deepEqual(
    rows.map((row) => row.path),
    ['src/a.ts', 'src/b.ts']
  )
  // The click is handed the absolute target, not the display path.
  assert.equal(rows[0].target, 'C:/work/src/a.ts')
})

test('the line counts of the working tree add up', () => {
  const summary = summariseDiff(
    repo({
      files: [
        { path: 'a.ts', status: ' M', worktree: 'M', staged: false, untracked: false, added: 12, removed: 3 },
        { path: 'b.ts', status: ' M', worktree: 'M', staged: false, untracked: false, added: 5, removed: 1 }
      ]
    })
  )
  assert.equal(summary?.added, 17)
  assert.equal(summary?.removed, 4)
  assert.equal(summary?.files, 2)
  assert.equal(summary?.hasLineStats, true)
})

test('git reported no line counts, so only the files are known', () => {
  const summary = summariseDiff(
    repo({
      files: [
        { path: 'new.ts', status: '??', worktree: '?', staged: false, untracked: true }
      ]
    })
  )
  assert.equal(summary?.hasLineStats, false)
  assert.equal(summary?.files, 1)
})

test('a folder that is not a repository has no diff to summarise', () => {
  assert.equal(summariseDiff(repo({ isRepo: false })), null)
  assert.equal(summariseDiff(undefined), null)
})

test("the rail shows the conversation's agent commands after the grace and keeps an outcome for thirty seconds", () => {
  const inline: BashItem = {
    id: 'inline',
    kind: 'bash',
    command: 'echo hi',
    output: '',
    timestamp: 4_000,
    order: 5,
    startedAt: 4_000,
    finishedAt: 4_500,
    exitCode: 0
  }
  const items = [
    tool({
      id: 'live',
      toolCallId: 'call-live',
      toolName: 'bash',
      status: 'running',
      args: { command: 'npm run watch' },
      startedAt: 1_000
    }),
    tool({
      id: 'done',
      toolCallId: 'call-done',
      toolName: 'bash',
      status: 'ok',
      args: { command: 'npm run build' },
      startedAt: 1_500,
      finishedAt: 8_000
    }),
    tool({
      id: 'quick',
      toolCallId: 'call-quick',
      toolName: 'bash',
      status: 'ok',
      args: { command: 'git status' },
      startedAt: 2_000,
      finishedAt: 2_500
    }),
    tool({
      id: 'declined',
      toolCallId: 'call-declined',
      toolName: 'bash',
      status: 'proposed',
      args: { command: 'rm -rf build' }
    }),
    inline
  ]
  const records = taskRecordsOfThread(items, { sessionKey: 's1' })
  assert.deepEqual(records.map((record) => record.state), ['running', 'completed', 'completed', 'completed'])
  // The two-second grace gates the live row; a finished row stays for the
  // thirty-second linger and then leaves. Both edges are read from `now`.
  assert.deepEqual(backgroundTasksAt(records, 2_999).map((record) => record.target.taskKey), ['call-done'])
  assert.deepEqual(backgroundTasksAt(records, 3_000).map((record) => record.target.taskKey), ['call-live', 'call-done'])
  assert.deepEqual(backgroundTasksAt(records, 37_999).map((record) => record.target.taskKey), ['call-live', 'call-done'])
  assert.deepEqual(backgroundTasksAt(records, 38_000).map((record) => record.target.taskKey), ['call-live'])
  // A command that came back before the grace was never a background task, and
  // an inline `!` command belongs to the Commands page, not this rail.
  for (const now of [3_000, 10_000, 37_999]) {
    assert.equal(backgroundTasksAt(records, now).some((record) => record.target.taskKey === 'call-quick'), false)
    assert.equal(backgroundTasksAt(records, now).some((record) => record.source === 'you'), false)
  }
  // The clock ticks for live work and for a row still in its linger, and stops
  // once the rail has nothing left to watch.
  assert.equal(backgroundTasksTicking(records, 10_000), true)
  const finished = records.filter((record) => record.state !== 'running')
  assert.equal(backgroundTasksTicking(finished, 10_000), true)
  assert.equal(backgroundTasksTicking(finished, 38_000), false)
  assert.equal(
    backgroundTasksTicking(finished.filter((record) => record.target.taskKey === 'call-quick'), 3_000),
    false
  )
  assert.equal(TASK_STATE_LABEL.completed, 'Completed')
  assert.equal(signalStatusOf('unrecorded'), 'aborted')
})

test('the rail has no second background-command list beside the registry', () => {
  // The rail's commands are `taskRecordsOfThread`'s records; the old
  // `listBackgroundCommands`/`visibleBackgroundCommands` pair was a visibility
  // filter with its own grace and linger. It is deleted, not shadowed.
  const lib = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/lib/task-panel.ts'), 'utf8')
  assert.doesNotMatch(lib, /listBackgroundCommands|visibleBackgroundCommands|BackgroundCommand/)
  assert.doesNotMatch(lib, /commandSummary/)
  assert.match(lib, /export function listSubagentTasks/)
  assert.match(lib, /export function listDeliverables/)
})

test('subagent rows preserve child identities, titles and separate outcomes in one parallel call', () => {
  const rows = listSubagentTasks([
    tool({
      id: 's1',
      toolName: 'subagent',
      args: { tasks: [
        { task: 'Run the full test suite', label: 'Run tests' },
        { task: 'Inspect startup' },
        { task: 'Review screenshots' },
        { task: 'Check mobile layout' }
      ] },
      details: { results: [{ status: 'running' }, { status: 'completed' }, { status: 'failed' }] }
    }),
    tool({ id: 'b1', toolName: 'bash', args: { command: 'npm test' } })
  ])
  assert.deepEqual(rows.map(({ id, label, task, status }) => [id, label || task, status]), [
    ['s1:0', 'Run tests', 'running'],
    ['s1:1', 'Inspect startup', 'completed'],
    ['s1:2', 'Review screenshots', 'failed'],
    ['s1:3', 'Check mobile layout', 'queued']
  ])
})

test('only dispatched subagents count and recorded results from older sessions still appear', () => {
  const rows = listSubagentTasks([
    tool({ id: 's1', toolName: 'subagent', args: { task: 'Planned' }, status: 'proposed' }),
    tool({ id: 's2', toolName: 'subagent', args: { task: 'Verified' }, status: 'ok',
      details: { results: [{ exitCode: 0 }] }
    }),
    tool({ id: 's3', toolName: 'subagent', args: { task: 'Cancelled' }, status: 'aborted' })
  ])
  assert.deepEqual(rows.map(({ id, status }) => [id, status]), [
    ['s2:0', 'completed'], ['s3:0', 'aborted']
  ])
})

test('the task rail keeps the eight most recent dispatched subagents in transcript order', () => {
  const items = Array.from({ length: 10 }, (_, index) =>
    tool({ id: `sub-${index}`, toolName: 'subagent', args: { task: `Task ${index}` }, status: 'ok' })
  )
  assert.deepEqual(
    listSubagentTasks(items).map(({ task }) => task),
    items.slice(-8).map(({ args }) => args.task)
  )
})

test('the rail stops inside a parallel batch and skips newer proposals', () => {
  const items = [
    tool({ id: 'old', toolName: 'subagent' }),
    tool({ id: 'batch', toolName: 'subagent',
      args: { tasks: Array.from({ length: 10 }, (_, i) => ({ task: 'Review ' + i })) } }),
    tool({ id: 'last', toolName: 'swarm_task', args: { task: 'Verify' } }),
    tool({ id: 'future', toolName: 'subagent', status: 'proposed' })
  ]
  Object.defineProperty(items, 0, { get() { assert.fail('read past the visible batch') } })
  assert.deepEqual(listSubagentTasks(items).map(row => row.id), [
    'batch:3', 'batch:4', 'batch:5', 'batch:6', 'batch:7', 'batch:8', 'batch:9', 'last:0'
  ])
})

test('image deliverables are routed to the Canvas, not the Files viewer', () => {
  // The set has to match IMAGE_MIME in main so a picture the viewer can draw
  // never falls through to a text tab.
  for (const name of ['shot.png', 'a.JPG', 'frame.jpeg', 'anim.gif', 'pic.webp', 'raw.bmp', 'vector.svg', 'fav.ico', 'next.avif']) {
    assert.equal(isImageName(name), true, name)
  }
  for (const name of ['note.md', 'code.ts', 'data.json', 'no-extension']) {
    assert.equal(isImageName(name), false, name)
  }
  // An artifact is a document or a picture — what a reader opens — not source
  // the run wrote, which stays the change card's row.
  for (const name of ['report.md', 'page.html', 'page.htm', 'notes.txt', 'board.pdf', 'data.csv', 'deck.pptx', 'shot.png']) {
    assert.equal(isArtifactName(name), true, name)
  }
  for (const name of ['src/app.ts', 'data.json', 'style.css', 'script.py', 'no-extension']) {
    assert.equal(isArtifactName(name), false, name)
  }
  // The rail and the turn's artifact card are two doors to one file, so the
  // routing lives in one opener both call.
  const opener = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/lib/open-artifact.ts'),
    'utf8'
  )
  assert.match(opener, /isImageName\(name\)/)
  assert.match(opener, /tab: 'canvas', image: target/)
  assert.match(opener, /tab: 'files', file: target/)
  const rail = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/TaskPanel.tsx'),
    'utf8'
  )
  assert.match(rail, /openProducedFile\(file\.name, file\.target \?\? file\.path\)/)
  const artifacts = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/conversation/TurnArtifacts.tsx'),
    'utf8'
  )
  assert.match(artifacts, /const target = file\.target \?\? file\.path/)
  assert.match(artifacts, /openProducedFile\(file\.name, target\)/)
})

test('a turn’s artifacts are the documents and pictures it wrote, not source or a generated picture', () => {
  const rows = artifactsOfTurn([
    tool({ id: 'w1', toolName: 'write', status: 'ok', args: { path: 'C:/work/report.md' }, timestamp: 1, order: 1 }),
    tool({ id: 'w2', toolName: 'write', status: 'ok', args: { path: 'C:/work/src/app.ts' }, timestamp: 2, order: 2 }),
    tool({ id: 'w3', toolName: 'write', status: 'ok', args: { path: 'C:/work/notes.md' }, timestamp: 3, order: 3 }),
    tool({ id: 'w4', toolName: 'write', status: 'running', args: { path: 'C:/work/draft.pdf' }, timestamp: 4, order: 4 }),
    tool({ id: 'e1', toolName: 'edit', status: 'ok', args: { path: 'C:/work/README.md' }, timestamp: 5, order: 5 }),
    tool({
      id: 'g1', toolName: 'generate_image', status: 'ok', timestamp: 6, order: 6,
      details: { paths: ['C:/work/output/shot.png', 'C:/work/output/raw.webp'] }
    })
  ], 'C:/work')
  // The write of source and the edit of a document are changes, not artifacts;
  // a running write has produced nothing yet; and a generated picture is drawn
  // in the transcript itself, so its file is not repeated as an artifact.
  assert.deepEqual(rows.map(({ name, path: target }) => [name, target]), [
    ['report.md', 'report.md'],
    ['notes.md', 'notes.md']
  ])
})

test('a running checklist cannot announce completion before the tool succeeds', () => {
  const first = tool({ id: 'first', toolName: 'desktop_todo', status: 'ok',
    args: { items: [{ text: 'Check totals', status: 'in_progress' }] } })
  const last = tool({ id: 'final', toolName: 'desktop_todo',
    args: { items: [{ text: 'Check totals', status: 'completed' }] } })
  for (const status of ['running', 'aborted', 'error', 'proposed'] as const) {
    assert.equal(extractPlan([first, { ...last, status }])?.done, 0)
  }
  assert.equal(extractPlan([first, { ...last, status: 'ok' }])?.done, 1)
})

test('child progress skips checklist history but a simultaneous todo failure restores the previous plan', () => {
  let reads = 0
  const history = tool({ id: 'first', toolName: 'desktop_todo', status: 'ok',
    args: { items: [{ text: 'First', status: 'completed' }] } })
  const base = [
    history,
    tool({ id: 'child', toolName: 'subagent' }),
    { ...tool({ id: 'next', toolName: 'desktop_todo', args: { items: [{ text: 'Next', status: 'pending' }] } }),
      get kind() { reads++; return history.kind } }
  ]
  const initial = extractPlan(base, 1)
  assert.equal(initial?.sourceId, 'next')
  const progress = {
    type: 'tool_execution_update' as const, toolCallId: 'child', toolName: 'subagent',
    partialResult: { content: [], details: { results: [] } }
  }
  const frame = applyEvent(base, progress)
  reads = 0
  assert.equal(extractPlan(frame, 2), initial)
  assert.equal(reads, 0)
  const failed = applyEvents(frame, [progress, {
    type: 'tool_execution_end', toolCallId: 'next', toolName: 'desktop_todo', result: { content: [] }, isError: true
  }])
  assert.equal(extractPlan(failed, 3)?.sourceId, 'first')
})

test('TaskPanel gates tool derivations behind activeToolsRevision and isolates plan checklist streaming', () => {
  const source = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskPanel.tsx'), 'utf8')
  assert.match(source, /state\.activeToolsRevision/)
  assert.match(source, /TaskProgressSection/)
  // The commit dialogs still split their chunks out of the panel; they open
  // through lazyDoor now (React.lazy's first-mount round-trip cost ~320 ms).
  assert.match(source, /lazyDoor\(/)
  assert.doesNotMatch(source, /\blazy\(/)
  assert.equal(source.includes('useShallow'), false)
})

test('extractPlan keeps stable object identity across prose deltas and the subagent stage finds its task without subscribing to threads', () => {
  const planMessage: AssistantItem = {
    id: 'a-plan',
    kind: 'assistant',
    blocks: [{ type: 'text', text: '- [x] Inspect\n- [ ] Fix' }],
    timestamp: 1,
    order: 1,
    streaming: false
  }
  const prose1: AssistantItem = {
    id: 'a-prose',
    kind: 'assistant',
    blocks: [{ type: 'text', text: 'Working on it' }],
    timestamp: 2,
    order: 2,
    streaming: true
  }
  const prose2: AssistantItem = {
    ...prose1,
    blocks: [{ type: 'text', text: 'Working on it with more streaming prose' }]
  }
  const first = extractPlan([planMessage, prose1])
  const second = extractPlan([planMessage, prose2])
  assert.ok(first)
  assert.equal(second, first, 'unchanged prior plan keeps the same object reference during prose streaming')

  const subagentStage = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/SubagentStage.tsx'), 'utf8')
  assert.match(subagentStage, /findSubagentTask\(/)
  assert.match(subagentStage, /subagentTaskTool\(/)
  assert.equal(/useAppStore\(\s*\(?state\)?\s*=>\s*state\.threads\s*\)/.test(subagentStage), false)
})

test('subagentTaskTool and SubagentStage expose loading/failure/retry state and survive rekey for truncated transcripts', () => {
  const truncatedTool = tool({
    id: 'sub-trunc',
    toolName: 'subagent',
    args: { task: 'Audit UX' },
    status: 'ok',
    detailsTruncated: true,
    resultTruncated: true,
    resultLoading: true,
    resultLoadFailed: false
  })
  assert.deepEqual(subagentTaskTool([truncatedTool], 'sub-trunc:0'), {
    toolCallId: 'sub-trunc',
    detailsTruncated: true,
    resultTruncated: true,
    resultLoading: true,
    resultLoadFailed: false
  })

  const failedTool = { ...truncatedTool, resultLoading: false, resultLoadFailed: true }
  assert.equal(subagentTaskTool([failedTool], 'sub-trunc:0')?.resultLoadFailed, true)

  const stage = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/SubagentStage.tsx'), 'utf8')
  assert.match(stage, /state\.activeToolsRevision[\s\S]{0,80}?state\.threadsToolsRevision/)
  assert.doesNotMatch(stage, /useAppStore\(\(state\) =>[\s\S]{0,160}?state\.items\b/)
  assert.match(stage, /!isDirectActive && !state\.threads\[selection\.sessionKey\][\s\S]{0,160}?findSubagentTask\(state\.items, selection\.taskId\)/)
  assert.match(stage, /transcriptLoad=\{transcriptLoad\}/)
  assert.match(stage, /loadToolOutput\(targetSessionKey, parentToolCallId, \{ retry: true \}\)/)

  const conv = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/SubagentConversation.tsx'), 'utf8')
  assert.match(conv, /transcriptLoad\?\.loading[\s\S]{0,160}?t\('Loading the full output…'\)/)
  assert.match(conv, /transcriptLoad\?\.failed[\s\S]{0,240}?t\('The full output could not be loaded\.'\)[\s\S]{0,240}?t\('Try again'\)/)
  assert.match(conv, /!task\.errorMessage && !transcriptLoad\?\.loading && !transcriptLoad\?\.failed/)
})

test('a background task row is the shell glyph, the command, its signal and its clock', () => {
  const panel = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskPanel.tsx'), 'utf8')
  assert.match(panel, /className="task-panel__task"[\s\S]{0,160}?data-status=\{signalStatusOf\(task\.state\)\}/, 'a command row does not wear its state')
  // The glyph names the work (the shell's own drawing); the signal is the one
  // visible status mark, and the state word lives in the tooltip and name.
  assert.match(panel, /toolIconOf\(task\.toolName, 'command'\)/, 'the row does not wear the shell glyph')
  assert.match(panel, /className="task-panel__tile task-panel__tile--command"/, 'the row has no glyph tile')
  assert.match(
    panel,
    /className="task-panel__task-label task-panel__task-label--command"/,
    'the command is not set as a command'
  )
  assert.match(panel, /className="task-panel__task-time"/, 'the row has no clock')
  assert.match(panel, /className="task-panel__task-state"[\s\S]{0,80}?<StatusSignal \/>/, 'the row has no status signal')
  assert.match(panel, /import \{ StatusSignal \} from '\.\/StatusSignal'/, 'the row does not share the signal')
  assert.doesNotMatch(panel, /task-panel__dot/, 'the retired live dot is back')
  assert.match(panel, /backgroundTasksAt\(records, clock\)/, 'the rail ignores the task lifetime')
  assert.match(panel, /useNow\(1000, ticking\)/, 'the live clock does not tick')
  // The original glance is back: no empty state, no View all door, no Recent
  // fold, no other-conversation group, and no second visible state word.
  assert.doesNotMatch(
    panel,
    /onOpenCommands|View all|No commands running|Running elsewhere|task-panel__group-head|task-panel__task-word/,
    'the rail grew back the command-log furniture'
  )
  assert.match(panel, /if \(!visible\.length\) return null/, 'an empty background section stays in the rail')
  assert.doesNotMatch(panel, /count--live|\{count\} running/, 'the retired running count is back')
  // The words live in the registry, so the rail's name/tooltip and the page
  // cannot disagree.
  const lib = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/lib/task-registry.ts'), 'utf8')
  assert.match(
    lib,
    /export const TASK_STATE_LABEL: Record<TaskState, string>/,
    'the states have no words'
  )
})

test('clicking a command opens its input and output in the Commands page, not a card in the rail', () => {
  const panel = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskPanel.tsx'), 'utf8')
  const app = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
  const toolPanel = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/ToolPanel.tsx'), 'utf8')
  const page = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/CommandsPanel.tsx'), 'utf8')
  assert.match(panel, /onClick=\{\(\) => onOpenTask\(task\.target\)\}/, 'the row does not open the Commands page')
  assert.doesNotMatch(panel, /task-panel__task-detail|onToggleDetail|detailOpen/, 'the inline card is back')
  assert.match(app, /const openTask = useCallback\(/, 'App has no commands-page opener')
  assert.match(app, /setRunTaskTarget\(target\)/, 'the page does not know which command to read')
  assert.match(app, /panelView === 'commands' \? \([\s\S]{0,120}?<CommandsPanel target=\{runTaskTarget\} onSelect=\{setRunTaskTarget\} \/>/, 'App does not render the Commands page')
  assert.match(app, /<TaskPanel[\s\S]{0,180}?onOpenCommand=\{openTask\}[\s\S]{0,120}?\/>/, 'the rail is not wired to the page')
  assert.match(app, /const CommandsPanel = lazyDoor\(/, 'the Commands page is not split out of the entry bundle')
  assert.match(toolPanel, /'commands'/, 'the panel view union has no Commands page')
  assert.match(toolPanel, /view: 'commands',[\s\S]{0,140}?label: 'Commands'/, 'the Commands tab has no entry')
  assert.doesNotMatch(
    toolPanel,
    /TABS\.filter\(\(entry\) => entry\.view !== 'task'\)/,
    'the Commands page is still kept off the start cards'
  )
  // The page itself: the registry it reads, the exact command, the output, and
  // the same signal the row wears.
  assert.match(page, /taskRecordsOfThread\(/, 'the page does not read the registry')
  assert.match(page, /findTaskRecord\(/, 'the page does not resolve its target')
  assert.match(page, /commands__command/, 'the page has no input')
  assert.match(page, /<LogOutput\s+key=\{[^\n]+\}\s+text=\{output\}\s+className="commands__log"\s+follow=\{live\}\s+lineCount=\{live \? selected\.outputLines : undefined\}/, 'live output must use the incremental line count')
  assert.match(page, /<StatusSignal \/>/, 'the page has no status signal')
  assert.doesNotMatch(page, /Show in conversation/, 'the retired Show in conversation control is back')
  assert.match(page, /t\('Input'\)/, 'the page has no input label')
  assert.match(page, /t\('Output'\)/, 'the page has no output label')
  assert.match(page, /t\('Stop the run'\)/, 'the page has no honest run-level stop')
  assert.match(page, /t\('Stop your commands'\)/, 'the page has no inline-command stop')
  assert.doesNotMatch(page, /kind === 'tool' && entry\.id === taskId/, 'the page still looks a command up by a re-minted item id')
})

test('the background list scrolls inside a bounded window and follows the newest row', () => {
  const css = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/task-panel.css'), 'utf8')
  // Six 28px rows plus the 1px gaps: the section scrolls instead of pushing the
  // rest of the rail off screen.
  assert.match(css, /\.task-panel__list--commands \{[^}]*max-height: 173px;/, 'the list has no bounded height')
  assert.match(css, /\.task-panel__list--commands \{[^}]*overflow-y: auto;/, 'the bounded list does not scroll')
  const panel = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskPanel.tsx'), 'utf8')
  assert.match(
    panel,
    /className="task-panel__list task-panel__list--commands"[\s\S]{0,120}?ref=\{listRef\}/,
    'the background list is not the bounded one'
  )
  // A new command must not land out of sight below the fold.
  assert.match(panel, /list\.scrollTop = list\.scrollHeight/, 'the list does not follow its newest row')
})

test('the signal is one shared traffic light, and the rail keeps only its slot', () => {
  const signal = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/status-signal.css'), 'utf8')
  assert.match(signal, /\.status-signal \{[^}]*width: 9px;/, 'the signal has no size')
  assert.match(signal, /\.status-signal \{[^}]*background: currentColor;/, 'the signal does not wear its state colour')
  assert.doesNotMatch(signal, /box-shadow:/, 'the signal grew a blurry glow ring around its solid dot')
  assert.match(signal, /\[data-status='running'\] \.status-signal \{[^}]*color: var\(--status-warning\)/, 'running is not amber')
  assert.match(signal, /\[data-status='ok'\] \.status-signal \{[^}]*color: var\(--status-success\)/, 'completed is not green')
  assert.match(signal, /\[data-status='error'\] \.status-signal \{[^}]*color: var\(--status-danger\)/, 'failed is not red')
  assert.match(signal, /\[data-status='aborted'\] \.status-signal \{[^}]*color: var\(--text-faint\)/, 'stopped is not grey')
  const css = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/task-panel.css'), 'utf8')
  // The rail keeps the 14px slot; the drawing and its colours live in the
  // shared sheet, where the task page uses the same lamp.
  assert.match(css, /\.task-panel__task-state \{[^}]*width: 14px;/, 'the signal slot is not reserved')
  assert.doesNotMatch(css, /task-panel__task-detail|task-panel__signal|data-detail/, 'the retired inline card is back')
  const page = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/commands.css'), 'utf8')
  assert.match(page, /\.commands__command \{[^}]*font-family: var\(--font-mono\);/, 'the input is not set as code')
  assert.match(page, /\.commands__scroll \{[^}]*overflow-y: auto;/, 'the Commands page does not scroll')
  // A running lamp breathes — the one live cue, now that the header carries no
  // count — and a settled lamp holds still.
  assert.match(signal, /\[data-status='running'\] \.status-signal \{[^}]*animation: status-signal-breathe/, 'the running lamp does not breathe')
  assert.match(signal, /@keyframes status-signal-breathe/, 'the breathing keyframes are gone')
  assert.match(
    signal,
    /@media \(prefers-reduced-motion: reduce\) \{[^}]*\[data-status='running'\] \.status-signal \{[^}]*animation: none;/,
    'reduced motion does not stop the breathing'
  )
})

test('the commands list scroll-follow tracks latestVisibleId and threadKey', () => {
  const panel = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskPanel.tsx'), 'utf8')
  const page = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/CommandsPanel.tsx'), 'utf8')
  const thread = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/Thread.tsx'), 'utf8')

  assert.match(panel, /const latestVisibleId = visible\[visible\.length - 1\]\?\.target\.taskKey \?\? null/)
  assert.match(panel, /\[visibleCount, latestVisibleId, threadKey\]/)
  // The page's door back to the transcript was redundant: the rail's row opens
  // the page, and the transcript is already the full record. The event had no
  // other dispatcher, so its listener went with it.
  assert.doesNotMatch(page, /pi:reveal-tool-call/)
  assert.doesNotMatch(thread, /pi:reveal-tool-call|onRevealToolCall/)
})

test("a step's rank wears its own hue, and a finished step leaves the palette", () => {
  const panel = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskPanel.tsx'), 'utf8')
  const css = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/task-panel.css'), 'utf8')
  const tokens = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/tokens.css'), 'utf8')
  // Every row carries a rank, wrapping after the six hues.
  assert.match(panel, /const PLAN_RANK_HUES = 6/, 'the rank palette does not say how many hues it has')
  assert.match(panel, /data-rank=\{\(index % PLAN_RANK_HUES\) \+ 1\}/, 'a progress row carries no rank')
  // Each rank maps to its token, and the token has an ink in both themes.
  for (let rank = 1; rank <= 6; rank += 1) {
    assert.match(
      css,
      new RegExp(`\\.task-panel__check\\[data-rank='${rank}'\\] \\{ --plan-step: var\\(--plan-step-${rank}\\); \\}`),
      `rank ${rank} is not mapped to its hue`
    )
    const inks = tokens.match(new RegExp(`--plan-step-${rank}: #[0-9a-f]{6};`, 'g')) ?? []
    assert.equal(inks.length, 2, `--plan-step-${rank} is not tuned for both themes`)
  }
  // The number is the rank's ink; a done step settles to the one grey disc,
  // and only the active chip is fully lit.
  assert.match(
    css,
    /\.task-panel__check-mark \{[^}]*color: var\(--plan-step, var\(--text-secondary\)\);/,
    'the number does not wear the rank ink'
  )
  assert.match(
    css,
    /\[data-done\] \.task-panel__check-mark \{[^}]*background: var\(--text-tertiary\);/,
    'a done step keeps its colour'
  )
  assert.match(
    css,
    /\[data-active\] \.task-panel__check-mark \{[^}]*border-color: var\(--plan-step, var\(--text-secondary\)\);/,
    'the active chip is not fully lit'
  )
  // The step being worked on breathes with the same slow opacity pulse as the
  // running lamp; a done or idle row never animates, and reduced-motion
  // readers get the still lit chip.
  assert.match(
    css,
    /\.task-panel__check\[data-active\] \{[^}]*animation: task-step-breathe 1\.6s ease-in-out infinite;/,
    'the active step does not blink'
  )
  assert.match(
    css,
    /@keyframes task-step-breathe \{[^}]*0%,\s*100% \{\s*opacity: 1;\s*\}\s*50% \{\s*opacity: 0\.55;\s*\}\s*\}/,
    'the active step keyframes are missing or malformed'
  )
  assert.match(
    css,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.task-panel__check\[data-active\] \{\s*animation: none;\s*\}\s*\}/,
    'reduced motion does not still the active step'
  )
  assert.doesNotMatch(
    css,
    /\.task-panel__check\[data-done\][^{]*\{[^}]*animation:/,
    'a finished step animates'
  )
})

test('the task rail does not carry removed project checks', () => {
  const panel = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskPanel.tsx'), 'utf8')
  assert.doesNotMatch(panel, /ProjectChecks|Project checks/, 'the rail still carries removed project checks')
})
