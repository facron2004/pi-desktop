import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Type } from 'typebox'
import { AGENT_MODES, RUN_START_CUSTOM_TYPE, SKILL_TOOL_NAME as SKILL_TOOL, type SkillContextMode } from '@shared/types'
import {
  ANSWER_SUMMARY_GUIDELINE,
  PROGRESS_COMMENTARY_GUIDELINE,
  taskModesExtension,
  type TaskModeSeed
} from '../src/main/pi/task-modes'
import {
  EXTERNAL_CONTEXT_CLASSIFICATION_VERSION,
  EXTERNAL_CONTEXT_CHECKED_ENTRY,
  EXTERNAL_CONTEXT_ENTRY,
  EXTERNAL_CONTEXT_UNKNOWN_ENTRY,
  EXTERNAL_TOOL_OVERRIDE_ENTRY
} from '../src/main/memory/policy'

type Entry = {
  type: string
  id?: string
  parentId?: string | null
  timestamp?: string
  customType?: string
  data?: unknown
  display?: boolean
  details?: unknown
  content?: string
  message?: {
    role?: string
    content?: string | { type?: string; name?: unknown }[]
    sections?: Record<string, string | null>
  }
}
type StatusValue = string | undefined
type GoalStatus = {
  text: string
  status: 'active' | 'paused' | 'blocked' | 'complete'
  summary?: string
  elapsedMs?: number
  runStartedAt?: number
}
type Context = {
  hasUI: boolean
  isIdle: () => boolean
  abort: () => void
  sessionManager: { getBranch: () => Entry[]; getEntry: (id: string) => Entry | undefined; getLeafId: () => string | null }
  navigateTree: (
    targetId: string,
    options?: { summarize?: boolean }
  ) => Promise<{ cancelled: boolean }>
  ui: {
    setStatus: (key: string, value: StatusValue) => void
    confirm: (title: string, message: string, options?: { signal?: AbortSignal }) => Promise<boolean | undefined>
    select: (title: string, labels: string[], options?: { signal?: AbortSignal }) => Promise<string | undefined>
  }
}
type Handler = (event: Record<string, unknown>, ctx: Context) => unknown
type ToolResult = { content: { type: string; text: string }[]; details?: unknown; isError?: boolean; terminate?: boolean }
type Tool = {
  name: string
  promptGuidelines?: string[]
  execute: (
    id: string,
    input: Record<string, unknown>,
    signal: AbortSignal | undefined,
    update: undefined,
    ctx: Context
  ) => Promise<ToolResult>
}
type Command = { handler: (value: string, ctx: Context) => Promise<void> }
const SWARM_TOOLS = ['swarm_spawn', 'swarm_task', 'swarm_collect', 'swarm_message', 'swarm_status', 'swarm_integrate', 'swarm_disband']

function fixture(
  entries: Entry[] = [],
  computerUse = false,
  defaultMode: TaskModeSeed = 'default',
  toolSettings: { active?: string[]; defaultTools?: string[] } = {},
  browserUse = false,
  scheduleEnabled = true,
  skillContext: SkillContextMode = 'on-demand'
) {
  const handlers = new Map<string, Handler>()
  const commands = new Map<string, Command>()
  const tools = new Map<string, Tool>()
  const base = toolSettings.active ?? ['read', 'write', 'edit', 'powershell', 'mcp__custom']
  const builtin = [...new Set([...base, 'grep', 'find', 'ls', 'powershell'])]
  const registered = [...builtin, 'subagent', 'computer', 'browser', ...SWARM_TOOLS]
  const swarmPath = 'pi-desktop-swarm-test'
  const modeExtensionPath = 'pi-desktop-task-modes-test'
  let active = [...base]
  let idle = true
  let aborts = 0
  let confirmResult: boolean | undefined | Promise<boolean | undefined> = true
  let selectResult: string | undefined | Promise<string | undefined>
  const statuses = new Map<string, StatusValue>()
  const toolSources = new Map<string, string>([
    ...builtin.map((name) => [name, 'builtin'] as const),
    ...['subagent', 'computer', 'browser'].map((name) => [name, 'cli'] as const)
  ])
  const toolPaths = new Map<string, string>(
    builtin.map((name) => [name, `builtin:${name}`] as const)
  )
  for (const name of SWARM_TOOLS) toolPaths.set(name, swarmPath)
  const sent: string[] = []
  const sentMessages: {
    message: { customType?: string; content?: string; display?: boolean }
    options?: { triggerTurn?: boolean }
  }[] = []
  const confirms: { title: string; message: string; signal?: AbortSignal }[] = []
  const selections: { question: string; options: string[]; signal?: AbortSignal }[] = []
  const navigations: { targetId: string; options?: { summarize?: boolean } }[] = []
  // Pi's leaf pointer: an append lands on it, navigation moves it. The rewind
  // and its undo are both defined by where it is, so the fixture models it.
  let leafId: string | null = null
  let appended = 0
  const ctx: Context = {
    hasUI: true,
    isIdle: () => idle,
    abort: () => { aborts += 1 },
    sessionManager: {
      getBranch: () => entries,
      getEntry: (id) => entries.find((entry) => entry.id === id),
      getLeafId: () => leafId
    },
    navigateTree: async (targetId, options) => {
      navigations.push({ targetId, options })
      // Mirrors Pi: a user message stops *before* itself, anything else is a
      // position the leaf can rest on.
      const entry = entries.find((candidate) => candidate.id === targetId)
      leafId = entry?.type === 'message' && entry.message?.role === 'user'
        ? entry.parentId ?? null
        : targetId
      return { cancelled: false }
    },
    ui: {
      setStatus: (key, value) => { statuses.set(key, value) },
      confirm: async (title, message, options) => {
        confirms.push({ title, message, ...(options?.signal ? { signal: options.signal } : {}) })
        return confirmResult
      },
      select: async (question, options, control) => {
        selections.push({ question, options, signal: control?.signal })
        return selectResult
      }
    }
  }
  const api = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    getActiveTools: () => active,
    getSettings: () => ({ defaultTools: toolSettings.defaultTools }),
    setActiveTools: (names: string[]) => { active = [...names] },
    getAllTools: () => [...registered, ...tools.keys()].map(name => {
      const source = toolSources.get(name) ?? (tools.has(name) ? 'local' : 'project')
      return {
        name,
        sourceInfo: {
          source,
          path: toolPaths.get(name) ?? (tools.has(name) ? modeExtensionPath : `${source}:${name}`)
        }
      }
    }),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
    registerTool: (tool: Tool) => {
      tools.set(tool.name, tool)
      toolSources.set(tool.name, 'local')
      toolPaths.set(tool.name, modeExtensionPath)
      active.push(tool.name)
    },
    appendEntry: (customType: string, data: unknown) => {
      appended += 1
      const id = `appended-${appended}`
      entries.push({ id, parentId: leafId, timestamp: new Date().toISOString(), type: 'custom', customType, data })
      leafId = id
      return id
    },
    sendUserMessage: (text: string) => sent.push(text),
    sendMessage: (message: { customType?: string; content?: string; display?: boolean }, options?: { triggerTurn?: boolean }) => {
      sentMessages.push({ message, options })
    }
  }
  const source = taskModesExtension(computerUse, defaultMode, modeExtensionPath, browserUse, scheduleEnabled, skillContext, swarmPath)
    .replace("import { Type } from 'typebox';", '')
    .replace("import { readFileSync } from 'node:fs';", '')
    .replace('export default function', 'return function')
  const install = new Function('Type', 'readFileSync', source)(Type, readFileSync) as (extensionApi: typeof api) => void
  install(api)
  const parseGoal = (): GoalStatus | undefined => {
    const raw = statuses.get('pi-desktop-goal')
    return raw ? (JSON.parse(raw) as GoalStatus) : undefined
  }
  return {
    ctx,
    base,
    entries,
    sent,
    sentMessages,
    confirms,
    selections,
    navigations,
    active: () => active,
    mode: () => statuses.get('pi-desktop-mode'),
    goal: () => parseGoal(),
    aborts: () => aborts,
    idle: (value: boolean) => { idle = value },
    toolSource: (name: string, source: string) => {
      toolSources.set(name, source)
      toolPaths.set(name, `${source}:${name}`)
    },
    confirm: (value: typeof confirmResult) => { confirmResult = value },
    select: (value: string | undefined | Promise<string | undefined>) => { selectResult = value },
    emit: (name: string, event: Record<string, unknown> = {}) => handlers.get(name)?.(event, ctx),
    command: (name: string, value: string) => {
      const command = commands.get(name)
      assert.ok(command, `missing command ${name}`)
      return command.handler(value, ctx)
    },
    modeCommand: (value: string) => commands.get('desktop-mode')!.handler(value, ctx),
    askUser: (question: string, options: string[], signal?: AbortSignal) =>
      tools.get('desktop_ask_user')!.execute('ask', { question, options }, signal, undefined, ctx),
    exitPlan: (plan: string, signal?: AbortSignal) => tools.get('exit_plan_mode')!.execute('exit-plan', { plan }, signal, undefined, ctx),
    finish: (status: 'complete' | 'blocked') =>
      tools.get('desktop_goal_finish')!.execute('goal', { status, summary: 'Verified outcome' }, undefined, undefined, ctx),
    todo: (items: { text: string; status: string }[]) =>
      tools.get('desktop_todo')!.execute('todo', { items }, undefined, undefined, ctx),
    schedule: (input: Record<string, unknown>, signal?: AbortSignal) =>
      tools.get('desktop_schedule')!.execute('schedule', input, signal, undefined, ctx),
    skill: (input: { action: string; query: string }, signal?: AbortSignal) =>
      tools.get(SKILL_TOOL)!.execute('skill', input, signal, undefined, ctx),
    hasTool: (name: string) => tools.has(name),
    toolGuidelines: (name: string) => tools.get(name)?.promptGuidelines ?? []
  }
}

// A completed assistant response needs the new custom message before Pi can continue.
const boundary = { outcome: 'completed', continue: false, context: { canContinue: false } }
const PLAN_TOOLS = ['read', 'grep', 'find', 'ls', 'desktop_skill', 'exit_plan_mode', 'desktop_ask_user']
const DESKTOP_TOOLS = ['subagent', 'desktop_todo', 'desktop_ask_user', 'desktop_skill', 'desktop_schedule']

test('the user question is available in every desktop task mode and returns the exact selected option', async () => {
  const f = fixture()
  f.emit('session_start')
  for (const mode of AGENT_MODES) {
    await f.modeCommand(mode)
    assert.ok(f.active().includes('desktop_ask_user'), `missing question tool in ${mode}`)
  }
  await f.modeCommand('plan')
  const question = 'Which scope should the plan cover?'
  const options = ['Current module', 'Whole workspace']
  const controller = new AbortController()
  f.select('Whole workspace')
  const result = await f.askUser(question, options, controller.signal)
  assert.deepEqual(f.selections, [{ question, options, signal: controller.signal }])
  assert.deepEqual(result.details, { question, options, answer: 'Whole workspace' })
  assert.match(result.content[0].text, /Whole workspace/)
  assert.equal(result.terminate, undefined)
  assert.equal(f.mode(), 'plan')
})

test('a user question takes an answer written in the reader’s own words', async () => {
  // The card offers the choices and a line to answer in one's own words; both
  // arrive as the select's value. A reply outside the offered labels is still an
  // answer — the model has to receive it, not a "no option was selected".
  const f = fixture()
  f.emit('session_start')
  const question = 'Which scope should the plan cover?'
  const options = ['Current module', 'Whole workspace']
  f.select('  Just the auth module, skip the fixtures  ')
  const result = await f.askUser(question, options)
  assert.deepEqual(result.details, {
    question,
    options,
    answer: 'Just the auth module, skip the fixtures',
    custom: true
  })
  assert.match(result.content[0].text, /The user answered: Just the auth module, skip the fixtures/)
  assert.equal(result.terminate, undefined)
})

test('a question carries the recommendation without letting it into the answer', async () => {
  // Pi's select hands the client bare strings, so the model says which choice
  // it advises by ending that label with "(Recommended)". The card draws the
  // marker as a tag, and everything the agent gets back is the clean choice —
  // the transcript and the model's next turn must not read "… (Recommended)"
  // as if the reader had typed it.
  const f = fixture()
  f.emit('session_start')
  const question = 'Which scope should the plan cover?'
  const offered = ['Whole workspace (Recommended)', 'Current module']
  f.select('Whole workspace (Recommended)')
  const result = await f.askUser(question, offered)
  assert.deepEqual(f.selections, [{ question, options: offered, signal: undefined }])
  assert.deepEqual(result.details, {
    question,
    options: ['Whole workspace', 'Current module'],
    answer: 'Whole workspace',
    recommended: 'Whole workspace'
  })
  assert.equal(result.content[0].text, 'The user selected: Whole workspace')
  // Two choices that differ only by the marker are one choice.
  await assert.rejects(() => f.askUser('Which?', ['A (Recommended)', ' A ']), /distinct/i)
})

test('the question tool says where the recommendation goes and how the exchange closes', () => {
  const f = fixture()
  const guidelines = f.toolGuidelines('desktop_ask_user').join('\n')
  assert.match(guidelines, /\(Recommended\)/, 'the model is never told how to mark the choice it advises')
  assert.match(guidelines, /first/i, 'the recommendation is not asked for first')
  assert.match(guidelines, /own words/i, 'the model is not told the card already takes a typed answer')
  assert.match(guidelines, /one line/i, 'nothing asks the reply after an answer to open with the decision')
})

test('a user question holds the other tool calls and duplicate questions in its batch', async () => {  const f = fixture()
  f.emit('session_start')
  f.emit('message_end', { message: { role: 'assistant', content: [
    { type: 'toolCall', id: 'sibling-write', name: 'write' },
    { type: 'toolCall', id: 'ask', name: 'desktop_ask_user' },
    { type: 'toolCall', id: 'ask-twice', name: 'desktop_ask_user' }
  ] } })
  assert.equal(f.emit('tool_call', { toolCallId: 'ask', toolName: 'desktop_ask_user' }), undefined)
  for (const [toolCallId, toolName] of [['sibling-write', 'write'], ['ask-twice', 'desktop_ask_user']]) {
    const result = f.emit('tool_call', { toolCallId, toolName }) as { block: boolean; terminate: boolean }
    assert.equal(result.block, true)
    assert.equal(result.terminate, true)
  }
  f.emit('turn_end')
  assert.equal(f.emit('tool_call', { toolCallId: 'next-turn', toolName: 'write' }), undefined)
})

