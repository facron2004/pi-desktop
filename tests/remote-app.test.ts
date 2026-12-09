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
import { formatDuration, formatRelative, previewLine, remoteToolStatusLabel, shouldClearSubmittedMessage, toolLabel } from '../src/remote/src/lib/format'
import { formatRoute, HOME_ROUTE, parentRoute, parseRoute, routeEquals } from '../src/remote/src/lib/route'
import {
  conversationKey,
  isSessionUnread,
  recentSessions,
  runningRows,
  sessionTitle,
  splitConversationKey
} from '../src/remote/src/lib/store'
import { installKind } from '../src/remote/src/lib/mobile'

const read = (rel: string): string => readFileSync(path.resolve(process.cwd(), rel), 'utf8')
const root = path.resolve(process.cwd(), 'src/remote')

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

  assert.deepEqual(runningRows(null), [])
  const runs = [
    { workspaceId: 'w1', sessionId: 'a', preview: 'a', isRunning: true, waitingForDesktop: false, updatedAt: 1 },
    { workspaceId: 'w1', sessionId: 'b', preview: 'b', isRunning: false, waitingForDesktop: true, updatedAt: 5 }
  ]
  assert.deepEqual(runningRows({ checkedAt: 0, runs, workspaces: [] }).map((run) => run.sessionId), ['b', 'a'])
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
  assert.match(boot, /background:\s*#14161a/i)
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
  assert.match(shellRule[0], /height:\s*100dvh/)
  assert.match(shellRule[0], /overflow:\s*hidden/)
  assert.doesNotMatch(shellRule[0], /min-height:\s*100dvh/)

  assert.match(tokens, /--m-tap:\s*44px/, 'one tap-target token')
  assert.match(shell, /env\(safe-area-inset-top\)/, 'the notch never covers the bar')
  assert.match(conversation, /env\(safe-area-inset-bottom\)/, 'the home indicator never covers the composer')
})

test('no stylesheet reintroduces a spinner where a breathing dot belongs', () => {
  const conversation = read('src/remote/src/styles/conversation.css')
  const tokens = read('src/remote/src/styles/tokens.css')
  assert.match(tokens, /\.m-dot--live[\s\S]{0,240}animation:/, 'the live dot breathes')
  assert.match(conversation, /\.m-tool__icon--running::before[\s\S]{0,200}animation:/, 'a running tool wears the halo')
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
  assert.match(store, /if \(!token \|\| !dialog \|\| current\?\.answeringDialog\) return/)
  assert.match(store, /patchConversation\(key, \{ answeringDialog: true \}\)/)
  assert.match(store, /startConversationErrors:\s*Record<string, string>/)

  assert.match(conversationView, /busy=\{Boolean\(conversation\?\.answeringDialog\)\}/)
  assert.match(conversationView, /olderState\.key === key \? olderState\.pages : 0/)
  assert.match(conversationView, /if \(windowKeyRef\.current !== key\)/)
  assert.match(conversationView, /setOlderState\(\{ key, pages: 0 \}\)/)

  assert.match(projectView, /startError[\s\S]{0,160}?className="m-conv__error" role="alert"/)
})
