import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject
} from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Download,
  Loader2,
  Maximize2,
  Minimize2,
  Scan,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import { useDialogFocus } from '../hooks/useDialogFocus'
import { useT } from '../lib/i18n'
import {
  detectMermaidDiagramType,
  formatMermaidError,
  normalizeMermaidSource,
  prepareMermaidSvgForDownload,
  readMermaidSvgSize,
  type MermaidSvgSize
} from '../lib/mermaid'
import { readMermaidPalette, renderMermaid } from '../lib/mermaid-renderer'
import { useIsDark } from '../lib/theme'
import { useAppStore } from '../store/useAppStore'
import '../styles/mermaid.css'

interface RenderedDiagram {
  svg: string
  code: string
  isDark: boolean
  themeRevision: number
  size: MermaidSvgSize | null
}

export interface MermaidDiagramProps {
  /** The fence body, without the ```mermaid fence lines. */
  code: string
  /** True while the surrounding Markdown is still growing. */
  streaming?: boolean
}

const MIN_SCALE = 0.2
const MAX_SCALE = 4
const ZOOM_STEP = 1.2
/** Keep in sync with the viewport's `--sp-4` horizontal padding. */
const VIEWPORT_PADDING = 24
const STREAMING_RENDER_DELAY = 300
const MERMAID_CACHE_LIMIT = 48

const mermaidCache = new Map<string, RenderedDiagram>()

function mermaidCacheKey(code: string, isDark: boolean, themeRevision: number): string {
  return `${isDark ? 1 : 0}:${themeRevision}\u0000${code}`
}

function readMermaidCache(code: string, isDark: boolean, themeRevision: number): RenderedDiagram | null {
  if (!code) return null
  const key = mermaidCacheKey(code, isDark, themeRevision)
  const hit = mermaidCache.get(key)
  if (!hit) return null
  mermaidCache.delete(key)
  mermaidCache.set(key, hit)
  return hit
}

function writeMermaidCache(diagram: RenderedDiagram): void {
  const key = mermaidCacheKey(diagram.code, diagram.isDark, diagram.themeRevision)
  mermaidCache.delete(key)
  mermaidCache.set(key, diagram)
  while (mermaidCache.size > MERMAID_CACHE_LIMIT) {
    const oldest = mermaidCache.keys().next().value
    if (oldest === undefined) break
    mermaidCache.delete(oldest)
  }
}

let sharedThemeRevision = 0
const themeListeners = new Set<() => void>()
let sharedThemeObserver: MutationObserver | null = null
let sharedThemeFrame = 0

function subscribeThemeRevision(listener: () => void): () => void {
  themeListeners.add(listener)
  if (!sharedThemeObserver && typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    sharedThemeObserver = new MutationObserver(() => {
      if (sharedThemeFrame) return
      sharedThemeFrame = requestAnimationFrame(() => {
        sharedThemeFrame = 0
        sharedThemeRevision += 1
        for (const fn of themeListeners) fn()
      })
    })
    sharedThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-tone', 'style']
    })
  }
  return () => {
    themeListeners.delete(listener)
    if (themeListeners.size === 0) {
      sharedThemeObserver?.disconnect()
      sharedThemeObserver = null
      if (sharedThemeFrame) {
        cancelAnimationFrame(sharedThemeFrame)
        sharedThemeFrame = 0
      }
    }
  }
}

function readThemeRevision(): number {
  return sharedThemeRevision
}

function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value))
}

interface DiagramZoom {
  scale: number
  percent: number
  /** True while the current scale is the automatic fit-to-width scale. */
  atFit: boolean
  dragging: boolean
  pannable: boolean
  canZoomIn: boolean
  canZoomOut: boolean
  fit: () => void
  zoomIn: () => void
  zoomOut: () => void
  reset: () => void
  viewportProps: {
    onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void
    onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void
    onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void
    onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => void
  }
}

/**
 * Fit-to-width plus a manual zoom/pan layer.
 *
 * 100% means Mermaid's natural pixel size. Fit-to-width never upscales a small
 * diagram — a 180px mind map at 400% is noise, not information — and a resize
 * keeps the diagram fitted until the reader zooms by hand.
 */
