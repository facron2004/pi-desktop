import { useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { ArrowUp, MessageSquarePlus, RefreshCw } from 'lucide-react'
import { AppBar } from '../components/AppBar'
import { SessionRow } from '../components/SessionRow'
import { isSessionUnread, useAppStore } from '../lib/store'
import { usePullToRefresh } from './HomeView'

interface ProjectViewProps {
  workspaceId: string
}

/**
 * One project's conversations, with the box that starts a new one.
 *
 * The new-conversation box is always open above the list: starting a
 * conversation is the reason a phone opens this screen, and a two-step "New
 * chat" button made the one action cost a tap before the keyboard could even
 * appear. Its text is the store's draft under `new/<workspaceId>`, so backing
 * out of the project and returning does not throw away a half-written first
 * message.
 */
export function ProjectView({ workspaceId }: ProjectViewProps): React.JSX.Element {
  const workspace = useAppStore((state) => state.workspaces.find((entry) => entry.id === workspaceId))
  const sessions = useAppStore((state) => state.sessions[workspaceId])
  const loading = useAppStore((state) => state.sessionsLoading[workspaceId] === true)
  const error = useAppStore((state) => state.sessionsError[workspaceId] ?? '')
  const startError = useAppStore((state) => state.startConversationErrors[workspaceId] ?? '')
  const activity = useAppStore((state) => state.activity)
  const activityLoading = useAppStore((state) => state.activityLoading)
  const seenAt = useAppStore((state) => state.seenAt)
  const goBack = useAppStore((state) => state.goBack)
  const loadSessions = useAppStore((state) => state.loadSessions)
  const refreshProject = useAppStore((state) => state.refreshProject)
  const setDraft = useAppStore((state) => state.setDraft)
  const startConversation = useAppStore((state) => state.startConversation)
  const openConversation = useAppStore((state) => state.openConversation)

  const draftKey = `new/${workspaceId}`
  const draft = useAppStore((state) => state.drafts[draftKey] ?? '')
  const [busy, setBusy] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const refresh = usePullToRefresh(scrollRef, () => refreshProject(workspaceId), loading || activityLoading)

  useEffect(() => {
    const state = useAppStore.getState()
    if (!state.sessions[workspaceId] && !state.sessionsLoading[workspaceId]) void loadSessions(workspaceId)
  }, [workspaceId, loadSessions])

  useEffect(() => {
    const element = textareaRef.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 132)}px`
  }, [draft])

  const text = draft.trim()
  const canSend = text.length > 0 && !busy

  const submit = async (): Promise<void> => {
    if (!canSend) return
    setBusy(true)
    try {
      // The store clears the draft and navigates to the new conversation, so
      // this view is usually unmounted before the request settles.
      await startConversation(workspaceId, draft)
    } finally {
      setBusy(false)
    }
  }

  const rows = sessions ?? []
  const runFor = (sessionId: string) =>
    activity?.runs.find((run) => run.workspaceId === workspaceId && run.sessionId === sessionId)
  const title = workspace?.name ?? '项目'

  return (
    <>
      <AppBar
        title={title}
        subtitle={`${rows.length} 个对话`}
        onBack={goBack}
        actions={
          <button
            type="button"
            className="m-bar__icon"
            aria-label="刷新"
            onClick={() => void refreshProject(workspaceId)}
          >
            <RefreshCw size={18} aria-hidden="true" />
          </button>
        }
      />

      <div
        className="m-scroll m-project__scroll"
        ref={scrollRef}
        onTouchStart={refresh.onTouchStart}
        onTouchMove={refresh.onTouchMove}
        onTouchEnd={refresh.onTouchEnd}
        onTouchCancel={refresh.onTouchCancel}
      >
        {refresh.refreshing ? <div className="m-ptreload__bar" role="progressbar" aria-label="正在刷新" /> : null}
        {refresh.pull > 0 ? (
          <div className="m-ptreload" style={{ height: refresh.pull }} data-ready={refresh.ready ? 'true' : 'false'} aria-hidden="true">
            <span className="m-ptreload__label">{refresh.ready ? '松开刷新' : '下拉刷新'}</span>
          </div>
        ) : null}

        <div className="m-newchat">
          <div className="m-newchat__box">
            <textarea
              ref={textareaRef}
              id="remote-newchat"
              name="newchat"
              className="m-newchat__input"
              data-newchat
              aria-label="新对话的第一条消息"
              rows={1}
              value={draft}
              placeholder="在这个项目里做什么？"
              onChange={(event) => setDraft(draftKey, event.target.value)}
              onKeyDown={(event) => {
                // A Chinese keyboard's Enter picks a candidate, not a message.
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  void submit()
                }
              }}
            />
            <button
              type="button"
              className="m-newchat__send"
              data-send
              aria-label={busy ? '发送中…' : '发送'}
              aria-busy={busy || undefined}
              disabled={!canSend}
              onClick={() => void submit()}
            >
              {busy ? <span className="m-spinner m-spinner--dark" /> : <ArrowUp size={19} aria-hidden="true" />}
            </button>
          </div>
          {startError ? (
            <p className="m-conv__error" role="alert">
              {startError}
            </p>
          ) : null}
        </div>

        {error && rows.length === 0 ? (
          <div className="m-list__state" role="alert">
            <p className="m-list__state-title">无法加载对话</p>
            <p>{error}</p>
            <button type="button" className="m-list__retry" onClick={() => void refreshProject(workspaceId)}>
              重试
            </button>
          </div>
        ) : loading && rows.length === 0 ? (
          <div className="m-skeleton" aria-busy="true" aria-label="正在加载">
            <span className="m-skeleton-row" aria-hidden="true" />
            <span className="m-skeleton-row" aria-hidden="true" />
            <span className="m-skeleton-row" aria-hidden="true" />
          </div>
        ) : rows.length === 0 ? (
          <div className="m-list__state">
            <MessageSquarePlus size={22} aria-hidden="true" />
            <p className="m-list__state-title">这个项目还没有对话</p>
            <p>在上面写下第一句，Pi 会在这个项目里开始。</p>
          </div>
        ) : (
          <section className="m-section">
            <h2 className="m-section__head">对话</h2>
            <div className="m-list">
              {rows.map((session) => {
                const run = runFor(session.id)
                return (
                  <SessionRow
                    key={session.id}
                    workspace={workspace ?? { id: workspaceId, name: '' }}
                    session={session}
                    showWorkspace={false}
                    running={run?.isRunning}
                    waitingForDesktop={run?.waitingForDesktop}
                    unread={isSessionUnread(session, seenAt, workspaceId)}
                    onOpen={() => openConversation(workspaceId, session.id)}
                  />
                )
              })}
            </div>
          </section>
        )}
      </div>
    </>
  )
}
