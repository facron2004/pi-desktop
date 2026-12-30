import { useEffect } from 'react'
import { HomeView } from './views/HomeView'
import { ProjectView } from './views/ProjectView'
import { PairView } from './views/PairView'
import { lazyView } from './lib/lazy-view'
import { ConnectionBanner } from './components/ConnectionBanner'
import { Toast } from './components/Toast'
import { DeviceSheet } from './components/DeviceSheet'
import { InstallSheet } from './components/InstallSheet'
import { ModelSheet } from './components/ModelSheet'
import { NewChatSheet } from './components/NewChatSheet'
import { SessionActionsSheet } from './components/SessionActionsSheet'
import { ThinkingSheet } from './components/ThinkingSheet'
import { captureInstallPrompt } from './lib/mobile'
import { useActivityPolling } from './lib/use-activity'
import { useAppViewportHeight } from './lib/viewport'
import { conversationKey, useAppStore } from './lib/store'

// The transcript's reading engine is its own chunk; see `lib/lazy-view.tsx`.
const ConversationView = lazyView<{ workspaceId: string; sessionId: string; conversationEpoch: number }>(() =>
  import('./views/ConversationView').then((module) => ({ default: module.ConversationView }))
)

/**
 * The shell: one route on screen, one sheet at a time, and the state that must
 * survive every view (connection, toast, install prompt).
 *
 * Routing is the URL, so a reload, a home-screen launch and the Android back
 * gesture all land where the reader left off. The shell owns the three global
 * concerns — the hash listener, the background-activity poll and the install
 * prompt — because a view may be unmounted at any moment and must not take them
 * with it.
 */
export function RemoteApp() {
  const token = useAppStore((state) => state.token)
  const route = useAppStore((state) => state.route)
  const connection = useAppStore((state) => state.connection)
  const sheet = useAppStore((state) => state.sheet)
  const boot = useAppStore((state) => state.boot)
  const setCanPromptInstall = useAppStore((state) => state.setCanPromptInstall)
  // Only the conversation on screen has an epoch to read; a selector returning
  // a number re-renders the shell only when the reader reloads it.
  const conversationEpoch = useAppStore((state) =>
    state.route.view === 'conversation'
      ? (state.conversations[conversationKey(state.route.workspaceId, state.route.sessionId)]
          ?.conversationEpoch ?? 0)
      : 0
  )

  useEffect(() => {
    void boot()
  }, [boot])

  useEffect(() => {
    if (!token) return
    const state = useAppStore.getState()
    if (!state.modelsLoaded && !state.modelsLoading) void state.loadModels()
  }, [token])

  useEffect(() => {
    const sync = () => useAppStore.getState().syncRouteFromLocation()
    window.addEventListener('hashchange', sync)
    window.addEventListener('popstate', sync)
    return () => {
      window.removeEventListener('hashchange', sync)
      window.removeEventListener('popstate', sync)
    }
  }, [])

  useEffect(() => captureInstallPrompt(setCanPromptInstall), [setCanPromptInstall])
  useActivityPolling(Boolean(token))
  useAppViewportHeight()

  // The network's own switch belongs to the app, not to a conversation.
  //
  // The only listeners used to live inside `useConversationStream`, so the home
  // screen kept saying "online" after Wi-Fi was lost and never recovered when it
  // came back — a reader had to open a conversation to learn the truth. One
  // pair here owns the phase for every view; the stream still keeps its own
  // pair, because waking a live socket is its business.
  useEffect(() => {
    const onOnline = (): void => {
      const state = useAppStore.getState()
      if (!state.token) return
      // The radio is back, but the desktop has not answered yet: claiming
      // "online" here would paint a working app over a server that may not be
      // there. The poll that follows is what earns the word.
      if (state.connection === 'offline') state.setConnection('reconnecting')
      void state.refreshActivity()
      if (!state.serverInfo) void state.loadStatus()
      if (!state.modelsLoaded && !state.modelsLoading) void state.loadModels()
    }
    const onOffline = (): void => {
      const state = useAppStore.getState()
      if (state.token) state.setConnection('offline')
    }
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [])

  const reconnecting = token !== '' && (connection === 'offline' || connection === 'reconnecting')
  const bannerAnnouncement = reconnecting
    ? connection === 'offline'
      ? '离线 · 下面显示的是上次读取的内容'
      : '连接已断开，正在重连…'
    : ''

  return (
    <div
      className="m-shell"
      data-app="remote"
      data-view={route.view}
      data-connection={connection}
      data-banner-open={reconnecting ? 'true' : undefined}
      data-sheet-open={sheet ? 'true' : undefined}
    >
      <div className="m-sr-only" role="status" aria-live="polite" aria-atomic="true">
        {bannerAnnouncement}
      </div>
      {!token ? <PairView /> : null}
      {token ? (
        <>
          {reconnecting ? <ConnectionBanner /> : null}
          {route.view === 'home' ? <HomeView /> : null}
          {route.view === 'project' ? <ProjectView workspaceId={route.workspaceId} /> : null}
          {route.view === 'conversation' ? (
            <ConversationView
              workspaceId={route.workspaceId}
              sessionId={route.sessionId}
              conversationEpoch={conversationEpoch}
            />
          ) : null}
        </>
      ) : null}

      <Toast />
      {sheet === 'device' ? <DeviceSheet /> : null}
      {sheet === 'install' ? <InstallSheet /> : null}
      {sheet === 'session-actions' ? <SessionActionsSheet /> : null}
      {sheet === 'new-chat' ? <NewChatSheet /> : null}
      {sheet === 'model' ? <ModelSheet /> : null}
      {sheet === 'thinking' ? <ThinkingSheet /> : null}
    </div>
  )
}
