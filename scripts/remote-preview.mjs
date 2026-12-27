#!/usr/bin/env node
/**
 * The phone app's local preview: the real built bundle in `out/remote` plus a
 * mock of the HTTP API `src/main/remote-access.ts` exposes.
 *
 *   node scripts/remote-preview.mjs            # serve on 127.0.0.1:4173
 *   node scripts/remote-preview.mjs --check    # print the pair URL, build nothing
 *
 * `npm run build:remote` writes `out/remote`; this server serves that directory
 * the way the real one does — doc §5.1's allowlist, MIME table, Cache-Control
 * rules and security headers — so a layout that loads here is a layout the
 * phone can load. The API is fabricated: three projects, a transcript that
 * exercises Markdown, a fenced code block, thinking, tool rows and a 300-line
 * bash output, one scripted live run, one blocking dialog and an activity
 * answer that carries a running and a waiting conversation.
 *
 * Nothing here touches Pi, the desktop window or the network, which is what
 * lets `output/audit/check-remote-app.mjs` drive the real page in a plain
 * Electron shell. The page pairs itself: the printed pair URL carries
 * `#pair=preview`, and `POST /api/pair` accepts any non-empty secret.
 *
 *   PI_REMOTE_PREVIEW_PORT   port to bind on 127.0.0.1 (default 4173)
 */
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const uiDirectory = path.join(root, 'out', 'remote')

const PREVIEW_TOKEN = 'preview-token'
const PAIR_SECRET = 'preview'
const DEVICE = { id: 'preview-phone', name: '预览手机', pairedAt: Date.now() }
const SERVER_VERSION = '0.0.0-preview'
const MACHINE_NAME = process.env.PI_REMOTE_PREVIEW_MACHINE || 'Feng-Laptop'
const MAX_NAME_CHARS = 120
const HEARTBEAT_MS = 20_000
const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh'])
const DEFAULT_MODEL = 'anthropic/claude-sonnet-4'
const DEFAULT_THINKING_LEVEL = 'medium'

const PREVIEW_MODELS = [
  {
    provider: 'anthropic',
    id: 'claude-sonnet-4',
    key: 'anthropic/claude-sonnet-4',
    name: 'Claude Sonnet 4',
    reasoning: true,
    thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high']
  },
  {
    provider: 'anthropic',
    id: 'claude-opus-4',
    key: 'anthropic/claude-opus-4',
    name: 'Claude Opus 4',
    reasoning: true,
    thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh']
  },
  {
    provider: 'openai',
    id: 'gpt-5',
    key: 'openai/gpt-5',
    name: 'GPT-5',
    reasoning: true,
    thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh']
  },
  {
    provider: 'google',
    id: 'gemini-2.5-pro',
    key: 'google/gemini-2.5-pro',
    name: 'Gemini 2.5 Pro',
    reasoning: true,
    thinkingLevels: ['off', 'low', 'medium', 'high']
  },
  {
    provider: 'deepseek',
    id: 'deepseek-chat',
    key: 'deepseek/deepseek-chat',
    name: 'DeepSeek V3',
    reasoning: false,
    thinkingLevels: ['off']
  }
]

const requestedPort = Number.parseInt(process.env.PI_REMOTE_PREVIEW_PORT ?? '4173', 10)
const previewPort = Number.isFinite(requestedPort) && requestedPort >= 0 ? requestedPort : 4173

/* ------------------------------------------------------------------ static */

/**
 * doc §5.1: the only paths the shell is served from, and how long each may be
 * cached. `index.html`, the manifest and the worker carry no hash, so they must
 * be revalidated; hashed assets are immutable; icons keep a day.
 */
const UI_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon'
}
const UI_DEFAULT_MIME = 'application/octet-stream'
const UI_NO_STORE = 'no-store'
const UI_IMMUTABLE = 'public, max-age=31536000, immutable'
const UI_DAILY = 'public, max-age=86400'
const NOT_BUILT = 'The mobile interface is not built yet.'

/** The allowlist, as a path relative to `out/remote`, or null. */
function uiFile(pathname) {
  if (pathname === '/' || pathname === '/index.html') return 'index.html'
  if (pathname === '/manifest.webmanifest') return 'manifest.webmanifest'
  if (pathname === '/sw.js') return 'sw.js'
  if (pathname === '/favicon.svg') return 'favicon.svg'
  if (pathname === '/boot.css') return 'boot.css'
  if (pathname === '/apple-touch-icon.png') return 'apple-touch-icon.png'
  const asset = /^\/assets\/([\w.-]+)$/.exec(pathname)
  if (asset) return `assets/${asset[1]}`
  const icon = /^\/icons\/([\w.-]+)$/.exec(pathname)
  if (icon) return `icons/${icon[1]}`
  return null
}

function uiCacheControl(relative) {
  if (relative === 'index.html' || relative === 'manifest.webmanifest' || relative === 'sw.js') {
    return UI_NO_STORE
  }
  if (relative.startsWith('assets/')) return UI_IMMUTABLE
  return UI_DAILY
}

/* ------------------------------------------------------------------ errors */

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}

/* ----------------------------------------------------------------- fixtures */

const MINUTE = 60_000
const NOW = Date.now()

