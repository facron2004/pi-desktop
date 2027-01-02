/**
 * The mobile app's own contracts, without a browser.
 *
 * Three kinds of thing are pinned here, and they are the three that a phone
 * breaks when they drift:
 *
 * 1. The routing/storage/format logic that has to survive a reload, an offline
 *    launch and an OS that kills the tab — pure functions, so they are tested
 *    as such.
 * 2. The installable-app assets: the manifest must reference icons that exist
 *    at the size it claims, and the service worker must never cache the API.
 * 3. The declarations that make a page usable with a thumb — a 16px input (or
 *    iOS zooms the page), 44px targets, a bounded shell — held as text, the way
 *    the desktop's stylesheet contracts are held.
 *
 *   node tests/run.mjs --only=remote-app
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server.browser'
import { formatDuration, formatRelative, previewLine, remoteToolStatusLabel, shouldClearSubmittedMessage, toolFullObject, toolLabel } from '../src/remote/src/lib/format'
import { formatRoute, HOME_ROUTE, parentRoute, parseRoute, routeEquals } from '../src/remote/src/lib/route'
import { ApiError, openEventStream } from '../src/remote/src/lib/api'
import { clearListMemory, readListMemory, rememberList } from '../src/remote/src/lib/list-memory'
import { DialogCard } from '../src/remote/src/components/DialogCard'
import {
  CONNECTION_LABEL,
  connectionTone,
  machineLine,
  networkLabel
} from '../src/remote/src/lib/connection-info'
import {
  composeTarget,
  defaultExpandedProjects,
  drawerProjects
} from '../src/remote/src/lib/drawer'
import {
  conversationKey,
  isNetworkFailure,
  isSessionUnread,
  recentSessions,
  runningRows,
  sessionTitle,
  splitConversationKey,
  useAppStore
} from '../src/remote/src/lib/store'
import { installKind } from '../src/remote/src/lib/mobile'
import { formatModelLabel, formatThinkingLabel } from '../src/remote/src/components/RemoteMachinePill'
import { stableRowNodes } from '../src/remote/src/lib/stable-rows'

const read = (rel: string): string => readFileSync(path.resolve(process.cwd(), rel), 'utf8')
const root = path.resolve(process.cwd(), 'src/remote')

/** The source between two markers, so an assertion names the region it holds to. */
const between = (source: string, start: string, end: string): string => {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from + start.length)
  if (from < 0 || to < 0) throw new Error(`missing region ${start} … ${end}`)
  return source.slice(from, to)
}

/* ------------------------------------------------------------------ *
 * Routing
 * ------------------------------------------------------------------ */

test('routes round-trip, encode ids, and refuse to guess at garbage', () => {
  const routes = [
    HOME_ROUTE,
    { view: 'project' as const, workspaceId: 'w1' },
    { view: 'conversation' as const, workspaceId: 'w 1', sessionId: 's/2' },
    { view: 'pair' as const, secret: 'a-b_c' }
  ]
  for (const route of routes) {
    assert.deepEqual(parseRoute(formatRoute(route)), route, `${route.view} survives its own hash`)
  }

  assert.deepEqual(parseRoute(''), HOME_ROUTE)
  assert.deepEqual(parseRoute('#'), HOME_ROUTE)
  assert.deepEqual(parseRoute('#/'), HOME_ROUTE)
  assert.deepEqual(parseRoute('#/unknown/thing'), HOME_ROUTE)
  assert.deepEqual(parseRoute('#/p'), HOME_ROUTE)
  assert.deepEqual(parseRoute('#/p/w1/s'), { view: 'project', workspaceId: 'w1' })
  assert.deepEqual(parseRoute('#pair='), HOME_ROUTE)
  assert.deepEqual(parseRoute('#pair=%'), HOME_ROUTE)
  assert.deepEqual(parseRoute('#pair=abc'), { view: 'pair', secret: 'abc' })
  // A bare path parses like a hash: the phone may be launched at either.
  assert.deepEqual(parseRoute('/p/w1'), { view: 'project', workspaceId: 'w1' })

  assert.deepEqual(parentRoute({ view: 'conversation', workspaceId: 'w1', sessionId: 's1' }), {
    view: 'project',
    workspaceId: 'w1'
  })
  assert.deepEqual(parentRoute({ view: 'project', workspaceId: 'w1' }), HOME_ROUTE)
  assert.equal(parentRoute(HOME_ROUTE), null)
  assert.equal(routeEquals(HOME_ROUTE, parseRoute('#/')), true)
  assert.equal(routeEquals(HOME_ROUTE, { view: 'project', workspaceId: 'w1' }), false)
})

/* ------------------------------------------------------------------ *
 * Formatting
 * ------------------------------------------------------------------ */

test('a draft clears only when the reader has not typed over it', () => {
  assert.equal(shouldClearSubmittedMessage('hello world ', 'hello world ', 'hello world'), true)
  assert.equal(shouldClearSubmittedMessage('hello world\n', 'hello world\n', 'hello world'), true)
  assert.equal(shouldClearSubmittedMessage('  hello world  ', 'hello world ', 'hello world'), true)
  assert.equal(shouldClearSubmittedMessage('typed something new', 'hello world ', 'hello world'), false)
})

test('tool state words match the desktop, and durations stay one row wide', () => {
  assert.equal(remoteToolStatusLabel('ok'), '完成')
  assert.equal(remoteToolStatusLabel('error'), '错误')
  assert.equal(remoteToolStatusLabel('aborted'), '已中止')
  assert.equal(remoteToolStatusLabel('running'), '运行中')
  assert.equal(remoteToolStatusLabel('proposed'), '等待')
  assert.equal(remoteToolStatusLabel('something-new'), '等待')

  assert.equal(formatDuration(undefined), '')
  assert.equal(formatDuration(840), '840ms')
  assert.equal(formatDuration(1_500), '1.5s')
  assert.equal(formatDuration(42_000), '42s')
  assert.equal(formatDuration(95_000), '1m 35s')
  assert.equal(formatDuration(600_000), '10m')

  assert.equal(toolLabel('read'), '读取')
  assert.equal(toolLabel('mcp__github__create_issue'), 'create_issue')
  assert.equal(toolLabel('some_custom_tool'), 'some custom tool')

  const now = Date.UTC(2026, 0, 6, 12, 0, 0)
  assert.equal(formatRelative(now - 5_000, now), '刚刚')
  assert.equal(formatRelative(now - 5 * 60_000, now), '5 分钟前')
  assert.equal(formatRelative(now - 3 * 3_600_000, now), '3 小时前')
  assert.equal(formatRelative(now - 2 * 86_400_000, now), '2 天前')

  // A fenced block is not a sentence: its content is dropped from a preview.
  assert.equal(previewLine('# 标题\n\n```ts\nconst a = 1\n```\n正文'), '标题 正文')
  assert.equal(previewLine('x'.repeat(120)).length, 90)
})

/* ------------------------------------------------------------------ *
 * Store helpers
 * ------------------------------------------------------------------ */

test('conversation keys are the one identity a view can rely on', () => {
  assert.equal(conversationKey('w1', 's1'), 'w1/s1')
  assert.deepEqual(splitConversationKey('w1/s1'), { workspaceId: 'w1', sessionId: 's1' })
  // A session id containing a slash keeps it: only the first separator splits.
  assert.deepEqual(splitConversationKey('w1/a/b'), { workspaceId: 'w1', sessionId: 'a/b' })
})

test('home lists merge across projects, newest first, and stop at the page', () => {
  const workspaces = [
    { id: 'w1', name: 'One' },
    { id: 'w2', name: 'Two' }
  ]
  const sessions = {
    w1: [1, 3, 5].map((n) => ({ id: `s${n}`, preview: `p${n}`, updatedAt: n * 1_000, messageCount: 1, isRunning: false })),
    w2: [2, 4, 6, 7, 8, 9, 10].map((n) => ({ id: `s${n}`, preview: `p${n}`, updatedAt: n * 1_000, messageCount: 1, isRunning: false }))
  }
  const rows = recentSessions(workspaces, sessions)
  assert.equal(rows.length, 8)
  assert.deepEqual(rows.map((row) => row.session.updatedAt), [10_000, 9_000, 8_000, 7_000, 6_000, 5_000, 4_000, 3_000])
  assert.equal(rows[0].workspace.id, 'w2')

  // A conversation that is already in the running band is not drawn twice.
  const without = recentSessions(workspaces, sessions, new Set(['w2/s10', 'w2/s9']))
  assert.deepEqual(without.map((row) => row.session.id), ['s8', 's7', 's6', 's5', 's4', 's3', 's2', 's1'])

  assert.deepEqual(runningRows(null), [])
  const runs = [
    { workspaceId: 'w1', sessionId: 'a', preview: 'a', isRunning: true, waitingForDesktop: false, updatedAt: 1 },
    { workspaceId: 'w1', sessionId: 'b', preview: 'b', isRunning: false, waitingForDesktop: true, updatedAt: 5 }
  ]
  // A blocked conversation outranks a merely busy one even when it is older.
  assert.deepEqual(runningRows({ checkedAt: 0, runs, workspaces: [] }).map((run) => run.sessionId), ['b', 'a'])
})

test('the drawer groups by project, newest first, and filters without a request', () => {
  const workspaces = [
    { id: 'w1', name: 'Pi Desktop' },
    { id: 'w2', name: '设计稿同步' },
    { id: 'w3', name: '空项目' }
  ]
  const session = (id: string, name: string | undefined, preview: string, updatedAt: number) => ({
    id,
    ...(name ? { name } : {}),
    preview,
    updatedAt,
    messageCount: 1,
    isRunning: false
  })
  const sessions = {
    w1: [session('a', '登录超时', '帮我看看登录', 3_000), session('b', undefined, '整理 CHANGELOG', 5_000)],
    w2: [session('c', '图标导出', '导出三种尺寸', 1_000)]
  }

  const all = drawerProjects(workspaces, sessions)
  // Project order is the desktop's; conversations are newest first.
  assert.deepEqual(all.map((project) => project.workspace.id), ['w1', 'w2', 'w3'])
  assert.deepEqual(all[0].sessions.map((row) => row.id), ['b', 'a'])
  assert.deepEqual(all[2].sessions, [])

  // A conversation hit narrows its project to the matches.
  const hit = drawerProjects(workspaces, sessions, '图标')
  assert.deepEqual(hit.map((project) => project.workspace.id), ['w2'])
  assert.deepEqual(hit[0].sessions.map((row) => row.id), ['c'])

  // A project-name hit keeps all of that project's conversations.
  const byProject = drawerProjects(workspaces, sessions, 'pi desktop')
  assert.deepEqual(byProject[0].sessions.map((row) => row.id), ['b', 'a'])

  // Preview and model words are searchable too, and nothing found is empty.
  assert.deepEqual(drawerProjects(workspaces, sessions, 'changelog')[0].sessions.map((row) => row.id), ['b'])
  assert.deepEqual(drawerProjects(workspaces, sessions, '没有这个'), [])
})

