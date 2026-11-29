import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { ChevronLeft, ChevronRight, Folder, MessageSquare, Monitor, MoreHorizontal, Send, Plus, X } from 'lucide-react'
import {
  MAX_REMOTE_MESSAGE_CHARS,
  type AgentMessage,
  type PiEvent,
  type RemoteAccessDevice,
  type RemoteDialogRequest,
  type RemoteSession,
  type RemoteWorkspace
} from '@shared/types'
import { applyEventBatch, itemsFromMessages, type ThreadItem } from '@renderer/lib/thread'
import { beginStream } from '@renderer/lib/stream-events'
import {
  beginRemoteSendRequest,
  confirmDialogActions,
  finishRemoteSendRequest,
  restoreRemoteSessionItems,
  type RemoteSendRequests
} from './session-state'

const TOKEN_KEY = 'pi-desktop.remote.token'
const REMARK_PLUGINS = [remarkGfm]

interface ApiError extends Error {
  status?: number
}

interface SessionDetail {
  messages: AgentMessage[]
  truncated: boolean
  isRunning: boolean
  waitingForDesktop: boolean
  pendingDialog: RemoteDialogRequest | null
}

async function api<T>(path: string, token?: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  if (token) headers.set('Authorization', `Bearer ${token}`)
  if (init.body) headers.set('Content-Type', 'application/json')
  const response = await fetch(path, { ...init, headers, cache: 'no-store' })
  const value = await response.json().catch(() => ({})) as T & { error?: string }
  if (!response.ok) {
    const error = new Error(value.error || `请求失败（${response.status}）`) as ApiError
    error.status = response.status
    throw error
  }
  return value
}

function mobileName(): string {
  const agent = navigator.userAgent
  if (/iPad|iPhone|iPod/i.test(agent)) return 'iPhone'
  if (/Android/i.test(agent)) return '安卓手机'
  return '移动设备'
}

function sessionTitle(session: RemoteSession): string {
  return session.name?.trim() || session.preview || '新对话'
}

function formatTime(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(timestamp)
}

const MAX_COMPOSER_HEIGHT_PX = 150

function resizeTextarea(element: HTMLTextAreaElement | null): void {
  if (!element) return
  element.style.height = 'auto'
  element.style.height = `${Math.min(element.scrollHeight, MAX_COMPOSER_HEIGHT_PX)}px`
}

export function shouldClearSubmittedMessage(
  current: string,
  rawSubmitted: string,
  submittedMessage: string
): boolean {
  return current === rawSubmitted || current.trim() === submittedMessage
}

export function remoteToolStatusLabel(status: string): string {
  if (status === 'ok') return '完成'
  if (status === 'error') return '错误'
  if (status === 'aborted') return '已中止'
  if (status === 'running') return '运行中'
  return '等待'
}

