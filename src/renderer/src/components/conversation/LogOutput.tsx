import { useEffect, useMemo, useRef, useState } from 'react'
import { useT } from '../../lib/i18n'
import { formatNumber } from '../../lib/intl'
import { splitLog } from '../../lib/log-output'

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
  let index = text.endsWith('\n') ? text.length - 2 : text.length - 1
  let linesFound = 0
  let startOffset = 0
  for (; index >= 0; index -= 1) {
    if (text.charCodeAt(index) === 10) {
      linesFound += 1
      if (linesFound >= limit) {
        startOffset = index + 1
        break
      }
    }
  }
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
export function LogOutput({ text, pageSize = 200, className, lineCount, follow = false }: LogOutputProps) {
  const t = useT()
  const [pages, setPages] = useState(1)
  const [tail, setTail] = useState(false)
  // The reader left the live tail by asking for the first lines. The flag is
  // separate from `tail` so the log can keep following until that press, and
  // can resume following from its own "Jump to latest" control.
  const [leftTail, setLeftTail] = useState(false)
  const previousText = useRef(text)
  const previousLength = useRef(text.length)
  const effectivePageSize = Math.max(1, Math.floor(pageSize))

  // A growing result keeps its opened pages; a different result starts over.
  // A caller that already counted the lines is appending, so the length is
  // enough — `startsWith` would read the whole log on every chunk.
  useEffect(() => {
    if (lineCount !== undefined) {
      if (text.length < previousLength.current) {
        setPages(1)
        setTail(false)
        setLeftTail(false)
      }
    } else if (!text.startsWith(previousText.current)) {
      setPages(1)
      setTail(false)
      setLeftTail(false)
    }
    previousText.current = text
    previousLength.current = text.length
  }, [text, lineCount])

  const page = useMemo(
    () => splitLog(text, effectivePageSize * pages, lineCount),
    [text, effectivePageSize, pages, lineCount]
  )
  const showTail = (tail || (follow && !leftTail)) && page.totalLines > effectivePageSize
  const tailView = useMemo(
    () => (showTail ? sliceLogTail(text, effectivePageSize, page.totalLines) : null),
    [showTail, text, effectivePageSize, page.totalLines]
  )
  const nextPage = Math.min(effectivePageSize, page.hiddenLines)

  return (
    <div className="log-output">
      <pre className={`tool__pre${className ? ` ${className}` : ''}`}>
        {tailView ? tailView.text : page.visibleText}
      </pre>
      {tailView ? (
        <div className="log-output__actions">
          <span className="log-output__range">
            {formatNumber(tailView.startLine)}–{formatNumber(page.totalLines)} /{' '}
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
