/**
 * The reply document, at phone width.
 *
 * The desktop has its own Markdown surface built for a wide reading column with
 * a live streaming tail. A phone reply is different work: the code block is the
 * thing the reader will want to copy, a table has to scroll instead of wrapping,
 * and a link has to leave the app. So this is a small renderer rather than a
 * shared component, and it is the one place the phone turns text into blocks.
 */
import { memo, useCallback, useMemo, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Check, Copy } from 'lucide-react'
import { splitStreamingMarkdown } from '@renderer/lib/streaming-markdown'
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
}

/** One parsed piece of the answer. */
const MarkdownBody = memo(function MarkdownBody({ text }: MarkdownProps) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      components={{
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
      }}
    >
      {text}
    </ReactMarkdown>
  )
})

export const Markdown = memo(function Markdown({ text }: MarkdownProps) {
  // A streamed answer grows, and parsing the whole text again on every frame
  // is quadratic in its length: the phone paid 102 ms of parsing for a 5.6 KB
  // answer where the desktop's split paid 19 ms. The split keeps the finished
  // blocks parsed once and re-parses only the live tail — the same shape the
  // desktop uses. react-markdown renders no wrapper of its own, so the blocks
  // stay direct children of `.m-md` and the answer looks exactly as it did.
  const split = useMemo(() => splitStreamingMarkdown(text), [text])
  return (
    <div className="m-md" data-md>
      {split.blocks.map((block, index) => (
        <MarkdownBody key={index} text={block} />
      ))}
      {split.tail ? <MarkdownBody text={split.tail} /> : null}
    </div>
  )
})

export function inlineText(children: ReactNode): string {
  return typeof children === 'string' ? children : ''
}
