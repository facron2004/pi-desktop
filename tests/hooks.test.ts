import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import {
  HOOK_TIMEOUT_DEFAULT_MS,
  MAX_HOOKS,
  normalizeHookRules,
  type HookRule
} from '../src/shared/hooks'
import { readHooksFile, writeHooksFile } from '../src/main/hooks'
import { hooksExtension } from '../src/main/pi/hooks'
import { buildRpcArgs } from '../src/main/pi/rpc-args'
import { translate } from '../src/renderer/src/lib/i18n'
import { SETTINGS_PAGE_IDS, SETTINGS_PAGE_LABELS } from '../src/renderer/src/lib/settings-pages'
import { SETTINGS_SEARCH_ENTRIES } from '../src/renderer/src/lib/settings-search'

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

function rule(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 'hook-1',
    event: 'agent_settled',
    tool: '',
    command: 'echo done',
    timeoutMs: 5000,
    enabled: true,
    ...overrides
  }
}

test('a hook rule is cleaned and defaulted', () => {
  const [cleaned] = normalizeHookRules([rule()])
  assert.deepEqual(cleaned, {
    id: 'hook-1',
    event: 'agent_settled',
    tool: '',
    command: 'echo done',
    timeoutMs: 5000,
    enabled: true
  })

  const [defaulted] = normalizeHookRules([rule({ timeoutMs: undefined, enabled: undefined })])
  assert.equal(defaulted.timeoutMs, HOOK_TIMEOUT_DEFAULT_MS)
  assert.equal(defaulted.enabled, true)

  // A tool filter only belongs to the two tool events.
  const [notTool] = normalizeHookRules([rule({ tool: 'bash' })])
  assert.equal(notTool.tool, '')
  const [tool] = normalizeHookRules([rule({ event: 'tool_call', tool: ' bash ' })])
  assert.equal(tool.tool, 'bash')
})

test('malformed hook rules are refused with a readable reason', () => {
  assert.throws(() => normalizeHookRules('nope'), /hooks list must be an array/)
  assert.throws(() => normalizeHookRules([rule({ event: 'not-an-event' })]), /Unknown hook event/)
  assert.throws(() => normalizeHookRules([rule({ command: '   ' })]), /command is required/)
  assert.throws(() => normalizeHookRules([rule({ command: 'x'.repeat(2001) })]), /command is too long/)
  assert.throws(() => normalizeHookRules([rule({ timeoutMs: 500 })]), /timeout must be between 1 and 60/)
  assert.throws(() => normalizeHookRules([rule({ timeoutMs: 61000 })]), /timeout must be between 1 and 60/)
  assert.throws(() => normalizeHookRules([rule({ tool: 'bad tool' })]), /Invalid hook tool/)
  assert.throws(
    () => normalizeHookRules(Array.from({ length: MAX_HOOKS + 1 }, (_, index) => rule({ id: `h-${index}` }))),
    /too many hooks/
  )
})

test('duplicate ids are minted a new one, so a row always has an identity', () => {
  const cleaned = normalizeHookRules([rule(), rule({ command: 'echo second' })])
  assert.equal(cleaned.length, 2)
  assert.notEqual(cleaned[0].id, cleaned[1].id)
})

