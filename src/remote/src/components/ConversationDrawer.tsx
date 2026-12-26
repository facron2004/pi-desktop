import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, Folder, RefreshCw, Search, SquarePen, X } from 'lucide-react'
import type { RemoteSession, RemoteWorkspace } from '@shared/types'
import { SessionRow } from './SessionRow'
import { defaultExpandedProjects, drawerProjects } from '../lib/drawer'
import { isSessionUnread, useAppStore } from '../lib/store'

interface ConversationDrawerProps {
  /** The project the home composer is starting in; its group opens by default. */
  targetWorkspaceId: string
  onClose: () => void
  onOpenConversation: (workspaceId: string, sessionId: string) => void
  onNewChatIn: (workspaceId: string) => void
}

/**
 * The conversations of every project, behind the button in the home's corner.
 *
 * The desktop sidebar is the model: a project row folds its conversations open
 * and shut, and a conversation row only changes the screen. The drawer is a
 * projection of the library the phone already holds — `/api/home` answered it —
 * so expanding a group costs no request and the whole thing works from the
 * offline cache. A filter is local for the same reason.
 *
 * It is a native modal `<dialog>`: the platform owns the top layer, the focus,
 * and Escape, the panel is the whole dialog, and a tap on the dimmed area
 * beside it (the dialog element itself) is the way out. Nothing under it can
 * take a stray tap while it is up.
 */
