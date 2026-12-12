import { useEffect } from 'react'
import { HomeView } from './views/HomeView'
import { ProjectView } from './views/ProjectView'
import { PairView } from './views/PairView'
import { lazyView } from './lib/lazy-view'
import { ConnectionBanner } from './components/ConnectionBanner'
import { Toast } from './components/Toast'
import { DeviceSheet } from './components/DeviceSheet'
import { InstallSheet } from './components/InstallSheet'
import { SessionActionsSheet } from './components/SessionActionsSheet'
import { captureInstallPrompt } from './lib/mobile'
import { useActivityPolling } from './lib/use-activity'
import { useAppStore } from './lib/store'

// The transcript's reading engine is its own chunk; see `lib/lazy-view.tsx`.
const ConversationView = lazyView<{ workspaceId: string; sessionId: string }>(() =>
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

  useEffect(() => {
    void boot()
  }, [boot])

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

  const reconnecting = token !== '' && (connection === 'offline' || connection === 'reconnecting')

  return (
    <div className="m-shell" data-app="remote" data-view={route.view} data-connection={connection}>
      {!token ? <PairView /> : null}
      {token ? (
        <>
          {reconnecting ? <ConnectionBanner /> : null}
          {route.view === 'home' ? <HomeView /> : null}
          {route.view === 'project' ? <ProjectView workspaceId={route.workspaceId} /> : null}
          {route.view === 'conversation' ? (
            <ConversationView workspaceId={route.workspaceId} sessionId={route.sessionId} />
          ) : null}
        </>
      ) : null}

      <Toast />
      {sheet === 'device' ? <DeviceSheet /> : null}
      {sheet === 'install' ? <InstallSheet /> : null}
      {sheet === 'session-actions' ? <SessionActionsSheet /> : null}
    </div>
  )
}