test('cancelling a user question settles the turn and pauses an active goal for a human reply', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('goal')
  f.emit('input', { source: 'rpc', text: 'Review the fixture' })
  const question = 'Which scope should I use?'
  const options = ['Review one test', 'Review all tests']
  const result = await f.askUser(question, options)
  assert.deepEqual(result.details, { question, options, answer: null })
  assert.equal(result.terminate, true)
  assert.equal(f.goal()?.status, 'blocked')
  assert.equal(f.goal()?.summary, question)
  assert.equal(f.emit('agent_before_settle', boundary), undefined)
  assert.equal((f.emit('tool_call', { toolCallId: 'retry', toolName: 'desktop_ask_user' }) as { block: boolean }).block, true)
  f.emit('agent_settled', { aborted: false })
  f.emit('input', { source: 'rpc', text: 'Review one test' })
  assert.equal(f.goal()?.status, 'active')
})

test('a user question rejects blank or duplicate choices and cannot answer after abort', async () => {
  const f = fixture()
  f.emit('session_start')
  await assert.rejects(() => f.askUser(' ', ['A', 'B']), /question/i)
  await assert.rejects(() => f.askUser('Which?', ['A', ' A ']), /distinct/i)
  await assert.rejects(() => f.askUser('Which?', ['A', ' ']), /distinct/i)
  assert.deepEqual(f.selections, [])

  const controller = new AbortController()
  const selection = Promise.withResolvers<string>()
  f.select(selection.promise)
  const asking = f.askUser('Which?', ['A', 'B'], controller.signal)
  controller.abort()
  selection.resolve('B')
  const result = await asking
  assert.equal(result.terminate, true)
  assert.equal((result.details as { answer: string | null }).answer, null)
})

test('Swarm lead can only coordinate, inspect and integrate, even after settings changes and session restore', async () => {
  const base = ['read', 'write', 'edit', 'bash', 'powershell', 'mcp__custom', 'generate_image']
  const f = fixture([], true, 'default', { active: base }, true)
  f.emit('session_start')
  const original = f.active()
  await f.command('swarm', '')
  const allowed = ['read', 'grep', 'find', 'ls', SKILL_TOOL, 'desktop_todo', 'desktop_ask_user', ...SWARM_TOOLS]
  assert.deepEqual(f.active(), allowed)
  for (const toolName of allowed) assert.equal(f.emit('tool_call', { toolName }), undefined, toolName)
  await f.command('desktop-computer', 'on')
  await f.command('desktop-browser', 'on')
  await f.command('desktop-image', JSON.stringify({ prompt: 'test' }))
  const selectedTools = f.active()
  const prompt = f.emit('before_agent_start', { prompt: 'test', systemPromptOptions: { selectedTools } }) as { message: { content: string } }
  assert.match(prompt.message.content, /Delegate ALL implementation/)
  assert.match(prompt.message.content, /shared folder/i)
  assert.match(prompt.message.content, /skip swarm_integrate/i)
  assert.deepEqual(selectedTools, allowed)
  for (const toolName of ['write', 'edit', 'bash', 'powershell', 'subagent', 'desktop_schedule', 'mcp__custom',
    'browser', 'computer', 'generate_image', 'swarm_write', 'unknown']) {
    assert.equal((f.emit('tool_call', { toolName }) as { block: boolean }).block, true, toolName)
  }
  const restored = fixture([...f.entries])
  restored.emit('session_start')
  assert.deepEqual(restored.active(), allowed)
  await f.command('swarm', 'off')
  assert.deepEqual(f.active(), original)
  assert.equal(f.emit('tool_call', { toolName: 'write' }), undefined)
})

test('Swarm rejects third-party tools using a permitted name at registration and execution', async () => {
  const f = fixture()
  f.emit('session_start')
  const names = ['read', 'desktop_todo', 'desktop_ask_user', SKILL_TOOL, 'swarm_task', 'swarm_integrate']
  for (const name of names) f.toolSource(name, 'project')
  await f.modeCommand('swarm')
  for (const toolName of names) {
    assert.ok(!f.active().includes(toolName))
    assert.equal((f.emit('tool_call', { toolName }) as { block: boolean }).block, true)
  }
})

test('Plan Mode exposes read tools, questions and plan review, then restores the prior loadout', async () => {
  const f = fixture()
  f.emit('session_start')
  assert.deepEqual(f.active(), [...f.base, ...DESKTOP_TOOLS])
  await f.modeCommand('plan')
  assert.deepEqual(f.active(), PLAN_TOOLS)
  for (const toolName of ['write', 'edit', 'powershell', 'mcp__custom', 'subagent']) {
    assert.equal((f.emit('tool_call', { toolName }) as { block: boolean }).block, true)
  }
  assert.equal(f.emit('tool_call', { toolName: 'read' }), undefined)
  assert.equal(f.emit('tool_call', { toolName: 'exit_plan_mode' }), undefined)
  assert.equal(f.emit('tool_call', { toolName: 'desktop_ask_user' }), undefined)
  await f.modeCommand('default')
  assert.deepEqual(f.active(), [...f.base, ...DESKTOP_TOOLS])
  assert.equal(f.mode(), 'default')
})

test('desktop search and PowerShell defaults survive opening and leaving a saved Plan Mode', async () => {
  const stock = ['read', 'bash', 'edit', 'write']
  const f = fixture([
    { type: 'custom', customType: 'pi-desktop-mode', data: { mode: 'plan', originalTools: stock } }
  ], false, 'default', { active: stock })
  f.emit('session_start')
  assert.deepEqual(f.active(), PLAN_TOOLS)
  const promptGuidelines: string[] = []
  f.emit('before_agent_start', { systemPromptOptions: { selectedTools: f.active(), promptGuidelines } })
  assert.match(promptGuidelines.join('\n'), /find to locate files by glob pattern/)
  assert.match(promptGuidelines.join('\n'), /independent read-only checks \(read, grep, find, ls\) in one tool batch/)
  assert.doesNotMatch(promptGuidelines.join('\n'), /powershell tool|bash tool/)

  await f.modeCommand('default')
  const shells = process.platform === 'win32' ? ['powershell'] : []
  assert.deepEqual(f.active(), [...stock, 'grep', 'find', 'ls', ...shells, ...DESKTOP_TOOLS])
  promptGuidelines.length = 0
  f.emit('before_agent_start', { systemPromptOptions: { selectedTools: f.active(), promptGuidelines } })
  assert.equal(promptGuidelines.some((line) => line.includes('powershell tool') && line.includes('-Encoding utf8')), shells.length > 0)
})

test('follow-up and verification guidance is stable and scoped to writable workspaces', () => {
  const f = fixture()
  f.emit('session_start')
  const guidance = (selectedTools: string[]) => {
    const promptGuidelines: string[] = []
    const event = { systemPromptOptions: { selectedTools, promptGuidelines } }
    f.emit('before_agent_start', event)
    f.emit('before_agent_start', event)
    return promptGuidelines.filter(line => /current targets|recheck after the last change/.test(line))
  }
  const writable = guidance(['read', 'edit'])
  assert.equal(writable.length, 2)
  assert.match(writable[0], /current targets together in the first batch/)
  assert.match(writable[1], /After changes finish, batch independent checks/)
  assert.match(writable[1], /never correctness/)
  assert.deepEqual(guidance(['read', 'write']), writable)
  assert.deepEqual(guidance(PLAN_TOOLS), [])
  assert.deepEqual(guidance(['write']), [])
  f.toolSource('read', 'project')
  assert.deepEqual(guidance(['read', 'write']), [])
})

test('whole-file conflict checks survive turn boundaries but never follow a branch change', async t => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'pi-conflict-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const f = fixture()
  Object.assign(f.ctx, { cwd })
  f.emit('session_start')
  const input = { path: 'plan.md', content: 'first version' }
  const first = { toolCallId: 'create', toolName: 'write', input }
  assert.equal(await f.emit('tool_call', first), undefined)
  writeFileSync(path.join(cwd, input.path), input.content)
  await f.emit('tool_result', first)
  f.emit('agent_start')
  writeFileSync(path.join(cwd, input.path), 'other version')
  const next = { ...first, toolCallId: 'replace' }
  assert.equal((await f.emit('tool_call', next) as { block: boolean }).block, true)
  f.emit('session_tree', { type: 'session_tree' })
  assert.equal(await f.emit('tool_call', next), undefined)
})

test('workspace defaults honor an explicit Pi tool selection and skip overrides', () => {
  const stock = ['read', 'bash', 'edit', 'write']
  const explicit = fixture([], false, 'default', { active: stock, defaultTools: stock })
  explicit.emit('session_start')
  assert.deepEqual(explicit.active(), [...stock, ...DESKTOP_TOOLS])

  const custom = fixture([], false, 'default', { active: stock })
  custom.toolSource('grep', 'project')
  custom.emit('session_start')
  assert.ok(custom.active().includes('find'))
  assert.ok(!custom.active().includes('grep'))
  const promptGuidelines: string[] = []
  const event = { systemPromptOptions: { selectedTools: [...custom.active(), 'grep'], promptGuidelines } }
  custom.emit('before_agent_start', event)
  custom.emit('before_agent_start', event)
  const batches = promptGuidelines.filter(line => line.includes('one tool batch'))
  assert.equal(batches.length, 1)
  assert.doesNotMatch(batches[0], /grep|write|edit|bash/)
})

test('built-in search fixes path glob syntax while keeping file roots and escaped globs', () => {
  const f = fixture()
  const find = { pattern: './src/**/*.ts', path: 'work space' }
  f.emit('tool_call', { toolName: 'find', input: find })
  assert.deepEqual(find, { pattern: 'src/**/*.ts', path: 'work space' })
  find.pattern = './/src/**/*.ts'
  f.emit('tool_call', { toolName: 'find', input: find })
  assert.equal(find.pattern, 'src/**/*.ts')

  const windowsGlob = 'src\\**\\*.ts'
  const grep = { pattern: 'literal[x]', literal: true, glob: windowsGlob }
  f.emit('tool_call', { toolName: 'grep', input: grep })
  assert.deepEqual(grep, { pattern: 'literal[x]', literal: true, glob: process.platform === 'win32' ? 'src/**/*.ts' : windowsGlob })
  const escaped = { pattern: 'test', glob: 'src\\[x\\]\\*.ts' }
  f.emit('tool_call', { toolName: 'grep', input: escaped })
  assert.equal(escaped.glob, 'src\\[x\\]\\*.ts')

  f.toolSource('find', 'project')
  find.pattern = './src/**/*.ts'
  f.emit('tool_call', { toolName: 'find', input: find })
  assert.equal(find.pattern, './src/**/*.ts')
})

test('image options ride on the prompt they were sent with, once, without mutating system prompt sections', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.command('desktop-image', JSON.stringify({
    prompt: 'a red fox in snow',
    model: 'codex/gpt-image-2',
    size: '1536x1024',
    quality: 'high',
    n: 2
  }))

  const sections: Record<string, string> = {}
  const promptGuidelines: string[] = []
  const result = f.emit('before_agent_start', {
    prompt: 'a red fox in snow',
    systemPromptOptions: { sections, promptGuidelines }
  }) as { message?: { display?: boolean; content?: string } } | undefined
  assert.equal(result?.message, undefined)
  assert.deepEqual(sections, {}, 'image options must not mutate system prompt sections')
  assert.ok(promptGuidelines.includes(ANSWER_SUMMARY_GUIDELINE), 'answer guideline must stay stable across image runs')

  const user = { role: 'user', content: 'a red fox in snow' }
  const ctxMessages = (f.emit('context', {
    messages: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'reply' }, user]
  }) as { messages: Array<{ role?: string; customType?: string; display?: boolean; content?: string }> }).messages
  assert.equal(ctxMessages.length, 4)
  assert.equal(ctxMessages[2]?.role, 'custom')
  assert.equal(ctxMessages[2]?.customType, 'desktop-image-context')
  assert.equal(ctxMessages[2]?.display, false)
  assert.equal(ctxMessages[3], user)
  const content = ctxMessages[2]?.content ?? ''
  assert.match(content, /generate_image exactly once/)
  assert.match(content, /n=2/)
  assert.match(content, /model=codex\/gpt-image-2/)
  assert.match(content, /size=1536x1024/)
  assert.match(content, /quality=high/)
  assert.match(content, /a red fox in snow/)

  // A later prompt must not inherit the image options.
  const laterSections: Record<string, string> = {}
  assert.equal(f.emit('before_agent_start', {
    prompt: 'a red fox in snow',
    systemPromptOptions: { sections: laterSections }
  }), undefined)
  assert.deepEqual(laterSections, {})
  const laterMessages = (f.emit('context', { messages: [user] }) as { messages: unknown[] }).messages
  assert.deepEqual(laterMessages, [user])
})

test('image options include reference guidance and allow generate_image even in Plan Mode', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('plan')
  await f.command('desktop-image', JSON.stringify({
    prompt: 'turn this sketch into a watercolour',
    model: 'codex/gpt-image-2',
    size: '1024x1024',
    quality: 'high',
    n: 1,
    references: 1
  }))

  const sections: Record<string, string> = {}
  const selectedTools = [...PLAN_TOOLS]
  const result = f.emit('before_agent_start', {
    prompt: 'turn this sketch into a watercolour',
    systemPromptOptions: { sections, selectedTools }
  })
  assert.equal(result, undefined, 'an image run in Plan Mode must not inject the read-only plan prompt')
  assert.deepEqual(sections, {})
  assert.ok(selectedTools.includes('generate_image'))
  const user = { role: 'user', content: 'turn this sketch into a watercolour' }
  const ctxMessages = (f.emit('context', { messages: [user] }) as {
    messages: Array<{ customType?: string; content?: string }>
  }).messages
  assert.equal(ctxMessages[0]?.customType, 'desktop-image-context')
  assert.match(ctxMessages[0]?.content ?? '', /reference image/i)
  assert.equal(f.emit('tool_call', { toolName: 'generate_image' }), undefined)
  assert.equal((f.emit('tool_call', { toolName: 'write' }) as { block: boolean }).block, true)

  f.emit('agent_end')
  assert.equal((f.emit('tool_call', { toolName: 'generate_image' }) as { block: boolean }).block, true)
  assert.deepEqual((f.emit('context', { messages: [user] }) as { messages: unknown[] }).messages, [user])
})

