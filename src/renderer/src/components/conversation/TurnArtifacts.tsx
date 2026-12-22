import { memo, useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, ImageOff, Package } from 'lucide-react'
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
 * The documents and pictures a turn produced, as rows.
 *
 * An artifact is what a reader opens — a report, a page, a picture — not a
 * source file the run wrote, which is the change card's row below. A row is a
 * preview of the artifact (the picture itself, or the top of the rendered
 * document), its name, its format and size, and an arrow that is the door: a
 * press opens the file in the right panel (the Files viewer renders a
 * document, the Images page selects a picture), where it is read at full size.
 * The card is a glance; it is not a second viewer.
 */
export const TurnArtifacts = memo(function TurnArtifacts({ files }: { files: Deliverable[] }) {
  const t = useT()
  const artifacts = useMemo(() => files.filter((file) => isArtifactName(file.name)), [files])
  if (!artifacts.length) return null
  const count = artifacts.length
  return (
    <div className="turn-artifacts">
      <div className="turn-artifacts__head">
        <span className="turn-artifacts__icon" aria-hidden="true">
          <Package size={14} />
        </span>
        <span className="turn-artifacts__title">{t('Artifacts')}</span>
        <span className="turn-artifacts__count">
          {t(`${count} ${count === 1 ? 'artifact' : 'artifacts'}`)}
        </span>
      </div>
      <ul className="turn-artifacts__list">
        {artifacts.map((file) => (
          <ArtifactRow key={file.path} file={file} />
        ))}
      </ul>
    </div>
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
  return (
    <li>
      <button
        type="button"
        className="turn-artifacts__row"
        data-kind={picture ? 'picture' : 'document'}
        title={file.path}
        draggable={picture || undefined}
        onDragStart={picture ? (event) => startPictureDrag(event.dataTransfer, target) : undefined}
        onClick={() => openProducedFile(file.name, target)}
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
      </button>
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
 *  any other text as lines. A file whose bytes cannot be read keeps its mark. */
function DocumentPreview({ file, target }: { file: Deliverable; target: string }) {
  const [text, setText] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let cancelled = false
    setText(null)
    setFailed(false)
    void window.pi.fs
      .read(target)
      .then((result) => {
        if (cancelled) return
        const content = result.ok ? result.file.content.slice(0, PREVIEW_CHARS) : ''
        if (content.trim()) setText(content)
        else setFailed(true)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [target])
  const markdown = fileTone(file.name) === 'markdown'
  return (
    <span className="turn-artifacts__frame" data-state={text ? 'ready' : failed ? 'failed' : 'loading'}>
      {text ? (
        <span
          className={`turn-artifacts__page${markdown ? ' md' : ''}`}
          data-render={markdown ? 'markdown' : 'text'}
          aria-hidden="true"
          inert
        >
          {markdown ? <Markdown>{text}</Markdown> : <pre>{text}</pre>}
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
