import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { translate } from '../src/renderer/src/lib/i18n'
import { summarizeTool } from '../src/renderer/src/lib/tool-renderers'

const read = (file: string): string => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the New task control is one dropdown with a direct door and a conversation door', () => {
  const source = read('src/renderer/src/components/ScheduledTasksDialog.tsx')
  const header = source.indexOf("newTaskMenu('btn btn--primary scheduled-tasks__new')")
  assert.ok(header > 0, 'the header lost the New task dropdown')
  // The empty state renders the same control, so the two "New task" buttons
  // can never open different things.
  assert.match(source, /newTaskMenu\('btn scheduled-tasks__empty-action'\)/)
  const helper = source.indexOf('const newTaskMenu')
  assert.ok(helper > 0 && helper < header, 'the New task menu moved out of its helper')
  const helperSource = source.slice(helper, source.indexOf('return (', helper))
  assert.match(helperSource, /aria-haspopup="menu"/)
  assert.match(helperSource, /aria-expanded=\{open\}/)
  // While the chat is opening, the menu cannot open another creation door.
  assert.match(helperSource, /disabled=\{workspaces\.length === 0 \|\| startingConversation\}/)
  assert.match(helperSource, /startingConversation \? t\('Starting…'\) : t\('New task'\)/)
  const direct = helperSource.indexOf("{t('Create directly')}")
  const conversation = helperSource.indexOf("{t('Create in conversation')}")
  assert.ok(direct > 0, 'the menu lost its direct door')
  assert.ok(conversation > direct, 'the menu lost its conversation door')
  // The two rows are menu items, not buttons that open a form by themselves.
  const directRow = helperSource.slice(helperSource.lastIndexOf('<button', direct), direct)
  const conversationRow = helperSource.slice(helperSource.lastIndexOf('<button', conversation), conversation)
  assert.match(directRow, /role="menuitem"/)
  assert.match(directRow, /openNewTask\(\)/)
  assert.match(conversationRow, /role="menuitem"/)
  assert.match(conversationRow, /openConversationCreation\(\)/)
})

