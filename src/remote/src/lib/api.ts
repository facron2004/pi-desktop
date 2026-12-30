/**
 * The phone's whole network surface, in one place.
 *
 * Every call the mobile app makes is listed here so the closed API the main
 * process exposes stays closed: no arbitrary paths, no provider settings, no
 * filesystem. A 401 means the pairing is gone, and the caller turns that into a
 * return to the pairing screen rather than a retry loop.
 */
import type {
  AgentMessage,
  RemoteAccessDevice,
  RemoteActivity,
  RemoteHome,
  RemoteDialogRequest,
  RemoteModelsResponse,
  RemoteServerInfo,
  RemoteSession,
  RemoteWorkspace,
  ThinkingLevel
} from '@shared/types'

export class ApiError extends Error {
  readonly status: number
  readonly data?: Record<string, unknown>

  constructor(message: string, status: number, data?: Record<string, unknown>) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.data = data
  }
}

export interface PairResult {
  accessToken: string
  device: RemoteAccessDevice
}

export interface SessionDetail {
  messages: AgentMessage[]
  truncated: boolean
  isRunning: boolean
  waitingForDesktop: boolean
  /** The head of the queue; kept so an older desktop still answers. */
  pendingDialog: RemoteDialogRequest | null
  /** Every open question, oldest first. */
  pendingDialogs?: RemoteDialogRequest[]
  model?: string | null
  thinkingLevel?: ThinkingLevel | null
}

export interface MessageOptions {
  model?: string
  thinkingLevel?: ThinkingLevel
}

export interface SessionModelPatch {
  model?: string | null
  thinkingLevel?: ThinkingLevel | null
}

export interface DialogResponse {
  value?: string
  confirmed?: boolean
  cancelled?: boolean
}

/** A picture attached to one prompt, in Pi's inline image shape. */
export interface MessageImage {
  data: string
  mimeType: string
}

/**
 * Every read has a deadline.
 *
 * A phone's network can stop answering without closing the socket: the
 * request neither succeeds nor fails, and a caller that awaits it forever
 * never schedules its next poll. Twenty seconds is longer than a project
 * listing and shorter than a reader's patience; a timeout arrives as status 0,
 * which is the app's existing "cannot reach the desktop" path.
 */
const REQUEST_TIMEOUT_MS = 20_000
/**
 * A transcript snapshot can legitimately be about a megabyte (100 messages,
 * pictures kept in base64), and a public tunnel on mobile data is slower than
 * 1 Mbps. The deadline now covers the body too, so this one read gets a budget
 * that fits the payload rather than calling an answered desktop unreachable.
 */
const SESSION_TIMEOUT_MS = 60_000
/** A stream that has not answered its headers in this long is not going to. */
const STREAM_CONNECT_TIMEOUT_MS = 15_000

function withDeadline(signal: AbortSignal | undefined, ms: number): {
  signal: AbortSignal
  dispose: () => void
} {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The request timed out.', 'TimeoutError'))
  }, ms)
  const forward = (): void => controller.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', forward, { once: true })
  }
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', forward)
    }
  }
}