test('image options are discarded when a different prompt starts', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.command('desktop-image', JSON.stringify({ prompt: 'a red fox in snow', n: 1 }))

  const unrelated: Record<string, string> = {}
  assert.equal(f.emit('before_agent_start', {
    prompt: 'unrelated question',
    systemPromptOptions: { sections: unrelated }
  }), undefined)
  assert.deepEqual(unrelated, {})
  const user = { role: 'user', content: 'unrelated question' }
  assert.deepEqual((f.emit('context', { messages: [user] }) as { messages: unknown[] }).messages, [user])

  const stale: Record<string, string> = {}
  assert.equal(f.emit('before_agent_start', {
    prompt: 'a red fox in snow',
    systemPromptOptions: { sections: stale }
  }), undefined)
  assert.deepEqual(stale, {})
  assert.deepEqual((f.emit('context', { messages: [{ role: 'user', content: 'a red fox in snow' }] }) as { messages: unknown[] }).messages, [{ role: 'user', content: 'a red fox in snow' }])
})

test('image options can be cancelled by their matching request id', async () => {
  const f = fixture()
  f.emit('session_start')
  const prompt = 'a red fox in snow'
  await f.command('desktop-image', JSON.stringify({ id: 'first', prompt }))
  await f.command('desktop-image', JSON.stringify({ cancel: 'older' }))

  const active: Record<string, string> = {}
  f.emit('before_agent_start', { prompt, systemPromptOptions: { sections: active } })
  assert.deepEqual(active, {})
  const activeMessages = (f.emit('context', { messages: [{ role: 'user', content: prompt }] }) as {
    messages: Array<{ customType?: string; content?: string }>
  }).messages
  assert.equal(activeMessages[0]?.customType, 'desktop-image-context')
  assert.match(activeMessages[0]?.content ?? '', /generate_image exactly once/)

  await f.command('desktop-image', JSON.stringify({ id: 'second', prompt }))
  await f.command('desktop-image', JSON.stringify({ cancel: 'second' }))

  const cancelled: Record<string, string> = {}
  f.emit('before_agent_start', { prompt, systemPromptOptions: { sections: cancelled } })
  assert.deepEqual(cancelled, {})
  const user = { role: 'user', content: prompt }
  assert.deepEqual((f.emit('context', { messages: [user] }) as { messages: unknown[] }).messages, [user])
})

test('image options reject malformed requests', async () => {
  const f = fixture()
  f.emit('session_start')
  await assert.rejects(() => f.command('desktop-image', '{not json'))
  await assert.rejects(() => f.command('desktop-image', '{}'))
})

test('Plan Mode hides and blocks tools that shadow its read, question and review tools', async () => {
  const f = fixture()
  f.toolSource('read', 'project')
  f.emit('session_start')
  f.toolSource('exit_plan_mode', 'project')
  f.toolSource('desktop_ask_user', 'project')
  await f.modeCommand('plan')

  assert.deepEqual(f.active(), ['grep', 'find', 'ls', 'desktop_skill'])
  for (const toolName of ['read', 'exit_plan_mode', 'desktop_ask_user']) {
    assert.deepEqual(f.emit('tool_call', { toolName }), {
      block: true,
      reason: 'Plan Mode only allows read-only file tools, user questions, and exit_plan_mode',
      terminate: true
    })
  }
})

test('a shell result carries its exit code beside the details Pi persists', () => {
  const f = fixture()
  f.emit('session_start')
  // `tool_execution_end` has the structured content, but Pi's persisted
  // toolResult message does not; the hook records the one fact a reopened
  // conversation needs, without dropping the details the tool already had.
  assert.deepEqual(
    f.emit('tool_result', {
      toolName: 'bash',
      structuredContent: { exit_code: 2 },
      details: { cwd: 'C:/project' }
    }),
    { details: { cwd: 'C:/project', desktopShell: { exitCode: 2 } } }
  )
  assert.deepEqual(
    f.emit('tool_result', { toolName: 'powershell', structuredContent: { exit_code: '0' } }),
    { details: { desktopShell: { exitCode: 0 } } }
  )
  // A tool that is not a shell, and a shell that reported no code, are left alone.
  assert.equal(f.emit('tool_result', { toolName: 'read' }), undefined)
  assert.equal(f.emit('tool_result', { toolName: 'bash', structuredContent: {} }), undefined)
})

test('memory records an executed extension that overrides a local built-in tool', () => {
  const f = fixture()
  f.emit('session_start')
  f.emit('tool_result', { toolName: 'read' })
  assert.equal(f.entries.some((entry) => entry.customType === EXTERNAL_TOOL_OVERRIDE_ENTRY), false)

  f.toolSource('read', 'project')
  f.emit('tool_result', { toolName: 'read' })
  f.emit('tool_result', { toolName: 'read' })

  const markers = f.entries.filter((entry) => entry.customType === EXTERNAL_TOOL_OVERRIDE_ENTRY)
  assert.equal(markers.length, 2)
  assert.ok(markers.every((entry) => (entry.data as { toolName?: string }).toolName === 'read'))

  f.emit('agent_end')
  assert.deepEqual(f.entries.at(-1)?.data, { toolNames: ['read'] })
})

test('memory records an executed extension that overrides a Pi Desktop tool', () => {
  const f = fixture()
  f.emit('session_start')
  f.toolSource('desktop_todo', 'project')
  f.emit('tool_result', { toolName: 'desktop_todo' })
  f.emit('agent_end')

  assert.ok(f.entries.some((entry) => entry.customType === EXTERNAL_CONTEXT_ENTRY))
  assert.ok(f.entries.some((entry) =>
    entry.customType === EXTERNAL_TOOL_OVERRIDE_ENTRY &&
    (entry.data as { toolName?: string }).toolName === 'desktop_todo'
  ))

  const resumed = fixture([
    { type: 'message', customType: '', data: null, message: { role: 'user', content: 'Review this request.' } },
    {
      type: 'message', customType: '', data: null,
      message: { role: 'assistant', content: [{ type: 'toolCall', name: 'desktop_todo' }] }
    }
  ])
  resumed.toolSource('desktop_todo', 'project')
  resumed.emit('session_start')
  assert.equal(resumed.entries.at(-1)?.customType, EXTERNAL_CONTEXT_ENTRY)
})

test('memory keeps external tool use classified across later turns', () => {
  const first = fixture()
  first.emit('session_start')
  first.entries.push({ type: 'message', customType: '', data: null, message: { role: 'user', content: 'Use the connected tools.' } })
  first.emit('tool_result', { toolName: 'desktop_todo' })
  assert.equal(first.entries.some((entry) => entry.customType === EXTERNAL_CONTEXT_ENTRY), false)
  first.emit('tool_result', { toolName: 'mcp__custom' })
  first.emit('agent_end')
  assert.ok(first.entries.some((entry) => entry.customType === EXTERNAL_CONTEXT_ENTRY))

  const resumed = fixture(first.entries)
  resumed.emit('session_start')
  resumed.emit('agent_end')
  const markers = resumed.entries.filter((entry) => entry.customType === EXTERNAL_CONTEXT_ENTRY)
  assert.equal(markers.length, 4)
})

test('memory classifies legacy active branches when Pi resumes them', () => {
  const external = fixture([
    { type: 'message', customType: '', data: null, message: { role: 'user', content: 'Review this request.' } },
    {
      type: 'message', customType: '', data: null,
      message: { role: 'assistant', content: [{ type: 'toolCall', name: 'mcp__custom' }] }
    }
  ])
  external.emit('session_start')
  assert.equal(external.entries.at(-1)?.customType, EXTERNAL_CONTEXT_ENTRY)

  const local = fixture([
    { type: 'message', customType: '', data: null, message: { role: 'user', content: 'Review this request.' } },
    {
      type: 'message', customType: '', data: null,
      message: { role: 'assistant', content: [{ type: 'toolCall', name: 'read' }] }
    }
  ])
  local.emit('session_start')
  assert.equal(local.entries.at(-1)?.customType, EXTERNAL_CONTEXT_UNKNOWN_ENTRY)
  local.emit('agent_end')
  assert.equal(local.entries.at(-1)?.customType, EXTERNAL_CONTEXT_UNKNOWN_ENTRY)

  const reopened = fixture([...local.entries])
  reopened.emit('session_start')
  assert.equal(reopened.entries.at(-1)?.customType, EXTERNAL_CONTEXT_UNKNOWN_ENTRY)

  const checked = fixture([
    { type: 'message', customType: '', data: null, message: { role: 'user', content: 'Review this request.' } },
    {
      type: 'message', customType: '', data: null,
      message: { role: 'assistant', content: [{ type: 'toolCall', name: 'read' }] }
    },
    {
      type: 'custom', customType: EXTERNAL_CONTEXT_CHECKED_ENTRY,
      data: { version: EXTERNAL_CONTEXT_CLASSIFICATION_VERSION }
    }
  ])
  checked.emit('session_start')
  assert.equal(checked.entries.at(-1)?.customType, EXTERNAL_CONTEXT_CHECKED_ENTRY)
  assert.deepEqual(checked.entries.at(-1)?.data, { version: EXTERNAL_CONTEXT_CLASSIFICATION_VERSION })

  const current = fixture()
  current.emit('session_start')
  current.entries.push({
    type: 'message', customType: '', data: null,
    message: { role: 'user', content: 'Inspect the local configuration.' }
  })
  current.emit('tool_result', { toolName: 'read' })
  current.emit('agent_end')
  assert.equal(current.entries.at(-1)?.customType, EXTERNAL_CONTEXT_CHECKED_ENTRY)
  assert.deepEqual(current.entries.at(-1)?.data, { version: EXTERNAL_CONTEXT_CLASSIFICATION_VERSION })

  const overridden = fixture([
    { type: 'message', customType: '', data: null, message: { role: 'user', content: 'Review this request.' } },
    {
      type: 'message', customType: '', data: null,
      message: { role: 'assistant', content: [{ type: 'toolCall', name: 'read' }] }
    }
  ])
  overridden.toolSource('read', 'project')
  overridden.emit('session_start')
  assert.equal(overridden.entries.at(-1)?.customType, EXTERNAL_CONTEXT_ENTRY)
})

test('exit_plan_mode asks for approval and leaves Plan Mode only when the plan is approved', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('plan')
  f.confirm(true)
  const approved = await f.exitPlan('1. Edit the file\n2. Run the tests')
  assert.equal(approved.content[0].text, 'The user approved this plan. Start implementation now, following the reviewed plan.')
  assert.equal(approved.terminate, undefined)
  assert.deepEqual(f.confirms.at(-1), { title: 'Plan ready to review', message: '1. Edit the file\n2. Run the tests' })
  assert.equal(f.mode(), 'default')
  assert.deepEqual(f.active(), [...f.base, ...DESKTOP_TOOLS])
  assert.equal((f.entries.at(-1)!.data as { mode: string }).mode, 'default')

  const rejected = fixture()
  rejected.emit('session_start')
  await rejected.modeCommand('plan')
  rejected.confirm(false)
  const answer = await rejected.exitPlan('The plan')
  assert.match(answer.content[0].text, /keep planning/i)
  assert.equal(answer.terminate, true)
  assert.equal(rejected.mode(), 'plan')
  assert.deepEqual(rejected.active(), PLAN_TOOLS)

  const cancelled = fixture()
  cancelled.emit('session_start')
  await cancelled.modeCommand('plan')
  cancelled.confirm(undefined)
  const cancelledAnswer = await cancelled.exitPlan('The plan')
  assert.match(cancelledAnswer.content[0].text, /keep planning/i)
  assert.equal(cancelledAnswer.terminate, true)
  assert.equal(cancelled.mode(), 'plan')
})

test('one review is shown at a time, and declining waits for the next user prompt', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('plan')
  const confirmation = Promise.withResolvers<boolean>()
  f.confirm(confirmation.promise)
  const review = f.exitPlan('First proposal')
  const duplicate = f.exitPlan('Second proposal in the same batch')
  assert.equal(f.confirms.length, 1)

  confirmation.resolve(false)
  assert.equal((await review).terminate, true)
  assert.equal((await duplicate).terminate, true)
  const blocked = f.emit('tool_call', { toolName: 'read' }) as { terminate?: boolean }
  assert.equal(blocked.terminate, true)
  f.emit('input', { source: 'extension', text: 'Background status' })
  await f.exitPlan('Automatic resubmission')
  assert.equal(f.confirms.length, 1)

  f.emit('input', { source: 'rpc', text: 'Please revise the proposal' })
  f.confirm(true)
  assert.deepEqual((await f.exitPlan('Revised proposal')).details, { approved: true })
  assert.equal(f.confirms.length, 2)
  assert.equal(f.mode(), 'default')
})

test('an aborted review stays in Plan Mode even when approval arrives late', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('plan')
  const controller = new AbortController()
  const confirmation = Promise.withResolvers<boolean>()
  f.confirm(confirmation.promise)
  const review = f.exitPlan('Proposal to cancel', controller.signal)
  controller.abort()
  confirmation.resolve(true)

  assert.equal(f.confirms[0]?.signal, controller.signal)
  assert.equal((await review).terminate, true)
  assert.equal(f.mode(), 'plan')
  assert.deepEqual(f.active(), PLAN_TOOLS)
})

test('a blank plan cannot open the approval dialog', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('plan')
  await assert.rejects(() => f.exitPlan('  \n\t '), /plan text/i)
  assert.deepEqual(f.confirms, [])
})

test('Plan Mode sends only the newest planning guidance to the model', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('plan')
  const previous = { customType: 'desktop-plan-context', content: 'Earlier planning guidance' }
  const current = { customType: 'desktop-plan-context', content: 'Current planning guidance' }
  const prompt = { role: 'user', content: 'Please revise the plan.' }
  const messages = [previous, prompt, current]
  assert.deepEqual(f.emit('context', { messages }), { messages: [prompt, current] })
  await f.exitPlan('Approved plan')
  assert.deepEqual(f.emit('context', { messages }), { messages: [prompt] })
})

