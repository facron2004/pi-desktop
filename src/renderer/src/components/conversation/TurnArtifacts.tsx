import { memo, useEffect, useMemo, useState } from 'react'
import { ImageOff, Package } from 'lucide-react'
import type { Deliverable } from '../../lib/task-panel'
import { isArtifactName, isImageName } from '../../lib/files'
import { openProducedFile } from '../../lib/open-artifact'
import { useT } from '../../lib/i18n'
import { startPictureDrag } from '../../lib/image-data'
import { FileIcon } from '../FileIcon'

/**
 * The documents and pictures a turn produced, as previews.
 *
 * An artifact is what a reader opens — a report, a page, a picture — not a
 * source file the run wrote, which is the change card's row below. A picture
 * shows itself in a bounded frame; a document shows its file-type mark in the
 * same frame. A press opens the file in the right panel (the Files viewer
 * renders a document, the Images page selects a picture), where it is read at
 * full size; the frame is a glance.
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
        {artifacts.map((file) =>
          isImageName(file.name) ? (
            <PictureTile key={file.path} file={file} />
          ) : (
            <DocumentTile key={file.path} file={file} />
          )
        )}
      </ul>
    </div>
  )
})

/** One picture in its preview frame. The frame reads the bytes once; the tile
 *  itself is the door to the panel, where the picture is read at full size. */
function PictureTile({ file }: { file: Deliverable }) {
  const t = useT()
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const target = file.target ?? file.path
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
    <li>
      <button
        type="button"
        className="turn-artifacts__preview"
        data-kind="picture"
        draggable={Boolean(src && !failed)}
        onDragStart={(event) => startPictureDrag(event.dataTransfer, target)}
        data-state={src && !failed ? 'ready' : failed ? 'failed' : 'loading'}
        title={failed ? `${file.path} · ${t('This image could not be loaded.')}` : file.path}
        onClick={() => openProducedFile(file.name, target)}
      >
        <span className="turn-artifacts__frame">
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
        <span className="turn-artifacts__name">{file.name}</span>
      </button>
    </li>
  )
}

/** One document in the same frame, wearing its file-type mark: a report has no
 *  thumbnail, but the frame still says "this is an output you can open". */
function DocumentTile({ file }: { file: Deliverable }) {
  const target = file.target ?? file.path
  return (
    <li>
      <button
        type="button"
        className="turn-artifacts__preview"
        data-kind="document"
        title={file.path}
        onClick={() => openProducedFile(file.name, target)}
      >
        <span className="turn-artifacts__frame">
          <FileIcon name={file.name} size={22} />
        </span>
        <span className="turn-artifacts__name">{file.name}</span>
      </button>
    </li>
  )
}
