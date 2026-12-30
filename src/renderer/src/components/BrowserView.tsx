import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  ExternalLink,
  Globe,
  RotateCw,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import type { BrowserActivity } from '@shared/types'
import { useAppStore } from '../store/useAppStore'
import { useT } from '../lib/i18n'
import {
  agentActionChip,
  agentRingPlacement,
  BROWSER_AGENT_FLASH_MS,
  BROWSER_AGENT_TAIL_MS
} from '../lib/browser-agent'
import '../styles/browser-and-images.css'

/**
 * A browser in the inspector.
 *
 * The project's pages are often the thing being built, and a reader that has to
 * leave the app to look at `localhost:3000` loses the conversation. This is a
 * `<webview>`: a page of its own, sandboxed, with no preload and no bridge to
 * the app, so a page that is looked at can never reach the app's runtime.
 *
 * The history buttons follow the view's own events rather than a local guess —
 * a page can navigate itself. The mouse's back and forward keys are not clicks
 * the page owns; the main process walks this view's history for them.
 *
 * It is also the page the agent works in, so it answers for that work: the pane
 * breathes while the agent is driving it and each action flashes a ring where
 * it landed. Both marks come from `browser:activity`, which the main process
 * sends after every action; a page changing under the reader's eyes with no
 * sign of who changed it reads as the app moving on its own.
 */

interface WebviewElement extends HTMLElement {
  loadURL(url: string): Promise<void>
  reload(): void
  stop(): void
  goBack(): void
  goForward(): void
  canGoBack(): boolean
  canGoForward(): boolean
  getURL(): string
  setZoomFactor(factor: number): void
  getZoomFactor(): number
}

export const BROWSER_ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const
const BROWSER_ZOOM_MIN = BROWSER_ZOOM_STEPS[0]
const BROWSER_ZOOM_MAX = BROWSER_ZOOM_STEPS[BROWSER_ZOOM_STEPS.length - 1]

/** Common source/config/media filename extensions that should search instead of DNS-fail when typed bare. */
const NON_TLD_FILE_EXTENSIONS = new Set([
  'json', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'css', 'scss', 'less',
  'html', 'htm', 'md', 'markdown', 'txt', 'yml', 'yaml', 'toml', 'xml',
  'csv', 'log', 'lock', 'env', 'ini', 'cfg', 'conf', 'bak', 'tmp', 'sql',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'pdf', 'zip',
  'tar', 'gz', 'exe', 'dll', 'dmg', 'cpp', 'hpp', 'java', 'kt', 'swift', 'gradle'
])

/**
 * Resolve what the reader typed in the browser address bar into an HTTP(S) URL
 * or a web search query:
 * - explicit `http://` / `https://` stays verbatim
 * - bounded `localhost` / `127.0.0.1` / `[::1]` and valid IPv4 addresses default to `http://`
 * - hostnames with a real alphabetic/punycode TLD (plus optional `:port`, `/path`, `?query`, `#hash`)
 *   default to `https://`, while bare dotted filenames (`package.json`, `index.ts`) and version
 *   strings (`v0.11.29`) fall back to search.
 */