const SERVER_ERROR_MESSAGES: Record<string, string> = {
  'This phone is not paired with Pi Desktop.': '这台手机尚未与 Pi Desktop 配对。',
  'This phone is no longer paired with Pi Desktop.': '配对已失效，请重新连接。',
  'Images must be a list.': '图片参数格式无效。',
  'Each image must be an object.': '图片数据格式无效。',
  'Only PNG, JPEG, WebP and GIF images can be attached.': '仅支持 PNG、JPEG、WebP 和 GIF 图片。',
  'That image is not valid image data.': '图片数据无效，无法附加。',
  'That image is too large.': '这张图片太大了。',
  'Those images are too large for one message.': '附加的图片总大小超出单条消息限制。',
  'Remote access is turned off.': '电脑上的远程访问已关闭。',
  'Local network access only.': '仅允许同一局域网访问。',
  'Invalid host header.': '请求地址无效。',
  'This address is not served by Pi Desktop.': '当前地址不受 Pi Desktop 服务支持。',
  'Invalid workspace id.': '项目标识无效。',
  'Conversation not found in this project.': '该项目中未找到这个对话。',
  'Remote endpoint not found.': '服务端不支持这个接口。',
  'The mobile interface is not built yet.': '手机端界面尚未构建完成。',
  'A same-origin request is required.': '请求来源不受允许。',
  'This project is no longer registered.': '该项目已从电脑上移除。',
  'Too many pairing attempts. Try again in a minute.': '配对尝试过于频繁，请 1 分钟后再试。',
  'This pairing code has expired or was already used.': '配对码已过期或已被使用，请在电脑上重新生成。',
  'Remove a paired phone before adding another.': '已配对设备数已达上限，请先在电脑上移除一台设备。',
  'Remote access settings could not be saved.': '电脑端无法保存远程访问设置。',
  'Request body is too large.': '发送的内容过大。',
  'Invalid JSON request.': '请求格式无效。',
  'Project not found.': '找不到这个项目。',
  'Conversation id is required.': '缺少对话标识。',
  'Pi could not start for this conversation.': '无法为这个对话启动 Pi。',
  'Enter a name for this conversation.': '请输入对话名称。',
  'That name is too long.': '对话名称过长。',
  'Pi could not rename this conversation.': '无法重命名这个对话。',
  'Invalid model specification.': '模型标识格式无效。',
  'Invalid thinking level.': '思考强度参数无效。',
  'Specify a model or thinking level.': '请指定要切换的模型或思考强度。',
  'Pi could not switch the model for this conversation.': '无法为这个对话切换模型。',
  'Pi could not switch the thinking level for this conversation.': '无法为这个对话切换思考强度。',
  'A dialog id is required.': '缺少问题标识。',
  'A dialog response object is required.': '回答数据格式无效。',
  'The dialog value must be a string.': '回答内容必须是文本。',
  'The dialog is no longer open.': '这个问题已经结束了。',
  'Too many live conversation connections.': '同时打开的实时连接过多，请稍后再试。',
  'Remote access is not listening on a local port.': '远程访问尚未在本地端口监听。',
  'The public tunnel stopped. Turn it off and on to start a new one.': '公共隧道已停止，请在电脑上重新开启。',
  'The public tunnel exited before it was ready.': '公共隧道在就绪前意外退出。',
  'The public tunnel did not report an address in time.': '公共隧道未能及时返回访问地址。'
}

export function localizeServerError(raw: string | undefined, status: number): string {
  const text = raw?.trim()
  if (!text) return `请求失败（${status}）`
  const exact = SERVER_ERROR_MESSAGES[text]
  if (exact) return exact
  const imageLimit = /^Attach at most (\d+) images\.$/.exec(text)
  if (imageLimit) return `最多只能附加 ${imageLimit[1]} 张图片。`
  const messageLimit = /^Enter a message up to ([\d,]+) characters\.$/.exec(text)
  if (messageLimit) return `请输入不超过 ${messageLimit[1]} 个字符的消息。`
  const unavailableModel = /^Model "(.+)" is not available\.$/.exec(text)
  if (unavailableModel) return `模型「${unavailableModel[1]}」当前不可用。`
  return text
}

const UNREACHABLE_MESSAGE = '无法连接到工作电脑，请确认远程访问已开启，且手机与电脑在同一网络或公共地址可用。'

/** A caller's own abort (a conversation the reader left) is not a failure. */
function rethrowCallerAbort(cause: unknown, signal: AbortSignal | undefined): void {
  if (signal?.aborted && cause instanceof DOMException && cause.name === 'AbortError') throw cause
}

