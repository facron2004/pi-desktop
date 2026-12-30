import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { Check, Copy, FileDiff, MessageSquarePlus, RefreshCw, X } from 'lucide-react'
import type { AppLanguage, GitCommit as GitCommitEntry } from '@shared/types'
import { useDialogFocus } from '../hooks/useDialogFocus'
import { formatClock, formatCommitMoment } from '../lib/format'
import {
  COMMIT_GRAPH_PAGE,
  COMMIT_GRAPH_ROW_HEIGHT,
  commitGraphLaneX,
  commitGraphWidth,
  detailOpenAfterPick,
  growCommitGraphLimit,
  hasOlderCommits,
  layoutCommitGraph,
  type CommitGraphRow
} from '../lib/commit-graph'
import { useT } from '../lib/i18n'
import { rowIndexAfterKey } from '../lib/row-nav'
import { useAppStore } from '../store/useAppStore'
import { CommitDetailDialog } from './CommitDetailDialog'
import '../styles/commit-history.css'

/** The lane palette in tokens.css; lanes cycle through it as they are opened. */
const LANE_COLORS = 6
/** The graph column never gets narrower than its header needs. */
const MIN_GRAPH_WIDTH = 96

function laneColor(color: number): string {
  return `var(--graph-lane-${color % LANE_COLORS})`
}

/**
 * One row's lanes, dots and curves.
 *
 * Every row draws its own half of the graph: the vertical lines that pass
 * through it, the curves that arrive at its dot, the dot itself, and the
 * curves that leave the dot for a parent. Splitting at the row boundary is
 * what lets a row be a plain 42px box in the list and still line up with the
 * row above and below it.
 */
function GraphCell({ row, width }: { row: CommitGraphRow; width: number }) {
  const half = COMMIT_GRAPH_ROW_HEIGHT / 2
  const bottom = COMMIT_GRAPH_ROW_HEIGHT
  const x = commitGraphLaneX
  return (
    <svg
      className="change-graph__lane"
      width={width}
      height={COMMIT_GRAPH_ROW_HEIGHT}
      viewBox={`0 0 ${width} ${COMMIT_GRAPH_ROW_HEIGHT}`}
      aria-hidden="true"
      focusable="false"
    >
      {row.through.map((edge) => (
        <line
          key={`through-${edge.lane}`}
          className="change-graph__edge"
          x1={x(edge.lane)}
          x2={x(edge.lane)}
          y1={0}
          y2={bottom}
          style={{ color: laneColor(edge.color) }}
        />
      ))}
      {row.continues ? (
        <line
          className="change-graph__edge"
          x1={x(row.lane)}
          x2={x(row.lane)}
          y1={0}
          y2={half}
          style={{ color: laneColor(row.color) }}
        />
      ) : null}
      {row.incoming.map((edge) => (
        <path
          key={`incoming-${edge.lane}`}
          className="change-graph__edge"
          d={`M ${x(edge.lane)} 0 C ${x(edge.lane)} ${half - 11}, ${x(row.lane)} ${half - 10}, ${x(row.lane)} ${half}`}
          style={{ color: laneColor(edge.color) }}
        />
      ))}
      {row.merge ? (
        <circle
          className="change-graph__ring"
          cx={x(row.lane)}
          cy={half}
          r={3.6}
          style={{ color: laneColor(row.color) }}
        />
      ) : (
        <circle
          className="change-graph__dot"
          cx={x(row.lane)}
          cy={half}
          r={3.6}
          style={{ color: laneColor(row.color) }}
        />
      )}
      {row.outgoing.map((edge, index) =>
        edge.lane === row.lane ? (
          <line
            key={`outgoing-${index}`}
            className="change-graph__edge"
            x1={x(row.lane)}
            x2={x(row.lane)}
            y1={half}
            y2={bottom}
            style={{ color: laneColor(edge.color) }}
          />
        ) : (
          <path
            key={`outgoing-${index}`}
            className="change-graph__edge"
            d={`M ${x(row.lane)} ${half} C ${x(row.lane)} ${half + 11}, ${x(edge.lane)} ${half + 10}, ${x(edge.lane)} ${bottom}`}
            style={{ color: laneColor(edge.color) }}
          />
        )
      )}
    </svg>
  )
}

