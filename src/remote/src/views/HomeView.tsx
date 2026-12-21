import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import type { RefObject, TouchEvent as ReactTouchEvent } from 'react'
import { Folder, Search, Settings2, Smartphone, SquarePen, X } from 'lucide-react'
import type { RemoteSession, RemoteWorkspace } from '@shared/types'
import { SessionRow } from '../components/SessionRow'
import { readListMemory, rememberList } from '../lib/list-memory'
import { isStandalone } from '../lib/mobile'
import { isSessionUnread, recentSessions, runningRows, sessionTitle, useAppStore } from '../lib/store'
import type { RemoteActivityRun } from '@shared/types'

/* ------------------------------------------------------------------ *
 * Pull to refresh
 *
 * A phone list is refreshed by dragging it down, and this is the one
 * gesture in the app that has no button behind it. It lives here because
 * HomeView is its first reader and the file scope for this round is fixed:
 * `ProjectView` imports it rather than carrying a second copy.
 *
 * Only a mostly vertical drag that starts with the list already at its top
 * claims the gesture — a sideways swipe and a drag that begins mid-list stay
 * the browser's. Touch events are passive in React, so the gesture does not
 * fight native scrolling; it just measures it and acts on release.
 * ------------------------------------------------------------------ */

const PULL_THRESHOLD = 64
const PULL_MAX = 96
const PULL_SLOP = 8
/** The indicator travels slower than the finger, so the pull feels weighted. */
const PULL_RESISTANCE = 0.65

export interface PullToRefresh {
  pull: number
  ready: boolean
  refreshing: boolean
  onTouchStart: (event: ReactTouchEvent<HTMLDivElement>) => void
  onTouchMove: (event: ReactTouchEvent<HTMLDivElement>) => void
  onTouchEnd: () => void
  onTouchCancel: () => void
}

export function usePullToRefresh(
  ref: RefObject<HTMLDivElement | null>,
  onRefresh: () => Promise<void>,
  busy: boolean
): PullToRefresh {
  const [pull, setPull] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const gesture = useRef<{ x: number; y: number; claimed: boolean; distance: number } | null>(null)
  const busyRef = useRef(busy)
  const workingRef = useRef(refreshing)

  useEffect(() => {
    busyRef.current = busy
  }, [busy])

  useEffect(() => {
    workingRef.current = refreshing
  }, [refreshing])

  const reset = useCallback(() => {
    gesture.current = null
    setPull(0)
  }, [])

  const onTouchStart = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      // A refresh already in flight owns the list until it settles: a second
      // release must not stack a second round of requests.
      if (workingRef.current) return
      const element = ref.current
      const touch = event.touches[0]
      if (!element || !touch || element.scrollTop > 0) return
      gesture.current = { x: touch.clientX, y: touch.clientY, claimed: false, distance: 0 }
    },
    [ref]
  )

  const onTouchMove = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      const state = gesture.current
      const touch = event.touches[0]
      if (!state || !touch) return
      const deltaX = touch.clientX - state.x
      const deltaY = touch.clientY - state.y
      if (!state.claimed) {
        // An upward drag is the list scrolling and a sideways one is a swipe:
        // neither is this gesture. Only a downward, mostly vertical drag at the
        // top of the list is claimed.
        if (deltaY < PULL_SLOP) {
          if (deltaY < 0 || Math.abs(deltaX) > PULL_SLOP) reset()
          return
        }
        if (Math.abs(deltaX) > Math.abs(deltaY)) {
          reset()
          return
        }
        state.claimed = true
      }
      const element = ref.current
      if (!element || element.scrollTop > 0) {
        reset()
        return
      }
      state.distance = Math.min(PULL_MAX, deltaY * PULL_RESISTANCE)
      setPull(state.distance)
    },
    [ref, reset]
  )

  const onTouchEnd = useCallback(() => {
    const state = gesture.current
    gesture.current = null
    setPull(0)
    if (!state || !state.claimed) return
    if (state.distance < PULL_THRESHOLD) return
    if (busyRef.current || workingRef.current) return
    setRefreshing(true)
    void Promise.resolve()
      .then(onRefresh)
      .catch(() => undefined)
      .finally(() => setRefreshing(false))
  }, [onRefresh])

  return {
    pull,
    ready: pull >= PULL_THRESHOLD,
    refreshing,
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    onTouchCancel: reset
  }
}

