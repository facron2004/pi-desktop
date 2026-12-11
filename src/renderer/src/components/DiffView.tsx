import { memo, useMemo, useState, type KeyboardEvent } from 'react'
import { ClipboardCopy, RotateCcw } from 'lucide-react'
import {
  CONTEXT_LINES,
  foldDiff,
  type DiffBlock,
  type DiffRow
} from '../lib/diff-fold'
import { rowIndexAfterKey } from '../lib/row-nav'
import { useAppStore } from '../store/useAppStore'
import { useT } from '../lib/i18n'
import { formatNumber } from '../lib/intl'
import { ConfirmDialog } from './ConfirmDialog'
import '../styles/diff-actions.css'

/** One line of a side-by-side diff. Either side may be empty. */
export interface SplitRow {
  left: { line: number | null; text: string; kind: 'del' | 'ctx' } | null
  right: { line: number | null; text: string; kind: 'add' | 'ctx' } | null
  /** Set when the row stands for a collapsed run of unchanged lines. */
  gap?: { count: number; key: string }
}

export type DiffMode = 'unified' | 'split'

/**
 * Pair the removed and added lines of a unified diff into two columns.
 *
 * The two sides are matched by position inside a change hunk, so a line that
 * was replaced shows up on the left and its replacement on the right.
 */
export function buildSplitDiff(rows: DiffRow[]): SplitRow[] {
  const result: SplitRow[] = []
  let index = 0

  while (index < rows.length) {
    const row = rows[index]
    if (row.kind === 'gap') {
      result.push({ left: null, right: null, gap: { count: row.hidden.length, key: row.key } })
      index += 1
      continue
    }
    if (row.kind === 'ctx') {
      result.push({
        left: { line: row.oldLine, text: row.text, kind: 'ctx' },
        right: { line: row.newLine, text: row.text, kind: 'ctx' }
      })
      index += 1
      continue
    }

    const removed: DiffRow[] = []
    const added: DiffRow[] = []
    while (index < rows.length && rows[index].kind === 'del') removed.push(rows[index++])
    while (index < rows.length && rows[index].kind === 'add') added.push(rows[index++])

    const height = Math.max(removed.length, added.length)
    for (let line = 0; line < height; line += 1) {
      result.push({
        left: removed[line]
          ? { line: removed[line].oldLine, text: removed[line].text, kind: 'del' }
          : null,
        right: added[line] ? { line: added[line].newLine, text: added[line].text, kind: 'add' } : null
      })
    }
  }

  return result
}

/**
 * Expand the gaps the reader has opened.
 *
 * The gap stays in place as a toggle, so a long run can be opened and closed
 * again without reloading the diff.
 */
