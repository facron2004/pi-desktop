import { createContext, Fragment, useContext, isValidElement, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { lazyDoor } from '../lib/lazy-door'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { needsGfmParser, renderMarkdown } from '../lib/markdown-render'
import { Check, Code, Copy, Eye, WrapText } from 'lucide-react'
import { FileIcon } from './FileIcon'
import type { InspectorRequest } from '@shared/types'
import { highlightCode, readHighlightedCodeSync } from '../lib/highlight'
import { resolveAgainst } from '../lib/path'
import { collectSegmentHighlightSlices } from '../lib/code-search'
import { SearchContext, useSearchQuery } from '../lib/search-context'
import { useIsDark } from '../lib/theme'
import { useAppStore } from '../store/useAppStore'
import { useT } from '../lib/i18n'
import { isMermaidLanguage } from '../lib/mermaid'
import { looksLikeUrl } from '../lib/url-link'
import { openResolvedUrl } from '../lib/open-link'
import { ImageButton } from './Lightbox'
import { ErrorBoundary } from './ErrorBoundary'
import { useThreadEnv } from './conversation/ThreadEnvContext'
import { SideChatActionCard } from './side-chat/SideChatTurnActions'
import { remarkSoftBreaks } from '../lib/remark-soft-breaks'
import { isLongPlainPrompt } from '../lib/user-prompt-fold'
import {
  CODE_BLOCK_FOLD_LINES,
  codeBlockLineCount
} from '../lib/code-block-fold'
import { codeLanguageLabel } from '../lib/code-language-label'

const MermaidDiagram = lazyDoor(() =>
  import('./MermaidDiagram').then((m) => ({ default: m.MermaidDiagram }))
)

const FILE_EXTS = new Set([
  'ts',
  'tsx',
  'mts',
  'cts',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'jsonc',
  'json5',
  'css',
  'scss',
  'less',
  'html',
  'htm',
  'md',
  'mdx',
  'py',
  'rs',
  'go',
  'java',
  'kt',
  'kts',
  'c',
  'cpp',
  'cc',
  'cxx',
  'h',
  'hpp',
  'hh',
  'hxx',
  'cs',
  'rb',
  'php',
  'sh',
  'bash',
  'zsh',
  'fish',
  'nu',
  'awk',
  'ps1',
  'psm1',
  'psd1',
  'ps1xml',
  'bat',
  'cmd',
  'btm',
  'reg',
  'yml',
  'yaml',
  'toml',
  'ini',
  'conf',
  'cfg',
  'lua',
  'pl',
  'pm',
  'r',
  'scala',
  'dart',
  'zig',
  'nix',
  'ex',
  'exs',
  'tf',
  'tfvars',
  'hcl',
  'proto',
  'cmake',
  'groovy',
  'gradle',
  'diff',
  'patch',
  'graphql',
  'gql',
  'sql',
  'vue',
  'svelte',
  'astro',
  'svg',
  'xml',
  'txt'
])

function parseFileReference(raw: string): { path: string; line?: number } | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 180 || /\s/.test(trimmed)) return null
  if (/^(https?:|mailto:|\/\/)/i.test(trimmed) || trimmed.includes('..')) return null
  // A bare `example.com/page.html` matches the filename shape below — its last
  // segment even ends in a known extension — but it is a link, not a project
  // file. Treating it as a file opened the files panel on a URL click.
  if (looksLikeUrl(trimmed)) return null
  const match =
    /^([a-zA-Z0-9_@.-]+(?:[\\/][a-zA-Z0-9_@.-]+)*\.([a-zA-Z0-9]{1,8}))(?::(\d+)|#L(\d+)(?:-L?\d+)?)?$/.exec(
      trimmed
    )
  if (!match) return null
  const filePath = match[1]
  const ext = match[2].toLowerCase()
  if (!FILE_EXTS.has(ext)) return null
  // Bare filenames without directory separators must be well-known or have a line number,
  // or be a common source file name so ordinary object properties (`foo.js` vs `window.pi`) are distinguished.
  const hasSlash = filePath.includes('/') || filePath.includes('\\')
  const lineStr = match[3] ?? match[4]
  const line = lineStr ? Number.parseInt(lineStr, 10) : undefined
  if (!hasSlash && !line && !/^[A-Za-z0-9_-]+\.[a-z0-9]+$/.test(filePath)) return null
  return { path: filePath, line: Number.isFinite(line) ? line : undefined }
}

