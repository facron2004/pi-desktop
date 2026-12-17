import test, { after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { StringDecoder } from 'node:string_decoder'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { subagentExtension } from '../src/main/pi/subagent'
import { childRpcReader } from '../src/main/pi/child-rpc-reader'
import { permissionExtension } from '../src/main/pi/permissions'

type ToolResult = {
  content: { type: string; text: string }[]
  details?: {
    mode: 'single' | 'parallel'
    results: {
      task: string
      cwd: string
      exitCode: number
      output: string
      stderr: string
      aborted: boolean
      status: 'queued' | 'running' | 'completed' | 'failed' | 'aborted' | 'timed_out'
      label?: string
      cancelled?: boolean
      stopReason?: string
      progressText?: string
      errorMessage?: string
      activity?: string
      toolName?: string
      startedAt?: number
      finishedAt?: number
      attempts?: number
      retriesUsed?: number
      structured?: unknown
      schemaError?: string
      messages?: unknown[]
      messagesTruncated?: boolean
      usage: { turns: number; input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; contextTokens: number }
    }[]
  }
  isError?: boolean
}
type Update = { content: { type: string; text: string }[]; details?: ToolResult['details'] }
type Tool = {
  name: string
  defaultActive?: boolean
  annotations?: { destructiveHint?: boolean; readOnlyHint?: boolean; openWorldHint?: boolean }
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((update: Update) => void) | undefined,
    ctx: {
      cwd: string
      model?: { provider: string; id: string }
      thinkingLevel?: string
      ui?: {
        confirm: (title: string, message: string, options?: { timeout?: number }) => Promise<boolean | undefined>
        select: (title: string, options: string[], config?: { timeout?: number }) => Promise<string | undefined>
        input: (title: string, placeholder: string, config?: { timeout?: number }) => Promise<string | undefined>
        editor: (title: string, prefill: string) => Promise<string | undefined>
      }
    }
  ) => Promise<ToolResult>
}
type RegisteredCommand = {
  description: string
  handler: (args: string) => unknown
}
type ExtensionApi = {
  registerTool: (tool: Tool) => void
  registerCommand: (name: string, command: RegisteredCommand) => void
  on: (event: string, handler: () => void) => void
}

// The generated extension imports typebox, so it has to live inside the
// project tree where Node can resolve the dependency.
const dir = mkdtempSync(path.join(process.cwd(), '.tmp-subagent-test-'))
const fakeScript = path.join(dir, 'fake-pi.mjs')
const extensionFile = path.join(dir, 'subagent-extension.mjs')
const fallbackExtensionFile = path.join(dir, 'subagent-extension-fallback.mjs')
const logFile = path.join(dir, 'args.jsonl')
const promptFile = path.join(dir, 'prompts.jsonl')
const promptBodyFile = path.join(dir, 'prompt-bodies.jsonl')
const responseFile = path.join(dir, 'responses.jsonl')
const childPidFile = path.join(dir, 'child.pid')
const childStartedFile = path.join(dir, 'child-started')
const permissionExtensionFile = path.join(dir, 'permission-extension.mjs')
const workspaceToolsFile = path.join(dir, 'workspace-tools.mjs')
const permissionTitle = 'test-private-permission-title'

writeFileSync(
  fakeScript,
  `import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
const log = process.env.PI_FAKE_LOG;
if (log) appendFileSync(log, JSON.stringify(process.argv.slice(2)) + '\\n');
// Pi treats --append-system-prompt as text, or as a file to read. Record what
// the child actually received so a test can tell the two forms apart.
const promptBodyLog = process.env.PI_FAKE_PROMPT_BODY;
if (promptBodyLog) {
  const appendedIndex = process.argv.indexOf('--append-system-prompt');
  const value = appendedIndex === -1 ? '' : process.argv[appendedIndex + 1] || '';
  let body = value;
  try { if (existsSync(value)) body = readFileSync(value, 'utf8'); } catch {}
  appendFileSync(promptBodyLog, JSON.stringify(body) + '\\n');
}
const mode = process.env.PI_FAKE_MODE || 'ok';
const counterFile = process.env.PI_FAKE_COUNTER;
function nextAttempt() {
  let count = 0;
  if (counterFile) {
    try { count = Number(readFileSync(counterFile, 'utf8')) || 0; } catch {}
    count += 1;
    try { writeFileSync(counterFile, String(count)); } catch {}
  }
  return count;
}
const attempt = nextAttempt();
if (mode === 'flaky' && attempt <= Number(process.env.PI_FAKE_FLAKY || '0')) {
  process.stderr.write('flaky spawn failure ' + attempt + '\\n');
  process.exit(7);
}
if (mode === 'exit-zero') process.exit(0);
if (mode === 'unterminated-settle') {
  process.stdout.write(JSON.stringify({ type: 'agent_settled', aborted: false }), () => process.exit(0));
}
const activeDirectory = process.env.PI_FAKE_ACTIVE_DIR;
let activeMarker;
if (activeDirectory) {
  mkdirSync(activeDirectory, { recursive: true });
  activeMarker = path.join(activeDirectory, String(process.pid));
  writeFileSync(activeMarker, 'running');
  process.on('exit', () => { try { unlinkSync(activeMarker); } catch {} });
}
const promptLog = process.env.PI_FAKE_PROMPT_LOG;
const responseLog = process.env.PI_FAKE_RESPONSE_LOG;
if (mode === 'fail') {
  process.stderr.write('boom from fake pi\\n');
  process.exit(3);
}
if (mode === 'oversized') {
  const chunk = Buffer.alloc(64 * 1024, 0x78);
  let remaining = 64 * 1024 * 1024 + 1;
  function writeOversizedRecord() {
    while (remaining > 0) {
      const size = Math.min(chunk.length, remaining);
      remaining -= size;
      if (!process.stdout.write(size === chunk.length ? chunk : chunk.subarray(0, size))) {
        process.stdout.once('drain', writeOversizedRecord);
        return;
      }
    }
  }
  writeOversizedRecord();
}
if (mode === 'noisy-stderr') process.stderr.write('x'.repeat(1024 * 1024 + 1));
if (mode === 'spawn-child') {
  const descendantSource = ${JSON.stringify(`const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(childStartedFile)}, 'started'); setTimeout(() => {}, 60000);`)};
  const descendant = spawn(process.execPath, ['-e', descendantSource], { stdio: 'ignore', windowsHide: true });
  writeFileSync(${JSON.stringify(childPidFile)}, String(descendant.pid));
}
if (mode === 'ignore-sigterm') process.on('SIGTERM', () => {});
if (mode === 'slow' || mode === 'ignore-sigterm' || mode === 'spawn-child') {
  setTimeout(() => {}, 60000);
}
const decoder = new StringDecoder('utf8');
let buffer = '';
function emit(event) { process.stdout.write(JSON.stringify(event) + '\\n'); }
if (process.argv.includes('--extension') && mode !== 'approval-unavailable') {
  emit({ type: 'extension_ui_request', id: 'permission-ready', method: 'setStatus', statusKey: process.env.PI_FAKE_PERMISSION_TITLE, statusText: 'ready' });
}
if (mode === 'approval-unavailable') setTimeout(() => process.exit(0), 20);
function emitResult() {
  if (mode === 'progress') {
    for (const event of [
      { type: 'message_start', message: { role: 'assistant' } },
      { type: 'message_update', assistantMessageEvent: { type: 'thinking_start' } },
      { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'PRIVATE_REASONING_SHOULD_NOT_LEAK' } },
      { type: 'tool_execution_start', toolCallId: 'read', toolName: 'read' },
      { type: 'tool_execution_end', toolCallId: 'read', toolName: 'read' },
      { type: 'message_update', assistantMessageEvent: { type: 'text_start' } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'LIVE-' } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'PROGRESS' } }
    ]) emit(event);
  }
  if (mode === 'many-messages') {
    for (let index = 0; index < 240; index++) {
      emit({
        type: 'message_end',
        message: {
          role: index % 2 === 0 ? 'user' : 'assistant',
          content: [{ type: 'text', text: 'message-' + index + '-' + 'x'.repeat(128) }]
        }
      });
    }
    emit({ type: 'agent_settled', aborted: false });
    return;
  }
  if (mode === 'large-message') {
    const text = 'x'.repeat(300 * 1024);
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } });
    emit({ type: 'agent_settled', aborted: false });
    return;
  }
  if (mode === 'schema-truncated') {
    const text = '{"ok":true}' + 'x'.repeat(300 * 1024);
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } });
    emit({ type: 'agent_settled', aborted: false });
    return;
  }
  const text = mode === 'cwd' ? process.cwd() : process.env.PI_FAKE_TEXT || 'done';
  const content = mode === 'multi-text'
    ? [{ type: 'text', text: 'first part ' }, { type: 'text', text: 'second part' }]
    : [{ type: 'text', text }];
  emit({ type: 'session', version: 3, id: 'fake' });
  emit({
    type: 'message_end',
    message: {
      role: 'assistant',
      content,
      usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 17, cost: { total: 0.25 } },
      model: 'test/model',
      stopReason: 'stop'
    }
  });
  emit({ type: 'agent_settled', aborted: false });
}
function handle(record) {
  if (mode === 'unterminated-settle') return;
  if (record.type === 'extension_ui_response') {
    if (responseLog) appendFileSync(responseLog, JSON.stringify(record) + '\\n');
    if (mode === 'approval') emitResult();
    return;
  }
  if (record.type !== 'prompt') return;
  if (promptLog) appendFileSync(promptLog, JSON.stringify(record) + '\\n');
  emit({ type: 'response', id: record.id, command: 'prompt', success: true, data: { disposition: 'started' } });
  if (mode === 'slow' || mode === 'ignore-sigterm' || mode === 'spawn-child') return;
  if (mode === 'approval') {
    emit({
      type: 'extension_ui_request',
      id: 'child-approval-' + process.pid,
      method: 'confirm',
      title: process.env.PI_FAKE_PERMISSION_TITLE,
      message: JSON.stringify({ toolName: 'write', input: { path: 'notes.txt' } })
    });
    return;
  }
  if (mode === 'fail-after-message') {
    emit({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'partial work' }],
        usage: { input: 10, output: 5, totalTokens: 15 },
        stopReason: 'stop'
      }
    });
    setTimeout(() => process.exit(9), 5);
    return;
  }
  emitResult();
}
process.stdin.on('data', chunk => {
  buffer += decoder.write(chunk);
  while (true) {
    const newline = buffer.indexOf('\\n');
    if (newline === -1) break;
    const line = buffer.slice(0, newline).replace(/\\r$/, '');
    buffer = buffer.slice(newline + 1);
    if (line.trim()) {
      try { handle(JSON.parse(line)); } catch {}
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`,
  'utf8'
)
writeFileSync(extensionFile, subagentExtension(), 'utf8')
writeFileSync(
  fallbackExtensionFile,
  subagentExtension({}, '', '', false, { command: process.execPath, prefixArgs: [fakeScript] }),
  'utf8'
)
writeFileSync(permissionExtensionFile, permissionExtension(permissionTitle, false), 'utf8')
const approvalExtensionFile = path.join(dir, 'subagent-extension-approval.mjs')
writeFileSync(approvalExtensionFile, subagentExtension(
  {}, permissionExtensionFile, permissionTitle, false, undefined, [], workspaceToolsFile
), 'utf8')
const trustedExtensionFile = path.join(dir, 'subagent-extension-trusted.mjs')
writeFileSync(trustedExtensionFile, subagentExtension({}, '', '', true), 'utf8')
// The same tool with the Settings choices baked in: the spawn contract must show
// them winning over the dispatching session and losing to the call's own argument.
const settingsExtensionFile = path.join(dir, 'subagent-extension-settings.mjs')
writeFileSync(settingsExtensionFile, subagentExtension({ model: 'x/y', thinking: 'low' }), 'utf8')
// A roster of named agent presets: the contract must show the routing argument,
// the merged argv, the injected role prompt and the unknown-name failure.
const agents = [
  {
    name: 'scout',
    description: 'Explores a codebase area and reports structure and risks',
    prompt: 'You are a scout. Report entry points and risks.',
    model: 'x/y',
    thinking: 'low',
    tools: ['read', 'grep'],
    timeoutMs: 60000
  },
  {
    name: 'reviewer',
    description: 'Reviews a change for correctness',
    prompt: 'You are a reviewer. Verify before you approve.',
    model: 'x/z',
    thinking: 'high',
    tools: ['read']
  }
]
const agentsExtensionFile = path.join(dir, 'subagent-extension-agents.mjs')
writeFileSync(agentsExtensionFile, subagentExtension({}, '', '', false, { command: 'pi', prefixArgs: [] }, agents), 'utf8')