export function ConversationDrawer({
  targetWorkspaceId,
  onClose,
  onOpenConversation,
  onNewChatIn
}: ConversationDrawerProps): React.JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const unmountingRef = useRef(false)
  const workspaces = useAppStore((state) => state.workspaces)
  const sessions = useAppStore((state) => state.sessions)
  const sessionsTruncated = useAppStore((state) => state.sessionsTruncated)
  const sessionsLoading = useAppStore((state) => state.sessionsLoading)
  const sessionsError = useAppStore((state) => state.sessionsError)
  const workspacesLoading = useAppStore((state) => state.workspacesLoading)
  const workspacesError = useAppStore((state) => state.workspacesError)
  const activity = useAppStore((state) => state.activity)
  const seenAt = useAppStore((state) => state.seenAt)
  const refreshHome = useAppStore((state) => state.refreshHome)
  const loadSessions = useAppStore((state) => state.loadSessions)

  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const seeded = useRef(false)

  useEffect(() => {
    unmountingRef.current = false
    const dialog = dialogRef.current
    if (!dialog) return
    if (!dialog.open) dialog.showModal()
    // The panel itself takes the focus: the search field is a deliberate trip
    // for the reader, and a phone should not raise its keyboard for a browse.
    panelRef.current?.focus()
    return () => {
      unmountingRef.current = true
      if (dialog.open) dialog.close()
    }
  }, [])

  // The first answer decides which groups start folded. A project with work in
  // flight and the composer's own project are open; everything else waits for
  // a tap. The seed runs once, because folding is the reader's after that.
  useEffect(() => {
    if (seeded.current || workspaces.length === 0) return
    seeded.current = true
    const open = new Set(defaultExpandedProjects(activity?.runs ?? [], targetWorkspaceId))
    setCollapsed(new Set(workspaces.filter((workspace) => !open.has(workspace.id)).map((workspace) => workspace.id)))
  }, [workspaces, activity, targetWorkspaceId])

  const needle = query.trim().toLowerCase()
  const searching = needle.length > 0
  const projects = useMemo(() => drawerProjects(workspaces, sessions, query), [workspaces, sessions, query])
  const totalSessions = useMemo(
    () => workspaces.reduce((sum, workspace) => sum + (sessions[workspace.id]?.length ?? 0), 0),
    [workspaces, sessions]
  )
  const firstLoad = workspacesLoading && workspaces.length === 0

  // A project the home answer cut at its cap is not the whole library. Load
  // such a project's full list while its group is open (a search opens every
  // group), so a hit past row 120 is findable. A failed read is not retried by
  // this effect — the error gate stops the loop; the drawer's Refresh clears
  // the error and re-arms it.
  useEffect(() => {
    for (const workspace of workspaces) {
      if (!searching && collapsed.has(workspace.id)) continue
      if (!sessionsTruncated[workspace.id]) continue
      if (sessionsLoading[workspace.id] || sessionsError[workspace.id]) continue
      void loadSessions(workspace.id)
    }
  }, [searching, workspaces, collapsed, sessionsTruncated, sessionsLoading, sessionsError, loadSessions])

  const toggle = (workspaceId: string): void => {
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (next.has(workspaceId)) next.delete(workspaceId)
      else next.add(workspaceId)
      return next
    })
  }

  const expand = (workspaceId: string): void => {
    setCollapsed((previous) => {
      if (!previous.has(workspaceId)) return previous
      const next = new Set(previous)
      next.delete(workspaceId)
      return next
    })
  }

  const runsByWorkspace = useMemo(() => {
    const map = new Map<string, Map<string, NonNullable<typeof activity>['runs'][number]>>()
    if (!activity) return map
    for (const run of activity.runs) {
      let bySession = map.get(run.workspaceId)
      if (!bySession) {
        bySession = new Map()
        map.set(run.workspaceId, bySession)
      }
      bySession.set(run.sessionId, run)
    }
    return map
  }, [activity])

  const openConversation = (workspaceId: string, sessionId: string): void => {
    onOpenConversation(workspaceId, sessionId)
    onClose()
  }

  return (
    <dialog
      ref={dialogRef}
      className="m-drawer"
      data-drawer
      aria-label="对话列表"
      onClose={() => {
        if (!unmountingRef.current) onClose()
      }}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        // The dialog element is the whole screen; the panel is its left part.
        if (event.target === dialogRef.current) onClose()
      }}
    >
      <div className="m-drawer__panel" ref={panelRef} tabIndex={-1}>
        <header className="m-drawer__head">
          <div className="m-drawer__title">
            <h2>对话</h2>
            <p>
              {workspaces.length} 个项目 · {totalSessions} 个对话
            </p>
          </div>
          <div className="m-drawer__actions">
            <button
              type="button"
              className="m-bar__icon"
              aria-label={workspacesLoading ? '正在刷新对话列表' : '刷新对话列表'}
              aria-busy={workspacesLoading || undefined}
              disabled={workspacesLoading}
              onClick={() => void refreshHome()}
            >
              <RefreshCw size={18} aria-hidden="true" />
            </button>
            <button type="button" className="m-bar__icon" aria-label="关闭对话列表" onClick={onClose}>
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="m-drawer__search">
          <div className="m-field">
            <Search size={16} aria-hidden="true" />
            <input
              id="drawer-search"
              name="drawer-search"
              className="m-field__input"
              type="search"
              value={query}
              placeholder="搜索项目或对话"
              aria-label="搜索项目或对话"
              autoComplete="off"
              enterKeyHint="search"
              onChange={(event) => setQuery(event.target.value)}
            />
            {searching ? (
              <button type="button" className="m-field__clear" aria-label="清除搜索" onClick={() => setQuery('')}>
                <X size={16} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>

        <div className="m-drawer__body">
          {firstLoad ? (
            <div className="m-skeleton" aria-busy="true" aria-label="正在加载">
              <span className="m-skeleton-row" aria-hidden="true" />
              <span className="m-skeleton-row" aria-hidden="true" />
              <span className="m-skeleton-row" aria-hidden="true" />
            </div>
          ) : workspacesError && workspaces.length === 0 ? (
            <div className="m-list__state" role="alert">
              <p className="m-list__state-title">无法加载项目</p>
              <p>{workspacesError}</p>
              <button type="button" className="m-list__retry" onClick={() => void refreshHome()}>
                重试
              </button>
            </div>
          ) : workspaces.length === 0 ? (
            <div className="m-list__state">
              <p className="m-list__state-title">还没有项目</p>
              <p>在电脑上的 Pi Desktop 里添加一个项目，这里就会列出它的对话。</p>
            </div>
          ) : projects.length === 0 ? (
            <div className="m-list__state">
              <p className="m-list__state-title">没有匹配的对话</p>
              <button type="button" className="m-list__retry" onClick={() => setQuery('')}>
                清除搜索
              </button>
            </div>
          ) : (
            <div className="m-drawer__projects">
              {projects.map(({ workspace, sessions: rows }) => {
                const wsRuns = runsByWorkspace.get(workspace.id)
                let activeRuns = 0
                if (wsRuns && wsRuns.size > 0) {
                  for (let index = 0; index < rows.length; index += 1) {
                    if (wsRuns.has(rows[index].id)) activeRuns += 1
                  }
                }
                return (
                <ProjectGroup
                  key={workspace.id}
                  workspace={workspace}
                  sessions={rows}
                  open={searching || !collapsed.has(workspace.id)}
                  searching={searching}
                  target={workspace.id === targetWorkspaceId}
                  runs={activeRuns}
                  unreadOf={(session) => isSessionUnread(session, seenAt, workspace.id)}
                  runFor={(sessionId) => wsRuns?.get(sessionId)}
                  onToggle={() => {
                    if (searching) expand(workspace.id)
                    else toggle(workspace.id)
                  }}
                  onOpen={(sessionId) => openConversation(workspace.id, sessionId)}
                  onNewChat={() => {
                    onNewChatIn(workspace.id)
                    onClose()
                  }}
                  partial={sessionsTruncated[workspace.id] === true}
                  onLoad={() => {
                    const partial = sessionsTruncated[workspace.id] === true
                    if ((!sessions[workspace.id] || partial) && !useAppStore.getState().sessionsLoading[workspace.id]) {
                      void loadSessions(workspace.id)
                    }
                  }}
                />
                )
              })}
            </div>
          )}
        </div>
      </div>
    </dialog>
  )
}