function highlightText(text: string, query: string): ReactNode {
  const needle = query.toLowerCase()
  if (!needle) return text
  const lower = text.toLowerCase()
  let index = lower.indexOf(needle)
  if (index === -1) return text
  // Rare Unicode case-folding that changes string length (e.g. U+0130):
  // fall back to RegExp so slice offsets never drift from the original string.
  if (lower.length !== text.length) {
    const parts = text.split(new RegExp(`(${escapeRegExp(query)})`, 'ig'))
    if (parts.length === 1) return text
    return parts.map((part, partIndex) =>
      part.toLowerCase() === needle ? (
        <mark key={`${part}-${partIndex}`}>{part}</mark>
      ) : (
        part
      )
    )
  }
  const nodes: ReactNode[] = []
  const needleLen = needle.length
  let cursor = 0
  let partIndex = 0
  while (index !== -1) {
    if (index > cursor) {
      nodes.push(text.slice(cursor, index))
      partIndex += 1
    }
    const match = text.slice(index, index + needleLen)
    // The text is re-split on every streamed delta, so the match itself
    // is the stable part of the key; the index only keeps two identical
    // matches apart.
    nodes.push(<mark key={`${match}-${partIndex}`}>{match}</mark>)
    partIndex += 1
    cursor = index + needleLen
    index = lower.indexOf(needle, cursor)
  }
  if (cursor < text.length) nodes.push(text.slice(cursor))
  return nodes
}

/** Wrap every occurrence of the search query in a `<mark>`. */
export function Highlight({ children, query }: { children?: ReactNode; query: string }) {
  if (!query) return <>{children}</>
  if (typeof children === 'string') return <>{highlightText(children, query)}</>
  if (Array.isArray(children)) {
    return (
      <>
        {children.map((child, index) =>
          typeof child === 'string' ? (
            <Fragment key={`t-${index}`}>{highlightText(child, query)}</Fragment>
          ) : (
            child
          )
        )}
      </>
    )
  }
  return <>{children}</>
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

interface CodeBlockProps {
  code: string
  language?: string
}

const StreamingContext = createContext<boolean>(false)
/**
 * True while the answer this block belongs to is still being written.
 *
 * `StreamingContext` describes one Markdown segment — a finished chunk is
 * parsed and never changes again, so it is false there even mid-answer. A long
 * closed fence that has already left the live tail is still part of an answer
 * the reader is watching, and it must not fold under them; the fold waits for
 * the whole answer to settle.
 */
const LiveAnswerContext = createContext<boolean>(false)

function Marked({ children }: { children?: ReactNode }) {
  return <Highlight query={useSearchQuery()}>{children}</Highlight>
}

/**
 * A fenced block. Mermaid fences become a live diagram; every other language
 * keeps the existing syntax-highlighted CodeBlock behaviour untouched.
 */
function flattenNodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flattenNodeText).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return flattenNodeText(node.props.children)
  return ''
}

function PreBlock({ children: content }: { children?: ReactNode }) {
  const streaming = useContext(StreamingContext)
  const { surface } = useThreadEnv()
  const child = Array.isArray(content) ? content[0] : content
  if (isValidElement<{ className?: string; children?: ReactNode }>(child)) {
    // `pre` always wraps the `code` element in Markdown. Use the element's
    // own className to recover the fence language; comparing `child.type`
    // to the string 'code' fails because the renderer maps it to the custom
    // component below. Keep dots, slashes and colons so tags like `deploy.ps1`
    // or `scripts/run.ps1` pass intact to the grammar resolver.
    const match = /(?:^|\s)language-([^\s]+)/.exec(child.props.className ?? '')
    const text = flattenNodeText(child.props.children).replace(/\n$/, '')
    if (isMermaidLanguage(match?.[1])) {
      // One bad diagram must not take down the rest of the Markdown tree.
      return (
        <ErrorBoundary inline scope="Mermaid diagram" resetKey={text}>
          <Suspense fallback={<pre className="md-mermaid-loading"><code>{text}</code></pre>}>
            <MermaidDiagram code={text} streaming={streaming} />
          </Suspense>
        </ErrorBoundary>
      )
    }
    if (surface === 'side' && match?.[1]?.toLowerCase() === 'prompt' && text.trim()) {
      return <SideChatActionCard code={text} />
    }
    return <CodeBlock code={text} language={match?.[1]} />
  }
  return <pre>{content}</pre>
}

