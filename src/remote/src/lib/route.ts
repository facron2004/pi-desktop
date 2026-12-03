/**
 * The phone's address is its navigation state.
 *
 * A mobile app has to survive a reload, a home-screen launch and the Android
 * back gesture, and all three of those are the URL. The routes are deliberately
 * tiny and flat so a link can be pasted into the desktop's pairing QR and the
 * phone can restore it after being killed by the OS.
 */
export type Route =
  | { view: 'pair'; secret: string }
  | { view: 'home' }
  | { view: 'project'; workspaceId: string }
  | { view: 'conversation'; workspaceId: string; sessionId: string }

export const HOME_ROUTE: Route = { view: 'home' }

const PAIR_PREFIX = 'pair='

/** Parse `location.hash` without trusting it: anything unreadable is home. */
export function parseRoute(hash: string): Route {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash
  if (!raw) return HOME_ROUTE
  if (raw.startsWith(PAIR_PREFIX)) {
    const secret = decode(raw.slice(PAIR_PREFIX.length))
    return secret ? { view: 'pair', secret } : HOME_ROUTE
  }
  if (!raw.startsWith('/')) return HOME_ROUTE
  const segments = raw.slice(1).split('/').filter(Boolean).map(decode)
  if (segments.length === 0) return HOME_ROUTE
  if (segments[0] === 'p' && segments[1]) {
    if (segments[2] === 's' && segments[3]) {
      return { view: 'conversation', workspaceId: segments[1], sessionId: segments[3] }
    }
    return { view: 'project', workspaceId: segments[1] }
  }
  return HOME_ROUTE
}

export function formatRoute(route: Route): string {
  if (route.view === 'pair') return `#${PAIR_PREFIX}${encodeURIComponent(route.secret)}`
  if (route.view === 'project') return `#/p/${encodeURIComponent(route.workspaceId)}`
  if (route.view === 'conversation') {
    return `#/p/${encodeURIComponent(route.workspaceId)}/s/${encodeURIComponent(route.sessionId)}`
  }
  return '#/'
}

/** The route a back gesture lands on, or null when the platform owns it. */
export function parentRoute(route: Route): Route | null {
  if (route.view === 'conversation') return { view: 'project', workspaceId: route.workspaceId }
  if (route.view === 'project') return HOME_ROUTE
  return null
}

export function routeEquals(left: Route, right: Route): boolean {
  return formatRoute(left) === formatRoute(right)
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return ''
  }
}
