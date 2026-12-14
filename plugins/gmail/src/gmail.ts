import { extractAttachments, extractBody, headerMap, isoDate } from './mime.ts'
import { fetchUserEmail, refreshAccessToken, tokenToStored } from './oauth.ts'
import { clearToken, readCredentials, readToken, saveToken } from './store.ts'
import { GmailError, type LabelInfo, type MessageDetail, type MessageSummary } from './types.ts'

const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me'
const REQUEST_TIMEOUT_MS = 30_000
const MAX_BODY_CHARS = 20_000

/** What a message id looks like before it is put into a URL path. */
function safeId(id: string, field = 'id'): string {
  const trimmed = id.trim()
  if (!/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    throw new GmailError(`${field} 不是有效的 Gmail id：${id}`, {
      hint: 'id 应该来自 gmail_search 或 gmail_read_message 的结果。',
    })
  }
  return trimmed
}

async function withTimeout<T>(signal: AbortSignal | undefined, work: (combined: AbortSignal) => Promise<T>): Promise<T> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    return await work(combined)
  } catch (error) {
    if (signal?.aborted) throw new GmailError('操作已取消', { cause: error })
    if (error instanceof GmailError) throw error
    if ((error as Error).name === 'TimeoutError') {
      throw new GmailError('Gmail 请求超时', { cause: error, hint: '检查网络后重试；Gmail 或代理可能较慢。' })
    }
    throw new GmailError('无法连接 Gmail', { cause: error, hint: '检查网络、代理或防火墙后重试。' })
  }
}

/** Returns a usable access token, refreshing it and persisting the new one. */
export async function accessToken(signal?: AbortSignal): Promise<string> {
  const token = await readToken()
  if (!token) {
    throw new GmailError('Gmail 尚未授权', { hint: '先调用 gmail_login 完成 Google OAuth 授权，再使用 Gmail 工具。' })
  }

  if (token.accessToken && token.expiresAt && token.expiresAt > Date.now() + 60_000) return token.accessToken

  const credentials = await readCredentials()
  if (!credentials) {
    throw new GmailError('还没有 Gmail OAuth 客户端', {
      hint: '调用 gmail_login（传入 clientId / clientSecret）或在 Google Cloud 创建“桌面应用”客户端后用环境变量提供。',
    })
  }

  try {
    const refreshed = await refreshAccessToken({ credentials, refreshToken: token.refreshToken, signal })
    const next = tokenToStored(refreshed, token)
    await saveToken(next)
    if (!next.accessToken) throw new GmailError('刷新后没有拿到 access token', { hint: '重新执行 gmail_login。' })
    return next.accessToken
  } catch (error) {
    if (error instanceof GmailError && error.message.includes('invalid_grant')) {
      await clearToken()
      throw new GmailError('Gmail 授权已失效（refresh token 被撤销或过期）', {
        cause: error,
        hint: '调用 gmail_login 重新授权。测试模式下 refresh token 只有 7 天有效期。',
      })
    }
    throw error
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST'
  query?: Record<string, string | string[] | number | undefined>
  body?: unknown
  signal?: AbortSignal
}

function apiError(status: number, payload: unknown): GmailError {
  const record = (payload ?? {}) as { error?: { message?: unknown; status?: unknown } }
  const message = typeof record.error?.message === 'string' ? record.error.message : `HTTP ${status}`
  const hints: Record<number, string> = {
    400: 'Gmail 认为请求参数不合法；检查 id、labelIds 或邮件内容。',
    401: '访问令牌已失效，调用 gmail_login 重新授权。',
    403: '当前账号没有这个操作的权限，或已达到 Gmail API 配额；稍后重试或检查 Google Cloud 的 API 配额。',
    404: '这个 id 在 Gmail 里不存在（可能已删除或属于别的账号）。',
    429: '请求太频繁，Gmail 已限流；等几秒后重试。',
    500: 'Gmail 服务端错误；稍后重试。',
    503: 'Gmail 暂时不可用；稍后重试。',
  }
  return new GmailError(`Gmail API 返回 ${status}：${message}`, { status, hint: hints[status] })
}

async function request<T>(pathname: string, options: RequestOptions = {}): Promise<T> {
  const token = await accessToken(options.signal)
  const url = new URL(pathname.startsWith('http') ? pathname : `${BASE}${pathname}`)
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value === undefined) continue
    if (Array.isArray(value)) for (const entry of value) url.searchParams.append(key, entry)
    else url.searchParams.set(key, String(value))
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await withTimeout(options.signal, (combined) =>
      fetch(url, {
        method: options.method ?? 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: combined,
      }),
    )

    const text = await response.text()
    let payload: unknown = undefined
    if (text) {
      try {
        payload = JSON.parse(text)
      } catch {
        throw new GmailError('Gmail 返回了无法解析的响应', {
          status: response.status,
          hint: '检查代理是否改写了 HTTPS 响应后重试。',
        })
      }
    }

    if (response.ok) return payload as T

    if ((response.status === 429 || response.status >= 500) && attempt === 0) {
      const retryAfter = Number(response.headers.get('retry-after'))
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 800
      await new Promise((resolve) => setTimeout(resolve, wait))
      continue
    }

    throw apiError(response.status, payload)
  }

  throw new GmailError('Gmail 请求失败', { hint: '稍后重试。' })
}

export interface Profile {
  emailAddress: string
  messagesTotal?: number
  threadsTotal?: number
  historyId?: string
}

export function getProfile(signal?: AbortSignal): Promise<Profile> {
  return request<Profile>('/profile', { signal })
}

