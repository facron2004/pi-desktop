import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import { AlertCircle, ArrowDown, FolderX, MessageSquarePlus, RefreshCw } from 'lucide-react'
import { AppBar } from '../components/AppBar'
import { Composer } from '../components/Composer'
import {
  formatModelLabel,
  formatThinkingLabel,
  RemoteMachinePill,
  resolveModelOption
} from '../components/RemoteMachinePill'
import { SessionRow } from '../components/SessionRow'
import {
  clearAttachments,
  draftImageLimit,
  loadAttachments,
  prepareAttachments,
  saveAttachments,
  type DraftImage
} from '../lib/attachments'
import { readListMemory, rememberList } from '../lib/list-memory'
import { isSessionUnread, useAppStore } from '../lib/store'
import { HOME_ROUTE } from '../lib/route'
import { usePullToRefresh } from './HomeView'

interface ProjectViewProps {
  workspaceId: string
}

/** Match the drawer page size so large projects never mount thousands of rows at once. */
const PROJECT_PAGE_ROWS = 40

/**
 * Isolated new-chat composer so typing a draft never re-renders the project's
 * conversation list below it.
 */
const ProjectComposer = memo(function ProjectComposer({ workspaceId }: { workspaceId: string }) {
  const startError = useAppStore((state) => state.startConversationErrors[workspaceId] ?? '')
  const models = useAppStore((state) => state.models)
  const defaultModel = useAppStore((state) => state.defaultModel)
  const defaultThinkingLevel = useAppStore((state) => state.defaultThinkingLevel)
  const selectedModel = useAppStore((state) => state.selectedModel)
  const selectedThinkingLevel = useAppStore((state) => state.selectedThinkingLevel)
  const openSheet = useAppStore((state) => state.openSheet)
  const setDraft = useAppStore((state) => state.setDraft)
  const startConversation = useAppStore((state) => state.startConversation)

  const draftKey = `new/${workspaceId}`
  const draft = useAppStore((state) => state.drafts[draftKey] ?? '')
  const [busy, setBusy] = useState(false)
  const [images, setImages] = useState<DraftImage[]>(() => loadAttachments(draftKey))
  const [picking, setPicking] = useState(false)
  const [attachError, setAttachError] = useState('')
  const activeKeyRef = useRef(draftKey)
  const mountedRef = useRef(true)
  activeKeyRef.current = draftKey

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setImages(loadAttachments(draftKey))
    setAttachError('')
    setPicking(false)
    setBusy(false)
  }, [draftKey])

  const effectiveModelKey = selectedModel ?? defaultModel
  const activeModel = resolveModelOption(effectiveModelKey, models)
  const effectiveThinking =
    selectedThinkingLevel !== 'default' ? selectedThinkingLevel : defaultThinkingLevel
  const modelLabel = formatModelLabel(effectiveModelKey, models)
  const thinkingLabel = formatThinkingLabel(effectiveThinking)
  const thinkingDisabled = activeModel ? !activeModel.reasoning : false

  const text = draft.trim()
  const canSend = text.length > 0 && !busy

  const addImages = async (files: File[]): Promise<void> => {
    const targetKey = draftKey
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
    const next = loadAttachments(draftKey).filter((image) => image.id !== id)
    saveAttachments(draftKey, next)
    setImages(next)
  }

  const submit = async (): Promise<void> => {
    if (!canSend) return
    const targetKey = draftKey
    const currentImages = loadAttachments(targetKey)
    setBusy(true)
    try {
      const sentIds = currentImages.map((image) => image.id).join(',')
      const outgoing = currentImages.map(({ data, mimeType }) => ({ data, mimeType }))
      // The store clears the draft and navigates to the new conversation, so
      // this view is usually unmounted before the request settles. A failed
      // send leaves the draft and its pictures where they were.
      const result = await startConversation(workspaceId, draft, outgoing)
      if (result !== null && loadAttachments(targetKey).map((image) => image.id).join(',') === sentIds) {
        clearAttachments(targetKey)
        if (mountedRef.current && activeKeyRef.current === targetKey) setImages([])
      }
    } finally {
      if (mountedRef.current && activeKeyRef.current === targetKey) setBusy(false)
    }
  }

  return (
    <div className="m-newchat" data-newchat>
      <Composer
        value={draft}
        onChange={(value) => setDraft(draftKey, value)}
        onSend={() => void submit()}
        busy={busy}
        images={images}
        onAddImages={(files) => void addImages(files)}
        onRemoveImage={removeImage}
        picking={picking}
        attachError={attachError}
        placeholder="在这个项目里做什么？"
        inputId="remote-newchat"
        aboveDock={
          <div className="m-dock-pills">
            <RemoteMachinePill />
          </div>
        }
        modelLabel={modelLabel}
        thinkingLabel={thinkingLabel}
        thinkingDisabled={thinkingDisabled}
        onPickModel={() => openSheet('model')}
        onPickThinking={() => openSheet('thinking')}
      />
      {startError ? (
        <p className="m-conv__error" role="alert">
          {startError}
        </p>
      ) : null}
    </div>
  )
})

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
  const workspaces = useAppStore((state) => state.workspaces)
  const workspace = workspaces.find((entry) => entry.id === workspaceId)
  const navigate = useAppStore((state) => state.navigate)
  // A stored last route can name a project the desktop removed. Painting a
  // compose box and a fake title would turn that stale link into a page that
  // can only fail; say what happened and offer the way home.
  const missing = workspaces.length > 0 && !workspace
  const sessions = useAppStore((state) => state.sessions[workspaceId])
  const loading = useAppStore((state) => state.sessionsLoading[workspaceId] === true)
  const error = useAppStore((state) => state.sessionsError[workspaceId] ?? '')
  const activity = useAppStore((state) => state.activity)
  const activityLoading = useAppStore((state) => state.activityLoading)
  const seenAt = useAppStore((state) => state.seenAt)
  const goBack = useAppStore((state) => state.goBack)
  const loadSessions = useAppStore((state) => state.loadSessions)
  const refreshProject = useAppStore((state) => state.refreshProject)
  const openConversation = useAppStore((state) => state.openConversation)

  const [visibleCount, setVisibleCount] = useState(PROJECT_PAGE_ROWS)
  const scrollRef = useRef<HTMLDivElement>(null)
  const refresh = usePullToRefresh(scrollRef, () => refreshProject(workspaceId), loading || activityLoading)
  const memoryKey = `project:${workspaceId}`

  useEffect(() => {
    setVisibleCount(PROJECT_PAGE_ROWS)
  }, [workspaceId])

  useLayoutEffect(() => {
    const element = scrollRef.current
    if (!element) return
    element.scrollTop = readListMemory(memoryKey).scrollTop
  }, [memoryKey])

  useEffect(() => {
    const element = scrollRef.current
    return () => {
      rememberList(memoryKey, {
        query: '',
        scrollTop: element?.scrollTop ?? 0
      })
    }
  }, [memoryKey])

  useEffect(() => {
    const state = useAppStore.getState()
    if (!state.sessions[workspaceId] && !state.sessionsLoading[workspaceId]) void loadSessions(workspaceId)
  }, [workspaceId, loadSessions])

  const rows = sessions ?? []
  const runsBySession = useMemo(() => {
    const map = new Map<string, NonNullable<typeof activity>['runs'][number]>()
    if (!activity) return map
    for (const run of activity.runs) {
      if (run.workspaceId === workspaceId) map.set(run.sessionId, run)
    }
    return map
  }, [activity, workspaceId])
  const shown = rows.length > visibleCount ? rows.slice(0, visibleCount) : rows
  const title = workspace?.name ?? '项目'

  if (missing) {
    return (
      <>
        <AppBar title="项目" subtitle="已移除" onBack={goBack} />
        <div className="m-scroll">
          <div className="m-list__state" role="alert">
            <span className="m-list__state-icon" aria-hidden="true">
              <FolderX size={20} />
            </span>
            <p className="m-list__state-title">这个项目不存在或已被移除</p>
            <p>它可能已经在电脑上删除了，或者这台手机连接的是另一台电脑。</p>
            <button
              type="button"
              className="m-list__retry"
              onClick={() => navigate(HOME_ROUTE, { replace: true })}
            >
              返回首页
            </button>
          </div>
        </div>
      </>
    )
  }

  const busyRefreshing = loading || activityLoading || refresh.refreshing

  return (
    <>
      <AppBar
        title={title}
        subtitle={
          loading && rows.length === 0
            ? '加载中…'
            : error && rows.length === 0
              ? '加载失败'
              : `${rows.length} 个对话`
        }
        onBack={goBack}
        actions={
          <button
            type="button"
            className="m-bar__icon"
            aria-label={busyRefreshing ? '正在刷新' : '刷新'}
            aria-busy={busyRefreshing || undefined}
            disabled={busyRefreshing}
            onClick={() => void refreshProject(workspaceId)}
          >
            <RefreshCw
              size={18}
              className={busyRefreshing ? 'm-icon-spin' : undefined}
              aria-hidden="true"
            />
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
        <div
          className="m-ptreload"
          style={{ height: refresh.pull }}
          data-dragging={refresh.dragging ? 'true' : undefined}
          data-ready={refresh.ready ? 'true' : 'false'}
          aria-hidden="true"
        >
          {refresh.pull > 0 ? (
            <span className="m-ptreload__label">
              <ArrowDown size={14} className="m-ptreload__arrow" aria-hidden="true" />
              {refresh.ready ? '松开刷新' : '下拉刷新'}
            </span>
          ) : null}
        </div>

        <ProjectComposer key={workspaceId} workspaceId={workspaceId} />

        {error && rows.length === 0 ? (
          <div className="m-list__state" role="alert">
            <span className="m-list__state-icon" aria-hidden="true">
              <AlertCircle size={20} />
            </span>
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
            <span className="m-list__state-icon" aria-hidden="true">
              <MessageSquarePlus size={20} />
            </span>
            <p className="m-list__state-title">这个项目还没有对话</p>
            <p>在上面写下第一句，Pi 会在这个项目里开始。</p>
          </div>
        ) : (
          <section className="m-section">
            <h2 className="m-section__head">
              对话
              <span className="m-section__count">{rows.length}</span>
            </h2>
            <div className="m-list">
              {shown.map((session) => {
                const run = runsBySession.get(session.id)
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
              {shown.length < rows.length ? (
                <button
                  type="button"
                  className="m-drawer__more"
                  onClick={() => setVisibleCount((current) => current + PROJECT_PAGE_ROWS * 5)}
                >
                  再显示 {rows.length - shown.length} 个对话
                </button>
              ) : null}
            </div>
          </section>
        )}
      </div>
    </>
  )
}