test('creating in a conversation opens a chat in the project and lets Pi fill the task in', () => {
  const source = read('src/renderer/src/components/ScheduledTasksDialog.tsx')
  const start = source.indexOf('const startConversationCreation')
  const end = source.indexOf('const openConversationCreation', start)
  assert.ok(start > 0 && end > start, 'the conversation creation flow moved')
  const block = source.slice(start, end)
  // The project on screen outranks the saved pointer, which can lag a
  // conversation selected in another project.
  assert.match(block, /const target = store\.workspace/)
  assert.ok(
    block.indexOf('store.workspace') < block.indexOf('settings.activeWorkspaceId'),
    'the conversation door trusts the saved project over the one on screen'
  )
  assert.match(block, /switchProject\(target\.path\)/)
  // A working mode regardless of the Plan Mode default: the tool lives there.
  assert.match(block, /\.newChat\(\{ agentMode: 'default' \}\)/)
  // A blank chat the reader already switched starts a real process; the
  // kickoff must switch that one too, not only the next start.
  assert.match(block, /previousMode !== 'default'/)
  assert.match(block, /setAgentMode\('default', draftKey\)/)
  assert.match(block, /\.send\(/)
  assert.match(block, /desktop_schedule/)
  assert.match(block, /I want to create a scheduled task/)
  // The reader's project is the task's project: the chat is opened there first.
  assert.ok(
    block.indexOf('switchProject') < block.indexOf('newChat'),
    'the chat must open in the task project before it starts'
  )
})

test('a half-written form is not thrown away by the conversation door', () => {
  const source = read('src/renderer/src/components/ScheduledTasksDialog.tsx')
  assert.match(source, /setBlockedSwitch\(\{ kind: 'conversation' \}\)/)
  assert.match(source, /if \(target\.kind === 'conversation'\) \{\s*void startConversationCreation\(\)/)
  assert.match(source, /kind: 'conversation' \}/)
  // Saving the form answers the guard; it must not then carry the chat door
  // out and create a second task.
  assert.match(source, /if \(blockedSwitch\.kind === 'conversation'\) setBlockedSwitch\(null\)/)
  assert.match(source, /else runBlockedSwitch\(\)/)
})

test('the agent tool, its bridge and the service are wired end to end', () => {
  const modes = read('src/main/pi/task-modes.ts')
  assert.match(modes, /const scheduleTool = 'desktop_schedule'/)
  assert.match(modes, /PI_DESKTOP_SCHEDULE_BRIDGE_URL/)
  assert.match(modes, /if \(scheduleEnabled\) tools\.push\(scheduleTool\)/)
  assert.match(modes, /pi\.registerTool\(\{\s*name: scheduleTool/)

  const runtime = read('src/main/pi/runtime.ts')
  assert.match(runtime, /getScheduleBridge\?: \(\) => \{ url: string; token: string \} \| undefined/)
  // The start value must survive the supervisor's field-by-field start object.
  assert.match(read('src/main/pi/supervisor.ts'), /defaultAgentMode: options\.defaultAgentMode/)
  assert.match(runtime, /PI_DESKTOP_SCHEDULE_BRIDGE_CWD: options\.cwd/)
  // A background run must not be offered the tool: its approval dialog would
  // have nobody in front of it.
  assert.match(runtime, /trace\?\.sourceAction !== 'scheduled-task'/)
  // A scheduled run is never seeded into Plan Mode, whatever the saved default.
  assert.match(runtime, /trace\?\.sourceAction === 'scheduled-task' \|\| options\.defaultAgentMode === 'default'/)

  const main = read('src/main/app-main.ts')
  assert.match(main, /new ScheduledTaskBridgeServer/)
  assert.match(main, /scheduledTaskBridgeEndpoint = await scheduledTaskBridge\.start/)
  assert.match(main, /getScheduleBridge: \(\) => scheduledTaskBridgeEndpoint/)

  const policy = read('src/main/memory/policy.ts')
  assert.match(policy, /'desktop_schedule'/)

  // Creating a task that runs later is a write: the tool stays behind the
  // permission gate instead of joining the owned-tool exemptions.
  assert.doesNotMatch(read('src/main/pi/permissions.ts'), /desktop_schedule/)

  const service = read('src/main/scheduled-tasks.ts')
  assert.match(service, /createOne\(input: ScheduledTaskInput\): ScheduledTask/)
})

test('the creation row is named by the task it wrote', () => {
  const summary = summarizeTool({
    kind: 'tool',
    id: 'call',
    toolCallId: 'call',
    toolName: 'desktop_schedule',
    args: { title: 'Morning report', kind: 'daily', time: '09:00' },
    status: 'ok',
    order: 1,
    timestamp: 0
  })
  assert.equal(summary.label, 'Scheduled task')
  assert.equal(summary.detail, 'Morning report')
  assert.equal(translate(summary.label, 'zh-CN'), '定时任务')
})

test('the new controls read in Chinese', () => {
  assert.equal(translate('Create directly', 'zh-CN'), '直接创建')
  assert.equal(translate('Create in conversation', 'zh-CN'), '在对话中创建')
  assert.equal(translate('Create a scheduled task', 'zh-CN'), '创建定时任务')
  assert.equal(translate('Starting…', 'zh-CN'), '正在开始…')
  assert.equal(translate('Could not open the project.', 'zh-CN'), '无法打开项目。')
  assert.match(
    translate(
      'I want to create a scheduled task. Ask me what you still need to know — what the task should do, when it should run, which project it belongs to, and whether every run starts a new conversation — then create it with desktop_schedule. Use the default model and reasoning effort unless I say otherwise.',
      'zh-CN'
    ),
    /定时任务/
  )
})