const markdownComponents: Components = {
  // Keep renderer component identities stable while streamed text grows.
  pre: PreBlock,
  code({ className, children, node: _node, ...rest }) {
    const raw = String(children ?? '')
    if (!className && !raw.includes('\n')) {
      if (looksLikeUrl(raw)) {
        // A URL a model wrote inside backticks is still a link. Without this
        // it fell through to the file-reference branch and opened the files
        // panel, which reads as "the file manager opened instead of a browser".
        return (
          <a
            className="md-link md-link--url"
            href={raw.trim()}
            title={raw.trim()}
            onClick={(event) => {
              event.preventDefault()
              openResolvedUrl(raw)
            }}
          >
            <Marked>{raw}</Marked>
          </a>
        )
      }
      const ref = parseFileReference(raw)
      if (ref) {
        // Codex names an inline reference by what the line says and keeps the
        // location in parentheses — `采集任务批量入队 (line 205)`. Pi cannot
        // resolve the symbol without reading the file, so the file's own name
        // is the label and the full path stays in the tooltip. A reference
        // without a line keeps its path: there is nothing narrower to show.
        const fileName = ref.path.split(/[\\/]/).pop() ?? ref.path
        const label = ref.line ? `${fileName} (line ${ref.line})` : raw
        return (
          <button
            type="button"
            className="md-file-link"
            title={raw}
            onClick={(event) => {
              const root = useAppStore.getState().workspace?.path
              const resolved = resolveAgainst(root, ref.path)
              window.dispatchEvent(
                new CustomEvent<InspectorRequest>('pi:open-inspector', {
                  detail: { tab: event.altKey ? 'changes' : 'files', file: resolved, line: ref.line }
                })
              )
            }}
          >
            <FileIcon name={ref.path} size={14} className="md-file-link__badge" />
            <span className="md-file-link__label">
              <Marked>{label}</Marked>
            </span>
          </button>
        )
      }
    }
    return (
      <code className={className} {...rest}>
        {!className ? <Marked>{children}</Marked> : children}
      </code>
    )
  },
  p({ children: content, node: _node, ...rest }) {
    return (
      <p {...rest}>
        <Marked>{content}</Marked>
      </p>
    )
  },
  li({ children: content, node: _node, ...rest }) {
    return (
      <li {...rest}>
        <Marked>{content}</Marked>
      </li>
    )
  },
  h1({ children: content, node: _node, ...rest }) {
    return (
      <h1 {...rest}>
        <Marked>{content}</Marked>
      </h1>
    )
  },
  h2({ children: content, node: _node, ...rest }) {
    return (
      <h2 {...rest}>
        <Marked>{content}</Marked>
      </h2>
    )
  },
  h3({ children: content, node: _node, ...rest }) {
    return (
      <h3 {...rest}>
        <Marked>{content}</Marked>
      </h3>
    )
  },
  h4({ children: content, node: _node, ...rest }) {
    return (
      <h4 {...rest}>
        <Marked>{content}</Marked>
      </h4>
    )
  },
  strong({ children: content, node: _node, ...rest }) {
    return (
      <strong {...rest}>
        <Marked>{content}</Marked>
      </strong>
    )
  },
  em({ children: content, node: _node, ...rest }) {
    return (
      <em {...rest}>
        <Marked>{content}</Marked>
      </em>
    )
  },
  del({ children: content, node: _node, ...rest }) {
    return (
      <del {...rest}>
        <Marked>{content}</Marked>
      </del>
    )
  },
  td({ children: content, node: _node, ...rest }) {
    return (
      <td {...rest}>
        <Marked>{content}</Marked>
      </td>
    )
  },
  th({ children: content, node: _node, ...rest }) {
    return (
      <th {...rest}>
        <Marked>{content}</Marked>
      </th>
    )
  },
  a({ children, href, node: _node, ...rest }) {
    const external = Boolean(href && looksLikeUrl(href))
    return (
      <a
        href={href}
        onClick={(event) => {
          if (external && href) {
            event.preventDefault()
            openResolvedUrl(href)
          }
        }}
        {...rest}
      >
        <Marked>{children}</Marked>
      </a>
    )
  },
  img({ src, alt, title }) {
    if (!src) return null
    return <MarkdownImage src={src} alt={alt} title={title} />
  }
}

