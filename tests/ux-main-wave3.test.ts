import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { app, ipcMain } from 'electron'
import {
  APP_DOCS_URL,
  APP_ISSUES_URL,
  buildApplicationMenuTemplate,
  syncApplicationMenu
} from '../src/main/menu'
import { WindowMessageQueue } from '../src/main/desktop-notification'
import { formatRemoteBindError } from '../src/main/remote-access'
import { resolveShellSpec } from '../src/main/shell'
import { forgetPiLaunchCache, resolvePiLaunch } from '../src/main/pi/locate'
import { formatProcessExit } from '../src/main/pi/rpc-client'
import { describeExit, summarizeStderr } from '../src/main/pi/runtime'
import { SessionFileLockError, SessionSupervisor } from '../src/main/pi/supervisor'
import { registerIpc, summarizeNpmError } from '../src/main/ipc'
import {
  clearSessionCache,
  parseSession,
  readSessionConversation
} from '../src/main/sessions'
import type { AppMenuAction } from '../src/shared/types'

const root = process.cwd()
const readSource = (relativePath: string): string =>
  readFileSync(path.resolve(root, relativePath), 'utf8')

/* ------------------------------------------------------------------ *
 * Item 2: Native menu (Windows/Linux cleared, macOS localized parity)
 * ------------------------------------------------------------------ */

test('Item 2 — syncApplicationMenu clears menu on Windows/Linux and installs localized macOS menu mirroring AppMenuBar', () => {
  const applied: unknown[] = []
  const menuApi = {
    buildFromTemplate: (template: unknown) => ({ template }) as never,
    setApplicationMenu: (menu: unknown) => { applied.push(menu) }
  }

  // Windows & Linux clear Electron's default menu (removing Ctrl+R / Ctrl+Shift+I / zoom leaks).
  for (const platform of ['win32', 'linux'] as const) {
    assert.equal(
      buildApplicationMenuTemplate({
        platform,
        onAction: () => {},
        openExternal: () => {}
      }),
      null
    )
    const menu = syncApplicationMenu({
      platform,
      onAction: () => {},
      openExternal: () => {},
      menuApi
    })
    assert.equal(menu, null)
  }
  assert.deepEqual(applied, [null, null])

  // macOS builds localized menu with standard App/Edit/Window roles and dispatches actions + external docs/issues.
  const actions: AppMenuAction[] = []
  const urls: string[] = []
  const enTemplate = buildApplicationMenuTemplate({
    platform: 'darwin',
    language: 'en',
    isPackaged: true,
    appName: 'Pi Desktop',
    onAction: (action) => actions.push(action),
    openExternal: (url) => urls.push(url)
  })
  assert.ok(enTemplate)
  assert.deepEqual(
    enTemplate.map((item) => item.label),
    ['Pi Desktop', 'File', 'Edit', 'View', 'Window', 'Help']
  )

  const flatten = (items: NonNullable<typeof enTemplate>) =>
    items.flatMap((group) => (Array.isArray(group.submenu) ? group.submenu : []))
  const enItems = flatten(enTemplate)
  // Packaged builds must not expose Toggle Developer Tools.
  assert.equal(enItems.some((item) => item.role === 'toggleDevTools'), false)
  // Standard Cocoa Edit roles remain enabled for native macOS clipboard/undo.
  for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'delete', 'selectAll']) {
    assert.ok(enItems.some((item) => item.role === role), `missing macOS Edit role ${role}`)
  }
  // Renderer-owned accelerators use registerAccelerator: false so custom bindings & modal guards stay intact.
  const newChat = enItems.find((item) => item.label === 'New chat')
  assert.equal(newChat?.accelerator, 'CommandOrControl+N')
  assert.equal(newChat?.registerAccelerator, false)
  newChat?.click?.({} as never, undefined, {} as never)

  const settingsItem = enItems.find((item) => item.label === 'Settings…')
  settingsItem?.click?.({} as never, undefined, {} as never)
  const docsItem = enItems.find((item) => item.label === 'Documentation')
  docsItem?.click?.({} as never, undefined, {} as never)
  const issuesItem = enItems.find((item) => item.label === 'Report an issue')
  issuesItem?.click?.({} as never, undefined, {} as never)
  assert.deepEqual(actions, ['new-chat', 'settings'])
  assert.deepEqual(urls, [APP_DOCS_URL, APP_ISSUES_URL])

  // Chinese localization & unpackaged dev tools entry.
  const zhTemplate = buildApplicationMenuTemplate({
    platform: 'darwin',
    language: 'zh-CN',
    isPackaged: false,
    appName: 'Pi Desktop',
    onAction: () => {},
    openExternal: () => {}
  })
  assert.ok(zhTemplate)
  assert.deepEqual(
    zhTemplate.map((item) => item.label),
    ['Pi Desktop', '文件', '编辑', '视图', '窗口', '帮助']
  )
  assert.equal(flatten(zhTemplate).some((item) => item.role === 'toggleDevTools'), true)

  const built = syncApplicationMenu({
    platform: 'darwin',
    language: 'zh-CN',
    isPackaged: true,
    onAction: () => {},
    openExternal: () => {},
    menuApi
  })
  assert.ok(built)

  // Verify app-main, ipc, preload, and App wiring.
  const appMain = readSource('src/main/app-main.ts')
  assert.match(appMain, /applyApplicationMenu\(\)/)
  assert.match(appMain, /isF12 \|\| isDevToolsCombo/)
  assert.match(readSource('src/preload/index.ts'), /subscribe<AppMenuAction>\('app:menu-action', handler\)/)
  assert.match(readSource('src/renderer/src/App.tsx'), /window\.pi\?\.app\?\.onMenuAction\?\.?\(/)
})