/**
 * The floating change graph opened from the task rail's 「Change graph」 row.
 *
 * The dialog is a master-detail of the repository's history: one row per
 * commit, with the branch lanes drawn in the first column and every ref that
 * points at the commit as a chip before its subject. Selecting a row keeps the
 * dialog where it is and answers the commit on the detail strip below — who
 * wrote it, when, its hash, its parent — so reading history does not open a
 * dialog per commit. The strip's two controls are its whole set: one opens the
 * commit's files and diffs (`CommitDetailDialog`), the other puts a reference
 * to the commit in the composer so the next prompt can point at it.
 */
export function CommitHistoryDialog({ onClose }: { onClose: () => void }) {
  const t = useT()
  const [expectedRoot] = useState(() => useAppStore.getState().workspace?.path ?? '')
  const language = useAppStore((state) => state.settings.language) as AppLanguage
  const git = useAppStore((state) => (state.workspace?.path === expectedRoot ? state.git : undefined))
  const showToast = useAppStore((state) => state.showToast)
  const dialogRef = useRef<HTMLDivElement>(null)
  useDialogFocus(dialogRef, onClose)

  const [commits, setCommits] = useState<GitCommitEntry[]>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  // The strip below the list starts closed: opening the graph shows the history,
  // not one commit. A press on a row answers that commit; pressing the picked
  // row again puts the strip away without moving the keyboard column.
  const [detailOpen, setDetailOpen] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)
  const [detailHash, setDetailHash] = useState<string | null>(null)
  const requestId = useRef(0)
  const copyTimer = useRef<number | null>(null)
  const commitsRef = useRef(commits)
  commitsRef.current = commits
  // The window the graph has read. A repository's older history is one page
  // further: the footer's press (or scrolling to the end) widens the same read,
  // so the lanes stay one continuous drawing.
  const [limit, setLimit] = useState(COMMIT_GRAPH_PAGE)

  const loadHistory = useCallback(async () => {
    if (!expectedRoot) return
    const request = ++requestId.current
    setLoading(true)
    setError(false)
    try {
      const list = await window.pi.git.changeGraph(limit, expectedRoot)
      if (request !== requestId.current) return
      setCommits(list)
      // The newest commit answers on the detail strip until the reader picks
      // another one; a refresh keeps the row that was already picked.
      setSelected((current) =>
        list.some((commit) => commit.fullHash === current) ? current : (list[0]?.fullHash ?? null)
      )
    } catch {
      if (request !== requestId.current) return
      if (commitsRef.current && commitsRef.current.length > 0) {
        showToast(t('The recent commits could not be read.'), 'error')
      } else {
        setError(true)
        setCommits(undefined)
      }
    } finally {
      if (request === requestId.current) setLoading(false)
    }
  }, [expectedRoot, limit, showToast, t])

  useEffect(() => {
    void loadHistory()
  }, [loadHistory])

  /** The window may still hide older commits; the footer and the end of the list ask for them. */
  const canLoadOlder = Boolean(commits && hasOlderCommits(commits.length, limit))
  const loadOlder = useCallback(() => {
    if (loading) return
    setLimit((current) => growCommitGraphLimit(current))
  }, [loading])
  /** Scrolling to the end is the same request as the footer's press. */
  const onRowsScroll = (event: React.UIEvent<HTMLUListElement>) => {
    if (!canLoadOlder) return
    const rows = event.currentTarget
    if (rows.scrollTop + rows.clientHeight < rows.scrollHeight - 160) return
    loadOlder()
  }

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    }
  }, [])

  const graphRows = useMemo(() => layoutCommitGraph(commits ?? []), [commits])
  const laneWidth = useMemo(
    () => Math.max(MIN_GRAPH_WIDTH, commitGraphWidth(graphRows)),
    [graphRows]
  )
  const selectedCommit = commits?.find((commit) => commit.fullHash === selected)
  const parentHash = selectedCommit?.parents[0]
  // Times are read when the dialog opens; the list is a snapshot of the log.
  const now = useMemo(() => new Date(), [])

  const copyHash = async (hash: string, key: string) => {
    try {
      await navigator.clipboard.writeText(hash)
      setCopied(key)
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => setCopied(null), 1400)
    } catch {
      showToast(t('The clipboard is not available'), 'error')
    }
  }

  const copyButton = (hash: string, label: string, key: string) => (
    <button
      type="button"
      className="change-graph__copy"
      data-copied={copied === key || undefined}
      title={copied === key ? t('Copied') : t(label)}
      aria-label={copied === key ? t('Copied') : t(label)}
      onClick={() => void copyHash(hash, key)}
    >
      {copied === key ? <Check size={12} /> : <Copy size={12} />}
    </button>
  )

  const addToContext = () => {
    if (!selectedCommit) return
    useAppStore
      .getState()
      .insertIntoComposer(`commit ${selectedCommit.hash} — ${selectedCommit.subject}`)
    showToast(t('Added to the composer'))
  }

  /** A press opens this row’s detail; the picked row pressed again puts it away. */
  const pickCommit = (hash: string) => {
    setDetailOpen(detailOpenAfterPick(detailOpen, hash, selected))
    setSelected(hash)
  }

  const onListKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const target = event.target
    if (!(target instanceof HTMLElement) || !target.matches('[data-commit-row]')) return
    if (event.key === 'Enter') {
      const commit = commits?.find((entry) => entry.fullHash === target.dataset.commitRow)
      if (!commit) return
      event.preventDefault()
      setDetailHash(commit.hash)
      return
    }
    if (event.key === ' ') {
      const hash = target.dataset.commitRow
      if (!hash) return
      event.preventDefault()
      pickCommit(hash)
      return
    }
    // The arrows move between rows and select the one they land on; the detail
    // strip is the reader's own press to open, so walking the list never draws
    // it (Enter still opens the whole commit).
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-commit-row]')]
    const next = rowIndexAfterKey(event.key, rows.indexOf(target), rows.length)
    if (next === undefined) return
    event.preventDefault()
    rows[next].focus()
    const key = rows[next].dataset.commitRow
    if (key) setSelected(key)
  }

  const body = !git ? (
    <p className="commit__history-state change-graph__state" role="status">{t('Reading Git status')}</p>
  ) : !git.isRepo ? (
    <p className="commit__history-state change-graph__state">{t('This folder is not a git repository.')}</p>
  ) : error ? (
    <div className="change-graph__state" role="alert">
      <span>{t('The recent commits could not be read.')}</span>{' '}
      <button type="button" className="btn btn--sm" onClick={() => void loadHistory()}>
        {t('Try again')}
      </button>
    </div>
  ) : !commits ? (
    <p className="commit__history-state change-graph__state">{t('Reading recent commits…')}</p>
  ) : commits.length === 0 ? (
    <p className="commit__history-state change-graph__state">{t('This repository has no commits yet.')}</p>
  ) : (
    <>
      <div
        className="change-graph__table"
        style={
          {
            '--change-graph-lanes': `${laneWidth}px`,
            '--change-graph-row': `${COMMIT_GRAPH_ROW_HEIGHT}px`
          } as CSSProperties
        }
      >
        <div className="change-graph__head" aria-hidden="true">
          <span>{t('Graph')}</span>
          <span>{t('Commit message')}</span>
          <span>{t('Time')}</span>
          <span>{t('Author')}</span>
          <span>{t('Commit')}</span>
        </div>
        <ul
          className="change-graph__rows"
          role="listbox"
          aria-label={t('Change graph')}
          onKeyDown={onListKeyDown}
          onScroll={onRowsScroll}
        >
          {commits.map((commit, index) => {
            const active = commit.fullHash === selected
            return (
              <li
                key={commit.fullHash}
                role="option"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                data-commit-row={commit.fullHash}
                data-selected={active || undefined}
                className="change-graph__row"
                onClick={() => pickCommit(commit.fullHash)}
                onDoubleClick={() => setDetailHash(commit.hash)}
              >
                <GraphCell row={graphRows[index]} width={laneWidth} />
                <span className="change-graph__subject">
                  {commit.refs.map((ref) => (
                    <span
                      key={`${ref.kind}:${ref.name}`}
                      className="change-graph__ref"
                      data-kind={ref.kind}
                      title={ref.name}
                    >
                      {ref.name}
                    </span>
                  ))}
                  <span className="change-graph__message" title={commit.subject}>
                    {commit.subject}
                  </span>
                </span>
                <time className="change-graph__time" dateTime={new Date(commit.date).toISOString()}>
                  {formatClock(commit.date, now, language)}
                </time>
                <span className="change-graph__author" title={commit.author}>
                  {commit.author}
                </span>
                <span className="change-graph__hash">{commit.hash}</span>
              </li>
            )
          })}
        </ul>
        {loading && canLoadOlder ? (
          <div className="change-graph__state" role="status">
            {t('Reading recent commits…')}
          </div>
        ) : null}
      </div>
      {selectedCommit && detailOpen ? (
        <div className="change-graph__detail">
          <div className="change-graph__detail-head">
            <h3 className="change-graph__detail-title" title={selectedCommit.subject}>
              {selectedCommit.subject}
            </h3>
            <div className="change-graph__detail-actions">
              <button
                type="button"
                className="change-graph__action"
                title={t('View changes')}
                onClick={() => setDetailHash(selectedCommit.hash)}
              >
                <FileDiff size={14} aria-hidden="true" />
                <span>{t('View changes')}</span>
              </button>
              <button
                type="button"
                className="change-graph__action change-graph__action--primary"
                title={t('Add to context')}
                onClick={addToContext}
              >
                <MessageSquarePlus size={14} aria-hidden="true" />
                <span>{t('Add to context')}</span>
              </button>
            </div>
          </div>
          <div className="change-graph__fields">
            <div className="change-graph__field">
              <span className="change-graph__label">{t('Author')}</span>
              <span className="change-graph__value">{selectedCommit.author}</span>
            </div>
            <div className="change-graph__field">
              <span className="change-graph__label">{t('Commit')}</span>
              <span className="change-graph__value change-graph__value--mono">
                {selectedCommit.hash}
                {copyButton(selectedCommit.fullHash, 'Copy the hash', selectedCommit.fullHash)}
              </span>
            </div>
            <div className="change-graph__field">
              <span className="change-graph__label">{t('Time')}</span>
              <span className="change-graph__value">{formatCommitMoment(selectedCommit.date)}</span>
            </div>
            <div className="change-graph__field">
              <span className="change-graph__label">{t('Parent')}</span>
              <span className="change-graph__value change-graph__value--mono">
                {parentHash ? (
                  <>
                    {parentHash.slice(0, 7)}
                    {copyButton(parentHash, 'Copy the hash', parentHash)}
                  </>
                ) : (
                  '—'
                )}
              </span>
            </div>
          </div>
        </div>
      ) : null}
    </>
  )

  return (
    <>
      {createPortal(
        <div className="modal-layer" onMouseDown={onClose}>
        <div
          ref={dialogRef}
          className="modal modal--change-graph"
          role="dialog"
          aria-modal="true"
          aria-labelledby="change-graph-title"
          tabIndex={-1}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div className="modal__head">
            <h2 id="change-graph-title" className="modal__title">
              {t('Change graph')}
            </h2>
            <div className="change-graph__actions">
              <button
                type="button"
                className="icon-btn"
                disabled={loading}
                aria-busy={loading || undefined}
                title={t(loading ? 'Refreshing…' : 'Refresh recent commits')}
                aria-label={t(loading ? 'Refreshing…' : 'Refresh recent commits')}
                onClick={() => void loadHistory()}
              >
                <RefreshCw size={14} className={loading ? 'spin' : undefined} />
              </button>
              <button
                type="button"
                className="icon-btn"
                title={t('Close')}
                aria-label={t('Close')}
                onClick={onClose}
              >
                <X size={14} />
              </button>
            </div>
          </div>
          <div className="modal__body change-graph">{body}</div>
        </div>
      </div>,
        document.body
      )}

      {detailHash ? <CommitDetailDialog hash={detailHash} onClose={() => setDetailHash(null)} /> : null}
    </>
  )
}
