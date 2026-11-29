import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Download, ExternalLink, FolderOpen, FolderSearch, ImageOff, ZoomIn, ZoomOut } from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import { basename, relativePath } from '../lib/path'
import { formatBytes } from '../lib/format'
import { imagePayloadOf } from '../lib/image-data'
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

export function ImageViewer({
  request
}: {
  /** A picture picked elsewhere (e.g. a deliverable link) to show first. */
  request?: { path: string; seq: number } | null
} = {}) {
  const t = useT()
  const workspace = useAppStore((state) => state.workspace)
  const [images, setImages] = useState<ProjectImage[] | undefined>(undefined)
  const [scanTruncated, setScanTruncated] = useState(false)
  const [active, setActive] = useState<string | null>(null)
  const [source, setSource] = useState<{ path: string; data: string } | null>(null)
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null)
  const [error, setError] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)
  const [limit, setLimit] = useState(60)
  const [savedCopy, setSavedCopy] = useState(false)
  // 'fit' is the default; a number is a multiple of the natural size, so a
  // screenshot whose text is unreadable at panel width can be read at 100%
  // and panned with the scrollbars or the arrow keys.
  const [zoom, setZoom] = useState<number | 'fit'>('fit')

  // The main process finds every picture in one walk; asking once per
  // extension made the page walk the whole project nine times.
  useEffect(() => {
    let cancelled = false
    setImages(undefined)
    setScanTruncated(false)
    setActive(null)
    setSource(null)
    setNatural(null)
    setError(false)
    if (!workspace?.path) {
      setImages([])
      return
    }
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
        setActive((current) => current ?? list[0]?.path ?? null)
      })
      .catch(() => {
        if (!cancelled) {
          setImages([])
          setScanTruncated(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [workspace?.path])

  // A deliverable link asks for one picture by path. This runs after the scan
  // effect above has cleared `active`, so the requested picture survives the
  // list load instead of being replaced by the first scanned one.
  useEffect(() => {
    if (request?.path) setActive(request.path)
  }, [request?.seq, request?.path])

  const visible = useMemo(() => (images ?? []).slice(0, limit), [images, limit])
  const activeSource = source?.path === active ? source.data : null

  useEffect(() => {
    let cancelled = false
    setSource(null)
    setError(false)
    setNatural(null)
    if (!active) return
    void window.pi.fs
      .readImageDataUrl(active)
      .then((data) => {
        if (cancelled) return
        setSource(data ? { path: active, data } : null)
        setError(!data)
      })
      .catch(() => {
        if (!cancelled) setError(true)
      })
    return () => {
      cancelled = true
    }
  }, [active, reloadToken])

  const activeInfo = (images ?? []).find((image) => image.path === active)
  // One Tab stop for the whole strip. A requested picture outside the rendered
  // slice leaves the first thumbnail as the way in.
  const tabbable = visible.some((image) => image.path === active) ? active : (visible[0]?.path ?? null)

  // The stage holds the bytes already: save them without a round trip, and put
  // the picture in the system viewer for anything this panel cannot do.
  // One picture at a time: a new selection starts fit again.
  useEffect(() => {
    setZoom('fit')
  }, [active])

  const stepZoom = (direction: 1 | -1) => {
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
    setZoom(next ?? (direction > 0 ? ZOOM_STEPS[ZOOM_STEPS.length - 1] : ZOOM_STEPS[0]))
  }

  const saveCopy = async () => {
    const payload = activeSource ? imagePayloadOf(activeSource) : null
    if (!payload) return
    try {
      const saved = await window.pi.fs.saveImage(payload.data, payload.mimeType)
      if (!saved) return
      setSavedCopy(true)
      window.setTimeout(() => setSavedCopy(false), 1600)
    } catch {
      /* the reader may cancel the dialog */
    }
  }

  const openPicture = (target: string) => {
    void window.pi.shell.openPath(target).then((failure) => {
      if (!failure) return
      useAppStore
        .getState()
        .showToast(t('Could not open the picture: {message}').replace('{message}', () => failure), 'error')
    })
  }

  return (
    <div className="image-viewer">
      <div
        className="image-viewer__stage"
        data-zoom={zoom === 'fit' ? 'fit' : 'custom'}
        tabIndex={activeSource ? 0 : -1}
        role={activeSource ? 'group' : undefined}
        aria-label={activeSource ? (activeInfo?.name ?? t('The picture')) : undefined}
        onKeyDown={(event) => {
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
            src={activeSource}
            alt={activeInfo?.name ?? ''}
            style={
              zoom === 'fit' || !natural
                ? undefined
                : {
                    width: Math.round(natural.width * zoom),
                    height: Math.round(natural.height * zoom),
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
            onLoad={(event) =>
              setNatural({
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight
              })
            }
          />
        ) : error ? (
          <div className="image-viewer__empty">
            <ImageOff size={20} />
            <span>{t('This picture could not be read')}</span>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => setReloadToken((token) => token + 1)}
            >
              {t('Try again')}
            </button>
          </div>
        ) : images === undefined ? (
          <div className="image-viewer__empty">
            <span className="spinner" />
            <span>{t('Reading the pictures…')}</span>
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

      {activeInfo ? (
        <div className="image-viewer__meta">
          <span className="image-viewer__name" title={relativePath(workspace?.path ?? '', activeInfo.path)}>
            {relativePath(workspace?.path ?? '', activeInfo.path)}
          </span>
          {natural ? (
            <span className="image-viewer__dim">
              {natural.width} × {natural.height}
            </span>
          ) : null}
          {typeof activeInfo.size === 'number' ? (
            <span className="image-viewer__dim">{formatBytes(activeInfo.size)}</span>
          ) : null}
          <span className="image-viewer__spacer" />
          {/* The meta line is narrow and the label wrapped to three lines; the
              icon carries the action and the tooltip says what it does. */}
          <button
            className="icon-btn"
            onClick={() => stepZoom(-1)}
            disabled={zoom === ZOOM_STEPS[0]}
            aria-label={t('Zoom out')}
            title={t('Zoom out')}
          >
            <ZoomOut size={13} />
          </button>
          <button
            className="image-viewer__zoom"
            onClick={() => setZoom(zoom === 'fit' ? 1 : 'fit')}
            aria-label={t('Fit the picture to the panel')}
            title={t('Fit the picture to the panel')}
          >
            {zoom === 'fit' ? t('Fit') : `${Math.round(zoom * 100)}%`}
          </button>
          <button
            className="icon-btn"
            onClick={() => stepZoom(1)}
            disabled={zoom === ZOOM_STEPS[ZOOM_STEPS.length - 1]}
            aria-label={t('Zoom in')}
            title={t('Zoom in')}
          >
            <ZoomIn size={13} />
          </button>
          <button
            className="icon-btn"
            onClick={() => void saveCopy()}
            disabled={!activeSource}
            aria-label={t('Save a copy')}
            title={t('Save a copy')}
          >
            {savedCopy ? <Check size={13} /> : <Download size={13} />}
          </button>
          <button
            className="icon-btn"
            onClick={() => openPicture(activeInfo.path)}
            aria-label={t('Open the picture')}
            title={t('Open the picture')}
          >
            <ExternalLink size={13} />
          </button>
          <button
            className="icon-btn"
            onClick={() => void window.pi.fs.reveal(activeInfo.path)}
            aria-label={t('Reveal in the file manager')}
            title={t('Reveal in the file manager')}
          >
            <FolderOpen size={13} />
          </button>
        </div>
      ) : null}

      {scanTruncated && images && images.length > 0 ? (
        <div className="image-viewer__limit-note">{t('Picture list may be incomplete')}</div>
      ) : null}

      {images && images.length > 0 ? (
        <div
          className="image-viewer__strip"
          role="listbox"
          aria-label={t('Pictures in this project')}
          onKeyDown={(event) => {
            // A listbox is one keyboard stop with arrow navigation: moving the
            // selection moves the preview and leaves the single Tab stop on
            // the active picture instead of on every thumbnail.
            if (event.altKey || event.ctrlKey || event.metaKey) return
            const keys = ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End']
            if (!keys.includes(event.key)) return
            const target = event.target
            if (!(target instanceof HTMLElement) || target.getAttribute('role') !== 'option') return
            const options = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]')]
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
              role="option"
              aria-selected={image.path === active}
              className="image-viewer__thumb"
              data-active={image.path === active}
              data-image-path={image.path}
              tabIndex={image.path === tabbable ? 0 : -1}
              title={relativePath(workspace?.path ?? '', image.path)}
              onClick={() => setActive(image.path)}
            >
              <Thumb
                path={image.path}
                active={image.path === active}
                activeData={image.path === active ? activeSource : null}
              />
              <span className="image-viewer__thumb-name">{image.name}</span>
            </button>
          ))}
          {images.length > visible.length ? (
            <button
              type="button"
              className="image-viewer__more"
              onClick={() => setLimit((value) => value + 60)}
            >
              +{images.length - visible.length}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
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
      return
    }
    let cancelled = false
    void window.pi.fs
      .readImageDataUrl(path, MAX_THUMBNAIL_BYTES)
      .then((value) => {
        if (!cancelled) setData(value)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [path, visible, active, activeData])

  const preview = visible ? (active ? activeData : data) : null
  return (
    <span className="image-viewer__thumb-media" ref={target}>
      {preview ? <img src={preview} alt="" decoding="async" /> : <span className="image-viewer__thumb-blank" />}
    </span>
  )
}
