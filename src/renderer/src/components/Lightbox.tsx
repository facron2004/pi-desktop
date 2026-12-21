import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, Check, Download, FolderOpen, ImagePlus, X } from 'lucide-react'
import { useDialogFocus } from '../hooks/useDialogFocus'
import { useConversationScope } from '../lib/conversation-scope'
import { useT } from '../lib/i18n'
import { endPictureDrag, startPictureDrag } from '../lib/image-data'
import { useAppStore } from '../store/useAppStore'
import '../styles/lightbox.css'

interface InlineImage {
  data: string
  mimeType: string
}

/** The base64 half of a `data:` URL, when it is the kind the bridge can write. */
export function inlineOfDataUrl(src: string): InlineImage | null {
  const match = /^data:(image\/[^;,]+)[^,]*;base64,(.+)$/.exec(src)
  if (!match) return null
  return { mimeType: match[1], data: match[2] }
}

/**
 * A picture in the conversation, clickable.
 *
 * The picture itself is the button, so the keyboard reaches it in the normal
 * tab order. The overlay is portalled to the body so neither the scrolling
 * conversation nor any stacking context of a message can clip it.
 */
export function ImageButton({
  src,
  alt,
  inline,
  title,
  filePath,
  onUseAsReference
}: {
  src: string
  alt?: string
  /** The base64 half of the picture, when the caller already knows it. */
  inline?: InlineImage
  /** The markdown image title, shown as the tooltip. */
  title?: string
  /** Absolute workspace path when the picture is already on disk. */
  filePath?: string
  /** Hand this picture to the composer as a reference image. */
  onUseAsReference?: () => void
}) {
  const [open, setOpen] = useState(false)
  const t = useT()
  return (
    <>
      <button
        type="button"
        className="lightbox-trigger"
        draggable={Boolean(filePath) || src.startsWith('data:image/')}
        onDragStart={(event) => startPictureDrag(event.dataTransfer, filePath, src)}
        onDragEnd={endPictureDrag}
        onClick={(event) => {
          // Markdown can wrap a picture in a link; opening the lightbox is the
          // whole point of the click, so the link does not also open.
          event.stopPropagation()
          // Some platforms do not focus a button on a mouse click, and the
          // overlay returns focus to whatever was focused when it opened.
          event.currentTarget.focus()
          setOpen(true)
        }}
        aria-label={t('Open the image')}
        title={title ?? t('Open the image')}
      >
        <img src={src} alt={alt ?? ''} draggable={false} loading="lazy" decoding="async" />
      </button>
      {open ? (
        <Lightbox
          src={src}
          alt={alt}
          inline={inline ?? inlineOfDataUrl(src)}
          filePath={filePath}
          onUseAsReference={onUseAsReference}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  )
}

/** The full-window view of one picture. */
function Lightbox({
  src,
  alt,
  inline,
  filePath,
  onUseAsReference,
  onClose
}: {
  src: string
  alt?: string
  inline: InlineImage | null
  filePath?: string
  onUseAsReference?: () => void
  onClose: () => void
}) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const { surface } = useConversationScope()
  const imageTarget = surface === 'side' ? 'side' : 'main'
  const showToast = useAppStore((state) => state.showToast)
  const t = useT()
  const [size, setSize] = useState<{ width: number; height: number } | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [retryCount, setRetryCount] = useState(0)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const savedTimerRef = useRef<number | null>(null)
  const mountedRef = useRef(true)
  // Escape and Tab are handled here, so the conversation's shortcuts stay off
  // while the picture is open; focus goes back to the trigger on close.
  useDialogFocus(dialogRef, onClose)

  useEffect(() => {
    setLoadError(false)
    setSize(null)
    setRetryCount(0)
  }, [src])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current)
    }
  }, [])

  const save = async () => {
    if (!inline || saving) return
    setSaving(true)
    try {
      const path = await window.pi.fs.saveImage(inline.data, inline.mimeType)
      if (!mountedRef.current || !path) return
      setSaved(true)
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current)
      savedTimerRef.current = window.setTimeout(() => {
        savedTimerRef.current = null
        if (mountedRef.current) setSaved(false)
      }, 1600)
      showToast(t('The image was saved'))
    } catch {
      if (mountedRef.current) showToast(t('The image could not be saved'), 'error')
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  const useAsReference = () => {
    if (onUseAsReference) {
      onUseAsReference()
      onClose()
      return
    }
    if (!inline) return
    window.dispatchEvent(
      new CustomEvent('pi:enter-image-mode', {
        detail: {
          target: imageTarget,
          referenceImage: {
            data: inline.data,
            mimeType: inline.mimeType,
            name: alt || 'reference.png'
          }
        }
      })
    )
    onClose()
  }

  const kind = inline ? inline.mimeType.replace(/^image\//, '').toUpperCase() : null
  const meta = [size ? `${size.width} × ${size.height}` : null, kind].filter(Boolean).join(' · ')

  return createPortal(
    <div
      className="lightbox-layer"
      onMouseDown={(event) => {
        // Only the scrim itself closes; the picture and its header do not.
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        className="lightbox"
        role="dialog"
        aria-modal="true"
        aria-label={t('Image preview')}
        tabIndex={-1}
      >
        <div className="lightbox__head">
          <span className="lightbox__meta">{meta}</span>
          <span className="lightbox__actions">
            {onUseAsReference || inline ? (
              <button
                type="button"
                className="lightbox__btn"
                onClick={useAsReference}
                title={t('Use as reference')}
              >
                <ImagePlus size={14} />
                {t('Use as reference')}
              </button>
            ) : null}
            {filePath ? (
              <button
                type="button"
                className="lightbox__btn"
                onClick={() => void window.pi.fs.reveal(filePath)}
                title={t('Reveal in the file manager')}
              >
                <FolderOpen size={14} />
                {t('Reveal in the file manager')}
              </button>
            ) : null}
            {inline ? (
              <button
                type="button"
                className="lightbox__btn"
                disabled={saving}
                aria-busy={saving || undefined}
                onClick={() => void save()}
                title={t(saving ? 'Saving…' : 'Save the image')}
              >
                {saved ? <Check size={14} /> : <Download size={14} />}
                {saving ? t('Saving…') : saved ? t('Saved') : t('Save')}
              </button>
            ) : null}
            <button
              type="button"
              className="lightbox__btn lightbox__btn--icon"
              onClick={onClose}
              title={t('Close')}
              aria-label={t('Close')}
            >
              <X size={15} />
            </button>
          </span>
        </div>
        <div className="lightbox__stage">
          {loadError ? (
            <div className="lightbox__error" role="alert">
              <AlertTriangle size={20} aria-hidden="true" />
              <span>{t('This image could not be loaded.')}</span>
              <button
                type="button"
                className="lightbox__btn"
                onClick={() => {
                  setLoadError(false)
                  setSize(null)
                  setRetryCount((count) => count + 1)
                }}
              >
                {t('Retry')}
              </button>
            </div>
          ) : (
            <img
              key={`${src}:${retryCount}`}
              src={src}
              alt={alt ?? ''}
              draggable={false}
              onLoad={(event) => {
                setLoadError(false)
                setSize({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight
                })
              }}
              onError={() => {
                setSize(null)
                setLoadError(true)
              }}
            />
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}
