import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  FolderSearch,
  ImageOff,
  PanelsTopLeft,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import { basename, relativePath } from '../lib/path'
import { formatBytes } from '../lib/format'
import { imagePayloadOf, startPictureDrag } from '../lib/image-data'
import { useT } from '../lib/i18n'
import '../styles/browser-and-images.css'

/**
 * The project's pictures, opened in the inspector.
 *
 * The tree of the Files tab only lists folders until a file is opened, and a
 * picture is not worth reading as text — so this tab lists the images of the
 * project directly, draws the one that is picked and keeps the others in a
 * strip under it. It reads through `fs:readImageDataUrl`, which stays inside
 * the project.
 */

const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4]

interface ProjectImage {
  path: string
  name: string
  size?: number
}

interface PanDragState {
  pointerId: number
  startX: number
  startY: number
  scrollLeft: number
  scrollTop: number
}

async function renderImageToPngBlob(img: HTMLImageElement): Promise<Blob> {
  const width = img.naturalWidth || img.clientWidth
  const height = img.naturalHeight || img.clientHeight
  if (width <= 0 || height <= 0) {
    throw new Error('Image has no dimensions')
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas 2D context unavailable')
  ctx.drawImage(img, 0, 0, width, height)
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('Could not encode image'))
    }, 'image/png')
  })
}

