import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, MessageSquare, MoreHorizontal, Square } from 'lucide-react'
import type { ThreadItem } from '@renderer/lib/thread'
import { AppBar } from '../components/AppBar'
import { Composer } from '../components/Composer'
import { DialogCard } from '../components/DialogCard'
import {
  formatModelLabel,
  formatThinkingLabel,
  RemoteMachinePill,
  resolveModelOption
} from '../components/RemoteMachinePill'
import { MessageItem, PendingUserRow, RoundBreakRow } from '../components/message/MessageItem'
import {
  clearAttachments,
  draftImageLimit,
  loadAttachments,
  prepareAttachments,
  saveAttachments,
  type DraftImage
} from '../lib/attachments'
import { formatDuration } from '../lib/format'
import { conversationKey, sessionTitle, useAppStore } from '../lib/store'
import { useStableRows } from '../lib/stable-rows'
import { toolIdKey, toolIdSet } from '../lib/tool-ids'
import { REMOTE_PAGE_TURNS, visibleStart } from '../lib/transcript-window'
import { useConversationStream } from '../lib/use-conversation'

interface ConversationIdProps {
  workspaceId: string
  sessionId: string
}

interface ConversationViewProps extends ConversationIdProps {
  /** The reader's reload count for this conversation; see `reloadConversation`. */
  conversationEpoch: number
}

const EMPTY_ITEMS: ThreadItem[] = []

/**
 * The conversation, read like a page and answered from a box at the bottom.
 *
 * The shell is split into three subscribers on purpose. The bar follows the
 * session's name and the run's phase; the transcript follows the items; the
 * dock follows the draft and the controls. Typing therefore re-renders the
 * composer alone, and a streamed token re-renders the transcript alone — the
 * two used to be one component, so every keystroke walked the whole transcript
 * and every frame rebuilt the composer.
 */
export function ConversationView({ workspaceId, sessionId, conversationEpoch }: ConversationViewProps) {
  const key = conversationKey(workspaceId, sessionId)
  const session = useAppStore((state) =>
    state.sessions[workspaceId]?.find((entry) => entry.id === sessionId)
  )
  const workspace = useAppStore((state) => state.workspaces.find((entry) => entry.id === workspaceId))
  const activityRun = useAppStore((state) =>
    state.activity?.runs.find((run) => run.workspaceId === workspaceId && run.sessionId === sessionId)
  )
  const liveRunning = useAppStore((state) => state.conversations[key]?.running === true)
  const stopping = useAppStore((state) => state.conversations[key]?.stopping === true)
  const loading = useAppStore((state) => state.conversations[key]?.loading === true)
  const gone = useAppStore((state) => state.conversations[key]?.gone === true)
  const stream = useAppStore((state) => state.conversations[key]?.stream ?? 'idle')
  const goBack = useAppStore((state) => state.goBack)
  const openSheet = useAppStore((state) => state.openSheet)
  const stopRun = useAppStore((state) => state.stopRun)

  useConversationStream(workspaceId, sessionId, conversationEpoch)

  const title = session ? sessionTitle(session) : activityRun?.name || activityRun?.preview || '对话'
  const running = liveRunning || activityRun?.isRunning === true
  const statusText = gone
    ? '已删除'
    : running
      ? '正在运行'
      : stream === 'offline'
        ? '离线'
        : stream === 'retrying'
          ? '重连中'
          : loading
            ? '加载中'
            : '已完成'

  return (
    <>
      <AppBar
        title={title}
        subtitle={workspace ? `${workspace.name} · ${statusText}` : statusText}
        onBack={goBack}
        compact
        actions={
          <>
            {running ? (
              <button
                type="button"
                className="m-bar__icon m-bar__icon--stop"
                data-stop-header
                aria-label={stopping ? '正在停止…' : '停止运行'}
                aria-busy={stopping || undefined}
                disabled={stopping}
                onClick={() => void stopRun(workspaceId, sessionId)}
              >
                {stopping ? (
                  <span className="m-spinner" aria-hidden="true" />
                ) : (
                  <Square size={13} fill="currentColor" strokeWidth={0} aria-hidden="true" />
                )}
              </button>
            ) : null}
            <button
              type="button"
              className="m-bar__icon"
              data-conversation-menu
              aria-label="对话操作"
              onClick={() => openSheet('session-actions')}
            >
              <MoreHorizontal size={20} aria-hidden="true" />
            </button>
          </>
        }
      />

      {/* The epoch is in the key so a reload remounts the reading column: its
          page window, scroll position and row cache all belong to the read
          that was replaced. */}
      <Transcript
        key={`${key}:${conversationEpoch}`}
        workspaceId={workspaceId}
        sessionId={sessionId}
      />
      {gone ? (
        <div className="m-conv__gone" role="status">
          <p>这个对话已在电脑上删除，不能再发送消息。</p>
          <button type="button" className="m-button" onClick={goBack}>
            返回项目
          </button>
        </div>
      ) : (
        <ConversationDock key={key} workspaceId={workspaceId} sessionId={sessionId} running={running} />
      )}
    </>
  )
}