/**
 * Search-free Markdown component map used whenever in-thread search does not
 * match this block (100% of initial renders and history loads).
 *
 * Omitting the `p`, `li`, heading, emphasis, and table-cell wrappers lets
 * `toJsxRuntime` emit native host elements directly instead of mounting a
 * React component and `<Marked>` context consumer for every text block.
 */
const markdownComponentsPlain: Components = {
  pre: PreBlock,
  code({ className, children, node: _node, ...rest }) {
    const raw = String(children ?? '')
    if (!className && !raw.includes('\n')) {
      if (looksLikeUrl(raw)) {
        return (
          <a
            className="md-link md-link--url"
            href={raw.trim()}
            title={raw.trim()}
            onClick={(event) => {
              event.preventDefault()
              openResolvedUrl(raw)
            }}
          >
            {raw}
          </a>
        )
      }
      const ref = parseFileReference(raw)
      if (ref) {
        const fileName = ref.path.split(/[\\/]/).pop() ?? ref.path
        const label = ref.line ? `${fileName} (line ${ref.line})` : raw
        return (
          <button
            type="button"
            className="md-file-link"
            title={raw}
            onClick={(event) => {
              const root = useAppStore.getState().workspace?.path
              const resolved = resolveAgainst(root, ref.path)
              window.dispatchEvent(
                new CustomEvent<InspectorRequest>('pi:open-inspector', {
                  detail: { tab: event.altKey ? 'changes' : 'files', file: resolved, line: ref.line }
                })
              )
            }}
          >
            <FileIcon name={ref.path} size={14} className="md-file-link__badge" />
            <span className="md-file-link__label">{label}</span>
          </button>
        )
      }
    }
    return (
      <code className={className} {...rest}>
        {children}
      </code>
    )
  },
  a({ children, href, node: _node, ...rest }) {
    const external = Boolean(href && looksLikeUrl(href))
    return (
      <a
        href={href}
        onClick={(event) => {
          if (external && href) {
            event.preventDefault()
            openResolvedUrl(href)
          }
        }}
        {...rest}
      >
        {children}
      </a>
    )
  },
  img: markdownComponents.img
}

/**
 * Resolves an image src the page cannot load by itself — a project-relative
 * path in a document read from disk — into a data URL.
 */
const ImageResolverContext = createContext<((src: string) => Promise<string | null>) | null>(null)

function MarkdownImage({ src, alt, title }: { src: string; alt?: string; title?: string }) {
  const resolve = useContext(ImageResolverContext)
  const [resolved, setResolved] = useState<string | null>(null)
  useEffect(() => {
    setResolved(null)
    if (!resolve) return
    let cancelled = false
    resolve(src)
      .then((url) => {
        if (!cancelled && url) setResolved(url)
      })
      .catch(() => {
        /* the raw src is shown instead; it may still work */
      })
    return () => {
      cancelled = true
    }
  }, [src, resolve])
  return <ImageButton src={resolved ?? src} alt={alt} title={title} />
}

function countTextMatches(text: string, query: string): number {
  const needle = query.trim().toLowerCase()
  if (!needle) return 0
  const haystack = text.toLowerCase()
  let count = 0
  let from = 0
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from)
    if (idx < 0) break
    count++
    from = idx + needle.length
    if (count >= 999) break
  }
  return count
}