/**
 * The three projects the preview shows, in the shape `/api/workspaces` answers
 * (`icon` and `iconColor` are the same fields a real workspace carries).
 */
const WORKSPACES = [
  { id: 'preview-desktop', name: 'Pi Desktop', icon: '🖥️', iconColor: 'blue' },
  { id: 'preview-design', name: '设计稿同步', icon: '🎨', iconColor: 'purple' },
  { id: 'preview-scripts', name: '本地脚本', icon: '🧰', iconColor: 'green' }
]

/**
 * A 300-line build log, one of the two long tool results the fixture keeps so
 * the transcript's paging can be checked. Deliberately under 16k characters:
 * the real server truncates a single string at `MAX_REMOTE_STRING`, and a
 * fixture that only fits because the preview skips the sanitiser would teach
 * the wrong lesson.
 */
const BUILD_LOG = Array.from({ length: 300 }, (_, index) => {
  const line = String(index + 1).padStart(3, '0')
  const chunk = (index % 9) + 1
  const modules = (index % 40) + 1
  return `${line}  ✓ built chunk ${chunk} (${modules} modules)`
}).join('\n')

/**
 * The sessions of one project. `scenario` is the preview's own bookkeeping:
 * `transcript` is the reading fixture, `dialog` gets the blocking question,
 * `running`/`waiting` are what `/api/activity` reports, `plain` is short.
 */
const SESSIONS = {
  'preview-desktop': [
    {
      id: 'audit-transcript',
      name: '登录超时排查',
      preview: '帮我看看登录为什么会超时',
      updatedAt: NOW - 2 * MINUTE,
      messageCount: 10,
      model: 'claude-sonnet-4',
      scenario: 'transcript'
    },
    {
      id: 'audit-dialog',
      name: '发布前检查',
      preview: '把这次改动整理成发布清单',
      updatedAt: NOW - 26 * MINUTE,
      messageCount: 6,
      model: 'gpt-5',
      scenario: 'dialog'
    },
    {
      id: 'audit-changelog',
      name: '整理 CHANGELOG',
      preview: '这一版的条目按时间排一下',
      updatedAt: NOW - 3 * 60 * MINUTE,
      messageCount: 4,
      model: 'claude-sonnet-4',
      scenario: 'plain'
    }
  ],
  'preview-design': [
    {
      id: 'design-review',
      name: '第二轮视觉走查',
      preview: '把暗色下的对比度再检查一遍',
      updatedAt: NOW - 12 * MINUTE,
      messageCount: 5,
      model: 'gpt-5',
      scenario: 'plain'
    },
    {
      id: 'design-assets',
      name: '图标导出',
      preview: '把新图标导出成三种尺寸',
      updatedAt: NOW - 5 * 60 * MINUTE,
      messageCount: 3,
      scenario: 'waiting'
    }
  ],
  'preview-scripts': [
    {
      id: 'scripts-backup',
      name: '备份脚本',
      preview: '每天凌晨同步一次照片目录',
      updatedAt: NOW - 40 * MINUTE,
      messageCount: 6,
      model: 'claude-sonnet-4',
      scenario: 'running'
    },
    {
      id: 'scripts-cleanup',
      name: '清理旧日志',
      preview: '只保留最近两周的日志文件',
      updatedAt: NOW - 2 * 60 * MINUTE,
      messageCount: 2,
      scenario: 'plain'
    }
  ]
}

const COMPACTION_SUMMARY = '保留了登录超时的定位过程、网关配置和构建日志，省略了前面的环境搭建讨论。'

