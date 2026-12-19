import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, FileDiff, Undo2 } from 'lucide-react'
import type { TurnUndoEdit, TurnUndoPreview } from '@shared/turn-undo'
import type { FileChange } from '../lib/changes'
import { buildDiff } from '../lib/diff-fold'
import type { ToolItem } from '../lib/thread'
import { useAppStore } from '../store/useAppStore'
import { useT } from '../lib/i18n'
import { ConfirmDialog } from './ConfirmDialog'
import { DiffView } from './DiffView'
import { FileChangePreview, FileChangeRow, changeStats, previewAnchor } from './conversation/FileChangeRow'

/** Grace window so the pointer can cross the 6px gap into the preview card. */
const PREVIEW_CLOSE_DELAY_MS = 150

/**
 * What a turn changed, as one row per file.
 *
 * The row names the file and its line counts. Hovering floats the changed
 * lines; clicking opens the file in the side panel. The head sums those
 * counts and keeps a single View changes control beside Undo.
 */
export const FileChangeSummary = memo(function FileChangeSummary({
  changes,
  tools,
  onReview
}: {
  changes: FileChange[]
  tools: ToolItem[]
  onReview: () => void
}) {
  const t = useT()
  const workspace = useAppStore((state) => state.workspace?.path)
  const refreshGit = useAppStore((state) => state.refreshGit)
  const showToast = useAppStore((state) => state.showToast)
  const [expanded, setExpanded] = useState(false)
  const [undoTarget, setUndoTarget] = useState<{ root: string; edits: TurnUndoEdit[]; preview: TurnUndoPreview } | null>(null)
  const [loadingUndo, setLoadingUndo] = useState(false)
  const [applyingUndo, setApplyingUndo] = useState(false)
  const [hovered, setHovered] = useState<FileChange | null>(null)
  const [pinned, setPinned] = useState(false)
  const [anchor, setAnchor] = useState<ReturnType<typeof previewAnchor> | null>(null)
  const previewId = useId()
  const containerRef = useRef<HTMLDivElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const previewTriggerRef = useRef<HTMLButtonElement | null>(null)
  const closeTimerRef = useRef<number | null>(null)
  const visibleChanges = expanded ? changes : changes.slice(0, 3)
  const hiddenCount = changes.length - visibleChanges.length
  const totals = useMemo(() => {
    let added = 0
    let removed = 0
    for (const change of changes) {
      const stats = changeStats(change)
      added += stats.added
      removed += stats.removed
    }
    return { added, removed }
  }, [changes])

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const scheduleClose = useCallback(() => {
    if (pinned) return
    cancelClose()
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      setHovered(null)
    }, PREVIEW_CLOSE_DELAY_MS)
  }, [cancelClose, pinned])

  const closePreview = useCallback((restoreFocus = false) => {
    cancelClose()
    setPinned(false)
    setHovered(null)
    if (restoreFocus) {
      const trigger = previewTriggerRef.current
      previewTriggerRef.current = null
      requestAnimationFrame(() => trigger?.focus())
    } else {
      previewTriggerRef.current = null
    }
  }, [cancelClose])

  useEffect(() => cancelClose, [cancelClose])

  const previewUndo = async () => {
    if (!workspace || loadingUndo) return
    closePreview(false)
    setLoadingUndo(true)
    const edits: TurnUndoEdit[] = []
    const missing = new Set<string>()
    try {
      for (const tool of tools) {
        if (tool.status !== 'ok' || (tool.toolName !== 'edit' && tool.toolName !== 'write')) continue
        const edit = (tool.details as { desktopUndo?: TurnUndoEdit } | undefined)?.desktopUndo
        if (edit && (tool.toolName === 'write' || typeof edit.editPatch === 'string')) edits.push(edit)
        else missing.add(String(tool.args.path ?? tool.toolName))
      }
      const preview: TurnUndoPreview = missing.size > 0
        ? { ok: false, reason: 'unavailable', paths: [...missing] }
        : await window.pi.git.undoTurn(edits, workspace)
      setUndoTarget({ root: workspace, edits, preview })
    } catch {
      showToast('The undo preview could not be loaded.', 'error')
    } finally {
      setLoadingUndo(false)
    }
  }

  const undo = async () => {
    const target = undoTarget
    if (!target?.preview.ok || !target.preview.changes.length || applyingUndo) return
    setApplyingUndo(true)
    try {
      const result = await window.pi.git.undoTurn(target.edits, target.root, target.preview.revision)
      if (result.ok) {
        setUndoTarget(null)
        showToast('This turn’s recorded changes were undone.')
        void refreshGit()
      } else {
        setUndoTarget({ ...target, preview: result })
      }
    } catch {
      setUndoTarget({ ...target, preview: { ok: false, reason: 'stale', paths: [] } })
    } finally {
      setApplyingUndo(false)
    }
  }

  const undoPreview = undoTarget?.preview
  const undoDiffs = useMemo(() => undoPreview?.ok
    ? undoPreview.changes.map(file => ({ ...file, diffs: [buildDiff(file.current, file.restored ?? '')] }))
    : [], [undoPreview])
  const undoMessage = !undoPreview ? '' : undoPreview.ok
    ? undoDiffs.length
      ? t('Review what will change in your working tree. This covers the recorded file edits and writes from this turn.')
      : t('There are no recorded changes left to undo.')
    : undoPreview.reason === 'conflict'
      ? t('These files conflict with the undo. No files were changed.')
      : undoPreview.reason === 'stale'
        ? t('The preview could not be applied. Close it and preview the undo again.')
        : t('This turn has file changes without a usable undo record. No files were changed.')

  // The preview is fixed to the viewport, so its anchor stops matching the row
  // the moment the conversation scrolls. Dismiss it rather than leave a card
  // floating over unrelated text. Scrolling inside the preview keeps it open.
  useEffect(() => {
    if (!hovered) return
    const dismiss = (event: Event) => {
      const target = event.target
      if (target instanceof Node && previewRef.current?.contains(target)) return
      closePreview(false)
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!pinned) return
      const target = event.target
      if (target instanceof Node && (previewRef.current?.contains(target) || previewTriggerRef.current?.contains(target))) return
      closePreview(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      closePreview(pinned)
    }
    window.addEventListener('scroll', dismiss, { capture: true, passive: true })
    window.addEventListener('resize', dismiss)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('scroll', dismiss, { capture: true })
      window.removeEventListener('resize', dismiss)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [hovered, pinned, closePreview])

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
          {totals.added > 0 || totals.removed > 0 ? (
            <span className="file-changes__stats">
              {totals.added > 0 ? <span className="file-changes__add">+{totals.added}</span> : null}
              {totals.removed > 0 ? <span className="file-changes__del">-{totals.removed}</span> : null}
            </span>
          ) : null}
        </div>
        <div className="file-changes__actions">
          <button
            type="button"
            className="file-changes__undo"
            onClick={() => void previewUndo()}
            disabled={!workspace}
            aria-disabled={loadingUndo || undefined}
            aria-busy={loadingUndo}
          >
            {loadingUndo ? t('Previewing undo…') : t('Undo')}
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
            previewOpen={hovered?.path === change.path}
            previewId={hovered?.path === change.path ? previewId : undefined}
            onHover={(next, row) => {
              if (pinned) return
              cancelClose()
              setHovered(next)
              setAnchor(previewAnchor(row))
            }}
            onTogglePreview={(next, row, trigger) => {
              if (pinned && hovered?.path === next.path) {
                closePreview(false)
                return
              }
              cancelClose()
              previewTriggerRef.current = trigger
              setPinned(true)
              setHovered(next)
              setAnchor(previewAnchor(row))
              requestAnimationFrame(() => previewRef.current?.focus())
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
              id={previewId}
              className="file-change__preview"
              role="region"
              aria-label={`${t('Diff preview')}: ${hovered.path}`}
              tabIndex={-1}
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
              <FileChangePreview key={hovered.path} change={hovered} onClose={() => closePreview(true)} />
            </div>,
            // A turn carries `content-visibility: auto`, which makes it the
            // containing block for fixed descendants: inside the turn the
            // preview's viewport coordinates land beside its own box. A portal
            // puts the card back on the viewport.
            document.body
          )
        : null}
      {undoPreview ? (
        <ConfirmDialog
          className="modal--turn-undo"
          title={t('Preview undo for this turn')}
          body={undoMessage}
          detail={!undoPreview.ok ? undoPreview.error : undefined}
          confirmLabel={undoDiffs.length ? (applyingUndo ? 'Applying…' : 'Undo this turn') : null}
          confirmDisabled={applyingUndo}
          confirmBusy={applyingUndo}
          tone="danger"
          onConfirm={() => void undo()}
          onCancel={() => { if (!applyingUndo) setUndoTarget(null) }}
        >
          {undoPreview.ok ? undoDiffs.map((file, index) => (
            <details key={file.path} className="turn-undo__file" open={index === 0 || undefined}>
              <summary>
                <code>{file.path}</code>
                {file.restored === null ? <span>{t('File will be removed')}</span> : null}
              </summary>
              <DiffView diffs={file.diffs} />
            </details>
          )) : undoPreview.paths.length ? (
            <ul className="turn-undo__paths">
              {undoPreview.paths.map(file => <li key={file}><code>{file}</code></li>)}
            </ul>
          ) : null}
        </ConfirmDialog>
      ) : null}
    </div>
  )
})
