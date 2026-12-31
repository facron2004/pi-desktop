import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { ClipboardCopy, RotateCcw } from 'lucide-react'
import {
  CONTEXT_LINES,
  foldDiff,
  type DiffBlock,
  type DiffRow
} from '../lib/diff-fold'
import { splitDiffPage, type SplitRow } from '../lib/diff-split'
import { rowIndexAfterKey } from '../lib/row-nav'
import { useAppStore } from '../store/useAppStore'
import { useT } from '../lib/i18n'
import { formatNumber } from '../lib/intl'
import { ConfirmDialog } from './ConfirmDialog'
import '../styles/diff-actions.css'

export { buildSplitDiff, type SplitRow } from '../lib/diff-split'
export type DiffMode = 'unified' | 'split'

/**
 * Expand the gaps the reader has opened.
 *
 * The gap stays in place as a toggle, so a long run can be opened and closed
 * again without reloading the diff.
 */
function blockOpenSignature(rows: DiffRow[], opened: ReadonlySet<string>): string {
  if (opened.size === 0) return ''
  let sig = ''
  for (const row of rows) {
    if (row.kind === 'gap' && opened.has(row.key)) {
      sig += sig ? row.key + '|' : '|' + row.key + '|'
    }
  }
  return sig
}

function isGapOpen(openSignature: string, key: string): boolean {
  return openSignature.length > 0 && openSignature.includes('|' + key + '|')
}

function displayRows(rows: DiffRow[], opened: ReadonlySet<string>): DiffRow[] {
  if (opened.size === 0) return rows
  let hasOpen = false
  for (const row of rows) {
    if (row.kind === 'gap' && opened.has(row.key)) {
      hasOpen = true
      break
    }
  }
  if (!hasOpen) return rows
  const out: DiffRow[] = []
  for (const row of rows) {
    out.push(row)
    // Not `push(...row.hidden)`: a fold can stand for a hundred thousand rows
    // and that many spread arguments throws instead of appending.
    if (row.kind === 'gap' && opened.has(row.key)) {
      for (const hidden of row.hidden) out.push(hidden)
    }
  }
  return out
}

/**
 * A key for one hunk block.
 *
 * The block's position is not its identity: the same `DiffView` renders a
 * different file when the reader switches files, and two files rarely have the
 * same number of hunks. The first row's line numbers are what the block
 * actually stands for, so they are what keys it.
 */
function blockKey(rows: DiffRow[], fallback: number): string {
  const first = rows[0]
  if (!first) return `block-${fallback}`
  return `block-${fallback}-${first.oldLine ?? 'x'}-${first.newLine ?? 'x'}`
}

/** A row that carries a line of text, as opposed to a folded run. */
type ContentRow = Extract<DiffRow, { kind: 'add' | 'del' | 'ctx' }>
/**
 * The rows one block contributes to a patch.
 *
 * The span is the rows the reader can see: a folded run at either end is left
 * out. A fold *inside* that span is filled back in, because a unified hunk is
 * one contiguous range — dropping the hidden lines makes the body and the hunk
 * header disagree and `git apply` rejects it. Opening a fold only widens the
 * span; it never changes which changes are copied.
 */
function patchRows(rows: DiffRow[], opened: ReadonlySet<string>): ContentRow[] {
  const segments: { lines: ContentRow[]; visible: boolean }[] = []
  for (const row of rows) {
    if (row.kind !== 'gap') {
      segments.push({ lines: [row], visible: true })
      continue
    }
    const lines = row.hidden.filter((line): line is ContentRow => line.kind !== 'gap')
    segments.push({ lines, visible: opened.has(row.key) })
  }

  let first = -1
  let last = -1
  for (let index = 0; index < segments.length; index += 1) {
    if (!segments[index].visible || segments[index].lines.length === 0) continue
    if (first === -1) first = index
    last = index
  }
  if (first === -1) return []

  const out: ContentRow[] = []
  for (let index = first; index <= last; index += 1) {
    for (const line of segments[index].lines) out.push(line)
  }
  return out
}

/**
 * One hunk of `<path>`, in the format `git apply` reads.
 *
 * The hunk header counts the lines each side contributes and starts at the
 * first line number it knows. A side with no lines at all is anchored on the
 * line before the change (0 at the top of the file), which is what git itself
 * writes for pure additions and deletions.
 */