export function RemoteApp() {
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_KEY) ?? '')
  const activeToken = useRef(token)
  activeToken.current = token
  const [pairSecret, setPairSecret] = useState(() => new URLSearchParams(location.hash.slice(1)).get('pair') ?? '')
  const [pairing, setPairing] = useState(false)
  const [pairingError, setPairingError] = useState('')
  const [workspaces, setWorkspaces] = useState<RemoteWorkspace[]>([])
  const [workspace, setWorkspace] = useState<RemoteWorkspace | null>(null)
  const [sessions, setSessions] = useState<RemoteSession[]>([])
  const [session, setSession] = useState<RemoteSession | null>(null)
  const [items, setItems] = useState<ThreadItem[]>([])
  const transcriptItems = useRef(items)
  transcriptItems.current = items
  const replaceItems = useCallback((next: ThreadItem[]) => {
    transcriptItems.current = next
    setItems(next)
  }, [])
  const updateItems = useCallback((update: (current: ThreadItem[]) => ThreadItem[]) => {
    replaceItems(update(transcriptItems.current))
  }, [replaceItems])
  const [truncated, setTruncated] = useState(false)
  const [running, setRunning] = useState(false)
  const [dialog, setDialog] = useState<RemoteDialogRequest | null>(null)
  const [dialogBusy, setDialogBusy] = useState(false)
  const [dialogInput, setDialogInput] = useState('')
  const [stopping, setStopping] = useState(false)
  const [newChat, setNewChat] = useState(false)
  const [newChatMessage, setNewChatMessage] = useState('')
  const [creatingChat, setCreatingChat] = useState(false)
  const creatingChatRef = useRef(false)
  const [loading, setLoading] = useState(false)
  const [loadingWorkspaces, setLoadingWorkspaces] = useState(false)
  const [workspacesError, setWorkspacesError] = useState('')
  const [confirmUnpair, setConfirmUnpair] = useState(false)
  const [sendingRequests, setSendingRequests] = useState<RemoteSendRequests>({})
  const sendingRequestsRef = useRef<RemoteSendRequests>({})
  const sendRequestSequence = useRef(0)
  const [message, setMessage] = useState('')
  const draftsByConversation = useRef<Map<string, string>>(new Map())
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const newChatRef = useRef<HTMLTextAreaElement>(null)
  const [error, setError] = useState('')
  const [streamConnected, setStreamConnected] = useState(false)
  const [view, setView] = useState<'projects' | 'sessions' | 'conversation'>('projects')
  const transcriptRef = useRef<HTMLDivElement>(null)
  const stickToBottom = useRef(true)
  const navigationLoad = useRef<AbortController | null>(null)
  const activeConversationKey = useRef<string | null>(null)
  activeConversationKey.current = workspace && session
    ? JSON.stringify([workspace.id, session.id])
    : null
  const activeSendKey = token && workspace && session
    ? JSON.stringify([token, workspace.id, session.id])
    : ''
  const sending = Boolean(activeSendKey && sendingRequests[activeSendKey] !== undefined)

  const cancelNavigationLoad = useCallback(() => {
    navigationLoad.current?.abort()
    navigationLoad.current = null
  }, [])

  const beginNavigationLoad = useCallback(() => {
    cancelNavigationLoad()
    const controller = new AbortController()
    navigationLoad.current = controller
    return controller
  }, [])

  const clearPairing = useCallback(() => {
    cancelNavigationLoad()
    activeToken.current = ''
    activeConversationKey.current = null
    draftsByConversation.current.clear()
    localStorage.removeItem(TOKEN_KEY)
    setToken('')
    setPairSecret('')
    setWorkspaces([])
    setWorkspace(null)
    setSessions([])
    setSession(null)
    replaceItems([])
    sendingRequestsRef.current = {}
    setSendingRequests({})
    setDialog(null)
    setDialogInput('')
    setMessage('')
    setNewChat(false)
    setNewChatMessage('')
    setConfirmUnpair(false)
    setWorkspacesError('')
    setLoadingWorkspaces(false)
    setError('')
    creatingChatRef.current = false
    setCreatingChat(false)
    setLoading(false)
    setView('projects')
  }, [cancelNavigationLoad, replaceItems])

  const clearPairingForToken = useCallback((accessToken: string) => {
    if (activeToken.current === accessToken) clearPairing()
  }, [clearPairing])

  const loadWorkspaces = useCallback(async (accessToken: string) => {
    const controller = beginNavigationLoad()
    setLoadingWorkspaces(true)
    setWorkspacesError('')
    try {
      const result = await api<{ workspaces: RemoteWorkspace[] }>('/api/workspaces', accessToken, {
        signal: controller.signal
      })
      if (controller.signal.aborted || activeToken.current !== accessToken) return
      setWorkspaces(result.workspaces)
      setWorkspacesError('')
      setError('')
    } catch (cause) {
      if (controller.signal.aborted || activeToken.current !== accessToken) return
      if ((cause as ApiError).status === 401) clearPairingForToken(accessToken)
      else {
        const messageText = cause instanceof Error ? cause.message : '无法加载项目。'
        setWorkspacesError(messageText)
        setError(messageText)
      }
    } finally {
      if (navigationLoad.current === controller) {
        navigationLoad.current = null
        setLoadingWorkspaces(false)
      }
    }
  }, [beginNavigationLoad, clearPairingForToken])

  const loadSession = useCallback(async (
    accessToken: string,
    selectedWorkspace: RemoteWorkspace,
    selectedSession: RemoteSession
  ) => {
    const controller = beginNavigationLoad()
    setLoading(true)
    try {
      const query = new URLSearchParams({ workspaceId: selectedWorkspace.id, sessionId: selectedSession.id })
      const result = await api<SessionDetail>(`/api/session?${query}`, accessToken, {
        signal: controller.signal
      })
      if (controller.signal.aborted || activeToken.current !== accessToken) return
      replaceItems(itemsFromMessages(result.messages))
      setTruncated(result.truncated)
      setRunning(result.isRunning)
      setDialog(result.pendingDialog)
      setDialogInput(result.pendingDialog?.prefill ?? '')
      setError('')
    } catch (cause) {
      if (controller.signal.aborted || activeToken.current !== accessToken) return
      if ((cause as ApiError).status === 401) clearPairingForToken(accessToken)
      else setError(cause instanceof Error ? cause.message : '无法加载对话。')
    } finally {
      if (navigationLoad.current === controller) {
        navigationLoad.current = null
        setLoading(false)
      }
    }
  }, [beginNavigationLoad, clearPairingForToken, replaceItems])

  useEffect(() => () => cancelNavigationLoad(), [cancelNavigationLoad])

  const connectPhone = async () => {
    if (!pairSecret || pairing) return
    setPairing(true)
    setPairingError('')
    try {
      const result = await api<{ accessToken: string; device: RemoteAccessDevice }>('/api/pair', undefined, {
      method: 'POST',
        body: JSON.stringify({ secret: pairSecret, deviceName: mobileName() })
      })
      localStorage.setItem(TOKEN_KEY, result.accessToken)
      activeToken.current = result.accessToken
      history.replaceState(null, '', `${location.pathname}${location.search}`)
      setPairSecret('')
      setToken(result.accessToken)
    } catch (cause) {
      setPairingError(cause instanceof Error ? cause.message : '配对失败。')
    } finally {
      setPairing(false)
    }
  }

  useEffect(() => {
    if (token) void loadWorkspaces(token)
  }, [token, loadWorkspaces])

  useEffect(() => {
    if (!token || !workspace || !session) return
    const controller = new AbortController()
    const conversationKey = JSON.stringify([workspace.id, session.id])
    const isActive = () => !controller.signal.aborted
      && activeToken.current === token
      && activeConversationKey.current === conversationKey
    let refreshTimer: number | undefined
    let frameHandle: number | null = null
    const pendingEvents: { event: PiEvent; context: { sessionKey: string } }[] = []
    const streamContext = { sessionKey: session.id }
    const query = new URLSearchParams({ workspaceId: workspace.id, sessionId: session.id })
    beginStream(session.id)

    const cancelFrame = () => {
      if (frameHandle !== null) {
        window.cancelAnimationFrame(frameHandle)
        frameHandle = null
      }
    }

    const flushPendingEvents = () => {
      cancelFrame()
      if (pendingEvents.length === 0 || !isActive()) {
        pendingEvents.length = 0
        return
      }
      const batch = pendingEvents.splice(0)
      updateItems((current) => applyEventBatch(current, batch))
    }

    const scheduleFlush = () => {
      if (frameHandle !== null) return
      let completed = false
      const handle = window.requestAnimationFrame(() => {
        completed = true
        frameHandle = null
        flushPendingEvents()
      })
      if (!completed) frameHandle = handle
    }

    /**
     * Read the transcript over HTTP without touching the error banner: used
     * when the live stream cannot be established at all, so a phone that only
     * cannot get SSE still reads the conversation.
     */
    const readSnapshot = async (source: string) => {
      try {
        const detailQuery = new URLSearchParams({ workspaceId: workspace.id, sessionId: session.id })
        const snapshot = await api<SessionDetail>(`/api/session?${detailQuery}`, token, {
          signal: controller.signal
        })
        if (!isActive()) return
        cancelFrame()
        pendingEvents.length = 0
        replaceItems(restoreRemoteSessionItems(snapshot.messages, [], session.id, transcriptItems.current))
        setTruncated(snapshot.truncated)
        setRunning(snapshot.isRunning)
        setDialog(snapshot.pendingDialog)
        setDialogInput(snapshot.pendingDialog?.prefill ?? '')
      } catch (cause) {
        if (source === 'stream-unavailable') return
        setError(cause instanceof Error ? cause.message : '无法加载对话。')
      } finally {
        if (isActive()) setLoading(false)
      }
    }

    const queueBatchEvent = (event: PiEvent) => {
      if (event.type === 'message_update' && pendingEvents.length > 0) {
        const prev = pendingEvents[pendingEvents.length - 1].event
        if (prev.type === 'message_update') {
          const prevPart = prev.assistantMessageEvent as { type?: string; contentIndex?: number; delta?: string } | undefined
          const nextPart = event.assistantMessageEvent as { type?: string; contentIndex?: number; delta?: string } | undefined
          if (
            prevPart &&
            nextPart &&
            prevPart.type === nextPart.type &&
            (prevPart.type === 'text_delta' || prevPart.type === 'thinking_delta') &&
            prevPart.contentIndex !== undefined &&
            prevPart.contentIndex === nextPart.contentIndex
          ) {
            pendingEvents[pendingEvents.length - 1] = {
              event: {
                ...prev,
                assistantMessageEvent: {
                  ...prevPart,
                  delta: (prevPart.delta ?? '') + (nextPart.delta ?? '')
                }
              },
              context: streamContext
            }
            scheduleFlush()
            return
          }
        }
      }
      pendingEvents.push({ event, context: streamContext })
      scheduleFlush()
    }

    const consume = async () => {
      let connectedBefore = false
      let snapshotGeneration = 0
      const pendingReconnectEvents: PiEvent[] = []

      const updateRuntimeState = (event: PiEvent) => {
        if (event.type === 'agent_start') setRunning(true)
        if (event.type === 'remote_dialog_request') {
          const request = event as unknown as RemoteDialogRequest
          setDialog(request)
          setDialogInput(typeof request.prefill === 'string' ? request.prefill : '')
        }
        if (event.type === 'remote_dialog_closed') {
          setDialog((current) => (current && current.id === event.id ? null : current))
          setDialogBusy(false)
        }
        if (event.type === 'agent_settled') {
          setRunning(false)
          setDialog(null)
          if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
          refreshTimer = window.setTimeout(() => {
            refreshTimer = undefined
            if (isActive()) void loadSession(token, workspace, session)
          }, 250)
        }
      }

      const applyEventNow = (event: PiEvent, immediate = false) => {
        updateRuntimeState(event)
        if (immediate || event.type === 'agent_settled' || event.type === 'message_end') {
          if (pendingEvents.length > 0) {
            pendingEvents.push({ event, context: streamContext })
            flushPendingEvents()
            return
          }
          cancelFrame()
          updateItems((current) => applyEventBatch(current, [{ event, context: streamContext }]))
          return
        }
        queueBatchEvent(event)
      }

      const applyFrame = (frame: string, bufferedEvents: PiEvent[] | null) => {
        if (!isActive()) return
        const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart()).join('\n')
        if (!data) return
        try {
          const event = JSON.parse(data) as PiEvent
          if (bufferedEvents) bufferedEvents.push(event)
          else applyEventNow(event)
        } catch {
          /* a malformed frame does not interrupt the remaining stream */
        }
      }

      while (!controller.signal.aborted) {
        let reconnecting = false
        let generation = 0
        let bufferedEvents: PiEvent[] | null = null
        let snapshotHandled = false
        let snapshotController: AbortController | undefined
        try {
          reconnecting = connectedBefore
          const response = await fetch(`/api/events?${query}`, {
            headers: { Authorization: `Bearer ${token}` },
            cache: 'no-store',
            signal: controller.signal
          })
          if (response.status === 401) {
            clearPairingForToken(token)
            return
          }
          if (!response.ok || !response.body) throw new Error('实时更新不可用。')
          connectedBefore = true
          generation = ++snapshotGeneration
          setStreamConnected(true)
          setError('')
          // Register first, read the snapshot second — on the first connection
          // as well as on a reconnect. Frames that arrive while the snapshot
          // loads are buffered and replayed over it, so a delta cannot be lost
          // between the snapshot read and the stream registration, and the
          // snapshot cannot overwrite frames the phone already shows.
          bufferedEvents = reconnecting ? pendingReconnectEvents.splice(0) : []
          if (!reconnecting) setLoading(true)
          const reader = response.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ''

          let snapshotTask: Promise<void> = Promise.resolve()
          {
            snapshotController = new AbortController()
            const abortSnapshot = () => snapshotController?.abort()
            controller.signal.addEventListener('abort', abortSnapshot, { once: true })
            const detailQuery = new URLSearchParams({ workspaceId: workspace.id, sessionId: session.id })
            snapshotTask = api<SessionDetail>(`/api/session?${detailQuery}`, token, {
              signal: snapshotController.signal
            }).then((snapshot) => {
              if (!isActive() || generation !== snapshotGeneration) return
              cancelFrame()
              pendingEvents.length = 0
              const events = bufferedEvents ?? []
              const restored = restoreRemoteSessionItems(
                snapshot.messages,
                events,
                session.id,
                transcriptItems.current
              )
              replaceItems(restored)
              setTruncated(snapshot.truncated)
              setRunning(snapshot.isRunning)
              setDialog(snapshot.pendingDialog)
              setDialogInput(snapshot.pendingDialog?.prefill ?? '')
              for (const event of events) updateRuntimeState(event)
              bufferedEvents = null
              snapshotHandled = true
              if (!reconnecting) setLoading(false)
            }).catch((cause: unknown) => {
              if (!isActive() || generation !== snapshotGeneration) return
              if ((cause as ApiError).status === 401) {
                clearPairingForToken(token)
                snapshotHandled = true
                return
              }
              setError(cause instanceof Error ? cause.message : '无法恢复对话。')
              if (!reconnecting) setLoading(false)
              const events = bufferedEvents ?? []
              bufferedEvents = null
              for (const event of events) updateRuntimeState(event)
              if (events.length > 0) {
                cancelFrame()
                pendingEvents.length = 0
                updateItems((current) =>
                  applyEventBatch(current, events.map((event) => ({ event, context: streamContext })))
                )
              }
              snapshotHandled = true
            })
            void snapshotTask.finally(() => {
              controller.signal.removeEventListener('abort', abortSnapshot)
            })
          }

          while (!controller.signal.aborted) {
            const { value, done } = await reader.read()
            if (!isActive()) break
            buffer += decoder.decode(value, { stream: !done })
            let split = buffer.indexOf('\n\n')
            while (split >= 0) {
              applyFrame(buffer.slice(0, split), bufferedEvents)
              buffer = buffer.slice(split + 2)
              split = buffer.indexOf('\n\n')
            }
            if (done) break
          }
          if (!snapshotHandled && bufferedEvents) {
            if (snapshotGeneration === generation) snapshotGeneration += 1
            pendingReconnectEvents.push(...bufferedEvents)
            bufferedEvents = null
            snapshotController?.abort()
          }
        } catch (cause) {
          if (!snapshotHandled && bufferedEvents) {
            if (snapshotGeneration === generation) snapshotGeneration += 1
            pendingReconnectEvents.push(...bufferedEvents)
            bufferedEvents = null
            snapshotController?.abort()
          }
          if (!isActive()) break
          if ((cause as ApiError).status === 401) {
            clearPairingForToken(token)
            return
          }
          // The stream could not be established (capacity, a proxy, a network
          // that blocks long-lived requests). The transcript is still readable
          // over plain HTTP, so read it once here instead of showing an empty
          // conversation; the retry loop will merge live frames when the stream
          // comes back. The disconnect message stays on screen either way.
          if (!reconnecting && !snapshotHandled) void readSnapshot('stream-unavailable')
          setError(cause instanceof Error ? cause.message : '实时更新已断开。')
          if (!reconnecting) setLoading(false)
        }
        if (isActive()) setStreamConnected(false)
        if (!isActive()) break
        await new Promise<void>((resolve) => {
          const retry = () => {
            window.clearTimeout(timer)
            controller.signal.removeEventListener('abort', retry)
            resolve()
          }
          const timer = window.setTimeout(retry, 1500)
          controller.signal.addEventListener('abort', retry, { once: true })
        })
      }
    }

    void consume()
    return () => {
      controller.abort()
      cancelFrame()
      pendingEvents.length = 0
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      setStreamConnected(false)
    }
  }, [token, workspace, session, clearPairingForToken, loadSession, updateItems])

  useEffect(() => {
    const transcript = transcriptRef.current
    if (transcript && stickToBottom.current) transcript.scrollTop = transcript.scrollHeight
  }, [items, loading])

  useEffect(() => {
    resizeTextarea(composerRef.current)
  }, [message, view])

  useEffect(() => {
    if (newChat) resizeTextarea(newChatRef.current)
  }, [newChatMessage, newChat])

  const updateComposerMessage = (value: string) => {
    setMessage(value)
    const key = activeConversationKey.current
    if (!key) return
    if (value) draftsByConversation.current.set(key, value)
    else draftsByConversation.current.delete(key)
  }

  const title = useMemo(() => {
    if (view === 'conversation' && session) return sessionTitle(session)
    if (view === 'sessions' && workspace) return workspace.name
    return '项目'
  }, [session, view, workspace])

  const goBack = () => {
    setError('')
    setConfirmUnpair(false)
    cancelNavigationLoad()
    setLoading(false)
    if (view === 'conversation') {
      setView('sessions')
      setSession(null)
      setMessage('')
      replaceItems([])
      setDialog(null)
    } else if (view === 'sessions') {
      setView('projects')
      setWorkspace(null)
      setSessions([])
      setNewChat(false)
      setNewChatMessage('')
    }
  }

  const openWorkspace = async (selected: RemoteWorkspace) => {
    const controller = beginNavigationLoad()
    setConfirmUnpair(false)
    setNewChat(false)
    setNewChatMessage('')
    setLoading(true)
    setError('')
    try {
      const result = await api<{ sessions: RemoteSession[] }>(
        `/api/workspaces/${encodeURIComponent(selected.id)}/sessions`, token, {
          signal: controller.signal
        }
      )
      if (controller.signal.aborted || activeToken.current !== token) return
      setWorkspace(selected)
      setSessions(result.sessions)
      setView('sessions')
    } catch (cause) {
      if (controller.signal.aborted || activeToken.current !== token) return
      if ((cause as ApiError).status === 401) clearPairingForToken(token)
      else setError(cause instanceof Error ? cause.message : '无法加载对话列表。')
    } finally {
      if (navigationLoad.current === controller) {
        navigationLoad.current = null
        setLoading(false)
      }
    }
  }

  const openSession = (selected: RemoteSession) => {
    if (!workspace) return
    const nextConversationKey = JSON.stringify([workspace.id, selected.id])
    stickToBottom.current = true
    setSession(selected)
    setMessage(draftsByConversation.current.get(nextConversationKey) ?? '')
    replaceItems([])
    setDialog(null)
    setView('conversation')
    // The stream effect registers and then reads the snapshot, in that order,
    // so opening a running conversation cannot miss the deltas in between; the
    // loading row covers the moment until its snapshot arrives.
    setLoading(true)
  }

  /** POST /api/stop: the deliberate stop, same as the desktop session bar. */
  const stopRun = async () => {
    if (!workspace || !session || stopping) return
    setStopping(true)
    setError('')
    try {
      await api('/api/stop', token, {
        method: 'POST',
        body: JSON.stringify({ workspaceId: workspace.id, sessionId: session.id })
      })
    } catch (cause) {
      if ((cause as ApiError).status === 401) clearPairingForToken(token)
      else setError(cause instanceof Error ? cause.message : '无法停止该对话。')
    } finally {
      setStopping(false)
    }
  }

  /** POST /api/dialog: answer the forwarded blocking dialog from the phone. */
  const answerDialog = async (response: { value?: string; confirmed?: boolean; cancelled?: boolean }) => {
    if (!workspace || !session || !dialog || dialogBusy) return
    setDialogBusy(true)
    const answered = dialog
    try {
      await api('/api/dialog', token, {
        method: 'POST',
        body: JSON.stringify({ workspaceId: workspace.id, sessionId: session.id, id: answered.id, response })
      })
      // The closed event normally clears the card; clearing here too means a
      // dropped SSE connection cannot leave a stale answer form behind.
      setDialog((current) => (current && current.id === answered.id ? null : current))
    } catch (cause) {
      if ((cause as ApiError).status === 401) clearPairingForToken(token)
      else if ((cause as ApiError).status === 409) {
        setDialog(null)
        void loadSession(token, workspace, session)
      } else {
        setError(cause instanceof Error ? cause.message : '无法发送回答。')
      }
    } finally {
      setDialogBusy(false)
    }
  }

  /** The first message of a brand-new conversation in the open workspace. */
  const startNewConversation = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!workspace || !newChatMessage.trim() || creatingChatRef.current) return
    const submitted = newChatMessage.trim()
    creatingChatRef.current = true
    setCreatingChat(true)
    const controller = beginNavigationLoad()
    setError('')
    try {
      const result = await api<{ ok: boolean; sessionId: string | null }>('/api/message', token, {
        method: 'POST',
        body: JSON.stringify({ workspaceId: workspace.id, message: submitted }),
        signal: controller.signal
      })
      if (controller.signal.aborted || activeToken.current !== token) return
      setNewChat(false)
      setNewChatMessage('')
      if (result.sessionId) {
        const stub: RemoteSession = {
          id: result.sessionId,
          name: submitted,
          preview: submitted,
          updatedAt: Date.now(),
          messageCount: 1,
          isRunning: true
        }
        openSession(stub)
      } else {
        await openWorkspace(workspace)
      }
    } catch (cause) {
      if (controller.signal.aborted || activeToken.current !== token) return
      if ((cause as ApiError).status === 401) clearPairingForToken(token)
      else setError(cause instanceof Error ? cause.message : '无法开始新对话。')
    } finally {
      creatingChatRef.current = false
      setCreatingChat(false)
      if (navigationLoad.current === controller) navigationLoad.current = null
    }
  }

  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!workspace || !session || !message.trim()) return
    const conversationKey = JSON.stringify([workspace.id, session.id])
    const rawSubmitted = message
    const submittedMessage = rawSubmitted.trim()
    const requestToken = token
    const requestKey = JSON.stringify([requestToken, workspace.id, session.id])
    if (sendingRequestsRef.current[requestKey] !== undefined) return
    stickToBottom.current = true
    const requestId = ++sendRequestSequence.current
    const startedRequests = beginRemoteSendRequest(sendingRequestsRef.current, requestKey, requestId)
    sendingRequestsRef.current = startedRequests
    setSendingRequests(startedRequests)
    setError('')
    try {
      await api('/api/message', token, {
        method: 'POST',
        body: JSON.stringify({ workspaceId: workspace.id, sessionId: session.id, message: submittedMessage })
      })
      const savedDraft = draftsByConversation.current.get(conversationKey)
      if (savedDraft !== undefined && shouldClearSubmittedMessage(savedDraft, rawSubmitted, submittedMessage)) {
        draftsByConversation.current.delete(conversationKey)
      }
      if (activeToken.current === requestToken && activeConversationKey.current === conversationKey) {
        setMessage((current) => shouldClearSubmittedMessage(current, rawSubmitted, submittedMessage) ? '' : current)
        setError('')
      }
    } catch (cause) {
      if ((cause as ApiError).status === 401) clearPairingForToken(requestToken)
      else if (activeToken.current === requestToken && activeConversationKey.current === conversationKey) {
        setError(cause instanceof Error ? cause.message : '无法发送消息。')
      }
    } finally {
      const current = sendingRequestsRef.current
      const finishedRequests = finishRemoteSendRequest(current, requestKey, requestId)
      if (finishedRequests !== current) {
        sendingRequestsRef.current = finishedRequests
        setSendingRequests(finishedRequests)
      }
    }
  }

  if (!token) {
    return (
      <main className="remote-shell remote-pair">
        <div className="remote-brand">Pi Desktop</div>
        <h1>{pairing ? '正在连接…' : '连接到 Pi Desktop'}</h1>
        <p className="remote-lead">通过同一 Wi-Fi 网络查看项目对话并发送消息。</p>
        <div className="remote-device">
          <span className="remote-device__glyph"><Monitor size={21} /></span>
          <span><strong>工作电脑</strong><small>Pi Desktop · 局域网</small></span>
          <span className="remote-online" />
        </div>
        {pairingError ? <div className="remote-error">{pairingError}</div> : null}
        {pairing ? <div className="remote-loading">正在验证一次性配对码</div> : null}
        {!pairing && !pairingError && !pairSecret ? (
          <p className="remote-muted">请在 Pi Desktop 的“远程访问”设置中扫描配对二维码。</p>
        ) : null}
        {pairSecret ? (
          <button className="remote-primary" onClick={() => void connectPhone()} disabled={pairing}>
            {pairing ? '正在连接…' : pairingError ? '重试连接' : '连接'}
          </button>
        ) : null}
      </main>
    )
  }

  return (
    <main className="remote-shell">
      <header className="remote-header">
        {view !== 'projects' ? <button className="remote-back" onClick={goBack} aria-label="返回"><ChevronLeft size={22} /></button> : null}
        <div className="remote-header__title">
          {view === 'conversation' ? <span className="remote-brand-small">Pi Desktop</span> : <h1>{title}</h1>}
          {view === 'conversation' && workspace ? <small>{workspace.name} / {session?.name || '对话'}</small> : null}
        </div>
        {view === 'projects' ? (
          <button
            className="remote-menu"
            onClick={() => setConfirmUnpair((current) => !current)}
            aria-label="断开连接选项"
            aria-expanded={confirmUnpair}
            title="断开连接"
          >
            <MoreHorizontal size={20} />
          </button>
        ) : null}
      </header>

      {view === 'projects' ? (
        <section className="remote-list-view remote-list-view--projects">
          {confirmUnpair ? (
            <div className="remote-unpair-bar" role="alertdialog" aria-label="确认断开连接">
              <div className="remote-unpair-bar__text">断开后需要重新扫描桌面端二维码配对。</div>
              <div className="remote-dialog__actions">
                <button
                  type="button"
                  className="remote-dialog__option"
                  onClick={() => setConfirmUnpair(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="remote-dialog__option remote-dialog__option--danger"
                  onClick={clearPairing}
                >
                  断开连接
                </button>
              </div>
            </div>
          ) : null}
          {workspaces.map((item) => (
            <button className="remote-row remote-project" key={item.id} onClick={() => void openWorkspace(item)}>
              <span className="remote-project-icon">{item.icon || <Folder size={19} />}</span>
              <span className="remote-row__body"><strong>{item.name}</strong><small>查看最近的对话</small></span>
              <span className="remote-chevron"><ChevronRight size={18} /></span>
            </button>
          ))}
          {!workspaces.length && workspacesError ? (
            <div className="remote-empty">
              <div>{workspacesError}</div>
              <button
                type="button"
                className="remote-dialog__option remote-dialog__option--primary remote-empty__retry"
                onClick={() => void loadWorkspaces(token)}
                disabled={loadingWorkspaces}
              >
                {loadingWorkspaces ? '正在重试…' : '重试'}
              </button>
            </div>
          ) : null}
          {!workspaces.length && !workspacesError && !error && !loadingWorkspaces ? (
            <div className="remote-empty">桌面端还没有登记的项目。</div>
          ) : null}
        </section>
      ) : null}

      {view === 'sessions' ? (
        <section className="remote-list-view">
          <div className="remote-section-title">最近对话</div>
          {newChat ? (
            <form className="remote-composer remote-composer--new" onSubmit={(event) => void startNewConversation(event)}>
              <textarea
                ref={newChatRef}
                aria-label="新对话的第一条消息"
                maxLength={MAX_REMOTE_MESSAGE_CHARS}
                value={newChatMessage}
                onChange={(event) => setNewChatMessage(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault()
                    event.currentTarget.form?.requestSubmit()
                  }
                }}
                placeholder="向新对话发送第一条消息…"
                rows={1}
                autoFocus
              />
              <button className="remote-send" type="submit" disabled={!newChatMessage.trim() || creatingChat} aria-label="发送">
                {creatingChat ? <span className="remote-spinner remote-spinner--light" /> : <Send size={18} />}
              </button>
            </form>
          ) : null}
          <button className="remote-row remote-session remote-new-chat" onClick={() => setNewChat((current) => !current)}>
            <span className="remote-session-icon"><Plus size={16} /></span>
            <span className="remote-row__body"><strong>新建对话</strong><small>在 {workspace?.name} 中开始</small></span>
          </button>
          {sessions.map((item) => (
            <button className="remote-row remote-session" key={item.id} onClick={() => openSession(item)}>
              <span className="remote-session-icon"><MessageSquare size={16} /></span>
              <span className="remote-row__body"><strong>{sessionTitle(item)}</strong>
                <small>{item.isRunning ? '正在运行' : formatTime(item.updatedAt)} · {item.messageCount} 条消息</small>
              </span>
              <span className={item.isRunning ? 'remote-dot remote-dot--running' : 'remote-dot'} />
            </button>
          ))}
          {!sessions.length && !loading && !error ? <div className="remote-empty">这个项目还没有对话。</div> : null}
        </section>
      ) : null}

      {view === 'conversation' ? (
        <>
          <div
            className="remote-transcript"
            ref={transcriptRef}
            onScroll={(event) => {
              const element = event.currentTarget
              stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 100
            }}
          >
            {truncated ? <div className="remote-history-note">已省略较早的对话记录</div> : null}
            {items.map((item) => <RemoteMessage key={item.id} item={item} />)}
            {loading ? <div className="remote-loading">正在加载对话…</div> : null}
            {dialog ? (
              <div className="remote-dialog">
                <div className="remote-dialog__title">{dialog.title || 'Pi 在等待你的回答'}</div>
                {dialog.message ? <div className="remote-dialog__message">{dialog.message}</div> : null}
                {dialog.method === 'select' && dialog.options ? (
                  <div className="remote-dialog__actions">
                    {/* The option text is the answer itself: Pi resolves the
                        dialog with exactly this string, so it is shown whole and
                        sent unchanged, and the key is the position — two options
                        that read the same must still be two buttons. */}
                    {dialog.options.map((option, index) => (
                      <button
                        type="button"
                        className="remote-dialog__option"
                        key={`${index}:${option}`}
                        title={option}
                        disabled={dialogBusy}
                        onClick={() => void answerDialog({ value: option })}
                      >{option}</button>
                    ))}
                    <button
                      type="button"
                      className="remote-dialog__option remote-dialog__option--cancel"
                      disabled={dialogBusy}
                      onClick={() => void answerDialog({ cancelled: true })}
                    >取消</button>
                  </div>
                ) : null}
                {dialog.method === 'confirm' ? (
                  <div className="remote-dialog__actions">
                    {confirmDialogActions(dialog.options).map((action, index) => (
                      <button
                        className="remote-dialog__option"
                        key={`${action.label}-${index}`}
                        disabled={dialogBusy}
                        onClick={() => void answerDialog(action.response)}
                      >{action.label}</button>
                    ))}
                  </div>
                ) : null}
                {dialog.method === 'input' || dialog.method === 'editor' ? (
                  <form
                    className="remote-dialog__form"
                    onSubmit={(event) => {
                      event.preventDefault()
                      if (!dialogInput.trim()) return
                      void answerDialog({ value: dialogInput })
                    }}
                  >
                    {dialog.method === 'editor' ? (
                      <textarea
                        aria-label="回答"
                        maxLength={32_000}
                        rows={4}
                        value={dialogInput}
                        placeholder={dialog.placeholder || '输入回答…'}
                        onChange={(event) => setDialogInput(event.target.value)}
                      />
                    ) : (
                      <input
                        aria-label="回答"
                        maxLength={2_000}
                        type="text"
                        value={dialogInput}
                        placeholder={dialog.placeholder || '输入回答…'}
                        onChange={(event) => setDialogInput(event.target.value)}
                      />
                    )}
                    <div className="remote-dialog__actions">
                      <button type="button" className="remote-dialog__option" disabled={dialogBusy} onClick={() => void answerDialog({ cancelled: true })}>取消</button>
                      <button type="submit" className="remote-dialog__option remote-dialog__option--primary" disabled={dialogBusy || !dialogInput.trim()}>{dialogBusy ? '发送中…' : '发送'}</button>
                    </div>
                  </form>
                ) : null}
              </div>
            ) : null}
            {running && !dialog ? <div className="remote-running"><span className="remote-spinner" />{streamConnected ? 'Pi 正在工作' : 'Pi 正在工作 · 等待连接'}</div> : null}
          </div>
          {running ? (
            <button className="remote-stop" onClick={() => void stopRun()} disabled={stopping}>
              {stopping ? '正在停止…' : '停止运行'}
            </button>
          ) : null}
          <form className="remote-composer" onSubmit={(event) => void send(event)}>
            <textarea
              ref={composerRef}
              aria-label="输入消息"
              maxLength={MAX_REMOTE_MESSAGE_CHARS}
              value={message}
              onChange={(event) => updateComposerMessage(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  event.currentTarget.form?.requestSubmit()
                }
              }}
              placeholder="输入消息…"
              rows={1}
            />
            <button className="remote-send" type="submit" disabled={!message.trim() || sending} aria-label="发送">
              {sending ? <span className="remote-spinner remote-spinner--light" /> : <Send size={18} />}
            </button>
          </form>
        </>
      ) : null}

      {error ? (
        <div className="remote-error remote-error--floating" role="alert">
          <span className="remote-error__text">{error}</span>
          <button
            type="button"
            className="remote-error__dismiss"
            onClick={() => setError('')}
            aria-label="关闭错误提示"
          >
            <X size={16} />
          </button>
        </div>
      ) : null}
      {loading && view !== 'conversation' ? <div className="remote-loading remote-loading--overlay">正在加载…</div> : null}
    </main>
  )
}

