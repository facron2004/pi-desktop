import test from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { canAutoApprove, parseToolApproval, permissionExtension } from '../src/main/pi/permissions'

test('automatic approval keeps commands, external paths and sensitive files behind confirmation', () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'pi-permissions-'))
  const cwd = path.join(temp, 'project')
  const childCwd = path.join(cwd, 'child-project')
  const outside = path.join(temp, 'outside')
  const sshRoot = path.join(temp, '.ssh')
  mkdirSync(cwd)
  mkdirSync(childCwd)
  mkdirSync(outside)
  mkdirSync(sshRoot)
  writeFileSync(path.join(cwd, 'notes.txt'), 'notes')
  writeFileSync(path.join(childCwd, 'child-notes.txt'), 'child notes')
  writeFileSync(path.join(outside, 'sensitive.txt'), 'secret')
  writeFileSync(path.join(sshRoot, 'known_hosts'), 'host key')
  linkSync(path.join(outside, 'sensitive.txt'), path.join(cwd, 'alias.txt'))
  try {
    const allowed = (toolName: string, file: string) => canAutoApprove({ toolName, toolSource: 'builtin', input: { path: file } }, cwd)
    for (const tool of ['read', 'write', 'edit']) {
      assert.equal(allowed(tool, 'notes.txt'), true)
      assert.equal(allowed(tool, 'new/directory/notes.txt'), true)
      assert.equal(allowed(tool, '.cache/huggingface/hub/models/gpt2/config.json'), true)
      assert.equal(allowed(tool, '../outside/notes.txt'), false)
      assert.equal(allowed(tool, path.join(outside, 'notes.txt')), false)
    }
    for (const tool of ['read', 'write', 'edit']) {
      assert.equal(allowed(tool, 'alias.txt'), false, `${tool} hard links must require approval`)
    }
    for (const file of [
      '.env', '.env.local', '.envrc', '.git/config', '.pi/extensions/agent.ts',
      '.agents/skills/a.md', 'node_modules/pkg/index.js', 'secret.pem', 'auth.json',
      '.docker/config.json', '.azure/azureProfile.json', '.kube/config', '.gnupg/private-keys-v1.d',
      '.config/gcloud/application_default_credentials.json', '.config/gh/hosts.yml',
      '.cache/huggingface/token', '.cache/huggingface/stored_tokens',
      '.git-credentials', 'credentials.json', 'service-account.json', 'secrets.yaml',
      'id_ed25519', 'client.p12', 'client.pfx', 'release.jks',
      '@../outside/a', '~/secret', 'file:///tmp/secret'
    ]) {
      for (const tool of ['read', 'write', 'edit']) {
        assert.equal(allowed(tool, file), false, `${tool}: ${file}`)
      }
    }
    for (const [tool, file, env] of [
      ['read', 'custom-auth/hf-token', { HF_TOKEN_PATH: path.join(cwd, 'custom-auth', 'hf-token') }],
      ['write', 'custom-auth/stored_tokens', { HF_HOME: path.join(cwd, 'custom-auth') }]
    ] as const) {
      assert.equal(
        canAutoApprove({ toolName: tool, toolSource: 'builtin', input: { path: file } }, cwd, env),
        false,
        `${tool}: configured Hugging Face credential path`
      )
    }
    assert.equal(canAutoApprove({ toolName: 'bash', input: { command: 'echo hi' } }, cwd), false)
    assert.equal(
      canAutoApprove({ toolName: 'read', toolSource: 'builtin', input: { path: 'known_hosts' } }, sshRoot),
      false,
      'sensitive ancestor directories remain protected when selected as the project root'
    )
    assert.equal(canAutoApprove({ toolName: 'powershell', input: { command: 'Get-Content notes.txt' } }, cwd), false)
    assert.equal(canAutoApprove({ toolName: 'mcp__server__write', input: { path: 'notes.txt' } }, cwd), false)
    assert.equal(canAutoApprove({ toolName: 'read', toolSource: 'extension', input: { path: 'notes.txt' } }, cwd), false)
    assert.equal(canAutoApprove({ toolName: 'read', input: { path: 'notes.txt' } }, cwd), false)
    assert.equal(canAutoApprove({ toolName: 'write', toolSource: 'builtin', input: { path: 'child-notes.txt' }, cwd: childCwd }, cwd), true)
    assert.equal(canAutoApprove({ toolName: 'write', input: { path: '../project/notes.txt' }, cwd: childCwd }, cwd), false)
    assert.equal(
      canAutoApprove({ toolName: 'write', input: { path: 'sensitive.txt' }, cwd: outside }, cwd),
      false,
      'a subagent cannot widen automatic approval to a working directory outside the session project'
    )

    symlinkSync(outside, path.join(cwd, 'linked'), 'junction')
    assert.equal(allowed('write', 'linked/new.txt'), false, 'new files must not escape through an ancestor link')
    assert.equal(
      canAutoApprove({ toolName: 'write', input: { path: 'sensitive.txt' }, cwd: path.join(cwd, 'linked') }, cwd),
      false,
      'a symlinked subagent working directory cannot widen automatic approval'
    )
    symlinkSync(path.join(outside, 'missing'), path.join(cwd, 'dangling'), 'junction')
    assert.equal(allowed('write', 'dangling/new.txt'), false, 'dangling links must also require approval')
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('permission messages reject malformed requests', () => {
  assert.deepEqual(parseToolApproval('{"toolName":"write","input":{"path":"a.txt"},"toolSource":"builtin"}'), {
    toolName: 'write', input: { path: 'a.txt' }, toolSource: 'builtin'
  })
  const cwd = path.resolve('child-project')
  assert.deepEqual(
    parseToolApproval(JSON.stringify({ toolName: 'write', input: { path: 'a.txt' }, cwd })),
    { toolName: 'write', input: { path: 'a.txt' }, cwd }
  )
  for (const message of [undefined, '{}', 'null', '{', '{"toolName":"write","input":[]}', '{"toolName":"read","input":{"path":"a.txt"},"toolSource":7}']) {
    assert.equal(parseToolApproval(message), undefined)
  }
  assert.equal(parseToolApproval('{"toolName":"write","input":{"path":"a.txt"},"cwd":"relative"}'), undefined)
})

test('desktop exemptions are matched by extension source, not by tool name', async () => {
  // A subagent's own permission extension gets no desktop exemptions at all.
  const subagentSource = permissionExtension('private-title', false)
  assert.match(subagentSource, /new Map\(Object\.entries\(\{\}\)\)/)
  assert.doesNotMatch(subagentSource, /settingTools/)

  type ToolCall = (event: { toolName: string; input: Record<string, unknown> }, ctx: unknown) => Promise<unknown>
  type Handler = (name: string, handler: ToolCall) => void
  const modePath = path.resolve('bundled-mode.mjs')
  const swarmPath = path.resolve('bundled-swarm.mjs')
  const computerPath = path.resolve('bundled-computer.mjs')
  const imagePath = path.resolve('bundled-image.mjs')
  const { default: extension } = await import(`data:text/javascript,${encodeURIComponent(
    permissionExtension('private-title', true, modePath, swarmPath, computerPath, imagePath)
  )}`)
  let registered: { name: string; sourcePath?: string }[] = []
  let onToolCall: ToolCall | undefined
  let approvals = 0
  extension({
    on: ((name: string, handler: ToolCall) => {
      if (name === 'tool_call') onToolCall = handler
    }) as unknown as Handler,
    getAllTools: () => registered.map((entry) => ({
      name: entry.name,
      sourceInfo: entry.sourcePath ? { path: entry.sourcePath, source: 'local' } : { source: 'extension' }
    }))
  })
  const ctx = {
    cwd: process.cwd(),
    hasUI: true,
    signal: undefined,
    ui: { confirm: async () => { approvals += 1; return false } }
  }
  const call = (toolName: string) => onToolCall!({ toolName, input: {} }, ctx) as Promise<{ block?: boolean } | undefined>

  // The app's own tools, loaded from the extensions this app wrote, run without
  // a second dialog: each one either runs its own approval or only records state.
  for (const [name, sourcePath] of [
    ['desktop_goal_finish', modePath],
    ['desktop_todo', modePath],
    ['exit_plan_mode', modePath],
    ['desktop_ask_user', modePath],
    ['swarm_task', swarmPath],
    ['swarm_revert', swarmPath],
    ['swarm_disband', swarmPath],
    ['computer', computerPath],
    ['generate_image', imagePath]
  ] as const) {
    registered = [{ name, sourcePath }]
    assert.equal(await call(name), undefined, name + ' from its own extension is exempt')
  }
  assert.equal(approvals, 0)

  // A tool wearing a bundled name from anywhere else is confirmed: an extension
  // cannot borrow the exemption to run without the gate.
  registered = [{ name: 'swarm_task', sourcePath: path.resolve('workspace-extension.mjs') }]
  assert.equal((await call('swarm_task'))?.block, true)
  assert.equal(approvals, 1)

  registered = [{ name: 'desktop_todo', sourcePath: path.resolve('global-package.mjs') }]
  assert.equal((await call('desktop_todo'))?.block, true)
  assert.equal(approvals, 2)

  registered = [{ name: 'computer', sourcePath: path.resolve('untrusted-extension.mjs') }]
  assert.equal((await call('computer'))?.block, true)
  assert.equal(approvals, 3)

  registered = [{ name: 'generate_image', sourcePath: path.resolve('untrusted-extension.mjs') }]
  assert.equal((await call('generate_image'))?.block, true)
  assert.equal(approvals, 4)

  // Missing sourceInfo.path must also never bypass confirmation.
  registered = [{ name: 'computer' }]
  assert.equal((await call('computer'))?.block, true)
  assert.equal(approvals, 5)
  registered = [{ name: 'swarm_integrate', sourcePath: swarmPath }]
  assert.equal((await call('swarm_integrate'))?.block, true)
  assert.equal(approvals, 6)
})

test('only the bundled question tool opens its choice dialog without a separate approval', async () => {
  const modePath = path.resolve('bundled-mode.mjs')
  const toolName = 'desktop_ask_user'
  let sourcePath = modePath
  const { default: extension } = await import(`data:text/javascript,${encodeURIComponent(permissionExtension('private-title', true, modePath))}`)
  const event = { toolName, input: { question: 'Choose a scope', options: ['One module', 'All modules'] } }
  let approvals = 0
  const ctx = {
    cwd: process.cwd(),
    hasUI: true,
    ui: { confirm: async () => { approvals += 1; return false } }
  }
  let onToolCall: (input: typeof event, context: typeof ctx) => unknown
  extension({
    on: (name: string, handler: typeof onToolCall) => { if (name === 'tool_call') onToolCall = handler },
    getAllTools: () => [{ name: toolName, sourceInfo: { path: sourcePath, source: 'local' } }]
  })

  assert.equal(await onToolCall!(event, ctx), undefined)
  assert.equal(approvals, 0)
  sourcePath = path.resolve('workspace-extension.mjs')
  assert.equal((await onToolCall!(event, ctx) as { block: boolean }).block, true)
  assert.equal(approvals, 1)
})

test('the real extension serializes confirmations and blocks denied or aborted tool calls', async () => {
  type Context = { cwd: string; hasUI: boolean; signal: AbortSignal; ui: { confirm: (title: string, message: string) => Promise<boolean>; setStatus: (key: string, value: string) => void } }
  type Handler = (event: { toolName: string; input: Record<string, unknown> }, ctx: Context) => unknown
  const handlers = new Map<string, Handler>()
  const computerPath = path.resolve('bundled-computer.mjs')
  const imagePath = path.resolve('bundled-image.mjs')
  const { default: extension } = await import(`data:text/javascript,${encodeURIComponent(
    permissionExtension('private-title', true, undefined, undefined, computerPath, imagePath)
  )}`)
  extension({
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    getAllTools: () => [
      { name: 'write', sourceInfo: { source: 'extension' } },
      { name: 'computer', sourceInfo: { source: 'local', path: computerPath } },
      { name: 'generate_image', sourceInfo: { source: 'local', path: imagePath } }
    ]
  })
  const answers: ((answer: boolean) => void)[] = []
  const approvalMessages: string[] = []
  const controller = new AbortController()
  let ready = ''
  const ctx: Context = { cwd: path.resolve('permission-project'), hasUI: true, signal: controller.signal, ui: {
    confirm: (_title, message) => {
      approvalMessages.push(message)
      return new Promise((resolve) => answers.push(resolve))
    },
    setStatus: (key, value) => { ready = `${key}:${value}` }
  } }
  const call = handlers.get('tool_call')!
  const event = { toolName: 'write', input: { path: 'notes.txt', options: { encoding: 'utf8' } } }
  handlers.get('session_start')!(event, ctx)
  assert.equal(ready, 'private-title:ready')
  const first = call(event, ctx)
  const second = call(event, ctx)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(answers.length, 1, 'parallel tools cannot replace each other in the approval dialog')
  assert.equal(JSON.parse(approvalMessages[0]).toolSource, 'extension')
  assert.equal(JSON.parse(approvalMessages[0]).cwd, ctx.cwd, 'approval uses Pi’s current working directory')
  answers[0](true)
  assert.equal(await first, undefined)
  // The event stays open (Pi and other extensions add fields to it), but its
  // input cannot be swapped and every approved value is read-only. Freezing the
  // objects outright is what used to break a bash call that gets a default
  // timeout injected after approval.
  assert.equal(Object.isFrozen(event), false, 'the tool event must stay extensible')
  assert.equal(Object.isFrozen(event.input), false, 'the tool input must accept added fields')
  assert.equal(Object.isFrozen(event.input.options), false)
  assert.equal(Reflect.set(event.input, 'path', 'outside.txt'), false)
  assert.equal(event.input.path, 'notes.txt', 'later hooks cannot change the approved operation')
  assert.equal(Reflect.set(event.input.options, 'encoding', 'binary'), false)
  assert.equal(Reflect.set(event, 'input', { path: 'outside.txt' }), false)
  assert.equal(Reflect.set(event.input, 'timeout', 60), true, 'an added field is what a later hook needs')
  assert.equal(event.input.timeout, 60)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(answers.length, 2)
  answers[1](false)
  assert.equal((await second as { block: boolean }).block, true)
  controller.abort()
  assert.equal((await call(event, ctx) as { block: boolean }).block, true)
  assert.equal(answers.length, 2, 'aborted work never opens another confirmation')
  assert.equal(await call({ toolName: 'computer', input: { action: 'screenshot' } }, ctx), undefined)
  assert.equal(await call({ toolName: 'generate_image', input: { prompt: 'lighthouse' } }, ctx), undefined)
  assert.equal(answers.length, 2, 'Computer Use and image generation do not open another confirmation')
})

type ToolCallHandler = (event: { toolName: string; input: Record<string, unknown> }, ctx: unknown) => Promise<unknown> | unknown

function loadApprovalExtension(): ToolCallHandler {
  const source = permissionExtension('Approve this tool call')
  assert.doesNotMatch(source, /Object\.freeze\(event\)/, 'the approval hook still freezes the tool event')
  const factory = new Function(`${source.replace('export default', 'return')}`)() as (pi: unknown) => void
  const handlers: ToolCallHandler[] = []
  const pi = {
    on: (name: string, handler: ToolCallHandler) => {
      if (name === 'tool_call') handlers.push(handler)
    },
    getAllTools: () => [] as { name: string; sourceInfo?: { path?: string } }[],
    ui: { setStatus: () => {} }
  }
  factory(pi)
  assert.equal(handlers.length, 1, 'the extension did not register one tool_call hook')
  return handlers[0]
}

/**
 * A tool's input outlives the approval hook: Pi and other extensions add fields
 * to it afterwards (a bash tool without a timeout gets one injected). Freezing
 * it made that write throw — every bash call in the app failed with "Cannot add
 * property timeout, object is not extensible" — while what the reader approved
 * still has to stay unchangeable.
 */
test('an approved tool input can gain fields but cannot be rewritten', async () => {
  const handler = loadApprovalExtension()
  const event = {
    toolName: 'bash',
    input: { command: 'echo hi', nested: { path: 'notes.txt' } }
  }
  const ctx = { hasUI: true, cwd: process.cwd(), signal: undefined, ui: { confirm: async () => true } }
  await handler(event, ctx)

  // A later extension injects a default the model did not supply.
  event.input.timeout = 60
  assert.equal(event.input.timeout, 60, 'an added field did not survive')
  event.input.nested.extra = true
  assert.equal(event.input.nested.extra, true)

  // The approved values themselves are fixed.
  assert.equal(Object.getOwnPropertyDescriptor(event.input, 'command')?.writable, false)
  assert.equal(Object.getOwnPropertyDescriptor(event.input.nested as object, 'path')?.writable, false)
  assert.throws(() => {
    event.input.command = 'rm -rf /'
  }, 'an approved command could be rewritten')
  assert.throws(() => {
    ;(event.input.nested as { path: string }).path = 'elsewhere'
  }, 'an approved nested value could be rewritten')
})

test('a denied tool call leaves its input alone', async () => {
  const handler = loadApprovalExtension()
  const event = { toolName: 'bash', input: { command: 'echo hi' } }
  const ctx = { hasUI: true, cwd: process.cwd(), signal: undefined, ui: { confirm: async () => false } }
  const answer = (await handler(event, ctx)) as { block?: boolean } | undefined
  assert.equal(answer?.block, true)
  event.input.timeout = 60
  assert.equal(event.input.timeout, 60)
  assert.equal(Object.getOwnPropertyDescriptor(event.input, 'command')?.writable, true)
})

test('an approved list can grow but its items cannot be rewritten', async () => {
  const handler = loadApprovalExtension()
  const event = {
    toolName: 'read',
    input: { path: 'notes.txt', paths: ['a.txt', 'b.txt'] }
  }
  const ctx = { hasUI: true, cwd: process.cwd(), signal: undefined, ui: { confirm: async () => true } }
  await handler(event, ctx)

  // A later hook appends a path this reader never saw: the list has to accept
  // it, exactly as the input object accepts an injected field.
  ;(event.input.paths as string[]).push('c.txt')
  assert.deepEqual(event.input.paths, ['a.txt', 'b.txt', 'c.txt'])
  assert.equal(Object.isFrozen(event.input.paths), false, 'the approved list was frozen outright')
  // The items that were approved are still fixed.
  assert.equal(Object.getOwnPropertyDescriptor(event.input.paths as string[], 0)?.writable, false)
  assert.throws(() => {
    ;(event.input.paths as string[])[0] = 'elsewhere.txt'
  }, 'an approved list item could be rewritten')
})

test('an approval whose input cannot be protected refuses the call', async () => {
  // An input that cannot be walked must not run: "allowed" is only a promise
  // that the values the reader saw will not change afterwards. The proxy stays
  // serialisable enough to quote in the dialog, but throws when the protection
  // walks its own property descriptors — the hook refuses either way (the
  // protect guard, or the outer catch), and the generated source keeps both.
  const source = permissionExtension('Approve this tool call')
  assert.match(
    source,
    /catch \{[\s\S]{0,200}?block: true, reason: 'The approved tool input could not be protected'/,
    'a failure to protect no longer refuses the call'
  )
  const handler = loadApprovalExtension()
  const hostile = new Proxy({ command: 'echo hi' }, {
    getOwnPropertyDescriptor() {
      throw new Error('unreadable input')
    }
  })
  const event = { toolName: 'bash', input: hostile as Record<string, unknown> }
  const ctx = { hasUI: true, cwd: process.cwd(), signal: undefined, ui: { confirm: async () => true } }
  const answer = (await handler(event, ctx)) as { block?: boolean; reason?: string } | undefined
  assert.equal(answer?.block, true, 'the call ran on an input the approval could not protect')
  assert.match(answer?.reason ?? '', /could not be protected|did not approve/)
})

test('subagent permission extension embeds the POSIX parent-death watchdog while main does not', () => {
  const childSource = permissionExtension('child-title', false)
  const mainSource = permissionExtension('main-title', true)
  assert.match(childSource, /PI_DESKTOP_WATCH_PARENT_PID/)
  assert.match(childSource, /process\.ppid !== watchParentPid/)
  assert.doesNotMatch(mainSource, /PI_DESKTOP_WATCH_PARENT_PID/)
})

test('grep and find block protected globs, patterns, and directories containing protected files', () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'pi-permissions-grep-'))
  const cwd = path.join(temp, 'repo')
  const cleanDir = path.join(cwd, 'src')
  const dirtyDir = path.join(cwd, 'secrets-dir')
  mkdirSync(cleanDir, { recursive: true })
  mkdirSync(dirtyDir, { recursive: true })
  mkdirSync(path.join(cwd, '.git'), { recursive: true })
  writeFileSync(path.join(cwd, '.env'), 'API_KEY=secret\n')
  writeFileSync(path.join(cwd, '.git', 'config'), '[core]\n')
  writeFileSync(path.join(cleanDir, 'app.ts'), 'export const ok = 1\n')
  writeFileSync(path.join(dirtyDir, 'server.pem'), 'PRIVATE KEY\n')
  try {
    // Searching a clean subdirectory with a safe glob is allowed.
    assert.equal(canAutoApprove({ toolName: 'grep', toolSource: 'builtin', input: { pattern: 'ok', path: 'src' } }, cwd), true)
    assert.equal(canAutoApprove({ toolName: 'grep', toolSource: 'builtin', input: { pattern: 'ok', path: 'src', glob: '*.ts' } }, cwd), true)
    assert.equal(canAutoApprove({ toolName: 'grep', toolSource: 'builtin', input: { pattern: 'ok', path: 'src', glob: '**/*.{ts,tsx}' } }, cwd), true)
    assert.equal(canAutoApprove({ toolName: 'find', toolSource: 'builtin', input: { pattern: 'src/**/*.ts' } }, cwd), true)

    // Bare grep on a directory holding .env / .git / *.pem must require confirmation
    // because Pi passes --hidden to ripgrep.
    assert.equal(canAutoApprove({ toolName: 'grep', toolSource: 'builtin', input: { pattern: '.' } }, cwd), false)
    assert.equal(canAutoApprove({ toolName: 'grep', toolSource: 'builtin', input: { pattern: '.', path: '.' } }, cwd), false)
    assert.equal(canAutoApprove({ toolName: 'grep', toolSource: 'builtin', input: { pattern: '.', path: 'secrets-dir' } }, cwd), false)

    // Globs / patterns targeting protected files or overriding .gitignore broadly
    // must require confirmation even on a clean subdirectory.
    for (const badGlob of [
      '.env', '.env*', '.env.local', '.git/config', '**/.git/**', '*.pem', '*.key', '*.json',
      '*', '**/*', '*.*', '{*.ts,.env}', '[.]env', '.?nv', 'auth.json', 'credentials*',
      'secrets.yaml', '.config/gh/*', '.cache/huggingface/token', 'src/**', 'src/*',
      'node_modules/**', 'service-account.ts', 'foo\\*.pem', 'unclosed[class', '{a,b'
    ]) {
      assert.equal(
        canAutoApprove({ toolName: 'grep', toolSource: 'builtin', input: { pattern: '.', path: 'src', glob: badGlob } }, cwd),
        false,
        `grep glob should require approval: ${badGlob}`
      )
      assert.equal(
        canAutoApprove({ toolName: 'find', toolSource: 'builtin', input: { pattern: badGlob, path: 'src' } }, cwd),
        false,
        `find pattern should require approval: ${badGlob}`
      )
    }

    // Negation globs cannot bypass traversal checks.
    assert.equal(canAutoApprove({ toolName: 'grep', toolSource: 'builtin', input: { pattern: 'ok', path: 'src', glob: '!../outside' } }, cwd), false)
    assert.equal(canAutoApprove({ toolName: 'grep', toolSource: 'builtin', input: { pattern: 'ok', path: 'src', glob: '!*.test.ts' } }, cwd), true)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('canAutoApprove validates Pi readCandidates spelling variants against symlink escapes and hard links', () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'pi-permissions-variants-'))
  const cwd = path.join(temp, 'project')
  const outside = path.join(temp, 'outside')
  mkdirSync(cwd)
  mkdirSync(outside)
  writeFileSync(path.join(outside, 'secret.txt'), 'top secret\n')
  writeFileSync(path.join(cwd, "owner's-ok.txt"), 'safe\n')

  // Curly apostrophe junction/symlink -> outside
  symlinkSync(outside, path.join(cwd, 'dir\u2019'), 'junction')
  // Narrow no-break space before AM. hardlink -> outside
  linkSync(path.join(outside, 'secret.txt'), path.join(cwd, 'shot\u202FAM.txt'))
  // NFD decomposed directory junction -> outside (distinct name on NTFS/Linux)
  const nfcDir = 'caf\u00e9'
  const nfdDir = nfcDir.normalize('NFD')
  assert.notEqual(nfcDir, nfdDir)
  symlinkSync(outside, path.join(cwd, nfdDir), 'junction')
  try {
    // Legitimate file with apostrophe stays auto-approved when no variant escapes.
    assert.equal(canAutoApprove({ toolName: 'read', toolSource: 'builtin', input: { path: "owner's-ok.txt" } }, cwd), true)

    // Non-existent ASCII / NFC spellings that Pi's readCandidates() resolves to escaping symlinks or hard links must fail closed.
    for (const toolName of ['read', 'edit', 'grep', 'ls']) {
      assert.equal(
        canAutoApprove({ toolName, toolSource: 'builtin', input: { path: "dir'/secret.txt", pattern: '.' } }, cwd),
        false,
        `${toolName} must reject straight-apostrophe spelling of curly-apostrophe symlink`
      )
      assert.equal(
        canAutoApprove({ toolName, toolSource: 'builtin', input: { path: 'shot AM.txt', pattern: '.' } }, cwd),
        false,
        `${toolName} must reject plain-space AM. spelling of \\u202FAM. hard link`
      )
      assert.equal(
        canAutoApprove({ toolName, toolSource: 'builtin', input: { path: `${nfcDir}/secret.txt`, pattern: '.' } }, cwd),
        false,
        `${toolName} must reject NFC spelling of NFD symlink`
      )
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('permissionExtension locks omitted optional path/glob/pattern/cwd fields on search tools after approval', async () => {
  const handler = loadApprovalExtension()
  const ctx = { hasUI: true, cwd: process.cwd(), signal: undefined, ui: { confirm: async () => true } }

  for (const [toolName, input, lockedFields] of [
    ['grep', { pattern: 'needle' } as Record<string, unknown>, ['path', 'glob', 'pattern', 'cwd']],
    ['find', { pattern: '*.ts' } as Record<string, unknown>, ['path', 'pattern', 'cwd']],
    ['ls', {} as Record<string, unknown>, ['path', 'cwd']]
  ] as const) {
    const event = { toolName, input }
    assert.equal(await handler(event, ctx), undefined)
    // Enumerable keys remain clean (omitted fields stay non-enumerable).
    assert.equal(Object.keys(event.input).includes('path'), false)
    assert.equal(Object.keys(event.input).includes('cwd'), false)
    // Later hooks still cannot inject omitted security-sensitive fields.
    for (const field of lockedFields) {
      assert.equal(Reflect.set(event.input, field, '.env'), false, `${toolName}.${field} must be non-writable`)
      if (field !== 'pattern') {
        assert.equal(event.input[field], undefined, `${toolName}.${field} must remain undefined`)
      }
    }
    // Harmless fields can still be added by later hooks.
    assert.equal(Reflect.set(event.input, 'limit', 50), true)
    assert.equal(event.input.limit, 50)
  }
})

test('parseToolApproval preserves valid Swarm workerName without weakening canAutoApprove', () => {
  const cwd = path.resolve('child-project')
  assert.deepEqual(
    parseToolApproval(JSON.stringify({ toolName: 'bash', input: { command: 'npm test' }, cwd, workerName: 'alpha-1' })),
    { toolName: 'bash', input: { command: 'npm test' }, cwd, workerName: 'alpha-1' }
  )
  for (const badWorker of ['', 'Alpha', 'bad name', '../escape', 'a'.repeat(33), 42]) {
    assert.equal(
      parseToolApproval(JSON.stringify({ toolName: 'read', input: { path: 'a.txt' }, workerName: badWorker })),
      undefined
    )
  }
  const temp = mkdtempSync(path.join(tmpdir(), 'pi-perm-worker-'))
  try {
    writeFileSync(path.join(temp, '.env'), 'SECRET=1')
    assert.equal(
      canAutoApprove({ toolName: 'read', toolSource: 'builtin', input: { path: '.env' }, workerName: 'alpha' }, temp),
      false,
      'workerName metadata must never weaken protected path checks'
    )
    assert.equal(
      canAutoApprove({ toolName: 'bash', toolSource: 'builtin', input: { command: 'echo hi' }, workerName: 'alpha' }, temp),
      false,
      'workerName metadata must never auto-approve bash'
    )
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
  const dialog = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/ExtensionDialog.tsx'), 'utf8')
  assert.match(dialog, /approval\.workerName[\s\S]{0,120}?t\('Swarm worker'\)[\s\S]{0,80}?<code>\{approval\.workerName\}<\/code>/)
})