function hunkPatch(path: string, rows: ContentRow[]): string | null {
  if (rows.length === 0) return null
  const oldRows = rows.filter((row) => row.oldLine !== null)
  const newRows = rows.filter((row) => row.newLine !== null)
  const firstOld = oldRows[0]?.oldLine ?? null
  const firstNew = newRows[0]?.newLine ?? null
  const oldCount = oldRows.length
  const newCount = newRows.length
  const oldStart = oldCount > 0 ? (firstOld ?? 0) : Math.max((firstNew ?? 1) - 1, 0)
  const newStart = newCount > 0 ? (firstNew ?? 0) : Math.max((firstOld ?? 1) - 1, 0)
  const body = rows
    .map((row) => `${row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '}${row.text}`)
    .join('\n')
  const clean = path.replace(/\\/g, '/')
  return `diff --git a/${clean} b/${clean}\n--- a/${clean}\n+++ b/${clean}\n@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n${body}\n`
}

function GapButton({
  count,
  open,
  onToggle
}: {
  count: number
  open: boolean
  onToggle: () => void
}) {
  const t = useT()
  return (
    <button
      type="button"
      className="diff__gap"
      data-open={open}
      aria-expanded={open}
      onClick={onToggle}
      title={open ? t('Hide these lines') : `${t('Show')} ${count} ${t('unchanged lines')}`}
    >
      <span className="diff__gap-label">
        {open ? '−' : '⋯'} {count} {t('unchanged')} {count === 1 ? t('line') : t('lines')}
      </span>
    </button>
  )
}

const DIFF_INITIAL_ROWS = 400
const DIFF_ROW_STEP = 500

/**
 * The line links of one block are a single keyboard column.
 *
 * A diff renders a link for every line number it shows, and a Tab stop on each
 * of them turned one edited file into hundreds of presses before the reader
 * reached anything after it (measured: 80 changed lines, 160 stops). Only the
 * block's first line stays in the Tab order; Up/Down/Home/End walk the block
 * (focus only — Enter or Space still opens the file), and the roving stop
 * follows the keyboard so Tab out and back returns to the same line.
 *
 * The `tabIndex` is written on the DOM node rather than through React state: a
 * re-render only rewrites a row whose `first` prop changed, so the reader's
 * position survives the stream updating around them.
 */
function walkDiffGutters(event: KeyboardEvent<HTMLButtonElement>): void {
  const current = event.currentTarget
  const block = current.closest('.diff__block')
  const handles = block ? Array.from(block.querySelectorAll<HTMLButtonElement>('[data-diff-line]')) : []
  if (handles.length === 0) return
  const index = handles.indexOf(current)
  const next = rowIndexAfterKey(event.key, index, handles.length)
  if (next === undefined) return
  // Home and End belong to the column here, not to the transcript behind it.
  event.preventDefault()
  if (next === index) return
  current.tabIndex = -1
  const target = handles[next]
  if (!target) return
  target.tabIndex = 0
  target.focus()
}

function renderGutter(
  line: number | null | undefined,
  stops: { first: boolean } | null | undefined,
  onOpenLine: ((line: number) => void) | undefined,
  openLineLabel: string
) {
  if (!onOpenLine || line === null || line === undefined) {
    return <span className="diff__gutter">{line ?? ''}</span>
  }
  const keyboard = stops !== null
  const first = stops?.first ?? false
  if (stops) stops.first = false
  return (
    <button
      type="button"
      className="diff__gutter diff__gutter--link"
      data-diff-line={keyboard ? '' : undefined}
      tabIndex={keyboard && first ? 0 : -1}
      onClick={() => onOpenLine(line)}
      onKeyDown={keyboard ? walkDiffGutters : undefined}
      title={`${openLineLabel} ${line}`}
      aria-label={`${openLineLabel} ${line}`}
    >
      {line}
    </button>
  )
}

interface HunkActionProps {
  blockIndex: number
  canCopy: boolean
  canRevert: boolean
  reverting: boolean
  onCopyHunk: (blockIndex: number) => void
  onAskRevert: (blockIndex: number) => void
}