function displayRows(rows: DiffRow[], opened: ReadonlySet<string>): DiffRow[] {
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
  const showToast = useAppStore((state) => state.showToast)
  const t = useT()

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

  const displayedBlocks = useMemo(
    () => folded.map((rows) => displayRows(rows, effective)),
    [folded, effective]
  )
  const splitBlocks = useMemo(
    () => (mode === 'split' ? displayedBlocks.map((rows) => buildSplitDiff(rows)) : []),
    [mode, displayedBlocks]
  )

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
  if (!hasContent) return degradedNote

  const toggle = (key: string) => {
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
  }

  // A line number becomes a link to the file itself, so a diff can be
  // followed into the code around it. `stops` is the block's roving Tab stop:
  // only the first line whose gutter belongs to the column takes it. `null`
  // marks a gutter the column does not visit — the old side of a split row is
  // click-only, because the new side is the line that still exists.
  const gutter = (line: number | null | undefined, stops?: { first: boolean } | null) => {
    if (!onOpenLine || line === null || line === undefined) {
      return <span className="diff__gutter">{line ?? ''}</span>
    }
    const keyboard = stops !== null
    const first = stops?.first ?? false
    if (stops) stops.first = false
    return (
      <button
        className="diff__gutter diff__gutter--link"
        data-diff-line={keyboard ? '' : undefined}
        tabIndex={keyboard && first ? 0 : -1}
        onClick={() => onOpenLine(line)}
        onKeyDown={keyboard ? walkDiffGutters : undefined}
        title={`${t('Open the file at line')} ${line}`}
        aria-label={`${t('Open the file at line')} ${line}`}
      >
        {line}
      </button>
    )
  }

  /** The same patch the copy action writes, built from the block as displayed. */
  const patchFor = (blockIndex: number, path: string) =>
    hunkPatch(path, patchRows(folded[blockIndex] ?? [], effective))

  const copyHunk = async (blockIndex: number) => {
    if (!patchPath) return
    const patch = patchFor(blockIndex, patchPath)
    if (!patch) {
      showToast(t('This block has no changes to copy'), 'warning')
      return
    }
    try {
      await navigator.clipboard.writeText(patch)
      showToast(t('The hunk was copied'))
    } catch {
      showToast(t('The clipboard is not available'), 'error')
    }
  }

  const askRevert = (blockIndex: number) => {
    if (!revertPath || !revertRoot) return
    const patch = patchFor(blockIndex, revertPath)
    if (!patch) {
      showToast(t('This block has no changes to revert'), 'warning')
      return
    }
    setPendingRevert({ patch, root: revertRoot })
  }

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

  // The actions belong to the block, so they sit outside the row grid and
  // work the same in both layouts.
  const hunkActions = (blockIndex: number) => {
    const copy = Boolean(patchPath) && patchable[blockIndex]
    const revert = Boolean(revertPath && revertRoot) && patchable[blockIndex]
    if (!copy && !revert) return null
    return (
      <div className="diff__hunk-actions">
        {copy ? (
          <button
            type="button"
            className="diff__hunk-copy"
            title={t('Copy this hunk as a patch')}
            aria-label={t('Copy this hunk as a patch')}
            onClick={() => void copyHunk(blockIndex)}
          >
            <ClipboardCopy size={11} />
            <span>{t('Copy this hunk')}</span>
          </button>
        ) : null}
        {revert ? (
          <button
            type="button"
            className="diff__hunk-copy diff__hunk-revert"
            disabled={reverting}
            title={t('Revert this hunk')}
            aria-label={t('Revert this hunk')}
            onClick={() => askRevert(blockIndex)}
          >
            <RotateCcw size={11} />
            <span>{t('Revert this hunk')}</span>
          </button>
        ) : null}
      </div>
    )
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

  if (mode === 'split') {
    let remaining = rowLimit
    let hiddenRows = 0
    const visibleSplit: { rows: SplitRow[]; blockIndex: number; sourceRows: DiffRow[] }[] = []
    for (let i = 0; i < splitBlocks.length; i += 1) {
      const rows = splitBlocks[i]
      if (remaining <= 0) {
        hiddenRows += rows.length
        continue
      }
      if (rows.length > remaining) {
        visibleSplit.push({ rows: rows.slice(0, remaining), blockIndex: i, sourceRows: folded[i] })
        hiddenRows += rows.length - remaining
        remaining = 0
      } else {
        visibleSplit.push({ rows, blockIndex: i, sourceRows: folded[i] })
        remaining -= rows.length
      }
    }

    return (
      <>
        {degradedNote}
        <div className="diff diff--split">
          {visibleSplit.map(({ rows, blockIndex, sourceRows }) => {
            const stops = { first: true }
            return (
              <div className={blockClassName(blockIndex)} key={blockKey(sourceRows, blockIndex)}>
                {hunkActions(blockIndex)}
                {rows.map((row) =>
                  row.gap ? (
                    <div className="diff__split" data-gap="true" key={`gap-${row.gap.key}`}>
                      <GapButton
                        count={row.gap.count}
                        open={effective.has(row.gap.key)}
                        onToggle={() => toggle(row.gap?.key ?? '')}
                      />
                    </div>
                  ) : (
                    <div className="diff__split" key={`${row.left?.line}-${row.right?.line}`}>
                      <div className="diff__side" data-kind={row.left?.kind ?? 'empty'}>
                        {gutter(row.left?.line, row.right?.line === null || row.right?.line === undefined ? stops : null)}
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
          })}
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

  let remaining = rowLimit
  let hiddenRows = 0
  const visibleUnified: { rows: DiffRow[]; blockIndex: number; sourceRows: DiffRow[] }[] = []
  for (let i = 0; i < displayedBlocks.length; i += 1) {
    const rows = displayedBlocks[i]
    if (remaining <= 0) {
      hiddenRows += rows.length
      continue
    }
    if (rows.length > remaining) {
      visibleUnified.push({ rows: rows.slice(0, remaining), blockIndex: i, sourceRows: folded[i] })
      hiddenRows += rows.length - remaining
      remaining = 0
    } else {
      visibleUnified.push({ rows, blockIndex: i, sourceRows: folded[i] })
      remaining -= rows.length
    }
  }

  return (
    <>
      {degradedNote}
      <div className="diff">
        {visibleUnified.map(({ rows, blockIndex, sourceRows }) => {
          const stops = { first: true }
          return (
            <div className={blockClassName(blockIndex)} key={blockKey(sourceRows, blockIndex)}>
              {hunkActions(blockIndex)}
              {rows.map((row) =>
                row.kind === 'gap' ? (
                  <div className="diff__row diff__row--gap" key={`gap-${row.key}`}>
                    <GapButton
                      count={row.hidden.length}
                      open={effective.has(row.key)}
                      onToggle={() => toggle(row.key)}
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
        })}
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