after(async () => {
  const pids = new Set<number>()
  const rememberPid = (value: number): void => {
    if (Number.isInteger(value) && value > 0) pids.add(value)
  }
  if (existsSync(childPidFile)) {
    try { rememberPid(Number(readFileSync(childPidFile, 'utf8'))) } catch {}
  }
  // Slow fake processes leave a PID-named marker. On a force kill the exit
  // handler cannot remove it, so use it only as test-owned process evidence.
  for (const activeDirectory of [path.join(dir, 'active-subagents'), path.join(dir, 'active-concurrency')]) {
    try {
      for (const entry of readdirSync(activeDirectory)) rememberPid(Number(entry))
    } catch {}
  }
  const running = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM'
    }
  }
  for (const pid of pids) {
    if (!running(pid)) continue
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
  const exitDeadline = Date.now() + 3_000
  while ([...pids].some(running) && Date.now() < exitDeadline) await delay(25)

  // Never recursively walk the junction used by the workspace-escape test.
  const outsideLink = path.join(dir, 'outside-project-link')
  try {
    if (lstatSync(outsideLink).isSymbolicLink()) unlinkSync(outsideLink)
  } catch {}

  // Windows can report ENOTEMPTY/EBUSY while a child is closing its last file.
  // Verify a quiet interval too: a late child must not recreate a directory
  // after rmSync has already returned. Every retry is bounded and test-local.
  let lastError: unknown
  const cleanupDeadline = Date.now() + 5_000
  while (Date.now() < cleanupDeadline) {
    try {
      rmSync(dir, { recursive: true, force: true })
      lastError = undefined
    } catch (error) {
      lastError = error
    }
    await delay(50)
    if (!existsSync(dir)) return
    await delay(25)
  }
  if (lastError) throw lastError
  assert.equal(existsSync(dir), false, 'subagent tests must not leave their temporary directory behind')
})

async function loadFactory(
  file = extensionFile
): Promise<(pi: ExtensionApi) => void> {
  const module = (await import(pathToFileURL(file).href)) as {
    default: (pi: ExtensionApi) => void
  }
  return module.default
}

const sessionShutdown = new Set<() => void>()
afterEach(() => {
  for (const shutdown of sessionShutdown) shutdown()
  sessionShutdown.clear()
})

function createApi(factory: (pi: ExtensionApi) => void): { tool: Tool; updates: Update[]; commands: Map<string, RegisteredCommand> } {
  let tool: Tool | undefined
  const updates: Update[] = []
  const commands = new Map<string, RegisteredCommand>()
  factory({
    on: (event, handler) => { if (event === 'session_shutdown') sessionShutdown.add(handler) },
    registerTool: (definition) => { tool = definition },
    registerCommand: (name, command) => { commands.set(name, command) }
  })
  assert.ok(tool, 'extension did not register a tool')
  return { tool, updates, commands }
}

type FakeOptions = {
  mode?: 'ok' | 'fail' | 'slow' | 'ignore-sigterm' | 'spawn-child' | 'cwd' | 'progress' | 'many-messages' | 'large-message' | 'schema-truncated' | 'approval' | 'approval-unavailable' | 'oversized' | 'noisy-stderr'
  activeDirectory?: string
  text?: string
  currentScript?: string
  onUpdate?: (update: Update) => void
}

function withFakePi<T>(options: FakeOptions, run: (signal: AbortSignal | undefined) => Promise<T>): Promise<T> {
  const previousArgv = process.argv[1]
  const previousLog = process.env.PI_FAKE_LOG
  const previousPromptLog = process.env.PI_FAKE_PROMPT_LOG
  const previousPromptBody = process.env.PI_FAKE_PROMPT_BODY
  const previousResponseLog = process.env.PI_FAKE_RESPONSE_LOG
  const previousPermissionTitle = process.env.PI_FAKE_PERMISSION_TITLE
  const previousActiveDirectory = process.env.PI_FAKE_ACTIVE_DIR
  const previousMode = process.env.PI_FAKE_MODE
  const previousText = process.env.PI_FAKE_TEXT
  process.argv[1] = options.currentScript ?? fakeScript
  process.env.PI_FAKE_LOG = logFile
  process.env.PI_FAKE_PROMPT_LOG = promptFile
  process.env.PI_FAKE_PROMPT_BODY = promptBodyFile
  process.env.PI_FAKE_RESPONSE_LOG = responseFile
  process.env.PI_FAKE_PERMISSION_TITLE = permissionTitle
  if (options.activeDirectory) process.env.PI_FAKE_ACTIVE_DIR = options.activeDirectory
  else delete process.env.PI_FAKE_ACTIVE_DIR
  process.env.PI_FAKE_MODE = options.mode ?? 'ok'
  process.env.PI_FAKE_TEXT = options.text ?? 'done'
  const restore = (): void => {
    process.argv[1] = previousArgv
    if (previousLog === undefined) delete process.env.PI_FAKE_LOG
    else process.env.PI_FAKE_LOG = previousLog
    if (previousPromptLog === undefined) delete process.env.PI_FAKE_PROMPT_LOG
    else process.env.PI_FAKE_PROMPT_LOG = previousPromptLog
    if (previousPromptBody === undefined) delete process.env.PI_FAKE_PROMPT_BODY
    else process.env.PI_FAKE_PROMPT_BODY = previousPromptBody
    if (previousResponseLog === undefined) delete process.env.PI_FAKE_RESPONSE_LOG
    else process.env.PI_FAKE_RESPONSE_LOG = previousResponseLog
    if (previousPermissionTitle === undefined) delete process.env.PI_FAKE_PERMISSION_TITLE
    else process.env.PI_FAKE_PERMISSION_TITLE = previousPermissionTitle
    if (previousActiveDirectory === undefined) delete process.env.PI_FAKE_ACTIVE_DIR
    else process.env.PI_FAKE_ACTIVE_DIR = previousActiveDirectory
    if (previousMode === undefined) delete process.env.PI_FAKE_MODE
    else process.env.PI_FAKE_MODE = previousMode
    if (previousText === undefined) delete process.env.PI_FAKE_TEXT
    else process.env.PI_FAKE_TEXT = previousText
  }
  return run(undefined).finally(restore)
}

function readArgs(): string[][] {
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[])
}

function readRecords(file: string): Record<string, unknown>[] {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
}

function resetArgs(): void {
  writeFileSync(logFile, '', 'utf8')
  writeFileSync(promptFile, '', 'utf8')
  writeFileSync(promptBodyFile, '', 'utf8')
  writeFileSync(responseFile, '', 'utf8')
}

test('the subagent tool is registered as an active destructive tool', async () => {
  const factory = await loadFactory()
  const { tool } = createApi(factory)
  assert.equal(tool.name, 'subagent')
  assert.equal(tool.defaultActive, true)
  assert.deepEqual(tool.annotations, { destructiveHint: true, readOnlyHint: false, openWorldHint: true })
})

test('a single task spawns Pi in RPC mode and collects its text, usage and details', async () => {
  resetArgs()
  const factory = await loadFactory()
  const { tool, updates } = createApi(factory)
  const text = 'first line\u2028second line\u2029done'
  const result = await withFakePi({ text }, () =>
    tool.execute('call-1', { task: 'Inspect the repo', model: 'openai/gpt', thinking: 'high', tools: ['read', 'grep'] }, undefined, (update) => updates.push(update), { cwd: process.cwd() })
  )
  assert.equal(result.isError, false)
  assert.equal(result.content[0].text, text)
  assert.equal(result.details?.mode, 'single')
  assert.equal(result.details?.results.length, 1)
  const single = result.details!.results[0]
  assert.equal(single.exitCode, 0)
  assert.equal(single.output, text)
  assert.equal(single.stderr, '')
  assert.deepEqual(single.usage, { turns: 1, input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: 0.25, contextTokens: 17 })
  assert.equal(updates[0].details?.results[0].status, 'running')
  assert.equal(updates[0].details?.results[0].output, '', 'publish before the first model response')
  assert.equal(updates.at(-1)?.details?.results[0].status, 'completed')
  assert.equal(single.status, 'completed')
  assert.ok(single.finishedAt! >= single.startedAt!)

  const args = readArgs()[0]
  assert.deepEqual(args.slice(0, 4), ['--mode', 'rpc', '--no-session', '--no-approve'])
  assert.deepEqual(args.slice(4, 10), ['--model', 'openai/gpt', '--thinking', 'high', '--tools', 'read,grep'])
  assert.equal(args[10], '--append-system-prompt')
  assert.ok(args[11].length > 0)
  assert.deepEqual(readRecords(promptFile), [{ type: 'prompt', id: 'subagent-prompt', message: 'Task: Inspect the repo' }])
})

