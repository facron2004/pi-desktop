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
  /** Which audit hook this row carries: a list, a project page, or the drawer. */
  hook?: 'recent' | 'session' | 'drawer'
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
  const showUnread = !waitingForDesktop && !running && unread === true

  return (
    <button
      type="button"
      className="m-row m-session-row"
      data-recent-row={hook === 'recent' ? session.id : undefined}
      data-session-row={hook === 'session' ? session.id : undefined}
      data-drawer-session={hook === 'drawer' ? session.id : undefined}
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
          <span className="m-row__time">{relative}</span>
          {session.model ? (
            <>
              <span className="m-row__sep" aria-hidden="true">
                ·
              </span>
              <span className="m-session-row__model">{session.model}</span>
            </>
          ) : null}
        </span>
      </span>
      <span className="m-row__marks">
        {waitingForDesktop ? (
          <span className="m-row__state m-row__state--wait">
            <span className="m-dot m-dot--wait" aria-hidden="true" />
            待回答
          </span>
        ) : running ? (
          <span className="m-row__state m-row__state--live">
            <span className="m-dot m-dot--live" aria-hidden="true" />
            运行中
          </span>
        ) : showUnread ? (
          <>
            <span className="m-dot m-rowmark" aria-hidden="true" />
            <span className="m-sr-only">未读</span>
          </>
        ) : null}
      </span>
    </button>
  )
}