/* ------------------------------------------------------------------ *
 * Item 3: WindowMessageQueue, crash reload buffering, needsInput i18n
 * ------------------------------------------------------------------ */

test('Item 3 — WindowMessageQueue buffers navigation/notification targets across reload/recreation and flushes on startup-ready', () => {
  const queue = new WindowMessageQueue<{ id: string }>(3)
  const delivered: Array<{ windowId: string; channel: string; payload: unknown }> = []
  const send = (win: { id: string }, channel: string, payload: unknown) => {
    delivered.push({ windowId: win.id, channel, payload })
  }

  const win1 = { id: 'win-1' }
  // Before startup-ready, delivery is queued rather than dropped.
  assert.equal(queue.deliverOrQueue(win1, 'tray:open-conversation', { key: 's1' }, true, send), false)
  assert.equal(delivered.length, 0)

  queue.markReadyAndFlush(win1, send)
  assert.deepEqual(delivered, [{ windowId: 'win-1', channel: 'tray:open-conversation', payload: { key: 's1' } }])

  // While ready and healthy, messages deliver immediately.
  delivered.length = 0
  assert.equal(queue.deliverOrQueue(win1, 'notification:open', { sessionKey: 's2' }, true, send), true)
  assert.deepEqual(delivered, [{ windowId: 'win-1', channel: 'notification:open', payload: { sessionKey: 's2' } }])

  // After a hidden crash / reload, markLoading prevents sending to a dead/reloading renderer until ready again.
  delivered.length = 0
  queue.markLoading(win1)
  assert.equal(queue.deliverOrQueue(win1, 'notification:open', { sessionKey: 's3' }, false, send), false)
  assert.equal(queue.deliverOrQueue(win1, 'notification:open', { sessionKey: 's4', reply: 'ok' }, true, send), false)
  assert.equal(delivered.length, 0)

  const win2 = { id: 'win-2' }
  queue.markReadyAndFlush(win2, send)
  assert.deepEqual(delivered, [
    { windowId: 'win-2', channel: 'notification:open', payload: { sessionKey: 's3' } },
    { windowId: 'win-2', channel: 'notification:open', payload: { sessionKey: 's4', reply: 'ok' } }
  ])

  // Verify app-main, desktop-notification, and ipc wire revealWindow + zh-CN needsInput localization.
  const notifSource = readSource('src/main/desktop-notification.ts')
  assert.match(notifSource, /if \(revealWindow\)\s*\{\s*revealWindow\(\)\s*onActivate\(\)\s*return\s*\}/)
  const ipcSource = readSource('src/main/ipc.ts')
  assert.match(ipcSource, /chinese \? '需要你的输入' : 'Needs your input'/)
  assert.match(ipcSource, /chinese \? `需要你的输入：\$\{ask\}` : `Needs your input: \$\{ask\}`/)
  assert.match(ipcSource, /revealWindow: context\.revealWindow/)
  const appMain = readSource('src/main/app-main.ts')
  assert.match(appMain, /rendererStartupReady = false\s+windowDelivery\.markLoading\(window\)/)
  assert.match(appMain, /crashedWhileHidden\.add\(window\)\s+windowDelivery\.markLoading\(window\)/)
})

