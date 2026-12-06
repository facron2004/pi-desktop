/**
 * The reply document, at phone width.
 *
 * The desktop has its own Markdown surface built for a wide reading column with
 * a live streaming tail. A phone reply is different work: the code block is the
 * thing the reader will want to copy, a table has to scroll instead of wrapping,
 * and a link has to leave the app. So this is a small renderer rather than a
 * shared component, and it is the one place the phone turns text into blocks.
 */
import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Check, Copy } from 'lucide-react'
import { renderMarkdown } from '@renderer/lib/markdown-render'
import {
  splitStreamingMarkdown,
  streamingTailFastPath,
  type OpenTableTail,
  type StreamingTailFastPath
} from '@renderer/lib/streaming-markdown'
import { lastLines, lineCountAfterAppend, countLines } from '@renderer/lib/log-output'
import { copyText } from './mobile'

const REMARK_PLUGINS = [remarkGfm]

/** Long fenced blocks are paged: a 600-line build log must not mount at once. */
const CODE_PAGE_LINES = 120

interface CodeBlockProps {
  code: string
  language: string
}

export function CodeBlock({ code, language }: CodeBlockProps) {
  const [copied, setCopied] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const lines = code.split('\n')
  const overflows = lines.length > CODE_PAGE_LINES
  const shown = overflows && !expanded ? lines.slice(0, CODE_PAGE_LINES).join('\n') : code

  const copy = useCallback(() => {
    void copyText(code).then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1_600)
    })
  }, [code])

  return (
    <div className="m-code" data-code-block data-language={language || 'text'}>
      <div className="m-code__head">
        <span className="m-code__lang">{language || 'code'}</span>
        <button type="button" className="m-code__copy" onClick={copy} aria-label="复制代码">
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="m-code__body">
        <code>{shown}</code>
      </pre>
      {overflows ? (
        <button type="button" className="m-code__more" onClick={() => setExpanded((value) => !value)}>
          {expanded ? '收起' : `展开剩余 ${lines.length - CODE_PAGE_LINES} 行`}
        </button>
      ) : null}
    </div>
  )
}

interface MarkdownProps {
  text: string
  /** Whether this answer is still being written. */
  streaming?: boolean
}

/**
 * The phone's renderers.
 *
 * One map, defined once: `renderMarkdown` keeps the parsed tree per (plugin set,
 * text), so the components object is not part of any cache key but the plugin
 * array is — and both must keep their identity across renders. Exported so the
 * audit (`scripts/perf/remote-render.mjs`) can draw a corpus through both
 * pipelines with the phone's own components and compare the HTML.
 */