test('the hooks file round-trips, and an unreadable one is reported', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pi-hooks-'))
  const file = path.join(dir, 'hooks.json')
  try {
    assert.deepEqual(await readHooksFile(file), { hooks: [] })

    const saved = await writeHooksFile(file, [rule()])
    assert.equal(saved.length, 1)
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { version: number; hooks: HookRule[] }
    assert.equal(stored.version, 1)
    assert.equal(stored.hooks[0].id, 'hook-1')
    assert.deepEqual(await readHooksFile(file), { hooks: saved })

    // A bare array is accepted, because the file is small enough to hand-edit.
    writeFileSync(file, JSON.stringify([rule({ id: 'bare', command: 'echo bare' })]))
    const bare = await readHooksFile(file)
    assert.equal(bare.hooks[0].id, 'bare')

    writeFileSync(file, '{ not json')
    const broken = await readHooksFile(file)
    assert.equal(broken.hooks.length, 0)
    assert.equal(broken.error, 'The hooks file is not valid JSON.')
    assert.equal(translate(broken.error!, 'zh-CN') !== broken.error, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the generated extension observes events and never blocks or writes stdout', () => {
  const source = hooksExtension()
  for (const event of ['session_start', 'agent_start', 'turn_start', 'tool_call', 'tool_result', 'turn_end', 'agent_settled', 'session_shutdown']) {
    assert.match(source, new RegExp(`['"]${event}['"]`), `${event} is not registered`)
  }
  assert.match(source, /PI_DESKTOP_HOOKS_FILE/)
  assert.match(source, /export default function registerHooks\(pi\)/)
  assert.match(source, /spawn\(rule\.command,/)
  assert.match(source, /shell: true/)
  assert.match(source, /taskkill/)
  assert.match(source, /stdin\.end/)
  assert.doesNotMatch(source, /console\.log\(/, 'the extension writes to Pi stdout')
})

test('the generated extension runs a matching rule and skips a filtered tool', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pi-hooks-run-'))
  const hooksFile = path.join(dir, 'hooks.json')
  const extensionFile = path.join(dir, 'hooks.mjs')
  const bashFile = path.join(dir, 'bash-ran.txt')
  const editFile = path.join(dir, 'edit-ran.txt')
  const settledFile = path.join(dir, 'settled-ran.txt')
  const previous = process.env.PI_DESKTOP_HOOKS_FILE
  try {
    writeFileSync(
      hooksFile,
      JSON.stringify({
        version: 1,
        hooks: [
          { id: 'bash', event: 'tool_call', tool: 'bash', command: `echo bash > "${bashFile}"`, timeoutMs: 5000, enabled: true },
          { id: 'edit', event: 'tool_call', tool: 'edit', command: `echo edit > "${editFile}"`, timeoutMs: 5000, enabled: true },
          { id: 'settled', event: 'agent_settled', tool: '', command: `echo settled > "${settledFile}"`, timeoutMs: 5000, enabled: true }
        ]
      })
    )
    writeFileSync(extensionFile, hooksExtension())
    process.env.PI_DESKTOP_HOOKS_FILE = hooksFile

    const handlers = new Map<string, (data: unknown) => void>()
    const module = (await import(`${pathToFileURL(extensionFile).href}?v=${Date.now()}`)) as {
      default: (pi: { on: (event: string, handler: (data: unknown) => void) => void }) => void
    }
    module.default({ on: (event, handler) => handlers.set(event, handler) })

    // A tool no rule names starts nothing.
    handlers.get('tool_call')?.({ toolName: 'read', toolCallId: 't0' })
    await new Promise((resolve) => setTimeout(resolve, 250))
    assert.equal(existsSync(bashFile), false, 'the bash rule ran for read')
    assert.equal(existsSync(editFile), false, 'the edit rule ran for read')

    handlers.get('tool_call')?.({ toolName: 'bash', toolCallId: 't1', input: { command: 'ls' } })
    handlers.get('agent_settled')?.({})
    const until = async (predicate: () => boolean) => {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if (predicate()) return true
        await new Promise((resolve) => setTimeout(resolve, 40))
      }
      return false
    }
    assert.equal(await until(() => existsSync(bashFile)), true, 'the bash hook did not run')
    assert.equal(await until(() => existsSync(settledFile)), true, 'the agent_settled hook did not run')
    // The edit rule was never named; it must not have started either.
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(existsSync(editFile), false, 'a hook ran for a tool it does not match')
  } finally {
    if (previous === undefined) delete process.env.PI_DESKTOP_HOOKS_FILE
    else process.env.PI_DESKTOP_HOOKS_FILE = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the hooks extension is launched with every Pi process', () => {
  const args = buildRpcArgs(
    { cwd: 'C:/project' },
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    'swarm.mjs',
    { sideChatFile: 'side-chat.mjs' },
    'hooks.mjs'
  )
  assert.equal(args.includes('hooks.mjs'), true)
  assert.match(read('src/main/pi/runtime.ts'), /PI_DESKTOP_HOOKS_FILE/)
  assert.match(read('src/main/pi/runtime.ts'), /hooks: hooksExtension\(\)/)
})

test('the page, the bridge and the settings menu are wired', () => {
  assert.ok(SETTINGS_PAGE_IDS.includes('hooks'))
  assert.equal(SETTINGS_PAGE_LABELS.hooks, 'Hooks')
  assert.notEqual(translate('Hooks', 'zh-CN'), 'Hooks')

  const screen = read('src/renderer/src/components/SettingsScreen.tsx')
  assert.match(screen, /const HooksSettings = lazyDoor\(/)
  assert.match(screen, /pages: \['plugins', 'skills', 'mcp', 'hooks'\]/)
  assert.match(screen, /\{page === 'hooks' \? <HooksSettings \/> : null\}/)

  const page = read('src/renderer/src/components/settings/HooksSettings.tsx')
  assert.match(page, /window\.pi\.hooks\.read\(\)/)
  assert.match(page, /window\.pi\.hooks\.save\(next\)/)
  assert.match(page, /t\('Add hook'\)/)
  assert.match(page, /PI_HOOK_EVENT/)
  assert.match(page, /<ConfirmDialog/)
  assert.match(page, /confirmLabel=\{saving \? 'Removing…' : 'Remove'\}/)
  assert.match(page, /togglingId === rule\.id[\s\S]{0,160}?t\('Updating…'\)/)
  assert.match(page, /resetting \? t\('Resetting…'\) : t\('Reset'\)/)
  assert.match(page, /confirmBusy=\{saving\}/)
  assert.doesNotMatch(page, /setRemoveTarget\(null\)\s*if \(!target\)/, 'the question must not close before the file write')
  // The empty page is designed, not a dashed hole: a mark, a title, the event
  // names and its own action.
  assert.match(page, /className="hooks-empty"/)
  assert.match(page, /hooks-empty__events/)
  assert.match(page, /t\('Add your first hook'\)/)

  const preload = read('src/preload/index.ts')
  assert.match(preload, /hooks: \{/)
  assert.match(preload, /ipcRenderer\.invoke\('hooks:read'\)/)
  assert.match(preload, /ipcRenderer\.invoke\('hooks:save', hooks\)/)
  const ipc = read('src/main/ipc.ts')
  assert.match(ipc, /ipcMain\.handle\('hooks:read'/)
  assert.match(ipc, /ipcMain\.handle\('hooks:save'/)

  const rows = SETTINGS_SEARCH_ENTRIES.filter((entry) => entry.page === 'hooks')
  assert.ok(rows.length >= 2, `the hooks page has ${rows.length} search rows`)
  for (const row of rows) {
    assert.notEqual(translate(row.label, 'zh-CN'), row.label, `${row.label} has no Chinese reading`)
  }
})

test('every hook event label has a Chinese reading', () => {
  for (const label of [
    'Session start',
    'Agent start',
    'Turn start',
    'Before a tool call',
    'After a tool result',
    'Turn end',
    'Agent settled',
    'Session shutdown'
  ]) {
    assert.notEqual(translate(label, 'zh-CN'), label, `${label} has no Chinese reading`)
  }
})

test('every hook validation message has a Chinese reading', () => {
  for (const message of [
    'The hooks file is not valid JSON.',
    'The hooks list must be an array.',
    'There are too many hooks.',
    'A hook must be an object.',
    'Unknown hook event.',
    'A hook command is required.',
    'A hook command is too long.',
    'A hook command cannot contain a null character.',
    'A hook tool filter is too long.',
    'Invalid hook tool filter.',
    'A hook timeout must be between 1 and 60 seconds.'
  ]) {
    assert.notEqual(translate(message, 'zh-CN'), message, `${message} has no Chinese reading`)
  }
})

test('the hooks file is the file the runtime tells the extension about', () => {
  // The path is built from userData in both places; the shared filename keeps
  // the page's file and the extension's file from drifting apart.
  assert.match(read('src/main/hooks.ts'), /HOOKS_FILE_NAME/)
  assert.match(read('src/main/pi/runtime.ts'), /path\.join\(userData, HOOKS_FILE_NAME\)/)
  assert.equal(existsSync(path.resolve(process.cwd(), 'src/shared/hooks.ts')), true)
})

test('tool_result hooks serialize text from Pi content blocks and guard taskkill spawn errors', async () => {
  const source = hooksExtension()
  assert.match(source, /taskkill\.exe/)
  assert.match(source, /killer\.on\('error'/)

  const dir = mkdtempSync(path.join(os.tmpdir(), 'pi-hooks-result-'))
  const hooksFile = path.join(dir, 'hooks.json')
  const extensionFile = path.join(dir, 'hooks.mjs')
  const outputFile = path.join(dir, 'payload.json')
  const captureScript = path.join(dir, 'capture.mjs')
  const previous = process.env.PI_DESKTOP_HOOKS_FILE
  try {
    writeFileSync(
      captureScript,
      `import { writeFileSync } from 'node:fs';\nconst chunks = [];\nprocess.stdin.on('data', (chunk) => chunks.push(chunk));\nprocess.stdin.on('end', () => writeFileSync(${JSON.stringify(outputFile)}, Buffer.concat(chunks).toString('utf8'), 'utf8'));\n`
    )
    writeFileSync(
      hooksFile,
      JSON.stringify({
        version: 1,
        hooks: [
          {
            id: 'res',
            event: 'tool_result',
            tool: 'bash',
            command: `node "${captureScript}"`,
            timeoutMs: 5000,
            enabled: true
          }
        ]
      })
    )
    writeFileSync(extensionFile, source)
    process.env.PI_DESKTOP_HOOKS_FILE = hooksFile

    const handlers = new Map<string, (data: unknown) => void>()
    const module = (await import(`${pathToFileURL(extensionFile).href}?v=${Date.now()}`)) as {
      default: (pi: { on: (event: string, handler: (data: unknown) => void) => void }) => void
    }
    module.default({ on: (event, handler) => handlers.set(event, handler) })

    handlers.get('tool_result')?.({
      toolName: 'bash',
      toolCallId: 'tc-42',
      isError: false,
      content: [
        { type: 'text', text: 'build succeeded' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' }
      ]
    })

    let received = ''
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (existsSync(outputFile)) {
        const raw = readFileSync(outputFile, 'utf8')
        if (raw.trim()) {
          received = raw
          break
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
    assert.ok(received, 'tool_result hook did not capture stdin payload')
    const parsed = JSON.parse(received) as { event: string; tool: string; toolCallId: string; isError: boolean; result?: string }
    assert.equal(parsed.event, 'tool_result')
    assert.equal(parsed.tool, 'bash')
    assert.equal(parsed.toolCallId, 'tc-42')
    assert.equal(parsed.isError, false)
    assert.equal(parsed.result, 'build succeeded\n[image]')
  } finally {
    if (previous === undefined) delete process.env.PI_DESKTOP_HOOKS_FILE
    else process.env.PI_DESKTOP_HOOKS_FILE = previous
    rmSync(dir, { recursive: true, force: true })
  }
})