function useDiagramZoom(
  viewportRef: RefObject<HTMLDivElement | null>,
  size: MermaidSvgSize | null
): DiagramZoom {
  const [scale, setScale] = useState(1)
  const scaleRef = useRef(1)
  const autoFitRef = useRef(true)
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<{
    pointerId: number
    x: number
    y: number
    left: number
    top: number
  } | null>(null)

  const applyScale = useCallback((next: number) => {
    const clamped = clampScale(next)
    scaleRef.current = clamped
    setScale(clamped)
  }, [])

  const [pannable, setPannable] = useState(false)
  const [fitScale, setFitScale] = useState(1)

  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    const update = () => {
      setPannable(
        viewport.scrollWidth > viewport.clientWidth + 1 ||
          viewport.scrollHeight > viewport.clientHeight + 1
      )
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [scale, size, viewportRef])

  const computeFit = useCallback(() => {
    const viewport = viewportRef.current
    if (!viewport || !size) return 1
    // Measure the real padding instead of assuming a spacing token: the
    // viewport scrolls, and an 8px overshoot there is a permanent scrollbar
    // under a diagram that otherwise fits.
    const styles = getComputedStyle(viewport)
    const padding = Number.parseFloat(styles.paddingLeft) + Number.parseFloat(styles.paddingRight)
    const available = viewport.clientWidth - (Number.isFinite(padding) ? padding : VIEWPORT_PADDING)
    if (available <= 0 || size.width <= 0) return 1
    return clampScale(Math.min(1, available / size.width))
  }, [size, viewportRef])

  useLayoutEffect(() => {
    const nextFit = computeFit()
    setFitScale(nextFit)
    if (autoFitRef.current) applyScale(nextFit)
  }, [computeFit, applyScale])

  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      const nextFit = computeFit()
      setFitScale(nextFit)
      if (!autoFitRef.current) return
      applyScale(nextFit)
    })
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [applyScale, computeFit, viewportRef])

  const fit = useCallback(() => {
    autoFitRef.current = true
    const nextFit = computeFit()
    setFitScale(nextFit)
    applyScale(nextFit)
    const viewport = viewportRef.current
    if (viewport) {
      viewport.scrollLeft = 0
      viewport.scrollTop = 0
    }
  }, [applyScale, computeFit, viewportRef])

  /** Zoom around the pointer (or the viewport centre), keeping that point still. */
  const zoomAt = useCallback(
    (factor: number, clientX?: number, clientY?: number) => {
      const viewport = viewportRef.current
      const previous = scaleRef.current
      const next = clampScale(previous * factor)
      if (!viewport || Math.abs(next - previous) < 0.0001) {
        applyScale(next)
        return
      }
      const rect = viewport.getBoundingClientRect()
      const x = clientX === undefined ? rect.width / 2 : clientX - rect.left
      const y = clientY === undefined ? rect.height / 2 : clientY - rect.top
      const contentX = (viewport.scrollLeft + x) / previous
      const contentY = (viewport.scrollTop + y) / previous
      autoFitRef.current = false
      applyScale(next)
      requestAnimationFrame(() => {
        viewport.scrollLeft = contentX * next - x
        viewport.scrollTop = contentY * next - y
      })
    },
    [applyScale, viewportRef]
  )

  const zoomIn = useCallback(() => zoomAt(ZOOM_STEP), [zoomAt])
  const zoomOut = useCallback(() => zoomAt(1 / ZOOM_STEP), [zoomAt])

  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    const onWheel = (event: WheelEvent) => {
      // Plain wheel scrolls the container; only the documented Ctrl/Cmd chord
      // zooms, so a reader scrolling the conversation is never surprised.
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      zoomAt(Math.exp(-event.deltaY * 0.0015), event.clientX, event.clientY)
    }
    viewport.addEventListener('wheel', onWheel, { passive: false })
    return () => viewport.removeEventListener('wheel', onWheel)
  }, [viewportRef, zoomAt])

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      const viewport = viewportRef.current
      if (!viewport) return
      const canPan =
        viewport.scrollWidth > viewport.clientWidth + 1 ||
        viewport.scrollHeight > viewport.clientHeight + 1
      if (!canPan) return
      dragRef.current = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        left: viewport.scrollLeft,
        top: viewport.scrollTop
      }
      viewport.setPointerCapture(event.pointerId)
      setDragging(true)
    },
    [viewportRef]
  )

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      const viewport = viewportRef.current
      if (!drag || !viewport || drag.pointerId !== event.pointerId) return
      viewport.scrollLeft = drag.left - (event.clientX - drag.x)
      viewport.scrollTop = drag.top - (event.clientY - drag.y)
    },
    [viewportRef]
  )

  const onPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      if (!drag || drag.pointerId !== event.pointerId) return
      dragRef.current = null
      const viewport = viewportRef.current
      if (viewport?.hasPointerCapture(event.pointerId)) viewport.releasePointerCapture(event.pointerId)
      setDragging(false)
    },
    [viewportRef]
  )

  const reset = useCallback(() => fit(), [fit])

  return {
    scale,
    percent: Math.round(scale * 100),
    atFit: Math.abs(scale - fitScale) < 0.005,
    dragging,
    pannable,
    canZoomIn: scale < MAX_SCALE - 0.001,
    canZoomOut: scale > MIN_SCALE + 0.001,
    fit,
    zoomIn,
    zoomOut,
    reset,
    viewportProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: onPointerUp
    }
  }
}

