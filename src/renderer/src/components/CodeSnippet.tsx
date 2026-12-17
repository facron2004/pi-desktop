import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { codeLineLimit } from '../lib/code-window'
import { highlightCode, readHighlightedCodeSync } from '../lib/highlight'
import { useT } from '../lib/i18n'
import { countLines } from '../lib/log-output'
import { useIsDark } from '../lib/theme'

/**
 * A block of source code with syntax highlighting and line numbers.
 *
 * The grammar is loaded on demand, so the plain text is shown first and
 * replaced once the highlighter is ready. Without a grammar the lines are
 * wrapped by hand, so the numbering still works.
 */
export const CodeSnippet = memo(function CodeSnippet({
  code,
  sourceLineCount,
  language,
  className = '',
  wrap = false,
  onHost,
  onReady,
  revealLine = 0,
  startLine = 1
}: {
  code: string
  /** Reuse the file viewer's count, which includes a final empty line. */
  sourceLineCount?: number
  /** The grammar to highlight with. Without one the code stays plain. */
  language?: string
  className?: string
  /**
   * Wrap the lines instead of scrolling sideways.
   *
   * A narrow column wraps: a long line stays whole and the gutter keeps
   * its rows. A wide surface scrolls, because there the line keeps its
   * shape.
   */
  wrap?: boolean
  /** Receives the element that holds the code, for scrolling to a line. */
  onHost?: (node: HTMLElement | null) => void
  /** Runs once the code is in the DOM, highlighted or not. */
  onReady?: () => void
  /** A line the reader asked to see. The window grows to include it. */
  revealLine?: number
  /**
   * The file line the first row is, 1-indexed. A read that started at an
   * offset keeps the file's own numbers in its gutter instead of counting
   * from 1.
   */
  startLine?: number
}) {
  const isDark = useIsDark()
  const t = useT()
  const [pages, setPages] = useState(1)
  const lineCount = useMemo(() => sourceLineCount === undefined
    ? countLines(code)
    : sourceLineCount - (code.endsWith('\n') ? 1 : 0), [code, sourceLineCount])
  const limit = codeLineLimit(lineCount, revealLine, pages)
  const windowed = limit < lineCount
  const langKey = language?.trim() || ''
  const shouldHighlight = !windowed && Boolean(code && langKey && langKey.toLowerCase() !== 'text')
  const syncHtml = shouldHighlight ? readHighlightedCodeSync(code, langKey, isDark) : null

  // The rendered code belongs to the text it was made from, so a new text
  // never shows the highlighting of the old one.
  const [rendered, setRendered] = useState<{
    code: string
    language: string
    isDark: boolean
    html: string
  } | null>(null)
  const html =
    syncHtml ??
    (rendered &&
    rendered.code === code &&
    rendered.language === langKey &&
    rendered.isDark === isDark
      ? rendered.html
      : null)
  const plainLines = useMemo(() => {
    if (html && !windowed) return []
    return code.split('\n', limit)
  }, [code, html, windowed, limit])

  // A page the reader opened belongs to the text they opened it on. Text that
  // arrives in pieces (a tool result's preview, then its full body) keeps it; a
  // different text starts at the first page.
  const previousCode = useRef(code)
  useEffect(() => {
    const previous = previousCode.current
    previousCode.current = code
    if (code.length < previous.length || !code.startsWith(previous.slice(0, 64))) setPages(1)
  }, [code])

  useEffect(() => {
    if (!shouldHighlight || readHighlightedCodeSync(code, langKey, isDark) !== null) return
    const controller = new AbortController()
    highlightCode(code, langKey, isDark, { signal: controller.signal })
      .then((markup) => {
        if (!controller.signal.aborted) setRendered({ code, language: langKey, isDark, html: markup })
      })
      .catch(() => {
        if (!controller.signal.aborted) setRendered(null)
      })
    return () => {
      controller.abort()
    }
  }, [code, langKey, isDark, shouldHighlight])

  useLayoutEffect(() => {
    onReady?.()
  }, [code, html, limit, onReady])

  // A read that began mid-file counts the gutter from that line, not from 1.
  const lineStart = Number.isFinite(startLine) && startLine > 1 ? Math.floor(startLine) : 1
  const counterStyle = lineStart > 1
    ? ({ '--snippet-line-start': String(lineStart - 1) } as CSSProperties)
    : undefined

  if (html && !windowed) {
    return (
      <div
        className={`snippet shiki-host${wrap ? ' snippet--wrap' : ''} ${className}`.trim()}
        ref={onHost}
        style={counterStyle}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    )
  }

  return (
    <>
      <pre
        className={`snippet snippet--plain${wrap ? ' snippet--wrap' : ''} ${className}`.trim()}
        ref={onHost}
        style={counterStyle}
      >
        {plainLines.map((text, index) => (
          // The same element is reused for the next block of code, so the line
          // itself is the stable part of the key and the index only keeps two
          // identical lines apart. The newline sits between the lines and not
          // inside one, so a wrapped block can lay the lines out as rows.
          <Fragment key={`${text}-${index}`}>
            <span className="line">{text}</span>
            {'\n'}
          </Fragment>
        ))}
      </pre>
      {windowed ? (
        <button type="button" className="snippet__more" onClick={() => setPages((current) => current + 1)}>
          {t('Show more')}
        </button>
      ) : null}
    </>
  )
})