function highlightDomMatches(root: HTMLElement, query: string, hadMarks = true): boolean {
  if (hadMarks) {
    const existing = root.querySelectorAll('mark[data-code-search]')
    for (const mark of existing) {
      mark.replaceWith(document.createTextNode(mark.textContent ?? ''))
    }
    if (existing.length > 0) root.normalize()
  }
  const needle = query.trim().toLowerCase()
  if (!needle) return false

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const segments: { node: Text; start: number; end: number }[] = []
  let offset = 0
  let node: Node | null
  while ((node = walker.nextNode())) {
    const textNode = node as Text
    const len = textNode.nodeValue?.length ?? 0
    if (len === 0) continue
    segments.push({ node: textNode, start: offset, end: offset + len })
    offset += len
  }
  if (segments.length === 0) return false

  const fullText = segments.map((seg) => seg.node.nodeValue ?? '').join('').toLowerCase()
  const ranges: [number, number][] = []
  let from = 0
  while (from <= fullText.length - needle.length) {
    const idx = fullText.indexOf(needle, from)
    if (idx < 0) break
    ranges.push([idx, idx + needle.length])
    from = idx + needle.length
    if (ranges.length >= 500) break
  }
  if (ranges.length === 0) return false

  // Segments and local slices come back in descending order so splitting never
  // shifts earlier offsets, while preserving exact document order for marks.
  const touched = collectSegmentHighlightSlices(segments, ranges)
  let marked = false
  for (let index = 0; index < touched.length; index += 1) {
    const { segmentIndex, slices } = touched[index]
    const seg = segments[segmentIndex]
    for (let k = 0; k < slices.length; k += 1) {
      const [localStart, localEnd] = slices[k]
      const target = localStart > 0 ? seg.node.splitText(localStart) : seg.node
      if (localEnd - localStart < target.length) {
        target.splitText(localEnd - localStart)
      }
      const mark = document.createElement('mark')
      mark.dataset.codeSearch = 'true'
      target.parentNode?.insertBefore(mark, target)
      mark.appendChild(target)
      marked = true
    }
  }
  return marked
}

// Shared viewport observer so expanding a long transcript does not trigger
// Shiki tokenization and thousands of token <span> nodes for off-screen fences.
// Plain <pre><code> stays immediately mounted for Ctrl+F search and copying,
// and upgrades to Shiki ~800px before entering the viewport.
const CODE_BLOCK_OBSERVER_MARGIN = '800px 0px'
let codeBlockObserver: IntersectionObserver | null = null
const codeBlockRevealCallbacks = new WeakMap<Element, () => void>()

function observeCodeBlockNearViewport(element: Element, onReveal: () => void): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    onReveal()
    return () => {}
  }
  if (!codeBlockObserver) {
    codeBlockObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const reveal = codeBlockRevealCallbacks.get(entry.target)
          codeBlockObserver?.unobserve(entry.target)
          codeBlockRevealCallbacks.delete(entry.target)
          reveal?.()
        }
      },
      { rootMargin: CODE_BLOCK_OBSERVER_MARGIN }
    )
  }
  codeBlockRevealCallbacks.set(element, onReveal)
  codeBlockObserver.observe(element)
  return () => {
    codeBlockObserver?.unobserve(element)
    codeBlockRevealCallbacks.delete(element)
  }
}