function HunkActions({
  blockIndex,
  canCopy,
  canRevert,
  reverting,
  onCopyHunk,
  onAskRevert
}: HunkActionProps) {
  const t = useT()
  if (!canCopy && !canRevert) return null
  return (
    <div className="diff__hunk-actions">
      {canCopy ? (
        <button
          type="button"
          className="diff__hunk-copy"
          title={t('Copy this hunk as a patch')}
          aria-label={t('Copy this hunk as a patch')}
          onClick={() => onCopyHunk(blockIndex)}
        >
          <ClipboardCopy size={11} />
          <span>{t('Copy this hunk')}</span>
        </button>
      ) : null}
      {canRevert ? (
        <button
          type="button"
          className="diff__hunk-copy diff__hunk-revert"
          disabled={reverting}
          title={t('Revert this hunk')}
          aria-label={t('Revert this hunk')}
          onClick={() => onAskRevert(blockIndex)}
        >
          <RotateCcw size={11} />
          <span>{t('Revert this hunk')}</span>
        </button>
      ) : null}
    </div>
  )
}

const UnifiedDiffBlock = memo(function UnifiedDiffBlock({
  rows,
  blockIndex,
  className,
  openSignature,
  canCopy,
  canRevert,
  reverting,
  onToggleGap,
  onOpenLine,
  onCopyHunk,
  onAskRevert
}: {
  rows: DiffRow[]
  blockIndex: number
  className: string
  openSignature: string
  canCopy: boolean
  canRevert: boolean
  reverting: boolean
  onToggleGap: (key: string) => void
  onOpenLine: ((line: number) => void) | undefined
  onCopyHunk: (blockIndex: number) => void
  onAskRevert: (blockIndex: number) => void
}) {
  const t = useT()
  const openLineLabel = t('Open the file at line')
  const gutter = (line: number | null | undefined, stops?: { first: boolean } | null) =>
    renderGutter(line, stops, onOpenLine, openLineLabel)
  const stops = { first: true }
  return (
    <div className={className}>
      <HunkActions
        blockIndex={blockIndex}
        canCopy={canCopy}
        canRevert={canRevert}
        reverting={reverting}
        onCopyHunk={onCopyHunk}
        onAskRevert={onAskRevert}
      />
      {rows.map((row) =>
        row.kind === 'gap' ? (
          <div className="diff__row diff__row--gap" key={`gap-${row.key}`}>
            <GapButton
              count={row.hidden.length}
              open={isGapOpen(openSignature, row.key)}
              onToggle={() => onToggleGap(row.key)}
            />
          </div>
        ) : (
          <div
            className="diff__row"
            data-kind={row.kind}
            key={`${row.oldLine}-${row.newLine}`}
          >
            {gutter(row.oldLine, row.newLine === null ? stops : null)}
            {gutter(row.newLine, stops)}
            <span className="diff__code">
              {row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '}
              {row.text}
            </span>
          </div>
        )
      )}
    </div>
  )
})

const SplitDiffBlock = memo(function SplitDiffBlock({
  rows,
  blockIndex,
  className,
  openSignature,
  canCopy,
  canRevert,
  reverting,
  onToggleGap,
  onOpenLine,
  onCopyHunk,
  onAskRevert
}: {
  rows: SplitRow[]
  blockIndex: number
  className: string
  openSignature: string
  canCopy: boolean
  canRevert: boolean
  reverting: boolean
  onToggleGap: (key: string) => void
  onOpenLine: ((line: number) => void) | undefined
  onCopyHunk: (blockIndex: number) => void
  onAskRevert: (blockIndex: number) => void
}) {
  const t = useT()
  const openLineLabel = t('Open the file at line')
  const gutter = (line: number | null | undefined, stops?: { first: boolean } | null) =>
    renderGutter(line, stops, onOpenLine, openLineLabel)
  const stops = { first: true }
  return (
    <div className={className}>
      <HunkActions
        blockIndex={blockIndex}
        canCopy={canCopy}
        canRevert={canRevert}
        reverting={reverting}
        onCopyHunk={onCopyHunk}
        onAskRevert={onAskRevert}
      />
      {rows.map((row) =>
        row.gap ? (
          <div className="diff__split" data-gap="true" key={`gap-${row.gap.key}`}>
            <GapButton
              count={row.gap.count}
              open={isGapOpen(openSignature, row.gap.key)}
              onToggle={() => onToggleGap(row.gap?.key ?? '')}
            />
          </div>
        ) : (
          <div className="diff__split" key={`${row.left?.line}-${row.right?.line}`}>
            <div className="diff__side" data-kind={row.left?.kind ?? 'empty'}>
              {gutter(
                row.left?.line,
                row.right?.line === null || row.right?.line === undefined ? stops : null
              )}
              <span className="diff__code">
                {row.left ? (row.left.kind === 'del' ? '- ' : '  ') + row.left.text : ''}
              </span>
            </div>
            <div className="diff__side" data-kind={row.right?.kind ?? 'empty'}>
              {gutter(row.right?.line, stops)}
              <span className="diff__code">
                {row.right ? (row.right.kind === 'add' ? '+ ' : '  ') + row.right.text : ''}
              </span>
            </div>
          </div>
        )
      )}
    </div>
  )
})

export const DiffView = memo(function DiffView({
  diffs,
  mode = 'unified',
  patchPath,
  revertPath,
  revertRoot,
  onReverted,
  onOpenLine,
  expandAll,
  onExpandAllChange
}: {
  diffs: DiffBlock[]
  mode?: DiffMode
  /**
   * The file the block belongs to. When set, each block offers a copy action
   * that writes that block alone out as a patch.
   */
  patchPath?: string
  /**
   * The file a block can be reverted in. Untracked files have no HEAD side, so
   * the Review tab leaves this unset for them.
   */
  revertPath?: string
  revertRoot?: string
  /** Called after a hunk was reverted, so the caller can reload its diff. */
  onReverted?: () => void
  /** Open the file this diff belongs to at a given line. */
  onOpenLine?: (line: number) => void
  /** Force every folded run open (`true`) or closed (`false`). */
  expandAll?: boolean
  /** Called when the reader takes over from the forced state. */
  onExpandAllChange?: (value: boolean | undefined) => void
}) {
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set())
  const [limitState, setLimitState] = useState<{ diffs: DiffBlock[]; limit: number }>(() => ({
    diffs,
    limit: DIFF_INITIAL_ROWS
  }))
  const rowLimit = limitState.diffs === diffs ? limitState.limit : DIFF_INITIAL_ROWS
  // The hunk patch shown in the confirmation, captured when the reader asked.
  const [pendingRevert, setPendingRevert] = useState<{ patch: string; root: string } | null>(null)
  const [reverting, setReverting] = useState(false)
  const [diffNode, setDiffNode] = useState<HTMLDivElement | null>(null)
  const [narrowDiff, setNarrowDiff] = useState(false)
  const showToast = useAppStore((state) => state.showToast)
  const t = useT()

  useLayoutEffect(() => {
    if (!diffNode) return
    const check = () => {
      const width = diffNode.clientWidth
      if (width > 0) setNarrowDiff(width <= 480)
    }
    check()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(check)
    observer.observe(diffNode)
    return () => observer.disconnect()
  }, [diffNode])

  const effectiveMode: DiffMode = mode === 'split' && narrowDiff ? 'unified' : mode

  const folded = useMemo(
    () => diffs.map((block, blockIndex) => foldDiff(block.rows, CONTEXT_LINES, String(blockIndex))),
    [diffs]
  )

  // A block with no added or removed line has nothing to patch.
  const patchable = useMemo(
    () => diffs.map((block) => block.rows.some((row) => row.kind === 'add' || row.kind === 'del')),
    [diffs]
  )

  // Every folded run of this diff, so the panel can open or close all of
  // them at once.
  const gapKeys = useMemo(
    () =>
      folded.flatMap((rows) =>
        rows
          .filter((row): row is Extract<DiffRow, { kind: 'gap' }> => row.kind === 'gap')
          .map((row) => row.key)
      ),
    [folded]
  )

  // The forced state wins over the runs the reader opened by hand.
  const effective = useMemo(() => {
    if (expandAll === undefined) return opened
    const next = new Set(opened)
    for (const key of gapKeys) {
      if (expandAll) next.add(key)
      else next.delete(key)
    }
    return next
  }, [expandAll, opened, gapKeys])

  const openSignatures = useMemo(
    () => folded.map((rows) => blockOpenSignature(rows, effective)),
    [folded, effective]
  )

  // Reuse each block's expanded row array while its own gap signature is unchanged
  // so toggling one fold in a multi-hunk file only re-renders that hunk.
  const blockCacheRef = useRef<{ folded: DiffRow[][]; sigs: string[]; blocks: DiffRow[][] } | null>(null)
  const displayedBlocks = useMemo(() => {
    const prev = blockCacheRef.current
    const next = folded.map((rows, index) => {
      const sig = openSignatures[index]
      if (sig === '') return rows
      if (prev && prev.folded === folded && prev.sigs[index] === sig) {
        return prev.blocks[index]
      }
      return displayRows(rows, effective)
    })
    blockCacheRef.current = { folded, sigs: openSignatures, blocks: next }
    return next
  }, [folded, openSignatures, effective])

  const splitCacheRef = useRef<{ blocks: DiffRow[][]; rows: SplitRow[][]; clippedIndex: number } | null>(null)
  const splitPage = useMemo(() => {
    if (effectiveMode !== 'split') return null
    const page = splitDiffPage(displayedBlocks, rowLimit)
    const prev = splitCacheRef.current
    const clippedIndex = page.hiddenRows > 0 ? page.visible.length - 1 : -1
    if (prev) {
      for (let i = 0; i < page.visible.length; i += 1) {
        if (i !== clippedIndex && i !== prev.clippedIndex && prev.blocks[i] === displayedBlocks[i] && prev.rows[i]) {
          page.visible[i] = prev.rows[i]
        }
      }
    }
    splitCacheRef.current = { blocks: displayedBlocks, rows: page.visible, clippedIndex }
    return page
  }, [effectiveMode, displayedBlocks, rowLimit])

  const unifiedPage = useMemo(() => {
    if (effectiveMode === 'split') return null
    let remaining = rowLimit
    let hiddenRows = 0
    const visible: { rows: DiffRow[]; blockIndex: number; sourceRows: DiffRow[] }[] = []
    for (let i = 0; i < displayedBlocks.length; i += 1) {
      const rows = displayedBlocks[i]
      if (remaining <= 0) {
        hiddenRows += rows.length
        continue
      }
      if (rows.length > remaining) {
        visible.push({ rows: rows.slice(0, remaining), blockIndex: i, sourceRows: folded[i] })
        hiddenRows += rows.length - remaining
        remaining = 0
      } else {
        visible.push({ rows, blockIndex: i, sourceRows: folded[i] })
        remaining -= rows.length
      }
    }
    return { visible, hiddenRows }
  }, [effectiveMode, displayedBlocks, folded, rowLimit])

  const hasContent = useMemo(() => folded.some((rows) => rows.length > 0), [folded])
  // A block is degraded when aligning the two sides would have cost more than
  // the pane may spend. Say so instead of painting an empty diff: "no rows"
  // must never read as "no changes".
  const degraded = useMemo(() => diffs.some((block) => block.degraded === true), [diffs])
  const degradedNote = degraded ? (
    <div className="diff__note">
      {t('This file has too many changed lines to compare line by line.')}
    </div>
  ) : null

  // Keep hunk callbacks stable across gap toggles so untouched memoized blocks
  // skip React reconciliation.
  const actionStateRef = useRef({
    expandAll,
    gapKeys,
    onExpandAllChange,
    folded,
    effective,
    patchPath,
    revertPath,
    revertRoot,
    showToast,
    t
  })
  actionStateRef.current = {
    expandAll,
    gapKeys,
    onExpandAllChange,
    folded,
    effective,
    patchPath,
    revertPath,
    revertRoot,
    showToast,
    t
  }

  const onToggleGap = useCallback((key: string) => {
    const { expandAll, gapKeys, onExpandAllChange } = actionStateRef.current
    if (expandAll !== undefined) {
      // The panel is forcing a state; a click on one run takes over from it.
      const next = new Set<string>(expandAll ? gapKeys : [])
      if (expandAll) {
        // Everything was open, so this one is closed and the rest stay open.
        next.delete(key)
      } else {
        // Everything was folded, so only this one opens.
        next.add(key)
      }
      setOpened(next)
      onExpandAllChange?.(undefined)
      return
    }
    setOpened((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const onCopyHunk = useCallback((blockIndex: number) => {
    const { folded: blocks, effective: openSet, patchPath: targetPath, showToast: toast, t: tr } = actionStateRef.current
    if (!targetPath) return
    const patch = hunkPatch(targetPath, patchRows(blocks[blockIndex] ?? [], openSet))
    if (!patch) {
      toast(tr('This block has no changes to copy'), 'warning')
      return
    }
    void navigator.clipboard.writeText(patch)
      .then(() => toast(tr('The hunk was copied')))
      .catch(() => toast(tr('The clipboard is not available'), 'error'))
  }, [])

  const onAskRevert = useCallback((blockIndex: number) => {
    const { folded: blocks, effective: openSet, revertPath: targetPath, revertRoot: root, showToast: toast, t: tr } = actionStateRef.current
    if (!targetPath || !root) return
    const patch = hunkPatch(targetPath, patchRows(blocks[blockIndex] ?? [], openSet))
    if (!patch) {
      toast(tr('This block has no changes to revert'), 'warning')
      return
    }
    setPendingRevert({ patch, root })
  }, [])

  const onOpenLineRef = useRef(onOpenLine)
  onOpenLineRef.current = onOpenLine
  const stableOpenLine = useCallback((line: number) => {
    onOpenLineRef.current?.(line)
  }, [])
  const blockOpenLine = onOpenLine ? stableOpenLine : undefined

  if (!hasContent) return degradedNote

  const confirmRevert = async () => {
    const target = pendingRevert
    if (!target || reverting) return
    setReverting(true)
    try {
      const result = await window.pi.git.applyPatch(target.patch, true, target.root)
      if (!result.ok) {
        showToast(result.error ?? t('The hunk could not be reverted'), 'error')
        return
      }
      setPendingRevert(null)
      showToast(t('The hunk was reverted'))
      onReverted?.()
    } catch {
      showToast(t('The hunk could not be reverted'), 'error')
    } finally {
      setReverting(false)
    }
  }

  const blockClassName = (blockIndex: number) =>
    (patchPath || revertPath) && patchable[blockIndex]
      ? 'diff__block diff__block--patchable'
      : 'diff__block'

  const confirmation = pendingRevert ? (
    <ConfirmDialog
      title={t('Revert this hunk')}
      body={t('Only this hunk is reverted. The other changes in this file stay as they are.')}
      confirmLabel={reverting ? 'Reverting…' : 'Revert'}
      confirmBusy={reverting}
      tone="danger"
      onCancel={() => {
        if (reverting) return
        setPendingRevert(null)
      }}
      onConfirm={() => void confirmRevert()}
    />
  ) : null

  if (splitPage) {
    const { visible, hiddenRows } = splitPage
    return (
      <>
        {degradedNote}
        <div ref={setDiffNode} className="diff diff--split">
          {visible.map((rows, blockIndex) => (
            <SplitDiffBlock
              key={blockKey(folded[blockIndex], blockIndex)}
              rows={rows}
              blockIndex={blockIndex}
              className={blockClassName(blockIndex)}
              openSignature={openSignatures[blockIndex]}
              canCopy={Boolean(patchPath) && patchable[blockIndex]}
              canRevert={Boolean(revertPath && revertRoot) && patchable[blockIndex]}
              reverting={reverting}
              onToggleGap={onToggleGap}
              onOpenLine={blockOpenLine}
              onCopyHunk={onCopyHunk}
              onAskRevert={onAskRevert}
            />
          ))}
          {hiddenRows > 0 ? (
            <button
              type="button"
              className="diff__gap"
              onClick={() => setLimitState({ diffs, limit: rowLimit + DIFF_ROW_STEP })}
            >
              <span className="diff__gap-label">
                {t('Show more')} ({formatNumber(hiddenRows)} {t('lines')})
              </span>
            </button>
          ) : null}
        </div>
        {confirmation}
      </>
    )
  }

  const { visible: visibleUnified, hiddenRows } = unifiedPage ?? { visible: [], hiddenRows: 0 }

  return (
    <>
      {degradedNote}
      <div ref={setDiffNode} className="diff">
        {visibleUnified.map(({ rows, blockIndex, sourceRows }) => (
          <UnifiedDiffBlock
            key={blockKey(sourceRows, blockIndex)}
            rows={rows}
            blockIndex={blockIndex}
            className={blockClassName(blockIndex)}
            openSignature={openSignatures[blockIndex]}
            canCopy={Boolean(patchPath) && patchable[blockIndex]}
            canRevert={Boolean(revertPath && revertRoot) && patchable[blockIndex]}
            reverting={reverting}
            onToggleGap={onToggleGap}
            onOpenLine={blockOpenLine}
            onCopyHunk={onCopyHunk}
            onAskRevert={onAskRevert}
          />
        ))}
        {hiddenRows > 0 ? (
          <button
            type="button"
            className="diff__gap"
            onClick={() => setLimitState({ diffs, limit: rowLimit + DIFF_ROW_STEP })}
          >
            <span className="diff__gap-label">
              {t('Show more')} ({formatNumber(hiddenRows)} {t('lines')})
            </span>
          </button>
        ) : null}
      </div>
      {confirmation}
    </>
  )
})