export function ImageViewer({
  request,
  onAddToCanvas
}: {
  onAddToCanvas?: (path: string) => void
  /** A picture picked elsewhere (e.g. a deliverable link) to show first. */
  request?: { path: string; seq: number } | null
} = {}) {
  const t = useT()
  const workspace = useAppStore((state) => state.workspace)
  const strip = useProjectPictures()
  const { images, scanTruncated, scanError, setScanToken, active, setActive, limit, setLimit } = strip
  const [source, setSource] = useState<{ path: string; data: string } | null>(null)
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null)
  const [loadingImage, setLoadingImage] = useState(false)
  const [error, setError] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)
  const [savedCopy, setSavedCopy] = useState(false)
  const [saving, setSaving] = useState(false)
  const [copiedImage, setCopiedImage] = useState(false)
  const [copying, setCopying] = useState(false)
  const [panning, setPanning] = useState(false)
  // 'fit' is the default; a number is a multiple of the natural size, so a
  // screenshot whose text is unreadable at panel width can be read at 100%
  // and panned with drag, scrollbars, or the arrow keys.
  const [zoom, setZoom] = useState<number | 'fit'>('fit')

  const stageRef = useRef<HTMLDivElement | null>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const panRef = useRef<PanDragState | null>(null)
  const savingRef = useRef(false)
  const copyingRef = useRef(false)
  const savedTimerRef = useRef<number | null>(null)
  const copiedTimerRef = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current)
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
    },
    []
  )

  // A deliverable link asks for one picture by path. This runs after the scan
  // effect above has cleared `active`, so the requested picture survives the
  // list load instead of being replaced by the first scanned one.
  useEffect(() => {
    if (request?.path) setActive(request.path)
  }, [request?.seq, request?.path, setActive])

  const activeSource = source?.path === active ? source.data : null

  useEffect(() => {
    let cancelled = false
    setSource(null)
    setError(false)
    setNatural(null)
    if (!active) {
      setLoadingImage(false)
      return
    }
    setLoadingImage(true)
    void window.pi.fs
      .readImageDataUrl(active)
      .then((data) => {
        if (cancelled) return
        setLoadingImage(false)
        setSource(data ? { path: active, data } : null)
        setError(!data)
      })
      .catch(() => {
        if (!cancelled) {
          setLoadingImage(false)
          setError(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [active, reloadToken])

  const activeInfo = (images ?? []).find((image) => image.path === active)
  // A deliverable generated after mount (or past the 1,000-file scan cap) is
  // not in `images`, so synthesize its name/path metadata to keep the toolbar alive.
  const activeMeta: ProjectImage | null =
    activeInfo ?? (active ? { path: active, name: basename(active) || active } : null)
  const isSvg = Boolean(activeMeta && /\.svg$/i.test(activeMeta.path))
  // The stage holds the bytes already: save them without a round trip, and put
  // the picture in the system viewer for anything this panel cannot do.
  // One picture at a time: a new selection starts fit again.
  useEffect(() => {
    setZoom('fit')
    panRef.current = null
    setPanning(false)
  }, [active])

  const stepZoom = useCallback((direction: 1 | -1) => {
    setZoom((zoom) => {
      const current = zoom === 'fit' ? 1 : zoom
      let next: number | undefined
      if (direction > 0) {
        next = ZOOM_STEPS.find((step) => step > current)
      } else {
        for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
          if (ZOOM_STEPS[i] < current) {
            next = ZOOM_STEPS[i]
            break
          }
        }
      }
      return next ?? (direction > 0 ? ZOOM_STEPS[ZOOM_STEPS.length - 1] : ZOOM_STEPS[0])
    })
  }, [])

  const saveCopy = async () => {
    if (savingRef.current) return
    const payload = activeSource ? imagePayloadOf(activeSource) : null
    if (!payload) return
    savingRef.current = true
    setSaving(true)
    try {
      const saved = await window.pi.fs.saveImage(payload.data, payload.mimeType)
      if (!saved) return
      setSavedCopy(true)
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current)
      savedTimerRef.current = window.setTimeout(() => {
        savedTimerRef.current = null
        setSavedCopy(false)
      }, 1600)
      useAppStore.getState().showToast(t('The image was saved'))
    } catch {
      useAppStore.getState().showToast(t('The image could not be saved'), 'error')
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const copyImage = async () => {
    if (copyingRef.current || !activeSource) return
    const img = imgRef.current
    if (!img || typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
      useAppStore.getState().showToast(t('Could not copy the image'), 'error')
      return
    }
    copyingRef.current = true
    setCopying(true)
    try {
      const blob = await renderImageToPngBlob(img)
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
      setCopiedImage(true)
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null
        setCopiedImage(false)
      }, 1600)
      useAppStore.getState().showToast(t('Image copied'))
    } catch {
      useAppStore.getState().showToast(t('Could not copy the image'), 'error')
    } finally {
      copyingRef.current = false
      setCopying(false)
    }
  }

  const openPicture = (target: string) => {
    void window.pi.shell.openPath(target).then(
      (failure) => {
        if (!failure) return
        useAppStore
          .getState()
          .showToast(
            t('Could not open the picture: {message}').replace('{message}', () => t(failure)),
            'error'
          )
      },
      () => {
        useAppStore.getState().showToast(t('Could not open the picture'), 'error')
      }
    )
  }

  const endPan = useCallback(() => {
    if (!panRef.current) return
    panRef.current = null
    setPanning(false)
  }, [])

  const activeSourceRef = useRef(activeSource)
  activeSourceRef.current = activeSource
  useEffect(() => {
    const node = stageRef.current
    if (!node) return
    const onWheel = (event: WheelEvent) => {
      if (!activeSourceRef.current || (!event.ctrlKey && !event.metaKey)) return
      event.preventDefault()
      stepZoom(event.deltaY < 0 ? 1 : -1)
    }
    node.addEventListener('wheel', onWheel, { passive: false })
    return () => node.removeEventListener('wheel', onWheel)
  }, [stepZoom])

  return (
    <div className="image-viewer">
      <div
        ref={stageRef}
        className="image-viewer__stage"
        data-zoom={zoom === 'fit' ? 'fit' : 'custom'}
        data-panning={panning ? 'true' : undefined}
        tabIndex={activeSource ? 0 : -1}
        role={activeSource ? 'group' : undefined}
        aria-label={activeSource ? (activeMeta?.name ?? t('The picture')) : undefined}
        onPointerDown={(event) => {
          if (event.button !== 0 || zoom === 'fit' || !activeSource) return
          const stage = stageRef.current
          if (!stage) return
          event.preventDefault()
          stage.focus({ preventScroll: true })
          stage.setPointerCapture(event.pointerId)
          panRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            scrollLeft: stage.scrollLeft,
            scrollTop: stage.scrollTop
          }
          setPanning(true)
        }}
        onPointerMove={(event) => {
          const pan = panRef.current
          const stage = stageRef.current
          if (!pan || !stage || pan.pointerId !== event.pointerId) return
          stage.scrollLeft = pan.scrollLeft - (event.clientX - pan.startX)
          stage.scrollTop = pan.scrollTop - (event.clientY - pan.startY)
        }}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onLostPointerCapture={endPan}
        onDoubleClick={(event) => {
          if (!activeSource) return
          if (event.target !== stageRef.current && event.target !== imgRef.current) return
          setZoom((current) => (current === 'fit' ? 1 : 'fit'))
        }}
        onKeyDown={(event) => {
          const isMac = useAppStore.getState().info?.platform === 'darwin'
          const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
          if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'c') {
            if (!activeSource) return
            event.preventDefault()
            void copyImage()
            return
          }
          if (event.altKey || event.ctrlKey || event.metaKey) return
          const key = event.key
          if (key === '+' || key === '=') {
            event.preventDefault()
            stepZoom(1)
            return
          }
          if (key === '-' || key === '_') {
            event.preventDefault()
            stepZoom(-1)
            return
          }
          if (key === '0') {
            event.preventDefault()
            setZoom('fit')
            return
          }
          if (key === '1') {
            event.preventDefault()
            setZoom(1)
            return
          }
          if (key === 'Escape') {
            if (zoom === 'fit') return
            event.preventDefault()
            setZoom('fit')
            return
          }
          if (
            zoom === 'fit' &&
            (key === 'ArrowLeft' || key === 'ArrowRight') &&
            images &&
            images.length > 1 &&
            active
          ) {
            const index = images.findIndex((image) => image.path === active)
            if (index < 0) return
            const nextIndex =
              key === 'ArrowRight'
                ? Math.min(images.length - 1, index + 1)
                : Math.max(0, index - 1)
            if (nextIndex === index) return
            event.preventDefault()
            if (nextIndex >= limit) setLimit(nextIndex + 60)
            setActive(images[nextIndex].path)
          }
        }}
      >
        {!workspace?.path ? (
          <div className="image-viewer__empty">
            <FolderSearch size={20} />
            <span>{t('Open a project folder to see its pictures.')}</span>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => void useAppStore.getState().pickWorkspace()}
            >
              {t('Open project')}
            </button>
          </div>
        ) : activeSource ? (
          <img
            ref={imgRef}
            src={activeSource}
            alt={activeMeta?.name ?? ''}
            draggable={false}
            style={
              zoom === 'fit'
                ? undefined
                : natural && natural.width > 0 && natural.height > 0
                  ? {
                      width: Math.round(natural.width * zoom),
                      height: Math.round(natural.height * zoom),
                      maxWidth: 'none',
                      maxHeight: 'none'
                    }
                  : {
                      width: `${Math.round(zoom * 100)}%`,
                      maxWidth: 'none',
                      maxHeight: 'none'
                    }
            }
            onError={() => {
              // The bytes arrived but the browser cannot decode them: that is a
              // read failure too, and the stage must offer the same retry.
              setSource(null)
              setError(true)
            }}
            onLoad={(event) => {
              const width = event.currentTarget.naturalWidth
              const height = event.currentTarget.naturalHeight
              setNatural(width > 0 && height > 0 ? { width, height } : null)
            }}
          />
        ) : error ? (
          <div className="image-viewer__empty" role="alert">
            <ImageOff size={20} aria-hidden="true" />
            <span>{t('This picture could not be read')}</span>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => setReloadToken((token) => token + 1)}
            >
              {t('Try again')}
            </button>
          </div>
        ) : loadingImage ? (
          <div className="image-viewer__empty" role="status">
            <span className="spinner" aria-hidden="true" />
            <span>{t('Loading…')}</span>
          </div>
        ) : images === undefined ? (
          <div className="image-viewer__empty" role="status">
            <span className="spinner" aria-hidden="true" />
            <span>{t('Reading the pictures…')}</span>
          </div>
        ) : scanError ? (
          <div className="image-viewer__empty" role="alert">
            <ImageOff size={20} aria-hidden="true" />
            <span>{t('That did not work. Try again.')}</span>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => setScanToken((token) => token + 1)}
            >
              {t('Retry')}
            </button>
          </div>
        ) : images.length === 0 ? (
          <div className="image-viewer__empty">
            <FolderSearch size={20} />
            <span>{t(scanTruncated ? 'Picture list may be incomplete' : 'This project has no pictures')}</span>
          </div>
        ) : (
          <div className="image-viewer__empty">
            <span>{t('Select a picture')}</span>
          </div>
        )}
      </div>

      {activeMeta ? (
        <div className="image-viewer__meta">
          <div className="image-viewer__info">
            <span className="image-viewer__name" title={relativePath(workspace?.path ?? '', activeMeta.path)}>
              {relativePath(workspace?.path ?? '', activeMeta.path)}
            </span>
            {natural && natural.width > 0 && natural.height > 0 ? (
              <span className="image-viewer__dim">
                {natural.width} × {natural.height}
              </span>
            ) : null}
            {typeof activeMeta.size === 'number' ? (
              <span className="image-viewer__dim">{formatBytes(activeMeta.size)}</span>
            ) : null}
          </div>
          {/* The meta line is narrow and the label wrapped to three lines; the
              icon carries the action and the tooltip says what it does. */}
          <div className="image-viewer__actions">
            {onAddToCanvas ? (
              <button
                type="button"
                className="icon-btn"
                onClick={() => onAddToCanvas(activeMeta.path)}
                disabled={!activeSource}
                aria-label={t('Add to canvas')}
                title={t('Add to canvas')}
              >
                <PanelsTopLeft size={14} />
              </button>
            ) : null}
            <button
              type="button"
              className="icon-btn"
              onClick={() => stepZoom(-1)}
              disabled={zoom === ZOOM_STEPS[0]}
              aria-label={t('Zoom out')}
              title={t('Zoom out')}
            >
              <ZoomOut size={13} />
            </button>
            <button
              type="button"
              className="image-viewer__zoom"
              onClick={() => setZoom(zoom === 'fit' ? 1 : 'fit')}
              aria-label={t('Fit the picture to the panel')}
              title={t('Fit the picture to the panel')}
            >
              {zoom === 'fit' ? t('Fit') : `${Math.round(zoom * 100)}%`}
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => stepZoom(1)}
              disabled={zoom === ZOOM_STEPS[ZOOM_STEPS.length - 1]}
              aria-label={t('Zoom in')}
              title={t('Zoom in')}
            >
              <ZoomIn size={13} />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => void copyImage()}
              disabled={!activeSource || copying}
              aria-busy={copying || undefined}
              aria-label={t(copying ? 'Copying…' : 'Copy image')}
              title={t(copying ? 'Copying…' : 'Copy image')}
            >
              {copiedImage ? <Check size={13} /> : <Copy size={13} />}
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => void saveCopy()}
              disabled={!activeSource || saving}
              aria-busy={saving || undefined}
              aria-label={t(saving ? 'Saving…' : 'Save a copy')}
              title={t(saving ? 'Saving…' : 'Save a copy')}
            >
              {savedCopy ? <Check size={13} /> : <Download size={13} />}
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => openPicture(activeMeta.path)}
              disabled={isSvg}
              aria-label={isSvg ? `${t('Open the picture')} · SVG (${t('Unavailable')})` : t('Open the picture')}
              title={isSvg ? `${t('Open the picture')} · SVG (${t('Unavailable')})` : t('Open the picture')}
            >
              <ExternalLink size={13} />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => void window.pi.fs.reveal(activeMeta.path)}
              aria-label={t('Reveal in the file manager')}
              title={t('Reveal in the file manager')}
            >
              <FolderOpen size={13} />
            </button>
          </div>
        </div>
      ) : null}

      <ProjectPictureStrip {...strip} activeSource={activeSource} />
    </div>
  )
}