/** The reading fixture: one conversation that scrolls and exercises every row. */
function transcriptFixture(base) {
  const at = (offset) => base + offset
  return [
    {
      role: 'user',
      content: [{ type: 'text', text: '帮我看看登录为什么会超时。用户点登录后要等十几秒，最后报 504。' }],
      timestamp: at(0)
    },
    {
      role: 'assistant',
      content: [
        {
          type: 'thinking',
          thinking: '先确认超时发生在哪一层：网关、前端 fetch，还是登录接口自己的查询。'
        },
        {
          type: 'text',
          text: [
            '## 先定位超时发生在哪一层',
            '',
            '登录链路上有三处可能把请求拖垮：',
            '',
            '1. 网关（Nginx）的 `proxy_read_timeout` 只有 8 秒',
            '2. 前端 `fetch` 没有取消，用户重复点击会叠加请求',
            '3. 登录接口本身要访问两次数据库',
            '',
            '| 位置 | 当前值 | 建议值 |',
            '| --- | --- | --- |',
            '| 网关读超时 | `8s` | `30s` |',
            '| 前端超时 | 无 | `15s` |',
            '| 登录查询 | 2 次 | 1 次 |',
            '',
            '核心常量是 `LOGIN_TIMEOUT_MS`，相关实现见 [登录实现](https://example.com/src/main/auth.ts)。',
            '**先改网关**，它是最先断开的那一段。',
            '',
            '```ts',
            'const LOGIN_TIMEOUT_MS = 30_000',
            '',
            'export async function login(input: LoginInput): Promise<Session> {',
            '  const user = await users.findByEmail(input.email)',
            '  if (!user || !await verifyPassword(input.password, user.hash)) {',
            "    throw new Error('Invalid credentials')",
            '  }',
            '  return sessions.open(user.id)',
            '}',
            '```'
          ].join('\n')
        }
      ],
      timestamp: at(1_000),
      model: 'claude-sonnet-4',
      durationMs: 3_400
    },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: '我先读一下网关的配置，确认超时到底是哪一条：' },
        { type: 'toolCall', id: 'call_read_gateway', name: 'read', arguments: { path: 'deploy/nginx.conf' } }
      ],
      timestamp: at(5_000)
    },
    {
      role: 'toolResult',
      toolCallId: 'call_read_gateway',
      toolName: 'read',
      content: [
        {
          type: 'text',
          text: [
            'server {',
            '  listen 443 ssl;',
            '  server_name pi.example.com;',
            '',
            '  # 登录请求要等两次查询，8 秒不够。',
            '  proxy_read_timeout 8s;',
            '  proxy_send_timeout 8s;',
            '}'
          ].join('\n')
        }
      ],
      isError: false,
      durationMs: 420,
      timestamp: at(6_000)
    },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: '网关确实是 8 秒。再跑一次构建，确认改动之后没有别的阻塞：' },
        {
          type: 'toolCall',
          id: 'call_bash_build',
          name: 'bash',
          arguments: { command: 'npm run build -- --report', timeout: 120_000 }
        }
      ],
      timestamp: at(7_000)
    },
    {
      role: 'toolResult',
      toolCallId: 'call_bash_build',
      toolName: 'bash',
      content: [{ type: 'text', text: BUILD_LOG }],
      details: { exitCode: 0, durationMs: 18_200 },
      isError: false,
      durationMs: 18_200,
      timestamp: at(26_000)
    },
    {
      role: 'compactionSummary',
      summary: COMPACTION_SUMMARY,
      timestamp: at(27_000)
    },
    {
      role: 'user',
      content: [{ type: 'text', text: '把修复步骤整理成清单，我照着改。' }],
      timestamp: at(30_000)
    },
    {
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: [
            '## 修复清单',
            '',
            '- [ ] `deploy/nginx.conf`：`proxy_read_timeout` 改成 `30s`',
            '- [ ] `src/main/auth.ts`：两次查询合成一次',
            '- [ ] 前端 `fetch` 加 `AbortSignal.timeout(15_000)`',
            '- [ ] 用 `curl -w "%{time_total}"` 复测一次',
            '',
            '改完网关后先只重启 Nginx，不要一起重启应用：',
            '',
            '```bash',
            'sudo nginx -t && sudo systemctl reload nginx',
            '```'
          ].join('\n')
        }
      ],
      timestamp: at(31_000),
      model: 'claude-sonnet-4',
      durationMs: 2_100
    },
    {
      role: 'user',
      content: [{ type: 'text', text: '顺便把这次的结论写进 CHANGELOG。' }],
      timestamp: at(34_000)
    },
    {
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: [
            '我写了一条，放在「修复」一节：',
            '',
            '> 登录超时：网关读超时从 8 秒放宽到 30 秒，登录查询合并为一次。',
            '',
            '这样下一个人遇到同样的 504，能从 CHANGELOG 找到原因。',
            '如果你希望它挂在某个版本号下面，告诉我版本号，我再挪过去。'
          ].join('\n')
        }
      ],
      timestamp: at(35_000),
      model: 'claude-sonnet-4',
      durationMs: 1_500
    }
  ]
}

/** A short conversation for the sessions that are not the reading fixture. */
function plainFixture(base, topic) {
  return [
    {
      role: 'user',
      content: [{ type: 'text', text: topic }],
      timestamp: base
    },
    {
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: `我先按「${topic}」看一下现状，稍后把结论写在这里。\n\n- 第一件事是确认范围\n- 第二件事是改完复测`
        }
      ],
      timestamp: base + 2_000,
      model: 'claude-sonnet-4'
    }
  ]
}

function sessionsOf(workspaceId) {
  return SESSIONS[workspaceId] ?? []
}

function conversationKey(workspaceId, sessionId) {
  return `${workspaceId}/${sessionId}`
}

function findSession(workspaceId, sessionId) {
  return sessionsOf(workspaceId).find((session) => session.id === sessionId)
}

/**
 * Everything the preview remembers between requests: the transcript each
 * conversation has grown to, whether it is running, and which blocking dialog
 * is waiting for an answer.
 */
const state = {
  messages: new Map(),
  running: new Map(),
  dialogs: new Map(),
  names: new Map(),
  models: new Map(),
  thinkingLevels: new Map(),
  streams: new Set(),
  scripted: new Set()
}

function normalizePreviewModel(raw) {
  if (!raw || typeof raw !== 'string') return DEFAULT_MODEL
  const trimmed = raw.trim()
  if (!trimmed) return DEFAULT_MODEL
  if (trimmed.includes('/')) return trimmed
  const found = PREVIEW_MODELS.find((item) => item.id === trimmed)
  return found ? found.key : trimmed
}