interface DiagramToolbarProps {
  label: string
  busy: boolean
  zoom: DiagramZoom
  showSource: boolean
  fullscreen: boolean
  canZoom: boolean
  canExport: boolean
  copied: boolean
  onToggleSource: () => void
  onToggleFullscreen: () => void
  onCloseFullscreen?: () => void
  onCopy: () => void
  onDownload: () => void
}

function DiagramToolbar({
  label,
  busy,
  zoom,
  showSource,
  fullscreen,
  canZoom,
  canExport,
  copied,
  onToggleSource,
  onToggleFullscreen,
  onCloseFullscreen,
  onCopy,
  onDownload
}: DiagramToolbarProps) {
  const t = useT()
  const [focusedIndex, setFocusedIndex] = useState(0)
  const disabledFlags = [
    !canZoom || !zoom.canZoomOut,
    !canZoom || !zoom.canZoomIn,
    !canZoom,
    !canExport && !fullscreen,
    false,
    false,
    !canExport
  ]
  const tabStopIndex = !disabledFlags[focusedIndex]
    ? focusedIndex
    : Math.max(0, disabledFlags.findIndex((disabled) => !disabled))

  const handleToolbarKeyDown = (event: ReactKeyboardEvent<HTMLSpanElement>) => {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
    )
    if (buttons.length === 0) return
    event.preventDefault()
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
    let nextButton: HTMLButtonElement | undefined
    if (event.key === 'Home') nextButton = buttons[0]
    else if (event.key === 'End') nextButton = buttons[buttons.length - 1]
    else if (event.key === 'ArrowRight') nextButton = buttons[(index + 1) % buttons.length]
    else nextButton = buttons[(index - 1 + buttons.length) % buttons.length]
    nextButton?.focus()
  }

  return (
    <div className="mermaid-diagram__bar" data-busy={busy ? 'true' : undefined}>
      <span className="mermaid-diagram__label" title={label}>
        {busy ? <Loader2 size={11} className="spin" aria-hidden="true" /> : null}
        <span className="mermaid-diagram__type">{label}</span>
      </span>
      <span
        className="mermaid-diagram__tools"
        role="toolbar"
        aria-label={label}
        onKeyDown={handleToolbarKeyDown}
      >
        <button
          type="button"
          className="mermaid-diagram__tool"
          tabIndex={tabStopIndex === 0 ? 0 : -1}
          onFocus={() => setFocusedIndex(0)}
          onClick={zoom.zoomOut}
          disabled={!canZoom || !zoom.canZoomOut}
          title={t('Zoom out')}
          aria-label={t('Zoom out')}
        >
          <ZoomOut size={13} aria-hidden="true" />
        </button>
        <span className="mermaid-diagram__zoom" aria-live="polite">
          {zoom.percent}%
        </span>
        <button
          type="button"
          className="mermaid-diagram__tool"
          tabIndex={tabStopIndex === 1 ? 0 : -1}
          onFocus={() => setFocusedIndex(1)}
          onClick={zoom.zoomIn}
          disabled={!canZoom || !zoom.canZoomIn}
          title={t('Zoom in')}
          aria-label={t('Zoom in')}
        >
          <ZoomIn size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="mermaid-diagram__tool"
          tabIndex={tabStopIndex === 2 ? 0 : -1}
          onFocus={() => setFocusedIndex(2)}
          onClick={zoom.fit}
          disabled={!canZoom}
          title={t('Fit diagram to width')}
          aria-label={t('Fit diagram to width')}
        >
          <Scan size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="mermaid-diagram__tool"
          tabIndex={tabStopIndex === 3 ? 0 : -1}
          onFocus={() => setFocusedIndex(3)}
          onClick={onToggleFullscreen}
          disabled={!canExport && !fullscreen}
          title={fullscreen ? t('Exit fullscreen') : t('Enter fullscreen')}
          aria-label={fullscreen ? t('Exit fullscreen') : t('Enter fullscreen')}
        >
          {fullscreen ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
        </button>
        <button
          type="button"
          className="mermaid-diagram__tool"
          tabIndex={tabStopIndex === 4 ? 0 : -1}
          onFocus={() => setFocusedIndex(4)}
          data-active={showSource ? 'true' : undefined}
          onClick={onToggleSource}
          title={showSource ? t('Hide diagram source') : t('Show diagram source')}
          aria-label={showSource ? t('Hide diagram source') : t('Show diagram source')}
          aria-pressed={showSource}
        >
          <Code2 size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="mermaid-diagram__tool"
          tabIndex={tabStopIndex === 5 ? 0 : -1}
          onFocus={() => setFocusedIndex(5)}
          onClick={onCopy}
          title={copied ? t('Copied') : t('Copy diagram source')}
          aria-label={copied ? t('Copied') : t('Copy diagram source')}
        >
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        </button>
        <button
          type="button"
          className="mermaid-diagram__tool"
          tabIndex={tabStopIndex === 6 ? 0 : -1}
          onFocus={() => setFocusedIndex(6)}
          onClick={onDownload}
          disabled={!canExport}
          title={t('Download SVG')}
          aria-label={t('Download SVG')}
        >
          <Download size={13} aria-hidden="true" />
        </button>
      </span>
      {onCloseFullscreen ? (
        <button
          type="button"
          className="mermaid-diagram__dialog-close"
          onClick={onCloseFullscreen}
          title={t('Close')}
          aria-label={t('Close')}
        >
          <X size={16} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  )
}

function MermaidErrorPanel({
  message,
  code,
  onRetry
}: {
  message: string
  code: string
  onRetry: () => void
}) {
  const t = useT()
  return (
    <div className="mermaid-diagram__error" role="alert">
      <div className="mermaid-diagram__error-head">
        <AlertTriangle size={13} aria-hidden="true" />
        <span>{t('Could not render diagram')}</span>
        <button
          type="button"
          className="btn btn--sm mermaid-diagram__retry"
          style={{ marginLeft: 'auto' }}
          onClick={onRetry}
        >
          {t('Try again')}
        </button>
      </div>
      <pre className="mermaid-diagram__error-message">{t(message)}</pre>
      <div className="mermaid-diagram__error-source">
        <span className="mermaid-diagram__error-source-label">{t('Diagram source')}</span>
        <pre>
          <code>{code}</code>
        </pre>
      </div>
    </div>
  )
}

interface DiagramSurfaceProps {
  code: string
  svg: string | null
  size: MermaidSvgSize | null
  label: string
  error: string | null
  streaming: boolean
  rendering: boolean
  fullscreen: boolean
  showSource: boolean
  copied: boolean
  onRetry: () => void
  onToggleSource: () => void
  onToggleFullscreen: () => void
  onCloseFullscreen?: () => void
  onCopy: () => void
  onDownload: () => void
}

function DiagramSurface({
  code,
  svg,
  size,
  label,
  error,
  streaming,
  rendering,
  fullscreen,
  showSource,
  copied,
  onRetry,
  onToggleSource,
  onToggleFullscreen,
  onCloseFullscreen,
  onCopy,
  onDownload
}: DiagramSurfaceProps) {
  const t = useT()
  const viewportRef = useRef<HTMLDivElement>(null)
  const zoom = useDiagramZoom(viewportRef, size)
  const canZoom = Boolean(svg && size && !error)
  const canExport = Boolean(svg && !error)

  const handleViewportKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!canZoom || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === '+' || event.key === '=') {
      event.preventDefault()
      zoom.zoomIn()
    } else if (event.key === '-' || event.key === '_') {
      event.preventDefault()
      zoom.zoomOut()
    } else if (event.key === '0') {
      event.preventDefault()
      zoom.reset()
    }
  }

  let body
  if (showSource) {
    body = (
      <pre className="mermaid-diagram__source" tabIndex={0} aria-label={t('Diagram source')}>
        <code>{code}</code>
      </pre>
    )
  } else if (error) {
    body = <MermaidErrorPanel message={error} code={code} onRetry={onRetry} />
  } else if (svg && size) {
    body = (
      <div
        ref={viewportRef}
        className="mermaid-diagram__viewport"
        data-fit={zoom.atFit ? 'true' : undefined}
        data-dragging={zoom.dragging ? 'true' : undefined}
        data-pannable={zoom.pannable ? 'true' : undefined}
        role="group"
        aria-label={label}
        tabIndex={0}
        onKeyDown={handleViewportKeyDown}
        onDoubleClick={zoom.reset}
        {...zoom.viewportProps}
      >
        <div
          className="mermaid-diagram__stage"
          style={{
            width: `${Math.max(1, Math.round(size.width * zoom.scale))}px`,
            height: `${Math.max(1, Math.round(size.height * zoom.scale))}px`
          }}
        >
          <div
            className="mermaid-diagram__graph"
            style={{
              width: `${size.width}px`,
              height: `${size.height}px`,
              transform: `scale(${zoom.scale})`
            }}
            // Mermaid sanitises its own output with DOMPurify at
            // `securityLevel: 'strict'`; this is the library's documented
            // render path, not arbitrary HTML.
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      </div>
    )
  } else if (svg) {
    // A viewBox-only SVG (an older diagram type) still scrolls naturally.
    body = (
      <div
        ref={viewportRef}
        className="mermaid-diagram__viewport"
        role="group"
        aria-label={label}
        tabIndex={0}
        onKeyDown={handleViewportKeyDown}
        onDoubleClick={zoom.reset}
        {...zoom.viewportProps}
      >
        <div className="mermaid-diagram__graph" dangerouslySetInnerHTML={{ __html: svg }} />
      </div>
    )
  } else {
    body = (
      <div className="mermaid-diagram__status" role="status" aria-live="polite">
        <Loader2 size={13} className="spin" aria-hidden="true" />
        <span>{t('Rendering diagram…')}</span>
      </div>
    )
  }

  return (
    <>
      <DiagramToolbar
        label={label}
        busy={rendering}
        zoom={zoom}
        showSource={showSource}
        fullscreen={fullscreen}
        canZoom={canZoom}
        canExport={canExport}
        copied={copied}
        onToggleSource={onToggleSource}
        onToggleFullscreen={onToggleFullscreen}
        onCloseFullscreen={onCloseFullscreen}
        onCopy={onCopy}
        onDownload={onDownload}
      />
      {body}
      {streaming && rendering && svg && !showSource && !error ? (
        <span className="mermaid-diagram__streaming-note" role="status">
          {t('Rendering diagram…')}
        </span>
      ) : null}
    </>
  )
}