export function useProjectPictures() {
  const [limit, setLimit] = useState(60)
  const workspace = useAppStore((state) => state.workspace)
  // Wait for `settings.activeWorkspaceId` to catch up to `workspace.id` after
  // a cross-project session switch so `fs:listImages` scans the new folder.
  const workspaceSynced = useAppStore((state) => {
    if (!state.workspace?.path) return true
    if (!state.workspace?.id) return false
    if (state.settings.activeWorkspaceId === state.workspace.id) return true
    if (state.settings.activeWorkspaceId === null) return false
    const persisted = state.settings.workspaces.find((w) => w.id === state.settings.activeWorkspaceId)
    return !persisted && state.settings.workspaces[0]?.id === state.workspace.id
  })
  const [images, setImages] = useState<ProjectImage[] | undefined>(undefined)
  const [scanTruncated, setScanTruncated] = useState(false)
  const [active, setActive] = useState<string | null>(null)
  const [scanError, setScanError] = useState(false)
  const [scanToken, setScanToken] = useState(0)
  const lastScanRef = useRef<{ path?: string; token: number }>({
    path: workspace?.path,
    token: scanToken
  })

  // The main process finds every picture in one walk; asking once per
  // extension made the page walk the whole project nine times.
  useEffect(() => {
    let cancelled = false
    const scanChanged =
      lastScanRef.current.path !== workspace?.path || lastScanRef.current.token !== scanToken
    lastScanRef.current = { path: workspace?.path, token: scanToken }
    setImages(undefined)
    setScanTruncated(false)
    setScanError(false)
    if (scanChanged) setActive(null)
    if (!workspace?.path) {
      setImages([])
      setActive(null)
      return
    }
    if (!workspaceSynced) return
    void window.pi.fs
      .listImages()
      .then((result) => {
        if (cancelled) return
        const list = result.entries
          .filter((entry) => entry.kind === 'file')
          .map((entry) => ({
            path: entry.path,
            name: basename(entry.path) || entry.name,
            size: entry.size
          }))
        setImages(list)
        setScanTruncated(result.truncated)
        setScanError(false)
        setActive((current) => current ?? list[0]?.path ?? null)
      })
      .catch(() => {
        if (!cancelled) {
          setImages([])
          setScanTruncated(false)
          setScanError(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [workspace?.path, workspaceSynced, scanToken])

  return { images, scanTruncated, scanError, setScanToken, active, setActive, limit, setLimit }
}

export function ProjectPictureStrip({
  images, scanTruncated, active, setActive, limit, setLimit, activeSource, onAdd
}: ReturnType<typeof useProjectPictures> & {
  activeSource?: string | null
  onAdd?: (path: string) => void
}) {
  const t = useT()
  const workspace = useAppStore((state) => state.workspace)
  const visible = useMemo(() => (images ?? []).slice(0, limit), [images, limit])
  // One Tab stop for the whole strip. A requested picture outside the rendered
  // slice leaves the first thumbnail as the way in.
  const tabbable = visible.some((image) => image.path === active) ? active : (visible[0]?.path ?? null)

  return (
    <>
      {scanTruncated && images && images.length > 0 ? (
        <div className="image-viewer__limit-note">{t('Picture list may be incomplete')}</div>
      ) : null}

      {images && images.length > 0 ? (
        <div className="image-viewer__strip-row">
          <div
            className="image-viewer__strip"
            role={onAdd ? 'group' : 'listbox'}
            aria-label={onAdd ? `${t('Pictures in this project')} · ${t('Add to canvas')}` : t('Pictures in this project')}
            onKeyDown={(event) => {
              // Arrow navigation moves across the strip as a single Tab stop:
              // in the viewer it updates the previewed option; in the canvas it
              // only moves the roving focus stop without adding items.
              if (event.altKey || event.ctrlKey || event.metaKey) return
              const keys = ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End']
              if (!keys.includes(event.key)) return
              const target = event.target
              if (!(target instanceof HTMLElement)) return
              if (onAdd ? !target.classList.contains('image-viewer__thumb') : target.getAttribute('role') !== 'option') return
              const selector = onAdd ? 'button.image-viewer__thumb' : '[role="option"]'
              const options = [...event.currentTarget.querySelectorAll<HTMLElement>(selector)]
              const index = options.indexOf(target)
              if (index < 0) return
              event.preventDefault()
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? options.length - 1
                    : event.key === 'ArrowRight' || event.key === 'ArrowDown'
                      ? Math.min(options.length - 1, index + 1)
                      : Math.max(0, index - 1)
              const option = options[next]
              const path = option.dataset.imagePath
              if (path) setActive(path)
              option.focus()
            }}
          >
            {visible.map((image) => (
              <button
                key={image.path}
                type="button"
                role={onAdd ? undefined : 'option'}
                aria-selected={onAdd ? undefined : image.path === active}
                aria-label={onAdd ? `${t('Add to canvas')} · ${image.name}` : undefined}
                className="image-viewer__thumb"
                data-active={onAdd ? undefined : image.path === active}
                data-image-path={image.path}
                tabIndex={image.path === tabbable ? 0 : -1}
                title={relativePath(workspace?.path ?? '', image.path)}
                draggable={Boolean(onAdd)}
                onDragStart={(event) => startPictureDrag(event.dataTransfer, image.path)}
                onClick={() => {
                  setActive(image.path)
                  onAdd?.(image.path)
                }}
              >
                <Thumb
                  path={image.path}
                  active={!onAdd && image.path === active}
                  activeData={image.path === active ? activeSource ?? null : null}
                />
                <span className="image-viewer__thumb-name">{image.name}</span>
              </button>
            ))}
          </div>
          {images.length > visible.length ? (
            <button
              type="button"
              className="image-viewer__more"
              title={t('Load more')}
              aria-label={`${t('Load more')} (+${images.length - visible.length})`}
              onClick={() => setLimit((value) => value + 60)}
            >
              +{images.length - visible.length}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  )
}

/**
 * One picture, loaded on demand.
 *
 * The page renders many paths at once, but only a few thumbnails are in view.
 * Load those on demand, use a smaller IPC byte limit than the main image, and
 * release their data URLs when they leave the strip's viewport.
 */
const MAX_THUMBNAIL_BYTES = 1024 * 1024

function Thumb({
  path,
  active,
  activeData
}: {
  path: string
  active: boolean
  activeData: string | null
}) {
  const target = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)
  const [data, setData] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const node = target.current
    if (!node) return
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(
      ([entry]) => setVisible(Boolean(entry?.isIntersecting)),
      { rootMargin: '0px 96px' }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (active || activeData || !visible) {
      setData(null)
      setFailed(false)
      return
    }
    let cancelled = false
    setData(null)
    setFailed(false)
    void window.pi.fs
      .readImageDataUrl(path, MAX_THUMBNAIL_BYTES)
      .then((value) => {
        if (cancelled) return
        setData(value)
        setFailed(!value)
      })
      .catch(() => {
        if (cancelled) return
        setData(null)
        setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [path, visible, active, activeData])

  const preview = visible ? (active ? activeData : data) : null
  return (
    <span className="image-viewer__thumb-media" ref={target}>
      {preview ? (
        <img
          src={preview}
          alt=""
          decoding="async"
          draggable={false}
          onError={() => {
            setData(null)
            setFailed(true)
          }}
        />
      ) : (
        <span className="image-viewer__thumb-blank">
          {visible && failed ? <ImageOff size={16} aria-hidden="true" /> : null}
        </span>
      )}
    </span>
  )
}
