import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ChildProcess } from 'node:child_process'
import { computerUseExtension, precompileComputerUseHelper } from '../src/main/pi/computer-use'

type Content = { type: string; text?: string; data?: string; mimeType?: string }
type ToolResult = {
  content: Content[]
  details?: {
    action?: string
    width?: number
    height?: number
    scale?: number
    image?: { data?: string; mimeType?: string }
    windows?: unknown
  }
  isError?: boolean
}
type Tool = {
  name: string
  defaultActive?: boolean
  execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolResult>
}
type Extension = {
  tool: Tool
  handlers: Map<string, () => void>
  active: string[]
}

// Count how many helpers the extension starts. `syncBuiltinESMExports` is what
// makes the generated extension's `import { spawn }` see the patched function;
// without it the suite would count nothing and pass a per-call spawn.
type SpawnLike = (command: string, args?: readonly string[], options?: object) => ChildProcess

const require = createRequire(import.meta.url)
const nodeChildProcess = require('node:child_process') as { spawn: SpawnLike }
const realSpawn = nodeChildProcess.spawn
let spawnCalls = 0
const spawnedCommands: string[] = []
const spawned: ChildProcess[] = []
nodeChildProcess.spawn = (command, args, options) => {
  if (/powershell|win-desktop/i.test(command)) {
    spawnCalls += 1
    spawnedCommands.push(command)
  }
  const child = realSpawn(command, args, options)
  spawned.push(child)
  return child
}
syncBuiltinESMExports()

const dir = mkdtempSync(path.join(process.cwd(), '.tmp-computer-use-test-'))
const cacheDir = path.join(dir, 'cache')
const previousCacheDir = process.env.PI_DESKTOP_COMPUTER_CACHE_DIR
process.env.PI_DESKTOP_COMPUTER_CACHE_DIR = cacheDir
const extensionFile = path.join(dir, 'computer-use-extension.mjs')
writeFileSync(extensionFile, computerUseExtension(), 'utf8')
after(async () => {
  if (previousCacheDir === undefined) delete process.env.PI_DESKTOP_COMPUTER_CACHE_DIR
  else process.env.PI_DESKTOP_COMPUTER_CACHE_DIR = previousCacheDir
  const exits = spawned.map((child) =>
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          child.once('close', () => resolve())
          try { child.kill() } catch { resolve() }
        })
  )
  await Promise.race([Promise.all(exits), new Promise((resolve) => setTimeout(resolve, 2500))])
  rmSync(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
})

async function loadExtension(): Promise<Extension> {
  const module = (await import(pathToFileURL(extensionFile).href)) as {
    default: (pi: {
      registerTool: (tool: Tool) => void
      on: (event: string, handler: () => void) => () => void
      getActiveTools: () => string[]
    }) => void
  }
  const handlers = new Map<string, () => void>()
  const extension: Extension = { tool: undefined as unknown as Tool, handlers, active: [] }
  module.default({
    registerTool: (definition) => { extension.tool = definition },
    on: (event, handler) => {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
    getActiveTools: () => extension.active
  })
  assert.ok(extension.tool)
  return extension
}

test('the computer tool stays inactive until Computer Use mode turns it on', async () => {
  const { tool } = await loadExtension()
  assert.equal(tool.name, 'computer')
  assert.equal(tool.defaultActive, false)
  const source = computerUseExtension()
  assert.equal(source.includes('readline'), false)
})

test('coordinates are refused until a screenshot exists', async () => {
  const { tool } = await loadExtension()
  const result = await tool.execute('click-1', { action: 'click', x: 10, y: 10 })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text ?? '', /screenshot/i)
})

test('one warm helper answers every action instead of one process per call', async () => {
  if (process.platform !== 'win32') return
  const { tool } = await loadExtension()
  const before = spawnCalls
  const first = await tool.execute('list-1', { action: 'list_windows' })
  assert.notEqual(first.isError, true)
  assert.match(first.content[0].text ?? '', /\S/)
  const second = await tool.execute('list-2', { action: 'list_windows' })
  assert.notEqual(second.isError, true)
  // The second call must not start another PowerShell: the fixed cost the old
  // per-call shape paid twice is what the persistent helper exists to remove.
  assert.equal(spawnCalls - before, 1)
})

test('cancelled and retired requests cannot restart the desktop helper', async () => {
  if (process.platform !== 'win32') return
  const extension = await loadExtension()
  const shutdown = extension.handlers.get('session_shutdown')
  assert.ok(shutdown)
  shutdown()
  const before = spawnCalls

  const controller = new AbortController()
  controller.abort()
  const cancelled = extension.tool.execute('cancelled', { action: 'list_windows' }, controller.signal)
  const retired = extension.tool.execute('retired', { action: 'list_windows' })
  // Let the first request reach the queue before retiring this session.
  await Promise.resolve()
  shutdown()
  for (const result of await Promise.all([cancelled, retired])) {
    assert.equal(result.isError, true)
    assert.match(result.content[0]?.text ?? '', /aborted/)
  }
  assert.equal(spawnCalls, before)
})

