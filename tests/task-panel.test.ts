import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { listBackgroundCommands, listDeliverables, listSubagentTasks, summariseDiff } from '../src/renderer/src/lib/task-panel'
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

test('a live shell command is listed by command name after a two-second grace period', () => {
  const bashCommand = 'cd "C:/project" && npm run build'
  assert.deepEqual(listBackgroundCommands([
    tool({ id: 'b1', toolName: 'bash', args: { command: bashCommand }, startedAt: 10 }),
    tool({ id: 'p1', toolName: 'powershell', args: { command: 'pnpm test' }, startedAt: 12 })
  ]), [
    { id: 'b1', command: bashCommand, label: 'npm run build', status: 'running', visibleAt: 2010 },
    { id: 'p1', command: 'pnpm test', label: 'pnpm test', status: 'running', visibleAt: 2012 }
  ])
})

test('the list keeps finished shell commands and omits proposed and non-shell tools', () => {
  const command = { command: 'npm run build' }
  const listed = listBackgroundCommands([
    tool({ id: 'proposed', toolName: 'bash', args: command, status: 'proposed' }),
    tool({ id: 'completed', toolName: 'bash', args: command, status: 'ok', startedAt: 10 }),
    tool({ id: 'failed', toolName: 'powershell', args: command, status: 'error', startedAt: 10 }),
    tool({ id: 'stopped', toolName: 'bash', args: command, status: 'aborted', startedAt: 10 }),
    tool({ id: 'missing-command', toolName: 'bash', startedAt: 11 }),
    tool({ id: 'g1', toolName: 'grep', args: { pattern: 'TODO' }, startedAt: 11 }),
    tool({ id: 's1', toolName: 'subagent', args: { task: 'Verify startup' }, startedAt: 11 })
  ])
  // A finished command keeps its row and says how it ended; a call that never
  // ran, a command with nothing to show and a non-shell tool are not tasks.
  assert.deepEqual(listed.map((entry) => [entry.id, entry.status]), [
    ['completed', 'ok'],
    ['failed', 'error'],
    ['stopped', 'aborted']
  ])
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

test('the background list keeps every command the conversation ran, with its ending', () => {
  const items: ToolItem[] = [
    // A finished command stays in the list, wearing how it ended.
    tool({ id: 'a', toolName: 'bash', status: 'ok', args: { command: 'pnpm test' }, startedAt: 10 }),
    tool({ id: 'b', toolName: 'powershell', status: 'error', args: { command: 'pnpm build' }, startedAt: 20 }),
    tool({ id: 'c', toolName: 'bash', status: 'aborted', args: { command: 'npm run dev' }, startedAt: 30 }),
    // A live one waits out the grace, so a two-second command never flashes.
    tool({ id: 'd', toolName: 'bash', status: 'running', args: { command: 'npm run watch' }, startedAt: 40 }),
    // A call that never ran is not a task the conversation used.
    tool({ id: 'e', toolName: 'bash', status: 'proposed', args: { command: 'rm -rf build' } }),
    // Reading a file is not a background task.
    tool({ id: 'f', toolName: 'read', status: 'ok', args: { path: 'src/app.ts' } })
  ]
  const commands = listBackgroundCommands(items)
  assert.deepEqual(commands.map((entry) => entry.id), ['a', 'b', 'c', 'd'])
  assert.deepEqual(commands.map((entry) => entry.status), ['ok', 'error', 'aborted', 'running'])
  // Finished rows are due at once; the live row keeps the 2 s grace.
  assert.deepEqual(commands.map((entry) => entry.visibleAt), [0, 0, 0, 2_040])
})

test('the rail draws the command state instead of a live-only dot', () => {
  const panel = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskPanel.tsx'), 'utf8')
  assert.match(
    panel,
    /<li key=\{id\} className="task-panel__task" data-status=\{status\}>/,
    'a background row does not wear its own state'
  )
  assert.doesNotMatch(panel, /data-status="running"/, 'a finished command still wears the live state')
  assert.match(panel, /className="task-panel__task-state"/, 'a finished command has no mark')
  assert.match(
    panel,
    /const BACKGROUND_COMMAND_LABEL: Record<BackgroundCommand\['status'\], string>/,
    'the states have no words'
  )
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
    /className="task-panel__list task-panel__list--commands" ref=\{listRef\}/,
    'the background list is not the bounded one'
  )
  // A new command must not land out of sight below the fold.
  assert.match(panel, /list\.scrollTop = list\.scrollHeight/, 'the list does not follow its newest row')
})

test('background command rows jump to the command in Thread and scroll-follow tracks latestVisibleId and threadKey', () => {
  const panel = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/TaskPanel.tsx'), 'utf8')
  const thread = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/Thread.tsx'), 'utf8')

  assert.match(panel, /const latestVisibleId = visible\[visible\.length - 1\]\?\.id \?\? null/)
  assert.match(panel, /\[visibleCount, latestVisibleId, threadKey\]/)
  assert.match(panel, /className="task-panel__task-line task-panel__task-action"[\s\S]{0,180}?onClick=\{\(\) => onOpenCommand\(id\)\}/)
  assert.match(panel, /new CustomEvent\('pi:reveal-tool-call', \{ detail: \{ toolId \} \}\)/)
  assert.match(thread, /window\.addEventListener\('pi:reveal-tool-call', onRevealToolCall\)/)
})
