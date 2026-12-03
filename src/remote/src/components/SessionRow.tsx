import { Folder } from 'lucide-react'
import type { RemoteSession, RemoteWorkspace } from '@shared/types'
import { formatRelative } from '../lib/format'
import { sessionTitle } from '../lib/store'

/**
 * A conversation, as one line in a list.
 *
 * The row is deliberately dumb: every fact it shows is passed in, including the
 * three marks, because a row that read the store would have to know which
 * workspace it belongs to and what "read" means — two questions the caller has
 * already answered. It is one `<button>` so the whole row is one tap target;
 * that is also why navigation is a callback rather than an `<a>` (an anchor may
 * not contain the block the row needs).
 *
 * At most one mark is shown at a time, in the order a reader cares about: a
 * desktop question outranks a run that is still going, which outranks an
 * answer nobody has looked at yet.
 */
export interface SessionRowProps {
  workspace: RemoteWorkspace
  session: RemoteSession
  showWorkspace: boolean
  /** Derived by the caller from `/api/activity`; the row reads no store. */
  running?: boolean
  waitingForDesktop?: boolean
  /** Derived by the caller from `seenAt`; a row cannot know what is read. */
  unread?: boolean
  /** Which audit hook this row carries: home's recent list or a project's list. */
  hook?: 'recent' | 'session'
  /** The caller owns navigation, so the row stays a projection of its props. */
  onOpen?: () => void
}

export function SessionRow({
  workspace,
  session,
  showWorkspace,
  running,
  waitingForDesktop,
  unread,
  hook = 'session',
  onOpen
}: SessionRowProps) {
  const title = sessionTitle(session)
  const relative = formatRelative(session.updatedAt)
  const mark = waitingForDesktop ? '待回答' : running ? '运行中' : ''
  const showUnread = !mark && unread === true

  return (
    <button
      type="button"
      className="m-row m-session-row"
      data-recent-row={hook === 'recent' ? session.id : undefined}
      data-session-row={hook === 'recent' ? undefined : session.id}
      onClick={onOpen}
    >
      <span className="m-row__body">
        <span className="m-row__title">{title}</span>
        <span className="m-row__meta">
          {showWorkspace ? (
            <span className="m-row__workspace">
              <span aria-hidden="true">{workspace.icon || <Folder size={12} />}</span>
              {workspace.name}
            </span>
          ) : null}
          {showWorkspace ? (
            <span className="m-row__sep" aria-hidden="true">
              ·
            </span>
          ) : null}
          <span>{relative}</span>
          <span className="m-row__sep" aria-hidden="true">
            ·
          </span>
          <span>{session.messageCount} 条消息</span>
          {session.model ? (
            <span className="m-row__sep" aria-hidden="true">
              ·
            </span>
          ) : null}
          {session.model ? <span className="m-session-row__model">{session.model}</span> : null}
        </span>
      </span>
      <span className="m-row__marks">
        {waitingForDesktop ? (
          <>
            <span className="m-row__state m-row__state--wait">待回答</span>
            <span className="m-dot m-rowmark" aria-hidden="true" />
          </>
        ) : running ? (
          <>
            <span className="m-row__state m-row__state--live">运行中</span>
            <span className="m-dot m-dot--live" aria-hidden="true" />
          </>
        ) : showUnread ? (
          <span className="m-dot m-rowmark" aria-hidden="true" />
        ) : null}
      </span>
    </button>
  )
}
