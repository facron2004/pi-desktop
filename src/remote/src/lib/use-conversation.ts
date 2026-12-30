/**
 * One live conversation at a time, and it has to survive a phone.
 *
 * A mobile browser stops running a backgrounded page: it throttles timers, then
 * freezes the tab, then drops the socket without telling anyone. So the stream
 * here is written the way a phone behaves rather than the way a desktop does:
 *
 * - The stream registers before the snapshot is read, and frames that arrive
 *   meanwhile are buffered and replayed over it. A delta can therefore never be
 *   lost between the two, and the snapshot can never overwrite a frame the phone
 *   already drew.
 * - A failed connection keeps the transcript on screen. Losing the network is
 *   not a failed run and must not blank the conversation.
 * - The retry delay backs off to ten seconds and is skipped when the tab becomes
 *   visible again, because a reader who just unlocked their phone should not
 *   wait out a backoff timer they never saw.
 * - A stream that went quiet while the tab was hidden is abandoned on resume: a
 *   frozen socket does not error, it simply stops, and the watchdog below is the
 *   only thing that notices.
 */
import { useEffect } from 'react'
import type { PiEvent, RemoteDialogRequest, ThinkingLevel } from '@shared/types'
import { applyEventBatch } from '@renderer/lib/thread'
import { beginStream } from '@renderer/lib/stream-events'
import { api, ApiError, openEventStream, type SessionDetail } from './api'
import { conversationKey, useAppStore, type ConversationState } from './store'
import { restoreRemoteSessionItems } from '../session-state'

const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 10_000]
const MAX_RETRY_DELAY_MS = 10_000
/**
 * Bounds for events waiting on the next paint.
 *
 * A frame batch is cheap because it is a frame's worth. A hidden page never
 * paints, so a chatty run (a shell command streams a full output snapshot ten
 * times a second) would otherwise accumulate events until the tab is shown
 * again and then apply all of them in one freeze. Past the cap the batch is
 * applied at once; while hidden it is applied on a timer instead of a frame.
 */
const MAX_PENDING_EVENTS = 256
const HIDDEN_FLUSH_DELAY_MS = 250
/** A hidden page stops reconnecting after this long, and resumes on sight. */
const HIDDEN_RETRY_PAUSE_MS = 30_000
/** How long a live stream may stay silent before a resume forces a reconnect. */
const STALE_STREAM_MS = 45_000
const SNAPSHOT_REFRESH_MS = 250
/** A conversation the desktop deleted while this phone was reading it. */
const GONE_MESSAGE = '这个对话已经不存在了。'

interface PendingEvent {
  event: PiEvent
  context: { sessionKey: string }
}

/** Pi writes user content either as a string or as text blocks; read both. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type: 'text'; text: string } => {
      const value = block as { type?: unknown; text?: unknown }
      return value.type === 'text' && typeof value.text === 'string'
    })
    .map((block) => block.text)
    .join('\n')
}

/** The text of a user message carried by an event, or ''. */
function userMessageText(event: PiEvent): string {
  const message = (event as { message?: { role?: string; content?: unknown } }).message
  if (!message || message.role !== 'user') return ''
  return contentText(message.content)
}

function parseFrame(frame: string): PiEvent | null {
  const data = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n')
  if (!data) return null
  try {
    return JSON.parse(data) as PiEvent
  } catch {
    return null
  }
}

