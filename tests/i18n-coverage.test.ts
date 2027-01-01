import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { translate } from '../src/renderer/src/lib/i18n'

/**
 * Every user-facing string a component asks for must have a Chinese reading.
 *
 * The UI is built in English and translated by looking up the exact English
 * text (`translate`/`useT`), so a missing key does not fail: the English string
 * simply stays on screen in the Chinese UI. The terminal panel and the
 * marketplace toast shipped that way. This test walks the renderer's literal
 * `t('…')` calls and compares them with the map, so the next one is caught here
 * rather than by a reader who cannot read the screen.
 */

/** Text that is deliberately identical in both languages. */
const SAME_IN_BOTH = new Set(['MCP', 'CLI', 'Pi CLI', 'tok/s', '简体中文'])

// The suite is bundled into a temp folder before it runs, so the repository is
// found through the process cwd (tests/run.mjs runs it from the project root),
// not through import.meta.url.
const renderer = path.resolve(process.cwd(), 'src', 'renderer', 'src')
const mainProcess = path.resolve(process.cwd(), 'src', 'main')

function translationKeys(): Set<string> {
  const source = readFileSync(path.join(renderer, 'lib', 'i18n.ts'), 'utf8')
  const start = source.indexOf('const zhCN')
  const end = source.indexOf('export function translate', start)
  assert.ok(start >= 0 && end > start, 'the zh-CN map moved; update this test')
  const keys = new Set<string>()
  for (const line of source.slice(start, end).split('\n')) {
    const match = /^\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|([A-Za-z_$][\w$]*))\s*:/.exec(line)
    const raw = match?.[1] ?? match?.[2] ?? match?.[3]
    if (raw) keys.add(raw.replace(/\\(['"\\])/g, '$1'))
  }
  return keys
}

function sourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...sourceFiles(full))
    else if (/\.(ts|tsx)$/.test(entry.name) && entry.name !== 'i18n.ts') files.push(full)
  }
  return files
}

