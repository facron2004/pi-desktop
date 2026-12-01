import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, ChevronDown, FileDiff, Undo2 } from 'lucide-react'
import type { FileChange } from '../lib/changes'
import { useAppStore } from '../store/useAppStore'
import { relativePath } from '../lib/path'
import { useT } from '../lib/i18n'
import { ConfirmDialog } from './ConfirmDialog'
import { FileChangePreview, FileChangeRow, previewAnchor } from './conversation/FileChangeRow'

/** Grace window so the pointer can cross the 6px gap into the preview card. */
const PREVIEW_CLOSE_DELAY_MS = 150

/**
 * What a turn changed, as one row per file.
 *
 * The row names the file and its line counts. Hovering floats the changed
 * lines; clicking opens the file in the side panel.
 */
export const FileChangeSummary = memo(function FileChangeSummary({
  changes,
  onReview
}: {
  changes: FileChange[]
  onReview: () => void
}) {
  const t = useT()
  const workspace = useAppStore((state) => state.workspace?.path)
  const refreshGit = useAppStore((state) => state.refreshGit)
  const showToast = useAppStore((state) => state.showToast)
  const [expanded, setExpanded] = useState(false)
  const [undoTarget, setUndoTarget] = useState<{ root: string; changes: FileChange[] } | null>(null)
  const [undoing, setUndoing] = useState(false)
  const [hovered, setHovered] = useState<FileChange | null>(null)
  const [anchor, setAnchor] = useState<ReturnType<typeof previewAnchor> | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const closeTimerRef = useRef<number | null>(null)
  const visibleChanges = expanded ? changes : changes.slice(0, 3)
  const hiddenCount = changes.length - visibleChanges.length

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const scheduleClose = useCallback(() => {
    cancelClose()
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      setHovered(null)
    }, PREVIEW_CLOSE_DELAY_MS)
  }, [cancelClose])

  useEffect(() => cancelClose, [cancelClose])

  const undo = async () => {
    const target = undoTarget
    if (!target) return
    setUndoTarget(null)
    setUndoing(true)
    let restored = 0
    let failure: string | undefined
    try {
      for (const change of target.changes) {
        const path = relativePath(target.root, change.path).replace(/\\/g, '/')
        const result = await window.pi.git.revertFile(path, target.root)
        if (result.ok) restored += 1
        else failure ??= result.error ?? t('The file could not be reverted')
      }
      await refreshGit()
      if (failure) showToast(failure, restored ? 'warning' : 'error')
      else if (restored > 0) showToast(t('The changes were reverted'))
      else showToast(t('The file could not be reverted'), 'error')
    } finally {
      setUndoing(false)
    }
  }

  // The preview is fixed to the viewport, so its anchor stops matching the row
  // the moment the conversation scrolls. Dismiss it rather than leave a card
  // floating over unrelated text. Scrolling inside the preview keeps it open.
  useEffect(() => {
    if (!hovered) return
    const dismiss = (event: Event) => {
      const target = event.target
      if (target instanceof Node && previewRef.current?.contains(target)) return
      cancelClose()
      setHovered(null)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      cancelClose()
      setHovered(null)
    }
    window.addEventListener('scroll', dismiss, { capture: true, passive: true })
    window.addEventListener('resize', dismiss)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('scroll', dismiss, { capture: true })
      window.removeEventListener('resize', dismiss)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [hovered, cancelClose])

  return (
    <div
      ref={containerRef}
      className="file-changes"
      onMouseEnter={cancelClose}
      onMouseLeave={(event) => {
        const next = event.relatedTarget
        if (next instanceof Node && previewRef.current?.contains(next)) {
          cancelClose()
          return
        }
        scheduleClose()
      }}
    >
      <div className="file-changes__head">
        <span className="file-changes__icon" aria-hidden="true">
          <FileDiff size={14} />
        </span>
        <div className="file-changes__titles">
          <span className="file-changes__count">
            {t(`Edited ${changes.length} ${changes.length === 1 ? 'file' : 'files'}`)}
          </span>
          <button type="button" className="file-changes__sublink" onClick={onReview}>
            {t('View changes')}
            <ArrowUpRight size={12} />
          </button>
        </div>
        <div className="file-changes__actions">
          <button
            type="button"
            className="file-changes__undo"
            onClick={() => { if (workspace) setUndoTarget({ root: workspace, changes }) }}
            disabled={undoing || !workspace}
          >
            {t('Undo')}
            <Undo2 size={13} />
          </button>
          <button type="button" className="file-changes__review" onClick={onReview}>
            {t('View changes')}
          </button>
        </div>
      </div>

      <div className="file-changes__list">
        {visibleChanges.map((change) => (
          <FileChangeRow
            key={change.path}
            change={change}
            onHover={(next, row) => {
              cancelClose()
              setHovered(next)
              setAnchor(previewAnchor(row))
            }}
          />
        ))}
      </div>

      {changes.length > 3 ? (
        <button
          type="button"
          className="file-changes__more"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <span>
            {expanded
              ? t('Show fewer files')
              : t(`Show ${hiddenCount} more ${hiddenCount === 1 ? 'file' : 'files'}`)}
          </span>
          <ChevronDown size={13} className="file-changes__more-caret" data-open={expanded} />
        </button>
      ) : null}
      {hovered && anchor
        ? createPortal(
            <div
              ref={previewRef}
              className="file-change__preview"
              role="tooltip"
              style={{
                left: anchor.left,
                ...(anchor.top !== undefined ? { top: anchor.top } : { bottom: anchor.bottom }),
                width: anchor.width,
                maxHeight: anchor.maxHeight
              }}
              onMouseEnter={cancelClose}
              onMouseLeave={(event) => {
                const next = event.relatedTarget
                if (next instanceof Node && containerRef.current?.contains(next)) {
                  cancelClose()
                  return
                }
                scheduleClose()
              }}
            >
              <FileChangePreview key={hovered.path} change={hovered} />
            </div>,
            // A turn carries `content-visibility: auto`, which makes it the
            // containing block for fixed descendants: inside the turn the
            // preview's viewport coordinates land beside its own box. A portal
            // puts the card back on the viewport.
            document.body
          )
        : null}
      {undoTarget ? (
        <ConfirmDialog
          title={t('Undo these changes')}
          body={t('Discard the uncommitted changes in these files? A file that was never committed is left alone.')}
          confirmLabel={t('Undo')}
          tone="danger"
          onConfirm={() => void undo()}
          onCancel={() => setUndoTarget(null)}
        />
      ) : null}
    </div>
  )
})
