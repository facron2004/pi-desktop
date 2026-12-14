/**
 * Gmail extension for Pi.
 *
 * Registers nine `gmail_*` tools backed by Google's Gmail API, with an OAuth
 * loopback sign-in that runs once and stores a refresh token in Pi's config
 * directory. After `gmail_login` returns, every other tool works without any
 * further setup — the agent calls them directly.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

import {
  createDraft,
  getMessage,
  getProfile,
  listLabels,
  modifyMessage,
  searchMessages,
  sendMessage,
  type SearchResult,
} from '../src/gmail.ts'
import { buildRawMessage } from '../src/mime.ts'
import {
  buildConsentUrl,
  createPkcePair,
  createState,
  exchangeCode,
  fetchUserEmail,
  openBrowser,
  startLoopbackFlow,
  tokenToStored,
  PREFERRED_PORT,
  revokeToken,
} from '../src/oauth.ts'
import {
  clearToken,
  credentialsPath,
  describeScopes,
  readCredentials,
  readToken,
  saveCredentials,
  saveToken,
  storagePaths,
  tokenPath,
} from '../src/store.ts'
import { GmailError, type LabelInfo, type MessageDetail, type MessageSummary } from '../src/types.ts'

const SETUP_STEPS = `1. 打开 https://console.cloud.google.com/ 并创建一个项目（或选择已有项目）。
2. 在「API 和服务 → 库」里启用 **Gmail API**。
3. 在「API 和服务 → OAuth 同意屏幕」配置：User type 选 **External**，填应用名和支持邮箱；发布状态为 **测试** 时，把自己的 Gmail 加到「测试用户」。
4. 在「API 和服务 → 凭据 → 创建凭据 → OAuth 客户端 ID」选择 **桌面应用**，创建后复制 client ID（和 client secret）。
5. 让助手调用 \`gmail_login\` 并传入 clientId / clientSecret，或设置环境变量 \`GMAIL_OAUTH_CLIENT_ID\` / \`GMAIL_OAUTH_CLIENT_SECRET\` 后调用 \`gmail_login\`。`

const LOCAL_IMAGE_NOTE = '授权回调地址：`http://127.0.0.1:47821/oauth2callback`（端口被占用时会临时换成随机端口；如果创建的是「Web 应用」客户端，需要把实际回调地址原样加到「已获授权的重定向 URI」）。'

interface UiLike {
  hasUI: boolean
  ui: {
    notify(message: string, type?: 'info' | 'warning' | 'error'): void
    setStatus(key: string, text: string | undefined): void
    confirm(title: string, message: string): Promise<boolean>
    input(title: string, placeholder?: string): Promise<string | undefined>
  }
}

interface ToolText {
  content: { type: 'text'; text: string }[]
  details: Record<string, unknown>
}

function result(text: string, details: Record<string, unknown> = {}): ToolText {
  return { content: [{ type: 'text', text }], details }
}

function describeError(error: unknown): string {
  if (error instanceof GmailError) {
    return error.hint ? `${error.message}\n\n提示：${error.hint}` : error.message
  }
  if (error instanceof Error) return error.message
  return String(error)
}

function fail(error: unknown): never {
  throw new Error(describeError(error), { cause: error })
}

function clock(iso: string | undefined): string {
  if (!iso) return '未知时间'
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return iso
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
}

function shorten(value: string | undefined, limit: number): string {
  if (!value) return ''
  const collapsed = value.replace(/\s+/g, ' ').trim()
  return collapsed.length > limit ? `${collapsed.slice(0, limit - 1)}…` : collapsed
}

function maskClientId(clientId: string): string {
  if (clientId.length <= 18) return clientId
  return `${clientId.slice(0, 12)}…${clientId.slice(-10)}`
}

function messageLine(index: number, message: MessageSummary): string {
  const labels = message.labelIds?.length ? ` · ${message.labelIds.join(', ')}` : ''
  return [
    `${index}. **${message.subject ?? '(无主题)'}**`,
    `   ${message.from ?? '未知发件人'} · ${clock(message.date)}`,
    `   id \`${message.id}\`${labels}`,
    message.snippet ? `   ${shorten(message.snippet, 180)}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

function searchText(search: SearchResult): string {
  if (search.messages.length === 0) {
    const query = search.query ? `查询 \`${search.query}\`` : '当前条件'
    return `没有找到匹配的邮件（${query}）。可以换关键词，或用 Gmail 搜索语法：from:、subject:、is:unread、newer_than:7d。`
  }

  const header = search.query
    ? `找到 ${search.messages.length} 封邮件（查询 \`${search.query}\`${search.resultSizeEstimate ? `，约 ${search.resultSizeEstimate} 封匹配` : ''}）：`
    : `最近的 ${search.messages.length} 封邮件：`
  const next = search.nextPageToken ? `\n\n下一页：把 pageToken 设为 \`${search.nextPageToken}\`。` : ''
  return `${header}\n\n${search.messages.map((message, index) => messageLine(index + 1, message)).join('\n\n')}${next}`
}

function detailText(detail: MessageDetail): string {
  const lines = [
    `## ${detail.subject ?? '(无主题)'}`,
    '',
    `- 发件人：${detail.from ?? '未知'}`,
    `- 收件人：${detail.to ?? '未知'}`,
    ...(detail.cc ? [`- 抄送：${detail.cc}`] : []),
    `- 时间：${clock(detail.date)}`,
    ...(detail.labelIds?.length ? [`- 标签：${detail.labelIds.join(', ')}`] : []),
    `- id：\`${detail.id}\`${detail.threadId ? ` · threadId：\`${detail.threadId}\`` : ''}`,
    ...(detail.attachments.length
      ? [`- 附件：${detail.attachments.map((file) => `${file.filename}（${file.mimeType}${file.size ? `，${Math.round(file.size / 1024)} KB` : ''}）`).join('、')}`]
      : []),
  ]

  const body = detail.body.trim() || '（这封邮件没有可读取的文本正文）'
  const formatNote = detail.bodyFormat === 'text/html' ? `\n\n> 原邮件是 HTML，下面是从 HTML 转换出的文本。` : ''
  return `${lines.join('\n')}${formatNote}\n\n---\n\n${body}`
}

function labelLine(label: LabelInfo, withCounts: boolean): string {
  const count = withCounts
    ? ` · ${label.messagesUnread ?? 0} 未读 / ${label.messagesTotal ?? 0} 封`
    : ''
  return `- \`${label.id}\` — ${label.name}${label.type === 'system' ? '（系统）' : ''}${count}`
}

async function resolveLabelIds(values: string[] | undefined): Promise<string[] | undefined> {
  if (!values || values.length === 0) return undefined
  const labels = await listLabels()
  return values.map((value) => {
    const trimmed = value.trim()
    const byId = labels.find((label) => label.id.toLowerCase() === trimmed.toLowerCase())
    if (byId) return byId.id
    const byName = labels.find((label) => label.name.toLowerCase() === trimmed.toLowerCase())
    if (byName) return byName.id
    throw new GmailError(`找不到标签：${trimmed}`, {
      hint: `先用 gmail_labels 查看可用标签。常见系统标签：INBOX、UNREAD、STARRED、TRASH、SPAM、IMPORTANT。`,
    })
  })
}

function statusText(input: {
  credentials: Awaited<ReturnType<typeof readCredentials>> | undefined
  token: Awaited<ReturnType<typeof readToken>> | undefined
  errors: string[]
  verify?: { emailAddress: string; messagesTotal?: number; threadsTotal?: number }
}): string {
  const paths = storagePaths()
  const lines = ['**Gmail 状态**', '', `- 配置目录：\`${paths.directory}\``]

  lines.push(
    input.credentials
      ? `- OAuth 客户端：已配置（client_id \`${maskClientId(input.credentials.clientId)}\`，来自${input.credentials.source === 'environment' ? '环境变量' : '配置文件'}）`
      : '- OAuth 客户端：**未配置**',
  )

  if (input.token) {
    const remaining = input.token.expiresAt ? Math.round((input.token.expiresAt - Date.now()) / 60_000) : undefined
    lines.push(
      `- 授权：已连接${input.token.email ? ` \`${input.token.email}\`` : ''}（${input.token.obtainedAt ? `${clock(input.token.obtainedAt)} 授权` : '已保存 refresh token'}${remaining !== undefined ? `，access token ${remaining > 0 ? `还有 ${remaining} 分钟` : '需要刷新'}` : ''}）`,
      `- 授权范围：${describeScopes(input.token.scope).join('、')}`,
      `- 令牌文件：\`${tokenPath()}\`（仅当前用户可读）`,
    )
  } else {
    lines.push('- 授权：**尚未授权**')
  }

  lines.push(`- ${LOCAL_IMAGE_NOTE}`)

  if (input.verify) {
    lines.push(
      `- 账号验证：\`${input.verify.emailAddress}\`${input.verify.messagesTotal !== undefined ? ` · 共 ${input.verify.messagesTotal} 封邮件 / ${input.verify.threadsTotal ?? '?'} 个会话` : ''}`,
    )
  }

  for (const message of input.errors) lines.push(`- 注意：${message}`)

  if (!input.credentials) {
    lines.push('', '**接下来**', '', SETUP_STEPS)
  } else if (!input.token) {
    lines.push('', '**接下来**', '', '在这个会话里调用 `gmail_login`。它会打开浏览器完成 Google 授权，然后保存 refresh token；之后所有 Gmail 工具都能直接使用。')
  } else if (!input.verify) {
    lines.push('', '现在可以直接调用 `gmail_search`、`gmail_read_message`、`gmail_send`、`gmail_draft`、`gmail_labels` 或 `gmail_modify_message` 了。')
  }

  return lines.join('\n')
}

async function readCredentialState(): Promise<{
  credentials: Awaited<ReturnType<typeof readCredentials>> | undefined
  errors: string[]
}> {
  try {
    return { credentials: await readCredentials(), errors: [] }
  } catch (error) {
    return { credentials: undefined, errors: [describeError(error)] }
  }
}

async function readTokenState(): Promise<{ token: Awaited<ReturnType<typeof readToken>> | undefined; errors: string[] }> {
  try {
    return { token: await readToken(), errors: [] }
  } catch (error) {
    return { token: undefined, errors: [describeError(error)] }
  }
}

interface LoginParams {
  clientId?: string
  clientSecret?: string
  loginHint?: string
  timeoutSeconds?: number
  force?: boolean
}

let activeLogin: Promise<string> | undefined

async function login(params: LoginParams, signal: AbortSignal | undefined, ctx: UiLike): Promise<string> {
  if (activeLogin) {
    throw new GmailError('已经有一次 Gmail 授权正在进行', { hint: '等浏览器里的授权完成，再重试。' })
  }
  activeLogin = doLogin(params, signal, ctx)
  try {
    return await activeLogin
  } finally {
    activeLogin = undefined
  }
}

async function doLogin(params: LoginParams, signal: AbortSignal | undefined, ctx: UiLike): Promise<string> {
  const existing = await readToken().catch(() => undefined)
  if (existing && !params.force) {
    return `Gmail 已经授权过了${existing.email ? `（${existing.email}）` : ''}。如需换账号或重新授权，传入 force=true。`
  }

  let credentials = await readCredentials()
  if (params.clientId?.trim()) {
    const clientId = params.clientId.trim()
    if (!clientId.endsWith('.apps.googleusercontent.com')) {
      throw new GmailError('clientId 看起来不是 Google OAuth 客户端 ID', {
        hint: '它应该以 .apps.googleusercontent.com 结尾；请在 Google Cloud → 凭据 → OAuth 客户端 ID 里复制。',
      })
    }
    const secret = params.clientSecret?.trim() || (credentials?.clientId === clientId ? credentials.clientSecret : undefined)
    if (!secret) {
      throw new GmailError('缺少 OAuth client secret', {
        hint: 'Google 的「桌面应用」客户端在换取令牌时也需要 client secret。请从 Google Cloud → 凭据 → OAuth 客户端 ID 里一并复制，或用 GMAIL_OAUTH_CLIENT_SECRET 提供。',
      })
    }
    await saveCredentials(clientId, secret)
    credentials = await readCredentials()
    ctx.ui.notify('已保存 Gmail OAuth 客户端配置。', 'info')
  }

  if (!credentials) {
    throw new GmailError('还没有 Gmail OAuth 客户端，无法开始授权', { hint: SETUP_STEPS })
  }
  if (!credentials.clientSecret) {
    throw new GmailError('已保存的 OAuth 客户端缺少 client secret', {
      hint: '重新运行 gmail_login 并同时传入 clientId 和 clientSecret，或设置 GMAIL_OAUTH_CLIENT_SECRET。',
    })
  }

  const state = createState()
  const pkce = createPkcePair()
  const timeoutMs = Math.min(Math.max((params.timeoutSeconds ?? 180) * 1000, 30_000), 600_000)
  const flow = await startLoopbackFlow({ state, timeoutMs, signal })
  const url = buildConsentUrl({
    credentials,
    redirectUri: flow.redirectUri,
    state,
    challenge: pkce.challenge,
    loginHint: params.loginHint,
  })

  ctx.ui.setStatus('gmail', '等待 Google 授权…')
  try {
    const opened = await openBrowser(url)
    if (opened) {
      ctx.ui.notify('已在浏览器打开 Google 授权页，完成授权后会自动继续。', 'info')
    } else {
      ctx.ui.notify(`无法自动打开浏览器，请手动访问：${url}`, 'warning')
    }

    const outcome = await flow.finished
    if (!outcome.ok) {
      const reasons: Record<string, string> = {
        access_denied: '你取消了 Google 授权。',
        timeout: `等待授权超时（${Math.round(timeoutMs / 1000)} 秒）。`,
        state_mismatch: '回调的状态码不匹配，这次授权已被忽略。',
        aborted: '授权已取消。',
        missing_code: 'Google 没有返回授权码。',
      }
      throw new GmailError(reasons[outcome.error] ?? `授权未完成：${outcome.error}${outcome.description ? `（${outcome.description}）` : ''}`, {
        hint: `可以重新运行 gmail_login。如果浏览器没有打开，手动访问：\n${url}`,
      })
    }

    const tokens = await exchangeCode({
      credentials,
      code: outcome.code,
      verifier: pkce.verifier,
      redirectUri: flow.redirectUri,
      signal,
    })

    if (!tokens.refresh_token) {
      throw new GmailError('Google 没有返回 refresh token', {
        hint: '通常是该账号之前已授权且这次没有触发同意页。请到 https://myaccount.google.com/permissions 移除本应用的访问后重新运行 gmail_login。',
      })
    }

    const email = tokens.access_token ? await fetchUserEmail(tokens.access_token, signal) : undefined
    const stored = tokenToStored(tokens, undefined, email)
    await saveToken(stored)
    ctx.ui.notify(`Gmail 已连接${stored.email ? `：${stored.email}` : ''}。`, 'info')

    return [
      `Gmail 已连接${stored.email ? `：**${stored.email}**` : ''}。`,
      '',
      `- 授权范围：${describeScopes(stored.scope).join('、')}`,
      `- 令牌已保存到 \`${tokenPath()}\`（仅当前用户可读）`,
      `- 回调地址：\`${flow.redirectUri}\``,
      '',
      '现在可以直接使用 `gmail_search`、`gmail_read_message`、`gmail_send`、`gmail_draft`、`gmail_labels`、`gmail_modify_message`。',
      '',
      '注意：如果 Google Cloud 的 OAuth 同意屏幕仍是「测试」状态，refresh token 只有 7 天有效期；把应用发布到「生产」后长期有效。',
    ].join('\n')
  } finally {
    ctx.ui.setStatus('gmail', undefined)
    await flow.close()
  }
}

export default function gmailExtension(pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'gmail_status',
    label: 'Gmail status',
    description:
      'Report whether Gmail is configured and authorized, where the token lives, and the redirect URI to register. Use it before other Gmail tools when the user asks about mail.',
    promptSnippet: 'Check Gmail OAuth configuration and connection state',
    parameters: Type.Object({
      verify: Type.Optional(
        Type.Boolean({
          description: 'Call the Gmail profile endpoint to verify the token and show mailbox totals. Default false.',
        }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      try {
        const credentialState = await readCredentialState()
        const tokenState = await readTokenState()
        let verify: { emailAddress: string; messagesTotal?: number; threadsTotal?: number } | undefined
        const errors = [...credentialState.errors, ...tokenState.errors]
        if (params.verify && tokenState.token) {
          try {
            verify = await getProfile(signal)
          } catch (error) {
            errors.push(`验证失败：${describeError(error)}`)
          }
        }

        const text = statusText({
          credentials: credentialState.credentials,
          token: tokenState.token,
          errors,
          verify,
        })
        return result(text, {
          configured: Boolean(credentialState.credentials),
          authorized: Boolean(tokenState.token),
          email: tokenState.token?.email,
          scopes: tokenState.token?.scope?.split(/\s+/).filter(Boolean),
          tokenPath: tokenPath(),
          credentialsPath: credentialsPath(),
          redirectUri: `http://127.0.0.1:${PREFERRED_PORT}/oauth2callback`,
        })
      } catch (error) {
        fail(error)
      }
    },
  })

  pi.registerTool({
    name: 'gmail_login',
    label: 'Gmail sign-in',
    description:
      'Run Google OAuth 2.0 for Gmail. Opens a browser, waits for the loopback callback, and stores a refresh token so every other gmail_* tool works. Pass clientId/clientSecret to save a new OAuth client first.',
    promptSnippet: 'Authorize Gmail with Google OAuth; opens a browser and stores a refresh token',
    promptGuidelines: [
      'If gmail_status reports no authorization, call gmail_login; it opens the browser and returns only after consent.',
      'Never ask the user to paste a refresh token or access token into the conversation.',
    ],
    parameters: Type.Object({
      clientId: Type.Optional(
        Type.String({
          description: 'Google OAuth client id of a Desktop app, ending in .apps.googleusercontent.com. Saved when provided.',
        }),
      ),
      clientSecret: Type.Optional(Type.String({ description: 'Google OAuth client secret. Saved with the client id.' })),
      loginHint: Type.Optional(Type.String({ description: 'Email address to preselect on the Google consent page.' })),
      timeoutSeconds: Type.Optional(
        Type.Number({ description: 'How long to wait for the browser callback. 30–600 seconds, default 180.' }),
      ),
      force: Type.Optional(Type.Boolean({ description: 'Re-authorize even when a token already exists. Default false.' })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      try {
        const text = await login(params, signal, ctx as unknown as UiLike)
        return result(text, { authorized: true })
      } catch (error) {
        fail(error)
      }
    },
  })

  pi.registerTool({
    name: 'gmail_logout',
    label: 'Gmail sign-out',
    description:
      'Disconnect Gmail: optionally revoke the refresh token with Google, then delete the local token. The saved OAuth client is kept so signing in again needs no credentials.',
    promptSnippet: 'Revoke and delete the saved Gmail token',
    parameters: Type.Object({
      revoke: Type.Optional(
        Type.Boolean({ description: 'Ask Google to revoke the token before deleting it locally. Default true.' }),
      ),
    }),
    async execute(_toolCallId, params) {
      try {
        const token = await readToken()
        if (!token) return result('Gmail 当前没有保存的授权，无需退出。')

        let revoked = false
        if (params.revoke !== false) revoked = await revokeToken(token.refreshToken)
        await clearToken()
        return result(
          [
            'Gmail 已退出登录。',
            '',
            `- 本地 refresh token 已删除${revoked ? '，并已在 Google 端撤销' : '（Google 端撤销未确认）'}`,
            '- OAuth 客户端配置保留；如需重新登录，调用 `gmail_login`。',
          ].join('\n'),
          { revoked },
        )
      } catch (error) {
        fail(error)
      }
    },
  })

  pi.registerTool({
    name: 'gmail_search',
    label: 'Search Gmail',
    description:
      'Search the mailbox with Gmail query syntax (from:, to:, subject:, is:unread, has:attachment, newer_than:7d, label:) and return matching messages with id, sender, subject, date and snippet.',
    promptSnippet: 'Search Gmail with Gmail query syntax and list matching messages',
    promptGuidelines: [
      'Use Gmail search syntax in gmail_search, e.g. "is:unread newer_than:7d", "from:alice@example.com subject:invoice".',
      'gmail_read_message needs an id returned by gmail_search.',
    ],
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: 'Gmail search query. Empty lists the most recent mail.' })),
      maxResults: Type.Optional(Type.Number({ description: '1–50, default 10.' })),
      labelIds: Type.Optional(Type.Array(Type.String({ description: 'Restrict to label ids such as INBOX or UNREAD.' }))),
      pageToken: Type.Optional(Type.String({ description: 'nextPageToken from a previous search.' })),
    }),
    async execute(_toolCallId, params, signal) {
      try {
        const maxResults = Math.min(Math.max(Math.trunc(params.maxResults ?? 10), 1), 50)
        const search = await searchMessages({
          query: params.query,
          maxResults,
          labelIds: params.labelIds,
          pageToken: params.pageToken,
          signal,
        })
        return result(searchText(search), {
          count: search.messages.length,
          nextPageToken: search.nextPageToken,
          messages: search.messages,
        })
      } catch (error) {
        fail(error)
      }
    },
  })

  pi.registerTool({
    name: 'gmail_read_message',
    label: 'Read Gmail message',
    description:
      'Read one message by id: headers, labels, attachments and the plain-text body. HTML-only mail is converted to text. Long bodies are truncated at 20,000 characters.',
    promptSnippet: 'Read one Gmail message by id, including its body',
    parameters: Type.Object({
      id: Type.String({ description: 'Message id from gmail_search.' }),
    }),
    async execute(_toolCallId, params, signal) {
      try {
        const detail = await getMessage(params.id, signal)
        return result(detailText(detail), {
          id: detail.id,
          threadId: detail.threadId,
          subject: detail.subject,
          from: detail.from,
          date: detail.date,
          labels: detail.labelIds,
          attachments: detail.attachments,
          truncated: detail.truncated,
        })
      } catch (error) {
        fail(error)
      }
    },
  })

  pi.registerTool({
    name: 'gmail_send',
    label: 'Send Gmail',
    description:
      'Send an email through Gmail. The message is built as UTF-8 MIME; html=true sends a multipart alternative with a plain-text fallback. Sending asks for confirmation when a UI is available unless confirm=false.',
    promptSnippet: 'Compose and send an email through Gmail',
    promptGuidelines: [
      'Before gmail_send, confirm the recipient, subject and body with the user unless they already gave all three.',
      'Do not pass confirm=false unless the user explicitly asked to send without a confirmation prompt.',
    ],
    parameters: Type.Object({
      to: Type.String({ description: 'Recipient(s), comma separated: alice@example.com or Alice <alice@example.com>.' }),
      subject: Type.String({ description: 'Subject line.' }),
      body: Type.String({ description: 'Message body, plain text unless html=true.' }),
      cc: Type.Optional(Type.String({ description: 'Cc recipients, comma separated.' })),
      bcc: Type.Optional(Type.String({ description: 'Bcc recipients, comma separated.' })),
      html: Type.Optional(Type.Boolean({ description: 'Treat body as HTML and include a text/plain alternative. Default false.' })),
      threadId: Type.Optional(Type.String({ description: 'Thread to send into, to keep a reply in its conversation.' })),
      confirm: Type.Optional(Type.Boolean({ description: 'Ask before sending in an interactive UI. Default true; false skips the prompt.' })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      try {
        if (ctx.hasUI && params.confirm !== false) {
          const approved = await ctx.ui.confirm(
            '发送这封邮件？',
            `收件人：${params.to}\n主题：${params.subject}\n\n${shorten(params.body, 240)}`,
          )
          if (!approved) return result('已取消发送；邮件没有发出。', { sent: false })
        }

        const built = buildRawMessage({
          to: params.to,
          cc: params.cc,
          bcc: params.bcc,
          subject: params.subject,
          body: params.body,
          html: params.html,
          threadId: params.threadId,
        })
        const sent = await sendMessage({ raw: built.raw, threadId: params.threadId, signal })
        return result(
          [
            '邮件已发送。',
            '',
            `- 收件人：${built.to}`,
            ...(built.cc ? [`- 抄送：${built.cc}`] : []),
            ...(built.bcc ? [`- 密送：${built.bcc}`] : []),
            `- 主题：${params.subject}`,
            `- id：\`${sent.id}\`${sent.threadId ? ` · threadId：\`${sent.threadId}\`` : ''}`,
          ].join('\n'),
          { sent: true, id: sent.id, threadId: sent.threadId, labels: sent.labelIds },
        )
      } catch (error) {
        fail(error)
      }
    },
  })

  pi.registerTool({
    name: 'gmail_draft',
    label: 'Draft Gmail',
    description:
      'Create a Gmail draft (not send it). Accepts the same fields as gmail_send; the draft stays in the Drafts label and can be reviewed in Gmail before sending.',
    promptSnippet: 'Create a Gmail draft without sending it',
    parameters: Type.Object({
      to: Type.String({ description: 'Recipient(s), comma separated.' }),
      subject: Type.String({ description: 'Subject line.' }),
      body: Type.String({ description: 'Message body, plain text unless html=true.' }),
      cc: Type.Optional(Type.String({ description: 'Cc recipients, comma separated.' })),
      bcc: Type.Optional(Type.String({ description: 'Bcc recipients, comma separated.' })),
      html: Type.Optional(Type.Boolean({ description: 'Treat body as HTML. Default false.' })),
      threadId: Type.Optional(Type.String({ description: 'Thread to attach the draft to.' })),
    }),
    async execute(_toolCallId, params, signal) {
      try {
        const built = buildRawMessage({
          to: params.to,
          cc: params.cc,
          bcc: params.bcc,
          subject: params.subject,
          body: params.body,
          html: params.html,
          threadId: params.threadId,
        })
        const draft = await createDraft({ raw: built.raw, threadId: params.threadId, signal })
        return result(
          [
            '草稿已创建。',
            '',
            `- 收件人：${built.to}`,
            `- 主题：${params.subject}`,
            `- draftId：\`${draft.id}\`${draft.message?.id ? ` · messageId：\`${draft.message.id}\`` : ''}`,
            '',
            '草稿保存在 Gmail 的「草稿」里，可以从 Gmail 里检查后再发送。',
          ].join('\n'),
          { draftId: draft.id, messageId: draft.message?.id, threadId: draft.message?.threadId },
        )
      } catch (error) {
        fail(error)
      }
    },
  })

  pi.registerTool({
    name: 'gmail_labels',
    label: 'List Gmail labels',
    description: 'List the mailbox labels (system and custom) with ids, names and optionally message and unread counts.',
    promptSnippet: 'List Gmail labels with ids, names and counts',
    parameters: Type.Object({
      includeCounts: Type.Optional(Type.Boolean({ description: 'Include message and unread counts. Default true.' })),
    }),
    async execute(_toolCallId, params, signal) {
      try {
        const labels = await listLabels(signal)
        const withCounts = params.includeCounts !== false
        const system = labels.filter((label) => label.type === 'system')
        const custom = labels.filter((label) => label.type !== 'system')
        const sections = [
          '**Gmail 标签**',
          '',
          `系统标签（${system.length}）：`,
          ...system.map((label) => labelLine(label, withCounts)),
        ]
        if (custom.length) {
          sections.push('', `自定义标签（${custom.length}）：`, ...custom.map((label) => labelLine(label, withCounts)))
        }
        return result(sections.join('\n'), { labels })
      } catch (error) {
        fail(error)
      }
    },
  })

  pi.registerTool({
    name: 'gmail_modify_message',
    label: 'Modify Gmail message',
    description:
      'Add or remove labels on a message: mark read (remove UNREAD), star (add STARRED), archive (remove INBOX), trash (add TRASH), or apply any custom label by name or id.',
    promptSnippet: 'Add or remove Gmail labels on one message',
    promptGuidelines: [
      'Common label changes: mark read = removeLabelIds ["UNREAD"], star = addLabelIds ["STARRED"], archive = removeLabelIds ["INBOX"], trash = addLabelIds ["TRASH"].',
    ],
    parameters: Type.Object({
      id: Type.String({ description: 'Message id from gmail_search.' }),
      addLabelIds: Type.Optional(Type.Array(Type.String({ description: 'Label ids or names to add.' }))),
      removeLabelIds: Type.Optional(Type.Array(Type.String({ description: 'Label ids or names to remove.' }))),
    }),
    async execute(_toolCallId, params, signal) {
      try {
        if (!params.addLabelIds?.length && !params.removeLabelIds?.length) {
          throw new GmailError('至少给出一个要添加或移除的标签', {
            hint: '例如 addLabelIds=["STARRED"]，或 removeLabelIds=["UNREAD"]。',
          })
        }
        const add = await resolveLabelIds(params.addLabelIds)
        const remove = await resolveLabelIds(params.removeLabelIds)
        const updated = await modifyMessage({ id: params.id, addLabelIds: add, removeLabelIds: remove, signal })
        return result(
          [
            '邮件标签已更新。',
            '',
            `- id：\`${updated.id}\``,
            ...(add?.length ? [`- 已添加：${add.join(', ')}`] : []),
            ...(remove?.length ? [`- 已移除：${remove.join(', ')}`] : []),
            `- 当前标签：${updated.labelIds?.length ? updated.labelIds.join(', ') : '（无）'}`,
          ].join('\n'),
          { id: updated.id, labelIds: updated.labelIds, added: add, removed: remove },
        )
      } catch (error) {
        fail(error)
      }
    },
  })

  pi.registerCommand('gmail', {
    description: 'Gmail: status, login, logout',
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean)
      const action = (parts[0] ?? 'status').toLowerCase()

      if (action === 'status') {
        const credentialState = await readCredentialState()
        const tokenState = await readTokenState()
        ctx.ui.notify(
          statusText({
            credentials: credentialState.credentials,
            token: tokenState.token,
            errors: [...credentialState.errors, ...tokenState.errors],
          }),
          'info',
        )
        return
      }

      if (action === 'logout') {
        const token = await readToken().catch(() => undefined)
        if (!token) {
          ctx.ui.notify('Gmail 当前没有保存的授权。', 'info')
          return
        }
        if (ctx.hasUI && !(await ctx.ui.confirm('退出 Gmail?', '会删除本地 refresh token，并在 Google 端撤销授权。'))) return
        await revokeToken(token.refreshToken)
        await clearToken()
        ctx.ui.notify('Gmail 已退出登录。', 'info')
        return
      }

      if (action === 'login') {
        if (!ctx.hasUI) {
          ctx.ui.notify('请在聊天里让助手调用 gmail_login 完成授权。', 'warning')
          return
        }
        let credentials = await readCredentials().catch(() => undefined)
        if (!credentials) {
          const clientId = await ctx.ui.input('Google OAuth client ID（桌面应用）', 'xxxx.apps.googleusercontent.com')
          if (!clientId) return
          const clientSecret = await ctx.ui.input('Google OAuth client secret（可留空）')
          try {
            await saveCredentials(clientId, clientSecret || undefined)
            credentials = await readCredentials()
          } catch (error) {
            ctx.ui.notify(describeError(error), 'error')
            return
          }
        }
        try {
          const text = await login({ force: true }, undefined, ctx as unknown as UiLike)
          ctx.ui.notify(text, 'info')
        } catch (error) {
          ctx.ui.notify(describeError(error), 'error')
        }
        return
      }

      ctx.ui.notify('用法：/gmail [status|login|logout]', 'info')
    },
  })

  pi.on('before_agent_start', async (event) => {
    const marker = 'PI GMAIL TOOLS'
    if (event.systemPrompt.includes(marker)) return
    return {
      systemPrompt: `${event.systemPrompt}\n\n## ${marker}\nGmail is available through the gmail_* tools. Call gmail_status first; if it reports no authorization, call gmail_login (it opens a browser for Google OAuth). gmail_search takes Gmail query syntax and returns ids for gmail_read_message. gmail_send asks for confirmation in an interactive UI; never bypass it without the user's explicit request. Never echo client secrets, access tokens or refresh tokens.`,
    }
  })
}