function validateModelSpec(value) {
  if (typeof value !== 'string' || !value || value.length > 200 || /[\u0000-\u001f\u007f\s]/.test(value)) {
    return null
  }
  const slash = value.indexOf('/')
  if (slash <= 0 || slash >= value.length - 1) return null
  const provider = value.slice(0, slash)
  const modelId = value.slice(slash + 1)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(provider) || modelId.startsWith('-') || modelId.includes('..')) {
    return null
  }
  return `${provider}/${modelId}`
}

function messagesFor(workspaceId, sessionId) {
  const key = conversationKey(workspaceId, sessionId)
  const existing = state.messages.get(key)
  if (existing) return existing
  const session = findSession(workspaceId, sessionId)
  const base = (session?.updatedAt ?? NOW) - 10 * MINUTE
  let messages
  if (session?.scenario === 'transcript') {
    messages = transcriptFixture(base)
  } else if (session?.scenario === 'dialog') {
    messages = plainFixture(base, '发布前把这次改动整理成一份检查清单。')
  } else {
    messages = plainFixture(base, session?.preview ?? '继续上一轮的讨论。')
  }
  state.messages.set(key, messages)
  return messages
}

function sessionName(workspaceId, session) {
  return state.names.get(conversationKey(workspaceId, session.id)) ?? session.name
}

/** `/api/workspaces` and the activity answer both need the session list. */
function remoteSessions(workspaceId) {
  return sessionsOf(workspaceId)
    .map((session) => {
      const key = conversationKey(workspaceId, session.id)
      const model = state.models.get(key) ?? session.model
      return {
        id: session.id,
        name: sessionName(workspaceId, session),
        preview: session.preview,
        updatedAt: session.updatedAt,
        messageCount: session.messageCount,
        ...(model ? { model } : {}),
        isRunning: state.running.get(key) === true
      }
    })
    .sort((left, right) => right.updatedAt - left.updatedAt)
}

/**
 * `/api/activity`: one project reports a session that is running, another a run
 * waiting for the desktop — the two states the home screen's first section
 * exists for.
 */
function activityPayload() {
  const checkedAt = Date.now()
  const runs = []
  const workspaces = []
  for (const workspace of WORKSPACES) {
    const sessions = sessionsOf(workspace.id)
    let running = 0
    let updatedAt = null
    for (const session of sessions) {
      const key = conversationKey(workspace.id, session.id)
      const isRunning = state.running.get(key) ?? session.scenario === 'running'
      const waitingForDesktop = state.dialogs.has(key) || session.scenario === 'waiting'
      if (isRunning) running += 1
      if (updatedAt === null || session.updatedAt > updatedAt) updatedAt = session.updatedAt
      if (!isRunning && !waitingForDesktop) continue
      runs.push({
        workspaceId: workspace.id,
        sessionId: session.id,
        name: sessionName(workspace.id, session),
        preview: session.preview,
        isRunning,
        waitingForDesktop,
        updatedAt: session.updatedAt
      })
    }
    workspaces.push({ id: workspace.id, sessions: sessions.length, running, updatedAt })
  }
  runs.sort((left, right) => right.updatedAt - left.updatedAt)
  return { checkedAt, runs: runs.slice(0, 20), workspaces }
}

/* -------------------------------------------------------------- live script */

/**
 * One assistant reply, streamed as deltas. Chinese prose, Markdown and a fenced
 * code block, so a streamed answer goes through the same Markdown path a real
 * one does.
 */
const LIVE_TEXT = [
  '我先把网关的超时和登录查询一起改掉。',
  '',
  '## 改动范围',
  '',
  '- `deploy/nginx.conf`：`proxy_read_timeout` 8s → 30s',
  '- `src/main/auth.ts`：两次查询合成一次',
  '',
  '```ts',
  'export const LOGIN_TIMEOUT_MS = 30_000',
  '```',
  '',
  '改完我会再跑一次构建。'
].join('\n')

/**
 * Split the reply into small deltas. A provider that sends one paragraph in one
 * delta is a different code path on the page, so the scripted run sends the
 * shape a real provider does.
 */
function liveDeltas(text, size = 16) {
  const chunks = []
  for (let index = 0; index < text.length; index += size) chunks.push(text.slice(index, index + size))
  return chunks
}

const LIVE_DIALOG = {
  type: 'remote_dialog_request',
  id: 'preview-dialog-1',
  method: 'select',
  title: '发布前要跑哪一组检查？',
  message: '这条提问来自预览 mock：真实环境里它由扩展提出，会一直阻塞 agent，直到有人回答。',
  options: ['只跑单元测试', '单元测试 + 类型检查', '全部（含端到端）'],
  placeholder: '也可以直接写下你要跑的检查'
}

function writeStream(stream, event) {
  if (stream.response.writableEnded || stream.response.destroyed) return
  stream.response.write(`event: pi\ndata: ${JSON.stringify(event)}\n\n`)
}

function schedule(stream, delay, action) {
  const timer = setTimeout(() => {
    stream.timers.delete(timer)
    if (stream.response.writableEnded || stream.response.destroyed) return
    action()
  }, delay)
  timer.unref?.()
  stream.timers.add(timer)
}

/**
 * The scripted live run.
 *
 * Timeline: the run starts immediately, streams its reply, runs one tool, and
 * settles at twelve seconds — long enough that a reader (and the audit's stop
 * check) sees it running. The designated dialog session gets a blocking
 * question at eight seconds instead of a settle: a dialog that arrives after
 * the run ended would be cleared by the settle in the page's own state machine.
 */
