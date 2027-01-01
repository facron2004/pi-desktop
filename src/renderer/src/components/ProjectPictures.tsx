import { useEffect, useMemo, useRef, useState } from 'react'
import { ImageOff } from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import { basename, relativePath } from '../lib/path'
import { startPictureDrag } from '../lib/image-data'
import { useT } from '../lib/i18n'
import '../styles/browser-and-images.css'

/**
 * The project's pictures, shared by the Canvas.
 *
 * The Canvas draws its own board and uses this hook for the picture list plus
 * the thumbnail strip under the board. `fs:listImages` scans the project once
 * and `fs:readImageDataUrl` keeps every thumbnail read inside the project.
 */

interface ProjectImage {
  path: string
  name: string
  size?: number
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
  images, scanTruncated, active, setActive, limit, setLimit, onAdd
}: ReturnType<typeof useProjectPictures> & {
  onAdd: (path: string) => void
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
            role="group"
            aria-label={`${t('Pictures in this project')} · ${t('Add to canvas')}`}
            onKeyDown={(event) => {
              // Arrow navigation moves across the strip as a single Tab stop
              // without adding items; Enter/Space still presses the thumbnail.
              if (event.altKey || event.ctrlKey || event.metaKey) return
              const keys = ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End']
              if (!keys.includes(event.key)) return
              const target = event.target
              if (!(target instanceof HTMLElement) || !target.classList.contains('image-viewer__thumb')) return
              const options = [...event.currentTarget.querySelectorAll<HTMLElement>('button.image-viewer__thumb')]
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
                aria-label={`${t('Add to canvas')} · ${image.name}`}
                className="image-viewer__thumb"
                data-image-path={image.path}
                tabIndex={image.path === tabbable ? 0 : -1}
                title={relativePath(workspace?.path ?? '', image.path)}
                draggable
                onDragStart={(event) => startPictureDrag(event.dataTransfer, image.path)}
                onClick={() => {
                  setActive(image.path)
                  onAdd(image.path)
                }}
              >
                <Thumb path={image.path} />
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
 * The strip renders many paths at once, but only a few thumbnails are in view.
 * Load those on demand, use a smaller IPC byte limit than the board, and
 * release their data URLs when they leave the strip's viewport.
 */
const MAX_THUMBNAIL_BYTES = 1024 * 1024

function Thumb({ path }: { path: string }) {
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
    if (!visible) {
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
  }, [path, visible])

  return (
    <span className="image-viewer__thumb-media" ref={target}>
      {visible && data ? (
        <img
          src={data}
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