/* ------------------------------------------------------------------ *
 * Item 5: ReviewView operational git error + Retry, GIT_TERMINAL_PROMPT
 * ------------------------------------------------------------------ */

test('Item 5 — git.ts sets GIT_TERMINAL_PROMPT=0 and ReviewView surfaces git.error with Try again', () => {
  const gitSource = readSource('src/main/git.ts')
  assert.match(gitSource, /GIT_TERMINAL_PROMPT:\s*'0'/)

  const reviewSource = readSource('src/renderer/src/components/ReviewView.tsx')
  assert.match(reviewSource, /!git\.isRepo \? \(\s*git\.error \? \([\s\S]{0,360}?t\(git\.error\)[\s\S]{0,240}?t\('Try again'\)/)
  assert.match(reviewSource, /This folder is not a git repository\./)
})

/* ------------------------------------------------------------------ *
 * Item 7: Remote access bind errno formatting
 * ------------------------------------------------------------------ */

test('Item 7 — formatRemoteBindError produces clear diagnostics for EADDRINUSE/EACCES/EADDRNOTAVAIL', () => {
  const errno = (code: string, port?: number) => Object.assign(new Error(`listen ${code}`), { code, port })
  assert.match(formatRemoteBindError(errno('EADDRINUSE', 4321)).message, /port 4321.*already in use/i)
  assert.match(formatRemoteBindError(errno('EACCES', 80)).message, /Permission denied.*port 80/i)
  assert.match(formatRemoteBindError(errno('EADDRNOTAVAIL')).message, /local network address/i)
})

/* ------------------------------------------------------------------ *
 * Item 8: Session UTF-8 BOM, mid-file corruption recovery, hot/locked rename
 * ------------------------------------------------------------------ */

test('Item 8 — sessions.ts strips UTF-8 BOM and recovers unambiguous linear history with historyTruncated=true', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-sessions-wave3-'))
  t.after(() => {
    clearSessionCache()
    rmSync(dir, { recursive: true, force: true })
  })

  // 1. UTF-8 BOM on line 1 must still parse header and messages cleanly.
  const bomFile = path.join(dir, 'bom-session.jsonl')
  const bomLines = [
    '\uFEFF' + JSON.stringify({ type: 'session', version: 3, id: 'bom-1', cwd: dir, timestamp: '2026-01-01T00:00:00.000Z' }),
    JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: 'hello bom', timestamp: 1 } }),
    JSON.stringify({ type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: 'hi there', timestamp: 2 } })
  ].join('\n') + '\n'
  writeFileSync(bomFile, bomLines, 'utf8')

  clearSessionCache()
  const bomMeta = await parseSession(bomFile)
  assert.ok(bomMeta, 'BOM-prefixed JSONL header must parse instead of returning null')
  assert.equal(bomMeta.id, 'bom-1')
  assert.equal(bomMeta.preview, 'hello bom')
  assert.equal(bomMeta.messageCount, 2)
  const bomConv = await readSessionConversation(bomFile)
  assert.equal(bomConv.messages.length, 2)
  assert.equal(bomConv.historyTruncated, false)

  // 2. Single corrupt mid-file JSONL line in a linear chat recovers earlier turns AND sets historyTruncated=true.
  const corruptLinearFile = path.join(dir, 'corrupt-linear.jsonl')
  writeFileSync(corruptLinearFile, [
    JSON.stringify({ type: 'session', version: 3, id: 'corrupt-1', cwd: dir, timestamp: '2026-01-01T00:00:00.000Z' }),
    JSON.stringify({ type: 'message', id: 'e1', parentId: null, message: { role: 'user', content: 'turn 1', timestamp: 1 } }),
    JSON.stringify({ type: 'message', id: 'e2', parentId: 'e1', message: { role: 'assistant', content: 'reply 1', timestamp: 2 } }),
    '{"type":"message","id":"e3","parentId":"e2","message":{"role":"user","content":"truncated...',
    JSON.stringify({ type: 'message', id: 'e4', parentId: 'e3', message: { role: 'user', content: 'turn 2', timestamp: 4 } }),
    JSON.stringify({ type: 'message', id: 'e5', parentId: 'e4', message: { role: 'assistant', content: 'reply 2', timestamp: 5 } })
  ].join('\n') + '\n', 'utf8')

  clearSessionCache()
  const corruptMeta = await parseSession(corruptLinearFile, undefined, undefined, { cacheMessages: true })
  assert.ok(corruptMeta)
  assert.equal(corruptMeta.preview, 'turn 1', 'unambiguous preceding history should recover original first prompt')
  assert.equal(corruptMeta.messageCount, 4)

  // Cache hit must STILL report historyTruncated: true!
  const cachedConv = await readSessionConversation(corruptLinearFile)
  assert.equal(cachedConv.historyTruncated, true)
  assert.deepEqual(cachedConv.messages.map((m) => m.content), ['turn 1', 'reply 1', 'turn 2', 'reply 2'])

  // Fresh uncached read matches.
  clearSessionCache()
  const freshConv = await readSessionConversation(corruptLinearFile)
  assert.equal(freshConv.historyTruncated, true)
  assert.deepEqual(freshConv.messages.map((m) => m.content), ['turn 1', 'reply 1', 'turn 2', 'reply 2'])

  // 3. Corrupt mid-file line WITH alternate branches warns via historyTruncated=true without guessing a branch.
  const corruptBranchedFile = path.join(dir, 'corrupt-branched.jsonl')
  writeFileSync(corruptBranchedFile, [
    JSON.stringify({ type: 'session', version: 3, id: 'corrupt-2', cwd: dir }),
    JSON.stringify({ type: 'message', id: 'b1', parentId: null, message: { role: 'user', content: 'root', timestamp: 1 } }),
    JSON.stringify({ type: 'message', id: 'b2a', parentId: 'b1', message: { role: 'assistant', content: 'branch a', timestamp: 2 } }),
    JSON.stringify({ type: 'message', id: 'b2b', parentId: 'b1', message: { role: 'assistant', content: 'branch b', timestamp: 3 } }),
    '{"type":"message","id":"b3","parentId":"b2b", BROKEN',
    JSON.stringify({ type: 'message', id: 'b4', parentId: 'b3', message: { role: 'user', content: 'after gap', timestamp: 5 } })
  ].join('\n') + '\n', 'utf8')

  clearSessionCache()
  const branchedConv = await readSessionConversation(corruptBranchedFile)
  assert.equal(branchedConv.historyTruncated, true)
  assert.deepEqual(branchedConv.messages.map((m) => m.content), ['after gap'])
})