const CodeBlock = memo(function CodeBlock({ code, language }: CodeBlockProps) {
  const isStreaming = useContext(StreamingContext)
  const isLiveAnswer = useContext(LiveAnswerContext)
  const searchQuery = useSearchQuery()
  const showToast = useAppStore((state) => state.showToast)
  const blockRef = useRef<HTMLDivElement>(null)
  const shikiHostRef = useRef<HTMLDivElement>(null)
  const [nearViewport, setNearViewport] = useState(() => typeof IntersectionObserver === 'undefined')
  const hasSearchMarksRef = useRef(false)
  const lastHighlightedHtmlRef = useRef<string | null>(null)
  const [rendered, setRendered] = useState<{
    code: string
    language: string
    isDark: boolean
    html: string
  } | null>(null)
  const [copied, setCopied] = useState(false)
  const [preview, setPreview] = useState(false)
  // The fold is a display default, not the reader's place: a reopened
  // conversation shows a long fence folded again, the way a long tool output
  // opens on its first page. Tool/file/process expansion is the reader's place
  // and lives in `lib/view-state.ts`; this is content the reader can reopen
  // with one press.
  const [expanded, setExpanded] = useState(false)
  const [wrapLines, setWrapLines] = useState(false)
  const isDark = useIsDark()
  const t = useT()

  const lang = (language ?? '').toLowerCase()
  const isSvg = lang === 'svg' || (lang === 'xml' && code.trimStart().startsWith('<svg'))
  const isHtml = lang === 'html'
  const canPreview = isSvg || isHtml
  // A fence that is still being written — or whose answer is — is never
  // folded: the reader is watching the text arrive, and the fold would hide
  // the tail under them. The preview shows the rendered page instead of the
  // code, so there is nothing to fold there either. The count is taken only
  // once those are gone: a growing fence re-renders on every reveal frame, and
  // counting its lines there was O(n) per frame for a number nothing displayed.
  const settled = !isStreaming && !isLiveAnswer && !preview
  const lineCount = settled ? codeBlockLineCount(code) : 0
  const fold = lineCount > CODE_BLOCK_FOLD_LINES
  const folded = fold && !expanded
  const previewDoc = isSvg
    ? `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;display:grid;place-items:center;background:transparent;font-family:system-ui,sans-serif;}svg{max-width:100%;max-height:280px;height:auto;}</style></head><body>${code}</body></html>`
    : code

  const langKey = language ?? 'text'
  const syncHtml = readHighlightedCodeSync(code, langKey, isDark)
  const needsHighlight = !isStreaming && syncHtml === null
  const shouldHighlight = isLiveAnswer || nearViewport

  useEffect(() => {
    if (!needsHighlight || shouldHighlight) return
    const element = blockRef.current
    if (!element) return
    return observeCodeBlockNearViewport(element, () => setNearViewport(true))
  }, [needsHighlight, shouldHighlight])

  useEffect(() => {
    // Keep transient streaming partials out of the Shiki LRU; finalized chunks
    // and settled blocks highlight once they approach the viewport.
    if (isStreaming || !shouldHighlight || readHighlightedCodeSync(code, langKey, isDark) !== null) return
    const controller = new AbortController()

    highlightCode(code, langKey, isDark, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setRendered({ code, language: langKey, isDark, html: value })
      })
      .catch(() => {
        if (!controller.signal.aborted) setRendered(null)
      })
    return () => {
      controller.abort()
    }
  }, [code, langKey, isDark, isStreaming, shouldHighlight])
  const html =
    syncHtml ??
    (rendered?.code === code &&
    rendered.language === langKey &&
    rendered.isDark === isDark
      ? rendered.html
      : null)

  useLayoutEffect(() => {
    const host = shikiHostRef.current
    if (!host || !html || (preview && canPreview)) {
      hasSearchMarksRef.current = false
      lastHighlightedHtmlRef.current = null
      return
    }
    // Replacing `dangerouslySetInnerHTML` already wiped any old marks.
    if (lastHighlightedHtmlRef.current !== html) {
      hasSearchMarksRef.current = false
      lastHighlightedHtmlRef.current = html
    }
    if (!searchQuery.trim() && !hasSearchMarksRef.current) return
    hasSearchMarksRef.current = highlightDomMatches(host, searchQuery, hasSearchMarksRef.current)
  }, [html, searchQuery, preview, canPreview])

  const matchCount = useMemo(
    () => (fold && !expanded && searchQuery.trim() ? countTextMatches(code, searchQuery) : 0),
    [fold, expanded, code, searchQuery]
  )

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      showToast(t('The clipboard is not available'), 'error')
    }
  }

  return (
    <div
      ref={blockRef}
      className="code-block"
      data-folded={folded ? 'true' : undefined}
      data-wrap={wrapLines ? 'true' : undefined}
      style={
        fold
          ? ({ '--code-block-fold-lines': String(CODE_BLOCK_FOLD_LINES) } as CSSProperties)
          : undefined
      }
    >
      <div className="code-block__bar">
        <span className="code-block__lang" title={language || undefined}>{codeLanguageLabel(language)}</span>
        <span className="code-block__tools">
          {canPreview ? (
            <button
              type="button"
              className="code-block__tool"
              data-active={preview ? 'true' : undefined}
              onClick={() => setPreview((value) => !value)}
              title={preview ? t('Show source code') : t('Preview rendered output')}
              aria-label={preview ? t('Show source code') : t('Preview rendered output')}
            >
              {preview ? <Code size={12} /> : <Eye size={12} />}
              {preview ? t('Code') : t('Preview')}
            </button>
          ) : null}
          <button
            type="button"
            className="code-block__tool code-block__tool--icon"
            data-active={wrapLines ? 'true' : undefined}
            onClick={() => setWrapLines((value) => !value)}
            title={wrapLines ? t('Scroll long lines horizontally') : t('Wrap long lines')}
            aria-label={wrapLines ? t('Scroll long lines horizontally') : t('Wrap long lines')}
            aria-pressed={wrapLines}
          >
            <WrapText size={12} />
          </button>
          <button
            type="button"
            className="code-block__tool code-block__tool--icon"
            data-copied={copied ? 'true' : undefined}
            onClick={() => void copy()}
            title={copied ? t('Copied') : t('Copy code')}
            aria-label={copied ? t('Copied') : t('Copy code')}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
          </button>
        </span>
      </div>
      {preview && canPreview ? (
        <div className="code-block__preview-wrap">
          <iframe
            className="code-block__preview"
            sandbox=""
            title={t('Preview')}
            srcDoc={previewDoc}
          />
        </div>
      ) : html ? (
        <div ref={shikiHostRef} className="shiki-host" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <pre>
          <code>
            <Highlight query={searchQuery}>{code}</Highlight>
          </code>
        </pre>
      )}
      {fold ? (
        <button
          type="button"
          className="code-block__more"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <span>
            {expanded
              ? t('Show less')
              : t('Show all {count} lines').replace('{count}', String(lineCount))}
          </span>
          {matchCount > 0 ? (
            <span className="code-block__match-cue">
              {t(matchCount === 1 ? '1 match' : '{count} matches').replace('{count}', String(matchCount))}
            </span>
          ) : null}
        </button>
      ) : null}
    </div>
  )
})