async function request<T>(
  path: string,
  token: string | undefined,
  init: RequestInit = {},
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<T> {
  const headers = new Headers(init.headers)
  if (token) headers.set('Authorization', `Bearer ${token}`)
  if (init.body) headers.set('Content-Type', 'application/json')
  const deadline = withDeadline(init.signal ?? undefined, timeoutMs)
  // The deadline covers the body too. It used to be cleared as soon as the
  // response headers arrived, so a phone network that stalled mid-body left
  // the call pending forever — and a caller like the activity poll never
  // scheduled its next attempt.
  try {
    let response: Response
    try {
      response = await fetch(path, { ...init, headers, cache: 'no-store', signal: deadline.signal })
    } catch (cause) {
      rethrowCallerAbort(cause, init.signal ?? undefined)
      throw new ApiError(UNREACHABLE_MESSAGE, 0)
    }
    let value: (T & { error?: string }) | null = null
    let failed: unknown = null
    try {
      value = (await response.json()) as T & { error?: string }
    } catch (cause) {
      failed = cause
    }
    if (!response.ok) {
      rethrowCallerAbort(failed, init.signal ?? undefined)
      const data = value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
      throw new ApiError(localizeServerError(value?.error, response.status), response.status, data)
    }
    if (failed || !value) {
      // A 2xx whose body did not arrive intact is not a success: the callers
      // treat `{}` as a real answer and paint an empty account.
      rethrowCallerAbort(failed, init.signal ?? undefined)
      throw new ApiError(UNREACHABLE_MESSAGE, 0)
    }
    return value
  } finally {
    deadline.dispose()
  }
}

function post<T>(path: string, token: string | undefined, body: unknown): Promise<T> {
  return request<T>(path, token, { method: 'POST', body: JSON.stringify(body) })
}

function conversationQuery(workspaceId: string, sessionId: string): string {
  return new URLSearchParams({ workspaceId, sessionId }).toString()
}

export const api = {
  pair(secret: string, deviceName: string): Promise<PairResult> {
    return post<PairResult>('/api/pair', undefined, { secret, deviceName })
  },

  status(token: string): Promise<RemoteServerInfo> {
    return request<RemoteServerInfo>('/api/status', token)
  },

  models(token: string): Promise<RemoteModelsResponse> {
    return request<RemoteModelsResponse>('/api/models', token)
  },

  workspaces(token: string): Promise<{ workspaces: RemoteWorkspace[] }> {
    return request<{ workspaces: RemoteWorkspace[] }>('/api/workspaces', token)
  },

  sessions(token: string, workspaceId: string): Promise<{ sessions: RemoteSession[] }> {
    return request<{ sessions: RemoteSession[] }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/sessions`,
      token
    )
  },

  session(token: string, workspaceId: string, sessionId: string, signal?: AbortSignal): Promise<SessionDetail> {
    return request<SessionDetail>(
      `/api/session?${conversationQuery(workspaceId, sessionId)}`,
      token,
      { signal },
      SESSION_TIMEOUT_MS
    )
  },

  /**
   * The home screen in one answer: projects, their conversations, and what is
   * moving. An older desktop has no such route and the store falls back to the
   * three separate reads.
   */
  home(token: string): Promise<RemoteHome> {
    return request<RemoteHome>('/api/home', token)
  },

  /**
   * The activity poll, conditional on the answer already on screen.
   *
   * The desktop returns a `304` when nothing it reports has changed, which is the
   * common case for a poll every eight seconds: the phone then keeps what it holds
   * instead of parsing the same body. `etag` is the last answer's tag.
   */
  async activity(
    token: string,
    etag?: string
  ): Promise<{ notModified: true; etag: string } | { notModified: false; value: RemoteActivity; etag: string }> {
    const headers = new Headers()
    headers.set('Authorization', `Bearer ${token}`)
    if (etag) headers.set('If-None-Match', etag)
    const deadline = withDeadline(undefined, REQUEST_TIMEOUT_MS)
    try {
      let response: Response
      try {
        response = await fetch('/api/activity', { headers, cache: 'no-store', signal: deadline.signal })
      } catch {
        throw new ApiError(UNREACHABLE_MESSAGE, 0)
      }
      if (response.status === 304) return { notModified: true, etag: etag ?? '' }
      let value: (RemoteActivity & { error?: string }) | null = null
      let failed: unknown = null
      try {
        value = (await response.json()) as RemoteActivity & { error?: string }
      } catch (cause) {
        failed = cause
      }
      if (!response.ok) {
        throw new ApiError(localizeServerError(value?.error, response.status), response.status)
      }
      if (failed || !value) throw new ApiError(UNREACHABLE_MESSAGE, 0)
      return { notModified: false, value, etag: response.headers.get('ETag') ?? '' }
    } finally {
      deadline.dispose()
    }
  },

  /** A prompt into an existing conversation, with pictures the reader attached. */
  message(
    token: string,
    workspaceId: string,
    sessionId: string,
    message: string,
    images: MessageImage[] = [],
    options?: MessageOptions
  ): Promise<{ ok: boolean }> {
    return post<{ ok: boolean }>('/api/message', token, {
      workspaceId,
      sessionId,
      message,
      ...(images.length ? { images } : {}),
      ...(options?.model ? { model: options.model } : {}),
      ...(options?.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {})
    })
  },

  /** The first prompt of a new conversation; the answer carries the new id. */
  startMessage(
    token: string,
    workspaceId: string,
    message: string,
    images: MessageImage[] = [],
    options?: MessageOptions
  ): Promise<{ ok: boolean; sessionId: string | null }> {
    return post<{ ok: boolean; sessionId: string | null }>('/api/message', token, {
      workspaceId,
      message,
      ...(images.length ? { images } : {}),
      ...(options?.model ? { model: options.model } : {}),
      ...(options?.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {})
    })
  },

  setSessionModel(
    token: string,
    workspaceId: string,
    sessionId: string,
    patch: SessionModelPatch
  ): Promise<{ ok: boolean; model: string | null; thinkingLevel: ThinkingLevel | null }> {
    return post<{ ok: boolean; model: string | null; thinkingLevel: ThinkingLevel | null }>(
      '/api/session/model',
      token,
      {
        workspaceId,
        sessionId,
        ...('model' in patch && patch.model !== undefined ? { model: patch.model } : {}),
        ...('thinkingLevel' in patch && patch.thinkingLevel !== undefined ? { thinkingLevel: patch.thinkingLevel } : {})
      }
    )
  },

  stop(token: string, workspaceId: string, sessionId: string): Promise<{ ok: boolean }> {
    return post<{ ok: boolean }>('/api/stop', token, { workspaceId, sessionId })
  },

  dialog(
    token: string,
    workspaceId: string,
    sessionId: string,
    id: string,
    response: DialogResponse
  ): Promise<{ ok: boolean }> {
    return post<{ ok: boolean }>('/api/dialog', token, { workspaceId, sessionId, id, response })
  },

  rename(token: string, workspaceId: string, sessionId: string, name: string): Promise<{ ok: boolean; name: string }> {
    return post<{ ok: boolean; name: string }>('/api/session/name', token, { workspaceId, sessionId, name })
  }
}

export interface EventStreamHandle {
  response: Response
  /** Parsed frames; the caller owns frame semantics, this owns the bytes. */
  reader: ReadableStreamDefaultReader<Uint8Array>
}

/** Open the live stream. The caller registers before reading the snapshot. */
export async function openEventStream(
  token: string,
  workspaceId: string,
  sessionId: string,
  signal: AbortSignal
): Promise<EventStreamHandle> {
  // The deadline covers the handshake only: once the headers arrive the
  // response is a long-lived body, and a timer that stayed armed would abort
  // a healthy stream in the middle of a run.
  const connect = new AbortController()
  const timer = setTimeout(() => {
    connect.abort(new DOMException('The stream did not answer.', 'TimeoutError'))
  }, STREAM_CONNECT_TIMEOUT_MS)
  const forward = (): void => connect.abort(signal.reason)
  signal.addEventListener('abort', forward, { once: true })
  let response: Response
  try {
    response = await fetch(`/api/events?${conversationQuery(workspaceId, sessionId)}`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
      signal: connect.signal
    })
  } catch (cause) {
    if (signal.aborted) throw cause
    if (
      connect.signal.aborted ||
      (cause instanceof DOMException && (cause.name === 'TimeoutError' || cause.name === 'AbortError'))
    ) {
      throw new ApiError('实时更新没有响应，正在重试。', 0)
    }
    throw new ApiError(UNREACHABLE_MESSAGE, 0)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', forward)
  }
  if (!response.ok || !response.body) {
    throw new ApiError(
      response.status === 429 ? '同时打开的实时连接过多，请稍后再试。' : '实时更新不可用。',
      response.status
    )
  }
  return { response, reader: response.body.getReader() }
}