/* ------------------------------------------------------------------ *
 * The home screen
 * ------------------------------------------------------------------ */

/** A run in flight is either working or blocked on the reader. */
function runningStateLabel(run: RemoteActivityRun): string {
  return run.waitingForDesktop ? '等待你的回答' : '正在运行'
}

function matchesQuery(workspace: RemoteWorkspace, session: RemoteSession, needle: string): boolean {
  return (
    sessionTitle(session).toLowerCase().includes(needle) ||
    (session.preview ?? '').toLowerCase().includes(needle) ||
    workspace.name.toLowerCase().includes(needle)
  )
}

/**
 * Where a phone starts: what is running, what happened last, and which projects
 * exist.
 *
 * The running band and the recent list answer different questions and must not
 * be merged: a running row is a live process the reader may need to answer,
 * while a recent row is history. They also must not repeat the same
 * conversation — a session already shown as running is not shown again below
 * it. Search is local on purpose: the whole list is already on the device, so
 * typing must not spend a request or a radio wake-up.
 */
export function HomeView(): React.JSX.Element {
  const serverInfo = useAppStore((state) => state.serverInfo)
  const connection = useAppStore((state) => state.connection)
  const workspaces = useAppStore((state) => state.workspaces)
  const workspacesLoading = useAppStore((state) => state.workspacesLoading)
  const workspacesError = useAppStore((state) => state.workspacesError)
  const sessions = useAppStore((state) => state.sessions)
  const activity = useAppStore((state) => state.activity)
  const activityLoading = useAppStore((state) => state.activityLoading)
  const seenAt = useAppStore((state) => state.seenAt)
  const route = useAppStore((state) => state.route)
  const installHintDismissed = useAppStore((state) => state.installHintDismissed)
  const refreshHome = useAppStore((state) => state.refreshHome)
  const openProject = useAppStore((state) => state.openProject)
  const openConversation = useAppStore((state) => state.openConversation)
  const openSheet = useAppStore((state) => state.openSheet)
  const dismissInstallHint = useAppStore((state) => state.dismissInstallHint)

  const [query, setQuery] = useState(() => readListMemory('home').query)
  const queryRef = useRef(query)
  queryRef.current = query
  const scrollRef = useRef<HTMLDivElement>(null)
  const refresh = usePullToRefresh(scrollRef, refreshHome, workspacesLoading || activityLoading)

  useLayoutEffect(() => {
    const element = scrollRef.current
    if (!element) return
    element.scrollTop = readListMemory('home').scrollTop
  }, [])

  useEffect(() => {
    // Save on the way out: the shell unmounts this view when a conversation
    // opens, so the place and the search are only remembered from cleanup.
    const element = scrollRef.current
    return () => {
      rememberList('home', {
        query: queryRef.current,
        scrollTop: element?.scrollTop ?? 0
      })
    }
  }, [])

  useEffect(() => {
    // `boot()` already loads the account; this covers arriving from the pairing
    // screen or a cold cache with nothing on disk.
    const state = useAppStore.getState()
    if (state.workspaces.length === 0 && !state.workspacesLoading) void refreshHome()
  }, [refreshHome])

  const needle = query.trim().toLowerCase()
  const searching = needle.length > 0
  const running = useMemo(() => runningRows(activity), [activity])
  // A conversation that is already in the running band is not repeated below it.
  const runningKeys = useMemo(
    () => new Set(running.map((run) => `${run.workspaceId}/${run.sessionId}`)),
    [running]
  )
  const recent = useMemo(
    () => recentSessions(workspaces, sessions, runningKeys),
    [workspaces, sessions, runningKeys]
  )
  const allSessions = useMemo(() => {
    const rows: { workspace: RemoteWorkspace; session: RemoteSession }[] = []
    for (const workspace of workspaces) {
      for (const session of sessions[workspace.id] ?? []) rows.push({ workspace, session })
    }
    rows.sort((left, right) => right.session.updatedAt - left.session.updatedAt)
    return rows
  }, [workspaces, sessions])
  const matches = useMemo(
    () => (searching ? allSessions.filter((row) => matchesQuery(row.workspace, row.session, needle)) : []),
    [allSessions, needle, searching]
  )
  const projectMatches = useMemo(
    () => (searching ? workspaces.filter((workspace) => workspace.name.toLowerCase().includes(needle)) : []),
    [workspaces, needle, searching]
  )

  const workspaceName = (workspaceId: string): string =>
    workspaces.find((workspace) => workspace.id === workspaceId)?.name ?? '项目'
  const runFor = (workspaceId: string, sessionId: string) =>
    activity?.runs.find((run) => run.workspaceId === workspaceId && run.sessionId === sessionId)
  const showInstall = !installHintDismissed && !isStandalone() && route.view === 'home'
  const firstLoad = workspacesLoading && workspaces.length === 0
  const online = connection === 'online'

  return (
    <>
      <header className="m-home__head">
        <div className="m-home__brand">
          <span className="m-home__mark" aria-hidden="true">Pi</span>
          <div className="m-home__brand-text">
            <h1>Pi Desktop</h1>
            <p>
              <span className={`m-dot ${online ? 'm-dot--ok' : 'm-dot--danger'}`} aria-hidden="true" />
              {serverInfo
                ? `${serverInfo.device?.name ?? '手机'} · v${serverInfo.version}`
                : online
                  ? '已连接'
                  : '离线'}
            </p>
          </div>
        </div>
        <div className="m-home__actions">
          <button
            type="button"
            className="m-home__device"
            data-new-chat
            aria-label="新对话"
            onClick={() => openSheet('new-chat')}
          >
            <SquarePen size={19} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="m-home__device"
            data-device-button
            aria-label="设备与连接"
            onClick={() => openSheet('device')}
          >
            <Settings2 size={19} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="m-home__search">
        <div className="m-home__field">
          <Search size={16} aria-hidden="true" />
          <input
            id="remote-search"
            name="search"
            className="m-home__input"
            type="search"
            value={query}
            placeholder="搜索对话标题或项目"
            aria-label="搜索对话标题或项目"
            autoComplete="off"
            enterKeyHint="search"
            onChange={(event) => setQuery(event.target.value)}
          />
          {searching ? (
            <button type="button" className="m-home__clear" aria-label="清除搜索" onClick={() => setQuery('')}>
              <X size={16} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      <div
        className="m-scroll m-home__scroll"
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

        {searching ? (
          <>
            {projectMatches.length > 0 ? (
              <section className="m-section">
                <h2 className="m-section__head">项目</h2>
                <div className="m-list">
                  {projectMatches.map((workspace) => (
                    <button
                      key={workspace.id}
                      type="button"
                      className="m-row m-project-row"
                      onClick={() => openProject(workspace.id)}
                    >
                      <span className="m-row__lead" aria-hidden="true">
                        {workspace.icon || <Folder size={16} />}
                      </span>
                      <span className="m-row__body">
                        <span className="m-row__title">{workspace.name}</span>
                        <span className="m-row__meta">
                          <span>{sessions[workspace.id]?.length ?? 0} 个对话</span>
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            ) : null}
            <section className="m-section">
              <h2 className="m-section__head">
                对话
                <span className="m-section__count">{matches.length}</span>
              </h2>
              {matches.length > 0 ? (
                <div className="m-list">
                  {matches.map(({ workspace, session }) => {
                    const run = runFor(workspace.id, session.id)
                    return (
                      <SessionRow
                        key={`${workspace.id}/${session.id}`}
                        workspace={workspace}
                        session={session}
                        showWorkspace
                        running={run?.isRunning}
                        waitingForDesktop={run?.waitingForDesktop}
                        unread={isSessionUnread(session, seenAt, workspace.id)}
                        onOpen={() => openConversation(workspace.id, session.id)}
                      />
                    )
                  })}
                </div>
              ) : (
                <p className="m-list__state">没有匹配的对话</p>
              )}
            </section>
          </>
        ) : workspacesError && workspaces.length === 0 ? (
          // The error panel is the empty list's state, not a replacement for a
          // list that loaded: a failed refresh must leave rows the reader can
          // still open where they are, and the connection banner says why the
          // list is not moving.
          <div className="m-list__state" role="alert">
            <p className="m-list__state-title">无法加载项目</p>
            <p>{workspacesError}</p>
            <button type="button" className="m-list__retry" onClick={() => void refreshHome()}>
              重试
            </button>
          </div>
        ) : firstLoad ? (
          <div className="m-skeleton" aria-busy="true" aria-label="正在加载">
            <span className="m-skeleton-row" aria-hidden="true" />
            <span className="m-skeleton-row" aria-hidden="true" />
            <span className="m-skeleton-row" aria-hidden="true" />
          </div>
        ) : workspaces.length === 0 ? (
          <div className="m-list__state">
            <p className="m-list__state-title">还没有项目</p>
            <p>在电脑上的 Pi Desktop 里添加一个项目，这里就会列出它的对话。</p>
          </div>
        ) : (
          <>
            {showInstall ? (
              <div className="m-home__install" data-install-card>
                <Smartphone size={17} aria-hidden="true" className="m-home__install-icon" />
                <p className="m-home__install-text">把 Pi 装到主屏幕，打开即用</p>
                <button
                  type="button"
                  className="m-home__install-action"
                  data-install-action
                  onClick={() => openSheet('install')}
                >
                  安装
                </button>
                <button
                  type="button"
                  className="m-home__install-close"
                  aria-label="关闭安装提示"
                  onClick={dismissInstallHint}
                >
                  <X size={15} aria-hidden="true" />
                </button>
              </div>
            ) : null}

            {running.length > 0 ? (
              <section className="m-section">
                <h2 className="m-section__head">
                  正在运行
                  <span className="m-section__count">{running.length}</span>
                </h2>
                <div className="m-run-list">
                  {running.map((run) => (
                    <button
                      key={`${run.workspaceId}/${run.sessionId}`}
                      type="button"
                      className="m-run-row"
                      data-activity-run={`${run.workspaceId}/${run.sessionId}`}
                      data-waiting={run.waitingForDesktop ? 'true' : 'false'}
                      onClick={() => openConversation(run.workspaceId, run.sessionId)}
                    >
                      <span className="m-run-row__top">
                        <span
                          className={run.waitingForDesktop ? 'm-dot m-dot--wait' : 'm-dot m-dot--live'}
                          aria-hidden="true"
                        />
                        <span
                          className={
                            run.waitingForDesktop
                              ? 'm-run-row__state m-run-row__state--wait'
                              : 'm-run-row__state m-run-row__state--live'
                          }
                        >
                          {runningStateLabel(run)}
                        </span>
                        <span className="m-run-row__time">{workspaceName(run.workspaceId)}</span>
                      </span>
                      <span className="m-run-row__title">{run.name || run.preview || '对话'}</span>
                      {run.preview ? <span className="m-run-row__line">{run.preview}</span> : null}
                    </button>
                  ))}
                </div>
              </section>
            ) : null}

            {recent.length > 0 ? (
              <section className="m-section">
                <h2 className="m-section__head">最近</h2>
                <div className="m-list">
                  {recent.map(({ workspace, session }) => {
                    const run = runFor(workspace.id, session.id)
                    return (
                      <SessionRow
                        key={session.id}
                        workspace={workspace}
                        session={session}
                        showWorkspace
                        hook="recent"
                        running={run?.isRunning}
                        waitingForDesktop={run?.waitingForDesktop}
                        unread={isSessionUnread(session, seenAt, workspace.id)}
                        onOpen={() => openConversation(workspace.id, session.id)}
                      />
                    )
                  })}
                </div>
              </section>
            ) : null}

            <section className="m-section">
              <h2 className="m-section__head">
                项目
                <span className="m-section__count">{workspaces.length}</span>
              </h2>
              <div className="m-list">
                {workspaces.map((workspace) => {
                  const counts = activity?.workspaces.find((entry) => entry.id === workspace.id)
                  const sessionCount = sessions[workspace.id]?.length ?? counts?.sessions ?? 0
                  const runningCount = counts?.running ?? 0
                  return (
                    <button
                      key={workspace.id}
                      type="button"
                      className="m-row m-project-row"
                      data-project-row={workspace.id}
                      onClick={() => openProject(workspace.id)}
                    >
                      <span className="m-row__lead" aria-hidden="true">
                        {workspace.icon || <Folder size={16} />}
                      </span>
                      <span className="m-row__body">
                        <span className="m-row__title">{workspace.name}</span>
                        <span className="m-row__meta">
                          <span>{sessionCount} 个对话</span>
                          {runningCount > 0 ? (
                            <>
                              <span className="m-row__sep" aria-hidden="true">
                                ·
                              </span>
                              <span>{runningCount} 个在运行</span>
                            </>
                          ) : null}
                        </span>
                      </span>
                      <span className="m-row__chevron" aria-hidden="true">›</span>
                    </button>
                  )
                })}
              </div>
            </section>
          </>
        )}
      </div>
    </>
  )
}