function startScript(stream) {
  const key = stream.key
  const scenario = findSession(stream.workspaceId, stream.sessionId)?.scenario
  const messageTimestamp = Date.now()

  state.running.set(key, true)
  schedule(stream, 300, () => {
    writeStream(stream, { type: 'agent_start' })
  })
  schedule(stream, 420, () => {
    writeStream(stream, {
      type: 'message_start',
      message: { role: 'assistant', content: [], timestamp: messageTimestamp }
    })
  })
  schedule(stream, 500, () => {
    writeStream(stream, {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_start', contentIndex: 0 }
    })
  })
  const deltas = liveDeltas(LIVE_TEXT)
  deltas.forEach((delta, index) => {
    schedule(stream, 560 + index * 90, () => {
      writeStream(stream, {
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta }
      })
    })
  })
  const textEndsAt = 560 + deltas.length * 90 + 120
  schedule(stream, textEndsAt, () => {
    writeStream(stream, {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: LIVE_TEXT }
    })
  })
  schedule(stream, textEndsAt + 60, () => {
    const message = {
      role: 'assistant',
      content: [{ type: 'text', text: LIVE_TEXT }],
      timestamp: messageTimestamp,
      model: 'preview/mock'
    }
    writeStream(stream, { type: 'message_end', message })
    messagesFor(stream.workspaceId, stream.sessionId).push(message)
  })
  schedule(stream, textEndsAt + 220, () => {
    writeStream(stream, {
      type: 'tool_execution_start',
      toolCallId: 'call_live_read',
      toolName: 'read',
      args: { path: 'deploy/nginx.conf' }
    })
  })
  schedule(stream, textEndsAt + 1_400, () => {
    writeStream(stream, {
      type: 'tool_execution_end',
      toolCallId: 'call_live_read',
      toolName: 'read',
      result: { content: [{ type: 'text', text: 'proxy_read_timeout 8s;\nproxy_send_timeout 8s;' }] },
      isError: false,
      durationMs: 1_180
    })
  })

  if (scenario === 'dialog') {
    schedule(stream, 8_000, () => {
      if (state.dialogs.has(key)) return
      state.dialogs.set(key, LIVE_DIALOG)
      writeStream(stream, LIVE_DIALOG)
    })
    return
  }

  schedule(stream, 12_000, () => {
    state.running.set(key, false)
    writeStream(stream, { type: 'agent_settled', aborted: false })
  })
}

function closeStream(stream) {
  for (const timer of stream.timers) clearTimeout(timer)
  stream.timers.clear()
  if (stream.heartbeat) clearInterval(stream.heartbeat)
  state.streams.delete(stream)
}

/** Push one event to every open stream of a conversation. */
function broadcast(workspaceId, sessionId, event) {
  const key = conversationKey(workspaceId, sessionId)
  for (const stream of state.streams) {
    if (stream.key !== key) continue
    writeStream(stream, event)
  }
}

/* -------------------------------------------------------------- http helpers */

function setSecurityHeaders(response) {
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('X-Frame-Options', 'DENY')
  response.setHeader('Referrer-Policy', 'no-referrer')
  response.setHeader('Cache-Control', 'no-store')
  // doc §5.1's CSP. The real server lists the same sources without the
  // `manifest-src`/`worker-src` entries, which fall back to `default-src` there,
  // so the two allow exactly the same things.
  response.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
  )
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

async function serveUi(pathname, response) {
  const relative = uiFile(pathname)
  if (!relative) return false
  const rootDirectory = path.resolve(uiDirectory)
  const file = path.resolve(rootDirectory, relative)
  if (!file.startsWith(`${rootDirectory}${path.sep}`)) return false
  try {
    const content = await readFile(file)
    response.writeHead(200, {
      'Content-Type': UI_MIME[path.extname(file).toLowerCase()] ?? UI_DEFAULT_MIME,
      'Cache-Control': uiCacheControl(relative)
    })
    response.end(content)
    return true
  } catch {
    throw new HttpError(404, NOT_BUILT)
  }
}

function requireToken(request) {
  const header = request.headers.authorization ?? ''
  const match = /^Bearer (.+)$/.exec(header)
  if (!match || match[1] !== PREVIEW_TOKEN) {
    throw new HttpError(401, 'This phone is not paired with Pi Desktop.')
  }
}

/**
 * A browser sends `Origin` on every POST; a script driving the preview may not.
 * A mismatched origin is refused exactly as the real server does, an absent one
 * is allowed so `curl` and the audit can post without minting a browser header.
 */
function requireSameOrigin(request) {
  const origin = request.headers.origin
  if (!origin) return
  const host = request.headers.host
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    throw new HttpError(403, 'A same-origin request is required.')
  }
  if (!host || parsed.protocol !== 'http:' || parsed.host.toLowerCase() !== host.toLowerCase()) {
    throw new HttpError(403, 'A same-origin request is required.')
  }
}