/** Render a ```mermaid fence as an interactive SVG diagram. */
export const MermaidDiagram = memo(function MermaidDiagram({ code, streaming = false }: MermaidDiagramProps) {
  const isDark = useIsDark()
  const t = useT()
  const normalized = normalizeMermaidSource(code)
  const diagramType = detectMermaidDiagramType(normalized)
  const label = diagramType ? t(diagramType.label) : t('Diagram')

  const themeRevision = useSyncExternalStore(subscribeThemeRevision, readThemeRevision, readThemeRevision)
  const cached = normalized ? readMermaidCache(normalized, isDark, themeRevision) : null
  const [rendered, setRendered] = useState<RenderedDiagram | null>(() => cached)
  const [error, setError] = useState<string | null>(null)
  const [rendering, setRendering] = useState(false)
  const [retryToken, setRetryToken] = useState(0)
  const [showSource, setShowSource] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [copied, setCopied] = useState(false)
  const lastGoodRef = useRef<RenderedDiagram | null>(cached)
  if (cached) lastGoodRef.current = cached
  const activeDiagram = cached ?? rendered
  const copyTimerRef = useRef<number | undefined>(undefined)
  const fullscreenRef = useRef<HTMLDivElement>(null)
  const titleId = useId()

  const retry = useCallback(() => setRetryToken((count) => count + 1), [])
  const closeFullscreen = useCallback(() => setFullscreen(false), [])
  useDialogFocus(fullscreenRef, closeFullscreen, { enabled: fullscreen, initialFocus: 'dialog' })

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!normalized) {
      setRendering(false)
      setError(streaming ? null : formatMermaidError(new Error('The diagram is empty.')))
      return
    }
    const cacheHit = readMermaidCache(normalized, isDark, themeRevision)
    if (cacheHit) {
      lastGoodRef.current = cacheHit
      setRendered(cacheHit)
      setRendering(false)
      setError(null)
      return
    }
    if (
      lastGoodRef.current?.code === normalized &&
      lastGoodRef.current.isDark === isDark &&
      lastGoodRef.current.themeRevision === themeRevision
    ) {
      setRendering(false)
      setError(null)
      return
    }

    let cancelled = false
    setRendering(true)
    setError(null)
    const timer = window.setTimeout(
      () => {
        renderMermaid(normalized, { isDark })
          .then((result) => {
            if (cancelled) return
            const next: RenderedDiagram = {
              svg: result.svg,
              code: normalized,
              isDark,
              themeRevision,
              size: readMermaidSvgSize(result.svg)
            }
            writeMermaidCache(next)
            lastGoodRef.current = next
            setRendered(next)
            setError(null)
          })
          .catch((reason: unknown) => {
            if (cancelled) return
            // While the fence is still growing, an incomplete statement is
            // normal: keep the last complete picture and stay quiet. Once the
            // stream settles, the reader gets the real error and the source.
            if (!streaming) setError(formatMermaidError(reason))
          })
          .finally(() => {
            if (!cancelled) setRendering(false)
          })
      },
      streaming ? STREAMING_RENDER_DELAY : 0
    )

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [normalized, streaming, isDark, themeRevision, retryToken])

  const copySource = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(normalized)
      setCopied(true)
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600)
    } catch {
      useAppStore.getState().showToast(t('The clipboard is not available'), 'error')
    }
  }, [normalized, t])

  const downloadSvg = useCallback(() => {
    if (!activeDiagram) return
    const background = readMermaidPalette(isDark).background
    const svg = prepareMermaidSvgForDownload(activeDiagram.svg, background)
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `mermaid-${diagramType?.id ?? 'diagram'}.svg`
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }, [activeDiagram, diagramType?.id, isDark])

  const toggleSource = useCallback(() => setShowSource((value) => !value), [])
  const toggleFullscreen = useCallback(() => setFullscreen((value) => !value), [])

  const surfaceProps = {
    code: normalized,
    label,
    streaming,
    showSource,
    copied,
    onRetry: retry,
    onToggleSource: toggleSource,
    onCopy: () => void copySource(),
    onDownload: downloadSvg
  }

  return (
    <>
      <div
        className="mermaid-diagram"
        data-streaming={streaming ? 'true' : undefined}
        aria-busy={rendering}
        // The fullscreen copy is the one on screen; the inline copy keeps its
        // toolbar buttons in the document, so it must leave the tab order too.
        aria-hidden={fullscreen || undefined}
        inert={fullscreen || undefined}
      >
        <DiagramSurface
          {...surfaceProps}
          svg={activeDiagram?.svg ?? null}
          size={activeDiagram?.size ?? null}
          error={error}
          rendering={rendering}
          fullscreen={false}
          onToggleFullscreen={toggleFullscreen}
        />
      </div>
      {fullscreen
        ? createPortal(
            <div
              className="mermaid-layer"
              onMouseDown={(event) => {
                if (event.target === event.currentTarget) closeFullscreen()
              }}
            >
              <div
                ref={fullscreenRef}
                className="mermaid-diagram mermaid-diagram--fullscreen"
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                tabIndex={-1}
              >
                <span id={titleId} className="mermaid-diagram__dialog-title">
                  {label}
                </span>
                <DiagramSurface
                  {...surfaceProps}
                  svg={activeDiagram?.svg ?? null}
                  size={activeDiagram?.size ?? null}
                  error={error}
                  rendering={rendering}
                  fullscreen
                  onToggleFullscreen={toggleFullscreen}
                  onCloseFullscreen={closeFullscreen}
                />
              </div>
            </div>,
            document.body
          )
        : null}
    </>
  )
})
