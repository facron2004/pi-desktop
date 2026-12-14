import { useEffect, useMemo, useRef, useState } from 'react'
import { useT } from '../../lib/i18n'
import { formatNumber } from '../../lib/intl'
import { logTailOffset, splitLog } from '../../lib/log-output'

export interface LogOutputProps {
  text: string
  /** Lines rendered per page. Defaults to 200. */
  pageSize?: number
  /** Extra class for the `<pre>`, e.g. `tool__error`. */
  className?: string
  /**
   * Line count of `text` when the caller already keeps it. An open log then
   * stops at the page boundary instead of walking every earlier line.
   */
  lineCount?: number
  /** Only the terminal delta stream guarantees that earlier text is unchanged. */
  appendOnly?: boolean
  /**
   * Follow a live command's output: show the newest page and keep following as
   * it grows. "Show first lines" is how the reader leaves the tail, and "Jump to
   * latest" is how they come back. A finished log ignores this unless the reader
   * already asked for the tail.
   */
  follow?: boolean
}

/**
 * Extract the last `maxLines` lines of `text` without splitting the full log
 * into an array, so the tail view stays bounded in DOM and memory.
 */
export function sliceLogTail(
  text: string,
  maxLines: number,
  totalLines: number
): { text: string; startLine: number } {
  const limit = Math.max(1, Math.floor(maxLines))
  if (totalLines <= limit || text.length === 0) return { text, startLine: 1 }
  const startOffset = logTailOffset(text, limit)
  if (!startOffset) return { text, startLine: 1 }
  return {
    text: text.slice(startOffset),
    startLine: totalLines - limit + 1
  }
}

/**
 * A long text rendered as a page of lines.
 *
 * Only the visible page is in the DOM; "Show N more lines" adds the next
 * page, and "Show end" jumps to a bounded view of the tail where build and
 * test failures usually appear. A page is one `<pre>`, so the text stays
 * selectable and copyable — splitting it into one element per line would break
 * copying across lines.
 */
export function LogOutput({ text, pageSize = 200, className, lineCount, appendOnly = false, follow = false }: LogOutputProps) {
  const t = useT()
  const [pages, setPages] = useState(1)
  const [tail, setTail] = useState(false)
  // The reader left the live tail by asking for the first lines. The flag is
  // separate from `tail` so the log can keep following until that press, and
  // can resume following from its own "Jump to latest" control.
  const [leftTail, setLeftTail] = useState(false)
  const previousText = useRef(text)
  const effectivePageSize = Math.max(1, Math.floor(pageSize))

  // A growing result keeps its opened pages; a different result starts over.
  // A line count alone says nothing about whether a tool replaced its output.
  // Only skip the prefix comparison for append-only terminal deltas.
  useEffect(() => {
    if (appendOnly ? text.length < previousText.current.length : !text.startsWith(previousText.current)) {
      setPages(1)
      setTail(false)
      setLeftTail(false)
    }
    previousText.current = text
  }, [text, appendOnly])

  const wantsTail = tail || (follow && !leftTail)
  const page = useMemo(() => {
    // Following the tail should not rescan every page the reader opened at
    // the head. A missing boundary also detects a stale count on a short log.
    if (wantsTail && lineCount !== undefined && lineCount > effectivePageSize) {
      const end = sliceLogTail(text, effectivePageSize, lineCount)
      if (end.startLine > 1) {
        return { visibleText: end.text, startLine: end.startLine, totalLines: lineCount, hiddenLines: 0 }
      }
    }
    const head = splitLog(text, effectivePageSize * pages, lineCount)
    if (wantsTail && head.totalLines > effectivePageSize) {
      const end = sliceLogTail(text, effectivePageSize, head.totalLines)
      return { ...head, visibleText: end.text, startLine: end.startLine }
    }
    return { ...head, startLine: 1 }
  }, [text, effectivePageSize, pages, lineCount, wantsTail])
  const nextPage = Math.min(effectivePageSize, page.hiddenLines)

  return (
    <div className="log-output">
      <pre className={`tool__pre${className ? ` ${className}` : ''}`}>
        {page.visibleText}
      </pre>
      {page.startLine > 1 ? (
        <div className="log-output__actions">
          <span className="log-output__range">
            {formatNumber(page.startLine)}–{formatNumber(page.totalLines)} /{' '}
            {formatNumber(page.totalLines)} {t('lines')}
          </span>
          <button
            type="button"
            className="tool__more log-output__tail"
            onClick={() => {
              setTail(false)
              setPages(1)
              setLeftTail(true)
            }}
          >
            {t('Show first lines')}
          </button>
        </div>
      ) : page.hiddenLines > 0 ? (
        <div className="log-output__actions">
          <button
            type="button"
            className="tool__more log-output__more"
            onClick={() => setPages((current) => current + 1)}
          >
            {page.hiddenLines > effectivePageSize
              ? `${t('Show')} ${formatNumber(nextPage)} ${t('of')} ${formatNumber(page.hiddenLines)} ${t('more lines')}`
              : `${t('Show')} ${formatNumber(nextPage)} ${t('more lines')}`}
          </button>
          {follow && leftTail ? (
            <button
              type="button"
              className="tool__more log-output__tail"
              onClick={() => setLeftTail(false)}
            >
              {t('Jump to latest')}
            </button>
          ) : (
            <button
              type="button"
              className="tool__more log-output__tail"
              onClick={() => setTail(true)}
            >
              {t('Show end')}
            </button>
          )}
        </div>
      ) : null}
    </div>
  )
}