async function readJson(request, maxBytes = 64 * 1024) {
  const chunks = []
  let length = 0
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += bytes.length
    if (length > maxBytes) throw new HttpError(413, 'Request body is too large.')
    chunks.push(bytes)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid')
    return value
  } catch {
    throw new HttpError(400, 'Invalid JSON request.')
  }
}

function requireWorkspace(workspaceId) {
  const workspace = WORKSPACES.find((item) => item.id === workspaceId)
  if (!workspace) throw new HttpError(404, 'Project not found.')
  return workspace
}

function requireSession(workspaceId, sessionId) {
  requireWorkspace(workspaceId)
  if (!sessionId) throw new HttpError(400, 'Conversation id is required.')
  const session = findSession(workspaceId, sessionId)
  if (!session) throw new HttpError(404, 'Conversation not found in this project.')
  return session
}

/* ------------------------------------------------------------------- routes */

function openEventStream(url, response) {
  const workspaceId = url.searchParams.get('workspaceId') ?? ''
  const sessionId = url.searchParams.get('sessionId') ?? ''
  requireSession(workspaceId, sessionId)
  const key = conversationKey(workspaceId, sessionId)

  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    Connection: 'keep-alive',
    'Cache-Control': 'no-cache, no-transform'
  })
  response.write('retry: 2000\n\n')

  const stream = {
    key,
    workspaceId,
    sessionId,
    response,
    timers: new Set(),
    heartbeat: undefined
  }
  stream.heartbeat = setInterval(() => {
    if (response.writableEnded || response.destroyed) {
      closeStream(stream)
      return
    }
    response.write(': keep-alive\n\n')
  }, HEARTBEAT_MS)
  stream.heartbeat.unref?.()
  state.streams.add(stream)
  response.on('close', () => closeStream(stream))

  // The scripted run plays once per conversation: a reconnecting phone should
  // not duplicate a transcript the previous connection already grew.
  if (!state.scripted.has(key)) {
    state.scripted.add(key)
    startScript(stream)
  }
}

async function sessionPayload(url) {
  const workspaceId = url.searchParams.get('workspaceId') ?? ''
  const sessionId = url.searchParams.get('sessionId') ?? ''
  const session = requireSession(workspaceId, sessionId)
  const key = conversationKey(workspaceId, sessionId)
  const messages = messagesFor(workspaceId, sessionId)
  const pendingDialog = state.dialogs.get(key) ?? null
  const model = state.models.has(key) ? state.models.get(key) : normalizePreviewModel(session.model)
  const thinkingLevel = state.thinkingLevels.has(key)
    ? state.thinkingLevels.get(key)
    : DEFAULT_THINKING_LEVEL
  return {
    messages,
    truncated: false,
    isRunning: state.running.get(key) === true,
    waitingForDesktop: pendingDialog !== null,
    pendingDialog,
    model,
    thinkingLevel
  }
}

async function sendMessage(request, response) {
  requireSameOrigin(request)
  const body = await readJson(request, 1024 * 1024)
  const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
  let sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
  const text = typeof body.message === 'string' ? body.message.trim() : ''
  if (!text) throw new HttpError(400, 'Enter a message to send.')
  let requestedModel
  if (Object.prototype.hasOwnProperty.call(body, 'model') && body.model !== undefined) {
    requestedModel = validateModelSpec(body.model)
    if (!requestedModel) throw new HttpError(400, 'Invalid model specification.')
  }
  let requestedThinking
  if (Object.prototype.hasOwnProperty.call(body, 'thinkingLevel') && body.thinkingLevel !== undefined) {
    if (typeof body.thinkingLevel !== 'string' || !THINKING_LEVELS.has(body.thinkingLevel)) {
      throw new HttpError(400, 'Invalid thinking level.')
    }
    requestedThinking = body.thinkingLevel
  }
  requireWorkspace(workspaceId)

  const created = !sessionId
  if (created) {
    // A brand-new conversation: the real server answers with the id Pi minted,
    // and the next snapshot can read it. The preview registers one too, or the
    // page would navigate to a session that answers 404.
    sessionId = `preview-new-${Date.now().toString(36)}`
    const list = SESSIONS[workspaceId] ?? (SESSIONS[workspaceId] = [])
    list.unshift({
      id: sessionId,
      name: text.slice(0, 24),
      preview: text.slice(0, 80),
      updatedAt: Date.now(),
      messageCount: 1,
      model: requestedModel ?? DEFAULT_MODEL,
      scenario: 'plain'
    })
    // A new conversation has no history, not even the fixture prompt: the
    // message below is the first thing in it.
    state.messages.set(conversationKey(workspaceId, sessionId), [])
  }
  requireSession(workspaceId, sessionId)

  const key = conversationKey(workspaceId, sessionId)
  if (requestedModel) state.models.set(key, requestedModel)
  if (requestedThinking) state.thinkingLevels.set(key, requestedThinking)
  const activeModel = state.models.get(key) ?? DEFAULT_MODEL

  const messages = messagesFor(workspaceId, sessionId)
  const userMessage = { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() }
  messages.push(userMessage)
  const reply = {
    role: 'assistant',
    content: [
      {
        type: 'text',
        text: `收到你的消息（预览 mock）：${text}\n\n真实环境里这条回复来自 Pi，这里由 \`POST /api/message\` 经 SSE 回放。`
      }
    ],
    timestamp: Date.now() + 1,
    model: activeModel
  }
  messages.push(reply)

  state.running.set(key, true)
  const replyText = reply.content[0].text
  const deltas = liveDeltas(replyText, 12)
  const streams = [...state.streams].filter((stream) => stream.key === key)
  broadcast(workspaceId, sessionId, { type: 'message_start', message: userMessage })
  broadcast(workspaceId, sessionId, { type: 'message_end', message: userMessage })
  broadcast(workspaceId, sessionId, { type: 'agent_start' })
  broadcast(workspaceId, sessionId, {
    type: 'message_start',
    message: { role: 'assistant', content: [], timestamp: reply.timestamp }
  })
  for (const stream of streams) {
    deltas.forEach((delta, index) => {
      schedule(stream, 40 + index * 40, () => {
        writeStream(stream, {
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta }
        })
      })
    })
    schedule(stream, 40 + deltas.length * 40 + 80, () => {
      writeStream(stream, { type: 'message_end', message: reply })
    })
  }
  // The run settles whether or not a stream was open: a new conversation
  // navigates to its page after this response, and a row left running forever
  // is the preview's own bug, not Pi's.
  setTimeout(() => {
    state.running.set(key, false)
    broadcast(workspaceId, sessionId, { type: 'agent_settled', aborted: false })
  }, 40 + deltas.length * 40 + 120)
  sendJson(response, 200, { ok: true, ...(created ? { sessionId } : {}) })
}