test('Item 8 — sessions:rename allows unflushed hot runtimes over RPC, blocks outside paths, and surfaces SessionFileLockError on manual rename', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-rename-wave3-'))
  const originalGetPath = app.getPath
  t.after(() => {
    app.getPath = originalGetPath
    rmSync(dir, { recursive: true, force: true })
  })
  app.getPath = () => dir

  // 1. Hot unflushed session owned by supervisor succeeds via RPC; outside path is still rejected.
  const rpcCalls: Array<{ id: string; command: string; payload: Record<string, unknown> }> = []
  const fakeRuntime = Object.assign(new EventEmitter(), {
    isRunning: true,
    pid: 4242,
    currentStatus: { phase: 'ready' as const, cwd: dir, sessionFile: path.join(dir, 'unflushed.jsonl') },
    start: async () => ({ ok: true }),
    stop: async () => {},
    request: async <T = unknown>(command: string, payload: Record<string, unknown> = {}): Promise<T> => {
      rpcCalls.push({ id: 'live', command, payload })
      if (command === 'get_state') return { isStreaming: false, isCompacting: false } as unknown as T
      return {} as T
    },
    respondUi: () => false
  })
  const supervisor = new SessionSupervisor(() => fakeRuntime as never)
  const unflushed = path.join(dir, 'unflushed.jsonl')
  await supervisor.ensure({ sessionKey: unflushed, cwd: dir })
  assert.equal(supervisor.hasHotSession(unflushed), true)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const anyIpc = ipcMain as any
  anyIpc._reset()
  registerIpc({
    supervisor,
    settings: { get: () => ({ workspaces: [{ id: 'w1', path: dir, name: 'dir', lastOpenedAt: 1 }] }) } as never,
    getWindow: () => null,
    terminals: { create: () => {} } as never
  } as never)

  assert.equal(await anyIpc._invoke('sessions:rename', {}, path.join(dir, 'outside-not-hot.jsonl'), 'Nope'), false)
  assert.equal(await anyIpc._invoke('sessions:rename', {}, unflushed, 'Live Renamed'), true)
  assert.ok(rpcCalls.some((call) => call.command === 'set_session_name' && call.payload.name === 'Live Renamed'))
  await supervisor.stop()

  // 2. Manual cold rename surfaces SessionFileLockError while renameIfUnnamed still returns false.
  const coldSupervisor = new SessionSupervisor(() => {
    throw new Error('cold rename must not start Pi')
  })
  ;(coldSupervisor as unknown as { withSessionFileMutation: () => Promise<boolean> }).withSessionFileMutation = async () => {
    throw new SessionFileLockError('This conversation is already open in another Pi Desktop process.')
  }
  const coldFile = path.join(dir, 'locked.jsonl')
  writeFileSync(coldFile, '{"type":"session","id":"s1","version":3}\n')
  await assert.rejects(
    () => coldSupervisor.rename(coldFile, 'Manual Name'),
    /already open in another Pi Desktop process/
  )
  assert.equal(await coldSupervisor.renameIfUnnamed(coldFile, 'Auto Name'), false)
})

