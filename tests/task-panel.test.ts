import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  listBackgroundCommands,
  listDeliverables,
  listSubagentTasks,
  summariseDiff,
  visibleBackgroundCommands
} from '../src/renderer/src/lib/task-panel'
import { extractPlan } from '../src/renderer/src/lib/plan'
import { subagentTaskTool } from '../src/renderer/src/lib/subagents'
import { isImageName } from '../src/renderer/src/lib/files'
import type { GitStatus } from '../src/shared/types'
import type { AssistantItem, ToolItem } from '../src/renderer/src/lib/thread'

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
  const rows = listDeliverables([{ path: 'src/app.ts' }, { path: 'src/app.ts' }])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].path, 'src/app.ts')
})

test('a file with no path is not a row', () => {
  assert.deepEqual(listDeliverables([{ path: '' }, { path: '/' }]), [])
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

test('a live shell command becomes a background task after a two-second grace period', () => {
  const bashCommand = 'cd "C:/project" && npm run build'
  assert.deepEqual(listBackgroundCommands([
    tool({ id: 'b1', toolName: 'bash', args: { command: bashCommand }, startedAt: 10 }),
    tool({ id: 'p1', toolName: 'powershell', args: { command: 'pnpm test' }, startedAt: 12 })
  ]), [
    {
      id: 'b1',
      toolName: 'bash',
      command: bashCommand,
      label: 'npm run build',
      status: 'running',
      startedAt: 10,
      visibleAt: 2010
    },
    {
      id: 'p1',
      toolName: 'powershell',
      command: 'pnpm test',
      label: 'pnpm test',
      status: 'running',
      startedAt: 12,
      visibleAt: 2012
    }
  ])
})

test('a finished command is a task only if it outlived the grace, and keeps its outcome for the linger', () => {
  const command = { command: 'npm run build' }
  const listed = listBackgroundCommands([
    tool({ id: 'proposed', toolName: 'bash', args: command, status: 'proposed' }),
    // Long enough to have been a live task: kept, wearing how it ended.
    tool({
      id: 'long',
      toolName: 'bash',
      args: command,
      status: 'ok',
      startedAt: 10_000,
      finishedAt: 14_000
    }),
    tool({
      id: 'failed',
      toolName: 'powershell',
      args: command,
      status: 'error',
      startedAt: 10_000,
      finishedAt: 13_000,
      exitCode: 1
    }),
    tool({
      id: 'stopped',
      toolName: 'bash',
      args: command,
      status: 'aborted',
      startedAt: 10_000,
      finishedAt: 15_000
    }),
    // A quick command was never a background task; the transcript keeps it.
    tool({
      id: 'quick',
      toolName: 'bash',
      args: command,
      status: 'ok',
      startedAt: 10_000,
      finishedAt: 11_200,
      durationMs: 1_200
    }),
    // No timing at all: it was never observed as a task.
    tool({ id: 'untimed', toolName: 'bash', args: command, status: 'ok' }),
    tool({ id: 'missing-command', toolName: 'bash', startedAt: 11 }),
    tool({ id: 'g1', toolName: 'grep', args: { pattern: 'TODO' }, startedAt: 11 }),
    tool({ id: 's1', toolName: 'subagent', args: { task: 'Verify startup' }, startedAt: 11 })
  ])
  assert.deepEqual(listed.map((entry) => [entry.id, entry.status, entry.durationMs]), [
    ['long', 'ok', 4000],
    ['failed', 'error', 3000],
    ['stopped', 'aborted', 5000]
  ])
  // The row is there to show how the command ended, not to become the record:
  // thirty seconds after it finished, it leaves.
  assert.deepEqual(listed.map((entry) => entry.expiresAt), [44_000, 43_000, 45_000])
  assert.equal(listed[1].exitCode, 1)
})

test('the background list holds live work and the last thirty seconds of finished work, never a command log', () => {
  const items = [
    tool({
      id: 'a',
      toolName: 'bash',
      status: 'ok',
      args: { command: 'pnpm test' },
      startedAt: 10_000,
      finishedAt: 30_010
    }),
    tool({
      id: 'b',
      toolName: 'powershell',
      status: 'error',
      args: { command: 'pnpm build' },
      startedAt: 20_000,
      finishedAt: 22_010
    }),
    // 1s: a quick command is not a background task.
    tool({
      id: 'c',
      toolName: 'bash',
      status: 'aborted',
      args: { command: 'npm run dev' },
      startedAt: 30_000,
      finishedAt: 31_000
    }),
    // A live one waits out the grace, so a two-second command never flashes.
    tool({ id: 'd', toolName: 'bash', status: 'running', args: { command: 'npm run watch' }, startedAt: 40_000 }),
    tool({ id: 'e', toolName: 'bash', status: 'proposed', args: { command: 'rm -rf build' } })
  ]
  const commands = listBackgroundCommands(items)
  assert.deepEqual(commands.map((entry) => entry.id), ['a', 'b', 'd'])
  assert.deepEqual(commands.map((entry) => entry.status), ['ok', 'error', 'running'])
  assert.deepEqual(commands.map((entry) => entry.expiresAt), [60_010, 52_010, undefined])
  assert.deepEqual(commands.map((entry) => entry.visibleAt), [0, 0, 42_000])
})

test('the rail shows a live task at its grace and drops a finished one after thirty seconds', () => {
  const commands = listBackgroundCommands([
    tool({ id: 'live', toolName: 'bash', status: 'running', args: { command: 'npm run watch' }, startedAt: 1_000 }),
    tool({
      id: 'done',
      toolName: 'bash',
      status: 'ok',
      args: { command: 'npm run build' },
      startedAt: 2_000,
      finishedAt: 8_000
    })
  ])
  assert.deepEqual(visibleBackgroundCommands(commands, 2_999).map((entry) => entry.id), ['done'])
  assert.deepEqual(visibleBackgroundCommands(commands, 3_000).map((entry) => entry.id), ['live', 'done'])
  assert.deepEqual(visibleBackgroundCommands(commands, 37_999).map((entry) => entry.id), ['live', 'done'])
  assert.deepEqual(visibleBackgroundCommands(commands, 38_000).map((entry) => entry.id), ['live'])
  assert.deepEqual(visibleBackgroundCommands(commands, 38_001).map((entry) => entry.id), ['live'])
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

test('image deliverables are routed to the renderer, not the Files viewer', () => {
  // The set has to match IMAGE_MIME in main so a picture the viewer can draw
  // never falls through to a text tab.
  for (const name of ['shot.png', 'a.JPG', 'frame.jpeg', 'anim.gif', 'pic.webp', 'raw.bmp', 'vector.svg', 'fav.ico', 'next.avif']) {
    assert.equal(isImageName(name), true, name)
  }
  for (const name of ['note.md', 'code.ts', 'data.json', 'no-extension']) {
    assert.equal(isImageName(name), false, name)
  }
  const source = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskPanel.tsx'), 'utf8')
  assert.match(source, /isImageName\(file\.name\)/)
  assert.match(source, /tab: 'images', image: target/)
  assert.match(source, /tab: 'files', file: target/)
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
  assert.match(stage, /const direct = state\.threads\[selection\.sessionKey\]\?\.items[\s\S]{0,160}?return state\.items/)
  assert.match(stage, /transcriptLoad=\{transcriptLoad\}/)
  assert.match(stage, /loadToolOutput\(targetSessionKey, parentToolCallId, \{ retry: true \}\)/)

  const conv = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/SubagentConversation.tsx'), 'utf8')
  assert.match(conv, /transcriptLoad\?\.loading[\s\S]{0,160}?t\('Loading the full output…'\)/)
  assert.match(conv, /transcriptLoad\?\.failed[\s\S]{0,240}?t\('The full output could not be loaded\.'\)[\s\S]{0,240}?t\('Try again'\)/)
  assert.match(conv, /!task\.errorMessage && !transcriptLoad\?\.loading && !transcriptLoad\?\.failed/)
})

test('a background task row is the shell glyph, the command, its signal and its clock', () => {
  const panel = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskPanel.tsx'), 'utf8')
  assert.match(panel, /className="task-panel__task"[\s\S]{0,120}?data-status=\{task\.status\}/, 'a background row does not wear its own state')
  // The glyph names the work (the shell's own drawing); the signal is the one
  // status mark, and the clock is a reading — there is no live dot any more.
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
  assert.match(
    panel,
    /visibleBackgroundCommands\(commands, clock\)/,
    'the rail ignores the task lifetime'
  )
  assert.match(panel, /useNow\(1000, ticking\)/, 'the live clock does not tick')
  // The running count was furniture: the breathing lamp is what says work is
  // live, and the header says the section's name only.
  assert.doesNotMatch(panel, /count--live|\{count\} running/, 'the retired running count is back')
  const lib = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/lib/task-panel.ts'), 'utf8')
  assert.match(
    lib,
    /export const BACKGROUND_COMMAND_LABEL: Record<BackgroundCommandStatus, string>/,
    'the states have no words'
  )
})

test('clicking a task opens its input and output in the tool panel, not a card in the rail', () => {
  const panel = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskPanel.tsx'), 'utf8')
  const app = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
  const toolPanel = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/ToolPanel.tsx'), 'utf8')
  const page = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskRunPanel.tsx'), 'utf8')
  assert.match(panel, /onClick=\{\(\) => onOpenRun\(task\.id\)\}/, 'the row does not open the task page')
  assert.doesNotMatch(panel, /task-panel__task-detail|onToggleDetail|detailOpen/, 'the inline card is back')
  assert.match(app, /const openRun = useCallback\(/, 'App has no task-page opener')
  assert.match(app, /setRunTaskId\(toolId\)/, 'the task page does not know which task to read')
  assert.match(app, /panelView === 'task' \? \(\s*<TaskRunPanel taskId=\{runTaskId\} \/>/, 'App does not render the task page')
  assert.match(app, /<TaskPanel onOpenTask=\{openSubagentTask\} onOpenRun=\{openRun\} \/>/, 'the rail is not wired to the page')
  assert.match(app, /const TaskRunPanel = lazyDoor\(/, 'the task page is not split out of the entry bundle')
  assert.match(toolPanel, /'task'/, 'the panel view union has no task page')
  assert.match(toolPanel, /view: 'task',[\s\S]{0,140}?label: 'Task'/, 'the task tab has no entry')
  assert.match(
    toolPanel,
    /TABS\.filter\(\(entry\) => entry\.view !== 'task'\)/,
    'the task page is offered as a start card without a task'
  )
  // The page itself: the item it reads, the exact command, the output, and the
  // same signal the row wears.
  assert.match(page, /state\.items\.find\(\(entry\) => entry\.kind === 'tool' && entry\.id === taskId\)/, 'the page does not read the task')
  assert.match(page, /task-run__command/, 'the page has no input')
  assert.match(page, /<LogOutput text=\{output\} className="task-run__log" \/>/, 'the page has no output')
  assert.match(page, /<StatusSignal \/>/, 'the page has no status signal')
  assert.doesNotMatch(page, /task-run__action|Show in conversation/, 'the retired Show in conversation control is back')
  assert.match(page, /t\('Input'\)/, 'the page has no input label')
  assert.match(page, /t\('Output'\)/, 'the page has no output label')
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
  assert.match(signal, /\[data-status='running'\] \.status-signal \{[^}]*color: var\(--status-warning\)/, 'running is not amber')
  assert.match(signal, /\[data-status='ok'\] \.status-signal \{[^}]*color: var\(--status-success\)/, 'completed is not green')
  assert.match(signal, /\[data-status='error'\] \.status-signal \{[^}]*color: var\(--status-danger\)/, 'failed is not red')
  assert.match(signal, /\[data-status='aborted'\] \.status-signal \{[^}]*color: var\(--text-faint\)/, 'stopped is not grey')
  const css = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/task-panel.css'), 'utf8')
  // The rail keeps the 14px slot; the drawing and its colours live in the
  // shared sheet, where the task page uses the same lamp.
  assert.match(css, /\.task-panel__task-state \{[^}]*width: 14px;/, 'the signal slot is not reserved')
  assert.doesNotMatch(css, /task-panel__task-detail|task-panel__signal|data-detail/, 'the retired inline card is back')
  const page = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/task-run.css'), 'utf8')
  assert.match(page, /\.task-run__command \{[^}]*font-family: var\(--font-mono\);/, 'the input is not set as code')
  assert.match(page, /\.task-run__body \{[^}]*overflow-y: auto;/, 'the task page does not scroll')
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

test('the background list scroll-follow tracks latestVisibleId and threadKey', () => {
  const panel = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskPanel.tsx'), 'utf8')
  const page = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskRunPanel.tsx'), 'utf8')
  const thread = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/Thread.tsx'), 'utf8')

  assert.match(panel, /const latestVisibleId = visible\[visible\.length - 1\]\?\.id \?\? null/)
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
})

test('the task rail does not carry removed project checks', () => {
  const panel = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskPanel.tsx'), 'utf8')
  assert.doesNotMatch(panel, /ProjectChecks|Project checks/, 'the rail still carries removed project checks')
})