test('the composer starts in the remembered project, else the first one', () => {
  const workspaces = [
    { id: 'w1', name: 'One' },
    { id: 'w2', name: 'Two' }
  ]
  assert.equal(composeTarget(workspaces, 'w2')?.id, 'w2')
  // A project that disappeared falls back to the first one without erasing
  // the preference: it is only a fallback for this launch.
  assert.equal(composeTarget(workspaces, 'gone')?.id, 'w1')
  assert.equal(composeTarget(workspaces, '')?.id, 'w1')
  assert.equal(composeTarget([], 'w1'), undefined)

  // A freshly opened drawer shows work in flight and the composer's project.
  const runs = [
    { workspaceId: 'w2', sessionId: 's1', preview: '', isRunning: true, waitingForDesktop: false, updatedAt: 1 }
  ]
  assert.deepEqual(defaultExpandedProjects(runs, 'w1').sort(), ['w1', 'w2'])
})

test('the machine line reads the version, the network and the address', () => {
  assert.equal(
    machineLine({ version: '0.12.3', network: 'lan', host: '192.168.1.5:7317' }),
    'v0.12.3 · 局域网 · 192.168.1.5:7317'
  )
  // An older desktop answers `unknown`; it is not a version to print.
  assert.equal(machineLine({ version: 'unknown', host: '100.64.1.2:7317' }), '100.64.1.2:7317')
  assert.equal(machineLine({ version: '', host: '' }), '')
  assert.equal(networkLabel('tailscale'), 'Tailscale')
  assert.equal(CONNECTION_LABEL.online, '已连接')
  assert.equal(connectionTone('online'), 'ok')
  assert.equal(connectionTone('reconnecting'), 'warn')
  assert.equal(connectionTone('offline'), 'danger')
  // A connecting dot is amber because the token exists, not because a class
  // was written and styled nowhere.
  assert.match(read('src/remote/src/styles/tokens.css'), /\.m-dot--warn\s*\{\s*background: var\(--m-warn\)/)
})

test('a transcript row keeps its element until its own item changes', () => {
  type Row = { id: string; text: string }
  const cache = new Map<string, { item: unknown; deps: unknown; node: unknown }>()
  const make = (item: Row): Row => ({ id: item.id, text: item.text })
  const a: Row = { id: 'a', text: 'one' }
  const b: Row = { id: 'b', text: 'two' }
  const first = stableRowNodes(cache, [a, b], () => null, make)
  const second = stableRowNodes(cache, [a, b], () => null, make)
  assert.equal(second[0], first[0], 'an unchanged row is the same element')
  assert.equal(second[1], first[1])

  const grown: Row = { id: 'b', text: 'two, still streaming' }
  const third = stableRowNodes(cache, [a, grown], () => null, make)
  assert.equal(third[0], first[0], 'the untouched row above it keeps its element')
  assert.notEqual(third[1], first[1], 'the row that changed is rebuilt')
  assert.equal((third[1] as Row).text, 'two, still streaming')

  // A dependency that moved rebuilds the row even when its item is the same.
  const withTools = stableRowNodes(cache, [a, grown], () => 'tools:v2', make)
  assert.notEqual(withTools[0], third[0], 'a changed tool set rebuilds an assistant row')

  // History above the page window is no longer mounted, so its entry is dropped.
  stableRowNodes(cache, [grown], () => null, make)
  assert.deepEqual([...cache.keys()], ['b'])
})

test('an answer the reader has not opened is unread, and opening it is a seen mark', () => {
  const session = { id: 's1', preview: 'x', updatedAt: 10_000, messageCount: 1, isRunning: false }
  assert.equal(isSessionUnread(session, {}, 'w1'), true)
  assert.equal(isSessionUnread(session, { 'w1/s1': 10_000 }, 'w1'), false)
  assert.equal(isSessionUnread(session, { 'w1/s1': 9_500 }, 'w1'), false)
  assert.equal(isSessionUnread(session, { 'w1/s1': 8_000 }, 'w1'), true)
  assert.equal(sessionTitle({ name: '  Named  ', preview: 'preview' }), 'Named')
  assert.equal(sessionTitle({ preview: 'preview' }), 'preview')
  assert.equal(sessionTitle({ preview: '' }), '新对话')
})

test('the install story states what the platform allows', () => {
  assert.equal(installKind(true), 'prompt')
  // Over LAN HTTP there is no install prompt on Android; the sheet must say so.
  assert.equal(installKind(false), 'android-shortcut')
})

/* ------------------------------------------------------------------ *
 * Installable app assets
 * ------------------------------------------------------------------ */

function pngSize(file: string): { width: number; height: number } {
  const bytes = readFileSync(file)
  assert.equal(bytes[0], 0x89, `${file} is a PNG`)
  assert.equal(bytes.toString('ascii', 1, 4), 'PNG')
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

test('the manifest names icons that exist at the sizes it claims', () => {
  const manifestPath = path.join(root, 'public/manifest.webmanifest')
  assert.ok(existsSync(manifestPath), 'manifest exists')
  const manifest = JSON.parse(read('src/remote/public/manifest.webmanifest')) as {
    name: string
    short_name: string
    start_url: string
    scope: string
    display: string
    theme_color: string
    background_color: string
    icons: { src: string; sizes: string; type: string; purpose?: string }[]
  }
  assert.equal(manifest.display, 'standalone')
  assert.equal(manifest.start_url, '/')
  assert.equal(manifest.scope, '/')
  assert.ok(manifest.name.length > 0 && manifest.short_name.length > 0)
  assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i)
  assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i)

  const sizes = new Map<string, { width: number; height: number }>()
  for (const icon of manifest.icons) {
    assert.equal(icon.type, 'image/png')
    const file = path.join(root, 'public', icon.src.replace(/^\//, ''))
    assert.ok(existsSync(file), `${icon.src} exists`)
    const size = pngSize(file)
    const [claimedWidth, claimedHeight] = icon.sizes.split('x').map(Number)
    assert.equal(size.width, claimedWidth, `${icon.src} width matches its declared size`)
    assert.equal(size.height, claimedHeight, `${icon.src} height matches its declared size`)
    sizes.set(icon.src, size)
  }
  assert.ok(sizes.has('/icons/icon-192.png'), 'a 192 icon is declared')
  assert.ok(sizes.has('/icons/icon-512.png'), 'a 512 icon is declared')
  assert.ok(
    manifest.icons.some((icon) => icon.purpose === 'maskable'),
    'Android needs a maskable icon or it crops the mark'
  )

  const touchIcon = path.join(root, 'public/apple-touch-icon.png')
  assert.ok(existsSync(touchIcon), 'iOS looks for the touch icon at the root')
  assert.deepEqual(pngSize(touchIcon), { width: 180, height: 180 })
})

test('the service worker never caches the API and stays inside its origin', () => {
  const source = read('src/remote/public/sw.js')
  assert.match(source, /\/api\//, 'the API is named explicitly')
  assert.match(source, /startsWith\('\/api\/'\)/, 'API requests are passed straight through')
  assert.match(source, /request\.method\s*!==\s*'GET'/, 'writes are never served from a cache')
  // The old check matched `caches.put(request`, which the worker never writes
  // (it uses `cache.put(...)`), so it could never fail. What matters is that no
  // cache write comes before the API bypass, and that the shell is only kept
  // from a successful page.
  const apiBypass = source.indexOf("startsWith('/api/')")
  const firstCacheWrite = source.indexOf('cache.put(')
  assert.ok(apiBypass >= 0, 'the API is named explicitly')
  assert.ok(firstCacheWrite > apiBypass, 'no cache write happens before the API bypass')
  const shellWrite = source.indexOf("cache.put('/', copy)")
  const shellGuard = source.lastIndexOf('response.ok', shellWrite)
  assert.ok(
    shellWrite > 0 && shellGuard > 0 && shellWrite - shellGuard < 200,
    'the shell is only kept from a successful page'
  )
  assert.doesNotMatch(source, /^import |^export /m, 'a classic worker, not a module the page must opt into')
  assert.match(source, /skipWaiting/, 'a new shell takes over without an app-store style update dance')
})

test('the page declares what an installable app needs', () => {
  const html = read('src/remote/index.html')
  assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/)
  assert.match(html, /apple-mobile-web-app-capable"\s+content="yes"/)
  assert.match(html, /apple-mobile-web-app-status-bar-style/)
  assert.match(html, /apple-touch-icon/)
  assert.match(html, /viewport-fit=cover/)
  assert.match(html, /theme-color/)
  assert.match(html, /lang="zh-CN"/)
  // The first frame is painted by a linked stylesheet rather than an inline
  // <style>: the page is served under a strict `style-src 'self'` policy, so a
  // phone on a LAN should not watch a white page while the bundle arrives.
  assert.match(html, /rel="stylesheet" href="\/boot\.css"/)
  assert.doesNotMatch(html, /<style>/)
  const boot = read('src/remote/public/boot.css')
  assert.match(boot, /background:\s*#0f1012/i)
  assert.match(boot, /prefers-color-scheme:\s*light/)
})

/* ------------------------------------------------------------------ *
 * Thumb and viewport rules
 * ------------------------------------------------------------------ */

test('the phone surface keeps a 16px input, 44px targets and a bounded shell', () => {
  const conversation = read('src/remote/src/styles/conversation.css')
  const shell = read('src/remote/src/styles/shell.css')
  const tokens = read('src/remote/src/styles/tokens.css')

  const input = conversation.match(/\.m-composer textarea\s*\{[^}]*\}/)
  assert.ok(input, 'the composer input is styled')
  assert.match(input[0], /font-size:\s*16px/, 'iOS zooms the page on a smaller input')

  const dialogInput = conversation.match(/\.m-dialog-card__form input,\s*\n?\s*\.m-dialog-card__form textarea\s*\{[^}]*\}/)
  assert.ok(dialogInput, 'the dialog answer input is styled')
  assert.match(dialogInput[0], /font-size:\s*16px/)

  const shellRule = shell.match(/\.m-shell\s*\{[^}]*\}/)
  assert.ok(shellRule, 'the shell is styled')
  // `visualViewport` writes the real height on iOS (the keyboard shrinks it
  // without changing `100dvh`); the dvh value is the first-paint fallback.
  assert.match(shellRule[0], /height:\s*var\(--m-viewport-h, 100dvh\)/)
  assert.match(shellRule[0], /overflow:\s*hidden/)
  assert.doesNotMatch(shellRule[0], /min-height:\s*100dvh/)

  assert.match(tokens, /--m-tap:\s*44px/, 'one tap-target token')
  assert.match(shell, /env\(safe-area-inset-top\)/, 'the notch never covers the bar')
  assert.match(conversation, /env\(safe-area-inset-bottom\)/, 'the home indicator never covers the composer')
})

test('a live row keeps one still cue and one breathing dot', () => {
  const conversation = read('src/remote/src/styles/conversation.css')
  const tokens = read('src/remote/src/styles/tokens.css')
  assert.match(tokens, /\.m-dot--live[\s\S]{0,240}animation:/, 'the live dot breathes')
  // The breathing halo behind every running tool's glyph was retired: a running
  // row wears the accent ink on its icon and says its state in its label.
  assert.doesNotMatch(conversation, /\.m-tool__icon--running::before/)
  assert.match(conversation, /\.m-tool__icon--running\s*\{[^}]*color:\s*var\(--m-accent\)/)
  assert.match(conversation, /\.m-tool\[data-status='running'\] \.m-tool__state\s*\{[^}]*var\(--m-accent\)/)
  assert.match(tokens, /prefers-reduced-motion/, 'motion is optional')
})

test('the phone asks for the home screen once, with the old road kept for an older desktop', () => {
  const store = read('src/remote/src/lib/store.ts')
  const api = read('src/remote/src/lib/api.ts')
  assert.match(api, /home\(token: string\): Promise<RemoteHome>/)
  // Both the first connection and a pull to refresh take the one answer.
  assert.match(store, /async loadAccount\(\)[\s\S]*?api\.home\(token\)/)
  assert.match(store, /async refreshHome\(\)[\s\S]*?api\.home\(token\)/)
  // A desktop without the route answers 404, and the three reads it always had
  // remain the fallback: the phone is served by the desktop, and a cached PWA can
  // outlive the build it was installed from.
  assert.match(store, /status === 404[\s\S]*?api\.workspaces\(token\)/)
  assert.match(store, /status === 404[\s\S]*?refreshAllSessions\(\)/)
  assert.match(store, /status === 404[\s\S]*?refreshActivity\(\)/)
  // The single answer fills the same three slices the separate reads did.
  assert.match(store, /const value = home\.value[\s\S]*?workspaces: value\.workspaces[\s\S]*?sessions: value\.sessions[\s\S]*?activity: value\.activity/)
})

test('remote conversation guards duplicate dialog submits, resets paging per thread, and surfaces new-chat failures inline', () => {
  const store = read('src/remote/src/lib/store.ts')
  const conversationView = read('src/remote/src/views/ConversationView.tsx')
  const projectView = read('src/remote/src/views/ProjectView.tsx')

  assert.match(store, /answeringDialog: boolean/)
  assert.match(store, /if \(!token \|\| !dialogId \|\| current\?\.answeringDialog\) return/)
  assert.match(store, /if \(!current\.dialogQueue\.some\(\(dialog\) => dialog\.id === dialogId\)\) return/)
  // The answered id leaves the queue and only that id: the close event usually
  // promotes the next question before the POST returns, and clearing "the
  // head" here used to hide it.
  assert.match(store, /const queue = state\.dialogQueue\.filter\(\(dialog\) => dialog\.id !== dialogId\)/)
  assert.match(store, /dialogQueue: queue, dialog: queue\[0\] \?\? null/)
  assert.match(conversationView, /answerDialog\(workspaceId, sessionId, dialog\.id, response\)/)
  assert.match(store, /patchConversation\(key, \{ answeringDialog: true \}\)/)
  assert.match(store, /startConversationErrors:\s*Record<string, string>/)

  assert.match(conversationView, /busy=\{answering\}/)
  assert.match(conversationView, /olderState\.key === key \? olderState\.pages : 0/)
  assert.match(conversationView, /if \(windowKeyRef\.current !== key\)/)
  assert.match(conversationView, /setOlderState\(\{ key, pages: 0 \}\)/)

  assert.match(projectView, /startError[\s\S]{0,160}?className="m-conv__error" role="alert"/)
})

test('answering one question keeps the next one it just promoted', async () => {
  const saved = useAppStore.getState()
  const realFetch = globalThis.fetch
  const key = 'queue-w/s-1'
  const first = { type: 'remote_dialog_request', id: 'dlg-a', method: 'confirm' }
  const second = { type: 'remote_dialog_request', id: 'dlg-b', method: 'confirm' }
  let release: () => void = () => {}
  try {
    useAppStore.setState({ token: 'queue-token', conversations: {} })
    useAppStore.getState().ensureConversation(key)
    useAppStore.getState().patchConversation(key, {
      dialogQueue: [first, second] as never,
      dialog: first as never
    })
    globalThis.fetch = (() =>
      new Promise((resolve) => {
        release = () => resolve(new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        }))
      })) as typeof fetch
    const answering = useAppStore.getState().answerDialog('queue-w', 's-1', 'dlg-a', { confirmed: true })
    // The desktop broadcasts remote_dialog_closed synchronously inside the
    // POST, so the phone promotes B before the POST resolves.
    useAppStore.getState().patchConversation(key, { dialogQueue: [second] as never, dialog: second as never })
    release()
    await answering
    const state = useAppStore.getState().conversations[key]
    assert.equal(state?.dialog?.id, 'dlg-b', 'the promoted question is not cleared by the answered one')
    assert.deepEqual(state?.dialogQueue.map((dialog) => dialog.id), ['dlg-b'])
  } finally {
    globalThis.fetch = realFetch
    useAppStore.setState({ token: saved.token, conversations: saved.conversations })
  }
})