export const PHONE_COMPONENTS: Components = {
  a({ href, children }) {
    return (
      <a href={href} target="_blank" rel="noreferrer noopener">
        {children}
      </a>
    )
  },
  pre({ children }) {
    // The `code` renderer below owns the block surface; a <pre> wrapper
    // would add a second scroll box around the same text.
    return <>{children}</>
  },
  code({ className, children }) {
    const text = String(children ?? '').replace(/\n$/, '')
    const language = /language-([\w+#.-]+)/.exec(className ?? '')?.[1] ?? ''
    if (language || text.includes('\n')) {
      return <CodeBlock code={text} language={language} />
    }
    return <code className="m-md__code">{children}</code>
  },
  img({ src, alt }) {
    // `safeRemoteValue` replaces images with a text marker, so a live
    // <img> here is a closed HTML body an extension wrote. Show where it
    // pointed instead of fetching it with the phone's data plan.
    return <span className="m-md__image">{alt || src ? `图片：${alt || src}` : '图片'}</span>
  }
}

/** One parsed piece of the answer. */
const MarkdownBody = memo(function MarkdownBody({ text }: MarkdownProps) {
  // The same door the desktop uses: the parse is kept per answer, so a phone
  // that reconnects and re-renders its transcript parses nothing again.
  return renderMarkdown(text, REMARK_PLUGINS, PHONE_COMPONENTS)
})

export const Markdown = memo(function Markdown({ text, streaming = false }: MarkdownProps) {
  // A streamed answer grows, and parsing the whole text again on every frame
  // is quadratic in its length: the phone paid 102 ms of parsing for a 5.6 KB
  // answer where the desktop's split paid 19 ms. The split keeps the finished
  // blocks parsed once and re-parses only the live tail — the same shape the
  // desktop uses. The renderer draws no wrapper of its own, so the blocks stay
  // direct children of `.m-md` and the answer looks exactly as it did.
  const split = useMemo(() => splitStreamingMarkdown(text), [text])
  const tail = useMemo(
    () => (streaming ? streamingTailFastPath(split.tail) : { kind: 'markdown' as const }),
    [streaming, split.tail]
  )
  return (
    <div className="m-md" data-md>
      {split.blocks.map((block, index) => (
        <MarkdownBody key={index} text={block} />
      ))}
      <PhoneTail path={tail} text={split.tail} />
    </div>
  )
})

/**
 * A tail Markdown would re-parse whole on every frame. The phone draws the
 * same shapes the desktop does: the open fence and indented code as text, the
 * table as a table. A streaming log shows its last page, because the new lines
 * are the ones being written.
 *
 * Only while the answer is streaming: a settled reply's last block is also in
 * the tail, and a fast path drawing it would be the final rendering — a
 * table's cells would never be parsed as Markdown, and an indented block would
 * keep only its last page.
 */
function PhoneTail({ path, text }: { path: StreamingTailFastPath; text: string }) {
  if (!text) return null
  if (path.kind === 'fence') return <LiveCode code={path.code} language={path.language} />
  if (path.kind === 'indented') return <LiveCode code={path.code} hiddenLines={path.hiddenLines} />
  if (path.kind === 'table') return <PhoneTable table={path.table} />
  return <MarkdownBody text={text} />
}

function LiveCode({ code, language, hiddenLines }: { code: string; language?: string; hiddenLines?: number }) {
  const counted = useRef({ text: '', lines: 0 })
  const lines = useMemo(() => {
    if (hiddenLines !== undefined) return hiddenLines + Math.min(CODE_PAGE_LINES, countLines(code))
    const previous = counted.current
    const next = previous.text.length > 0
      && code.length >= previous.text.length
      && code.slice(previous.text.length - Math.min(32, previous.text.length), previous.text.length)
        === previous.text.slice(-Math.min(32, previous.text.length))
      ? lineCountAfterAppend(previous.text.endsWith('\n'), previous.lines, code.slice(previous.text.length))
      : countLines(code)
    counted.current = { text: code, lines: next }
    return next
  }, [code, hiddenLines])
  const hidden = hiddenLines ?? Math.max(0, lines - CODE_PAGE_LINES)
  const shown = hidden > 0 ? lastLines(code, CODE_PAGE_LINES) : code
  return (
    <div className="m-code" data-code-block data-language={language || 'text'}>
      <div className="m-code__head">
        <span className="m-code__lang">{language || 'code'}</span>
      </div>
      <pre className="m-code__body">
        <code>{shown}</code>
      </pre>
      {hidden > 0 ? <div className="m-code__more">前面还有 {hidden} 行</div> : null}
    </div>
  )
}

const PhoneTable = memo(function PhoneTable({ table }: { table: OpenTableTail }) {
  const signature = `${table.rows.length}\u0000${table.rows[table.rows.length - 1]?.join('\u0001') ?? ''}`
  const body = useMemo(
    () => table.rows.map((row, index) => (
      <tr key={index}>
        {row.map((cell, cellIndex) => (
          <td key={cellIndex} align={table.aligns[cellIndex]}>{cell}</td>
        ))}
      </tr>
    )),
    // Finished rows stay mounted while the last cell is still being typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [signature]
  )
  return (
    <table>
      <thead>
        <tr>
          {table.header.map((cell, index) => (
            <th key={index} align={table.aligns[index]}>{cell}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {body}
        {table.live ? (
          <tr>
            {table.live.map((cell, index) => (
              <td key={index} align={table.aligns[index]}>{cell}</td>
            ))}
          </tr>
        ) : null}
      </tbody>
    </table>
  )
})

export function inlineText(children: ReactNode): string {
  return typeof children === 'string' ? children : ''
}
