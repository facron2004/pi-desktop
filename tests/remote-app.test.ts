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
import { stableRowNodes } from '../src/remote/src/lib/stable-rows'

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
  assert.match(shellRule[0], /height:\s*100dvh/)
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
  assert.match(store, /if \(!token \|\| !dialog \|\| current\?\.answeringDialog\) return/)
  assert.match(store, /patchConversation\(key, \{ answeringDialog: true \}\)/)
  assert.match(store, /startConversationErrors:\s*Record<string, string>/)

  assert.match(conversationView, /busy=\{answering\}/)
  assert.match(conversationView, /olderState\.key === key \? olderState\.pages : 0/)
  assert.match(conversationView, /if \(windowKeyRef\.current !== key\)/)
  assert.match(conversationView, /setOlderState\(\{ key, pages: 0 \}\)/)

  assert.match(projectView, /startError[\s\S]{0,160}?className="m-conv__error" role="alert"/)
})

test('the phone paints a sent message before the wire answers, then lets the echo replace it', () => {
  const store = read('src/remote/src/lib/store.ts')
  const stream = read('src/remote/src/lib/use-conversation.ts')
  // The bubble is a draft-side projection of the send, not a second transcript:
  // it is cleared by Pi's own echo or by the 20-second safety clock.
  assert.match(store, /pendingUser:\s*\{ text: trimmed, at: Date\.now\(\) \}/)
  assert.match(store, /if \(current\?\.at === at\) get\(\)\.patchConversation\(key, \{ pendingUser: null \}\)\s*\}, 20_000\)/)
  assert.match(store, /if \(shouldClearSubmittedMessage\(draft, text, trimmed\)\) get\(\)\.setDraft\(key, ''\)/)
  assert.match(stream, /event\.type === 'message_start'[\s\S]{0,600}?pendingUser: null/)
  assert.match(stream, /patch\(\{ running: false, runStartedAt: 0, pendingUser: null, dialog: null \}\)/)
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
    /status === 404\) \{\s*\n\s*patch\(\{ stream: 'idle', loading: false, error: GONE_MESSAGE \}\)\s*\n\s*useAppStore\.getState\(\)\.setConnection\('online'\)\s*\n\s*return/
  )
  assert.match(stream, /status === 404\) \{\s*\n\s*patch\(\{ loading: false, error: GONE_MESSAGE \}\)/)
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
  assert.match(remoteApp, /const ConversationView = lazyView<\{ workspaceId: string; sessionId: string \}>/)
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