test('the phone paints a sent message before the wire answers, then lets the echo replace it', () => {
  const store = read('src/remote/src/lib/store.ts')
  const stream = read('src/remote/src/lib/use-conversation.ts')
  // The bubble is a draft-side projection of the send, not a second transcript:
  // it is cleared by Pi's own echo or by the 20-second safety clock using the
  // exact timestamp captured once before patching.
  assert.match(
    store,
    /const at = Date\.now\(\)\s*\n\s*get\(\)\.patchConversation\(key, \{\s*\n\s*sending: true,\s*\n\s*error: '',\s*\n\s*pendingUser: \{ text: trimmed, at, \.\.\.\(images\.length \? \{ images \} : \{\}\) \}/
  )
  assert.match(store, /if \(current\?\.at === at\) get\(\)\.patchConversation\(key, \{ pendingUser: null \}\)\s*\}, 20_000\)/)
  assert.match(store, /if \(shouldClearSubmittedMessage\(draft, text, trimmed\)\) get\(\)\.setDraft\(key, ''\)/)
  assert.match(stream, /event\.type === 'message_start'[\s\S]{0,600}?pendingUser: null/)
  assert.match(stream, /patch\(\{ running: false, runStartedAt: 0, pendingUser: null, dialog: null, dialogQueue: \[\] \}\)/)
  // Runtime state only exists on the apply-now path: an `agent_start` queued
  // behind a frame never started the live clock, and a queued `message_start`
  // never cleared the echoed bubble.
  assert.match(
    stream,
    /event\.type === 'agent_start' \|\|[\s\S]{0,300}?event\.type === 'message_start'/
  )
  // A hidden page paints nothing, so its batch is bounded and flushed on a
  // timer; a pocketed phone stops reconnecting after half a minute.
  assert.match(stream, /MAX_PENDING_EVENTS = 256/)
  assert.match(stream, /HIDDEN_FLUSH_DELAY_MS/)
  assert.match(stream, /HIDDEN_RETRY_PAUSE_MS = 30_000/)
  assert.match(stream, /const hiddenLongEnough =[\s\S]{0,300}?if \(!hiddenLongEnough\) retryTimer = setTimeout\(done, delay\)/)
  // The snapshot's own echo is read through the one content reader, so a prompt
  // stored as a plain string clears the bubble as a block list does.
  assert.match(stream, /function contentText\(content: unknown\): string \{\s*\n\s*if \(typeof content === 'string'\) return content/)
  assert.match(stream, /contentText\(lastUser\.content\)\.trim\(\) === pendingUser\.text/)
  // The first sight of a library is not a column of unread dots: every row the
  // home answer carries is seeded, not only the running ones.
  assert.match(store, /seedSeen\(\[\s*\n\s*\.\.\.Object\.entries\(value\.sessions\)/)
  assert.match(store, /seedSeen\(\[\s*\n\s*\.\.\.Object\.entries\(home\.sessions\)/)
})

test('a render crash shows a screen with a way out instead of a blank page', () => {
  const main = read('src/remote/src/main.tsx')
  const boundary = read('src/remote/src/components/ErrorBoundary.tsx')
  const shellCss = read('src/remote/src/styles/shell.css')
  // A phone has no address bar and no reload button: one uncaught render error
  // used to unmount the tree and leave an empty page under the icon.
  assert.match(main, /<RemoteErrorBoundary>\s*\n\s*<RemoteApp \/>/)
  assert.match(boundary, /static getDerivedStateFromError/)
  assert.match(boundary, /window\.location\.reload\(\)/)
  assert.match(boundary, /重试/)
  assert.match(shellCss, /\.m-crash \{/)
})

test('a conversation the desktop deleted ends the watch instead of reconnecting forever', () => {
  const stream = read('src/remote/src/lib/use-conversation.ts')
  // A 404 is "gone", not "unreachable": the stream would otherwise retry it
  // forever, keeping the banner on "reconnecting" and the phone's radio awake.
  assert.match(stream, /const GONE_MESSAGE = '这个对话已经不存在了。'/)
  assert.match(
    stream,
    /status === 404\) \{\s*\n\s*patch\(\{ stream: 'idle', loading: false, error: GONE_MESSAGE, gone: true \}\)\s*\n\s*useAppStore\.getState\(\)\.setConnection\('online'\)\s*\n\s*return/
  )
  assert.match(stream, /status === 404\) \{\s*\n\s*patch\(\{ loading: false, error: GONE_MESSAGE, gone: true \}\)/)
})

test('the shell is split so typing and streaming do not re-render each other', () => {
  const conversationView = read('src/remote/src/views/ConversationView.tsx')
  const remoteApp = read('src/remote/src/RemoteApp.tsx')
  // One subscriber per concern: items in the transcript, the draft in the dock.
  assert.match(conversationView, /function Transcript\(/)
  assert.match(conversationView, /function ConversationDock\(/)
  assert.match(conversationView, /state\.conversations\[key\]\?\.items/)
  assert.match(conversationView, /state\.drafts\[key\]/)
  assert.match(conversationView, /useStableRows\(/)
  assert.match(conversationView, /const rows = useStableRows\(/)
  // The reading column is a route chunk of its own: a home screen does not
  // download the conversation engine.
  assert.match(
    remoteApp,
    /const ConversationView = lazyView<\{ workspaceId: string; sessionId: string; conversationEpoch: number \}>/
  )
  assert.match(remoteApp, /import\('\.\/views\/ConversationView'\)/)
  // Stop is one round control at the bottom, and also reachable from the bar
  // while the box holds a draft.
  assert.match(conversationView, /data-stop-header/)
})

test('a route chunk that never arrives offers the way back instead of a spinner', () => {
  const lazyView = read('src/remote/src/lib/lazy-view.tsx')
  const shellCss = read('src/remote/src/styles/shell.css')
  // The rejection is a state with a retry, not an unhandled promise: a phone
  // opens a conversation exactly when its network has just changed, and the
  // old shape left the spinner up for as long as the tab lived.
  assert.match(lazyView, /void load\(\)\.then\(\s*\n\s*\(module\) => \{/)
  assert.match(lazyView, /\},\s*\n\s*\(\) => \{\s*\n\s*if \(alive\) setFailed\(true\)/)
  assert.match(lazyView, /setFailed\(false\)/)
  assert.match(lazyView, /setAttempt\(\(value\) => value \+ 1\)/)
  assert.match(lazyView, /对话没能打开。/)
  assert.match(shellCss, /\.m-view-loading--failed \{/)
})

test('the composer is one round control that becomes Stop while the box is empty', () => {
  const composer = read('src/remote/src/components/Composer.tsx')
  assert.match(composer, /const stopMode = running === true && value\.trim\(\)\.length === 0/)
  assert.match(composer, /type=\{stopMode \? 'button' : 'submit'\}/)
  assert.match(composer, /data-stop=\{stopMode \? 'true' : undefined\}/)
  assert.match(composer, /正在停止…/)
  assert.match(composer, /event\.nativeEvent\.isComposing \|\| event\.nativeEvent\.keyCode === 229/)
  assert.match(composer, /Math\.min\(element\.scrollHeight, MAX_HEIGHT_PX\)/)
  assert.match(composer, /m-spinner--dark/)
})

test('the activity clock follows the answer and stops while the page is hidden', () => {
  const polling = read('src/remote/src/lib/use-activity.ts')
  assert.match(polling, /POLL_ACTIVE_MS = 4_000/)
  assert.match(polling, /POLL_IDLE_MS = 12_000/)
  assert.match(polling, /if \(inFlight\) return/)
  assert.match(polling, /document\.addEventListener\('visibilitychange', onVisibility\)/)
  assert.match(polling, /busy \? POLL_ACTIVE_MS : POLL_IDLE_MS/)
})

test('a question docks on the box and accepts the reader\'s own words', () => {
  const dialog = read('src/remote/src/components/DialogCard.tsx')
  // The card is the composer's top half, not a modal over it.
  assert.match(dialog, /className="m-dialog-card"/)
  assert.match(dialog, /placeholder="或写下你的回答…"/)
  assert.match(dialog, /onAnswer\(\{ value: answer \}\)/)
  assert.match(dialog, /setPicked\(null\)[\s\S]{0,80}?setTyped\(''\)/)
  assert.match(dialog, /askChoiceOf\(option\)/)
  assert.match(dialog, /onAnswer\(\{ cancelled: true \}\)/)
})

test('a stale mobile SSE socket is aborted via its per-stream AbortController on resume', () => {
  const stream = read('src/remote/src/lib/use-conversation.ts')
  // A frozen socket while live has no retry timer (`waking === null`); the
  // visibility watchdog must abort the per-attempt controller so the stream
  // tears down and reconnects immediately without waiting out backoff.
  assert.match(stream, /let streamController: AbortController \| null = null/)
  assert.match(stream, /const attempt = new AbortController\(\)/)
  assert.match(stream, /openEventStream\(token, workspace, session, attempt\.signal\)/)
  assert.match(stream, /if \(live && streamController\) \{\s*\n\s*forceReconnect = true\s*\n\s*streamController\.abort\(\)/)
  assert.match(stream, /if \(forceReconnect\) continue/)
})

/* ------------------------------------------------------------------ *
 * Reloading a conversation
 * ------------------------------------------------------------------ */

test('opening a seventh conversation keeps it instead of evicting the one just opened', () => {
  const saved = useAppStore.getState().conversations
  try {
    useAppStore.setState({ conversations: {} })
    for (let index = 1; index <= 6; index += 1) {
      useAppStore.getState().ensureConversation(`trim-w/s-${index}`)
      useAppStore.getState().patchConversation(`trim-w/s-${index}`, { updatedAt: 1_000 + index })
    }
    useAppStore.getState().ensureConversation('trim-w/s-7')
    assert.ok(useAppStore.getState().conversations['trim-w/s-7'], 'the opened conversation survived its own ensure')
    useAppStore.getState().patchConversation('trim-w/s-7', { error: 'landed' })
    assert.equal(
      useAppStore.getState().conversations['trim-w/s-7']?.error,
      'landed',
      'its patches still find it'
    )
    assert.equal(useAppStore.getState().conversations['trim-w/s-1'], undefined, 'the oldest went instead')
  } finally {
    useAppStore.setState({ conversations: saved })
  }
})

test('a reload is a new stream for its conversation, not a re-selection of the route', () => {
  const store = read('src/remote/src/lib/store.ts')
  const stream = read('src/remote/src/lib/use-conversation.ts')
  const conversationView = read('src/remote/src/views/ConversationView.tsx')
  const remoteApp = read('src/remote/src/RemoteApp.tsx')
  const sheet = read('src/remote/src/components/SessionActionsSheet.tsx')

  // The reload token is per conversation. `重新加载` used to call
  // `openConversation` with the route already on screen, which re-selected it,
  // so the SSE stayed open and `/api/session` was never read a second time.
  assert.match(store, /conversationEpoch: number/)
  assert.match(store, /conversationEpoch: current\.conversationEpoch \+ 1/)

  useAppStore.getState().ensureConversation('epoch-w/s-1')
  useAppStore.getState().ensureConversation('epoch-w/s-2')
  assert.equal(useAppStore.getState().conversations['epoch-w/s-1']?.conversationEpoch, 0)
  // A conversation the last read gave up on is retried from the same door.
  useAppStore.getState().patchConversation('epoch-w/s-1', { error: '这个对话已经不存在了。' })
  useAppStore.getState().reloadConversation('epoch-w', 's-1')
  useAppStore.getState().reloadConversation('epoch-w', 's-1')
  const reloaded = useAppStore.getState().conversations['epoch-w/s-1']
  assert.equal(reloaded?.conversationEpoch, 2, 'each reload moves the token')
  assert.equal(reloaded?.loading, true, 'the read in flight says so')
  assert.equal(reloaded?.error, '', 'a stale failure does not survive a reload')
  assert.equal(
    useAppStore.getState().conversations['epoch-w/s-2']?.conversationEpoch,
    0,
    'another conversation is untouched'
  )

  // The sheet's reload is the action, and the route door is gone from it.
  assert.match(sheet, /reloadConversation\(workspaceId, sessionId\)/)
  assert.doesNotMatch(sheet, /openConversation/)

  // The epoch is the stream effect's dependency, so the SSE is torn down and a
  // fresh attempt reads `/api/session` before streaming again.
  assert.match(
    stream,
    /export function useConversationStream\(\s*workspaceId: string \| null,\s*sessionId: string \| null,\s*conversationEpoch: number\s*\)/
  )
  assert.match(stream, /\}, \[token, workspaceId, sessionId, conversationEpoch\]\)/)
  // The shell reads it for the conversation on screen and hands it down.
  assert.match(remoteApp, /state\.conversations\[conversationKey\(/)
  assert.match(remoteApp, /conversationEpoch=\{conversationEpoch\}/)
  // The reading column is remounted through the key, so its page window, scroll
  // position and row cache belong to the read that replaced them.
  assert.match(conversationView, /useConversationStream\(workspaceId, sessionId, conversationEpoch\)/)
  assert.match(conversationView, /key=\{`\$\{key\}:\$\{conversationEpoch\}`\}/)
})

/* ------------------------------------------------------------------ *
 * The connection phase
 * ------------------------------------------------------------------ */

test('a failed home refresh keeps the library it has, and a lost connection is the connection phase', () => {
  const homeView = read('src/remote/src/views/HomeView.tsx')
  const drawer = read('src/remote/src/components/ConversationDrawer.tsx')
  const store = read('src/remote/src/lib/store.ts')
  const remoteApp = read('src/remote/src/RemoteApp.tsx')

  // The error panel is the empty screen's state, not a replacement for a
  // library that loaded: with projects cached the composer still sends in its
  // remembered project, and the drawer still opens them. A failed refresh must
  // not turn either into an error page; the banner says why nothing is moving.
  assert.match(homeView, /: workspacesError \? \(/)
  assert.match(drawer, /: workspacesError && workspaces\.length === 0 \? \(/)

  // A poll that never reached the desktop is "offline"; a 500 is the server
  // talking and must not repaint the app as disconnected.
  assert.equal(isNetworkFailure(new ApiError('无法连接', 0)), true)
  assert.equal(isNetworkFailure(new ApiError('请求失败', 500)), false)
  assert.equal(isNetworkFailure(new Error('boom')), false)

  const activity = between(store, 'async refreshActivity()', 'async refreshHome()')
  assert.match(activity, /isNetworkFailure\(cause\)/)
  assert.match(activity, /connection: 'offline'/)
  // An answer proves the connection, not the project listing: it carries runs,
  // never `workspaces`, so it must not clear the error of a list it did not
  // read. The poll asks for the home listing again when the failure left no
  // rows — the same door the Retry button opens — and one in-flight guard keeps
  // an older desktop's 404 fallback from looping back into the poll.
  assert.doesNotMatch(activity, /workspacesError: ''/)
  assert.match(activity, /recoverHomeIfEmpty\(\)/)
  assert.match(store, /const recoverHomeIfEmpty = \(\): void => \{/)
  assert.match(
    store,
    /if \(!state\.token \|\| state\.workspaces\.length > 0 \|\| !state\.workspacesError \|\| state\.workspacesLoading\) return/
  )
  assert.match(activity, /connection: 'online'/)

  // The window's network switch is registered once by the shell. The only pair
  // used to live inside the conversation stream, so the home screen said
  // "online" after Wi-Fi was lost and never recovered until a chat was opened.
  assert.match(remoteApp, /window\.addEventListener\('online', onOnline\)/)
  assert.match(remoteApp, /window\.addEventListener\('offline', onOffline\)/)
  assert.match(remoteApp, /state\.setConnection\('offline'\)/)
  assert.match(remoteApp, /void state\.refreshActivity\(\)/)
})

/* ------------------------------------------------------------------ *
 * An activity poll and the project listing
 * ------------------------------------------------------------------ */

/** A fetch answer just wide enough for the store's two reads. */
function jsonResponse(body: unknown, init: { status?: number; etag?: string } = {}): Response {
  const status = init.status ?? 200
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(init.etag ? { ETag: init.etag } : {}),
    json: async () => body
  } as unknown as Response
}

/** Let the recovery read (which the poll starts without awaiting) land. */
async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail('the recovery read never landed')
}

test('an activity poll recovers a project list that never loaded instead of clearing its error', async () => {
  const saved = useAppStore.getState()
  const calls: string[] = []
  const previousFetch = globalThis.fetch
  try {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input)
      calls.push(url)
      if (url === '/api/activity') {
        // The common poll after the first answer: nothing it reports changed.
        return jsonResponse({}, { status: 304, etag: 'v1' })
      }
      if (url === '/api/home') {
        return jsonResponse({
          workspaces: [{ id: 'w1', name: 'Pi' }],
          sessions: {
            w1: [{ id: 's1', preview: '你好', updatedAt: 5, messageCount: 1, isRunning: false }]
          },
          activity: { checkedAt: 2, runs: [], workspaces: [] }
        })
      }
      return jsonResponse({ error: 'not found' }, { status: 404 })
    }) as typeof fetch

    // A phone launched before Wi-Fi returned: the home read failed and left no
    // rows, so the home screen is showing the error panel and its Retry.
    useAppStore.setState({
      token: 'recovery-token',
      connection: 'offline',
      workspaces: [],
      workspacesLoading: false,
      workspacesError: '无法加载项目。',
      sessions: {},
      activity: null,
      activityEtag: 'v1'
    })

    await useAppStore.getState().refreshActivity()

    // The poll's own answer proves the connection...
    assert.equal(useAppStore.getState().connection, 'online')
    // ...and the listing the error was about is actually read again, rather
    // than cleared into a false "no projects yet" with the retry gone.
    await waitFor(() => useAppStore.getState().workspaces.length > 0)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(useAppStore.getState().workspaces, [{ id: 'w1', name: 'Pi' }])
    assert.equal(useAppStore.getState().workspacesError, '')
    assert.deepEqual(useAppStore.getState().sessions.w1?.map((session) => session.id), ['s1'])
    assert.ok(calls.includes('/api/home'), 'the failed listing is what the poll re-reads')
  } finally {
    globalThis.fetch = previousFetch
    useAppStore.setState(saved)
  }
})

test('an activity answer never clears a project-listing error it did not read the list for', async () => {
  const saved = useAppStore.getState()
  const calls: string[] = []
  const previousFetch = globalThis.fetch
  try {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input)
      calls.push(url)
      if (url === '/api/activity') {
        return jsonResponse({ checkedAt: 3, runs: [], workspaces: [] }, { etag: 'v2' })
      }
      return jsonResponse({ error: 'not found' }, { status: 404 })
    }) as typeof fetch

    const workspaces = [{ id: 'w1', name: 'Pi' }]
    useAppStore.setState({
      token: 'activity-token',
      connection: 'offline',
      workspaces,
      workspacesLoading: false,
      workspacesError: '刷新失败。',
      activity: null,
      activityEtag: ''
    })

    await useAppStore.getState().refreshActivity()
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.equal(useAppStore.getState().connection, 'online')
    // A 500 from the last home refresh is not answered by a poll of a different
    // endpoint: the error stands until a project read of its own succeeds.
    assert.equal(useAppStore.getState().workspacesError, '刷新失败。')
    assert.deepEqual(useAppStore.getState().workspaces, workspaces)
    assert.deepEqual(calls, ['/api/activity'], 'a list already on screen is not re-read by every poll')
  } finally {
    globalThis.fetch = previousFetch
    useAppStore.setState(saved)
  }
})

/* ------------------------------------------------------------------ *
 * The second wave: a phone that launches, navigates, goes offline, sends a
 * picture, and loses the conversation it is reading
 * ------------------------------------------------------------------ */

test('a paired launch paints the library, not the pairing screen', () => {
  const store = read('src/remote/src/lib/store.ts')
  const shell = read('src/remote/src/RemoteApp.tsx')
  // The token is a synchronous read; the first commit can know the answer.
  assert.match(store, /const initialToken = storage\.readToken\(\)/)
  assert.match(store, /token: initialToken/)
  assert.match(store, /function initialRouteFor\(token: string\): Route/)
  assert.match(store, /return storage\.readLastRoute\(\) \?\? HOME_ROUTE/)
  // The shell only paints the pairing screen when there is really no token.
  assert.match(shell, /!token \? <PairView \/> : null/)
})

test('back pops the screen the reader came from instead of pushing a parent', () => {
  const store = read('src/remote/src/lib/store.ts')
  // A pushed entry remembers its opener; a deep link falls back to the shape.
  assert.match(store, /piFrom: formatRoute\(get\(\)\.route\)/)
  assert.match(store, /window\.history\.pushState\(state, '', hash\)/)
  assert.match(store, /const previous = state\?\.piFrom \? parseRoute\(state\.piFrom\) : null/)
  assert.match(store, /window\.history\.back\(\)/)
  assert.match(store, /get\(\)\.navigate\(parent, \{ replace: true \}\)/)
})

test('an offline launch paints the last library it saw', () => {
  const store = read('src/remote/src/lib/store.ts')
  const storage = read('src/remote/src/lib/storage.ts')
  assert.match(storage, /export function saveHome\(/)
  assert.match(storage, /export function readCachedHome\(/)
  assert.match(storage, /MAX_HOME_CHARS = 500_000/)
  assert.match(store, /const cachedHome = storage\.readCachedHome\(\)/)
  assert.match(store, /storage\.saveHome\(value\)/)
  assert.match(store, /storage\.saveHome\(home\)/)
  // Unpairing forgets the library along with the token.
  assert.match(storage, /export function clearLocalData\(/)
  assert.match(store, /storage\.clearLocalData\(\)/)
})

test('a phone can attach a picture, and the transcript shows it as a picture', () => {
  const composer = read('src/remote/src/components/Composer.tsx')
  const attachments = read('src/remote/src/lib/attachments.ts')
  const message = read('src/remote/src/components/message/MessageItem.tsx')
  const api = read('src/remote/src/lib/api.ts')
  assert.match(composer, /accept="image\/\*"/)
  assert.match(composer, /onAddImages/)
  assert.match(composer, /data:.*base64/)
  // The upload cap matches what a reopened snapshot can carry.
  assert.match(attachments, /MAX_DRAFT_IMAGE_CHARS = 300_000/)
  assert.match(attachments, /prepareAttachments/)
  assert.match(api, /images: MessageImage\[\] = \[\]/)
  assert.match(message, /data-count=\{images\.length\}/)
  assert.match(message, /m-lightbox/)
  // A picture the server did not carry is a caption, not a caret that opens
  // an empty paragraph.
  assert.match(message, /m-thinking--redacted/)
})

test('a deleted conversation ends in the way out, not a composer that can only fail', () => {
  const store = read('src/remote/src/lib/store.ts')
  const view = read('src/remote/src/views/ConversationView.tsx')
  assert.match(store, /gone: boolean/)
  assert.match(store, /if \(get\(\)\.conversations\[key\]\?\.gone\) return false/)
  assert.match(view, /const gone = useAppStore/)
  assert.match(view, /这个对话已在电脑上删除/)
  assert.match(view, /m-conv__gone/)
})

test('a new chat picks its project and lands back in the home composer', () => {
  const home = read('src/remote/src/views/HomeView.tsx')
  const sheet = read('src/remote/src/components/NewChatSheet.tsx')
  const app = read('src/remote/src/RemoteApp.tsx')
  const store = read('src/remote/src/lib/store.ts')
  const storage = read('src/remote/src/lib/storage.ts')
  // The home screen owns the composer; the sheet only chooses its project.
  assert.match(home, /data-compose-target/)
  assert.match(home, /openSheet\('new-chat'\)/)
  assert.match(sheet, /setComposeWorkspace\(workspace\.id\)/)
  assert.match(sheet, /navigate\(HOME_ROUTE\)/)
  assert.doesNotMatch(sheet, /openProject\(/)
  assert.match(app, /sheet === 'new-chat' \? <NewChatSheet \/> : null/)
  // The choice is a preference that survives a relaunch and is forgotten on
  // unpair, along with the rest of that desktop's content.
  assert.match(storage, /export function readComposeWorkspace\(\): string/)
  assert.match(storage, /export function writeComposeWorkspace\(/)
  assert.match(storage, /STORAGE_KEYS\.compose/)
  assert.match(store, /composeWorkspaceId: storage\.readComposeWorkspace\(\)/)
  assert.match(store, /setComposeWorkspace\(workspaceId\) \{/)
})

test('the home screen is one composer with the desktop above it', () => {
  const home = read('src/remote/src/views/HomeView.tsx')
  const machinePill = read('src/remote/src/components/RemoteMachinePill.tsx')
  const css = read('src/remote/src/styles/lists.css')
  // The list is gone from home: the compose box is the page.
  assert.doesNotMatch(home, /data-activity-run/)
  assert.doesNotMatch(home, /data-recent-row/)
  assert.doesNotMatch(home, /data-project-row/)
  assert.match(home, /data-home-compose/)
  assert.match(home, /<RemoteMachinePill/)
  assert.match(machinePill, /data-machine-info/)
  // Pinch-to-zoom is back on the project list, so the pull gesture must
  // ignore a second finger instead of refreshing on release.
  assert.match(home, /event\.touches\.length !== 1/)
  assert.match(home, /data-compose-target/)
  assert.match(home, /<Composer/)
  assert.match(home, /startConversation\(target\.id, draft, outgoing\)/)
  // The computer's readings come from the closed API and the page's own URL.
  assert.match(machinePill, /serverInfo\?\.version/)
  assert.match(machinePill, /serverInfo\?\.machineName/)
  assert.match(machinePill, /window\.location\.host/)
  assert.match(machinePill, /machineLine\(/)
  // The target is remembered across launches and the draft is the project's.
  assert.match(home, /const draftKey = target \? `new\/\$\{target\.id\}` : ''/)
  assert.match(css, /\.m-home__machine\s*\{/)
  assert.match(css, /\.m-machine-pill\s*\{/)
  // Closing the drawer hands the keyboard back to the button that opened it.
  assert.match(home, /drawerButtonRef\.current\?\.focus\(\{ preventScroll: true \}\)/)
})

test('remote machine pill and model/thinking pickers wire cleanly across all composer views', () => {
  const catalog = [
    {
      provider: 'anthropic',
      id: 'claude-sonnet-4',
      key: 'anthropic/claude-sonnet-4',
      name: 'Claude Sonnet 4',
      reasoning: true,
      thinkingLevels: ['off', 'low', 'medium', 'high'] as const
    }
  ]
  assert.equal(formatModelLabel('anthropic/claude-sonnet-4', [...catalog] as never), 'Claude Sonnet 4')
  assert.equal(formatModelLabel('openai/gpt-5', [...catalog] as never), 'gpt-5')
  assert.equal(formatModelLabel(null, [...catalog] as never), '默认模型')

  assert.equal(formatThinkingLabel('default'), '默认')
  assert.equal(formatThinkingLabel(null), '默认')
  assert.equal(formatThinkingLabel('off'), '关')
  assert.equal(formatThinkingLabel('minimal'), '极简')
  assert.equal(formatThinkingLabel('low'), '低')
  assert.equal(formatThinkingLabel('medium'), '中')
  assert.equal(formatThinkingLabel('high'), '高')
  assert.equal(formatThinkingLabel('xhigh'), '极高')

  const app = read('src/remote/src/RemoteApp.tsx')
  const composer = read('src/remote/src/components/Composer.tsx')
  const home = read('src/remote/src/views/HomeView.tsx')
  const project = read('src/remote/src/views/ProjectView.tsx')
  const conversation = read('src/remote/src/views/ConversationView.tsx')
  const modelSheet = read('src/remote/src/components/ModelSheet.tsx')
  const thinkingSheet = read('src/remote/src/components/ThinkingSheet.tsx')

  assert.match(app, /sheet === 'model' \? <ModelSheet \/> : null/)
  assert.match(app, /sheet === 'thinking' \? <ThinkingSheet \/> : null/)
  assert.match(composer, /aboveDock/)
  assert.match(composer, /data-composer-model/)
  assert.match(composer, /data-composer-thinking/)
  for (const view of [home, project, conversation]) {
    assert.match(view, /<RemoteMachinePill/)
    assert.match(view, /openSheet\('model'\)/)
    assert.match(view, /openSheet\('thinking'\)/)
  }
  assert.match(modelSheet, /kind="model"/)
  assert.match(modelSheet, /updateSessionModel/)
  assert.match(modelSheet, /setSelectedModel/)
  assert.match(thinkingSheet, /kind="thinking"/)
  assert.match(thinkingSheet, /updateSessionModel/)
  assert.match(thinkingSheet, /setSelectedThinkingLevel/)
})

test('the conversation drawer groups projects and opens one like the desktop sidebar', () => {
  const drawer = read('src/remote/src/components/ConversationDrawer.tsx')
  const row = read('src/remote/src/components/SessionRow.tsx')
  const css = read('src/remote/src/styles/lists.css')
  assert.match(drawer, /<dialog/)
  assert.match(drawer, /data-drawer\b/)
  assert.match(drawer, /data-drawer-project=\{workspace\.id\}/)
  assert.match(drawer, /aria-expanded=\{open\}/)
  assert.match(drawer, /data-drawer-project-new=\{workspace\.id\}/)
  assert.match(drawer, /hook="drawer"/)
  assert.match(drawer, /if \(event\.target === dialogRef\.current\) onClose\(\)/)
  assert.match(drawer, /drawerProjects\(workspaces, sessions, query\)/)
  assert.match(row, /data-drawer-session=/)
  assert.match(css, /\.m-drawer\s*\{/)
  assert.match(css, /\.m-drawer__panel\s*\{[^}]*width: min\(86vw, 360px\)/)
  // The drawer's search and rows are local projections. A project the home
  // answer capped at 120 rows is the one exception: its full list comes from
  // the store, which reads /api/workspaces/:id/sessions — and only while the
  // group is open or a search runs.
  assert.doesNotMatch(drawer, /api\.(workspaces|home)\(/)
  assert.match(drawer, /sessionsTruncated\[workspace\.id\]/)
  assert.match(drawer, /sessionsError\[workspace\.id\]/)
  assert.match(drawer, /void loadSessions\(workspace\.id\)/)
  // A refresh is a fresh answer: the old list is not kept because it was
  // longer, and a group mounts a page rather than a library.
  const store = read('src/remote/src/lib/store.ts')
  assert.doesNotMatch(store, /sessionsComplete/)
  assert.match(store, /sessionsTruncated: truncated/)
  assert.match(drawer, /DRAWER_PAGE_ROWS/)
  assert.match(drawer, /再显示 /)
})

test('the thumb-sized controls use the one tap token', () => {
  const conversation = read('src/remote/src/styles/conversation.css')
  const send = conversation.match(/\.m-composer__send\s*\{[^}]*\}/)
  assert.ok(send)
  assert.match(send[0], /width: 44px/)
  assert.match(send[0], /height: 44px/)
  const attach = conversation.match(/\.m-composer__attach\s*\{[^}]*\}/)
  assert.ok(attach)
  assert.match(attach[0], /width: 44px/)
  const jump = conversation.match(/\.m-conv__jump\s*\{[^}]*\}/)
  assert.ok(jump)
  assert.match(jump[0], /min-height: var\(--m-tap\)/)
  const shell = read('src/remote/src/styles/shell.css')
  assert.match(shell, /\.m-bar__icon\s*\{[^}]*flex: 0 0 auto/)
  assert.match(shell, /\.m-bar--compact\s*\{[^}]*minmax\(var\(--m-tap\), auto\)/)
})

test('a live stream has a visible-page watchdog and a request deadline', () => {
  const stream = read('src/remote/src/lib/use-conversation.ts')
  const api = read('src/remote/src/lib/api.ts')
  assert.match(stream, /const watchdog = setInterval\(/)
  assert.match(stream, /Date\.now\(\) - lastActivityAt <= STALE_STREAM_MS/)
  assert.match(stream, /forceReconnect = true/)
  assert.match(api, /const REQUEST_TIMEOUT_MS = 20_000/)
  // A snapshot can be a megabyte on a slow public link; its body read gets its
  // own budget now that the deadline covers the body.
  assert.match(api, /const SESSION_TIMEOUT_MS = 60_000/)
  assert.match(api, /SESSION_TIMEOUT_MS\s*\n\s*\)/)
  assert.match(api, /const STREAM_CONNECT_TIMEOUT_MS = 15_000/)
  assert.match(api, /function withDeadline\(/)
  // The snapshot refresh must not fight the live stream for the transcript.
  assert.match(stream, /if \(!live\) void readSnapshot\(\)/)
})

test('remote store avoids reverting desktop models on sendMessage, clears stale catalog selections, and guards concurrent model updates', () => {
  const store = read('src/remote/src/lib/store.ts')
  const conv = read('src/remote/src/lib/use-conversation.ts')
  const api = read('src/remote/src/lib/api.ts')

  // Existing-session sendMessage does not attach cached model/thinkingLevel.
  const sendBlock = store.match(/async sendMessage\([\s\S]*?\n {4}\},/)
  assert.ok(sendBlock, 'sendMessage block found')
  assert.match(sendBlock[0], /await api\.message\(token, workspaceId, sessionId, trimmed, images\)/)
  assert.doesNotMatch(sendBlock[0], /sessionModels\[key\]/)

  // loadModels clears locally persisted selectedModel if no longer in catalog.
  const loadBlock = store.match(/async loadModels\([\s\S]*?\n {4}\},/)
  assert.ok(loadBlock, 'loadModels block found')
  assert.match(loadBlock[0], /models\.some\(\(item\) => item\.key === currentSelected\)/)
  assert.match(loadBlock[0], /writeSelectedModel\(nextSelected\)/)

  // Per-session monotonic sequence guard and partial-failure actual-state sync.
  assert.match(store, /sessionModelRequestSeq/)
  assert.match(store, /sessionModelInFlight/)
  assert.match(store, /cause instanceof ApiError \? cause\.data : undefined/)
  assert.match(api, /readonly data\?: Record<string, unknown>/)

  // Live SSE stream applies remote_session_model immediately.
  assert.match(conv, /event\.type === 'remote_session_model'/)
})

/* ------------------------------------------------------------------ *
 * P1 & P2 remote-client regression suite
 * ------------------------------------------------------------------ */

function createMemoryStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() {
      return data.size
    },
    clear() {
      data.clear()
    },
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null
    },
    key(index: number) {
      return [...data.keys()][index] ?? null
    },
    removeItem(key: string) {
      data.delete(key)
    },
    setItem(key: string, value: string) {
      data.set(key, String(value))
    }
  }
}

function createFakeWindow(initialHash: string) {
  let hash = initialHash
  let historyState: unknown = null
  let backCalls = 0
  const replaceCalls: { state: unknown; url: string }[] = []
  const pushCalls: { state: unknown; url: string }[] = []
  const fakeWindow = {
    location: {
      pathname: '/',
      search: '',
      host: '192.168.1.5:7317',
      protocol: 'http:',
      get hash() {
        return hash
      },
      set hash(value: string) {
        hash = value
      }
    },
    history: {
      get state() {
        return historyState
      },
      replaceState(state: unknown, _title: string, url?: string | URL | null) {
        historyState = state
        const next = String(url ?? '')
        const idx = next.indexOf('#')
        hash = idx >= 0 ? next.slice(idx) : ''
        replaceCalls.push({ state, url: next })
      },
      pushState(state: unknown, _title: string, url?: string | URL | null) {
        historyState = state
        const next = String(url ?? '')
        const idx = next.indexOf('#')
        hash = idx >= 0 ? next.slice(idx) : ''
        pushCalls.push({ state, url: next })
      },
      back() {
        backCalls += 1
      }
    }
  }
  return {
    fakeWindow,
    get backCalls() {
      return backCalls
    },
    replaceCalls,
    pushCalls
  }
}

test('navigate with replace clears history state so standalone PWA back never traps on ProjectView', () => {
  const savedState = useAppStore.getState()
  const savedWindow = globalThis.window
  const savedStorage = globalThis.localStorage
  const env = createFakeWindow('#/p/w1/s/s1')
  try {
    ;(globalThis as unknown as { window: unknown }).window = env.fakeWindow
    ;(globalThis as unknown as { localStorage: unknown }).localStorage = createMemoryStorage()
    useAppStore.setState({
      token: 'tok-back',
      route: { view: 'conversation', workspaceId: 'w1', sessionId: 's1' },
      sheet: null
    })

    // Cold launch has no history.state: Back replaces with ProjectView and
    // must keep history.state null (no fake piFrom pointing back at ConversationView).
    useAppStore.getState().goBack()
    assert.deepEqual(useAppStore.getState().route, { view: 'project', workspaceId: 'w1' })
    assert.equal(env.backCalls, 0)
    assert.equal(env.fakeWindow.history.state, null)

    // Second Back from ProjectView replaces with HomeView instead of calling history.back().
    useAppStore.getState().goBack()
    assert.deepEqual(useAppStore.getState().route, HOME_ROUTE)
    assert.equal(env.backCalls, 0)
    assert.equal(env.fakeWindow.history.state, null)

    // Genuine push DOES stamp piFrom so Back pops via history.back().
    useAppStore.getState().openProject('w1')
    assert.deepEqual(env.fakeWindow.history.state, { piFrom: '#/' })
    useAppStore.getState().goBack()
    assert.equal(env.backCalls, 1)
  } finally {
    ;(globalThis as unknown as { window: unknown }).window = savedWindow
    ;(globalThis as unknown as { localStorage: unknown }).localStorage = savedStorage
    useAppStore.setState(savedState)
  }
})

test('boot retains #pair secret until loadAccount validates token and auto-pairs on 401', async () => {
  const savedState = useAppStore.getState()
  const savedWindow = globalThis.window
  const savedStorage = globalThis.localStorage
  const savedFetch = globalThis.fetch
  const memStorage = createMemoryStorage()
  memStorage.setItem('pi-remote.token', 'revoked-token')
  const env = createFakeWindow('#pair=fresh-secret-xyz')
  const pairBodies: unknown[] = []

  try {
    ;(globalThis as unknown as { window: unknown }).window = env.fakeWindow
    ;(globalThis as unknown as { localStorage: unknown }).localStorage = memStorage
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      const auth = headers.get('Authorization')
      if (url === '/api/pair') {
        pairBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return jsonResponse({
          accessToken: 'repaired-token',
          device: { id: 'd1', name: 'Phone', pairedAt: 1, lastSeenAt: 1 }
        })
      }
      if (auth === 'Bearer revoked-token') {
        return jsonResponse({ error: 'This phone is no longer paired with Pi Desktop.' }, { status: 401 })
      }
      if (url === '/api/status') {
        return jsonResponse({
          name: 'Pi Desktop',
          version: '1.0.0',
          network: 'lan',
          pairedDevices: 1,
          device: { id: 'd1', name: 'Phone', pairedAt: 1, lastSeenAt: 1 }
        })
      }
      if (url === '/api/home') {
        return jsonResponse({
          workspaces: [{ id: 'w1', name: 'App' }],
          sessions: { w1: [] },
          activity: { checkedAt: 1, runs: [], workspaces: [] }
        })
      }
      if (url === '/api/models') {
        return jsonResponse({ models: [], defaultModel: null, defaultThinkingLevel: 'default' })
      }
      return jsonResponse({ error: 'not found' }, { status: 404 })
    }) as typeof fetch

    useAppStore.setState({ booted: false, token: 'revoked-token', pairing: false })
    await useAppStore.getState().boot()

    // Secret was stripped from URL on boot, yet retained and auto-paired after 401.
    assert.equal(env.fakeWindow.location.hash, '#/')
    assert.equal(pairBodies.length, 1)
    assert.equal((pairBodies[0] as { secret?: string }).secret, 'fresh-secret-xyz')
    assert.equal(useAppStore.getState().token, 'repaired-token')
    assert.equal(useAppStore.getState().connection, 'online')
  } finally {
    globalThis.fetch = savedFetch
    ;(globalThis as unknown as { window: unknown }).window = savedWindow
    ;(globalThis as unknown as { localStorage: unknown }).localStorage = savedStorage
    useAppStore.setState(savedState)
  }
})

test('live conversation refresh advances seenAt when visible and markConversationRead never regresses', async () => {
  const savedState = useAppStore.getState()
  const savedFetch = globalThis.fetch
  const savedStorage = globalThis.localStorage
  try {
    ;(globalThis as unknown as { localStorage: unknown }).localStorage = createMemoryStorage()
    globalThis.fetch = (async (input: unknown) => {
      if (String(input) === '/api/workspaces/w1/sessions') {
        return jsonResponse({
          sessions: [{ id: 's1', preview: 'updated', updatedAt: 50_000, messageCount: 2, isRunning: false }]
        })
      }
      return jsonResponse({ error: 'not found' }, { status: 404 })
    }) as typeof fetch

    useAppStore.setState({
      token: 'tok-seen',
      route: { view: 'conversation', workspaceId: 'w1', sessionId: 's1' },
      sessions: {
        w1: [{ id: 's1', preview: 'old', updatedAt: 10_000, messageCount: 1, isRunning: false }]
      },
      seenAt: { 'w1/s1': 10_000 }
    })

    await useAppStore.getState().loadSessions('w1')
    assert.equal(useAppStore.getState().seenAt['w1/s1'], 50_000)
    assert.equal(
      isSessionUnread(useAppStore.getState().sessions.w1![0]!, useAppStore.getState().seenAt, 'w1'),
      false
    )

    // Calling markConversationRead when an older row timestamp is in state must not regress seenAt.
    useAppStore.setState({
      sessions: {
        w1: [{ id: 's1', preview: 'old', updatedAt: 10_000, messageCount: 1, isRunning: false }]
      }
    })
    useAppStore.getState().markConversationRead('w1', 's1')
    assert.equal(useAppStore.getState().seenAt['w1/s1'], 50_000)
  } finally {
    globalThis.fetch = savedFetch
    ;(globalThis as unknown as { localStorage: unknown }).localStorage = savedStorage
    useAppStore.setState(savedState)
  }
})

test('openEventStream converts TimeoutError and network failures into status-0 ApiError', async () => {
  const savedFetch = globalThis.fetch
  try {
    globalThis.fetch = (async () => {
      throw new DOMException('The stream did not answer.', 'TimeoutError')
    }) as typeof fetch
    const ac1 = new AbortController()
    await assert.rejects(
      () => openEventStream('tok', 'w1', 's1', ac1.signal),
      (err: unknown) =>
        err instanceof ApiError && err.status === 0 && err.message === '实时更新没有响应，正在重试。'
    )

    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch')
    }) as typeof fetch
    const ac2 = new AbortController()
    await assert.rejects(
      () => openEventStream('tok', 'w1', 's1', ac2.signal),
      (err: unknown) => err instanceof ApiError && err.status === 0
    )
  } finally {
    globalThis.fetch = savedFetch
  }
})

test('syncRouteFromLocation closes open sheets, unpair clears seenAt/sessionsTruncated/listMemory, and reload clears gone', () => {
  const savedState = useAppStore.getState()
  const savedWindow = globalThis.window
  const savedStorage = globalThis.localStorage
  const env = createFakeWindow('#/p/w1')
  try {
    ;(globalThis as unknown as { window: unknown }).window = env.fakeWindow
    ;(globalThis as unknown as { localStorage: unknown }).localStorage = createMemoryStorage()
    rememberList('project:w1', { query: 'abc', scrollTop: 120 })
    useAppStore.setState({
      token: 'tok-sheet',
      route: { view: 'conversation', workspaceId: 'w1', sessionId: 's1' },
      sheet: 'session-actions',
      seenAt: { 'w1/s1': 1234 },
      sessionsTruncated: { w1: true }
    })

    // Browser Back closes the open sheet so SessionActionsSheet cannot be stranded.
    useAppStore.getState().syncRouteFromLocation()
    assert.deepEqual(useAppStore.getState().route, { view: 'project', workspaceId: 'w1' })
    assert.equal(useAppStore.getState().sheet, null)

    // reloadConversation clears the `gone` flag.
    useAppStore.getState().ensureConversation('w1/s1')
    useAppStore.getState().patchConversation('w1/s1', { gone: true, error: '这个对话已经不存在了。' })
    useAppStore.getState().reloadConversation('w1', 's1')
    assert.equal(useAppStore.getState().conversations['w1/s1']?.gone, false)

    // unpair resets seenAt, sessionsTruncated, and list memory.
    useAppStore.getState().unpair()
    assert.deepEqual(useAppStore.getState().seenAt, {})
    assert.deepEqual(useAppStore.getState().sessionsTruncated, {})
    assert.deepEqual(readListMemory('project:w1'), { query: '', scrollTop: 0 })
  } finally {
    clearListMemory()
    ;(globalThis as unknown as { window: unknown }).window = savedWindow
    ;(globalThis as unknown as { localStorage: unknown }).localStorage = savedStorage
    useAppStore.setState(savedState)
  }
})

test('refreshHome ignores stale 401 after re-pair and offline recovery re-fetches status and models', async () => {
  const savedState = useAppStore.getState()
  const savedFetch = globalThis.fetch
  const savedStorage = globalThis.localStorage
  try {
    ;(globalThis as unknown as { localStorage: unknown }).localStorage = createMemoryStorage()
    let releaseStaleHome: () => void = () => {}
    globalThis.fetch = ((input: unknown) => {
      if (String(input) === '/api/home') {
        return new Promise((resolve) => {
          releaseStaleHome = () => resolve(jsonResponse({ error: 'unauthorized' }, { status: 401 }))
        })
      }
      return Promise.resolve(jsonResponse({ error: 'not found' }, { status: 404 }))
    }) as typeof fetch

    useAppStore.setState({ token: 'old-token', connection: 'online' })
    const inFlight = useAppStore.getState().refreshHome()
    // Re-paired with a fresh token before the stale request rejects with 401.
    useAppStore.setState({ token: 'fresh-token' })
    releaseStaleHome()
    await inFlight
    assert.equal(useAppStore.getState().token, 'fresh-token', 'stale refreshHome 401 must not unpair the new token')

    // Offline boot followed by activity recovery re-fetches /api/status and /api/models.
    let online = false
    const seenUrls: string[] = []
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input)
      seenUrls.push(url)
      if (!online) throw new TypeError('offline')
      if (url === '/api/activity') {
        return jsonResponse({ checkedAt: 2, runs: [], workspaces: [] }, { etag: 'v9' })
      }
      if (url === '/api/status') {
        return jsonResponse({
          name: 'Pi Desktop',
          version: '2.0.0',
          network: 'lan',
          pairedDevices: 2,
          device: { id: 'd1', name: 'Phone', pairedAt: 1, lastSeenAt: 2 }
        })
      }
      if (url === '/api/models') {
        return jsonResponse({
          models: [{ provider: 'anthropic', id: 'claude-sonnet-4', key: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', reasoning: true, thinkingLevels: ['off', 'high'] }],
          defaultModel: 'anthropic/claude-sonnet-4',
          defaultThinkingLevel: 'high'
        })
      }
      if (url === '/api/home') {
        return jsonResponse({
          workspaces: [{ id: 'w1', name: 'App' }],
          sessions: { w1: [] },
          activity: { checkedAt: 2, runs: [], workspaces: [] }
        })
      }
      return jsonResponse({ error: 'not found' }, { status: 404 })
    }) as typeof fetch

    useAppStore.setState({
      token: 'offline-tok',
      serverInfo: null,
      models: [],
      modelsLoaded: false,
      modelsLoading: false,
      workspaces: [{ id: 'w1', name: 'Cached' }],
      workspacesError: '',
      connection: 'connecting'
    })
    await useAppStore.getState().loadAccount()
    await waitFor(() => !useAppStore.getState().modelsLoading)
    assert.equal(useAppStore.getState().serverInfo, null)
    assert.equal(useAppStore.getState().modelsLoaded, false)

    online = true
    await useAppStore.getState().refreshActivity()
    await waitFor(() => useAppStore.getState().serverInfo !== null && useAppStore.getState().modelsLoaded)
    assert.equal(useAppStore.getState().serverInfo?.version, '2.0.0')
    assert.equal(useAppStore.getState().models.length, 1)
    assert.ok(seenUrls.includes('/api/status'))
    assert.ok(seenUrls.includes('/api/models'))
  } finally {
    globalThis.fetch = savedFetch
    ;(globalThis as unknown as { localStorage: unknown }).localStorage = savedStorage
    useAppStore.setState(savedState)
  }
})

test('select DialogCard keeps custom answer input and Cancel usable when options are empty or omitted', () => {
  for (const options of [undefined, [] as string[]]) {
    const html = renderToStaticMarkup(
      createElement(DialogCard, {
        dialog: {
          type: 'remote_dialog_request',
          id: 'sel-no-opts',
          method: 'select',
          title: 'Choose',
          ...(options !== undefined ? { options } : {})
        },
        busy: false,
        onAnswer() {}
      })
    )
    assert.match(html, /placeholder="或写下你的回答…"/)
    assert.match(html, /class="m-dialog-card__cancel"/)
    assert.doesNotMatch(html, /class="m-dialog-card__options"/)
  }
})

test('P1/P2 UI guards hold across composers, drawer, sheets, viewport, lazyView, model pickers, and sw.js', () => {
  const convView = read('src/remote/src/views/ConversationView.tsx')
  const homeView = read('src/remote/src/views/HomeView.tsx')
  const projView = read('src/remote/src/views/ProjectView.tsx')
  const drawer = read('src/remote/src/components/ConversationDrawer.tsx')
  const sheet = read('src/remote/src/components/Sheet.tsx')
  const modelSheet = read('src/remote/src/components/ModelSheet.tsx')
  const thinkingSheet = read('src/remote/src/components/ThinkingSheet.tsx')
  const viewport = read('src/remote/src/lib/viewport.ts')
  const lazy = read('src/remote/src/lib/lazy-view.tsx')
  const sw = read('src/remote/public/sw.js')

  // P1 #23-24: async attachment/send closures guard on active key and re-read store attachments.
  assert.match(convView, /<ConversationDock key=\{key\}/)
  assert.match(projView, /<ProjectComposer key=\{workspaceId\}/)
  for (const view of [convView, homeView, projView]) {
    assert.match(view, /const latest = loadAttachments\(targetKey\)/)
    assert.match(view, /activeKeyRef\.current === targetKey/)
  }

  // P2: conversation views/sheets fall back to desktop defaults (never Home's new-chat prefs)
  // and send { model: nextKey } / { thinkingLevel: level === 'default' ? null : level }.
  assert.doesNotMatch(convView, /selectedModel|selectedThinkingLevel/)
  assert.match(convView, /const activeModelKey = sessionModel\?\.model \?\? defaultModel/)
  assert.match(convView, /const activeThinking = sessionModel\?\.thinkingLevel \?\? defaultThinkingLevel/)
  assert.match(modelSheet, /inConversation \? sessionModel \?\? defaultModel : selectedModel/)
  assert.match(modelSheet, /updateSessionModel\(route\.workspaceId, route\.sessionId, \{ model: nextKey \}\)/)
  assert.match(thinkingSheet, /inConversation\s*\n\s*\? sessionState\?\.model \?\? defaultModel/)
  assert.match(thinkingSheet, /inConversation\s*\n\s*\? sessionState\?\.thinkingLevel \?\? defaultThinkingLevel/)
  assert.match(thinkingSheet, /thinkingLevel: level === 'default' \? null : level/)
  assert.match(convView, /jumpingToBottom\.current = true/)

  // P2: ConversationDrawer seeds collapsed state lazily and gates truncated fetch on seeded.
  assert.match(drawer, /useState<\{ seeded: boolean; collapsed: Set<string> \}>\(\(\) => \{/)
  assert.match(drawer, /if \(!seeded\) return/)
  assert.match(drawer, /snapBackPanel\(\)/)
  assert.match(sheet, /if \(state\?\.claimed\) snapBack\(\)/)

  // P2: pinch-to-zoom viewport guard & lazyView Back/Reload actions.
  assert.match(viewport, /viewport\.scale > 1\.01/)
  assert.match(lazy, /window\.location\.reload\(\)/)
  assert.match(lazy, /state\.goBack\(\)/)

  // P2: sw.js versions/evicts hashed assets and wraps cache writes in event.waitUntil.
  assert.match(sw, /ASSETS_CACHE = 'pi-remote-assets-v2'/)
  assert.match(sw, /MAX_ASSET_ENTRIES/)
  assert.match(sw, /pruneAssets\(/)
  assert.match(sw, /event\.waitUntil\(\s*\n?\s*putAsset\(/)
})

test('mobile tool labels and target summaries cover all Swarm tools without blank rows', () => {
  assert.equal(toolLabel('swarm_spawn'), '创建成员')
  assert.equal(toolLabel('swarm_task'), '指派任务')
  assert.equal(toolLabel('swarm_message'), '留言成员')
  assert.equal(toolLabel('swarm_collect'), '收集结果')
  assert.equal(toolLabel('swarm_status'), '蜂群状态')
  assert.equal(toolLabel('swarm_integrate'), '合入蜂群')
  assert.equal(toolLabel('swarm_revert'), '撤回成员')
  assert.equal(toolLabel('swarm_disband'), '解散蜂群')

  assert.equal(toolFullObject('swarm_spawn', { name: 'alpha', role: 'Write unit tests' }), 'alpha · Write unit tests')
  assert.equal(toolFullObject('swarm_task', { name: 'alpha', task: 'Fix\n  spacing' }), 'alpha · Fix spacing')
  assert.equal(
    toolFullObject('swarm_task', { tasks: [{ name: 'alpha', task: 'Solo task' }] }),
    'alpha · Solo task'
  )
  assert.equal(
    toolFullObject('swarm_task', {
      tasks: [
        { name: 'alpha', task: 'A' },
        { name: 'beta', task: 'B' }
      ],
      backlog: ['C', 'D']
    }),
    '2 项任务 +2 待领 · alpha, beta'
  )
  assert.equal(toolFullObject('swarm_message', { name: 'beta', message: 'Check edge case' }), 'beta · Check edge case')
  assert.equal(
    toolFullObject('swarm_collect', { names: ['alpha', 'beta'], waitMode: 'any' }),
    'alpha, beta · 任意完成'
  )
  assert.equal(toolFullObject('swarm_status', {}), '')
  assert.equal(toolFullObject('swarm_status', { diffOffset: 0 }), 'diff')
  assert.equal(toolFullObject('swarm_status', { diffOffset: 16000 }), 'diff @ 16000')
  assert.equal(
    toolFullObject('swarm_integrate', { head: 'abcdef123456', checks: ['npm test', 'npm run lint'] }),
    'abcdef12 · npm test, npm run lint'
  )
  assert.equal(toolFullObject('swarm_revert', { name: 'alpha' }), 'alpha')
  assert.equal(toolFullObject('swarm_disband', { name: 'alpha' }), 'alpha')
  assert.equal(toolFullObject('swarm_disband', {}), '')
  assert.equal(toolFullObject('read', { path: 'src/index.ts' }), 'src/index.ts')

  const messageItem = read('src/remote/src/components/message/MessageItem.tsx')
  assert.match(messageItem, /toolFullObject as formatToolTarget/)
  assert.match(messageItem, /const object = formatToolTarget\(tool\.toolName, args\)/)
})
