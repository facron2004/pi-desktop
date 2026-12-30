/*
 * The app shell cache — an upgrade, never a requirement.
 *
 * A LAN page served over plain HTTP is not a secure context, so this worker is
 * only ever registered when the desktop is reached over HTTPS (or over
 * localhost while developing). On the usual `http://192.168.x.y:port/` origin
 * the page simply runs without it, and nothing about the app changes.
 *
 * It caches the shell and nothing else: the API is live state served by a
 * desktop process, and a stale answer, a stale transcript or a stale run state
 * served from a cache would be worse than no answer at all.
 */

const CACHE = 'pi-remote-v2'
const ASSETS_CACHE = 'pi-remote-assets-v2'
const MAX_ASSET_ENTRIES = 32
const VALID_CACHES = new Set([CACHE, ASSETS_CACHE])
const SHELL = ['/', '/manifest.webmanifest', '/favicon.svg', '/icons/icon-192.png']

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .catch(() => undefined)
      .then(() => self.skipWaiting())
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => !VALID_CACHES.has(key)).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  // Live state, transcripts and dialogs: never cached, never intercepted.
  if (url.pathname.startsWith('/api/')) return

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          // A refused page (remote access turned off, a rejected Host header) is
          // not the app shell: keeping it would show that error on the next
          // offline start.
          if (response.ok) {
            const copy = response.clone()
            const next = response.clone()
            const write = (cache) => cache.put('/', copy)
            event.waitUntil(
              caches
                .open(CACHE)
                .then((cache) => pruneAssets(cache, next).then(() => write(cache)))
                .catch(() => undefined)
            )
          }
          return response
        })
        .catch(async () => {
          const cached = await caches.match('/')
          if (cached) return cached
          throw new Error('offline')
        })
    )
    return
  }

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.open(ASSETS_CACHE).then((cache) =>
        cache.match(request).then((cached) => {
          if (cached) return cached
          return fetch(request).then((response) => {
            if (response.ok) {
              event.waitUntil(putAsset(request, response.clone()))
            }
            return response
          })
        })
      )
    )
    return
  }

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone()
          event.waitUntil(
            caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => undefined)
          )
        }
        return response
      })
      .catch(async () => {
        const cached = await caches.match(request)
        if (cached) return cached
        throw new Error('offline')
      })
  )
})

function assetRefs(html) {
  const matches = html.match(/\/assets\/[A-Za-z0-9._-]+/g)
  return matches ? [...new Set(matches)].sort().join(',') : ''
}

async function pruneAssets(shellCache, nextResponse) {
  try {
    const previous = await shellCache.match('/')
    if (!previous) return
    const [prevHtml, nextHtml] = await Promise.all([previous.text(), nextResponse.text()])
    const prevRefs = assetRefs(prevHtml)
    const nextRefs = assetRefs(nextHtml)
    if (prevRefs && nextRefs && prevRefs !== nextRefs) {
      await caches.delete(ASSETS_CACHE)
    }
  } catch {
    /* keep existing cache on parse error */
  }
}

async function putAsset(request, response) {
  try {
    const cache = await caches.open(ASSETS_CACHE)
    await cache.put(request, response)
    const keys = await cache.keys()
    if (keys.length > MAX_ASSET_ENTRIES) {
      await Promise.all(keys.slice(0, keys.length - MAX_ASSET_ENTRIES).map((key) => cache.delete(key)))
    }
  } catch {
    /* quota or disabled cache */
  }
}