async function stopSession(request, response) {
  requireSameOrigin(request)
  const body = await readJson(request)
  const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
  requireSession(workspaceId, sessionId)
  const key = conversationKey(workspaceId, sessionId)
  state.running.set(key, false)
  broadcast(workspaceId, sessionId, {
    type: 'client_notice',
    level: 'info',
    text: '已停止运行（预览 mock）。'
  })
  broadcast(workspaceId, sessionId, { type: 'agent_settled', aborted: true })
  sendJson(response, 200, { ok: true })
}

async function answerDialog(request, response) {
  requireSameOrigin(request)
  const body = await readJson(request, 1024 * 1024)
  const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
  const dialogId = typeof body.id === 'string' ? body.id : ''
  const raw = body.response
  if (!dialogId) throw new HttpError(400, 'A dialog id is required.')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'A dialog response object is required.')
  }
  requireSession(workspaceId, sessionId)
  const key = conversationKey(workspaceId, sessionId)
  if (state.dialogs.get(key)?.id !== dialogId) {
    throw new HttpError(409, 'This question has already been answered.')
  }
  state.dialogs.delete(key)
  broadcast(workspaceId, sessionId, { type: 'remote_dialog_closed', id: dialogId })
  sendJson(response, 200, { ok: true })
}

async function renameSession(request, response) {
  requireSameOrigin(request)
  const body = await readJson(request)
  const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
  const raw = typeof body.name === 'string' ? body.name : ''
  const name = raw.trim()
  if (!name) throw new HttpError(400, 'Enter a name for this conversation.')
  if (name.length > MAX_NAME_CHARS) throw new HttpError(400, 'That name is too long.')
  requireSession(workspaceId, sessionId)
  state.names.set(conversationKey(workspaceId, sessionId), name)
  sendJson(response, 200, { ok: true, name })
}

async function updateSessionModel(request, response) {
  requireSameOrigin(request)
  const body = await readJson(request)
  const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
  const hasModel = Object.prototype.hasOwnProperty.call(body, 'model') && body.model !== undefined
  const hasThinking = Object.prototype.hasOwnProperty.call(body, 'thinkingLevel') && body.thinkingLevel !== undefined
  if (!hasModel && !hasThinking) throw new HttpError(400, 'Specify a model or thinking level.')

  let nextModel
  if (hasModel) {
    if (body.model === null) nextModel = DEFAULT_MODEL
    else {
      const parsed = validateModelSpec(body.model)
      if (!parsed) throw new HttpError(400, 'Invalid model specification.')
      nextModel = parsed
    }
  }
  let nextThinking
  if (hasThinking) {
    if (body.thinkingLevel === null) nextThinking = DEFAULT_THINKING_LEVEL
    else if (typeof body.thinkingLevel === 'string' && THINKING_LEVELS.has(body.thinkingLevel)) {
      nextThinking = body.thinkingLevel
    } else {
      throw new HttpError(400, 'Invalid thinking level.')
    }
  }

  const session = requireSession(workspaceId, sessionId)
  const key = conversationKey(workspaceId, sessionId)
  if (hasModel) state.models.set(key, nextModel)
  if (hasThinking) state.thinkingLevels.set(key, nextThinking)
  const model = state.models.get(key) ?? normalizePreviewModel(session.model)
  const thinkingLevel = state.thinkingLevels.get(key) ?? DEFAULT_THINKING_LEVEL
  sendJson(response, 200, { ok: true, model, thinkingLevel })
}