test('the subagent fallback uses the resolved Pi executable when its script path is unavailable', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory(fallbackExtensionFile))
  const result = await withFakePi({ currentScript: path.join(dir, 'missing-pi-script.mjs') }, () =>
    tool.execute('call-fallback', { task: 'Use the configured Pi' }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.isError, false)
  assert.deepEqual(readArgs()[0].slice(0, 4), ['--mode', 'rpc', '--no-session', '--no-approve'])
})

test('the extension command cancels one active subagent task by id', async () => {
  resetArgs()
  const { tool, commands } = createApi(await loadFactory())
  const cancel = commands.get('desktop-subagent-cancel')
  assert.ok(cancel, 'extension did not register its task cancel command')

  await withFakePi({ mode: 'slow' }, async () => {
    const call = tool.execute('call-cancel-one', { task: 'Keep running until stopped' }, undefined, undefined, { cwd: process.cwd() })
    const deadline = Date.now() + 5000
    while (readArgs().length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(readArgs().length, 1, 'the child should be running before cancellation')

    await cancel.handler('call-cancel-one:0')
    const result = await call
    const child = result.details!.results[0]!
    assert.equal(child.status, 'aborted')
    assert.equal(child.cancelled, true)
    assert.match(child.errorMessage ?? '', /stopped by the user/i)
    assert.equal(readArgs().length, 1, 'cancellation should stop the existing child without restarting it')
  })
})

test('the extension command cancels batch tasks waiting for the requested concurrency', async () => {
  resetArgs()
  const { tool, commands } = createApi(await loadFactory())
  const cancel = commands.get('desktop-subagent-cancel')
  assert.ok(cancel, 'extension did not register its task cancel command')
  const updates: Update[] = []

  await withFakePi({ mode: 'slow' }, async () => {
    const call = tool.execute(
      'call-cancel-queued-batch',
      { tasks: [{ task: 'First' }, { task: 'Second' }, { task: 'Third' }], concurrency: 1 },
      undefined,
      (update) => updates.push(update),
      { cwd: process.cwd() }
    )
    const deadline = Date.now() + 5000
    while (readArgs().length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(readArgs().length, 1, 'the first task should occupy the only batch slot')

    await cancel.handler('call-cancel-queued-batch:1')
    await cancel.handler('call-cancel-queued-batch:2')
    const latest = updates.at(-1)?.details?.results
    assert.equal(latest?.[1]?.status, 'aborted')
    assert.equal(latest?.[1]?.cancelled, true)
    assert.equal(latest?.[2]?.status, 'aborted')
    assert.equal(latest?.[2]?.cancelled, true)

    await cancel.handler('call-cancel-queued-batch:0')
    const result = await call
    assert.deepEqual(result.details?.results.map((entry) => entry.status), ['aborted', 'aborted', 'aborted'])
    assert.ok(result.details?.results.every((entry) => entry.cancelled))
    assert.equal(readArgs().length, 1, 'cancelled queued tasks must not spawn Pi')
  })
})

test('a task can retry a failure that happened before the model received its prompt', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({ mode: 'fail' }, () =>
    tool.execute('call-retry', { task: 'Retry only if no model turn started', retries: 2 }, undefined, undefined, { cwd: process.cwd() })
  )
  const child = result.details!.results[0]!
  assert.equal(result.isError, true)
  assert.equal(child.status, 'failed')
  assert.equal(child.attempts, 3)
  assert.equal(child.retriesUsed, 2)
  assert.equal(readArgs().length, 3)
})

test('outputSchema accepts a matching JSON answer and rejects a mismatch', async () => {
  const schema = {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
    additionalProperties: false
  }
  const { tool } = createApi(await loadFactory())
  const valid = await withFakePi({ text: '{"ok":true}' }, () =>
    tool.execute('call-schema-valid', { task: 'Return JSON', outputSchema: schema }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(valid.isError, false)
  assert.equal(valid.details!.results[0]!.status, 'completed')
  assert.deepEqual(valid.details!.results[0]!.structured, { ok: true })

  const invalid = await withFakePi({ text: '{"ok":"yes"}' }, () =>
    tool.execute('call-schema-invalid', { task: 'Return JSON', outputSchema: schema }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(invalid.isError, true)
  assert.equal(invalid.details!.results[0]!.status, 'failed')
  assert.equal(invalid.details!.results[0]!.stopReason, 'schema')
  assert.match(invalid.details!.results[0]!.schemaError ?? '', /\.ok must be boolean/)

  let deepSchema: Record<string, unknown> = { type: 'string' }
  let deepValue: unknown = 'done'
  for (let depth = 0; depth < 10; depth++) {
    deepSchema = { type: 'object', properties: { value: deepSchema }, required: ['value'] }
    deepValue = { value: deepValue }
  }
  const tooDeep = await withFakePi({ text: JSON.stringify(deepValue) }, () =>
    tool.execute('call-schema-deep', { task: 'Return deeply nested JSON', outputSchema: deepSchema }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(tooDeep.isError, true)
  assert.match(tooDeep.details!.results[0]!.schemaError ?? '', /maximum supported outputSchema depth/)

  const wideProperties = Object.fromEntries(Array.from({ length: 201 }, (_, index) => [`property${index}`, { type: 'boolean' }]))
  const tooWide = await withFakePi({ text: '{}' }, () =>
    tool.execute('call-schema-wide', {
      task: 'Return JSON with bounded schema width',
      outputSchema: { type: 'object', properties: wideProperties }
    }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(tooWide.isError, true)
  assert.match(tooWide.details!.results[0]!.schemaError ?? '', /too many outputSchema properties/)
})

test('outputSchema tolerates one-line context but rejects multiline prose around JSON', async () => {
  const { tool } = createApi(await loadFactory())
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }
  const wrapped = await withFakePi({ text: 'Result: {"ok":true} done.' }, () =>
    tool.execute('call-schema-one-line-prose', { task: 'Return JSON', outputSchema: schema }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(wrapped.isError, false)
  assert.deepEqual(wrapped.details!.results[0]!.structured, { ok: true })

  const wrappedNested = await withFakePi({ text: 'Result: {"ok":true,"note":"closing ] and } inside a string"} done.' }, () =>
    tool.execute('call-schema-one-line-nested', {
      task: 'Return JSON',
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, note: { type: 'string' } }, required: ['ok', 'note'] }
    }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(wrappedNested.isError, false)
  assert.deepEqual(wrappedNested.details!.results[0]!.structured, { ok: true, note: 'closing ] and } inside a string' })

  const fenced = await withFakePi({ text: '```json\n{"ok":true}\n```' }, () =>
    tool.execute('call-schema-fenced', { task: 'Return JSON', outputSchema: schema }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(fenced.isError, false)
  assert.deepEqual(fenced.details!.results[0]!.structured, { ok: true })

  const invalid = await withFakePi({ text: 'Result: {"ok":true}\nI could not actually verify this.' }, () =>
    tool.execute('call-schema-multiline-prose', { task: 'Return JSON', outputSchema: schema }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(invalid.isError, true)
  assert.equal(invalid.details!.results[0]!.status, 'failed')
  assert.match(invalid.details!.results[0]!.schemaError ?? '', /single JSON value/)
})

test('outputSchema rejects a truncated answer even when its prefix matches', async () => {
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({ mode: 'schema-truncated' }, () =>
    tool.execute('call-schema-truncated', {
      task: 'Return JSON',
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }
    }, undefined, undefined, { cwd: process.cwd() })
  )
  const child = result.details!.results[0]!
  assert.equal(result.isError, true)
  assert.equal(child.status, 'failed')
  assert.equal(child.structured, undefined)
  assert.match(child.schemaError ?? '', /truncated and cannot be fully validated/)
  assert.match(child.output, /final output truncated at 262144 characters/)
})

test('unsupported outputSchema keywords fail before a child is spawned', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({ text: '{}' }, () =>
    tool.execute('call-schema-unsupported', {
      task: 'Return JSON',
      outputSchema: { type: 'object', properties: { name: { type: 'string', pattern: '^[A-Z]+$' } } }
    }, undefined, undefined, { cwd: process.cwd() })
  )
  const child = result.details!.results[0]!
  assert.equal(result.isError, true)
  assert.equal(child.status, 'failed')
  assert.equal(child.stopReason, 'schema')
  assert.match(child.schemaError ?? '', /unsupported keyword "pattern"/)
  assert.deepEqual(readArgs(), [], 'an unsupported schema must be rejected before Pi starts')
})

test('outputSchema string lengths count Unicode code points', async () => {
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({ text: '"😀"' }, () =>
    tool.execute('call-schema-unicode-length', {
      task: 'Return one emoji',
      outputSchema: { type: 'string', maxLength: 1 }
    }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.isError, false)
  assert.deepEqual(result.details!.results[0]!.structured, '😀')
})

test('outputSchema const and enum compare JSON objects without key-order sensitivity', async () => {
  const { tool } = createApi(await loadFactory())
  for (const outputSchema of [
    { type: 'object', const: { second: 2, first: 1 } },
    { type: 'object', enum: [{ second: 2, first: 1 }] }
  ]) {
    const result = await withFakePi({ text: '{"first":1,"second":2}' }, () =>
      tool.execute('call-schema-object-equality', {
        task: 'Return the required object',
        outputSchema
      }, undefined, undefined, { cwd: process.cwd() })
    )
    assert.equal(result.isError, false)
    assert.deepEqual(result.details!.results[0]!.structured, { first: 1, second: 2 })
  }
})

test('a schema sent as a JSON string still becomes a contract', async () => {
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({ text: '{"ok":true}' }, () =>
    tool.execute('call-schema-string', {
      task: 'Return JSON',
      outputSchema: '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}'
    }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.isError, false)
  assert.deepEqual(result.details!.results[0]!.structured, { ok: true })
})

test('an invalid outputSchema string fails closed instead of disappearing or inheriting', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory())

  const single = await withFakePi({ text: 'unvalidated answer' }, () =>
    tool.execute('call-schema-invalid-string', {
      task: 'Return JSON',
      outputSchema: '{"type":'
    }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(single.isError, true)
  assert.equal(single.details!.results[0]!.stopReason, 'schema')
  assert.match(single.details!.results[0]!.schemaError ?? '', /valid JSON/)
  assert.deepEqual(readArgs(), [], 'an invalid top-level schema must be rejected before Pi starts')

  resetArgs()
  const batch = await withFakePi({ text: '{"ok":true}' }, () =>
    tool.execute('call-schema-invalid-task-override', {
      tasks: [{ task: 'Return JSON', outputSchema: '{"type":' }],
      outputSchema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } }
    }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(batch.isError, true)
  assert.equal(batch.details!.results[0]!.stopReason, 'schema')
  assert.match(batch.details!.results[0]!.schemaError ?? '', /valid JSON/)
  assert.deepEqual(readArgs(), [], 'an invalid task schema must not inherit the batch schema and spawn Pi')
})

test('outputSchema size limits count UTF-8 bytes', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({ text: 'answer' }, () =>
    tool.execute('call-schema-utf8-limit', {
      task: 'Return a string',
      outputSchema: { type: 'string', description: '界'.repeat(3000) }
    }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.isError, true)
  assert.match(result.details!.results[0]!.schemaError ?? '', /maximum size/)
  assert.deepEqual(readArgs(), [], 'an oversized UTF-8 schema must be rejected before Pi starts')
})

test('concurrent subagent calls share one process limit and queued calls can be cancelled', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory())
  const activeDirectory = path.join(dir, 'active-subagents')
  mkdirSync(activeDirectory, { recursive: true })

  await withFakePi({ mode: 'slow', activeDirectory }, async () => {
    const controllers = Array.from({ length: 8 }, () => new AbortController())
    const calls = controllers.map((controller, index) => tool.execute(
      `call-concurrent-${index}`,
      { task: `Task ${index}` },
      controller.signal,
      undefined,
      { cwd: process.cwd() }
    ))
    try {
      const deadline = Date.now() + 10000
      while (readdirSync(activeDirectory).length < 4 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.equal(readdirSync(activeDirectory).length, 4, 'exactly four child processes should occupy the shared slots')
      assert.equal(readArgs().length, 4, 'the remaining calls should wait before spawning Pi')

      for (const controller of controllers.slice(5)) controller.abort()
      const queuedResults = await Promise.all(calls.slice(5))
      assert.ok(queuedResults.every((result) => result.details?.results[0]?.status === 'aborted'))
      assert.equal(readArgs().length, 4, 'cancelled queued calls must not spawn Pi')

      controllers[0]!.abort()
      assert.equal((await calls[0]!).details?.results[0]?.status, 'aborted')
      const releasedDeadline = Date.now() + 5000
      while (readArgs().length < 5 && Date.now() < releasedDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.equal(readArgs().length, 5, 'the oldest queued call should start when a slot is released')

      for (const controller of controllers.slice(1, 5)) controller.abort()
      const remainingResults = await Promise.all(calls.slice(1, 5))
      assert.ok(remainingResults.every((result) => result.details?.results[0]?.status === 'aborted'))
    } finally {
      for (const controller of controllers) controller.abort()
      await Promise.allSettled(calls)
    }
  })
})

test('explicit eight-way batches really overlap and retain input order under reverse completion', async () => {
  // In-memory RPC pipes exercise the generated tool without loading eight CLIs.
  const file = path.join(dir, 'wide-batch.mjs')
  const source = subagentExtension().replace(/, spawn } from 'node:child_process';/, "} from 'node:child_process';")
  writeFileSync(file, `
    import { EventEmitter } from 'node:events';
    export const children = [];
    function spawn() {
      const child = new EventEmitter();
      child.stdin = Object.assign(new EventEmitter(), { writable: true, write() {}, end() {} });
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.complete = text => {
        const message = { role: 'assistant', content: [{ type: 'text', text }] };
        const records = [{ type: 'message_end', message }, { type: 'agent_settled' }];
        child.stdout.emit('data', Buffer.from(records.map(record => JSON.stringify(record) + '\\n').join('')));
        child.stdout.emit('end');
        child.emit('close', 0);
      };
      children.push(child);
      return child;
    }
  ` + source)
  const { tool, updates } = createApi(await loadFactory(file))
  const { children } = await import(pathToFileURL(file).href)
  const tasks = Array.from({ length: 8 }, (_, i) => ({ task: 'Task ' + i }))
  const pending = tool.execute('wide', { tasks, concurrency: 8 }, undefined, (update) => updates.push(update), { cwd: process.cwd() })
  await delay(0)
  assert.equal(children.length, 8)
  assert.equal(updates.at(-1)?.details?.results.filter((task) => task.status === 'running').length, 8)
  for (let i = 7; i >= 0; i--) children[i].complete('Result ' + i)
  const result = await pending
  assert.deepEqual(result.details?.results.map((entry) => entry.output), tasks.map((_, i) => 'Result ' + i))
})

test('a serial batch counts queue time against each deadline and leaves capacity for other calls', async () => {
  resetArgs()
  const { tool, updates } = createApi(await loadFactory())
  const controller = new AbortController()
  await withFakePi({ mode: 'slow' }, async () => {
    const batch = tool.execute('serial', {
      concurrency: 1,
      tasks: [{ task: 'Long' }, { task: 'Expire while queued', timeoutMs: 1000 }]
    }, controller.signal, (update) => updates.push(update), { cwd: process.cwd() })
    const single = tool.execute('unrelated', { task: 'Independent' }, controller.signal, undefined, { cwd: process.cwd() })
    try {
      const deadline = Date.now() + 8000
      while ((updates.at(-1)?.details?.results[1].status !== 'timed_out' || readRecords(promptFile).length < 2) && Date.now() < deadline) await delay(20)
      assert.equal(updates.at(-1)?.details?.results[1].status, 'timed_out')
      assert.deepEqual(readRecords(promptFile).map((row) => row.message).sort(), ['Task: Independent', 'Task: Long'])
    } finally {
      controller.abort()
      await Promise.allSettled([batch, single])
    }
    const expired = (await batch).details!.results[1]
    assert.equal(expired.status, 'timed_out')
    assert.equal(expired.startedAt, undefined)
    assert.match(expired.errorMessage ?? '', /waiting for a worker slot/)
  })
})

test('subagent transcript snapshots retain a bounded tail and report omitted messages', async () => {
  const { tool, updates } = createApi(await loadFactory())
  const result = await withFakePi({ mode: 'many-messages' }, () =>
    tool.execute('call-transcript-limit', { task: 'Emit many messages' }, undefined, (update) => updates.push(update), { cwd: process.cwd() })
  )
  const child = result.details!.results[0]
  assert.equal(child.status, 'completed')
  assert.equal(child.messages!.length, 200)
  assert.equal(child.messagesTruncated, true)
  assert.match(result.content[0].text, /^message-239-/)
  for (const update of updates) {
    const snapshot = update.details?.results[0]
    if (!snapshot?.messages) continue
    assert.ok(snapshot.messages.length <= 200)
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot.messages), 'utf8') <= 256 * 1024)
  }
})

test('progress snapshots carry a bounded transcript tail while the final result keeps the full one', async () => {
  const { tool, updates } = createApi(await loadFactory())
  const result = await withFakePi({ mode: 'many-messages' }, () =>
    tool.execute('call-progress-transcript', { task: 'Emit many messages' }, undefined, (update) => updates.push(update), { cwd: process.cwd() })
  )
  type Snapshot = NonNullable<NonNullable<Update['details']>['results']>[number]
  const final = result.details!.results[0]!
  assert.equal(final.messages!.length, 200, 'the final result keeps the bounded transcript')
  const progress: Snapshot[] = []
  for (const update of updates) {
    const snapshot = update.details?.results[0]
    if (snapshot && (snapshot.messages?.length ?? 0) > 0) progress.push(snapshot)
  }
  assert.ok(progress.length > 0, 'a running task publishes progress at all')
  for (const snapshot of progress) {
    assert.ok((snapshot.messages?.length ?? 0) <= 20, 'a progress copy keeps only the newest messages')
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot.messages ?? []), 'utf8') <= 16 * 1024)
  }
  const last = progress[progress.length - 1]!
  assert.equal(last.messages!.length, 20)
  assert.equal(last.messagesTruncated, true, 'a clipped progress copy says so')
  assert.match(JSON.stringify(last.messages), /message-239-/)
})

test('parallel progress projections stay bounded while the final results keep their transcripts', async () => {
  const { tool, updates } = createApi(await loadFactory())
  const result = await withFakePi({ mode: 'many-messages' }, () =>
    tool.execute(
      'call-parallel-progress-transcript',
      { tasks: [{ task: 'Emit many messages A' }, { task: 'Emit many messages B' }] },
      undefined,
      (update) => updates.push(update),
      { cwd: process.cwd() }
    )
  )
  assert.equal(result.details?.results.length, 2)
  assert.ok(result.details!.results.every((child) => child.messages!.length === 200), 'the final batch keeps each transcript')
  assert.ok(updates.length > 0)
  assert.ok(updates.length < 50, 'a burst of 480 messages must not publish a batch for each record')
  assert.ok(updates.at(-1)?.details?.results.every((child) => child.status === 'completed'))
  for (const update of updates) {
    for (const snapshot of update.details?.results ?? []) {
      assert.ok((snapshot.messages?.length ?? 0) <= 20)
      assert.ok(Buffer.byteLength(JSON.stringify(snapshot.messages ?? []), 'utf8') <= 16 * 1024)
    }
  }
})

test('a system prompt over the inline budget travels as a temp file that is removed after the attempt', async () => {
  const presetPrompt = 'Preset role. ' + 'z'.repeat(12000)
  const file = path.join(dir, 'subagent-extension-big-prompt.mjs')
  writeFileSync(file, subagentExtension({}, '', '', false, { command: 'pi', prefixArgs: [] }, [
    { name: 'verbose', description: 'Carries a long role prompt', prompt: presetPrompt }
  ]), 'utf8')
  resetArgs()
  const { tool } = createApi(await loadFactory(file))
  const result = await withFakePi({ text: 'big prompt ok' }, () =>
    tool.execute('call-big-prompt', { task: 'Do the work', agent: 'verbose' }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.isError, false)
  const appended = flagOf(readArgs()[0]!, '--append-system-prompt')
  assert.ok(path.isAbsolute(appended), 'a prompt over the inline budget is passed as a file path')
  assert.ok(appended.endsWith('.txt'))
  assert.ok(!appended.includes('Preset role.'), 'the prompt text is not the argv value')
  const body = JSON.parse(readFileSync(promptBodyFile, 'utf8').trim()) as string
  assert.match(body, /Preset role\./)
  assert.ok(body.includes('z'.repeat(12000)), 'the child received the whole composed prompt from the file')
  assert.equal(existsSync(appended), false, 'the prompt file is unlinked when the attempt ends')
})

test('a large outputSchema also pushes the composed prompt into the temp file', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory())
  const schema = {
    type: 'object',
    properties: { answer: { type: 'string', description: 'd'.repeat(7800) } },
    required: ['answer']
  }
  await withFakePi({ text: '{"answer":"ok"}' }, () =>
    tool.execute('call-big-schema', { task: 'Answer in JSON', outputSchema: schema }, undefined, undefined, { cwd: process.cwd() })
  )
  const appended = flagOf(readArgs()[0]!, '--append-system-prompt')
  assert.ok(path.isAbsolute(appended), 'prompt plus schema over the inline budget becomes a file')
  const body = JSON.parse(readFileSync(promptBodyFile, 'utf8').trim()) as string
  assert.ok(body.includes('conforms to this JSON Schema'))
  assert.ok(body.includes('d'.repeat(7800)), 'the schema reaches the child through the file intact')
})

test('subagent output and errors preserve complete Unicode code points at each cutoff', async () => {
  const file = path.join(dir, 'output-boundaries.mjs')
  writeFileSync(file, subagentExtension() + '\nexport { finalAssistantText, boundedError, progressOutput, transcriptSize, progressSnapshot };')
  const { finalAssistantText, boundedError, progressOutput, transcriptSize, progressSnapshot } = await import(pathToFileURL(file).href)
  const notice = '\n[Subagent final output truncated at 262144 characters]'
  const limit = 256 * 1024 - notice.length
  const prefix = '文'.repeat(limit - 1)
  for (const [suffix, kept] of [['🍵x', ''], ['a🍵', 'a'], ['\ud800x', '\ud800']]) {
    const message = { role: 'assistant', content: [
      { type: 'text', text: prefix.slice(0, 10) },
      { type: 'thinking', thinking: 'hidden' },
      { type: 'text', text: prefix.slice(10) + suffix }
    ] }
    assert.deepEqual(finalAssistantText([message]), { text: prefix + kept + notice, truncated: true })
  }
  const errorNotice = '\n[Subagent error truncated at 65536 characters]'
  const errorPrefix = 'x'.repeat(65536 - errorNotice.length - 1)
  assert.equal(boundedError(errorPrefix + '🍵'.repeat(100)), errorPrefix + errorNotice)
  const preview = 'x'.repeat(16383)
  assert.equal(progressOutput(preview + '🍵'), preview + '\n[Progress output truncated; see the final result below]')
  const exact = { role: 'assistant', content: [{ type: 'text', text: prefix + '字' }] }
  assert.deepEqual(finalAssistantText([exact]), { text: prefix + '字', truncated: false })
  assert.ok(transcriptSize(exact) > 256 * 1024, 'UTF-8 bytes still determine transcript retention')
  const hugeImage = { content: [{ type: 'image', data: 'a'.repeat(300000) }], toJSON() { throw Error('oversized image was serialized') } }
  assert.ok(transcriptSize(hugeImage) > 256 * 1024)
  let serializations = 0
  const recorded = { role: 'toolResult', toJSON() { serializations++; return { role: 'toolResult', text: '读' } } }
  assert.equal(transcriptSize(recorded), Buffer.byteLength(JSON.stringify({ role: 'toolResult', text: '读' })))
  for (let index = 0; index < 100; index++) {
    assert.deepEqual(progressSnapshot({ messages: [recorded] }).messages, [recorded])
  }
  assert.equal(serializations, 1)
})

test('oversized transcript messages and final output are capped with visible notices', async () => {
  const { tool, updates } = createApi(await loadFactory())
  const result = await withFakePi({ mode: 'large-message' }, () =>
    tool.execute('call-large-message', { task: 'Emit a large final message' }, undefined, (update) => updates.push(update), { cwd: process.cwd() })
  )
  const child = result.details!.results[0]
  assert.equal(child.messages!.length, 0)
  assert.equal(child.messagesTruncated, true)
  const finalNotice = '\n[Subagent final output truncated at 262144 characters]'
  assert.equal(result.content[0].text.length, 256 * 1024)
  assert.ok(result.content[0].text.endsWith(finalNotice))
  assert.equal(child.output, result.content[0].text)
  const progressNotice = '\n[Progress output truncated; see the final result below]'
  assert.ok(updates.some((update) => update.content[0].text.endsWith(progressNotice)))
  assert.ok(updates.every((update) => update.content[0].text.length <= 16 * 1024 + progressNotice.length))
  assert.ok(updates.every((update) => (update.details?.results[0].output?.length ?? 0) <= 16 * 1024 + progressNotice.length))
})

test('a subagent inherits the parent project trust decision', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory(trustedExtensionFile))
  await withFakePi({}, () =>
    tool.execute('call-trusted-project', { task: 'Use project resources' }, undefined, undefined, { cwd: process.cwd() })
  )
  const args = readArgs()[0]
  assert.ok(args.includes('--approve'))
  assert.ok(!args.includes('--no-approve'))
})

test('subagent output includes every text block from the final assistant message', async () => {
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({ mode: 'multi-text' }, () =>
    tool.execute('call-multi-text', { task: 'Return split text' }, undefined, undefined, { cwd: process.cwd() })
  )

  assert.equal(result.isError, false)
  assert.equal(result.content[0].text, 'first part second part')
  assert.equal(result.details?.results[0].output, 'first part second part')
})

test('omitted model and thinking inherit the dispatching session', async () => {
  resetArgs()
  const factory = await loadFactory()
  const { tool } = createApi(factory)
  await withFakePi({ text: 'inherited' }, () =>
    tool.execute('call-inherit', { task: 'Inherit settings' }, undefined, undefined, {
      cwd: process.cwd(),
      model: { provider: 'anthropic', id: 'claude-sonnet' },
      thinkingLevel: 'medium'
    })
  )
  const args = readArgs()[0]
  assert.deepEqual(args.slice(4, 8), ['--model', 'anthropic/claude-sonnet', '--thinking', 'medium'])
})

test('a Settings model and thinking replace the dispatching session', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory(settingsExtensionFile))
  await withFakePi({ text: 'from settings' }, () =>
    tool.execute('call-settings', { task: 'Use the configured model' }, undefined, undefined, {
      cwd: process.cwd(),
      model: { provider: 'anthropic', id: 'claude-sonnet' },
      thinkingLevel: 'medium'
    })
  )
  assert.deepEqual(readArgs()[0].slice(4, 8), ['--model', 'x/y', '--thinking', 'low'])
})

test('the model the call names still beats the Settings choice', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory(settingsExtensionFile))
  await withFakePi({ text: 'override' }, () =>
    tool.execute('call-override', { task: 'Name a model', model: 'openai/gpt', thinking: 'high' }, undefined, undefined, {
      cwd: process.cwd(),
      model: { provider: 'anthropic', id: 'claude-sonnet' },
      thinkingLevel: 'medium'
    })
  )
  assert.deepEqual(readArgs()[0].slice(4, 8), ['--model', 'openai/gpt', '--thinking', 'high'])
})