/* ------------------------------------------------------------------ *
 * The reading column
 * ------------------------------------------------------------------ */

/**
 * The transcript owns its scroll position, its page window and nothing else.
 *
 * Only the items are a store subscription here, so the row list re-renders when
 * the conversation changes and not when the reader types. `useStableRows`
 * hands back the element each unchanged row already had, which turns a
 * streamed frame into one row's work.
 */
function Transcript({ workspaceId, sessionId }: ConversationIdProps) {
  const key = conversationKey(workspaceId, sessionId)
  const items = useAppStore((state) => state.conversations[key]?.items ?? EMPTY_ITEMS)
  const loading = useAppStore((state) => state.conversations[key]?.loading === true)
  const truncated = useAppStore((state) => state.conversations[key]?.truncated === true)
  const error = useAppStore((state) => state.conversations[key]?.error ?? '')
  const pendingUser = useAppStore((state) => state.conversations[key]?.pendingUser ?? null)

  const [atBottom, setAtBottom] = useState(true)
  const scrollRef = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const jumpingToBottom = useRef(false)
  const jumpTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lastScrollTopRef = useRef(0)

  const clearJumpGuard = () => {
    jumpingToBottom.current = false
    if (jumpTimerRef.current !== undefined) {
      clearTimeout(jumpTimerRef.current)
      jumpTimerRef.current = undefined
    }
  }

  // The rows memoize on this set: it must keep its identity while a text block
  // grows, or every row re-renders on every frame of a streaming answer.
  const toolIdList = useMemo(() => toolIdKey(items), [items])
  const toolIds = useMemo(() => toolIdSet(toolIdList), [toolIdList])

  // One page of turns is mounted at a time: a phone renders what it mounts, and a
  // hundred-message conversation used to cost a markdown parse per message before
  // the reader saw anything. The rows above the page wait behind one control.
  const [olderState, setOlderState] = useState<{ key: string; pages: number }>({ key, pages: 0 })
  const olderPages = olderState.key === key ? olderState.pages : 0
  const windowKeyRef = useRef(key)
  const windowStartRef = useRef<number | null>(null)
  if (windowKeyRef.current !== key) {
    windowKeyRef.current = key
    windowStartRef.current = null
  }
  const computedStart = visibleStart(items, REMOTE_PAGE_TURNS * (olderPages + 1))
  // While the reader is reading above the fold, arriving turns must not push the
  // rows they are reading out of the window; at the bottom the window follows.
  if (windowStartRef.current === null || atBottom || computedStart < windowStartRef.current) {
    windowStartRef.current = computedStart
  }
  const windowStart = windowStartRef.current
  const visibleItems = windowStart === 0 ? items : items.slice(windowStart)
  const pendingOlderScroll = useRef<number | null>(null)
  const showOlder = () => {
    pendingOlderScroll.current = scrollRef.current?.scrollHeight ?? null
    // Functional update: two taps in one frame both count, instead of the second
    // one re-reading the page count from the render before the first.
    setOlderState((previous) => ({
      key,
      pages: (previous.key === key ? previous.pages : 0) + 1
    }))
  }
  useEffect(() => {
    const element = scrollRef.current
    const before = pendingOlderScroll.current
    if (!element || before === null) return
    pendingOlderScroll.current = null
    // The rows were inserted above the reader: keep what they were reading still.
    element.scrollTop += element.scrollHeight - before
  }, [windowStart])

  useEffect(() => {
    const element = scrollRef.current
    if (!element || !stick.current) return
    clearJumpGuard()
    element.scrollTop = element.scrollHeight
    lastScrollTopRef.current = element.scrollTop
  }, [items, loading, pendingUser])

  // Keep the latest answer pinned above the composer when the soft keyboard
  // opens or a docked dialog / tall draft shrinks the reading column.
  useEffect(() => {
    const element = scrollRef.current
    if (!element || typeof ResizeObserver === 'undefined') return
    let previousHeight = element.clientHeight
    const observer = new ResizeObserver(() => {
      const nextHeight = element.clientHeight
      const shrank = nextHeight < previousHeight
      previousHeight = nextHeight
      if (shrank && stick.current) {
        element.scrollTop = element.scrollHeight
      }
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    // A new conversation starts at its bottom and fresh page window, whatever
    // the previous one left.
    clearJumpGuard()
    stick.current = true
    setAtBottom(true)
    setOlderState({ key, pages: 0 })
    windowStartRef.current = null
    return () => clearJumpGuard()
  }, [key])

  const jumpToBottom = () => {
    const element = scrollRef.current
    if (!element) return
    stick.current = true
    setAtBottom(true)
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
    if (reduce) {
      clearJumpGuard()
      element.scrollTo({ top: element.scrollHeight, behavior: 'auto' })
      lastScrollTopRef.current = element.scrollTop
      return
    }
    clearJumpGuard()
    jumpingToBottom.current = true
    lastScrollTopRef.current = element.scrollTop
    jumpTimerRef.current = setTimeout(() => {
      jumpTimerRef.current = undefined
      if (!jumpingToBottom.current) return
      jumpingToBottom.current = false
      const target = scrollRef.current
      if (!target) return
      const distance = target.scrollHeight - target.scrollTop - target.clientHeight
      const next = distance < 80
      stick.current = next
      setAtBottom((current) => (current === next ? current : next))
    }, 900)
    element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' })
  }

  // A row's element is reused while its item (and, for an assistant row, the
  // tool-id set) is unchanged.
  const rows = useStableRows(
    visibleItems,
    (item) => (item.kind === 'assistant' ? toolIds : null),
    (item) =>
      item.kind === 'roundBreak' ? (
        <RoundBreakRow key={item.id} />
      ) : (
        <MessageItem key={item.id} item={item} toolIds={toolIds} />
      )
  )

  return (
    // The pill below belongs to the reading column, not to the shell: inside
    // this wrapper its edge is the top of the dock, so a question or a tall
    // draft pushes it up instead of leaving it over their controls.
    <div className="m-conv__body">
      <div
        className="m-conv__scroll"
        data-conv-scroll
        ref={scrollRef}
        onScroll={(event) => {
          const element = event.currentTarget
          const currentTop = element.scrollTop
          const distance = element.scrollHeight - currentTop - element.clientHeight
          const next = distance < 80
          if (jumpingToBottom.current) {
            if (next) {
              clearJumpGuard()
              stick.current = true
              setAtBottom((current) => (current ? current : true))
            } else if (currentTop < lastScrollTopRef.current - 2) {
              clearJumpGuard()
              stick.current = false
              setAtBottom((current) => (current ? false : current))
            }
            lastScrollTopRef.current = currentTop
            return
          }
          lastScrollTopRef.current = currentTop
          stick.current = next
          setAtBottom((current) => (current === next ? current : next))
        }}
      >
        {truncated ? (
          <p className="m-conv__note">已省略较早的对话记录（服务端只保留最近的 100 条）</p>
        ) : null}

        {loading && items.length === 0 ? (
          <div className="m-conv__skeleton" aria-label="正在加载对话" aria-busy="true">
            <div className="m-conv__skel-user">
              <span />
            </div>
            <div className="m-conv__skel-assistant">
              <span className="m-conv__skel-line m-conv__skel-line--short" />
              <span className="m-conv__skel-line" />
              <span className="m-conv__skel-line m-conv__skel-line--mid" />
            </div>
          </div>
        ) : null}

        {!loading && items.length === 0 && !error ? (
          <div className="m-conv__empty">
            <span className="m-conv__empty-mark" aria-hidden="true">
              <MessageSquare size={22} strokeWidth={1.7} />
            </span>
            <p>这个对话还没有内容。</p>
            <p className="m-conv__hint">在下面输入第一条消息。</p>
          </div>
        ) : null}

        {windowStart > 0 ? (
          <button type="button" className="m-conv__older" data-older onClick={showOlder}>
            显示更早的 {windowStart} 条
          </button>
        ) : null}

        {rows}

        {pendingUser ? <PendingUserRow text={pendingUser.text} images={pendingUser.images} /> : null}

        <RunStatus workspaceId={workspaceId} sessionId={sessionId} />

        {error ? (
          <div className="m-conv__error" role="alert">
            <strong>出错</strong>
            {error}
          </div>
        ) : null}
      </div>

      {!atBottom ? (
        <JumpPill workspaceId={workspaceId} sessionId={sessionId} onJump={jumpToBottom} />
      ) : null}
    </div>
  )
}

/**
 * Floating return-to-latest pill. Subscribes independently to `running` so
 * toggling a live cue never re-renders the transcript list above it.
 */
function JumpPill({
  workspaceId,
  sessionId,
  onJump
}: ConversationIdProps & { onJump: () => void }) {
  const key = conversationKey(workspaceId, sessionId)
  const running = useAppStore((state) => state.conversations[key]?.running === true)
  return (
    <button
      type="button"
      className="m-conv__jump"
      data-live={running || undefined}
      onClick={onJump}
      aria-label="回到最新"
    >
      {running ? <span className="m-dot m-dot--live" aria-hidden="true" /> : <ArrowDown size={15} aria-hidden="true" />}
      <span>{running ? '有新内容' : '回到最新'}</span>
      {running ? <ArrowDown size={14} aria-hidden="true" /> : null}
    </button>
  )
}

/* ------------------------------------------------------------------ *
 * The live row
 * ------------------------------------------------------------------ */

/** A one-second tick that exists only while something is running. */
function useElapsed(startedAt: number): string {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!startedAt) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [startedAt])
  return startedAt ? formatDuration(Math.max(0, now - startedAt)) : ''
}