/**
 * A fenced code block drawn straight from its text, with no Markdown pass.
 *
 * `StreamingText` uses it while a fence is still open: the fence's content is
 * literal, so `Markdown` would re-parse the whole growing block on every frame
 * without producing anything a `CodeBlock` does not already show. The markup is
 * the one `Markdown`'s `pre` renderer produces, so closing the fence swaps in
 * the parsed block without a visual change.
 */
export const OpenFenceBlock = memo(function OpenFenceBlock({
  code,
  language,
  streaming
}: {
  code: string
  language?: string
  streaming: boolean
}) {
  return (
    <StreamingContext.Provider value={streaming}>
      <CodeBlock code={code} language={language} />
    </StreamingContext.Provider>
  )
})

export interface MarkdownProps {
  children: string
  streaming?: boolean
  /**
   * True while the answer is still being written, including its finished
   * chunks. A code block folds only once this is false.
   */
  live?: boolean
  /**
   * Render the Markdown tree without its own `.md` wrapper.
   *
   * StreamingText splits a reply into several Markdown segments and puts them
   * under one `.md` container so block spacing still behaves like a single
   * document; each segment must then render bare.
   */
  bare?: boolean
  /**
   * Turns an image src the page cannot load by itself — a path relative to the
   * document on disk — into a data URL. Without it, the src is used as written.
   */
  resolveImage?: (src: string) => Promise<string | null>
  /**
   * Drop raw-HTML tags instead of showing them as text — the reading mode for
   * a document whose HTML is layout, not content.
   */
  stripHtml?: boolean
  /**
   * Keep the writer's line breaks: one newline renders as a `<br>`, the way it
   * was typed. CommonMark reads a soft line ending as a space, which is right
   * for a reply and wrong for the reader's own prompt — `UserMessage` opts in.
   */
  breaks?: boolean
}

const REMARK_PLUGINS: MarkdownPlugins = [remarkGfm]
const REMARK_PLUGINS_PLAIN: MarkdownPlugins = []
/** `breaks` on: the reader's own newlines survive the Markdown pass. */
const REMARK_PLUGINS_BROKEN: MarkdownPlugins = [remarkGfm, remarkSoftBreaks]
const REMARK_PLUGINS_BROKEN_PLAIN: MarkdownPlugins = [remarkSoftBreaks]

/** A Markdown tree node, as far as this module needs to see it. */
interface MarkdownNode {
  type?: string
  children?: MarkdownNode[]
}

/**
 * Remove raw-HTML nodes from the tree before it is rendered.
 *
 * react-markdown renders an `html` node as its literal text, which is right
 * for a conversation (the model that *talks about* a tag is quoting it) and
 * wrong for a document read from disk: a README's `<div align="center">` is
 * layout, not words. The file viewer opts in; the tags drop out and the
 * Markdown around them keeps reading as a document.
 */