test('the helper is warmed when the tool is active and stopped when it leaves', async () => {
  if (process.platform !== 'win32') return
  const extension = await loadExtension()
  // Whatever the previous test started is torn down first, so the next
  // prewarm is the one being observed.
  extension.active = []
  extension.handlers.get('agent_start')?.()
  const before = spawnCalls
  extension.active = ['computer']
  extension.handlers.get('agent_start')?.()
  assert.equal(spawnCalls - before, 1)
  // The first action joins the warm-up already in flight instead of starting
  // a second helper.
  const result = await extension.tool.execute('prewarm-1', { action: 'list_windows' })
  assert.notEqual(result.isError, true)
  assert.equal(spawnCalls - before, 1)
})

test('a screenshot is a scaled image and lists real windows on Windows', async () => {
  if (process.platform !== 'win32') return
  const { tool } = await loadExtension()
  const listed = await tool.execute('list-3', { action: 'list_windows' })
  assert.equal(listed.isError, undefined)
  const windows = listed.details?.windows
  assert.ok(Array.isArray(windows))
  assert.ok(windows.length <= 80)
  for (const { handle, pid, title, x, y, width, height } of windows) {
    assert.ok([handle, pid, x, y, width, height].every(Number.isSafeInteger))
    assert.ok(width >= 40 && height >= 40)
    assert.equal(typeof title, 'string')
    assert.ok(title.length <= 200)
  }
  const lines = windows.map(({ title, width, height, x, y }) => `${title} (${width}x${height} at ${x},${y})`)
  assert.equal(listed.content[0].text, lines.length ? lines.join('\n') : 'No visible windows')

  const shot = await tool.execute('shot-1', { action: 'screenshot' })
  if (shot.isError && /handle is invalid|CopyFromScreen|Could not capture the screen|generic error occurred/i.test(shot.content[0]?.text ?? '')) {
    // Non-interactive desktop session (e.g. background runner, locked screen, headless CI)
    return
  }
  assert.notEqual(shot.isError, true)
  assert.equal(shot.content[1]?.type, 'image')
  assert.equal(shot.content[1]?.mimeType, 'image/jpeg')
  assert.ok((shot.details?.width ?? 0) > 0)
  assert.ok((shot.details?.height ?? 0) > 0)
  assert.ok((shot.details?.width ?? 0) <= 1280)
  assert.equal(shot.details?.image?.mimeType, 'image/jpeg')
  assert.ok(shot.details?.image?.data)
  const outside = await tool.execute('click-2', { action: 'click', x: 100000, y: 100000 })
  assert.equal(outside.isError, true)
  assert.match(outside.content[0].text ?? '', /outside/i)
})

test('a key combo reaches the helper and an unknown key is refused', async () => {
  if (process.platform !== 'win32') return
  const { tool } = await loadExtension()
  // A bare Shift press is a no-op on the desktop; it proves the combo split
  // survived being embedded in the generated extension.
  const press = await tool.execute('key-1', { action: 'key', key: 'shift' })
  assert.notEqual(press.isError, true)
  assert.match(press.content[0].text ?? '', /shift/i)
  const unknown = await tool.execute('key-2', { action: 'key', key: 'not-a-key' })
  assert.equal(unknown.isError, true)
  assert.match(unknown.content[0].text ?? '', /Unknown key/i)
})

test('precompiling caches win-desktop.exe and launches it directly without PowerShell', async () => {
  if (process.platform !== 'win32') return
  const exePath = await precompileComputerUseHelper(cacheDir)
  assert.ok(exePath, 'precompileComputerUseHelper did not produce win-desktop.exe')
  assert.match(path.basename(exePath), /^win-desktop-[0-9a-f]{16}\.exe$/)

  const extension = await loadExtension()
  extension.handlers.get('session_shutdown')?.()
  const beforeCalls = spawnCalls
  const beforeCommands = spawnedCommands.length
  const listed = await extension.tool.execute('exe-list-1', { action: 'list_windows' })
  assert.notEqual(listed.isError, true)
  assert.equal(spawnCalls - beforeCalls, 1)
  assert.match(spawnedCommands[beforeCommands] ?? '', /win-desktop-[0-9a-f]{16}\.exe$/i)
  // Shut down cleanly so the cached exe handle is released before temp cleanup.
  extension.handlers.get('session_shutdown')?.()
})
