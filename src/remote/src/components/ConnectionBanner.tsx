import { useAppStore } from '../lib/store'

/**
 * A lost connection is a state of the app, not an error dialog.
 *
 * It sits above the content in its own row and never blocks scrolling or the
 * composer's draft: the reader can keep reading what they already have, and a
 * tap retries immediately instead of waiting out the backoff.
 */
export function ConnectionBanner() {
  const connection = useAppStore((state) => state.connection)
  const route = useAppStore((state) => state.route)
  const offline = connection === 'offline'
  const retrying = useAppStore((state) => state.workspacesLoading)
  const refreshHome = useAppStore((state) => state.refreshHome)
  const reloadConversation = useAppStore((state) => state.reloadConversation)

  return (
    <div className="m-banner" data-banner="reconnect" data-connection={connection}>
      <span className="m-banner__dot" aria-hidden="true" />
      <span className="m-banner__text">
        {offline ? '离线 · 下面显示的是上次读取的内容' : '连接已断开，正在重连…'}
      </span>
      <button
        type="button"
        className="m-banner__action"
        disabled={retrying}
        aria-busy={retrying || undefined}
        onClick={() => {
          void refreshHome()
          if (route.view === 'conversation') {
            reloadConversation(route.workspaceId, route.sessionId)
          }
        }}
      >
        {retrying ? '重试中…' : '重试'}
      </button>
    </div>
  )
}