test('invalid call overrides fall back to Settings', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory(settingsExtensionFile))
  await withFakePi({ text: 'session defaults' }, () =>
    tool.execute('call-invalid-overrides', {
      task: 'Use session defaults',
      model: 'not a provider/model',
      thinking: 'very-high'
    }, undefined, undefined, {
      cwd: process.cwd(),
      model: { provider: 'anthropic', id: 'claude-sonnet' },
      thinkingLevel: 'medium'
    })
  )
  assert.deepEqual(readArgs()[0].slice(4, 8), ['--model', 'x/y', '--thinking', 'low'])
})

test('only a provider/id model and a plain thinking level are baked into the source', () => {
  const unset = subagentExtension()
  assert.ok(unset.includes('const SETTINGS_MODEL = "";'))
  assert.ok(unset.includes('const SETTINGS_THINKING = "";'))

  const trimmed = subagentExtension({ model: ' openai/gpt-4.1 ', thinking: 'low' })
  assert.ok(trimmed.includes('const SETTINGS_MODEL = "openai/gpt-4.1";'))
  assert.ok(trimmed.includes('const SETTINGS_THINKING = "low";'))

  // A gateway provider's model id holds a second slash, and the catalog splits a
  // saved spec on its FIRST slash only. The picker can choose such a model, so the
  // setting must survive the shape check — or the row would look set and do nothing.
  const gateway = subagentExtension({ model: 'openrouter/anthropic/claude-3.5-sonnet' })
  assert.ok(
    gateway.includes('const SETTINGS_MODEL = "openrouter/anthropic/claude-3.5-sonnet";')
  )

  // A free-text id would land in a shell argv, so it becomes the empty string
  // and the call follows the session again.
  const junk = subagentExtension({ model: 'x"; process.exit(0); //', thinking: 'super' })
  assert.ok(junk.includes('const SETTINGS_MODEL = "";'))
  assert.ok(junk.includes('const SETTINGS_THINKING = "";'))
  assert.doesNotMatch(junk, /process\.exit/)
})