/** Literal keys passed to `t(...)`; a variable or template key cannot be checked here. */
function usedKeys(file: string): string[] {
  const source = readFileSync(file, 'utf8')
  const keys: string[] = []
  for (const match of source.matchAll(/\bt\(\s*(['"])((?:\\.|(?!\1)[^\\])*?)\1\s*[,)]/g)) {
    const key = match[2].replace(/\\(['"\\])/g, '$1')
    if (key) keys.push(key)
  }
  return keys
}

test('every literal UI string has a Chinese translation', () => {
  const translated = translationKeys()
  assert.ok(translated.size > 1500, `the zh-CN map looks truncated (${translated.size} keys)`)
  const missing = new Map<string, string[]>()
  for (const file of sourceFiles(renderer)) {
    for (const key of usedKeys(file)) {
      if (translated.has(key) || SAME_IN_BOTH.has(key)) continue
      const files = missing.get(key) ?? []
      if (!files.includes(path.relative(renderer, file))) files.push(path.relative(renderer, file))
      missing.set(key, files)
    }
  }
  const report = [...missing.entries()]
    .map(([key, files]) => `  ${JSON.stringify(key)} (${files.join(', ')})`)
    .join('\n')
  assert.equal(missing.size, 0, `UI strings with no Chinese translation:\n${report}`)
})

test('a raw JSX text node is a label the reader can read', () => {
  // A text node that never goes through t() has no key, so the literal scan
  // above cannot see it — the Feishu credentials and the provider editor's
  // Base URL shipped that way, English labels beside translated siblings.
  // A raw node that is a sentence (uppercase start, spaces, lowercase
  // letters) is always wrong: it renders English whatever the map holds, so
  // the fix is t() around it, not a map entry beside it. Code words, paths
  // and single terms stay out of this scan by shape (`true` and `sk-…` have
  // no space-separated words). A name that must stay raw in both languages
  // joins the allowlist with a reason.
  const RAW_TEXT_ALLOWLIST = new Set<string>([])
  const raw: string[] = []
  const node = />([A-Z][A-Za-z0-9' ,.:;!?()&/…-]{2,})</g
  for (const file of sourceFiles(renderer)) {
    if (!file.endsWith('.tsx')) continue
    for (const match of readFileSync(file, 'utf8').matchAll(node)) {
      const text = match[1]!.trim()
      if (!/[a-z]{2}/.test(text) || !text.includes(' ')) continue
      if (RAW_TEXT_ALLOWLIST.has(text)) continue
      raw.push(`${path.relative(renderer, file)}: ${text}`)
    }
  }
  assert.deepEqual(raw, [], `JSX text nodes that never reach the translator:\n  ${raw.join('\n  ')}`)
})

/**
 * The shortcuts table renders as `t(entry.label)` and `t(entry.group)`, so the
 * literal scan above cannot see a row: a label renamed without its map entry
 * keeps one English row in a Chinese dialog beside forty translated siblings.
 * `Open or close task status` did — `2ee591b` renamed the rail's row and left
 * `Open or close the task status rail` behind in the map, where nothing read it.
 */
test('every row of the shortcuts table has a Chinese reading', () => {
  const source = readFileSync(path.join(renderer, 'lib', 'shortcuts.ts'), 'utf8')
  const labels = [...source.matchAll(/\blabel:\s*'([^']*)'/g)].map((match) => match[1])
  const groups = [...new Set([...source.matchAll(/\bgroup:\s*'([^']*)'/g)].map((match) => match[1]))]
  assert.ok(
    labels.length >= 40,
    `the scan found ${labels.length} shortcut labels; it is looking at the wrong tree`
  )
  const translated = translationKeys()
  const missing = [...labels, ...groups].filter((key) => !translated.has(key))
  assert.deepEqual(missing, [], `shortcut rows with no Chinese translation:\n  ${missing.join('\n  ')}`)
})

test('a translated string is never left as its own English key', () => {
  // A key mapped to itself is a silent "translation" that changes nothing.
  const source = readFileSync(path.join(renderer, 'lib', 'i18n.ts'), 'utf8')
  const entries = [...source.matchAll(/^\s*'((?:\\.|[^'\\])*)':\s*'((?:\\.|[^'\\])*)',?$/gm)]
  const identical = entries
    .filter(([, key, value]) => key === value && !SAME_IN_BOTH.has(key))
    .map(([, key]) => key)
    .slice(0, 10)
  assert.deepEqual(identical, [], 'these keys translate to themselves')
})

test('main-process messages that reach the UI have a Chinese reading', () => {
  // The main process sends its guard messages as plain English text. They land
  // in toasts and settings that already call translate(), so the map is the
  // only thing that makes them readable — a missing key leaves English text in
  // the middle of a Chinese screen.
  const samples: [string, string][] = [
    ['No project is open.', '当前没有打开的项目。'],
    ['Nothing is staged. Stage a file or include unstaged changes.', '没有已暂存的更改。请先暂存文件，或勾选包含未暂存更改。'],
    ['Fill in the Feishu App ID.', '请填写飞书 App ID。'],
    ['Image prompt is required', '请填写图片提示词']
  ]
  for (const [english, chinese] of samples) assert.equal(translate(english, 'zh-CN'), chinese)
  // Text this project does not own (git, Pi, a provider) is passed through.
  assert.equal(translate('fatal: not a git repository', 'zh-CN'), 'fatal: not a git repository')
  assert.equal(translate('No project is open.', 'en'), 'No project is open.')
})

test('every status reading the main process reports has a Chinese translation', () => {
  // MemorySettings shows the reason a learning run added nothing through
  // t(result.skipped). Five readings were missing from the map and stayed
  // English on a Chinese screen because a literal scan of the renderer cannot
  // see a string that is produced in the main process.
  const readings = new Set<string>()
  for (const file of sourceFiles(mainProcess)) {
    for (const match of readFileSync(file, 'utf8').matchAll(/\bskipped:\s*'((?:\\.|[^'\\])*)'/g)) {
      readings.add(match[1].replace(/\\(['"\\])/g, '$1'))
    }
  }
  assert.ok(readings.size >= 10, `the scan found ${readings.size} status readings; it is looking at the wrong tree`)
  const translated = translationKeys()
  const missing = [...readings].filter((reading) => !translated.has(reading))
  assert.deepEqual(missing, [], `status readings with no Chinese translation:\n  ${missing.join('\n  ')}`)
})

/**
 * The files whose thrown messages are shown on screen: a handler the renderer
 * calls, a control on the composer, the settings pages, a panel. Their errors
 * reach a toast, a banner or a form through `messageOf(error)` and are
 * translated where they are painted, so a missing key is English text in the
 * middle of a Chinese screen.
 *
 * Model-facing tool protocol messages live in `pi/computer-use.ts`,
 * `pi/subagent.ts`, `pi/swarm.ts`'s schema paths and `channels/wechat.ts`'s
 * HTTP replies; those are not sentences for a reader and stay out of this
 * scan. `task-modes.ts` is here because the Goal and Plan controls call it
 * directly.
 */
const MAIN_DOORS = [
  'ipc.ts',
  'settings.ts',
  'sessions.ts',
  'side-chats.ts',
  'scheduled-tasks.ts',
  'mcp.ts',
  'terminal.ts',
  'marketplace.ts',
  'npm-catalog.ts',
  'app-updates.ts',
  'image-generation.ts',
  'providers/network.ts',
  'providers/store.ts',
  'providers/ipc.ts',
  'channels/im-channel-service.ts',
  'pi/supervisor.ts',
  'pi/runtime.ts',
  'pi/task-modes.ts',
  'pi/cli.ts',
  'storage-usage.ts',
  'data-import.ts'
]

function mainDoorMessages(): Map<string, string> {
  const messages = new Map<string, string>()
  const record = (raw: string, file: string): void => {
    const key = raw.replace(/\\(['"\\])/g, '$1')
    // A bare token is a guard, not a sentence a reader meets.
    if (!key.includes(' ')) return
    if (!messages.has(key)) messages.set(key, file)
  }
  for (const rel of MAIN_DOORS) {
    const source = readFileSync(path.join(mainProcess, rel), 'utf8')
    for (const match of source.matchAll(/\bthrow new Error\(\s*'((?:\\.|[^'\\])+)'/g)) record(match[1], rel)
    // Scheduled runs report their failure through `finish(...)`.
    for (const match of source.matchAll(/\bfinish\([^,]+,\s*'error',\s*'((?:\\.|[^'\\])+)'/g)) record(match[1], rel)
    // Channel validation answers with a result object instead of throwing.
    for (const match of source.matchAll(/\breturn\s+\{\s*ok:\s*false\s*,\s*error:\s*'((?:\\.|[^'\\])+)'\s*\}/g)) {
      record(match[1], rel)
    }
  }
  return messages
}

test('a message the main process can put on screen has a Chinese reading', () => {
  const messages = mainDoorMessages()
  assert.ok(messages.size >= 60, `the scan found ${messages.size} messages; it is looking at the wrong tree`)
  const translated = translationKeys()
  const missing = [...messages].filter(([message]) => !translated.has(message))
  assert.deepEqual(
    missing,
    [],
    `main-process messages with no Chinese translation:\n${missing
      .map(([message, file]) => `  ${JSON.stringify(message)} (${file})`)
      .join('\n')}`
  )
})

/** A message a main process builds around a value cannot be a key. */
test('a main-process message with a value keeps its reading', () => {
  assert.equal(
    translate('The chat folder must be an absolute path: C:\\work', 'zh-CN'),
    '对话文件夹必须是绝对路径：C:\\work'
  )
  assert.equal(
    translate('You can create up to 200 scheduled tasks.', 'zh-CN'),
    '最多只能创建 200 个定时任务。'
  )
  assert.equal(
    translate('Image generation failed (HTTP 502): upstream is down', 'zh-CN'),
    '图片生成失败（HTTP 502）：upstream is down'
  )
  assert.equal(
    translate('Unfinished checklist steps 2, 3. Verify them and sync desktop_todo, or report blocked if you cannot proceed.', 'zh-CN'),
    '清单中第 2, 3 步尚未完成。请验证后更新清单，无法继续时请说明阻碍。'
  )
  // The wording this project does not own still passes through untouched.
  assert.equal(translate('fatal: not a git repository', 'zh-CN'), 'fatal: not a git repository')
})

test('a toast built from a literal cannot stay English', () => {
  // `showToast` is the one door that translates at paint time rather than at
  // the call site, so the literal-`t()` scan above cannot see these. A tone
  // passes first in the marketplace's own helper; that argument is not a
  // message.
  const TONES = new Set(['success', 'error', 'warning', 'info'])
  const toasts = new Map<string, string>()
  for (const file of sourceFiles(renderer)) {
    for (const match of readFileSync(file, 'utf8').matchAll(/\bshowToast\(\s*'((?:\\.|[^'\\])+)'/g)) {
      const key = match[1].replace(/\\(['"\\])/g, '$1')
      if (TONES.has(key)) continue
      if (!toasts.has(key)) toasts.set(key, path.relative(renderer, file))
    }
  }
  assert.ok(toasts.size >= 20, `the scan found ${toasts.size} toast messages; it is looking at the wrong tree`)
  const translated = translationKeys()
  const missing = [...toasts].filter(([message]) => !translated.has(message))
  assert.deepEqual(
    missing,
    [],
    `toast messages with no Chinese translation:\n${missing
      .map(([message, file]) => `  ${JSON.stringify(message)} (${file})`)
      .join('\n')}`
  )
})

test('Wave 3 dynamic patterns and shared static keys translate in zh-CN', () => {
  const staticSamples = [
    'Pi stopped before the run finished',
    'Could not rename that conversation',
    'The installer did not take over. Retry, or open the download page.',
    'The diagram is empty.',
    'The diagram could not be rendered.',
    'Show end',
    'Show first lines',
    'tool panel',
    'tool card',
    'Mermaid diagram',
    'Markdown',
    'Failed to render {scope}',
    'Copy error',
    'Could not update that goal',
    'This conversation is already open in another Pi Desktop process.',
    'Git is not installed or could not be found on PATH.',
    'Git timed out while reading the repository.',
    'Git output exceeded the size limit.',
    'Could not read git status.',
    'Could not read the previous version from git.',
    'Remote access could not bind to a local network address. Check your network connection and try again.'
  ]
  for (const key of staticSamples) {
    assert.notEqual(translate(key, 'zh-CN'), key, `${key} must translate in zh-CN`)
  }

  assert.equal(translate('Keep running when closed', 'zh-CN'), '关闭窗口后继续运行')
  assert.equal(
    translate('When composing messages, keep code, Markdown, and tables as plain text only', 'zh-CN'),
    '编写消息时，将代码、Markdown 和表格仅保留为纯文本'
  )
  assert.equal(
    translate('Choose whether pressing Enter sends or inserts a new line', 'zh-CN'),
    '选择按 Enter 键是发送消息还是换行'
  )

  // Dynamic patterns: retry, extension error, compaction/branch summary, reasoning effort, provider store, ports.
  assert.equal(
    translate('Retrying (attempt 2/?) — rate limit, next try in 5s', 'zh-CN'),
    '正在重试（第 2/? 次），速率限制，5 秒后再试'
  )
  assert.equal(
    translate('Retrying (attempt 1/3) — transient error', 'zh-CN'),
    '正在重试（第 1/3 次）— 临时错误'
  )
  assert.equal(translate('Retry failed: still rate limited', 'zh-CN'), '重试结束：仍在速率限制中')
  assert.equal(translate('Retry failed: timeout', 'zh-CN'), '重试失败：超时')
  assert.equal(translate('Retry failed: HTTP 503', 'zh-CN'), '重试失败：HTTP 503')
  assert.equal(translate('Extension error: boom', 'zh-CN'), '扩展错误：boom')
  assert.equal(translate('Context compacted — summary', 'zh-CN'), '上下文已压缩 — 摘要')
  assert.equal(translate('Context compacted — kept API design', 'zh-CN'), '上下文已压缩 — kept API design')
  assert.equal(translate('Branch summary — explored option A', 'zh-CN'), '分支摘要 — explored option A')
  assert.equal(translate('Reasoning effort: high', 'zh-CN'), '推理强度：高')
  assert.equal(
    translate('Could not read models.json. Check its JSON before editing providers.', 'zh-CN'),
    '无法读取 models.json。编辑提供商前请先检查其 JSON 格式。'
  )
  assert.equal(translate('contextWindow must be a positive integer', 'zh-CN'), '上下文长度必须是正整数')
  assert.equal(translate('WeChat channel settings are required.', 'zh-CN'), '请填写微信频道设置。')
  assert.equal(
    translate('Remote access could not bind its local port (port 8765) because it is already in use.', 'zh-CN'),
    '远程访问无法绑定本地端口（端口 8765），该端口已被占用。'
  )
  assert.equal(
    translate('Permission denied while starting the remote access server (port 80). Check firewall or port permissions.', 'zh-CN'),
    '启动远程访问服务时权限不足（端口 80），请检查防火墙或端口权限。'
  )
})

test('Wave 4 shared static keys and dynamic patterns translate in zh-CN', () => {
  const staticSamples = [
    'Reference image',
    'Only image files can be added as references',
    'Could not reach the image gateway',
    'Image generation timed out',
    'Image generation was cancelled',
    'Output directory escapes the project',
    'Refusing to write outside the project',
    'The gateway returned no images',
    'Image generation failed',
    'Could not update setting',
    'No models configured yet',
    'Open Models settings',
    'Set up a model provider in Settings to start chatting.',
    'Copy URL',
    'URL copied',
    'Zoom in',
    'Zoom out',
    'Reset zoom',
    'Stop loading',
    'Copy image',
    'Image copied',
    'Could not copy the image',
    'Double-click to reset width',
    'Could not open the picture',
    'Another project already uses this primary folder.',
    'Another project already uses this folder.',
    'Another window is running this task.',
    'Could not send your response',
    'Pi resolves this on its own in 1 second',
    '1 second',
    'second'
  ]
  for (const key of staticSamples) {
    assert.notEqual(translate(key, 'zh-CN'), key, `${key} must translate in zh-CN`)
  }

  assert.equal(translate('Image generation failed (HTTP 502)', 'zh-CN'), '图片生成失败（HTTP 502）')
  assert.equal(
    translate('Image generation failed (HTTP 503): service unavailable', 'zh-CN'),
    '图片生成失败（HTTP 503）：service unavailable'
  )
  assert.equal(
    translate('Image gateway HTTP 502: bad gateway', 'zh-CN'),
    '图片生成服务返回 HTTP 502：bad gateway'
  )
  assert.equal(
    translate('Image generation failed: fetch failed', 'zh-CN'),
    '图片生成失败：无法连接图片生成服务'
  )
  assert.equal(
    translate('Image generation failed: The gateway returned no images', 'zh-CN'),
    '图片生成失败：图片生成服务没有返回图片'
  )
  assert.equal(translate('Pi resolves this on its own in 1 second', 'zh-CN'), 'Pi 将在 1 秒后自动处理')
  assert.equal(translate('Pi resolves this on its own in 12 seconds', 'zh-CN'), 'Pi 将在 12 秒后自动处理')
  assert.equal(translate('5 seconds', 'zh-CN'), '5 秒')
})