async function handleRequest(request, response) {
  setSecurityHeaders(response)
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? '127.0.0.1'}`)

  if (request.method === 'GET' && await serveUi(url.pathname, response)) return

  if (request.method === 'POST' && url.pathname === '/api/pair') {
    requireSameOrigin(request)
    const body = await readJson(request)
    const secret = typeof body.secret === 'string' ? body.secret : ''
    const deviceName = typeof body.deviceName === 'string' ? body.deviceName : ''
    if (!secret) throw new HttpError(401, 'This pairing code has expired or was already used.')
    const device = { ...DEVICE, name: deviceName || DEVICE.name }
    sendJson(response, 200, { accessToken: PREVIEW_TOKEN, device })
    return
  }

  requireToken(request)

  if (request.method === 'GET' && url.pathname === '/api/status') {
    sendJson(response, 200, {
      name: 'Pi Desktop',
      version: SERVER_VERSION,
      machineName: MACHINE_NAME,
      device: DEVICE,
      pairedDevices: 1,
      capabilities: { activity: true, rename: true }
    })
    return
  }

  if (request.method === 'GET' && url.pathname === '/api/models') {
    sendJson(response, 200, {
      models: PREVIEW_MODELS,
      defaultModel: DEFAULT_MODEL,
      defaultThinkingLevel: DEFAULT_THINKING_LEVEL
    })
    return
  }

  if (request.method === 'GET' && url.pathname === '/api/activity') {
    sendJson(response, 200, activityPayload())
    return
  }

  if (request.method === 'GET' && url.pathname === '/api/home') {
    // The real server answers the home screen in one body; the preview used to
    // 404 here, which meant every audit exercised the three-read fallback
    // instead of the road the phone actually takes.
    const sessions = {}
    for (const workspace of WORKSPACES) sessions[workspace.id] = remoteSessions(workspace.id)
    sendJson(response, 200, { workspaces: WORKSPACES, sessions, activity: activityPayload() })
    return
  }

  if (request.method === 'GET' && url.pathname === '/api/workspaces') {
    sendJson(response, 200, { workspaces: WORKSPACES })
    return
  }

  const workspaceSessions = /^\/api\/workspaces\/([^/]+)\/sessions$/.exec(url.pathname)
  if (request.method === 'GET' && workspaceSessions) {
    const workspaceId = decodeURIComponent(workspaceSessions[1])
    requireWorkspace(workspaceId)
    sendJson(response, 200, { sessions: remoteSessions(workspaceId) })
    return
  }

  if (request.method === 'GET' && url.pathname === '/api/session') {
    sendJson(response, 200, await sessionPayload(url))
    return
  }

  if (request.method === 'GET' && url.pathname === '/api/events') {
    openEventStream(url, response)
    return
  }

  if (request.method === 'POST' && url.pathname === '/api/message') {
    await sendMessage(request, response)
    return
  }

  if (request.method === 'POST' && url.pathname === '/api/stop') {
    await stopSession(request, response)
    return
  }

  if (request.method === 'POST' && url.pathname === '/api/dialog') {
    await answerDialog(request, response)
    return
  }

  if (request.method === 'POST' && url.pathname === '/api/session/name') {
    await renameSession(request, response)
    return
  }

  if (request.method === 'POST' && url.pathname === '/api/session/model') {
    await updateSessionModel(request, response)
    return
  }

  throw new HttpError(404, 'Remote endpoint not found.')
}

/* --------------------------------------------------------------------- main */

function previewOrigin(port) {
  return `http://127.0.0.1:${port}`
}

async function checkBuild() {
  try {
    const index = await readFile(path.join(uiDirectory, 'index.html'), 'utf8')
    const assets = [...index.matchAll(/\/assets\/([\w.-]+)/g)].map((match) => match[1])
    console.log(`remote preview: out/remote is built (index.html, ${assets.length} asset references)`)
  } catch {
    console.error('remote preview: out/remote/index.html is missing.')
    console.error('remote preview: run `npm run build:remote` first, then start the preview again.')
    process.exitCode = 1
    return
  }
  console.log(`remote preview: pair URL ${previewOrigin(previewPort)}/#pair=${PAIR_SECRET}`)
}

if (process.argv.includes('--check')) {
  await checkBuild()
} else {
  let built = true
  try {
    await readFile(path.join(uiDirectory, 'index.html'))
  } catch {
    built = false
  }
  if (!built) {
    console.error('remote preview: out/remote/index.html is missing.')
    console.error('remote preview: run `npm run build:remote` first, then start the preview again.')
    process.exit(1)
  }

  const server = createServer((request, response) => {
    void handleRequest(request, response).catch((error) => {
      if (response.headersSent) {
        response.end()
        return
      }
      const status = error instanceof HttpError ? error.status : 500
      const message = error instanceof HttpError ? error.message : 'Remote request failed.'
      if (status === 500) console.error('remote preview: request failed:', error)
      sendJson(response, status, { error: message })
    })
  })
  server.on('error', (error) => {
    console.error(`remote preview: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
  server.listen(previewPort, '127.0.0.1', () => {
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : previewPort
    console.log(`remote preview: ${previewOrigin(port)}/`)
    console.log(`remote preview: pair URL ${previewOrigin(port)}/#pair=${PAIR_SECRET}`)
  })
  const shutdown = () => {
    server.close(() => process.exit(0))
    for (const stream of state.streams) closeStream(stream)
    setTimeout(() => process.exit(0), 500).unref()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