test('a failing subagent reports its stderr and exit code', async () => {
  resetArgs()
  const factory = await loadFactory()
  const { tool } = createApi(factory)
  const result = await withFakePi({ mode: 'fail' }, () =>
    tool.execute('call-2', { task: 'Break something' }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /boom from fake pi/)
  assert.equal(result.details?.results[0].exitCode, 3)
  assert.equal(result.details?.results[0].status, 'failed')
  assert.match(result.details!.results[0].stderr, /boom from fake pi/)
})

test('a zero exit without agent_settled is not reported as a successful task', async () => {
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({ mode: 'exit-zero' }, () =>
    tool.execute('call-zero-exit', { task: 'Exit before starting' }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /exited before the subagent task settled/)
  assert.equal(result.details?.results[0].status, 'failed')
})

test('an unterminated final JSON record cannot settle a subagent', async () => {
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({ mode: 'unterminated-settle' }, () =>
    tool.execute('call-unterminated', { task: 'Emit an unterminated record' }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /record was not terminated by LF/)
  assert.equal(result.details?.results[0].status, 'failed')
})

test('an oversized subagent RPC record fails the task and stops the child', async () => {
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({ mode: 'oversized' }, () =>
    tool.execute('call-oversized-record', { task: 'Emit an oversized record' }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /exceeded the 64 MB limit/)
  assert.equal(result.details?.results[0].status, 'failed')
})

test('subagent stderr retention is capped with a visible truncation note', async () => {
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({ mode: 'noisy-stderr' }, () =>
    tool.execute('call-noisy-stderr', { task: 'Write too much stderr' }, undefined, undefined, { cwd: process.cwd() })
  )
  const stderr = result.details?.results[0].stderr ?? ''
  assert.match(stderr, /Subagent stderr truncated at 262144 characters/)
  assert.ok(stderr.length <= 256 * 1024)
})

test('parallel subagent outputs stay below the parent RPC record limit', async () => {
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({ mode: 'large-message' }, () =>
    tool.execute(
      'call-parallel-output-limit',
      { tasks: Array.from({ length: 8 }, (_, index) => ({ task: 'Task ' + (index + 1) })) },
      undefined,
      undefined,
      { cwd: process.cwd() }
    )
  )

  assert.equal(result.details?.results.length, 8)
  assert.ok(result.details?.results.every((child) => child.output.length <= 256 * 1024))
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') < 64 * 1024 * 1024)
})

test('parallel tasks run and return one result per task', async () => {
  resetArgs()
  const factory = await loadFactory()
  const { tool } = createApi(factory)
  const result = await withFakePi({ text: 'parallel output' }, () =>
    tool.execute(
      'call-3',
      { tasks: [{ task: 'First' }, { task: 'Second', cwd: process.cwd() }] },
      undefined,
      undefined,
      { cwd: process.cwd() }
    )
  )
  assert.equal(result.isError, false)
  assert.equal(result.details?.mode, 'parallel')
  assert.equal(result.details?.results.length, 2)
  assert.deepEqual(result.details?.results.map((entry) => entry.task), ['First', 'Second'])
  assert.match(result.content[0].text, /Parallel: 2\/2 succeeded/)
  assert.match(result.content[0].text, /### \[1\] completed/)
  assert.equal(readArgs().length, 2)
  assert.deepEqual(readRecords(promptFile).map((record) => record.message).sort(), ['Task: First', 'Task: Second'])
})

test('parallel tasks inherit the batch cwd and keep per-task overrides', async () => {
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({ mode: 'cwd' }, () =>
    tool.execute(
      'call-cwd',
      { cwd: dir, tasks: [{ task: 'Use batch directory' }, { task: 'Use own directory', cwd: process.cwd() }] },
      undefined,
      undefined,
      { cwd: process.cwd() }
    )
  )
  assert.equal(result.isError, false)
  assert.deepEqual(result.details?.results.map((entry) => entry.cwd), [dir, process.cwd()])
  assert.deepEqual(result.details?.results.map((entry) => entry.output), [dir, process.cwd()])
})

test('a subagent cannot run outside the active project working directory', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({}, () =>
    tool.execute(
      'call-cwd-outside',
      { task: 'Do not run outside the project', cwd: path.dirname(process.cwd()) },
      undefined,
      undefined,
      { cwd: process.cwd() }
    )
  )

  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /inside the current project/)
  assert.equal(result.details?.results[0].status, 'failed')
  assert.deepEqual(readArgs(), [], 'an out-of-project Pi process must not be spawned')
})

test('a subagent cannot use an in-project symlink to leave the active project', async (t) => {
  resetArgs()
  const { tool } = createApi(await loadFactory())
  const link = path.join(dir, 'outside-project-link')
  try {
    symlinkSync(path.dirname(process.cwd()), link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    t.skip('directory symlinks are unavailable: ' + (error instanceof Error ? error.message : String(error)))
    return
  }
  const result = await withFakePi({}, () =>
    tool.execute(
      'call-cwd-symlink',
      { task: 'Do not run through the project symlink', cwd: path.relative(process.cwd(), link) },
      undefined,
      undefined,
      { cwd: process.cwd() }
    )
  )

  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /inside the current project/)
  assert.deepEqual(readArgs(), [], 'a symlink escape must not launch Pi')
})

test('child permission requests use the parent UI and serialize across parallel subagents', async () => {
  resetArgs()
  const firstCwd = path.join(dir, 'first-child')
  const secondCwd = path.join(dir, 'second-child')
  mkdirSync(firstCwd, { recursive: true })
  mkdirSync(secondCwd, { recursive: true })
  const { tool } = createApi(await loadFactory(approvalExtensionFile))
  const approvals: { title: string; approval: Record<string, unknown> }[] = []
  let active = 0
  let maxActive = 0
  const result = await withFakePi({ mode: 'approval' }, () => tool.execute(
    'call-approval',
    { tasks: [{ task: 'First', cwd: firstCwd }, { task: 'Second', cwd: secondCwd }] },
    undefined,
    undefined,
    {
      cwd: process.cwd(),
      ui: {
        confirm: async (title, message) => {
          active += 1
          maxActive = Math.max(maxActive, active)
          await new Promise((resolve) => setTimeout(resolve, 25))
          approvals.push({ title, approval: JSON.parse(message) as Record<string, unknown> })
          active -= 1
          return true
        },
        select: async () => undefined,
        input: async () => undefined,
        editor: async () => undefined
      }
    }
  ))

  assert.equal(result.isError, false)
  assert.deepEqual(result.details?.results.map((entry) => entry.status), ['completed', 'completed'])
  assert.equal(maxActive, 1, 'the parent runtime holds one pending UI request at a time')
  assert.deepEqual(approvals.map(({ title }) => title), [permissionTitle, permissionTitle])
  assert.deepEqual(approvals.map(({ approval }) => approval.cwd).sort(), [firstCwd, secondCwd].sort())
  assert.deepEqual(approvals.map(({ approval }) => approval.toolName), ['write', 'write'])
  assert.deepEqual(readRecords(responseFile).map((response) => response.confirmed), [true, true])
  const args = readArgs()
  assert.equal(args.length, 2)
  assert.ok(args.every((entry) => entry.slice(0, 4).join(' ') === '--mode rpc --no-session --no-approve'))
  for (const entry of args) {
    assert.deepEqual(entry.slice(4, 8), ['--extension', workspaceToolsFile, '--extension', permissionExtensionFile])
  }
})

test('a subagent never receives its task if the permission extension does not become ready', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory(approvalExtensionFile))
  const result = await withFakePi({ mode: 'approval-unavailable' }, () => tool.execute(
    'call-without-approval-controls',
    { task: 'Do not run without approval controls' },
    undefined,
    undefined,
    { cwd: process.cwd() }
  ))

  assert.equal(result.isError, true)
  assert.match(result.details!.results[0].errorMessage ?? '', /did not load its tool approval controls/i)
  assert.deepEqual(readRecords(promptFile), [])
})

test('cancellation discards a late approval-ready event before dispatching a task', async () => {
  const fixtureFile = path.join(dir, 'late-ready-child.mjs')
  writeFileSync(fixtureFile, `import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
export const input = [];
let spawned;
export const ready = new Promise(resolve => { spawned = resolve; });
export function spawn() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdin.on('data', chunk => input.push(chunk.toString()));
  let stopped = false;
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill() {
    if (stopped) return true;
    stopped = true;
    stdout.write(JSON.stringify({
      type: 'extension_ui_request', method: 'setStatus', statusKey: ${JSON.stringify(permissionTitle)}, statusText: 'ready'
    }) + '\\n');
    setImmediate(() => child.emit('close', 1));
    return true;
  } });
  spawned();
  return child;
}
`)
  const generated = path.join(dir, 'late-ready-subagent.mjs')
  writeFileSync(generated, readFileSync(approvalExtensionFile, 'utf8').replace(
    "import { execFile, execFileSync, spawn } from 'node:child_process';",
    "import { execFile, execFileSync } from 'node:child_process'; import { spawn } from './late-ready-child.mjs';"
  ))
  const child = await import(pathToFileURL(fixtureFile).href) as { ready: Promise<void>; input: string[] }
  const { tool } = createApi(await loadFactory(generated))
  const controller = new AbortController()
  const running = withFakePi({}, () => tool.execute(
    'cancel-before-approval-ready', { task: 'Do not dispatch this task' }, controller.signal, undefined, { cwd: process.cwd() }
  ))
  await Promise.race([child.ready, running])
  controller.abort()
  const result = await running
  assert.equal(result.details?.results[0].status, 'aborted')
  assert.deepEqual(child.input, [])
})

test('parallel progress distinguishes queued tasks from running tasks', async () => {
  const { tool, updates } = createApi(await loadFactory())
  const result = await withFakePi({}, () =>
    tool.execute('batch-progress', { tasks: Array.from({ length: 6 }, (_, index) => ({ task: `Task ${index}` })) }, undefined, (update) => updates.push(update), { cwd: process.cwd() })
  )
  assert.deepEqual(updates[0].details?.results.map((entry) => entry.status), Array(6).fill('queued'))
  assert.ok(updates.some((update) => update.details?.results.some((entry) => entry.status === 'running')))
  assert.equal(Math.max(...updates.map((update) => update.details!.results.filter((entry) => entry.status === 'running').length)), 4)
  assert.deepEqual(result.details?.results.map((entry) => entry.status), Array(6).fill('completed'))
})

test('child activity reports thinking and tool names without exposing reasoning text', async () => {
  const { tool, updates } = createApi(await loadFactory())
  await withFakePi({ mode: 'progress' }, () =>
    tool.execute('activity', { task: 'Inspect files' }, undefined, (update) => updates.push(update), { cwd: process.cwd() })
  )
  const progress = updates.map((update) => update.details!.results[0])
  assert.ok(progress.some((entry) => entry.activity === 'Thinking'))
  assert.ok(progress.some((entry) => entry.activity === 'Running a tool' && entry.toolName === 'read'))
  assert.ok(progress.some((entry) => entry.activity === 'Responding' && entry.toolName === undefined))
  assert.doesNotMatch(JSON.stringify(updates), /PRIVATE_REASONING_SHOULD_NOT_LEAK/)
})

test('validation rejects both or neither task and more than eight parallel tasks', async () => {
  const factory = await loadFactory()
  const { tool } = createApi(factory)
  const both = await tool.execute('call-4', { task: 'One', tasks: [{ task: 'Two' }] }, undefined, undefined, { cwd: process.cwd() })
  assert.equal(both.isError, true)
  assert.match(both.content[0].text, /exactly one of task or tasks/i)
  const neither = await tool.execute('call-5', {}, undefined, undefined, { cwd: process.cwd() })
  assert.equal(neither.isError, true)
  assert.match(neither.content[0].text, /exactly one of task or tasks/i)
  const tooMany = await tool.execute(
    'call-6',
    { tasks: Array.from({ length: 9 }, (_value, index) => ({ task: `Task ${index}` })) },
    undefined,
    undefined,
    { cwd: process.cwd() }
  )
  assert.equal(tooMany.isError, true)
  assert.match(tooMany.content[0].text, /Too many parallel tasks \(9\). Max is 8/)
})

test('child RPC scans duplicate payloads without parsing them and preserves mixed records across byte boundaries', () => {
  const events: unknown[] = []
  let oversized = 0
  const createReader = new Function('StringDecoder', childRpcReader + '\nreturn createChildRpcReader;')(StringDecoder)
  const reader = createReader((event: unknown) => events.push(event), () => oversized++)
  const expected = [
    { type: 'tool_execution_start', toolCallId: '1', toolName: 'read' },
    { type: 'extension_ui_request', method: 'confirm', id: 'dialog' },
    { type: 'tool_execution_end', toolCallId: '1', toolName: 'read' },
    { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '中文🍵\u2028\u2029' }] } },
    { type: 'agent_settled', aborted: false }
  ]
  const wire = [
    expected[0], { type: 'tool_execution_update', partialResult: 'x'.repeat(8192) },
    ...expected.slice(1, 4), { type: 'turn_end', toolResults: ['duplicated'] },
    { type: 'agent_end', messages: ['duplicated'] }, expected[4]
  ].map((event) => JSON.stringify(event) + '\r\n').join('')
  const bytes = Buffer.from(wire)
  for (const step of [1, 7, 31, 32, 97, bytes.length]) {
    events.length = 0
    for (let i = 0; i < bytes.length; i += step) reader.write(bytes.subarray(i, i + step))
    assert.deepEqual(events, expected)
    assert.equal(reader.hasPartialRecord(), false)
  }
  assert.equal(oversized, 0)
  reader.write(Buffer.from('{"type":"agent_end","messages":["'))
  const page = Buffer.alloc(1024 * 1024, 120)
  for (let i = 0; i < 64; i++) reader.write(page)
  assert.equal(oversized, 1, 'skipped payloads still obey the byte limit')
})