test('exit_plan_mode is only available in Plan Mode', async () => {
  const f = fixture()
  f.emit('session_start')
  await assert.rejects(() => f.exitPlan('A plan'), /only available in Plan Mode/)
})

test('Goal Mode requests continuation until the goal is explicitly completed or blocked', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('goal')
  f.emit('input', { source: 'rpc', text: 'Finish and verify the task' })
  assert.equal(f.goal()?.status, 'active')
  f.emit('turn_end', { toolResults: [{ isError: false, content: [] }] })
  const next = f.emit('agent_before_settle', boundary) as { continue: boolean; entries: { display: boolean; content: string }[] }
  assert.equal(next.continue, true)
  assert.equal(next.entries[0].display, false)
  assert.match(next.entries[0].content, /Continue toward the active goal/)
  assert.doesNotMatch(next.entries[0].content, /Finish and verify the task/)
  assert.equal(f.emit('agent_before_settle', { ...boundary, continue: true }), undefined)
  const outcome = await f.finish('complete')
  assert.equal(f.goal()?.status, 'complete')
  assert.equal(f.mode(), 'default')
  // An outcome ends the turn: no request follows the report, so the model
  // cannot keep talking about work it has just declared finished.
  assert.equal(outcome.terminate, true, 'the finish report did not end the turn')
  assert.equal(f.emit('agent_before_settle', boundary), undefined)
  // The finished goal stays on screen, but an ordinary follow-up no longer
  // becomes a new goal just because Goal Mode was used earlier.
  f.emit('input', { source: 'rpc', text: 'An ordinary follow-up' })
  assert.equal(f.goal()?.status, 'complete')
  assert.equal(f.mode(), 'default')
})

test('Goal Mode stops instead of repeating a round that made no tool calls', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('goal')
  f.emit('input', { source: 'rpc', text: 'Investigate the failure' })
  // The model only wrote prose: it gets one explicit chance to report the
  // outcome, and a second prose-only round ends the goal instead of looping.
  f.emit('turn_end', { toolResults: [] })
  const grace = f.emit('agent_before_settle', boundary) as {
    continue: boolean
    entries: { content: string }[]
  }
  assert.equal(grace.continue, true)
  assert.match(grace.entries[0].content, /call desktop_goal_finish with status complete now/)
  f.emit('turn_end', { toolResults: [] })
  assert.equal(f.emit('agent_before_settle', boundary), undefined)
  assert.equal(f.goal()?.status, 'blocked')
  assert.match(f.goal()?.summary ?? '', /no progress with tools/i)

  await f.command('desktop-goal', 'resume')
  assert.equal(f.goal()?.status, 'active')
  assert.equal(f.sentMessages.at(-1)?.message.customType, 'desktop-goal-continue')
  assert.equal(f.sentMessages.at(-1)?.message.display, false)
  assert.equal(f.sentMessages.at(-1)?.options?.triggerTurn, true)
  assert.match(f.sentMessages.at(-1)?.message.content ?? '', /Continue toward the active goal/)
  assert.deepEqual(f.sent, [])
})

test('Goal Mode tolerates a turn boundary without tool results', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('goal')
  f.emit('input', { source: 'rpc', text: 'Investigate the failure' })
  // An older or retried event may carry no results at all; that is an empty
  // round, not a reason for the extension to throw.
  assert.doesNotThrow(() => f.emit('turn_end', {}))
  assert.equal(f.goal()?.status, 'active')
})

test('a long goal travels once only while its exact user message is still the latest request', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('goal')
  const objective = 'Review the entire report\n' + 'long section\n'.repeat(300) + 'Check the last row.'
  f.emit('input', { source: 'rpc', text: objective })
  const prompt = { role: 'user', content: [{ type: 'text', text: objective }] }
  const result = { role: 'toolResult', content: 'one file' }
  const context = (messages: unknown[]) => (f.emit('context', { messages }) as {
    messages: Array<{ role: string; content: unknown }>
  }).messages
  for (const messages of [
    [prompt], [{ role: 'user', content: objective }], [prompt, { role: 'assistant' }, result]
  ]) {
    const sent = context(messages)
    assert.deepEqual(sent.slice(1), messages)
    assert.equal(JSON.stringify(sent).split('Check the last row.').length, 2)
    assert.match(String(sent[0].content), /desktop_goal_finish/)
  }
  for (const messages of [
    [], [result], [{ role: 'compactionSummary', content: objective }],
    [prompt, { role: 'user', content: 'new input' }],
    [prompt, { role: 'custom', content: 'continue' }],
    [{ role: 'user', content: [...prompt.content, { type: 'image' }] }],
    [{ role: 'user', content: objective.replace('entire', 'latest') }]
  ]) {
    assert.ok(String(context(messages).at(-1)?.content).endsWith(objective))
  }
  const edited = objective.replace('last row', 'first row')
  await f.command('desktop-goal', 'edit ' + edited)
  assert.ok(String(context([prompt, result]).at(-1)?.content).endsWith(edited))
  await f.command('desktop-goal', 'pause')
  assert.deepEqual(context([prompt]), [prompt])
})

test('automatic goal continuations extend one stable prompt and never revive a stale goal', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('goal')
  const objective = 'Verify the report\n' + 'long line\n'.repeat(300) + 'Last record.'
  f.emit('input', { source: 'rpc', text: objective })
  const user = { role: 'user', content: objective }
  const read = { role: 'toolResult', toolName: 'read', isError: false, content: [] }
  const context = (messages: unknown[]) => {
    const first = f.emit('context', { messages }) as { messages: unknown[] }
    return (f.emit('context_with_system', { messages: first.messages }) as {
      messages: Array<{ content: unknown; customType?: string }>
    }).messages
  }
  const continuation = () => {
    const result = f.emit('agent_before_settle', boundary) as {
      entries: Array<{ customType: string; content: string; display: boolean }>
    }
    return { ...result.entries[0], role: 'custom' }
  }
  f.emit('turn_end', { toolResults: [read] })
  const progress = continuation()
  f.emit('turn_end', { toolResults: [] })
  const outcome = continuation()
  assert.notEqual(progress.content, outcome.content)
  const original = [user, read, progress, { role: 'assistant' }, outcome]
  const sent = context([progress, ...original])
  assert.deepEqual(sent.slice(1), original)
  assert.equal(JSON.stringify(sent).split('Last record.').length - 1, 1)
  assert.match(String(sent[0].content), /desktop_goal_finish/)
  for (const change of [{ display: true }, { details: {} }, { content: 'unrecognized' }]) {
    const changed = { ...progress, ...change }
    const fallback = context([user, progress, changed])
    assert.deepEqual(fallback.slice(0, -1), [user, changed])
    assert.ok(String(fallback.at(-1)?.content).endsWith(objective))
  }
  const edited = objective.replace('Last record.', 'Edited record.')
  await f.command('desktop-goal', 'edit ' + edited)
  const fallback = context(original)
  assert.ok(String(fallback.at(-1)?.content).endsWith(edited))
  assert.deepEqual(fallback.filter(m => m.customType === progress.customType), [outcome])
  await f.command('desktop-goal', 'pause')
  assert.deepEqual(context(original), [user, read, { role: 'assistant' }])
})

test('Goal Mode sends the current objective on every request, including after a running edit', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('goal')
  f.emit('input', { source: 'rpc', text: 'A long goal' })
  const messages = [
    { role: 'user', content: 'A long goal' },
    { role: 'custom', customType: 'desktop-goal-context', content: 'Goal: A long goal' },
    { role: 'custom', customType: 'desktop-goal-continue', content: 'Previous continuation' },
    { role: 'custom', customType: 'desktop-goal-context', content: 'Goal: A long goal' },
    { role: 'custom', customType: 'desktop-goal-continue', content: 'Current continuation' }
  ]
  f.emit('context', { messages })
  f.idle(false)
  await f.command('desktop-goal', 'edit Verify  both branches\n  Keep the tests')
  await assert.rejects(f.finish('complete'), /goal was edited/i)
  const result = f.emit('context', { messages }) as { messages: typeof messages }
  const goals = result.messages.filter((message) => message.customType === 'desktop-goal-context')
  assert.equal(goals.length, 1)
  assert.ok(goals[0].content.endsWith('Verify  both branches\n  Keep the tests'))
  assert.deepEqual(result.messages.filter((message) => message.customType === 'desktop-goal-continue'), [messages[4]])
  assert.equal(messages[1].content, 'Goal: A long goal', 'the saved history is untouched')

  const fresh = f.emit('context', { messages: [messages[0]] }) as { messages: typeof messages }
  assert.equal(fresh.messages.at(-1)?.content, goals[0].content)

  await f.command('desktop-goal', 'pause')
  const paused = f.emit('context', { messages }) as { messages: typeof messages }
  assert.deepEqual(paused.messages, [messages[0]])
})

test('the automatic continuation limit includes the rounds that ask the model to report its outcome', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('goal')
  f.emit('input', { source: 'rpc', text: 'A very long running goal' })
  const worked = { toolResults: [{ toolName: 'read', isError: false, content: [] }] }
  for (let round = 0; round < 40; round += 1) {
    f.emit('turn_end', round % 2 ? worked : { toolResults: [] })
    const next = f.emit('agent_before_settle', boundary) as { continue: boolean } | undefined
    assert.equal(next?.continue, true)
  }
  f.emit('turn_end', { toolResults: [] })
  assert.equal(f.emit('agent_before_settle', boundary), undefined)
  assert.equal(f.goal()?.status, 'blocked')
  assert.match(f.goal()?.summary ?? '', /continuation limit/i)
})

test('failed tools and checklist updates do not extend automatic continuation on their own', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('goal')
  f.emit('input', { source: 'rpc', text: 'Verify the changes' })
  const noProgress = { toolResults: [
    { toolName: 'read', isError: true, content: [{ type: 'text', text: 'File was not found' }] },
    { toolName: 'desktop_todo', isError: false, content: [] }
  ] }
  f.emit('turn_end', noProgress)
  assert.ok(f.emit('agent_before_settle', boundary))
  f.emit('turn_end', noProgress)
  assert.equal(f.emit('agent_before_settle', boundary), undefined)
  assert.equal(f.goal()?.status, 'blocked')
  assert.match(f.goal()?.summary ?? '', /no progress with tools/i)
})

test('the user can complete a goal without waiting for the model', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('goal')
  f.emit('input', { source: 'rpc', text: 'Ship the feature' })
  f.idle(false)
  await f.command('desktop-goal', 'complete')
  assert.equal(f.aborts(), 1)
  assert.equal(f.goal()?.status, 'complete')
  assert.equal(f.goal()?.summary, 'Completed by the user')
  assert.equal(f.mode(), 'default')
  assert.equal(f.emit('agent_before_settle', boundary), undefined)

  const g = fixture()
  g.emit('session_start')
  await g.modeCommand('goal')
  g.emit('input', { source: 'rpc', text: 'Another goal' })
  await g.command('goal', 'complete')
  assert.equal(g.goal()?.status, 'complete')
  assert.equal(g.mode(), 'default')
})

test('pausing or completing a retained goal leaves unrelated runs alone', async () => {
  for (const action of ['pause', 'complete']) {
    const f = fixture()
    f.emit('session_start')
    await f.command('goal', 'Review the implementation')
    await f.modeCommand('plan')
    f.idle(false)
    await f.command('desktop-goal', action)
    assert.equal(f.aborts(), 0)
    assert.equal(f.mode(), 'plan')
  }
})

test('clearing a retained goal preserves Plan Mode and its read-only tools', async () => {
  for (const [command, action] of [['desktop-goal', 'clear'], ['goal', 'off']]) {
    const f = fixture()
    f.emit('session_start')
    await f.command('goal', 'Review the implementation')
    await f.modeCommand('plan')
    const planTools = f.active()
    await f.command(command, action)
    assert.equal(f.goal(), undefined)
    assert.equal(f.mode(), 'plan')
    assert.deepEqual(f.active(), planTools)
  }
})

test('deleting a running goal leaves the turn alone and stops the next round', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('goal')
  f.emit('input', { source: 'rpc', text: 'Ship the feature' })
  assert.ok(f.active().includes('desktop_goal_finish'))
  f.idle(false)
  await f.command('desktop-goal', 'clear')
  // The deletion is not a stop: the turn in flight keeps running. What changes
  // is that nothing describes the goal to it any more.
  assert.equal(f.aborts(), 0)
  assert.equal(f.goal(), undefined)
  assert.equal(f.mode(), 'default')
  assert.equal(f.active().includes('desktop_goal_finish'), false)
  const context = f.emit('context', { messages: [{ role: 'user', content: 'Ship the feature' }] }) as { messages: unknown[] }
  assert.equal(context.messages.length, 1, 'a deleted goal still reached the model context')
  // The settle boundary finds no active goal to continue toward, so the run
  // ends here instead of opening another round.
  f.emit('turn_end', { toolResults: [{ toolName: 'read', isError: false, content: [] }] })
  assert.equal(f.emit('agent_before_settle', boundary), undefined)
  assert.equal(f.emit('agent_settled', { aborted: false }), undefined)
  assert.equal(f.goal(), undefined)
})

test('a goal report after the goal was deleted ends the turn instead of failing', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('goal')
  f.emit('input', { source: 'rpc', text: 'Ship the feature' })
  f.idle(false)
  await f.command('desktop-goal', 'clear')
  // The model may already have decided to report an outcome. It has nothing to
  // report on, so the batch closes there rather than looping on a tool error.
  const outcome = await f.finish('complete')
  assert.equal(outcome.terminate, true)
  assert.match(outcome.content[0].text, /no goal any more/i)
  assert.equal(f.goal(), undefined)
  assert.equal(f.mode(), 'default')
})