interface RawMessage {
  id: string
  threadId?: string
  labelIds?: string[]
  snippet?: string
  internalDate?: string
  sizeEstimate?: number
  payload?: Parameters<typeof extractBody>[0]
}

function toIsoFromInternal(value: string | undefined): string | undefined {
  if (!value) return undefined
  const millis = Number(value)
  if (!Number.isFinite(millis)) return undefined
  return new Date(millis).toISOString()
}

function summaryOf(message: RawMessage): MessageSummary {
  const headers = headerMap(message.payload?.headers)
  return {
    id: message.id,
    threadId: message.threadId,
    from: headers.from,
    to: headers.to,
    subject: headers.subject ?? '(无主题)',
    date: isoDate(headers.date) ?? toIsoFromInternal(message.internalDate),
    snippet: message.snippet,
    labelIds: message.labelIds,
  }
}

export function detailOf(message: RawMessage): MessageDetail {
  const summary = summaryOf(message)
  const headers = headerMap(message.payload?.headers)
  const { body, format } = extractBody(message.payload)
  const truncated = body.length > MAX_BODY_CHARS
  return {
    ...summary,
    cc: headers.cc,
    replyTo: headers['reply-to'],
    messageIdHeader: headers['message-id'],
    body: truncated ? `${body.slice(0, MAX_BODY_CHARS)}\n\n…（正文超过 ${MAX_BODY_CHARS} 字符，已截断）` : body,
    bodyFormat: format,
    truncated,
    attachments: extractAttachments(message.payload),
    sizeEstimate: message.sizeEstimate,
  }
}

export interface SearchOptions {
  query?: string
  maxResults?: number
  labelIds?: string[]
  pageToken?: string
  signal?: AbortSignal
}

export interface SearchResult {
  messages: MessageSummary[]
  nextPageToken?: string
  resultSizeEstimate?: number
  query?: string
}

async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await work(items[index])
    }
  })
  await Promise.all(workers)
  return results
}

export async function searchMessages(options: SearchOptions): Promise<SearchResult> {
  const list = await request<{
    messages?: { id: string; threadId?: string }[]
    nextPageToken?: string
    resultSizeEstimate?: number
  }>('/messages', {
    query: {
      q: options.query?.trim() || undefined,
      maxResults: options.maxResults ?? 10,
      labelIds: options.labelIds,
      pageToken: options.pageToken,
    },
    signal: options.signal,
  })

  const ids = (list.messages ?? []).map((message) => message.id).filter(Boolean)
  const summaries = await mapLimit(ids, 4, async (id) => {
    const message = await request<RawMessage>(`/messages/${safeId(id)}`, {
      query: { format: 'metadata', metadataHeaders: ['From', 'To', 'Subject', 'Date'] },
      signal: options.signal,
    })
    return summaryOf(message)
  })

  return {
    messages: summaries,
    nextPageToken: list.nextPageToken,
    resultSizeEstimate: list.resultSizeEstimate,
    query: options.query?.trim() || undefined,
  }
}

export function getMessage(id: string, signal?: AbortSignal): Promise<MessageDetail> {
  return request<RawMessage>(`/messages/${safeId(id)}`, { query: { format: 'full' }, signal }).then(detailOf)
}

export interface SendResult {
  id: string
  threadId?: string
  labelIds?: string[]
}

export function sendMessage(input: { raw: string; threadId?: string; signal?: AbortSignal }): Promise<SendResult> {
  return request<SendResult>('/messages/send', {
    method: 'POST',
    body: { raw: input.raw, ...(input.threadId ? { threadId: safeId(input.threadId, 'threadId') } : {}) },
    signal: input.signal,
  })
}

export interface DraftResult {
  id: string
  message?: { id: string; threadId?: string }
}

export function createDraft(input: { raw: string; threadId?: string; signal?: AbortSignal }): Promise<DraftResult> {
  return request<DraftResult>('/drafts', {
    method: 'POST',
    body: {
      message: { raw: input.raw, ...(input.threadId ? { threadId: safeId(input.threadId, 'threadId') } : {}) },
    },
    signal: input.signal,
  })
}

interface RawLabel {
  id: string
  name?: string
  type?: string
  messagesTotal?: number
  messagesUnread?: number
  color?: { textColor?: string; backgroundColor?: string }
}

export async function listLabels(signal?: AbortSignal): Promise<LabelInfo[]> {
  const response = await request<{ labels?: RawLabel[] }>('/labels', {
    query: {
      fields: 'labels(id,name,type,messagesTotal,messagesUnread,color/textColor,color/backgroundColor)',
    },
    signal,
  })
  return (response.labels ?? []).map((label) => ({
    id: label.id,
    name: label.name ?? label.id,
    type: label.type,
    messagesTotal: label.messagesTotal,
    messagesUnread: label.messagesUnread,
    color: label.color,
  }))
}

export function modifyMessage(input: {
  id: string
  addLabelIds?: string[]
  removeLabelIds?: string[]
  signal?: AbortSignal
}): Promise<{ id: string; labelIds?: string[] }> {
  return request(`/messages/${safeId(input.id)}/modify`, {
    method: 'POST',
    body: {
      addLabelIds: input.addLabelIds ?? [],
      removeLabelIds: input.removeLabelIds ?? [],
    },
    signal: input.signal,
  })
}

/** Fills in the mailbox address after a login, when Google will say it. */
export async function describeMailbox(token: string, signal?: AbortSignal): Promise<string | undefined> {
  return fetchUserEmail(token, signal)
}

/** The scopes the token was granted; from `token.json`, not the endpoint. */
export async function grantedScopes(): Promise<string | undefined> {
  return (await readToken())?.scope
}