/* ------------------------------------------------------------------ *
 * Item 9: CLI locate isFile, exit/stderr/npm formatting, non-win32 shell
 * ------------------------------------------------------------------ */

test('Item 9 — locate rejects directories, exit/stderr/npm formatters drop noise, and shell.ts supports darwin/linux', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-locate-dir-'))
  const subdir = path.join(dir, 'not-a-binary')
  mkdirSync(subdir)
  t.after(() => {
    forgetPiLaunchCache()
    rmSync(dir, { recursive: true, force: true })
  })

  // Directory pasted as custom Pi CLI path must not be accepted as 'custom'.
  forgetPiLaunchCache()
  const spec = resolvePiLaunch(subdir)
  assert.notEqual(spec.source, 'custom', 'a directory must not be accepted as custom Pi CLI')
  assert.notEqual(spec.command, subdir)

  // Process exit formatting omits null code / null signal.
  assert.equal(formatProcessExit(1, null), 'code 1')
  assert.equal(formatProcessExit(null, 'SIGKILL'), 'signal SIGKILL')
  assert.equal(formatProcessExit(null, null), '')
  assert.doesNotMatch(describeExit([], 1, null), /signal null/)
  assert.doesNotMatch(describeExit([], null, 'SIGKILL'), /code null/)

  // Stderr summarization prefers Error: lines over trailing stack frames.
  const stackTrace = [
    'C:\\app\\cli.js:42',
    "throw new Error('Missing API key')",
    '      ^',
    'Error: Missing API key',
    '    at loadConfig (C:\\app\\cli.js:42:11)',
    '    at Module._load (node:internal/modules/cjs/loader:1096:12)',
    'Node.js v22.19.0'
  ]
  assert.deepEqual(summarizeStderr(stackTrace, 2), ['Error: Missing API key'])
  assert.match(describeExit(stackTrace, 1, null), /pi stopped unexpectedly \(code 1\): Error: Missing API key$/)

  // npm error summarization extracts npm error lines instead of npm http fetch noise.
  const noisyNpmStderr = [
    'npm http fetch GET 200 https://registry.npmjs.org/@earendil-works%2fpi-coding-agent 120ms',
    'npm http fetch GET 200 https://registry.npmjs.org/foo 80ms',
    'npm error code E404',
    'npm error 404 Not Found - GET https://registry.npmjs.org/@earendil-works/pi-coding-agent',
    'npm error',
    'npm error A complete log of this run can be found in: C:\\Users\\me\\AppData\\Local\\npm-cache\\_logs\\x.log'
  ].join('\n')
  const npmSummary = summarizeNpmError(noisyNpmStderr)
  assert.match(npmSummary, /npm error code E404/)
  assert.match(npmSummary, /404 Not Found/)
  assert.doesNotMatch(npmSummary, /npm http fetch/)
  assert.doesNotMatch(npmSummary, /A complete log of this run/)

  // Non-Windows terminal shell resolution honors SHELL or falls back to /bin/zsh (darwin) / /bin/bash (linux).
  const originalShell = process.env.SHELL
  t.after(() => {
    if (originalShell === undefined) delete process.env.SHELL
    else process.env.SHELL = originalShell
  })
  delete process.env.SHELL
  assert.deepEqual(resolveShellSpec(undefined, 'darwin'), { file: '/bin/zsh', args: [], label: 'zsh' })
  assert.deepEqual(resolveShellSpec(undefined, 'linux'), { file: '/bin/bash', args: [], label: 'bash' })
  process.env.SHELL = '/usr/local/bin/fish'
  assert.deepEqual(resolveShellSpec(undefined, 'darwin'), { file: '/usr/local/bin/fish', args: [], label: 'fish' })
  assert.equal(resolveShellSpec(undefined, 'win32').file, 'powershell.exe')
})

/* ------------------------------------------------------------------ *
 * Item 10 (#78 #4): App.tsx activeConversationTitle narrow selector
 * ------------------------------------------------------------------ */

test('Item 10 — App.tsx memoizes activeConversationTitle on session/meta deps instead of subscribing per streaming delta', () => {
  const appSource = readSource('src/renderer/src/App.tsx')
  assert.match(appSource, /const sessions = useAppStore\(\(state\) => state\.sessions\)/)
  assert.match(
    appSource,
    /const conversationTitle = useMemo\(\(\) => \{\s*const state = useAppStore\.getState\(\)\s*return activeConversationTitle\(state\.sessions, state\.threads, activeSessionFile \?\? draftId\)\s*\}, \[sessions, threadsMetaVersion, activeSessionFile, draftId, sessionName, hasItems\]\)/
  )
  assert.doesNotMatch(
    appSource,
    /const conversationTitle = useAppStore\(\(state\) =>\s*activeConversationTitle\(/
  )
})