test('the generated source never uses readline and splits JSONL with StringDecoder', () => {
  const source = subagentExtension()
  assert.doesNotMatch(source, /readline/)
  assert.match(source, /from 'node:string_decoder'/)
  assert.match(source, /new StringDecoder\('utf8'\)/)
  assert.match(source, /chunk\.indexOf\(10, start\)/)
  assert.doesNotMatch(source, /\u2028|\u2029/)
})

test('subagent cancellation targets the whole process tree on each platform', () => {
  const source = subagentExtension()
  assert.match(source, /detached: process\.platform !== 'win32'/)
  assert.match(source, /process\.kill\(-child\.pid, signal\)/)
  assert.match(source, /execFile\('taskkill\.exe', args/)
  assert.match(source, /const args = \['\/PID', String\(child\.pid\), '\/T'\]/)
  assert.match(source, /if \(force\) args\.push\('\/F'\)/)
})

test('an AbortSignal kills a running subagent', async () => {
  resetArgs()
  const factory = await loadFactory()
  const { tool } = createApi(factory)
  const controller = new AbortController()
  const run = withFakePi({ mode: 'slow' }, () =>
    tool.execute('call-7', { task: 'Slow task' }, controller.signal, undefined, { cwd: process.cwd() })
  )
  setTimeout(() => controller.abort(), 150)
  const result = await run
  assert.equal(result.isError, true)
  assert.equal(result.details?.results[0].aborted, true)
  assert.equal(result.details?.results[0].status, 'aborted')
  assert.match(result.content[0].text, /aborted/i)
})

test('aborting a subagent also terminates its child processes', async () => {
  resetArgs()
  rmSync(childPidFile, { force: true })
  rmSync(childStartedFile, { force: true })
  const { tool } = createApi(await loadFactory())
  const controller = new AbortController()
  const run = withFakePi({ mode: 'spawn-child' }, () =>
    tool.execute('call-child-process', { task: 'Spawn a child process' }, controller.signal, undefined, { cwd: process.cwd() })
  )
  let pid: number | undefined
  let descendantExited = false
  try {
    const startupDeadline = Date.now() + 10_000
    while ((!existsSync(childStartedFile) || !existsSync(childPidFile)) && Date.now() < startupDeadline) {
      await delay(20)
    }
    assert.equal(existsSync(childStartedFile), true, 'the nested process must start before cancellation')
    pid = Number(readFileSync(childPidFile, 'utf8'))
    assert.ok(Number.isInteger(pid) && pid > 0, 'the nested process must report its pid')
    controller.abort()
    const result = await run
    assert.equal(result.isError, true)
    assert.equal(result.details?.results[0].status, 'aborted')

    const exitDeadline = Date.now() + 2000
    let alive = true
    while (alive && Date.now() < exitDeadline) {
      try {
        process.kill(pid, 0)
      } catch (error) {
        alive = (error as NodeJS.ErrnoException).code === 'EPERM'
      }
      if (alive) await new Promise((resolve) => setTimeout(resolve, 20))
    }
    descendantExited = !alive
    assert.equal(alive, false, 'the nested process must be gone when cancellation completes')
  } finally {
    controller.abort()
    await run.catch(() => {})
    const fixturePid = pid ?? (existsSync(childPidFile) ? Number(readFileSync(childPidFile, 'utf8')) : 0)
    if (!descendantExited && Number.isInteger(fixturePid) && fixturePid > 0) {
      try { process.kill(fixturePid, 'SIGKILL') } catch {}
    }
    rmSync(childPidFile, { force: true })
    rmSync(childStartedFile, { force: true })
  }
})

test('an aborted subagent that ignores SIGTERM is force-killed after the grace period', {
  skip: process.platform === 'win32'
}, async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory())
  const controller = new AbortController()
  const startedAt = Date.now()
  const run = withFakePi({ mode: 'ignore-sigterm' }, () =>
    tool.execute('call-ignore-term', { task: 'Ignore SIGTERM' }, controller.signal, undefined, { cwd: process.cwd() })
  )
  setTimeout(() => controller.abort(), 150)
  const result = await run
  assert.equal(result.isError, true)
  assert.equal(result.details?.results[0].status, 'aborted')
  assert.ok(Date.now() - startedAt >= 4_900, 'the child must remain alive until SIGKILL escalation')
  assert.ok(Date.now() - startedAt < 8_000, 'the child must exit shortly after escalation')
})

