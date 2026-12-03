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
  RemoteServerInfo,
  RemoteSession,
  RemoteWorkspace
} from '@shared/types'

export class ApiError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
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
  pendingDialog: RemoteDialogRequest | null
}

export interface DialogResponse {
  value?: string
  confirmed?: boolean
  cancelled?: boolean
}

async function request<T>(path: string, token: string | undefined, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  if (token) headers.set('Authorization', `Bearer ${token}`)
  if (init.body) headers.set('Content-Type', 'application/json')
  let response: Response
  try {
    response = await fetch(path, { ...init, headers, cache: 'no-store' })
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause
    throw new ApiError('无法连接到工作电脑，请确认它在同一 Wi-Fi 网络并已开启远程访问。', 0)
  }
  const value = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) {
    throw new ApiError(value.error || `请求失败（${response.status}）`, response.status)
  }
  return value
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
    return request<SessionDetail>(`/api/session?${conversationQuery(workspaceId, sessionId)}`, token, { signal })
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
    let response: Response
    try {
      response = await fetch('/api/activity', { headers, cache: 'no-store' })
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') throw cause
      throw new ApiError('无法连接到工作电脑，请确认它在同一 Wi-Fi 网络并已开启远程访问。', 0)
    }
    if (response.status === 304) return { notModified: true, etag: etag ?? '' }
    const value = (await response.json().catch(() => ({}))) as RemoteActivity & { error?: string }
    if (!response.ok) {
      throw new ApiError(value.error || `请求失败（${response.status}）`, response.status)
    }
    return { notModified: false, value, etag: response.headers.get('ETag') ?? '' }
  },

  /** A prompt into an existing conversation. */
  message(token: string, workspaceId: string, sessionId: string, message: string): Promise<{ ok: boolean }> {
    return post<{ ok: boolean }>('/api/message', token, { workspaceId, sessionId, message })
  },

  /** The first prompt of a new conversation; the answer carries the new id. */
  startMessage(token: string, workspaceId: string, message: string): Promise<{ ok: boolean; sessionId: string | null }> {
    return post<{ ok: boolean; sessionId: string | null }>('/api/message', token, { workspaceId, message })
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
  const response = await fetch(`/api/events?${conversationQuery(workspaceId, sessionId)}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
    signal
  })
  if (!response.ok || !response.body) {
    throw new ApiError(
      response.status === 429 ? '同时打开的实时连接过多，请稍后再试。' : '实时更新不可用。',
      response.status
    )
  }
  return { response, reader: response.body.getReader() }
}