/**
 * The live row at the end of the transcript.
 *
 * It is a reading, not a control: Stop is the composer's own button. The row
 * subscribes by itself, so its one-second clock re-renders the row and not the
 * transcript it sits under.
 */
function RunStatus({ workspaceId, sessionId }: ConversationIdProps) {
  const key = conversationKey(workspaceId, sessionId)
  const running = useAppStore((state) => state.conversations[key]?.running === true)
  const startedAt = useAppStore((state) => state.conversations[key]?.runStartedAt ?? 0)
  const dialog = useAppStore((state) => state.conversations[key]?.dialog ?? null)
  const answering = useAppStore((state) => state.conversations[key]?.answeringDialog === true)
  const elapsed = useElapsed(running ? startedAt : 0)

  if (!running) return null
  const waiting = Boolean(dialog)
  return (
    <div className="m-conv__running" data-running data-waiting={waiting || undefined}>
      <span className={waiting ? 'm-dot m-dot--warn' : 'm-dot m-dot--live'} aria-hidden="true" />
      <span>
        {dialog ? (answering ? '正在发送回答…' : '等待你的回答') : 'Pi 正在工作'}
      </span>
      {elapsed ? <span className="m-conv__running-elapsed">{elapsed}</span> : null}
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * The dock
 * ------------------------------------------------------------------ */

/**
 * The box and the question that rests on it.
 *
 * This is the only part of the conversation that follows the draft, so a
 * keystroke costs the composer and not the reading column. The send button is
 * also Stop while the run is live and the box is empty — one control, in the
 * place the next tap would have gone.
 */
function ConversationDock({
  workspaceId,
  sessionId,
  running
}: ConversationIdProps & { running: boolean }) {
  const key = conversationKey(workspaceId, sessionId)
  const draft = useAppStore((state) => state.drafts[key] ?? '')
  const sending = useAppStore((state) => state.conversations[key]?.sending === true)
  const stopping = useAppStore((state) => state.conversations[key]?.stopping === true)
  const dialog = useAppStore((state) => state.conversations[key]?.dialog ?? null)
  const dialogCount = useAppStore((state) => state.conversations[key]?.dialogQueue.length ?? 0)
  const answering = useAppStore((state) => state.conversations[key]?.answeringDialog === true)
  const models = useAppStore((state) => state.models)
  const defaultModel = useAppStore((state) => state.defaultModel)
  const defaultThinkingLevel = useAppStore((state) => state.defaultThinkingLevel)
  const sessionModel = useAppStore((state) => state.sessionModels[key])
  const openSheet = useAppStore((state) => state.openSheet)
  const setDraft = useAppStore((state) => state.setDraft)
  const sendMessage = useAppStore((state) => state.sendMessage)
  const stopRun = useAppStore((state) => state.stopRun)
  const answerDialog = useAppStore((state) => state.answerDialog)

  const [images, setImages] = useState<DraftImage[]>(() => loadAttachments(key))
  const [picking, setPicking] = useState(false)
  const [attachError, setAttachError] = useState('')
  const activeKeyRef = useRef(key)
  const mountedRef = useRef(true)
  activeKeyRef.current = key

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setImages(loadAttachments(key))
    setAttachError('')
    setPicking(false)
  }, [key])

  const addImages = async (files: File[]): Promise<void> => {
    const targetKey = key
    setPicking(true)
    setAttachError('')
    try {
      const room = draftImageLimit() - loadAttachments(targetKey).length
      const result = await prepareAttachments(files, room)
      if (result.images.length > 0) {
        const latest = loadAttachments(targetKey)
        const next = [...latest, ...result.images].slice(0, draftImageLimit())
        saveAttachments(targetKey, next)
        if (mountedRef.current && activeKeyRef.current === targetKey) setImages(next)
      }
      if (result.rejected > 0 && mountedRef.current && activeKeyRef.current === targetKey) {
        setAttachError(
          result.rejected === 1
            ? '有一张图片无法添加：格式不支持，或压缩后仍然太大。'
            : `${result.rejected} 张图片无法添加：格式不支持，或压缩后仍然太大。`
        )
      }
    } finally {
      if (mountedRef.current && activeKeyRef.current === targetKey) setPicking(false)
    }
  }

  const removeImage = (id: string): void => {
    const next = loadAttachments(key).filter((image) => image.id !== id)
    saveAttachments(key, next)
    setImages(next)
  }

  const send = async (): Promise<void> => {
    const targetKey = key
    const currentImages = loadAttachments(targetKey)
    const sentIds = currentImages.map((image) => image.id).join(',')
    const outgoing = currentImages.map(({ data, mimeType }) => ({ data, mimeType }))
    const ok = await sendMessage(workspaceId, sessionId, draft, outgoing)
    // Pictures the reader added while the prompt was in flight belong to the
    // next one; only the pile that was actually sent is cleared.
    if (ok && loadAttachments(targetKey).map((image) => image.id).join(',') === sentIds) {
      clearAttachments(targetKey)
      if (mountedRef.current && activeKeyRef.current === targetKey) setImages([])
    }
  }

  const activeModelKey = sessionModel?.model ?? defaultModel
  const activeThinking = sessionModel?.thinkingLevel ?? defaultThinkingLevel
  const activeModelOption = useMemo(
    () => resolveModelOption(activeModelKey, models),
    [activeModelKey, models]
  )
  const modelLabel = formatModelLabel(activeModelKey, models)
  const thinkingLabel = formatThinkingLabel(activeThinking)
  const thinkingDisabled = activeModelOption !== undefined && !activeModelOption.reasoning

  return (
    <>
      {dialog ? (
        <DialogCard
          dialog={dialog}
          queueCount={dialogCount}
          busy={answering}
          onAnswer={(response) => void answerDialog(workspaceId, sessionId, dialog.id, response)}
        />
      ) : null}
      <Composer
        value={draft}
        onChange={(value) => setDraft(key, value)}
        onSend={() => void send()}
        onStop={() => void stopRun(workspaceId, sessionId)}
        running={running}
        stopping={stopping}
        busy={sending}
        images={images}
        onAddImages={(files) => void addImages(files)}
        onRemoveImage={removeImage}
        picking={picking}
        attachError={attachError}
        aboveDock={
          dialog ? undefined : (
            <div className="m-dock-pills">
              <RemoteMachinePill />
            </div>
          )
        }
        modelLabel={modelLabel}
        thinkingLabel={thinkingLabel}
        thinkingDisabled={thinkingDisabled}
        onPickModel={() => openSheet('model')}
        onPickThinking={() => openSheet('thinking')}
        placeholder="继续这个对话…"
      />
    </>
  )
}