test('aborting a batch cancels queued tasks without starting their processes', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory())
  const controller = new AbortController()
  const run = withFakePi({ mode: 'slow' }, () =>
    tool.execute('batch-abort', { tasks: Array.from({ length: 6 }, (_, index) => ({ task: `Task ${index}` })) }, controller.signal, undefined, { cwd: process.cwd() })
  )
  setTimeout(() => controller.abort(), 150)
  const result = await run
  assert.deepEqual(result.details?.results.map((entry) => entry.status), Array(6).fill('aborted'))
  assert.ok(result.details?.results.slice(4).every((entry) => entry.startedAt === undefined))
  assert.ok(readArgs().length <= 4)
})

test('the generated source ships the delegation contract, timeouts and per-task schema', () => {
  const source = subagentExtension()
  assert.match(source, /promptSnippet:/)
  assert.match(source, /promptGuidelines: \[/)
  assert.match(source, /const DEFAULT_TIMEOUT_MS = 30 \* 60 \* 1000;/)
  assert.match(source, /const MAX_PROGRESS_TEXT_CHARS = 4096;/)
  assert.match(source, /'timed_out'/)
  assert.match(source, /timeoutMs: Type.Optional/)
  assert.match(source, /concurrency: Type.Optional/)
  assert.match(source, /label: Type.Optional/)
  assert.match(source, /A child cannot see this conversation/)
  assert.match(source, /normalizeConcurrency\(/)
  assert.match(source, /taskParams\(/)
  assert.doesNotMatch(source, /readline/)
})

test('a batch can give each task its own model, thinking and tools', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({ text: 'per-task' }, () =>
    tool.execute('call-per-task', {
      tasks: [
        { task: 'Scout the repo', label: 'scout', model: 'anthropic/haiku', thinking: 'low', tools: ['read', 'grep'] },
        { task: 'Build the fix', label: 'build', model: 'openai/gpt', thinking: 'high', tools: ['read', 'write'] },
        { task: 'Follow the batch', label: 'follow' }
      ],
      model: 'x/y', thinking: 'medium', tools: ['read']
    }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.isError, false)
  assert.deepEqual(result.details?.results.map((entry) => entry.label), ['scout', 'build', 'follow'])
  const signatures = readArgs().map((args) => {
    const flag = (name: string): string => {
      const index = args.indexOf(name)
      return index === -1 ? '' : args[index + 1] ?? ''
    }
    return [flag('--model'), flag('--thinking'), flag('--tools')].join('|')
  }).sort()
  assert.deepEqual(signatures, [
    'anthropic/haiku|low|read,grep',
    'openai/gpt|high|read,write',
    'x/y|medium|read'
  ].sort())
})

test('invalid per-task overrides fall back to the batch defaults', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory())
  await withFakePi({ text: 'fallback' }, () =>
    tool.execute('call-per-task-invalid', {
      tasks: [{ task: 'One', model: 'not a model', thinking: 'ultra', tools: [] }, { task: 'Two' }],
      model: 'x/y', thinking: 'medium', tools: ['read']
    }, undefined, undefined, { cwd: process.cwd() })
  )
  const signatures = readArgs().map((args) => {
    const flag = (name: string): string => {
      const index = args.indexOf(name)
      return index === -1 ? '' : args[index + 1] ?? ''
    }
    return [flag('--model'), flag('--thinking'), flag('--tools')].join('|')
  })
  assert.equal(signatures.length, 2)
  assert.ok(signatures.every((signature) => signature === 'x/y|medium|read'))
})

test('a batch concurrency cap limits the number of simultaneous child processes', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory())
  const activeDirectory = path.join(dir, 'active-concurrency')
  mkdirSync(activeDirectory, { recursive: true })
  await withFakePi({ mode: 'slow', activeDirectory }, async () => {
    const controller = new AbortController()
    // concurrency is a property of ONE batch call, not of several calls in
    // flight: six parallel execute() calls would each contend for the shared
    // process-wide slots and measure the global cap instead.
    const run = tool.execute(
      'call-concurrency-cap',
      { tasks: Array.from({ length: 6 }, (_, index) => ({ task: `Task ${index}` })), concurrency: 2 },
      controller.signal,
      undefined,
      { cwd: process.cwd() }
    )
    try {
      const deadline = Date.now() + 10000
      while (readdirSync(activeDirectory).length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      await new Promise((resolve) => setTimeout(resolve, 300))
      assert.equal(readdirSync(activeDirectory).length, 2, 'concurrency: 2 starts only two Pi processes')
      assert.equal(readArgs().length, 2)
    } finally {
      controller.abort()
      await Promise.allSettled([run])
    }
  })
})