interface ProjectGroupProps {
  workspace: RemoteWorkspace
  sessions: RemoteSession[]
  open: boolean
  searching: boolean
  /** The project the home composer is starting in. */
  target: boolean
  /** How many of this project's drawn conversations have work in flight. */
  runs: number
  unreadOf: (session: RemoteSession) => boolean
  runFor: (sessionId: string) => { isRunning: boolean; waitingForDesktop: boolean } | undefined
  /** The list is the newest page, not the whole project. */
  partial: boolean
  onToggle: () => void
  onOpen: (sessionId: string) => void
  onNewChat: () => void
  onLoad: () => void
}

/** A drawer group mounts a page, not a library: a 3 000-row project is a list to scroll, not to build. */
const DRAWER_PAGE_ROWS = 40

function ProjectGroup({
  workspace,
  sessions,
  open,
  searching,
  target,
  runs,
  unreadOf,
  runFor,
  partial,
  onToggle,
  onOpen,
  onNewChat,
  onLoad
}: ProjectGroupProps): React.JSX.Element {
  const bodyId = `drawer-project-${workspace.id}`
  const count = sessions.length
  const [visible, setVisible] = useState(DRAWER_PAGE_ROWS)
  const shown = count > visible ? sessions.slice(0, visible) : sessions

  return (
    <section className="m-drawer__group" data-drawer-group={workspace.id} data-target={target ? 'true' : undefined}>
      <div className="m-drawer__project">
        <button
          type="button"
          className="m-drawer__project-head"
          data-drawer-project={workspace.id}
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          onClick={() => {
            if (!open) onLoad()
            onToggle()
          }}
        >
          <span className="m-drawer__project-icon" aria-hidden="true">
            {workspace.icon || <Folder size={16} />}
          </span>
          <span className="m-drawer__project-body">
            <span className="m-drawer__project-name">{workspace.name}</span>
            <span className="m-drawer__project-meta">
              {partial ? `${count}+ 个对话` : `${count} 个对话`}
              {runs > 0 ? (
                <>
                  <span className="m-row__sep" aria-hidden="true">
                    ·
                  </span>
                  <span>{runs} 个在运行</span>
                </>
              ) : null}
              {target ? (
                <>
                  <span className="m-row__sep" aria-hidden="true">
                    ·
                  </span>
                  <span>新对话在这里</span>
                </>
              ) : null}
            </span>
          </span>
          {runs > 0 ? <span className="m-dot m-dot--live" aria-hidden="true" /> : null}
          <ChevronRight
            size={16}
            aria-hidden="true"
            className="m-drawer__caret"
            data-open={open ? 'true' : undefined}
          />
        </button>
        <button
          type="button"
          className="m-drawer__project-new"
          data-drawer-project-new={workspace.id}
          aria-label={`在 ${workspace.name} 中开始新对话`}
          onClick={onNewChat}
        >
          <SquarePen size={16} aria-hidden="true" />
        </button>
      </div>
      {open ? (
        <div className="m-drawer__sessions" id={bodyId}>
          {count === 0 ? (
            <p className="m-drawer__empty">{searching ? '没有匹配的对话' : '这个项目还没有对话'}</p>
          ) : (
            <>
              {shown.map((session) => {
                const run = runFor(session.id)
                return (
                  <SessionRow
                    key={session.id}
                    workspace={workspace}
                    session={session}
                    showWorkspace={false}
                    hook="drawer"
                    running={run?.isRunning}
                    waitingForDesktop={run?.waitingForDesktop}
                    unread={unreadOf(session)}
                    onOpen={() => onOpen(session.id)}
                  />
                )
              })}
              {shown.length < count ? (
                <button
                  type="button"
                  className="m-drawer__more"
                  onClick={() => setVisible((current) => current + DRAWER_PAGE_ROWS * 5)}
                >
                  再显示 {count - shown.length} 个对话
                </button>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </section>
  )
}
