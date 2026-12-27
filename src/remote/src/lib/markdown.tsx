/**
 * The reply document, at phone width.
 *
 * The desktop has its own Markdown surface built for a wide reading column with
 * a live streaming tail. A phone reply is different work: the code block is the
 * thing the reader will want to copy, a table has to scroll instead of wrapping,
 * and a link has to leave the app. So this is a small renderer rather than a
 * shared component, and it is the one place the phone turns text into blocks.
 */
import { isValidElement, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Check, Copy, WrapText } from 'lucide-react'
import { useStreamingMarkdown } from '@renderer/lib/use-streaming-markdown'
import { OpenTableBlock } from '@renderer/components/conversation/OpenTableBlock'
import { renderMarkdown } from '@renderer/lib/markdown-render'
import {
  streamingTailFastPath,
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

function sliceCodeHead(code: string, limit: number): { totalLines: number; preview: string } {
  let count = 1
  let cut = -1
  let offset = 0
  while (true) {
    const newline = code.indexOf('\n', offset)
    if (newline < 0) break
    if (count === limit) cut = newline
    count += 1
    offset = newline + 1
  }
  return {
    totalLines: count,
    preview: cut < 0 ? code : code.slice(0, cut)
  }
}

export function CodeBlock({ code, language }: CodeBlockProps) {
  const [copyState, setCopyState] = useState<'idle' | 'done' | 'failed'>('idle')
  const [expanded, setExpanded] = useState(false)
  const [wrapped, setWrapped] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const { totalLines, preview } = useMemo(() => sliceCodeHead(code, CODE_PAGE_LINES), [code])
  const overflows = totalLines > CODE_PAGE_LINES
  const shown = overflows && !expanded ? preview : code

  useEffect(() => {
    return () => {
      if (copyTimer.current) clearTimeout(copyTimer.current)
    }
  }, [])

  const copy = useCallback(() => {
    void copyText(code).then((ok) => {
      if (copyTimer.current) clearTimeout(copyTimer.current)
      setCopyState(ok ? 'done' : 'failed')
      copyTimer.current = setTimeout(() => {
        copyTimer.current = undefined
        setCopyState('idle')
      }, 1_600)
    })
  }, [code])

  const copyLabel = copyState === 'done' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'
  const langLabel = language || 'code'

  return (
    <div className="m-code" data-code-block data-language={language || 'text'} data-wrap={wrapped || undefined}>
      <div className="m-code__head">
        <span className="m-code__lang">
          {langLabel}
          {totalLines > 1 ? <span className="m-code__count"> · {totalLines} 行</span> : null}
        </span>
        <span className="m-code__actions">
          <button
            type="button"
            className="m-code__tool"
            data-active={wrapped || undefined}
            aria-pressed={wrapped}
            aria-label={wrapped ? '取消自动换行' : '自动换行'}
            onClick={() => setWrapped((value) => !value)}
          >
            <WrapText size={13} aria-hidden="true" />
            <span>换行</span>
          </button>
          <button
            type="button"
            className="m-code__copy"
            data-copied={copyState === 'done' ? 'true' : undefined}
            data-failed={copyState === 'failed' ? 'true' : undefined}
            onClick={copy}
            aria-label={copyState === 'idle' ? '复制代码' : copyLabel}
          >
            {copyState === 'done' ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            <span>{copyLabel}</span>
          </button>
        </span>
      </div>
      <pre className="m-code__body">
        <code>{shown}</code>
      </pre>
      {overflows ? (
        <button type="button" className="m-code__more" onClick={() => setExpanded((value) => !value)}>
          {expanded ? '收起' : `展开剩余 ${totalLines - CODE_PAGE_LINES} 行`}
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
    // Every fenced or indented code block enters through `pre` — including
    // single-line language-less fences whose trailing `\n` is stripped here.
    if (isValidElement<{ className?: string; children?: ReactNode }>(children)) {
      const code = String(children.props.children ?? '').replace(/\n$/, '')
      const language = /language-([\w+#.-]+)/.exec(children.props.className ?? '')?.[1] ?? ''
      return <CodeBlock code={code} language={language} />
    }
    return <>{children}</>
  },
  code({ className, children }) {
    return <code className={className ? `m-md__code ${className}` : 'm-md__code'}>{children}</code>
  },
  table({ children }) {
    return (
      <div className="m-table-wrap">
        <table>{children}</table>
      </div>
    )
  },
  img({ src, alt }) {
    // `safeRemoteValue` replaces images with a text marker, so a live
    // <img> here is a closed HTML body an extension wrote. Show where it
    // pointed instead of fetching it with the phone's data plan.
    return <span className="m-md__image">{alt || src ? `图片：${alt || src}` : '图片'}</span>
  }
}

/** One parsed piece of the answer. */
const MarkdownBody = memo(function MarkdownBody({ text, streaming = false }: MarkdownProps) {
  // The same door the desktop uses: the parse is kept per answer, so a phone
  // that reconnects and re-renders its transcript parses nothing again. A live
  // tail is the one text that changes every frame, so it is parsed without
  // being kept — otherwise one answer's stream would evict the settled trees.
  return renderMarkdown(text, REMARK_PLUGINS, PHONE_COMPONENTS, !streaming)
})

export const Markdown = memo(function Markdown({ text, streaming = false }: MarkdownProps) {
  const split = useStreamingMarkdown(text, streaming)
  const finished = useMemo(
    () => split.blocks.map((block, index) => <MarkdownBody key={index} text={block} />),
    [split.blocks]
  )
  const tail = useMemo(
    () => (streaming ? streamingTailFastPath(split.tail) : { kind: 'markdown' as const }),
    [streaming, split.tail]
  )
  return (
    <div className="m-md" data-md>
      {finished}
      <PhoneTail path={tail} text={split.tail} streaming={streaming} />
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
function PhoneTail({ path, text, streaming }: { path: StreamingTailFastPath; text: string; streaming: boolean }) {
  if (!text) return null
  if (path.kind === 'fence') return <LiveCode code={path.code} language={path.language} />
  if (path.kind === 'indented') return <LiveCode code={path.code} hiddenLines={path.hiddenLines} />
  if (path.kind === 'table') {
    return (
      <div className="m-table-wrap">
        <OpenTableBlock table={path.table} />
      </div>
    )
  }
  return <MarkdownBody text={text} streaming={streaming} />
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
      {hidden > 0 ? <div className="m-code__hint">前面还有 {hidden} 行</div> : null}
    </div>
  )
}

export function inlineText(children: ReactNode): string {
  return typeof children === 'string' ? children : ''
}