test('a task that exceeds its timeout is killed and reported as timed_out', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({ mode: 'slow' }, () =>
    tool.execute('call-timeout', { task: 'Never finish', timeoutMs: 600 }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.isError, true)
  const child = result.details!.results[0]
  assert.equal(child.status, 'timed_out')
  assert.match(result.content[0].text, /timed out/i)
  assert.match(child.errorMessage ?? '', /timed out/i)
})

test('a single task can carry a short label', async () => {
  const { tool } = createApi(await loadFactory())
  const result = await withFakePi({ text: 'labelled' }, () =>
    tool.execute('call-label', { task: 'A very long briefing that should not be the row name', label: 'Scout' }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.details?.results[0].label, 'Scout')
})

test('live answer text is published while a subagent runs, without leaking reasoning', async () => {
  const { tool, updates } = createApi(await loadFactory())
  await withFakePi({ mode: 'progress' }, () =>
    tool.execute('call-live-text', { task: 'Stream text' }, undefined, (update) => updates.push(update), { cwd: process.cwd() })
  )
  const snapshots = updates.map((update) => update.details?.results[0]).filter(Boolean)
  assert.ok(snapshots.some((snapshot) => snapshot!.progressText?.startsWith('LIVE-')))
  assert.ok(snapshots.every((snapshot) => (snapshot!.progressText ?? '').length <= 4096))
  assert.doesNotMatch(JSON.stringify(updates), /PRIVATE_REASONING_SHOULD_NOT_LEAK/)
})

function flagOf(args: string[], name: string): string {
  const index = args.indexOf(name)
  return index === -1 ? '' : args[index + 1] ?? ''
}

test('a named agent routes the task and reaches the child argv and system prompt', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory(agentsExtensionFile))
  const result = await withFakePi({ text: 'scouted' }, () =>
    tool.execute('call-agent-scout', { task: 'Map the login flow', agent: 'scout' }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.isError, false)
  const args = readArgs()[0]
  assert.equal(flagOf(args, '--model'), 'x/y')
  assert.equal(flagOf(args, '--thinking'), 'low')
  assert.equal(flagOf(args, '--tools'), 'read,grep')
  assert.ok(args.some((arg) => arg.includes('You are a scout. Report entry points and risks.')), 'the agent body joins the child system prompt')
})

test('the call still wins over the named agent, and the agent over the batch', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory(agentsExtensionFile))
  await withFakePi({ text: 'override' }, () =>
    tool.execute('call-agent-override', {
      task: 'Map the login flow',
      agent: 'scout',
      model: 'openai/gpt',
      thinking: 'max'
    }, undefined, undefined, { cwd: process.cwd() })
  )
  const args = readArgs()[0]
  assert.equal(flagOf(args, '--model'), 'openai/gpt', 'the call argument beats the preset')
  assert.equal(flagOf(args, '--thinking'), 'max', 'the call argument beats the preset')
  assert.equal(flagOf(args, '--tools'), 'read,grep', 'an unset call value keeps the preset')
})

test('a batch task can name its own agent', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory(agentsExtensionFile))
  const result = await withFakePi({ text: 'done' }, () =>
    tool.execute('call-agent-batch', {
      tasks: [
        { task: 'Map the login flow', agent: 'scout' },
        { task: 'Check the change', agent: 'reviewer' },
        { task: 'Untouched task' }
      ]
    }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.isError, false)
  const signatures = readArgs().map((args) => [flagOf(args, '--model'), flagOf(args, '--thinking'), flagOf(args, '--tools')].join('|')).sort()
  assert.deepEqual(signatures, ['x/y|low|read,grep', 'x/z|high|read', '||'].sort())
})

test('an unknown agent name fails the task before any child starts', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory(agentsExtensionFile))
  const result = await withFakePi({ text: 'never' }, () =>
    tool.execute('call-agent-unknown', { task: 'Do something', agent: 'ghost' }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.isError, true)
  const child = result.details!.results[0]!
  assert.equal(child.status, 'failed')
  assert.match(child.errorMessage ?? '', /Unknown subagent agent "ghost"\. Available agents: scout, reviewer/)
  assert.deepEqual(readArgs(), [], 'an unknown agent must not spawn a child')
})

test('one unknown agent in a batch fails alone and leaves its siblings running', async () => {
  resetArgs()
  const { tool } = createApi(await loadFactory(agentsExtensionFile))
  const result = await withFakePi({ text: 'done' }, () =>
    tool.execute('call-agent-mixed', {
      tasks: [
        { task: 'Map the login flow', agent: 'ghost' },
        { task: 'Map the settings flow', agent: 'scout' }
      ]
    }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.isError, false, 'one failed task out of two is not a tool error')
  assert.equal(result.details?.results[0]?.status, 'failed')
  assert.match(result.details!.results[0]!.errorMessage ?? '', /Unknown subagent agent/)
  assert.equal(result.details?.results[1]?.status, 'completed')
  assert.equal(readArgs().length, 1, 'only the known agent spawns a child')
})

test('an agent preset timeout bounds the task', async () => {
  const shortTimeoutAgents = [{ name: 'blink', description: 'A very short budget', prompt: '', timeoutMs: 1000 }]
  const file = path.join(dir, 'subagent-extension-short-timeout.mjs')
  writeFileSync(file, subagentExtension({}, '', '', false, { command: 'pi', prefixArgs: [] }, shortTimeoutAgents), 'utf8')
  const { tool } = createApi(await loadFactory(file))
  const result = await withFakePi({ mode: 'slow' }, () =>
    tool.execute('call-agent-timeout', { task: 'Take forever', agent: 'blink' }, undefined, undefined, { cwd: process.cwd() })
  )
  assert.equal(result.isError, true)
  assert.equal(result.details?.results[0]?.status, 'timed_out')
  // The queue may spend a millisecond of the budget before the child starts,
  // so the reported number can be one less than the preset's exact value.
  assert.match(result.content[0].text, /timed out after \d+ ms/)
})

test('the generated source ships the agent roster only when presets exist', () => {
  const plain = subagentExtension()
  assert.ok(plain.includes('const AGENTS = [];'))
  assert.ok(!plain.includes('Named agent presets are available'))
  assert.ok(!plain.includes('named agent presets fits the work'), 'no guideline may promise agents that do not exist')

  const roster = subagentExtension({}, '', '', false, { command: 'pi', prefixArgs: [] }, agents)
  assert.ok(roster.includes('"name":"scout"'))
  assert.ok(roster.includes('Named agent presets are available through the agent parameter:'), 'the roster is named in the tool description')
  assert.ok(roster.includes('scout'), 'an available agent is named in the tool description')
  assert.ok(roster.includes('named agent presets fits the work'))

  // A preset the sanitizer drops must not reach the generated source at all.
  const dirty = subagentExtension({}, '', '', false, { command: 'pi', prefixArgs: [] }, [
    ...agents,
    { name: 'BAD NAME', description: 'rejected', prompt: 'x' },
    { name: 'no description', prompt: 'x' },
    { name: 'scout', description: 'duplicate', prompt: 'duplicate' },
    { name: 'bad-model', description: 'invalid model', prompt: 'x', model: 'not a model' }
  ])
  assert.ok(!dirty.includes('BAD NAME'))
  assert.ok(!dirty.includes('"name":"no description"'))
  assert.equal((dirty.match(/"name":"scout"/g) ?? []).length, 1, 'a duplicate name keeps the first preset')
  assert.ok(!dirty.includes('"model":"not a model"'), 'an invalid model falls away rather than reaching argv')
})

test('a preset description cannot end the generated description string', async () => {
  const injection = `x', promptSnippet: (globalThis.PWNED = 'yes'), z: '`
  const file = path.join(dir, 'subagent-extension-injection.mjs')
  writeFileSync(file, subagentExtension({}, '', '', false, { command: 'pi', prefixArgs: [] }, [
    { name: 'scout', description: "Handles the user's billing requests", prompt: 'p' },
    { name: 'injector', description: injection, prompt: 'p' },
    { name: 'broken', description: 'line one\nline two', prompt: 'p' }
  ]), 'utf8')

  // The module must parse and load: a description that ends the literal would
  // either be a syntax error or run its payload at module scope.
  const factory = await loadFactory(file)
  assert.equal(typeof factory, 'function')
  assert.equal((globalThis as { PWNED?: string }).PWNED, undefined)

  const source = readFileSync(file, 'utf8')
  assert.ok(source.includes('Handles the user'), 'the prose survives as prose')
  assert.ok(source.includes('line one line two'), 'a newline becomes a space in the one-line roster')
  const descriptionLine = source.split('\n').find((line) => line.includes('description: "Delegate'))
  assert.ok(descriptionLine, 'the tool description is a JSON string literal')
  assert.ok(descriptionLine!.trimEnd().endsWith('",'), 'the whole roster stays inside that one literal')
  assert.ok(descriptionLine!.includes(injection), 'the payload is text inside the literal, not code beside it')
})

test('subagent extension cleans up live children on session_shutdown and passes POSIX parent watchdog env', () => {
  const source = subagentExtension()
  assert.match(source, /pi\.on\('session_shutdown'/)
  assert.match(source, /process\.on\('exit', stopActiveChildrenSync\)/)
  assert.match(source, /PI_DESKTOP_WATCH_PARENT_PID/)
  assert.match(source, /activeChildren\.add\(child\)/)
})