export function resolveBrowserInput(raw: string): string {
  const value = raw.trim()
  if (!value) return ''
  if (/^https?:\/\//i.test(value)) return value
  if (/\s/.test(value)) {
    return `https://www.google.com/search?q=${encodeURIComponent(value)}`
  }

  // Localhost / loopback with strict host boundary so `localhost-app.com` stays https.
  if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:[/?#].*)?$/i.test(value)) {
    return `http://${value}`
  }

  // Bare IPv4 addresses (e.g. `192.168.1.5:3000`, `0.0.0.0:8000`, `192.168.1.1`).
  const ipv4Match = value.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::(\d{1,5}))?(?:[/?#].*)?$/)
  if (ipv4Match) {
    const octets = [ipv4Match[1], ipv4Match[2], ipv4Match[3], ipv4Match[4]].map(Number)
    const port = ipv4Match[5] ? Number(ipv4Match[5]) : null
    if (octets.every((n) => n >= 0 && n <= 255) && (port === null || (port >= 1 && port <= 65535))) {
      return `http://${value}`
    }
  }

  // Domain with real alphabetic or punycode TLD, optional `:port`, and optional path/query/hash.
  const hostMatch = value.match(/^([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::(\d{1,5}))?([/?#].*)?$/i)
  if (hostMatch) {
    const host = hostMatch[1]
    const port = hostMatch[2] ? Number(hostMatch[2]) : null
    const tail = hostMatch[3] ?? ''
    const labels = host.split('.')
    const tld = labels[labels.length - 1].toLowerCase()
    const validPort = port === null || (port >= 1 && port <= 65535)
    const validTld = /^[a-z]{2,}$/.test(tld) || /^xn--[a-z0-9-]{2,}$/.test(tld)
    const looksLikeBareFilename =
      labels.length === 2 && port === null && !tail && NON_TLD_FILE_EXTENSIONS.has(tld)
    if (validPort && validTld && !looksLikeBareFilename) {
      return `https://${value}`
    }
  }

  return `https://www.google.com/search?q=${encodeURIComponent(value)}`
}

export function stepBrowserZoomFactor(current: number, direction: 1 | -1): number {
  if (direction > 0) {
    const next = BROWSER_ZOOM_STEPS.find((step) => step > current + 0.001)
    return next ?? BROWSER_ZOOM_MAX
  }
  for (let i = BROWSER_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (BROWSER_ZOOM_STEPS[i] < current - 0.001) return BROWSER_ZOOM_STEPS[i]
  }
  return BROWSER_ZOOM_MIN
}

/** A URL the app shell asked this page to load, with a counter so the same
 *  address requested twice still counts as two requests. */
export interface BrowserRequest {
  url: string
  seq: number
}

export function BrowserView({ request }: { request?: BrowserRequest | null } = {}) {
  const t = useT()
  const viewRef = useRef<WebviewElement | null>(null)
  const addressInputRef = useRef<HTMLInputElement | null>(null)
  const copyTimerRef = useRef<number | null>(null)
  const [address, setAddress] = useState(request?.url ?? '')
  // Defer mounting `<webview>` until an explicit request or address submission
  // arrives so opening an empty Browser tab shows the hint instead of hanging
  // on a hardcoded external homepage.
  const [activeSrc, setActiveSrc] = useState(request?.url ?? '')
  const [mountSeq, setMountSeq] = useState(0)
  const [loaded, setLoaded] = useState('')
  const [canBack, setCanBack] = useState(false)
  const [canForward, setCanForward] = useState(false)
  const [loading, setLoading] = useState(false)
  const [zoomFactor, setZoomFactor] = useState(1)
  const zoomFactorRef = useRef(1)
  const [copiedUrl, setCopiedUrl] = useState(false)
  // A failure carries what the reader needs to judge it: the page and the reason.
  const [failure, setFailure] = useState<{ url: string; reason: string } | null>(null)
  // The agent's presence. Two clocks, because a ring is one action's flash and
  // the light is the whole visit: `agentAction` is the ring's action and
  // `agentLit` is whether the pane is still breathing.
  const [agentAction, setAgentAction] = useState<BrowserActivity | null>(null)
  const [agentLit, setAgentLit] = useState(false)
  const flashTimerRef = useRef<number | null>(null)
  const glowTimerRef = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    },
    []
  )

  // A link the reader opened inside the app lands here. The address box shows
  // it at once, and the view is remounted on `seq` so a repeated request for
  // the same page still performs a navigation instead of looking ignored.
  const requestedUrl = request?.url ?? ''
  useEffect(() => {
    if (!requestedUrl) return
    setAddress(requestedUrl)
    setActiveSrc(requestedUrl)
    setLoaded('')
    setCanBack(false)
    setCanForward(false)
    setLoading(true)
    setFailure(null)
  }, [requestedUrl, request?.seq])

  const syncNavigation = useCallback((view: WebviewElement) => {
    try {
      setCanBack(view.canGoBack())
      setCanForward(view.canGoForward())
    } catch {
      /* the view can be gone while an event is still queued */
    }
  }, [])

  const applyZoomFactor = useCallback((factor: number) => {
    const clamped = Math.max(BROWSER_ZOOM_MIN, Math.min(BROWSER_ZOOM_MAX, factor))
    zoomFactorRef.current = clamped
    setZoomFactor(clamped)
    try {
      viewRef.current?.setZoomFactor(clamped)
    } catch {
      /* webview may not be ready yet; dom-ready re-applies zoomFactorRef */
    }
  }, [])

  const stepZoom = useCallback(
    (direction: 1 | -1) => {
      applyZoomFactor(stepBrowserZoomFactor(zoomFactorRef.current, direction))
    },
    [applyZoomFactor]
  )

  const requestSeq = (request?.seq ?? 0) + mountSeq
  useEffect(() => {
    const view = viewRef.current
    if (!view) return

    const onDomReady = () => {
      try {
        // The webview's own methods exist once its guest page is attached.
        syncNavigation(view)
        if (zoomFactorRef.current !== 1) view.setZoomFactor(zoomFactorRef.current)
      } catch {
        /* ignore */
      }
    }
    const onStart = () => {
      setLoading(true)
      setFailure(null)
    }
    const onStop = () => {
      setLoading(false)
      const url = view.getURL?.() ?? ''
      setLoaded(url)
      setAddress((current) => (current ? current : url))
      syncNavigation(view)
    }
    const onNavigated = (event: Event) => {
      const url = (event as unknown as { url?: string }).url ?? view.getURL?.() ?? ''
      setLoaded(url)
      setAddress(url)
      syncNavigation(view)
    }
    const onFail = (event: Event) => {
      const detail = event as unknown as {
        errorCode?: number
        errorDescription?: string
        isMainFrame?: boolean
        validatedURL?: string
      }
      // A failed subframe (an ad, an embedded player) is not the page failing,
      // and -3 is a navigation another one replaced: neither is news.
      if (detail.isMainFrame === false) return
      if (detail.errorCode === -3) return
      setLoading(false)
      setFailure({
        url: detail.validatedURL || view.getURL?.() || '',
        reason: (detail.errorDescription || '').replace(/^ERR_/, '')
      })
    }

    view.addEventListener('dom-ready', onDomReady)
    view.addEventListener('did-start-loading', onStart)
    view.addEventListener('did-stop-loading', onStop)
    view.addEventListener('did-navigate', onNavigated)
    view.addEventListener('did-navigate-in-page', onNavigated)
    view.addEventListener('did-fail-load', onFail as EventListener)
    return () => {
      view.removeEventListener('dom-ready', onDomReady)
      view.removeEventListener('did-start-loading', onStart)
      view.removeEventListener('did-stop-loading', onStop)
      view.removeEventListener('did-navigate', onNavigated)
      view.removeEventListener('did-navigate-in-page', onNavigated)
      view.removeEventListener('did-fail-load', onFail as EventListener)
    }
  }, [syncNavigation, requestSeq])

  const navSeqRef = useRef(0)

  const loadAddress = useCallback((url: string) => {
    const seq = ++navSeqRef.current
    setFailure(null)
    setAddress(url)
    setLoading(true)
    const view = viewRef.current
    if (!view) {
      setLoaded('')
      setCanBack(false)
      setCanForward(false)
      setActiveSrc(url)
      setMountSeq((mountSeq) => mountSeq + 1)
      return
    }
    void view.loadURL(url).catch((error: unknown) => {
      const errno = (error as { errno?: number } | null)?.errno
      if (errno === -3) return
      if (navSeqRef.current !== seq) return
      setLoading(false)
      // The event carries Chromium's reason; keep it when it already arrived.
      setFailure((current) => current ?? { url, reason: '' })
    })
  }, [])

  const navigate = (event: React.FormEvent) => {
    event.preventDefault()
    const url = resolveBrowserInput(address)
    if (!url) return
    loadAddress(url)
  }

  const retryLoad = useCallback(() => {
    const targetUrl = failure?.url
    setFailure(null)
    if (targetUrl && /^https?:\/\//i.test(targetUrl)) {
      loadAddress(targetUrl)
      return
    }
    viewRef.current?.reload()
  }, [failure?.url, loadAddress])

  const reloadOrStop = useCallback(() => {
    const view = viewRef.current
    if (!view) return
    if (loading) {
      view.stop()
      setLoading(false)
      return
    }
    if (failure?.url) {
      retryLoad()
      return
    }
    view.reload()
  }, [failure?.url, loading, retryLoad])

  const externalUrl = /^https?:\/\//i.test(loaded)
    ? loaded
    : /^https?:\/\//i.test(failure?.url ?? '')
      ? (failure?.url ?? '')
      : ''

  const copyCurrentUrl = useCallback(() => {
    if (!externalUrl) return
    navigator.clipboard.writeText(externalUrl).then(
      () => {
        setCopiedUrl(true)
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null
          setCopiedUrl(false)
        }, 1500)
        useAppStore.getState().showToast(t('URL copied'))
      },
      () => {
        useAppStore.getState().showToast(t('Could not copy the address'), 'error')
      }
    )
  }, [externalUrl, t])

  // Forwarded shortcuts from the focused `<webview>` guest (main process `before-input-event`).
  useEffect(() => {
    const offShortcut = window.pi?.browser?.onShortcut?.((action) => {
      if (action === 'focus-address') {
        addressInputRef.current?.focus()
        addressInputRef.current?.select()
        return
      }
      if (action === 'reload') {
        if (failure?.url) retryLoad()
        else viewRef.current?.reload()
        return
      }
      if (action === 'zoom-in') {
        stepZoom(1)
        return
      }
      if (action === 'zoom-out') {
        stepZoom(-1)
        return
      }
      if (action === 'zoom-reset') {
        applyZoomFactor(1)
      }
    })
    return () => offShortcut?.()
  }, [applyZoomFactor, failure?.url, retryLoad, stepZoom])

  // The agent working in this page. Only the in-app target belongs here: Chrome
  // and Edge are windows of their own, and lighting this pane for them would
  // point at a page nothing touched.
  useEffect(() => {
    const off = window.pi?.browser?.onActivity?.((activity) => {
      if (activity.browser !== 'in-app') return
      setAgentLit(true)
      // An action with no target (a reload, a key to nothing focused) clears the
      // ring instead of leaving the last one standing over a page that changed.
      setAgentAction(activity.target ? activity : null)
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current)
      flashTimerRef.current = window.setTimeout(() => {
        flashTimerRef.current = null
        setAgentAction(null)
      }, BROWSER_AGENT_FLASH_MS)
      if (glowTimerRef.current !== null) window.clearTimeout(glowTimerRef.current)
      glowTimerRef.current = window.setTimeout(() => {
        glowTimerRef.current = null
        setAgentLit(false)
      }, BROWSER_AGENT_TAIL_MS)
    })
    return () => {
      off?.()
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current)
      if (glowTimerRef.current !== null) window.clearTimeout(glowTimerRef.current)
      flashTimerRef.current = null
      glowTimerRef.current = null
    }
  }, [])

  const ring = agentAction?.target ? agentRingPlacement(agentAction.target, zoomFactor) : null
  const ringChip = agentAction ? agentActionChip(agentAction.action) : null

  return (
    <div
      className={agentLit ? 'browser-pane browser-pane--agent' : 'browser-pane'}
      onKeyDown={(event) => {
        const isMac = useAppStore.getState().info?.platform === 'darwin'
        const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
        if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === 'F5') {
          if (!activeSrc) return
          event.preventDefault()
          if (failure?.url) retryLoad()
          else viewRef.current?.reload()
          return
        }
        if (!mod || event.altKey) return
        const key = event.key.toLowerCase()
        if (!event.shiftKey && key === 'l') {
          event.preventDefault()
          addressInputRef.current?.focus()
          addressInputRef.current?.select()
          return
        }
        if (!event.shiftKey && key === 'r') {
          if (!activeSrc) return
          event.preventDefault()
          if (failure?.url) retryLoad()
          else viewRef.current?.reload()
          return
        }
        if (key === '=' || key === '+') {
          if (!activeSrc) return
          event.preventDefault()
          stepZoom(1)
          return
        }
        if (key === '-' || key === '_') {
          if (!activeSrc) return
          event.preventDefault()
          stepZoom(-1)
          return
        }
        if (!event.shiftKey && key === '0') {
          if (!activeSrc) return
          event.preventDefault()
          applyZoomFactor(1)
        }
      }}
    >
      <form className="browser-bar" onSubmit={navigate}>
        <button
          type="button"
          className="icon-btn"
          aria-label={t('Back')}
          title={t('Back')}
          disabled={!canBack}
          onClick={() => viewRef.current?.goBack()}
        >
          <ArrowLeft size={13} />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={t('Forward')}
          title={t('Forward')}
          disabled={!canForward}
          onClick={() => viewRef.current?.goForward()}
        >
          <ArrowRight size={13} />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={t(loading ? 'Stop loading' : 'Reload')}
          title={t(loading ? 'Stop loading' : 'Reload')}
          disabled={!activeSrc && !loading}
          onClick={reloadOrStop}
        >
          {loading ? <X size={13} /> : <RotateCw size={13} />}
        </button>
        <div className="browser-bar__address">
          <Globe size={12} />
          <input
            ref={addressInputRef}
            value={address}
            placeholder={t('Search or enter an address')}
            aria-label={t('Search or enter an address')}
            spellCheck={false}
            onChange={(event) => setAddress(event.target.value)}
            onFocus={(event) => event.currentTarget.select()}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
              if (event.key !== 'Escape') return
              event.preventDefault()
              event.stopPropagation()
              setAddress(loaded)
              event.currentTarget.blur()
            }}
          />
        </div>
        <div className="browser-bar__actions">
          <button
            type="button"
            className="icon-btn"
            aria-label={t('Zoom out')}
            title={t('Zoom out')}
            disabled={!activeSrc || zoomFactor <= BROWSER_ZOOM_MIN}
            onClick={() => stepZoom(-1)}
          >
            <ZoomOut size={13} />
          </button>
          <button
            type="button"
            className="browser-bar__zoom"
            aria-label={t('Reset zoom')}
            title={t('Reset zoom')}
            disabled={!activeSrc || zoomFactor === 1}
            onClick={() => applyZoomFactor(1)}
          >
            {Math.round(zoomFactor * 100)}%
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={t('Zoom in')}
            title={t('Zoom in')}
            disabled={!activeSrc || zoomFactor >= BROWSER_ZOOM_MAX}
            onClick={() => stepZoom(1)}
          >
            <ZoomIn size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={t('Copy URL')}
            title={t('Copy URL')}
            disabled={!externalUrl}
            onClick={copyCurrentUrl}
          >
            {copiedUrl ? <Check size={13} /> : <Copy size={13} />}
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={t('Open in the system browser')}
            title={t('Open in the system browser')}
            disabled={!externalUrl}
            onClick={() => {
              if (externalUrl) void window.pi.shell.openExternal(externalUrl)
            }}
          >
            <ExternalLink size={13} />
          </button>
        </div>
      </form>

      <div className="browser-pane__view">
        {activeSrc ? (
          <webview
            key={`browser-${requestSeq}`}
            ref={viewRef as never}
            src={activeSrc}
            partition="persist:browser"
          />
        ) : null}
        {ring ? (
          <div
            key={agentAction?.at}
            className="browser-pane__agent-ring"
            data-chip={ring.chip}
            aria-hidden="true"
            style={{ left: ring.left, top: ring.top, width: ring.width, height: ring.height }}
          >
            {ringChip ? <span className="browser-pane__agent-chip">{t(ringChip)}</span> : null}
          </div>
        ) : null}
      </div>

      {failure ? (
        <div className="browser-pane__note" role="status">
          <span className="browser-pane__note-title">{t('That page did not load')}</span>
          {failure.reason ? (
            <span className="browser-pane__note-reason">{failure.reason}</span>
          ) : null}
          {failure.url ? (
            <span className="browser-pane__note-url" title={failure.url}>
              {failure.url}
            </span>
          ) : null}
          <button
            type="button"
            className="btn btn--sm"
            onClick={retryLoad}
          >
            {t('Try again')}
          </button>
        </div>
      ) : null}
      {!loaded && !failure ? (
        loading ? (
          <div className="browser-pane__hint browser-pane__hint--loading" role="status">
            <span className="spinner" aria-hidden="true" />
            <span>{t('Loading…')}</span>
          </div>
        ) : (
          <div className="browser-pane__hint" role="status">
            <Globe size={18} />
            <span>{t('Type an address above to open a page.')}</span>
          </div>
        )
      ) : null}
    </div>
  )
}