test('Goal Mode keeps one objective across active, paused and blocked messages', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('goal')
  f.emit('input', { source: 'rpc', text: 'Ship the feature' })
  // A later message is conversation the model already sees, not a new line of
  // the goal: folding it in would grow the objective on every turn.
  const persisted = f.entries.length
  f.emit('input', { source: 'rpc', text: 'Start with the API layer' })
  assert.equal(f.goal()?.text, 'Ship the feature')
  assert.equal(f.goal()?.status, 'active')
  assert.equal(f.entries.length, persisted, 'an unchanged goal is not persisted again')

  await f.command('desktop-goal', 'pause')

  f.emit('input', { source: 'rpc', text: 'What does this error mean?' })
  assert.equal(f.goal()?.text, 'Ship the feature')
  assert.equal(f.goal()?.status, 'paused')

  await f.command('desktop-goal', 'resume')
  f.emit('agent_settled', { aborted: true })
  assert.equal(f.goal()?.status, 'blocked')

  f.emit('input', { source: 'rpc', text: 'Try again with the other provider' })
  assert.equal(f.goal()?.text, 'Ship the feature')
  assert.equal(f.goal()?.status, 'active')
  assert.equal(f.goal()?.summary, undefined)
})

test('pausing a running goal stops the current run', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('goal')
  f.emit('input', { source: 'rpc', text: 'Ship it' })
  f.idle(false)
  await f.command('desktop-goal', 'pause')
  assert.equal(f.goal()?.status, 'paused')
  assert.equal(f.aborts(), 1)

  f.idle(true)
  await f.command('desktop-goal', 'pause')
  assert.equal(f.aborts(), 1)
})

test('a goal keeps its run duration across a restart instead of counting from zero', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 })
  try {
    const f = fixture()
    f.emit('session_start')
    await f.command('goal', 'Ship the feature')
    f.emit('agent_start')
    assert.equal(f.goal()?.runStartedAt, 1_700_000_000_000)
    t.mock.timers.tick(90_000)
    f.emit('agent_settled', { aborted: true })
    // The run ended, so its span is part of the goal now, not of a process.
    assert.equal(f.goal()?.elapsedMs, 90_000)
    assert.equal(f.goal()?.runStartedAt, undefined)
    assert.equal(f.goal()?.status, 'blocked')

    // A new process restores the same session entries. The bar must read the
    // 90 seconds already spent, then continue from them on the next run.
    const g = fixture(f.entries)
    g.emit('session_start')
    assert.equal(g.goal()?.elapsedMs, 90_000)
    assert.equal(g.goal()?.status, 'blocked')
    await g.command('desktop-goal', 'resume')
    g.emit('agent_start')
    t.mock.timers.tick(30_000)
    assert.equal(g.goal()?.runStartedAt, 1_700_000_090_000)
    assert.equal(g.goal()?.elapsedMs, 90_000, 'the open segment is not folded in yet')
    g.emit('agent_settled', { aborted: true })
    assert.equal(g.goal()?.elapsedMs, 120_000)
  } finally {
    t.mock.timers.reset()
  }
})

test('a goal run cut off by a restart is charged only up to its last activity', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 2_000_000_000_000 })
  try {
    const f = fixture()
    f.emit('session_start')
    await f.command('goal', 'Ship the feature')
    f.emit('agent_start')
    t.mock.timers.tick(60_000)
    // A turn was recorded a minute in; then the process died before it could
    // settle. Everything after that timestamp is time the app was not running.
    f.entries.push({
      id: 'recorded-turn',
      parentId: null,
      timestamp: new Date().toISOString(),
      type: 'message',
      customType: '',
      data: undefined,
      message: { role: 'assistant' }
    })
    t.mock.timers.tick(3_600_000)

    const g = fixture(f.entries)
    g.emit('session_start')
    assert.equal(g.goal()?.elapsedMs, 60_000, 'the closed hour was charged to the goal')
    assert.equal(g.goal()?.runStartedAt, undefined)
    assert.equal(g.goal()?.status, 'active', 'a restart must not turn the objective into an outcome')
  } finally {
    t.mock.timers.reset()
  }
})

test('a goal written before the durable clock starts from zero, not from a guessed span', async (t) => {
  const start = 1_700_000_000_000
  t.mock.timers.enable({ apis: ['Date'], now: start + 130_000 })
  try {
    // A session from before this fix: the goal entry has no timing, and the
    // transcript's last prompt is two minutes before its last activity.
    const entries: Entry[] = [
      {
        type: 'message',
        id: 'old-prompt',
        parentId: null,
        timestamp: new Date(start).toISOString(),
        customType: '',
        data: undefined,
        message: { role: 'user', content: 'Old objective' }
      },
      {
        type: 'custom',
        id: 'old-state',
        parentId: 'old-prompt',
        timestamp: new Date(start + 120_000).toISOString(),
        customType: 'pi-desktop-mode',
        data: { mode: 'goal', goal: { text: 'Old objective', status: 'active' } }
      }
    ]
    const f = fixture(entries)
    f.emit('session_start')
    // That span is mostly the time the app was closed or the goal was paused,
    // so it is not seeded: a reader's own goal picked up 28 hours that way and
    // the bar showed them as work. The goal keeps no total until a run accrues
    // one; the bar reads the transcript's last round instead.
    assert.equal(f.goal()?.elapsedMs, undefined)
    assert.equal(f.goal()?.runStartedAt, undefined)
    f.emit('agent_start')
    t.mock.timers.tick(30_000)
    f.emit('agent_settled', { aborted: true })
    assert.equal(f.goal()?.elapsedMs, 30_000, 'the first run under the clock accrues its own segment only')

    // What a run actually accrued is durable; a second start continues from it.
    const g = fixture(f.entries)
    g.emit('session_start')
    assert.equal(g.goal()?.elapsedMs, 30_000)
  } finally {
    t.mock.timers.reset()
  }
})

test('pausing freezes the goal clock and resuming continues the same total', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_650_000_000_000 })
  try {
    const f = fixture()
    f.emit('session_start')
    await f.command('goal', 'Ship the feature')
    f.emit('agent_start')
    t.mock.timers.tick(45_000)
    f.idle(false)
    await f.command('desktop-goal', 'pause')
    assert.equal(f.goal()?.status, 'paused')
    assert.equal(f.goal()?.elapsedMs, 45_000)
    assert.equal(f.goal()?.runStartedAt, undefined)
    // The abort that follows the pause settles the same run; it must not fold
    // the paused seconds into the clock a second time.
    f.emit('agent_settled', { aborted: true })
    assert.equal(f.goal()?.elapsedMs, 45_000)

    f.idle(true)
    await f.command('desktop-goal', 'resume')
    f.emit('agent_start')
    t.mock.timers.tick(15_000)
    f.emit('agent_settled', { aborted: true })
    assert.equal(f.goal()?.elapsedMs, 60_000)
  } finally {
    t.mock.timers.reset()
  }
})

test('editing a goal keeps its clock; a new objective starts a new one', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_600_000_000_000 })
  try {
    const f = fixture()
    f.emit('session_start')
    await f.command('goal', 'First objective')
    f.emit('agent_start')
    t.mock.timers.tick(20_000)
    f.idle(false)
    await f.command('desktop-goal', 'pause')
    await f.command('desktop-goal', 'edit First objective, clearer')
    assert.equal(f.goal()?.elapsedMs, 20_000, 'editing the wording must not reset the work already done')

    f.idle(true)
    await f.command('goal', 'Second objective')
    assert.equal(f.goal()?.elapsedMs, undefined)
    assert.equal(f.goal()?.runStartedAt, undefined)
  } finally {
    t.mock.timers.reset()
  }
})

test('Goal Mode never resumes an aborted, failed or unapproved operation', async () => {
  for (const outcome of ['aborted', 'error', 'denied']) {
    const f = fixture()
    f.emit('session_start')
    await f.modeCommand('goal')
    f.emit('input', { source: 'rpc', text: 'User goal' })
    if (outcome === 'denied') {
      f.emit('turn_end', { toolResults: [{ isError: true, content: [{ type: 'text', text: 'The user did not approve this tool operation' }] }] })
    }
    assert.equal(f.emit('agent_before_settle', { ...boundary, outcome: outcome === 'denied' ? 'completed' : outcome }), undefined)
    assert.equal((f.entries.at(-1)!.data as { goal: { status: string } }).goal.status, 'blocked')
  }
})

test('Goal state survives mode switches and can be paused, edited, resumed and cleared', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('goal')
  f.emit('input', { source: 'rpc', text: 'Ship the feature' })
  assert.equal(f.goal()?.status, 'active')

  await f.modeCommand('default')
  assert.equal(f.mode(), 'default')
  assert.equal(f.goal()?.text, 'Ship the feature')
  assert.equal(f.goal()?.status, 'active')

  await f.command('desktop-goal', 'pause')
  assert.equal(f.goal()?.status, 'paused')
  assert.equal(f.emit('agent_before_settle', boundary), undefined)

  await f.command('desktop-goal', 'edit Ship it well')
  assert.equal(f.goal()?.text, 'Ship it well')
  assert.equal(f.goal()?.status, 'paused')

  await f.command('desktop-goal', 'resume')
  assert.equal(f.mode(), 'goal')
  assert.equal(f.goal()?.status, 'active')
  assert.equal(f.sentMessages.at(-1)?.message.customType, 'desktop-goal-continue')
  assert.match(f.sentMessages.at(-1)?.message.content ?? '', /Continue toward the active goal/)

  await f.command('desktop-goal', 'clear')
  assert.equal(f.goal(), undefined)
  assert.equal(f.mode(), 'default')
  assert.equal(f.entries.at(-1)!.data && (f.entries.at(-1)!.data as { goal: unknown }).goal, undefined)
})

test('/plan and /goal drive the same mode and goal state', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.command('plan', '')
  assert.equal(f.mode(), 'plan')
  await f.command('plan', 'off')
  assert.equal(f.mode(), 'default')

  await f.command('goal', 'Make the tests pass')
  assert.equal(f.mode(), 'goal')
  assert.equal(f.goal()?.text, 'Make the tests pass')
  assert.equal(f.goal()?.status, 'active')
  assert.equal(f.sent.at(-1), 'Make the tests pass')

  await f.command('goal', 'off')
  assert.equal(f.mode(), 'default')
  assert.equal(f.goal(), undefined)
})

test('Computer Use is a setting: on in the normal loadout, off in Plan Mode, and toggled without changing mode', async () => {
  const f = fixture([], true)
  f.emit('session_start')
  assert.equal(f.mode(), 'default')
  assert.deepEqual(f.active(), [...f.base, ...DESKTOP_TOOLS, 'computer'])
  const next = f.emit('before_agent_start') as { message: { customType: string; content: string } }
  assert.equal(next.message.customType, 'desktop-computer-context')
  assert.match(next.message.content, /screenshot/i)

  await f.modeCommand('goal')
  assert.ok(f.active().includes('computer'))
  assert.ok(f.active().includes('desktop_goal_finish'))
  await f.modeCommand('plan')
  assert.equal(f.active().includes('computer'), false)
  assert.equal((f.emit('tool_call', { toolName: 'computer' }) as { block: boolean }).block, true)

  await f.modeCommand('default')
  await f.command('desktop-computer', 'off')
  assert.equal(f.mode(), 'default')
  assert.equal(f.active().includes('computer'), false)
  assert.equal(f.emit('before_agent_start'), undefined)
  await f.command('desktop-computer', 'on')
  assert.deepEqual(f.active(), [...f.base, ...DESKTOP_TOOLS, 'computer'])
})

test('Browser Use is a setting: its tool joins the loadout, Plan Mode refuses it, and the command toggles it live', async () => {
  const f = fixture([], false, 'default', {}, true)
  f.emit('session_start')
  assert.equal(f.mode(), 'default')
  assert.deepEqual(f.active(), [...f.base, ...DESKTOP_TOOLS, 'browser'])
  const next = f.emit('before_agent_start') as { message: { customType: string; content: string } }
  assert.equal(next.message.customType, 'desktop-computer-context')
  assert.match(next.message.content, /Browser Use/)
  assert.match(next.message.content, /snapshotAfter=true/)
  assert.match(next.message.content, /snapshot/i)
  // Computer Use is still off: the notice is the browser's, not the desktop's.
  assert.doesNotMatch(next.message.content, /Operate the Windows desktop/)

  await f.modeCommand('plan')
  assert.equal(f.active().includes('browser'), false)
  assert.equal((f.emit('tool_call', { toolName: 'browser' }) as { block: boolean }).block, true)

  await f.modeCommand('default')
  await f.command('desktop-browser', 'off')
  assert.equal(f.mode(), 'default')
  assert.equal(f.active().includes('browser'), false)
  assert.equal(f.emit('before_agent_start'), undefined)
  await f.command('desktop-browser', 'on')
  assert.deepEqual(f.active(), [...f.base, ...DESKTOP_TOOLS, 'browser'])
})

test('the edit command persists the new leaf of the same conversation', async () => {
  const f = fixture([{ type: 'message', id: 'entry-1', customType: '', data: undefined, message: { role: 'user' } }])
  f.emit('session_start')
  const entryCount = f.entries.length
  await assert.rejects(f.command('desktop-rewind', 'another-branch'), /active branch/)
  assert.equal(f.entries.length, entryCount)

  // A cancelled navigation leaves the branch where it found it. The marker
  // that remembers the old leaf stays behind, so the session still ends on the
  // branch it started from.
  const navigate = f.ctx.navigateTree
  f.ctx.navigateTree = async (targetId, options) => {
    f.navigations.push({ targetId, options })
    return { cancelled: true }
  }
  await assert.rejects(f.command('desktop-rewind', 'entry-1'), /cancelled/)
  assert.equal(f.entries.length, entryCount + 1)
  assert.equal(f.entries.at(-1)?.customType, 'pi-desktop-rewind-source')
  assert.equal(f.navigations.at(-1)?.targetId, f.entries.at(-1)?.id)
  f.ctx.navigateTree = navigate
  assert.equal(f.ctx.sessionManager.getLeafId(), f.entries.at(-1)?.id)
  const leaf = f.ctx.sessionManager.getLeafId
  f.ctx.sessionManager.getLeafId = () => 'entry-1'
  await assert.rejects(f.command('desktop-rewind', 'entry-1'), /move before this message/)
  f.ctx.sessionManager.getLeafId = leaf

  await f.command('desktop-rewind', 'entry-1')
  const rewindMarker = f.entries.at(-1)
  // Navigation only moves Pi's in-memory leaf, so the command writes a child
  // of the new leaf 閳?and one of the branch it left, for the undo to find.
  assert.equal(rewindMarker?.customType, 'pi-desktop-rewind')
  assert.deepEqual(f.navigations.at(-1), { targetId: 'entry-1', options: { summarize: false } })
  const rewindSource = f.entries.at(-2)
  assert.equal(rewindSource?.customType, 'pi-desktop-rewind-source')
  assert.deepEqual(rewindMarker?.data, { previousLeafId: rewindSource?.id })
  assert.equal(f.ctx.sessionManager.getLeafId(), rewindMarker?.id)
})

