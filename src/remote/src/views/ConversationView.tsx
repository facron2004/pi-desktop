import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, MoreHorizontal, Square } from 'lucide-react'
import type { ThreadItem } from '@renderer/lib/thread'
import { AppBar } from '../components/AppBar'
import { Composer } from '../components/Composer'
import { DialogCard } from '../components/DialogCard'
import { MessageItem, RoundBreakRow } from '../components/message/MessageItem'
import { conversationKey, sessionTitle, useAppStore } from '../lib/store'
import { toolIdKey, toolIdSet } from '../lib/tool-ids'
import { REMOTE_PAGE_TURNS, visibleStart } from '../lib/transcript-window'
import { useConversationStream } from '../lib/use-conversation'

interface ConversationViewProps {
  workspaceId: string
  sessionId: string
}

const EMPTY_ITEMS: ThreadItem[] = []

/**
 * The conversation, read like a page and answered from a box at the bottom.
 *
 * Scrolling follows the stream only while the reader is at the bottom: reading
 * back through a long answer must not be yanked away by the next token. The
 * jump control is the way back, and it disappears against the composer.
 */
export function ConversationView({ workspaceId, sessionId }: ConversationViewProps) {
  const key = conversationKey(workspaceId, sessionId)
  const conversation = useAppStore((state) => state.conversations[key])
  const draft = useAppStore((state) => state.drafts[key] ?? '')
  const sessions = useAppStore((state) => state.sessions[workspaceId])
  const activity = useAppStore((state) => state.activity)
  const workspaces = useAppStore((state) => state.workspaces)
  const goBack = useAppStore((state) => state.goBack)
  const openSheet = useAppStore((state) => state.openSheet)
  const setDraft = useAppStore((state) => state.setDraft)
  const sendMessage = useAppStore((state) => state.sendMessage)
  const stopRun = useAppStore((state) => state.stopRun)
  const answerDialog = useAppStore((state) => state.answerDialog)

  const [atBottom, setAtBottom] = useState(true)
  const scrollRef = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  useConversationStream(workspaceId, sessionId)

  const items = conversation?.items ?? EMPTY_ITEMS
  const session = sessions?.find((entry) => entry.id === sessionId)
  const run = activity?.runs.find((entry) => entry.workspaceId === workspaceId && entry.sessionId === sessionId)
  const title = session ? sessionTitle(session) : run?.name || run?.preview || '对话'
  const workspace = workspaces.find((entry) => entry.id === workspaceId)
  const running = conversation?.running ?? run?.isRunning ?? false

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
    element.scrollTop = element.scrollHeight
  }, [items, conversation?.loading])

  useEffect(() => {
    // A new conversation starts at its bottom and fresh page window, whatever
    // the previous one left.
    stick.current = true
    setAtBottom(true)
    setOlderState({ key, pages: 0 })
    windowStartRef.current = null
  }, [key])

  const jumpToBottom = () => {
    const element = scrollRef.current
    if (!element) return
    stick.current = true
    setAtBottom(true)
    element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' })
  }

  const statusText = running
    ? '正在运行'
    : conversation?.stream === 'offline'
      ? '离线'
      : conversation?.stream === 'retrying'
        ? '重连中'
        : conversation?.loading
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
          <button
            type="button"
            className="m-bar__icon"
            data-conversation-menu
            aria-label="对话操作"
            onClick={() => openSheet('session-actions')}
          >
            <MoreHorizontal size={20} />
          </button>
        }
      />

      <div
        className="m-conv__scroll"
        data-conv-scroll
        ref={scrollRef}
        onScroll={(event) => {
          const element = event.currentTarget
          const distance = element.scrollHeight - element.scrollTop - element.clientHeight
          const next = distance < 80
          stick.current = next
          setAtBottom((current) => (current === next ? current : next))
        }}
      >
        {conversation?.truncated ? (
          <p className="m-conv__note">已省略较早的对话记录（服务端只保留最近的 100 条）</p>
        ) : null}

        {conversation?.loading && items.length === 0 ? (
          <div className="m-conv__skeleton" aria-label="正在加载对话">
            <span /><span /><span />
          </div>
        ) : null}

        {!conversation?.loading && items.length === 0 && !conversation?.error ? (
          <div className="m-conv__empty">
            <p>这个对话还没有内容。</p>
            <p className="m-conv__hint">在下面输入第一条消息。</p>
          </div>
        ) : null}

        {windowStart > 0 ? (
          <button type="button" className="m-conv__older" data-older onClick={showOlder}>
            显示更早的 {windowStart} 条
          </button>
        ) : null}

        {visibleItems.map((item) =>
          item.kind === 'roundBreak' ? (
            <RoundBreakRow key={item.id} />
          ) : (
            <MessageItem key={item.id} item={item} toolIds={toolIds} />
          )
        )}

        {running ? (
          <div className="m-conv__running" data-running>
            <span className="m-dot m-dot--live" aria-hidden="true" />
            <span>
              {conversation?.dialog
                ? conversation.answeringDialog
                  ? '正在发送回答…'
                  : '等待你的回答'
                : 'Pi 正在工作'}
            </span>
          </div>
        ) : null}

        {conversation?.error ? <div className="m-conv__error" role="alert">{conversation.error}</div> : null}
      </div>

      {!atBottom ? (
        <button type="button" className="m-conv__jump" onClick={jumpToBottom} aria-label="回到最新">
          <ArrowDown size={16} />
          回到最新
        </button>
      ) : null}

      {conversation?.dialog ? (
        <DialogCard
          dialog={conversation.dialog}
          busy={Boolean(conversation?.answeringDialog)}
          onAnswer={(response) => void answerDialog(workspaceId, sessionId, response)}
        />
      ) : null}

      {running && !conversation?.dialog ? (
        <button
          type="button"
          className="m-conv__stop"
          data-stop
          disabled={conversation?.stopping}
          onClick={() => void stopRun(workspaceId, sessionId)}
        >
          <Square size={13} />
          {conversation?.stopping ? '正在停止…' : '停止运行'}
        </button>
      ) : null}

      <Composer
        value={draft}
        onChange={(value) => setDraft(key, value)}
        onSend={() => void sendMessage(workspaceId, sessionId, draft)}
        busy={conversation?.sending}
        placeholder="继续这个对话…"
      />
    </>
  )
}