const RemoteMessage = memo(function RemoteMessage({ item }: { item: ThreadItem }) {
  if (item.kind === 'user') {
    return (
      <article className="remote-message remote-message--user">
        <div className="remote-message__meta">你 <time>{formatTime(item.timestamp)}</time></div>
        <div className="remote-message__body">{item.text || (item.images.length ? '图片' : '')}</div>
      </article>
    )
  }
  if (item.kind === 'assistant') {
    return (
      <article className="remote-message remote-message--assistant">
        <div className="remote-message__meta"><span className="remote-assistant-mark">›</span> Pi Desktop <time>{formatTime(item.timestamp)}</time></div>
        {item.blocks.map((block, index) => {
          if (block.type === 'thinking') return <div className="remote-thinking" key={`${item.id}-${index}`}>思考中</div>
          if (block.type === 'toolCall') return <div className="remote-tool-call" key={block.id}>{block.name}</div>
          if (block.type === 'image') return <div className="remote-muted" key={`${item.id}-${index}`}>图片</div>
          return (
            <div className="remote-markdown" key={`${item.id}-${index}`}>
              <ReactMarkdown remarkPlugins={REMARK_PLUGINS}>{block.text}</ReactMarkdown>
            </div>
          )
        })}
      </article>
    )
  }
  if (item.kind === 'tool') {
    const label = item.toolName.replace(/[_-]+/g, ' ')
    return (
      <details className="remote-tool" key={item.id}>
        <summary><span className="remote-tool__icon">›</span><strong>{label}</strong>
          <span className={`remote-tool__state remote-tool__state--${item.status}`}>{remoteToolStatusLabel(item.status)}</span>
        </summary>
        {item.progress || item.result ? <pre>{(item.progress || item.result || '').slice(0, 8_000)}</pre> : null}
      </details>
    )
  }
  if (item.kind === 'bash') {
    return <details className="remote-tool"><summary><strong>命令行</strong><span className="remote-tool__state">已完成</span></summary><pre>{item.command}{item.output ? `\n${item.output.slice(0, 8_000)}` : ''}</pre></details>
  }
  if (item.kind === 'roundBreak') return null
  return <div className={`remote-notice remote-notice--${item.level}`}>{item.text}</div>
})