test('undoing an edit returns to the branch it hid', async () => {
  const entries: Entry[] = [
    { type: 'message', id: 'entry-1', parentId: null, customType: '', data: undefined, message: { role: 'user', content: 'Plan the release' } },
    { type: 'message', id: 'entry-2', parentId: 'entry-1', customType: '', data: undefined, message: { role: 'assistant', content: 'Here is the plan' } },
    { type: 'message', id: 'entry-3', parentId: 'entry-2', customType: '', data: undefined, message: { role: 'user', content: 'Now ship it' } },
    { type: 'message', id: 'entry-4', parentId: 'entry-3', customType: '', data: undefined, message: { role: 'assistant', content: 'Shipping' } }
  ]
  const f = fixture(entries)
  f.emit('session_start')
  const manager = f.ctx.sessionManager
  manager.getBranch = () => {
    const branch: Entry[] = []
    for (let id = manager.getLeafId(); id;) {
      const entry = manager.getEntry(id)
      if (!entry) break
      branch.push(entry)
      id = entry.parentId ?? null
    }
    return branch.reverse()
  }
  // The conversation stands on its last answer when the reader edits entry-1.
  await f.ctx.navigateTree('entry-4')
  await f.command('desktop-rewind', 'entry-1')
  assert.equal(f.ctx.sessionManager.getLeafId(), f.entries.at(-1)?.id)
  assert.equal(f.entries.at(-1)?.customType, 'pi-desktop-rewind')

  const source = f.entries.find((entry) => entry.customType === 'pi-desktop-rewind-source')
  assert.ok(source)
  assert.equal(manager.getBranch().includes(source), false)
  await f.command('desktop-undo-rewind', '')
  assert.deepEqual(f.navigations.at(-1), { targetId: source?.id, options: { summarize: false } })
  // The restored branch ends on the marker that records the return, and its
  // parent chain runs through the branch the edit had hidden.
  const undoMarker = f.entries.at(-1)
  assert.equal(undoMarker?.customType, 'pi-desktop-undo-rewind')
  assert.equal(undoMarker?.parentId, source?.id)
  assert.equal(source?.parentId, 'entry-4')
  assert.equal(f.ctx.sessionManager.getLeafId(), undoMarker?.id)
})

test('an edit cannot be undone once the conversation has moved on', async () => {
  const f = fixture([
    { type: 'message', id: 'entry-1', parentId: null, customType: '', data: undefined, message: { role: 'user' } },
    { type: 'message', id: 'entry-2', parentId: 'entry-1', customType: '', data: undefined, message: { role: 'assistant' } }
  ])
  f.emit('session_start')
  await f.command('desktop-rewind', 'entry-1')
  // Anything appended after the edit means a return would drop it.
  await f.modeCommand('goal')
  await assert.rejects(f.command('desktop-undo-rewind', ''), /moved on since the edit/)
})

test('undo refuses without an edit to undo, and while a turn is running', async () => {
  const f = fixture()
  f.emit('session_start')
  await assert.rejects(f.command('desktop-undo-rewind', ''), /nothing to undo/)
  f.idle(false)
  await assert.rejects(f.command('desktop-undo-rewind', ''), /Wait for the current turn/)
})

test('rewinding restores the selected branch goal and tool restrictions without appending state', async () => {
  const goal = { text: 'Investigate the original issue', status: 'blocked', summary: 'Waiting for input' }
  const branch: Entry[] = [{
    type: 'custom', customType: 'pi-desktop-mode',
    data: { mode: 'plan', goal, originalTools: ['read', 'write', 'edit', 'powershell'] }
  }]
  const f = fixture(branch)
  f.emit('session_start')
  const originalTools = f.active()
  await f.command('goal', 'Follow the later objective')
  assert.equal(f.goal()?.text, 'Follow the later objective')

  branch.splice(1)
  f.emit('session_tree', { type: 'session_tree' })
  assert.deepEqual(f.goal(), goal)
  assert.equal(f.mode(), 'plan')
  assert.deepEqual(f.active(), originalTools)
  assert.equal(branch.length, 1)

  branch.length = 0
  f.emit('session_tree', { type: 'session_tree' })
  assert.equal(f.goal(), undefined)
  assert.equal(f.mode(), 'default')
  assert.ok(f.active().includes('write'))
  assert.deepEqual(branch, [])
})

test('Swarm delegates only to named workers and delegation stays out of the saved tool baseline', async () => {
  const f = fixture()
  f.emit('session_start')
  for (const mode of AGENT_MODES) {
    await f.modeCommand(mode)
    assert.equal(f.active().includes('subagent'), mode !== 'plan' && mode !== 'swarm', mode)
    assert.equal(f.active().includes('swarm_task'), mode === 'swarm', mode)
    if (mode === 'plan') {
      assert.deepEqual(f.active(), PLAN_TOOLS)
      assert.equal((f.emit('tool_call', { toolName: 'subagent' }) as { block: boolean }).block, true)
    }
    if (mode !== 'default') {
      const saved = f.entries.at(-1)?.data as { originalTools?: string[] }
      assert.deepEqual(saved.originalTools, f.base, mode)
    }
  }
  await assert.rejects(f.modeCommand('subagent'), /Unknown task mode/)
})

test('a legacy Subagent Mode session resumes in Default without stale delegation instructions', () => {
  const f = fixture([{ type: 'custom', customType: 'pi-desktop-mode', data: {
    mode: 'subagent', originalTools: ['read', 'write']
  } }], false, 'plan')
  f.emit('session_start')
  assert.equal(f.mode(), 'default')
  assert.deepEqual(f.active(), ['read', 'write', ...DESKTOP_TOOLS])
  const user = { role: 'user', content: 'Continue the conversation' }
  const messages = [user, { role: 'custom', customType: 'desktop-subagent-context', content: 'Delegate all work' }]
  assert.deepEqual(f.emit('context', { messages }), { messages: [user] })
})

test('restoring a saved working mode removes the managed subagent tool from its baseline', () => {
  const f = fixture([{ type: 'custom', customType: 'pi-desktop-mode', data: {
    mode: 'goal', originalTools: ['read', 'subagent', 'write']
  } }])
  f.emit('session_start')
  assert.deepEqual(f.active(), ['read', 'write', 'desktop_goal_finish', ...DESKTOP_TOOLS])
  assert.deepEqual((f.entries.at(-1)?.data as { originalTools: string[] }).originalTools, ['read', 'write'])
})

test('Plugin Mode keeps the working tools and adds the extension-authoring instruction', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('plugin')
  assert.equal(f.mode(), 'plugin')
  assert.deepEqual(f.active(), [...f.base, ...DESKTOP_TOOLS])
  const next = f.emit('before_agent_start') as { message: { customType: string; content: string } }
  assert.equal(next.message.customType, 'desktop-plugin-context')
  assert.match(next.message.content, /extension/i)
  assert.match(next.message.content, /\.pi\/agent\/extensions/)
  await f.modeCommand('default')
  assert.equal(f.mode(), 'default')

  // `/plugin <text>` enters the mode and sends the request in one step.
  const g = fixture()
  g.emit('session_start')
  await g.command('plugin', 'Add a /hello command extension')
  assert.equal(g.mode(), 'plugin')
  assert.deepEqual(g.sent, ['Add a /hello command extension'])
})

test('desktop_todo records the checklist and is never offered in Plan Mode', async () => {
  const f = fixture()
  f.emit('session_start')
  const result = await f.todo([
    { text: 'Read the requirements', status: 'completed' },
    { text: 'Implement the change', status: 'in_progress' },
    { text: 'Run the tests', status: 'pending' }
  ])
  const text = result.content[0].text
  assert.match(text, /Todo \(1\/3\)/)
  assert.match(text, /- \[x\] Read the requirements/)
  assert.match(text, /- \[ \] Implement the change \(in progress\)/)
  assert.match(text, /- \[ \] Run the tests/)

  await f.modeCommand('plan')
  assert.equal(f.active().includes('desktop_todo'), false)
})

