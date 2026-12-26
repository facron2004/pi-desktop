import { memo, useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, ImageOff } from 'lucide-react'
import type { Deliverable } from '../../lib/task-panel'
import { fileTone, isArtifactName, isImageName } from '../../lib/files'
import { openProducedFile } from '../../lib/open-artifact'
import { useT } from '../../lib/i18n'
import { startPictureDrag } from '../../lib/image-data'
import { formatBytes } from '../../lib/format'
import { Markdown } from '../Markdown'
import { FileIcon } from '../FileIcon'

/** How much of a document the thumbnail reads; the frame shows its top edge. */
const PREVIEW_CHARS = 900

/**
 * The documents and pictures a turn produced, one card each.
 *
 * An artifact is what a reader opens — a report, a page, a picture — not a
 * source file the run wrote, which is the change card's row below. The
 * artifact is the card: a preview of it (the picture itself, or the top of the
 * rendered document), its name, its format and size, and an arrow that is the
 * door — a press opens the file in the right panel (the Files viewer renders a
 * document, an HTML page as the page itself, the Images page selects a
 * picture), where it is read at full size.
 * There is no section head above the list: one artifact is one card, and a
 * count above them only repeated what the cards already say. The card is a
 * glance; it is not a second viewer.
 */
export const TurnArtifacts = memo(function TurnArtifacts({ files }: { files: Deliverable[] }) {
  const artifacts = useMemo(() => files.filter((file) => isArtifactName(file.name)), [files])
  if (!artifacts.length) return null
  return (
    <ul className="turn-artifacts">
      {artifacts.map((file) => (
        <ArtifactRow key={file.path} file={file} />
      ))}
    </ul>
  )
})

/** One artifact: the preview frame, the name and `FORMAT · size`, the arrow. */
function ArtifactRow({ file }: { file: Deliverable }) {
  const target = file.target ?? file.path
  const picture = isImageName(file.name)
  const [size, setSize] = useState<number | null>(null)
  useEffect(() => {
    let cancelled = false
    setSize(null)
    void window.pi.fs
      .fileSize(target)
      .then((bytes) => {
        if (!cancelled) setSize(bytes)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [target])
  const format = extensionOf(file.name)
  const detail = [format, size !== null ? formatBytes(size) : ''].filter(Boolean).join(' · ')
  const open = () => openProducedFile(file.name, target)
  return (
    <li>
      {/* A button cannot contain the HTML glance: an iframe inside one is not
          painted, and a click on it never reaches the control. The row is that
          control — one tab stop, Enter or Space — and the frame stays inert. */}
      <div
        role="button"
        tabIndex={0}
        className="turn-artifacts__row"
        data-kind={picture ? 'picture' : 'document'}
        title={file.path}
        draggable={picture || undefined}
        onDragStart={picture ? (event) => startPictureDrag(event.dataTransfer, target) : undefined}
        onClick={open}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          open()
        }}
      >
        {picture ? (
          <PicturePreview target={target} />
        ) : (
          <DocumentPreview file={file} target={target} />
        )}
        <span className="turn-artifacts__text">
          <span className="turn-artifacts__name">{file.name}</span>
          {detail ? <span className="turn-artifacts__meta">{detail}</span> : null}
        </span>
        <ArrowUpRight className="turn-artifacts__arrow" size={14} aria-hidden="true" />
      </div>
    </li>
  )
}

/** A picture paints itself into the frame; a failed read keeps a mark. */
function PicturePreview({ target }: { target: string }) {
  const t = useT()
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let cancelled = false
    setSrc(null)
    setFailed(false)
    void window.pi.fs
      .readImageDataUrl(target)
      .then((data) => {
        if (cancelled) return
        if (data) setSrc(data)
        else setFailed(true)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [target])
  return (
    <span className="turn-artifacts__frame" data-state={src && !failed ? 'ready' : failed ? 'failed' : 'loading'}>
      {src && !failed ? (
        <img
          className="turn-artifacts__image"
          src={src}
          alt=""
          draggable={false}
          onError={() => setFailed(true)}
        />
      ) : failed ? (
        <>
          <ImageOff size={16} aria-hidden="true" />
          <span className="sr-only">{t('This image could not be loaded.')}</span>
        </>
      ) : (
        <span className="spinner" aria-hidden="true" />
      )}
    </span>
  )
}

/** A document shows the top of its own rendering: Markdown as it is typeset,
 *  HTML as the page, any other text as lines. A file whose bytes cannot be
 *  read keeps its mark. */
function DocumentPreview({ file, target }: { file: Deliverable; target: string }) {
  const [text, setText] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const tone = fileTone(file.name)
  const markdown = tone === 'markdown'
  const html = tone === 'html'
  useEffect(() => {
    let cancelled = false
    setText(null)
    setFailed(false)
    void window.pi.fs
      .read(target)
      .then((result) => {
        if (cancelled) return
        // A page is a document: cutting it after a few hundred characters
        // leaves an unclosed tag and a blank frame. Prose can spare the tail.
        const raw = result.ok ? result.file.content : ''
        const content = html ? raw : raw.slice(0, PREVIEW_CHARS)
        if (content.trim()) setText(content)
        else setFailed(true)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [html, target])
  const render = html ? 'html' : markdown ? 'markdown' : 'text'
  return (
    <span className="turn-artifacts__frame" data-state={text ? 'ready' : failed ? 'failed' : 'loading'}>
      {text ? (
        <span
          className={`turn-artifacts__page${markdown ? ' md' : ''}`}
          data-render={render}
          aria-hidden="true"
          inert
        >
          {html ? (
            // No scripts in the glance: the frame is a picture of the page,
            // and the click belongs to the row, which opens the page itself.
            <iframe className="turn-artifacts__html" sandbox="" tabIndex={-1} srcDoc={text} title="" />
          ) : markdown ? (
            <Markdown>{text}</Markdown>
          ) : (
            <pre>{text}</pre>
          )}
        </span>
      ) : failed ? (
        <FileIcon name={file.name} size={20} />
      ) : (
        <span className="spinner" aria-hidden="true" />
      )}
    </span>
  )
}

/** The uppercased extension, or an empty string for a name that has none. */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toUpperCase() : ''
}