function remarkStripHtml(): (tree: MarkdownNode) => void {
  const strip = (node: MarkdownNode): void => {
    if (!Array.isArray(node.children)) return
    node.children = node.children.filter((child) => {
      if (child.type === 'html') return false
      strip(child)
      return true
    })
  }
  return strip
}

const REMARK_PLUGINS_STRIPPED: MarkdownPlugins = [remarkStripHtml, remarkGfm]
const REMARK_PLUGINS_STRIPPED_PLAIN: MarkdownPlugins = [remarkStripHtml]

type MarkdownPlugins = Parameters<typeof renderMarkdown>[1]

/**
 * The parsed document, rendered inside the boundary.
 *
 * `renderMarkdown` runs during this component's render, so a parser failure is
 * caught by the same `ErrorBoundary` that catches a Markdown component's: the
 * parse used to run inside `react-markdown`'s own render, which was inside it.
 * `memo` keeps a parent re-render from asking for the element tree again; the
 * parse behind it is cached separately (`lib/markdown-render.ts`).
 *
 * `keep` is false while the text is a live tail: a streamed block is a
 * different string on every frame, and keeping those trees would evict the
 * settled answers the cache exists for. The tail's final render happens after
 * `streaming` flips false, and that one is kept.
 */
const MarkdownDocument = memo(function MarkdownDocument({
  text,
  plugins,
  keep,
  searching
}: {
  text: string
  plugins: MarkdownPlugins
  keep: boolean
  searching: boolean
}) {
  // A long pasted prompt can otherwise hold the renderer through the first
  // model response while thousands of individual break nodes are mounted.
  if ((plugins === REMARK_PLUGINS_BROKEN || plugins === REMARK_PLUGINS_BROKEN_PLAIN) && isLongPlainPrompt(text)) {
    return <p style={{ whiteSpace: 'pre-line' }}>{searching ? <Marked>{text}</Marked> : text}</p>
  }
  return renderMarkdown(text, plugins, searching ? markdownComponents : markdownComponentsPlain, keep)
})

export const Markdown = memo(function Markdown({
  children,
  streaming = false,
  live = false,
  bare = false,
  resolveImage,
  stripHtml = false,
  breaks = false
}: MarkdownProps) {
  const rawSearchQuery = useSearchQuery()
  const activeSearchQuery = useMemo(() => {
    const trimmed = rawSearchQuery.trim()
    if (!trimmed) return ''
    return children.toLowerCase().includes(trimmed.toLowerCase()) ? rawSearchQuery : ''
  }, [rawSearchQuery, children])
  // The plugin combinations are constants, and `renderMarkdown` keys its parsed
  // tree on the set's identity: one parse per answer, however often the row
  // renders again.
  const gfm = needsGfmParser(children)
  const plugins = breaks
    ? (gfm ? REMARK_PLUGINS_BROKEN : REMARK_PLUGINS_BROKEN_PLAIN)
    : stripHtml
      ? (gfm ? REMARK_PLUGINS_STRIPPED : REMARK_PLUGINS_STRIPPED_PLAIN)
      : (gfm ? REMARK_PLUGINS : REMARK_PLUGINS_PLAIN)
  let body: ReactNode = (
    <MarkdownDocument
      text={children}
      plugins={plugins}
      keep={!streaming}
      searching={Boolean(activeSearchQuery)}
    />
  )
  if (resolveImage) {
    body = <ImageResolverContext.Provider value={resolveImage}>{body}</ImageResolverContext.Provider>
  }
  if (rawSearchQuery !== activeSearchQuery) {
    body = <SearchContext.Provider value={activeSearchQuery}>{body}</SearchContext.Provider>
  }
  let content: ReactNode = bare ? body : <div className="md">{body}</div>
  if (live) {
    content = <LiveAnswerContext.Provider value={true}>{content}</LiveAnswerContext.Provider>
  }
  if (streaming) {
    content = <StreamingContext.Provider value={true}>{content}</StreamingContext.Provider>
  }
  return (
    <ErrorBoundary inline scope="Markdown" resetKey={children}>
      {content}
    </ErrorBoundary>
  )
})