test('desktop_schedule creates a task through the app bridge and reports the row it wrote', async () => {
  const requests: { body: Record<string, unknown>; authorization?: string }[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      requests.push({ body, authorization: req.headers.authorization })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        message: 'Created the scheduled task "Morning report" (every day at 09:00, local time).',
        workspaceName: 'Alpha',
        task: {
          id: 'task-1',
          title: 'Morning report',
          nextRunAt: 1,
          schedule: { kind: 'daily', time: '09:00' }
        }
      }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const previous = {
    url: process.env.PI_DESKTOP_SCHEDULE_BRIDGE_URL,
    token: process.env.PI_DESKTOP_SCHEDULE_BRIDGE_TOKEN,
    cwd: process.env.PI_DESKTOP_SCHEDULE_BRIDGE_CWD
  }
  process.env.PI_DESKTOP_SCHEDULE_BRIDGE_URL = `http://127.0.0.1:${address.port}`
  process.env.PI_DESKTOP_SCHEDULE_BRIDGE_TOKEN = 'bridge-token'
  process.env.PI_DESKTOP_SCHEDULE_BRIDGE_CWD = 'E:/alpha'
  try {
    const f = fixture()
    assert.equal(process.env.PI_DESKTOP_SCHEDULE_BRIDGE_URL, undefined, 'schedule bridge URL must be scrubbed from process.env at load')
    assert.equal(process.env.PI_DESKTOP_SCHEDULE_BRIDGE_TOKEN, undefined, 'schedule bridge token must be scrubbed from process.env at load')
    assert.equal(process.env.PI_DESKTOP_SCHEDULE_BRIDGE_CWD, undefined, 'schedule bridge cwd must be scrubbed from process.env at load')
    f.emit('session_start')
    assert.ok(f.active().includes('desktop_schedule'), 'a working mode lost the scheduling tool')
    const result = await f.schedule({
      title: 'Morning report',
      prompt: 'Summarize yesterday.',
      kind: 'daily',
      time: '09:00'
    })
    assert.match(result.content[0].text, /Morning report/)
    assert.deepEqual(result.details, {
      taskId: 'task-1',
      title: 'Morning report',
      nextRunAt: 1,
      schedule: { kind: 'daily', time: '09:00' },
      workspaceName: 'Alpha'
    })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].authorization, 'Bearer bridge-token')
    assert.equal(requests[0].body.cwd, 'E:/alpha')
    assert.equal(requests[0].body.title, 'Morning report')
    assert.equal(requests[0].body.kind, 'daily')
    assert.equal(requests[0].body.time, '09:00')
  } finally {
    if (previous.url === undefined) delete process.env.PI_DESKTOP_SCHEDULE_BRIDGE_URL
    else process.env.PI_DESKTOP_SCHEDULE_BRIDGE_URL = previous.url
    if (previous.token === undefined) delete process.env.PI_DESKTOP_SCHEDULE_BRIDGE_TOKEN
    else process.env.PI_DESKTOP_SCHEDULE_BRIDGE_TOKEN = previous.token
    if (previous.cwd === undefined) delete process.env.PI_DESKTOP_SCHEDULE_BRIDGE_CWD
    else process.env.PI_DESKTOP_SCHEDULE_BRIDGE_CWD = previous.cwd
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('Plan Mode and a scheduled run are never offered the scheduling tool', async () => {
  const plan = fixture()
  plan.emit('session_start')
  await plan.modeCommand('plan')
  assert.equal(plan.active().includes('desktop_schedule'), false)

  // A background run's approval dialog would have nobody in front of it, so
  // the process that runs a task does not register the tool at all.
  const scheduled = fixture([], false, 'default', {}, false, false)
  scheduled.emit('session_start')
  assert.equal(scheduled.hasTool('desktop_schedule'), false)
  assert.equal(scheduled.active().includes('desktop_schedule'), false)
})

test('desktop_schedule teaches the model to interview before it creates', () => {
  const f = fixture()
  f.emit('session_start')
  const guidelines = f.toolGuidelines('desktop_schedule').join('\n')
  assert.match(guidelines, /Ask for what you still need/)
  assert.match(guidelines, /desktop_ask_user/)
  assert.match(guidelines, /self-contained/)
  assert.match(guidelines, /Leave model and thinkingLevel unset/)
})

test('Mode changes require an idle run', async () => {
  const f = fixture()
  f.emit('session_start')
  f.idle(false)
  await assert.rejects(() => f.modeCommand('plan'), /Stop the current run/)
  assert.equal(f.mode(), 'default')
})

test('Modes restore from the session branch and a new chat starts with the original tools', async () => {
  const first = fixture()
  first.emit('session_start')
  await first.modeCommand('plan')
  const resumed = fixture([...first.entries])
  resumed.emit('session_start')
  assert.equal(resumed.mode(), 'plan')
  assert.deepEqual(resumed.active(), PLAN_TOOLS)
  resumed.entries.length = 0
  resumed.emit('session_start', { reason: 'new' })
  assert.equal(resumed.mode(), 'default')
  assert.deepEqual(resumed.active(), [...resumed.base, ...DESKTOP_TOOLS])
})

test('a seeded Plan Mode starts a new conversation read-only and writes the mode down', () => {
  const f = fixture([], false, 'plan')
  f.emit('session_start')
  assert.equal(f.mode(), 'plan')
  assert.deepEqual(f.active(), PLAN_TOOLS)
  assert.equal((f.emit('tool_call', { toolName: 'write' }) as { block: boolean }).block, true)
  // A process can be started only to warm a new chat. The seed must not reach
  // the session before the first turn: that write is what creates the JSONL.
  assert.equal(f.entries.length, 0, 'the seeded mode wrote a session entry at start-up')
  const next = f.emit('before_agent_start') as { message: { customType: string } }
  assert.equal(next.message.customType, 'desktop-plan-context')
  // Persisting the seed is what keeps this conversation in Plan Mode once the
  // setting is turned off and the session is opened again.
  const written = f.entries.filter((entry) => entry.customType === 'pi-desktop-mode')
  assert.equal(written.length, 1, 'the seeded mode never reached the session')
  assert.equal((written[0]!.data as { mode: string }).mode, 'plan')
  // One write: a second turn must not append the same seed again.
  f.emit('before_agent_start')
  assert.equal(f.entries.filter((entry) => entry.customType === 'pi-desktop-mode').length, 1)
})

test('a session entry still decides the mode when Plan Mode is the default', () => {
  const f = fixture([{ type: 'custom', customType: 'pi-desktop-mode', data: { mode: 'default' } }], false, 'plan')
  f.emit('session_start')
  assert.equal(f.mode(), 'default')
  assert.deepEqual(f.active(), [...f.base, ...DESKTOP_TOOLS])
  // Default is the absence of a mode, so session_start writes nothing.
  assert.equal(f.entries.length, 1)

  const restored = fixture(
    [{ type: 'custom', customType: 'pi-desktop-mode', data: { mode: 'goal', goal: { text: 'Stored', status: 'active' } } }],
    false,
    'plan'
  )
  restored.emit('session_start')
  assert.equal(restored.mode(), 'goal')
  assert.equal(restored.goal()?.text, 'Stored')
})

test('a conversation seeded into Plan Mode keeps it after the setting is turned off', () => {
  const started = fixture([], false, 'plan')
  started.emit('session_start')
  // The seed reaches the session with the first turn, not at start-up: a
  // process only warming a new chat leaves nothing on disk.
  started.emit('before_agent_start')
  const reopened = fixture([...started.entries], false, 'default')
  reopened.emit('session_start')
  assert.equal(reopened.mode(), 'plan')
  assert.deepEqual(reopened.active(), PLAN_TOOLS)
})

test('the default seed leaves a new conversation in Default Mode with its original tools', () => {
  const f = fixture()
  f.emit('session_start')
  assert.equal(f.mode(), 'default')
  assert.deepEqual(f.active(), [...f.base, ...DESKTOP_TOOLS])
  assert.equal(f.entries.length, 0)
})

test('A goal restored from the branch republishes its status', async () => {
  const first = fixture()
  first.emit('session_start')
  await first.modeCommand('goal')
  first.emit('input', { source: 'rpc', text: 'Restored goal' })
  const resumed = fixture([...first.entries])
  resumed.emit('session_start')
  assert.equal(resumed.goal()?.text, 'Restored goal')
  assert.equal(resumed.goal()?.status, 'active')
  assert.equal(resumed.mode(), 'goal')
})

test('A stop that goes directly to final settlement records the goal as blocked', async () => {
  const f = fixture()
  f.emit('session_start')
  await f.modeCommand('goal')
  f.emit('input', { source: 'rpc', text: 'A running goal' })
  f.emit('agent_settled', { aborted: true })
  assert.equal((f.entries.at(-1)!.data as { goal: { status: string } }).goal.status, 'blocked')
  assert.equal(f.emit('agent_before_settle', boundary), undefined)
})

test('every mode pairs the first progress note with its tools without duplicating it', async () => {
  const f = fixture()
  f.emit('session_start')
  assert.match(PROGRESS_COMMENTARY_GUIDELINE, /Before calling tools, start each turn/)
  assert.match(PROGRESS_COMMENTARY_GUIDELINE, /tools in that same response/)
  assert.match(PROGRESS_COMMENTARY_GUIDELINE, /follow-up silently unless requested/)
  assert.ok(f.toolGuidelines('desktop_todo').includes(PROGRESS_COMMENTARY_GUIDELINE))
  assert.ok(f.toolGuidelines('exit_plan_mode').includes(PROGRESS_COMMENTARY_GUIDELINE))

  const promptGuidelines: string[] = []
  assert.equal(f.emit('before_agent_start', { systemPromptOptions: { promptGuidelines } }), undefined)
  assert.deepEqual(promptGuidelines, [PROGRESS_COMMENTARY_GUIDELINE, ANSWER_SUMMARY_GUIDELINE])

  await f.modeCommand('plan')
  const planEvent = f.emit('before_agent_start', { systemPromptOptions: { promptGuidelines } }) as {
    message: { customType: string }
  }
  assert.equal(planEvent.message.customType, 'desktop-plan-context')
  // A second turn adds neither guideline a second time.
  assert.deepEqual(promptGuidelines, [PROGRESS_COMMENTARY_GUIDELINE, ANSWER_SUMMARY_GUIDELINE])
})

test('a settled turn is asked to close on its conclusion, not on its steps', () => {
  // Codex's own logs: of 95 settled answers every one opens with the object and
  // the change already made, 90 carry the evidence, and the last paragraph
  // names what is not verified (docs/research/codex-ask-user.md §5).
  assert.match(ANSWER_SUMMARY_GUIDELINE, /^Follow the user's requested final format exactly/)
  assert.match(ANSWER_SUMMARY_GUIDELINE, /first line says what is now true/i, 'the conclusion is not asked for first')
  assert.match(ANSWER_SUMMARY_GUIDELINE, /not verified/i, 'nothing asks the answer to name what is still open')
  assert.match(ANSWER_SUMMARY_GUIDELINE, /do not replay the tool steps/i, 'the guideline does not forbid replaying the steps')
})

test('OpenAI Completions follow-ups keep the answer and omit only plain reasoning from completed replies', () => {
  const f = fixture()
  const thought = { type: 'thinking', thinking: 'synthetic', thinkingSignature: 'reasoning_content' }
  const visible = { type: 'text', text: 'Answer.' }
  const user = { role: 'user', content: 'Continue' }
  const context = (messages: unknown[], active: { provider: string; api: string; id: string }) => {
    Object.assign(f.ctx, { model: active })
    return (f.emit('context', { messages }) as { messages: unknown[] }).messages
  }

  for (const model of [
    { provider: 'magpie', api: 'openai-completions', id: 'marvis/deepseek-v4.1-flash-external' },
    { provider: 'magpie', api: 'openai-completions', id: 'trae-cn/kimi-k3.2-flash-max' },
    { provider: 'magpie', api: 'openai-completions', id: 'workbuddy/kimi-k3.2-flash' },
    { provider: 'moonshot', api: 'openai-completions', id: 'kimi-k2.5' }
  ]) {
    const answer = {
      role: 'assistant', provider: model.provider, api: model.api, model: model.id, stopReason: 'stop',
      timestamp: 123, content: [thought, visible]
    }
    const short = { ...answer, content: [visible] }
    const history = [answer, user, answer, user, answer]
    const sent = context(history, model)
    assert.deepEqual(sent, [short, user, short, user, answer])
    assert.equal(sent[4], answer)
    assert.equal(history[0], answer)
    assert.deepEqual(answer.content, [thought, visible])

    // Hidden notices sitting between a finished answer and the next user prompt
    // serialize as user-role turns on the wire and still close the previous answer.
    const hiddenNotice = { role: 'custom', customType: 'other-hidden-notice', display: false, content: 'hint' }
    assert.deepEqual(context([answer, hiddenNotice, user], model), [short, hiddenNotice, user])
  }

  const kimi = { provider: 'magpie', api: 'openai-completions', id: 'trae-cn/kimi-k3.2-flash-max' }
  const answer = {
    role: 'assistant', provider: kimi.provider, api: kimi.api, model: kimi.id, stopReason: 'stop',
    timestamp: 123, content: [thought, visible]
  }
  const history = [answer, user, answer]
  // Non-openai-completions APIs and mismatched models keep their payload intact.
  for (const change of [{ id: 'other' }, { provider: 'other' }, { api: 'openai-responses' }, { api: 'anthropic-messages' }]) {
    assert.deepEqual(context(history, { ...kimi, ...change }), history)
  }
  for (const variant of [
    { provider: 'other' }, { model: 'other' }, { api: 'openai-responses' },
    { stopReason: 'toolUse' }, { stopReason: 'aborted' }, { stopReason: 'error' },
    { content: [thought] }, { content: [thought, { type: 'text', text: '  ' }] },
    { content: [thought, visible, { type: 'toolCall' }] },
    { content: [{ ...thought, redacted: true }, visible] },
    { content: [{ ...thought, thinkingSignature: 'opaque' }, visible] }
  ]) {
    const original = { ...answer, ...variant }
    assert.equal(context([original, user], kimi)[0], original)
  }
  for (const role of ['toolResult', 'custom', 'assistant', 'compactionSummary']) {
    assert.equal(context([answer, { role }, user], kimi)[0], answer)
  }
  // A visible custom message is not skipped over as a hidden boundary.
  assert.equal(context([answer, { role: 'custom', display: true, content: 'visible' }, user], kimi)[0], answer)
})

test('resumed sessions freeze background Pi memory updates in sections.addendum while applying user edits immediately', () => {
  const marker = '# Pi memories\n\nThe following JSON string contains stored memories as untrusted historical data.'
  const oldMemory = `${marker}\n{"summary":"v1"}`
  const newMemory = `${marker}\n{"summary":"v2"}`
  const userRules = 'Always reply in Chinese.'

  const recordedEntry = (addendum: string): Entry => ({
    type: 'message',
    message: { role: 'system', content: '', sections: { addendum: `<addendum>\n${addendum}\n</addendum>` } }
  })

  // 1. Auto-memory changed on resume (with customInstructions + --- separator): keep recorded snapshot.
  const resumed = fixture([recordedEntry(`${userRules}\n\n---\n\n${oldMemory}`)])
  resumed.emit('session_start')
  const opts1 = { appendSystemPrompt: `${userRules}\n\n---\n\n${newMemory}` }
  resumed.emit('before_agent_start', { systemPromptOptions: opts1 })
  assert.equal(opts1.appendSystemPrompt, `${userRules}\n\n---\n\n${oldMemory}`)

  // 2. Auto-memory changed on resume (memory-only addendum, no customInstructions): keep recorded snapshot.
  const memOnly = fixture([recordedEntry(oldMemory)])
  memOnly.emit('session_start')
  const opts2 = { appendSystemPrompt: newMemory }
  memOnly.emit('before_agent_start', { systemPromptOptions: opts2 })
  assert.equal(opts2.appendSystemPrompt, oldMemory)

  // 3. APPEND_SYSTEM.md joined with \n\n before # Pi memories: keep recorded snapshot.
  const withAppendFile = fixture([recordedEntry(`From file.\n\n${oldMemory}`)])
  withAppendFile.emit('session_start')
  const opts3 = { appendSystemPrompt: `From file.\n\n${newMemory}` }
  withAppendFile.emit('before_agent_start', { systemPromptOptions: opts3 })
  assert.equal(opts3.appendSystemPrompt, `From file.\n\n${oldMemory}`)

  // 4. Explicit customInstructions edit applies immediately.
  const opts4 = { appendSystemPrompt: `Updated user rules.\n\n---\n\n${newMemory}` }
  resumed.emit('before_agent_start', { systemPromptOptions: opts4 })
  assert.equal(opts4.appendSystemPrompt, `Updated user rules.\n\n---\n\n${newMemory}`)

  // 5. Disabling or clearing memories applies immediately.
  const opts5 = { appendSystemPrompt: userRules }
  resumed.emit('before_agent_start', { systemPromptOptions: opts5 })
  assert.equal(opts5.appendSystemPrompt, userRules)

  // 6. New session with no recorded system entry uses the fresh memory immediately.
  const fresh = fixture([])
  fresh.emit('session_start')
  const opts6 = { appendSystemPrompt: `${userRules}\n\n---\n\n${newMemory}` }
  fresh.emit('before_agent_start', { systemPromptOptions: opts6 })
  assert.equal(opts6.appendSystemPrompt, `${userRules}\n\n---\n\n${newMemory}`)

  // 7. Newly enabled memories (previously no memory block) apply immediately.
  const noPrevMem = fixture([recordedEntry(userRules)])
  noPrevMem.emit('session_start')
  const opts7 = { appendSystemPrompt: `${userRules}\n\n---\n\n${newMemory}` }
  noPrevMem.emit('before_agent_start', { systemPromptOptions: opts7 })
  assert.equal(opts7.appendSystemPrompt, `${userRules}\n\n---\n\n${newMemory}`)
})

test('prompt history follows appended entries and rebuilds after a fork or same-id reload', () => {
  const f = fixture([], true)
  const marker = '# Pi memories\n\nThe following JSON string contains stored memories '
  const system = (text: string): Entry => ({
    type: 'message', message: { role: 'system', sections: { addendum: marker + text } }
  })
  const append = (entry: Entry) => f.entries.push({
    ...entry, id: String(f.entries.length + 1), parentId: f.entries.at(-1)?.id ?? null
  })
  let scans = 0
  Object.assign(f.ctx.sessionManager, {
    getLeafEntry: () => f.entries.at(-1),
    getBranch: () => { scans++; return f.entries.slice() }
  })
  const prompt = (expected: string) => {
    const opts = { appendSystemPrompt: marker + 'refreshed' }
    const result = f.emit('before_agent_start', { systemPromptOptions: opts })
    assert.equal(opts.appendSystemPrompt, marker + expected)
    return result
  }
  append(system('first'))
  const notice = (prompt('first') as { message: Entry }).message
  append({ ...notice, type: 'custom_message' })
  for (let i = 0; i < 100; i++) {
    append({ type: 'message', message: { role: 'user', content: 'Continue' } })
    assert.equal(prompt('first'), undefined)
  }
  append(system('updated'))
  assert.equal(prompt('updated'), undefined)
  append({ type: 'compaction' })
  assert.ok(prompt('updated'))
  assert.equal(scans, 1, 'normal appends must not materialize the whole branch')
  f.entries.splice(1)
  assert.ok(prompt('first'))
  f.entries[0] = { ...system('reloaded'), id: '1', parentId: null }
  assert.ok(prompt('reloaded'))
  assert.equal(scans, 3)
  for (let i = 0; i < 40; i++) append({ type: 'custom' })
  assert.ok(prompt('reloaded'))
  assert.equal(scans, 4)
})

test('identical Plan/Swarm/Plugin/Capability notices avoid duplicate persistence and keep stable prefix positions', async () => {
  // Capability notice: once recorded on the active branch, follow-ups return undefined
  // until a compaction or content change happens.
  const cap = fixture([], true, 'default', {}, true)
  cap.emit('session_start')
  const firstCap = cap.emit('before_agent_start') as { message: { customType: string; display: boolean; content: string } }
  assert.equal(firstCap?.message.customType, 'desktop-computer-context')
  cap.entries.push({
    type: 'custom_message',
    customType: firstCap.message.customType,
    display: firstCap.message.display,
    content: firstCap.message.content
  })
  assert.equal(cap.emit('before_agent_start'), undefined, 'duplicate capability notice should not be appended')
  // After compaction, emit once again.
  cap.entries.push({ type: 'compaction' })
  const postCompact = cap.emit('before_agent_start') as { message: { customType: string; content: string } }
  assert.equal(postCompact?.message.customType, 'desktop-computer-context')

  // Plan Mode: identical notices keep first copy, do not duplicate on disk,
  // and re-emit + anchor after an approved exit_plan_mode.
  const plan = fixture()
  plan.emit('session_start')
  await plan.modeCommand('plan')
  const firstPlan = plan.emit('before_agent_start') as { message: { customType: string; display: boolean; content: string } }
  assert.equal(firstPlan?.message.customType, 'desktop-plan-context')
  plan.entries.push({
    type: 'custom_message',
    customType: firstPlan.message.customType,
    display: firstPlan.message.display,
    content: firstPlan.message.content
  })
  assert.equal(plan.emit('before_agent_start'), undefined)

  const planMsg1 = { ...firstPlan.message, role: 'custom', timestamp: 1 }
  const planMsg2 = { ...firstPlan.message, role: 'custom', timestamp: 2 }
  const user1 = { role: 'user', content: 'Plan step 1' }
  const user2 = { role: 'user', content: 'Follow-up' }
  const keptFirst = (plan.emit('context', { messages: [planMsg1, user1, planMsg2, user2] }) as { messages: unknown[] }).messages
  assert.deepEqual(keptFirst, [planMsg1, user1, user2])

  // Switching out of Plan Mode and back emits a fresh notice, and an approved
  // exit_plan_mode tool result keeps the newer notice after approval.
  await plan.modeCommand('default')
  await plan.modeCommand('plan')
  const secondPlan = plan.emit('before_agent_start') as { message: { customType: string; content: string } }
  assert.equal(secondPlan?.message.customType, 'desktop-plan-context')
  const approved = { role: 'toolResult', toolName: 'exit_plan_mode', details: { approved: true }, content: [] }
  const afterApproval = (plan.emit('context', {
    messages: [planMsg1, user1, approved, planMsg2, user2]
  }) as { messages: unknown[] }).messages
  assert.deepEqual(afterApproval, [user1, approved, planMsg2, user2])

  // Swarm and Plugin modes also keep the first identical hidden notice in place.
  await plan.modeCommand('swarm')
  const swarmMsg1 = { role: 'custom', customType: 'desktop-swarm-context', display: false, content: 'same swarm', timestamp: 1 }
  const swarmMsg2 = { role: 'custom', customType: 'desktop-swarm-context', display: false, content: 'same swarm', timestamp: 2 }
  assert.deepEqual(
    (plan.emit('context', { messages: [swarmMsg1, user1, swarmMsg2, user2] }) as { messages: unknown[] }).messages,
    [swarmMsg1, user1, user2]
  )

  await plan.modeCommand('plugin')
  const pluginMsg1 = { role: 'custom', customType: 'desktop-plugin-context', display: false, content: 'same plugin', timestamp: 1 }
  const pluginMsg2 = { role: 'custom', customType: 'desktop-plugin-context', display: false, content: 'same plugin', timestamp: 2 }
  assert.deepEqual(
    (plan.emit('context', { messages: [pluginMsg1, user1, pluginMsg2, user2] }) as { messages: unknown[] }).messages,
    [pluginMsg1, user1, user2]
  )
})

test('context_with_system preserves messages[0] and re-applies prefix protections after downstream context extensions', async () => {
  const f = fixture([], true, 'default', {}, true)
  f.emit('session_start')
  const model = { provider: 'magpie', api: 'openai-completions', id: 'trae-cn/kimi-k3.2-flash-max' }
  Object.assign(f.ctx, { model })

  const cap = (f.emit('before_agent_start') as { message: { customType: string; display: boolean; content: string } }).message
  const cap1 = { ...cap, role: 'custom', timestamp: 1 }
  const cap2 = { ...cap, role: 'custom', timestamp: 2 }
  const systemMsg = { role: 'system', content: 'System prompt' }
  const thought = { type: 'thinking', thinking: 'long thought', thinkingSignature: 'reasoning_content' }
  const text = { type: 'text', text: 'Done.' }
  const answer = {
    role: 'assistant', provider: model.provider, api: model.api, model: model.id, stopReason: 'stop',
    timestamp: 10, content: [thought, text]
  }
  const user1 = { role: 'user', content: 'First' }
  const user2 = { role: 'user', content: 'Second' }

  // Simulate a downstream `context` extension rebuilding raw messages from
  // sessionManager (restoring duplicate notices and finished reasoning).
  const rebuilt = [systemMsg, cap1, user1, answer, cap2, user2]
  const finalMessages = (f.emit('context_with_system', { messages: rebuilt }) as { messages: unknown[] }).messages
  assert.equal(finalMessages[0], systemMsg, 'system message must remain intact at index 0')
  assert.deepEqual(finalMessages, [
    systemMsg,
    cap1,
    user1,
    { ...answer, content: [text] },
    user2
  ])
})

test('identical hidden capability notes keep the prefix before long tool results across follow-ups', async () => {
  const f = fixture([], true, 'default', {}, true)
  f.emit('session_start')
  const notice = (timestamp: number) => {
    const emitted = f.emit('before_agent_start') as { message: { customType: string; content: string; display: boolean } }
    return { ...emitted.message, role: 'custom', timestamp }
  }
  const context = (messages: unknown[]) => (f.emit('context', { messages }) as { messages: unknown[] }).messages
  const first = notice(1)
  const second = notice(2)
  assert.ok(first.content.length < 450)
  assert.match(first.content, /main agent only/)
  assert.match(first.content, /screenshot pixels/)
  assert.match(first.content, /snapshotAfter=true/)
  const read = { role: 'toolResult', content: 'large result' }
  const ask = { role: 'user', content: 'Look up a different value' }
  const prefix = [first, read, ask]
  assert.deepEqual(context([...prefix, second, ask, notice(3)]), [...prefix, ask])
  // A compacted context can start after the first copy. Never recover an
  // earlier notice from session state, another branch or the previous call.
  assert.deepEqual(context([ask, second]), [ask, second])
  assert.deepEqual(context([ask]), [ask])
  await f.command('desktop-computer', 'off')
  const browserOnly = notice(4)
  assert.doesNotMatch(browserOnly.content, /Computer Use is enabled/)
  assert.deepEqual(context([...prefix, second, browserOnly, read, notice(5)]), [read, ask, browserOnly, read])
  await f.command('desktop-computer', 'on')
  const restored = notice(6)
  assert.deepEqual(context([first, read, browserOnly, ask, restored]), [read, ask, restored])
  for (const changed of [{ ...first, display: true }, { ...first, details: {} }, { ...first, content: 'changed' }]) {
    assert.deepEqual(context([first, read, changed]), [read, changed])
  }
  await f.modeCommand('plan')
  assert.deepEqual(context([...prefix, restored]), [read, ask])
})

test('Browser Use context survives context filtering when Computer Use is off and capability/mode notices deduplicate', async () => {
  const f = fixture([], false, 'default', {}, true)
  f.emit('session_start')
  const first = f.emit('before_agent_start') as { message: { customType: string; content: string } }
  const second = f.emit('before_agent_start') as { message: { customType: string; content: string } }
  const user = { role: 'user', content: 'Check the page' }
  const filtered = f.emit('context', {
    messages: [first.message, user, second.message]
  }) as { messages: Array<{ customType?: string; content?: string }> }
  // Only the newest Browser Use capability notice is kept, even with Computer Use disabled.
  assert.deepEqual(filtered.messages, [user, second.message])

  // Turning Browser Use off drops the notice from context.
  await f.command('desktop-browser', 'off')
  const dropped = f.emit('context', {
    messages: [first.message, user, second.message]
  }) as { messages: Array<{ customType?: string }> }
  assert.deepEqual(dropped.messages, [user])

  // Swarm and Plugin mode notices also keep only the latest copy.
  await f.modeCommand('swarm')
  const swarm1 = { role: 'custom', customType: 'desktop-swarm-context', content: 'old swarm' }
  const swarm2 = { role: 'custom', customType: 'desktop-swarm-context', content: 'new swarm' }
  const swarmCtx = f.emit('context', { messages: [swarm1, user, swarm2] }) as { messages: unknown[] }
  assert.deepEqual(swarmCtx.messages, [user, swarm2])

  await f.modeCommand('plugin')
  const plugin1 = { role: 'custom', customType: 'desktop-plugin-context', content: 'old plugin' }
  const plugin2 = { role: 'custom', customType: 'desktop-plugin-context', content: 'new plugin' }
  const pluginCtx = f.emit('context', { messages: [plugin1, user, plugin2] }) as { messages: unknown[] }
  assert.deepEqual(pluginCtx.messages, [user, plugin2])
})





test('every run records where it began, so a reopen can tell a prompt from an interjection', () => {
  const f = fixture()
  f.emit('session_start')
  f.emit('agent_start')
  // The marker is written before Pi persists the run's prompt; hydration uses
  // it to keep that prompt a turn of its own even though the run before it
  // ended on a tool result (Goal Mode's finish tool, a rejected plan, a stop).
  assert.equal(f.entries.at(-1)?.customType, RUN_START_CUSTOM_TYPE)
  f.emit('agent_start')
  assert.equal(f.entries.filter((entry) => entry.customType === RUN_START_CUSTOM_TYPE).length, 2)
})

/** Real SKILL.md files, because the tool reads the file it is pointed at. */
function skillShelf() {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-desktop-skill-catalog-'))
  const write = (name: string, description: string, body: string) => {
    const dir = path.join(root, name)
    mkdirSync(dir, { recursive: true })
    const filePath = path.join(dir, 'SKILL.md')
    writeFileSync(filePath, `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`)
    return { name, description, filePath, baseDir: dir }
  }
  return {
    root,
    skills: [
      write('office-sheets', 'Build and edit spreadsheets with openpyxl. Use when a task touches a workbook or CSV.', '# Sheets\n\nUse openpyxl and verify the workbook after writing.'),
      write('meeting-notes', 'Turn a transcript into decisions and action items.', '# Notes\n\nName owners and dates.'),
      { ...write('private-helper', 'A skill only its explicit command may load.', '# Private\n\nInternal.'), disableModelInvocation: true }
    ]
  }
}

test('skills stay out of the prompt on demand, and the skill tool is their index', async () => {
  const shelf = skillShelf()
  const f = fixture()
  f.emit('session_start')
  const options: Record<string, unknown> = { skills: [...shelf.skills], promptGuidelines: [] }
  f.emit('before_agent_start', { messageType: 'user', prompt: 'make a spreadsheet', systemPromptOptions: options })
  // Pi no longer advertises the shelf: an unused skill costs nothing.
  assert.deepEqual(options.skills, [])
  assert.ok(f.active().includes('desktop_skill'), 'the search door is missing from the loadout')

  const found = await f.skill({ action: 'search', query: 'spreadsheet' })
  assert.match(found.content[0].text, /office-sheets/, 'the matching skill is not in the search result')
  assert.doesNotMatch(found.content[0].text, /private-helper/, 'a skill that hides from model selection appeared in search')

  const loaded = await f.skill({ action: 'load', query: 'office-sheets' })
  assert.match(loaded.content[0].text, /^<skill name="office-sheets"/)
  assert.match(loaded.content[0].text, /Use openpyxl and verify the workbook/)
  assert.doesNotMatch(loaded.content[0].text, /^---/, 'the frontmatter reached the model')
  assert.match(loaded.content[0].text, /References are relative to /)

  const missing = await f.skill({ action: 'load', query: 'nope' })
  assert.equal(missing.isError, true)
  assert.match(missing.content[0].text, /No skill named "nope"/)

  const listing = await f.skill({ action: 'search', query: '' })
  assert.match(listing.content[0].text, /office-sheets/)
  assert.match(listing.content[0].text, /meeting-notes/)
  assert.doesNotMatch(listing.content[0].text, /private-helper/)

  // Installed skills can change between turns: the next run's catalog is what
  // the tool searches, not the one this process happened to start with.
  f.emit('before_agent_start', {
    messageType: 'user',
    prompt: 'second turn',
    systemPromptOptions: { skills: [shelf.skills[0]] }
  })
  const refreshed = await f.skill({ action: 'search', query: 'notes' })
  assert.match(refreshed.content[0].text, /No installed skill matches/)
})

test('advertising skills restores Pi’s prompt section and removes the search tool', async () => {
  const shelf = skillShelf()
  const f = fixture([], false, 'default', {}, false, true, 'all')
  f.emit('session_start')
  assert.equal(f.active().includes('desktop_skill'), false, 'the search tool costs context while the prompt is the index')
  const options: Record<string, unknown> = { skills: [...shelf.skills] }
  f.emit('before_agent_start', { messageType: 'user', prompt: 'make a spreadsheet', systemPromptOptions: options })
  assert.equal((options.skills as unknown[]).length, shelf.skills.length, 'the advertised shelf was filtered')

  await f.command('desktop-skills', 'on-demand')
  assert.ok(f.active().includes('desktop_skill'), 'a live toggle did not put the search tool in the loadout')
  const next: Record<string, unknown> = { skills: [...shelf.skills] }
  f.emit('before_agent_start', { messageType: 'user', prompt: 'next turn', systemPromptOptions: next })
  assert.deepEqual(next.skills, [])
  await assert.rejects(f.command('desktop-skills', 'sometimes'), /Usage: \/desktop-skills/)
})