export function useConversationStream(
  workspaceId: string | null,
  sessionId: string | null,
  conversationEpoch: number
): void {
  const token = useAppStore((state) => state.token)

  useEffect(() => {
    if (!token || !workspaceId || !sessionId) return
    const key = conversationKey(workspaceId, sessionId)
    const workspace = workspaceId
    const session = sessionId
    const initial = useAppStore.getState()
    initial.ensureConversation(key)
    initial.markConversationRead(workspace, session)

    const controller = new AbortController()
    const pending: PendingEvent[] = []
    let frameHandle: number | null = null
    let hiddenFlushTimer: ReturnType<typeof setTimeout> | undefined
    let refreshTimer: ReturnType<typeof setTimeout> | undefined
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let retryDelay = 0
    let lastActivityAt = Date.now()
    /** When the page was hidden, so a retry can wait for the reader to return. */
    let hiddenSince = document.visibilityState === 'hidden' ? Date.now() : 0
    /**
     * How many live frames this attempt has applied.
     *
     * A snapshot read over HTTP describes the run as it was when the read
     * began; a frame parsed after that is newer. The counter is how
     * `readSnapshot` knows whether its answer may still settle the run.
     */
    let liveGeneration = 0
    let snapshotSeq = 0
    let snapshotController: AbortController | null = null
    let live = false
    let waking: (() => void) | null = null
    let streamController: AbortController | null = null
    let forceReconnect = false
    const streamContext = { sessionKey: session }

    beginStream(session)

    const isActive = () => !controller.signal.aborted && useAppStore.getState().token === token
    const abortPendingSnapshot = () => {
      snapshotSeq += 1
      snapshotController?.abort()
      snapshotController = null
    }
    const patch = (next: Partial<ConversationState>) => {
      if (isActive()) useAppStore.getState().patchConversation(key, next)
    }

    const cancelFrame = () => {
      if (frameHandle !== null) {
        window.cancelAnimationFrame(frameHandle)
        frameHandle = null
      }
      if (hiddenFlushTimer !== undefined) {
        clearTimeout(hiddenFlushTimer)
        hiddenFlushTimer = undefined
      }
    }

    const flush = () => {
      cancelFrame()
      if (pending.length === 0 || !isActive()) {
        pending.length = 0
        return
      }
      const batch = pending.splice(0)
      useAppStore.getState().setConversationItems(key, (items) => applyEventBatch(items, batch))
    }

    const scheduleFlush = () => {
      if (frameHandle !== null || hiddenFlushTimer !== undefined) return
      // A hidden page does not paint, so requestAnimationFrame never fires and
      // the batch would grow until the reader came back. Paint on the frame
      // when visible; on a timer when not.
      if (document.visibilityState === 'hidden') {
        hiddenFlushTimer = setTimeout(() => {
          hiddenFlushTimer = undefined
          flush()
        }, HIDDEN_FLUSH_DELAY_MS)
        return
      }
      frameHandle = window.requestAnimationFrame(() => {
        frameHandle = null
        flush()
      })
    }

    /** Coalesce text/thinking deltas so a fast provider paints one frame. */
    const queueEvent = (event: PiEvent) => {
      lastActivityAt = Date.now()
      // `tool_execution_update.partialResult` is the tool's newest snapshot, not
      // an increment, so a newer one replaces the queued copy instead of
      // stacking a second full snapshot behind it.
      if (event.type === 'tool_execution_update' && pending.length > 0) {
        const toolCallId = (event as { toolCallId?: string }).toolCallId
        for (let i = pending.length - 1; i >= 0; i -= 1) {
          const item = pending[i]
          if (item.event.type === 'tool_execution_update' && item.event.toolCallId === toolCallId) {
            pending[i] = { event, context: streamContext }
            scheduleFlush()
            return
          }
        }
      }
      if (event.type === 'message_update' && pending.length > 0) {
        const previous = pending[pending.length - 1].event
        if (previous.type === 'message_update') {
          const left = previous.assistantMessageEvent as { type?: string; contentIndex?: number; delta?: string } | undefined
          const right = event.assistantMessageEvent as { type?: string; contentIndex?: number; delta?: string } | undefined
          if (
            left &&
            right &&
            left.type === right.type &&
            (left.type === 'text_delta' || left.type === 'thinking_delta') &&
            left.contentIndex !== undefined &&
            left.contentIndex === right.contentIndex
          ) {
            pending[pending.length - 1] = {
              event: {
                ...previous,
                assistantMessageEvent: { ...left, delta: (left.delta ?? '') + (right.delta ?? '') }
              },
              context: streamContext
            }
            scheduleFlush()
            return
          }
        }
      }
      pending.push({ event, context: streamContext })
      if (pending.length >= MAX_PENDING_EVENTS) {
        flush()
        return
      }
      scheduleFlush()
    }

    /** Runtime state that rides on an event, applied before its projection. */
    const applyRuntimeState = (event: PiEvent) => {
      if (!isActive()) return
      if (event.type === 'agent_start') {
        const current = useAppStore.getState().conversations[key]
        patch({ running: true, runStartedAt: current?.runStartedAt || Date.now() })
      }
      if (event.type === 'message_start') {
        // The prompt the reader sent has reached Pi; the optimistic bubble can
        // step aside for the real row.
        const pending = useAppStore.getState().conversations[key]?.pendingUser
        if (pending && userMessageText(event).trim() === pending.text) patch({ pendingUser: null })
      }
      if (event.type === 'remote_dialog_request') {
        const request = event as unknown as RemoteDialogRequest
        const queue = useAppStore.getState().conversations[key]?.dialogQueue ?? []
        if (!queue.some((item) => item.id === request.id)) {
          const next = [...queue, request]
          patch({ dialogQueue: next, dialog: next[0] ?? null })
        }
      }
      if (event.type === 'remote_dialog_closed') {
        const id = (event as { id?: string }).id
        const queue = useAppStore.getState().conversations[key]?.dialogQueue ?? []
        const next = queue.filter((item) => item.id !== id)
        if (next.length !== queue.length) patch({ dialogQueue: next, dialog: next[0] ?? null })
      }
      if (event.type === 'remote_session_model') {
        const payload = event as { model?: string | null; thinkingLevel?: ThinkingLevel | null }
        useAppStore.getState().setSessionModelSnapshot(key, {
          model: payload.model ?? null,
          thinkingLevel: payload.thinkingLevel ?? null
        })
      }
      if (event.type === 'agent_settled') {
        patch({ running: false, runStartedAt: 0, pendingUser: null, dialog: null, dialogQueue: [] })
        // A settle the reader actually watched is not unread. The home row used
        // to keep its dot for an answer that arrived on the open screen.
        const route = useAppStore.getState().route
        if (
          document.visibilityState === 'visible' &&
          route.view === 'conversation' &&
          route.workspaceId === workspace &&
          route.sessionId === session
        ) {
          useAppStore.getState().markConversationRead(workspace, session)
        }
        scheduleRefresh()
      }
    }

    const applyNow = (event: PiEvent) => {
      lastActivityAt = Date.now()
      if (!isActive()) return
      applyRuntimeState(event)
      if (pending.length > 0) {
        pending.push({ event, context: streamContext })
        flush()
        return
      }
      cancelFrame()
      useAppStore.getState().setConversationItems(key, (items) =>
        applyEventBatch(items, [{ event, context: streamContext }])
      )
    }

    const scheduleRefresh = () => {
      if (refreshTimer) clearTimeout(refreshTimer)
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined
        if (!isActive()) return
        // The stream is the authority while it is live. A periodic snapshot
        // read used to replace the transcript from disk a moment after the
        // settle frame, dropping any delta that arrived while the read was in
        // flight; the settle event already delivered the final text.
        if (!live) void readSnapshot()
        void useAppStore.getState().loadSessions(workspace)
        void useAppStore.getState().refreshActivity()
      }, SNAPSHOT_REFRESH_MS)
    }

    /**
     * Replace the transcript with the disk snapshot plus the events that raced it.
     *
     * `runtime` says whether the answer may also settle the run's state. It is
     * true for the connect handshake, whose buffered events are replayed after
     * it, and for a snapshot read while no stream is speaking. A periodic
     * refresh read while the stream is live passes false when a frame has
     * arrived since the read began: that frame is newer than the answer, so
     * `running`/`runStartedAt`/`dialog` stay as the stream left them while the
     * items still apply — which is what the refresh is for.
     */
    const applySnapshot = (snapshot: SessionDetail, events: PiEvent[], runtime = true) => {
      cancelFrame()
      // Frames that arrived after the handshake stopped buffering are newer
      // than the snapshot; they are replayed on top instead of being dropped.
      const queued = pending.splice(0)
      useAppStore.getState().setConversationItems(key, (items) =>
        restoreRemoteSessionItems(snapshot.messages, events, session, items)
      )
      if (queued.length > 0) {
        useAppStore.getState().setConversationItems(key, (items) => applyEventBatch(items, queued))
      }
      // The newest prompt in the snapshot is the one the optimistic bubble is
      // waiting for; anything older with the same words is history. The file
      // carries user content as a string or as text blocks, and a prompt written
      // as a string is the ordinary case — testing only the array shape left the
      // bubble beside its own real message until the safety clock fired.
      const pendingUser = useAppStore.getState().conversations[key]?.pendingUser
      const lastUser = [...snapshot.messages].reverse().find((message) => message.role === 'user')
      const echoed = Boolean(
        pendingUser && lastUser && contentText(lastUser.content).trim() === pendingUser.text
      )
      const current = useAppStore.getState().conversations[key]
      const dialogs =
        snapshot.pendingDialogs ?? (snapshot.pendingDialog ? [snapshot.pendingDialog] : [])
      const runState: Partial<ConversationState> = runtime
        ? {
            running: snapshot.isRunning,
            runStartedAt: snapshot.isRunning ? current?.runStartedAt || Date.now() : 0,
            dialog: dialogs[0] ?? null,
            dialogQueue: dialogs
          }
        : {}
      patch({
        truncated: snapshot.truncated,
        ...runState,
        pendingUser: echoed ? null : pendingUser ?? null,
        loading: false,
        gone: false,
        error: ''
      })
      if (snapshot.model !== undefined || snapshot.thinkingLevel !== undefined) {
        useAppStore.getState().setSessionModelSnapshot(key, {
          model: snapshot.model ?? null,
          thinkingLevel: snapshot.thinkingLevel ?? null
        })
      }
      for (const event of events) applyRuntimeState(event)
      for (const item of queued) applyRuntimeState(item.event)
    }

    /** Read the transcript over HTTP without touching the buffered frame path. */
    async function readSnapshot(): Promise<void> {
      // Captured before the read: a frame applied after this point is newer
      // than the answer, so the answer may replace the transcript but must not
      // settle the run the stream is speaking for.
      const generationAtRead = liveGeneration
      snapshotController?.abort()
      const readController = new AbortController()
      snapshotController = readController
      const seq = ++snapshotSeq
      const forwardAbort = () => readController.abort()
      controller.signal.addEventListener('abort', forwardAbort, { once: true })
      try {
        const snapshot = await api.session(token, workspace, session, readController.signal)
        if (!isActive() || readController.signal.aborted || seq !== snapshotSeq) return
        applySnapshot(snapshot, [], liveGeneration === generationAtRead)
      } catch (cause) {
        if (controller.signal.aborted || readController.signal.aborted || seq !== snapshotSeq) return
        if (cause instanceof ApiError && cause.status === 401) {
          useAppStore.getState().unpair()
          return
        }
        // A conversation the desktop deleted is gone, not unreachable: another
        // read of it would fail the same way.
        if (cause instanceof ApiError && cause.status === 404) {
          patch({ loading: false, error: GONE_MESSAGE, gone: true })
          return
        }
        patch({ loading: false, error: cause instanceof Error ? cause.message : '无法加载对话。' })
      } finally {
        controller.signal.removeEventListener('abort', forwardAbort)
        if (snapshotController === readController) snapshotController = null
      }
    }

    const waitBeforeRetry = () =>
      new Promise<void>((resolve) => {
        const delay = Math.min(
          RETRY_DELAYS_MS[Math.min(retryDelay, RETRY_DELAYS_MS.length - 1)] ?? MAX_RETRY_DELAY_MS,
          MAX_RETRY_DELAY_MS
        )
        retryDelay += 1
        const done = () => {
          if (retryTimer) clearTimeout(retryTimer)
          retryTimer = undefined
          waking = null
          controller.signal.removeEventListener('abort', done)
          resolve()
        }
        waking = done
        // A phone in a pocket must not keep opening sockets. Once the page has
        // been hidden for half a minute the retry waits for the reader to come
        // back — the same door `onVisibility` already opens — instead of
        // arming a timer the OS may never run anyway.
        const hiddenLongEnough =
          document.visibilityState === 'hidden' &&
          hiddenSince > 0 &&
          Date.now() - hiddenSince >= HIDDEN_RETRY_PAUSE_MS
        if (!hiddenLongEnough) retryTimer = setTimeout(done, delay)
        controller.signal.addEventListener('abort', done, { once: true })
      })

    const consume = async () => {
      let connectedBefore = false
      let fallbackSnapshotAttempted = false
      const carryOver: PiEvent[] = []
      while (!controller.signal.aborted) {
        const attempt = new AbortController()
        const abortAttempt = () => attempt.abort()
        controller.signal.addEventListener('abort', abortAttempt, { once: true })
        streamController = attempt
        forceReconnect = false
        let buffered: PiEvent[] | null = null
        let snapshotEndedWatch = false
        let lastOffline = false
        try {
          const handle = await openEventStream(token, workspace, session, attempt.signal)
          if (!isActive() || attempt.signal.aborted) {
            void handle.reader.cancel().catch(() => {})
            if (!isActive()) return
            continue
          }
          // Supersede any earlier fallback HTTP snapshot read so it cannot
          // resolve later and overwrite this live attempt's state.
          abortPendingSnapshot()
          const cancelReader = () => {
            void handle.reader.cancel().catch(() => {})
          }
          attempt.signal.addEventListener('abort', cancelReader, { once: true })
          live = true
          retryDelay = 0
          lastActivityAt = Date.now()
          patch({ stream: 'live', loading: !connectedBefore })
          useAppStore.getState().setConnection('online')
          buffered = connectedBefore ? carryOver.splice(0) : []
          connectedBefore = true

          const reading = (async () => {
            const decoder = new TextDecoder()
            let buffer = ''
            for (;;) {
              const { value, done } = await handle.reader.read()
              if (!isActive() || attempt.signal.aborted || done) return
              buffer += decoder.decode(value, { stream: true })
              // Any bytes — including the server's 20-second keep-alive
              // comment, which never becomes an event — prove the socket is
              // alive. Counting only parsed frames made an idle stream look
              // dead to the watchdog.
              lastActivityAt = Date.now()
              let split = buffer.indexOf('\n\n')
              while (split >= 0) {
                const frame = buffer.slice(0, split)
                buffer = buffer.slice(split + 2)
                split = buffer.indexOf('\n\n')
                const event = parseFrame(frame)
                if (!event) continue
                liveGeneration += 1
                lastActivityAt = Date.now()
                if (buffered) {
                  buffered.push(event)
                  continue
                }
                if (
                  event.type === 'agent_settled' ||
                  event.type === 'message_end' ||
                  // These carry runtime state (the live run row, the echoed
                  // prompt, the dialog queue), and the queue path only reduces
                  // items — a queued `agent_start` would never start the clock.
                  event.type === 'agent_start' ||
                  event.type === 'message_start' ||
                  event.type === 'remote_dialog_request' ||
                  event.type === 'remote_dialog_closed' ||
                  event.type === 'remote_session_model'
                ) {
                  applyNow(event)
                } else {
                  queueEvent(event)
                }
              }
            }
          })()

          const snapshotTask = api
            .session(token, workspace, session, attempt.signal)
            .then((snapshot) => {
              if (!isActive() || attempt.signal.aborted) return
              const events = buffered ?? []
              buffered = null
              applySnapshot(snapshot, events)
            })
            .catch((cause: unknown) => {
              if (!isActive() || attempt.signal.aborted) return
              if (cause instanceof ApiError && cause.status === 401) {
                buffered = null
                snapshotEndedWatch = true
                attempt.abort()
                useAppStore.getState().unpair()
                return
              }
              if (cause instanceof ApiError && cause.status === 404) {
                buffered = null
                snapshotEndedWatch = true
                attempt.abort()
                patch({ stream: 'idle', loading: false, error: GONE_MESSAGE, gone: true })
                useAppStore.getState().setConnection('online')
                return
              }
              patch({
                loading: false,
                error: cause instanceof Error ? cause.message : '无法恢复对话。'
              })
              // Keep whatever frames arrived; they are all the phone has.
              const events = buffered ?? []
              buffered = null
              if (events.length > 0) {
                cancelFrame()
                pending.length = 0
                useAppStore.getState().setConversationItems(key, (items) =>
                  applyEventBatch(items, events.map((event) => ({ event, context: streamContext })))
                )
                for (const event of events) applyRuntimeState(event)
              }
            })

          try {
            await Promise.all([reading, snapshotTask])
          } finally {
            attempt.signal.removeEventListener('abort', cancelReader)
          }
        } catch (cause) {
          if (!isActive()) return
          if (attempt.signal.aborted) {
            if (buffered) {
              carryOver.push(...buffered)
              buffered = null
            }
          } else if (cause instanceof ApiError && cause.status === 401) {
            useAppStore.getState().unpair()
            return
          // A conversation the desktop deleted ends the watch: retrying a 404
          // would flip the banner to "reconnecting" forever and spend the
          // phone's battery keeping a dead stream alive.
          } else if (cause instanceof ApiError && cause.status === 404) {
            patch({ stream: 'idle', loading: false, error: GONE_MESSAGE, gone: true })
            useAppStore.getState().setConnection('online')
            return
          } else {
            if (buffered) {
              carryOver.push(...buffered)
              buffered = null
            }
            const offline = !navigator.onLine || (cause instanceof ApiError && cause.status === 0)
            lastOffline = offline
            patch({ stream: offline ? 'offline' : 'retrying', loading: false })
            useAppStore.getState().setConnection(offline ? 'offline' : 'reconnecting')
            if (!connectedBefore && !fallbackSnapshotAttempted) {
              // The stream could not be established at all; the transcript is
              // still readable over plain HTTP, so read it once instead of
              // showing an empty conversation.
              fallbackSnapshotAttempted = true
              void readSnapshot()
            }
          }
        } finally {
          attempt.abort()
          live = false
          controller.signal.removeEventListener('abort', abortAttempt)
          if (streamController === attempt) streamController = null
        }
        if (controller.signal.aborted || snapshotEndedWatch) return
        if (!lastOffline) {
          patch({ stream: navigator.onLine ? 'retrying' : 'offline' })
        }
        if (forceReconnect) continue
        await waitBeforeRetry()
      }
    }

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenSince = Date.now()
        return
      }
      hiddenSince = 0
      if (!isActive()) return
      const route = useAppStore.getState().route
      if (
        route.view === 'conversation' &&
        route.workspaceId === workspace &&
        route.sessionId === session
      ) {
        useAppStore.getState().markConversationRead(workspace, session)
      }
      const silent = Date.now() - lastActivityAt
      if (live && silent < STALE_STREAM_MS) return
      retryDelay = 0
      if (live && streamController) {
        forceReconnect = true
        streamController.abort()
      }
      waking?.()
    }
    const onOnline = () => {
      retryDelay = 0
      waking?.()
    }
    const onOffline = () => {
      patch({ stream: 'offline' })
      useAppStore.getState().setConnection('offline')
    }

    // A socket that dies without closing looks exactly like a quiet run. While
    // the page is visible the stream must prove it is alive; a silent one is
    // abandoned through the same path a resume uses, which re-reads the
    // snapshot and reconnects. On a buffering tunnel this also turns the
    // stream into an honest poll instead of a frozen transcript.
    const watchdog = setInterval(() => {
      if (!isActive() || !live || !streamController) return
      if (document.visibilityState !== 'visible') return
      if (Date.now() - lastActivityAt <= STALE_STREAM_MS) return
      forceReconnect = true
      streamController.abort()
    }, 15_000)

    void consume()
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)

    return () => {
      abortPendingSnapshot()
      controller.abort()
      cancelFrame()
      pending.length = 0
      clearInterval(watchdog)
      if (refreshTimer) clearTimeout(refreshTimer)
      if (retryTimer) clearTimeout(retryTimer)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
      useAppStore.getState().patchConversation(key, { stream: 'idle' })
    }
    // The triple is the identity of this effect; `workspaceId`/`sessionId` are
    // copied into locals above so the dependencies stay primitive.
    // `conversationEpoch` is the reader's reload: moving it tears this effect
    // down (aborting the SSE) and starts a fresh attempt that reads
    // `/api/session` before streaming again.
  }, [token, workspaceId, sessionId, conversationEpoch])
}
