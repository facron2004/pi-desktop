import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Eye,
  FolderOpen,
  Link2,
  MessageSquarePlus,
  RefreshCw,
  Search,
  WrapText,
  X
} from 'lucide-react'
import type { FileContent, FileReadFailure } from '@shared/types'
import { formatBytes } from '../lib/format'
import { relativePath, splitPathForDisplay } from '../lib/path'
import { readFileScroll, rememberFileScroll } from '../lib/panel-memory'
import { useAppStore } from '../store/useAppStore'
import { CodeSnippet } from './CodeSnippet'
import { updateLineSelection, viewerLineCount, type PaintedSelection } from '../lib/code-window'
import { FileIcon } from './FileIcon'
import { Markdown } from './Markdown'
import { Popover } from './Popover'
import { useT } from '../lib/i18n'
import '../styles/file-viewer.css'

/** Apply the new default once, then preserve subsequent manual choices. */
const WRAP_KEY = 'pi-desktop.file-viewer-wrap-v2'

/** A file is not worth tens of thousands of ranges; the count stops here. */
const MAX_MATCHES = 2000

/** Every hit in the file, and the one the reader is on. */
const HIGHLIGHT_ALL = 'pi-file-find'
const HIGHLIGHT_CURRENT = 'pi-file-find-current'

/**
 * The CSS Custom Highlight API paints matches without touching the rendered
 * markup, so syntax highlighting can keep replacing the code underneath.
 * The DOM typings only cover part of the registry, hence the local shape.
 */
interface FileHighlightRegistry {
  set(name: string, highlight: Highlight): void
  delete(name: string): void
}

function highlightRegistry(): FileHighlightRegistry | null {
  if (typeof Highlight !== 'function') return null
  return (CSS as unknown as { highlights?: FileHighlightRegistry }).highlights ?? null
}

function paintHighlights(matches: FileMatch[], current: number, currentOnly = false): void {
  const registry = highlightRegistry()
  if (!registry) return
  if (!currentOnly) registry.delete(HIGHLIGHT_ALL)
  registry.delete(HIGHLIGHT_CURRENT)
  if (!matches.length) return
  if (!currentOnly) registry.set(HIGHLIGHT_ALL, new Highlight(...matches.map((match) => match.range)))
  registry.set(HIGHLIGHT_CURRENT, new Highlight(matches[Math.min(current, matches.length - 1)].range))
}

function clearHighlights(): void {
  const registry = highlightRegistry()
  registry?.delete(HIGHLIGHT_ALL)
  registry?.delete(HIGHLIGHT_CURRENT)
}

interface FileMatch {
  range: Range
  /** The rendered line the match starts on, for scrolling it into view. */
  line: HTMLElement | null
}

interface TextRun {
  node: Text
  /** Where this text node starts in the flat text of the whole file. */
  start: number
}

/** The text node and offset for a position in the flat text. */
function locateRun(runs: TextRun[], offset: number): { node: Text; offset: number } | null {
  if (!runs.length) return null
  let low = 0
  let high = runs.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (runs[mid].start <= offset) low = mid
    else high = mid - 1
  }
  const run = runs[low]
  const within = offset - run.start
  if (within < 0 || within > run.node.data.length) return null
  return { node: run.node, offset: within }
}

/**
 * Find `value` in the code as one flat string.
 *
 * The highlighted markup splits the text into a token per span, so searching
 * per node would miss a phrase that crosses two tokens. Ranges bridge that.
 */
function indexCode(host: HTMLElement) {
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT)
  const runs: TextRun[] = []
  let text = ''
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const run = node as Text
    runs.push({ node: run, start: text.length })
    text += run.data
  }

  return { runs, haystack: text.toLowerCase() }
}

function collectMatches({ runs, haystack }: ReturnType<typeof indexCode>, value: string): FileMatch[] {
  if (!value) return []
  const needle = value.toLowerCase()
  const matches: FileMatch[] = []
  let from = haystack.indexOf(needle)
  while (from !== -1 && matches.length < MAX_MATCHES) {
    const start = locateRun(runs, from)
    const end = locateRun(runs, from + needle.length)
    if (start && end) {
      const range = document.createRange()
      range.setStart(start.node, start.offset)
      range.setEnd(end.node, end.offset)
      const container = range.startContainer
      const element = container instanceof HTMLElement ? container : container.parentElement
      matches.push({ range, line: element?.closest<HTMLElement>('.line') ?? null })
    }
    from = haystack.indexOf(needle, from + needle.length)
  }
  return matches
}

/** Clamp a user-entered "Go to line" target against total lines, or return null if invalid. */
export function jumpRevealTarget(wantedLine: number, totalLines: number): number | null {
  if (!Number.isFinite(wantedLine) || wantedLine < 1) return null
  const floored = Math.floor(wantedLine)
  if (!Number.isFinite(totalLines) || totalLines < 1) return floored
  return Math.min(floored, Math.floor(totalLines))
}

function formatLineRangeSuffix(range: { start: number; end: number }): string {
  return range.start === range.end ? `#L${range.start}` : `#L${range.start}-L${range.end}`
}

/**
 * The line a failed read shows.
 *
 * A file that is gone is the common case — a tree row, a change list entry or
 * a link in the conversation can outlive the file it names — so it says that
 * instead of the same generic line every cause used to share. The keys are
 * translated here, with literals, so the i18n scan sees them.
 */
function readFailureMessage(reason: FileReadFailure, t: (text: string) => string): string {
  switch (reason) {
    case 'missing':
      return t('This file no longer exists.')
    case 'folder':
      return t('This is a folder, not a file.')
    case 'blocked':
      return t('This file cannot be opened here.')
    default:
      return t('That file could not be read.')
  }
}

/** Read the wrap preference without letting a locked profile break the viewer. */
function readWrap(): boolean {
  try {
    return localStorage.getItem(WRAP_KEY) !== 'false'
  } catch {
    return true
  }
}

interface FileViewerProps {
  file: string
  root?: string
  /** Scroll to this line and mark it, when the file was opened from a diff. */
  line?: number
}

export function FileViewer({ file, root, line }: FileViewerProps) {
  const t = useT()
  const [content, setContent] = useState<FileContent | null>(null)
  const source = content?.content ?? ''
  const lineCount = useMemo(() => viewerLineCount(source), [source])
  const [copied, setCopied] = useState<'file' | 'path' | null>(null)
  // A refresh keeps the code on screen while the new read is in flight; the
  // bar's own button spins, and the reader is not thrown back to "Loading…".
  const [refreshing, setRefreshing] = useState(false)
  // The newest refresh is the only one whose answer may land: a read the
  // reader left behind (another file, then back again) must not overwrite the
  // content the later read produced.
  const refreshRequestRef = useRef(0)
  // Why the file could not be read, not merely that it could not: a file
  // that is gone and one the gates refuse are different readings, and the
  // generic line made every one of them look like a broken viewer.
  const [error, setError] = useState<FileReadFailure | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  // Where the HTML preview is served from, once main has registered the
  // document. `null` while nothing has been asked (or this is not an HTML
  // file); an answer of `{ url: null }` is the gate refusing to serve it.
  const [preview, setPreview] = useState<{ url: string | null } | null>(null)
  // How far down the source the mounted page reaches, and which file it
  // belongs to — see the adjustment where the code is rendered.
  const [revealed, setRevealed] = useState({ file, through: 0 })
  // A Markdown or HTML file reads as a document by default; the source view is
  // a deliberate switch. A line to reveal (a text-search hit) needs the source,
  // because only the numbered lines can be jumped to.
  const [sourceMode, setSourceMode] = useState(() => Boolean(line))
  const [findOpen, setFindOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [count, setCount] = useState(0)
  const [active, setActive] = useState(0)
  const [jump, setJump] = useState('')
  const [jumpedLine, setJumpedLine] = useState<number | null>(null)
  const [wrap, setWrap] = useState(readWrap)
  const [selectedRange, setSelectedRange] = useState<{
    start: number
    end: number
    anchor: number
  } | null>(null)
  const selectedRangeRef = useRef<{ start: number; end: number; anchor: number } | null>(null)
  selectedRangeRef.current = selectedRange
  const cursorLineRef = useRef<number>(line ?? 1)
  const codeRef = useRef<HTMLElement | null>(null)
  const linesRef = useRef<HTMLElement[] | null>(null)
  const renderedLines = useCallback(() => {
    if (!codeRef.current) return null
    return linesRef.current ??= Array.from(codeRef.current.querySelectorAll<HTMLElement>('.line'))
  }, [])
  const mdRef = useRef<HTMLDivElement | null>(null)
  // The scrolling hosts as state: the element is replaced when highlighting
  // arrives, and the scroll memory must follow the element that is on screen.
  const [codeHost, setCodeHost] = useState<HTMLElement | null>(null)
  const [mdHost, setMdHost] = useState<HTMLDivElement | null>(null)
  const scrollMemoryRef = useRef<{ key: string; node: HTMLElement; top: number } | null>(null)
  const lineRef = useRef(line)
  // A refresh answers for the file it was asked about: switching files while
  // the read is in flight must not land the old text in the new viewer.
  const fileRef = useRef(file)
  fileRef.current = file
  const pendingJumpRef = useRef<number | null>(null)
  const hasJumpedRef = useRef(false)
  const findInputRef = useRef<HTMLInputElement>(null)
  // openFind sets this when the find input is not mounted yet.
  const findFocusPendingRef = useRef(false)
  const findOpenerRef = useRef<HTMLElement | null>(null)
  const findOpenRef = useRef(false)
  // The file-actions menu sits inside this viewer, whose own Escape handling
  // would otherwise swallow the key: the menu must close first, and the find
  // bar (or a line selection) waits for the next press.
  const actionsMenuOpenRef = useRef(false)
  const queryRef = useRef('')
  const matchesRef = useRef<FileMatch[]>([])
  const findIndexRef = useRef<ReturnType<typeof indexCode> | null>(null)
  const findMatches = useCallback((value: string) => {
    if (!value || !codeRef.current) return []
    findIndexRef.current ??= indexCode(codeRef.current)
    return collectMatches(findIndexRef.current, value)
  }, [])
  const activeRef = useRef(0)
  const markTimerRef = useRef<number | undefined>(undefined)
  const markedRef = useRef<HTMLElement | null>(null)
  const insertIntoComposer = useAppStore((state) => state.insertIntoComposer)
  const showToast = useAppStore((state) => state.showToast)
  lineRef.current = line

  const wantedReveal = Math.max(line ?? 0, jumpedLine ?? 0, findOpen ? lineCount : 0)
  useEffect(() => {
    setRevealed((current) => {
      if (current.file !== file) return { file, through: wantedReveal }
      if (wantedReveal > current.through) return { file, through: wantedReveal }
      return current
    })
  }, [file, wantedReveal])

  useEffect(() => {
    let cancelled = false
    setContent(null)
    setError(null)
    window.pi.fs
      .read(file)
      .then((result) => {
        if (cancelled) return
        if (!result.ok) {
          setError(result.reason)
          return
        }
        setContent(result.file)
      })
      .catch(() => {
        if (!cancelled) setError('unreadable')
      })
    return () => {
      cancelled = true
    }
  }, [file, reloadToken])

  // A new file (or a new line to reveal in the same one) picks its own view:
  // a Markdown or HTML document without a target line reads as a document, and
  // a search hit goes back to the numbered source it points into.
  useEffect(() => {
    setSourceMode(Boolean(line))
  }, [file, line])

  // An HTML document is previewed from an address of its own, never from a
  // `srcdoc` frame: `srcdoc` is a local-scheme document and inherits this
  // window's CSP — `script-src 'self'` — so every inline script of the page was
  // blocked, and an inherited policy cannot be relaxed from inside. The page
  // painted, its controls did nothing, and the same file ran in Chrome. Each
  // read registers a new address, so a refresh shows what the file says now.
  useEffect(() => {
    setPreview(null)
    if (content?.language !== 'html') return
    let cancelled = false
    window.pi.fs
      .previewUrl(content.path)
      .then((url) => {
        if (!cancelled) setPreview({ url })
      })
      .catch(() => {
        if (!cancelled) setPreview({ url: null })
      })
    return () => {
      cancelled = true
    }
  }, [content])

  const resetFind = useCallback(() => {
    findIndexRef.current = null
    findOpenRef.current = false
    queryRef.current = ''
    matchesRef.current = []
    activeRef.current = 0
    findOpenerRef.current = null
    setFindOpen(false)
    setQuery('')
    setCount(0)
    setActive(0)
    clearHighlights()
  }, [])

  // A new file is a new reading context: find, jump and any highlight belong
  // to the old one and must not point into the new code.
  useEffect(() => {
    resetFind()
    setJump('')
    pendingJumpRef.current = null
    hasJumpedRef.current = false
    setJumpedLine(null)
    setSelectedRange(null)
    cursorLineRef.current = lineRef.current ?? 1
    // A read of the file the reader just left is no longer this bar's busy
    // state, and its request token keeps its answer out.
    refreshRequestRef.current += 1
    setRefreshing(false)
  }, [file, resetFind])

  // Switching a rendered document back to preview hides the find bar; clear
  // its state and highlights so Escape is not trapped by a hidden bar.
  useEffect(() => {
    if ((content?.language === 'markdown' || content?.language === 'html') && !sourceMode) resetFind()
  }, [content?.language, sourceMode, resetFind])

  useEffect(() => {
    try {
      localStorage.setItem(WRAP_KEY, wrap ? 'true' : 'false')
    } catch {
      // A full quota or a locked profile; wrapping still works for this run.
    }
  }, [wrap])

  useEffect(
    () => () => {
      clearHighlights()
      window.clearTimeout(markTimerRef.current)
      markedRef.current?.removeAttribute('data-marked')
    },
    []
  )

  /** Bring a line into view and flash it, the way opening from a diff does. */
  const markLine = useCallback((target: HTMLElement) => {
    markedRef.current?.removeAttribute('data-marked')
    target.setAttribute('data-marked', 'true')
    markedRef.current = target
    window.clearTimeout(markTimerRef.current)
    markTimerRef.current = window.setTimeout(() => {
      if (markedRef.current === target) {
        target.removeAttribute('data-marked')
        markedRef.current = null
      }
    }, 2400)
  }, [])

  const revealLine = useCallback(
    (wanted: number) => {
      if (!wanted || wanted < 1) return
      cursorLineRef.current = wanted
      const target = renderedLines()?.[wanted - 1]
      if (!target) return
      target.scrollIntoView({ block: 'center' })
      markLine(target)
    },
    [markLine, renderedLines]
  )

  const scrollToMatch = useCallback((match: FileMatch | undefined) => {
    match?.line?.scrollIntoView({ block: 'center' })
  }, [])

  /** Recompute after the code is rendered again, keeping the current hit. */
  const refreshFind = useCallback(() => {
    const matches = findMatches(queryRef.current)
    matchesRef.current = matches
    const next = matches.length ? Math.min(activeRef.current, matches.length - 1) : 0
    activeRef.current = next
    setCount(matches.length)
    setActive(next)
    paintHighlights(matches, next)
    scrollToMatch(matches[next])
  }, [findMatches, scrollToMatch])

  const step = useCallback(
    (delta: number) => {
      const matches = matchesRef.current
      if (!matches.length) return
      const next = (activeRef.current + delta + matches.length) % matches.length
      activeRef.current = next
      setActive(next)
      paintHighlights(matches, next, true)
      scrollToMatch(matches[next])
    },
    [scrollToMatch]
  )

  const closeFind = useCallback(() => {
    findIndexRef.current = null
    findOpenRef.current = false
    queryRef.current = ''
    matchesRef.current = []
    activeRef.current = 0
    setFindOpen(false)
    setQuery('')
    setCount(0)
    setActive(0)
    clearHighlights()
    const opener = findOpenerRef.current
    findOpenerRef.current = null
    if (opener?.isConnected) opener.focus()
    else codeRef.current?.focus()
  }, [])

  const openFind = useCallback(() => {
    if (!findOpenRef.current) {
      findOpenerRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : codeRef.current
      findOpenRef.current = true
      setFindOpen(true)
    }
    const input = findInputRef.current
    if (input) {
      input.focus()
      input.select()
    } else {
      findFocusPendingRef.current = true
    }
  }, [])

  useLayoutEffect(() => {
    if (!findOpen) findFocusPendingRef.current = false
    if (!findOpen || !findFocusPendingRef.current) return
    const input = findInputRef.current
    if (!input) return
    findFocusPendingRef.current = false
    input.focus()
    input.select()
  }, [findOpen, sourceMode, content])

  const paintedSelectionRef = useRef<PaintedSelection | null>(null)

  const paintSelectedLines = useCallback(
    (range: { start: number; end: number } | null = selectedRangeRef.current) => {
      const lines = range && renderedLines()
      const next = range && lines ? {
        lines,
        start: Math.max(0, range.start - 1),
        end: Math.min(lines.length, range.end)
      } : null
      updateLineSelection(paintedSelectionRef.current, next)
      paintedSelectionRef.current = next
    },
    [renderedLines]
  )

  useEffect(() => {
    paintSelectedLines(selectedRange)
  }, [selectedRange, paintSelectedLines])

  /**
   * A Markdown file references its pictures the way the document writes them:
   * relative to its own folder. The renderer cannot read the disk, so the
   * bytes come back from the main process as a data URL. Anything the page can
   * load on its own (http, data) is left as written.
   */
  const resolveImage = useCallback(
    async (src: string): Promise<string | null> => {
      if (!content || !root || /^(https?:|data:|file:|#)/i.test(src)) return null
      let candidate = src
      try {
        candidate = decodeURIComponent(src)
      } catch {
        /* a malformed escape stays as written */
      }
      if (!/^([a-zA-Z]:[\\/]|[\\/])/.test(candidate)) {
        const cut = Math.max(content.path.lastIndexOf('/'), content.path.lastIndexOf('\\'))
        if (cut <= 0) return null
        candidate = `${content.path.slice(0, cut)}/${candidate}`
      }
      return window.pi.fs.readImageDataUrl(candidate)
    },
    [content, root]
  )

  // The code is highlighted asynchronously, so the lines the find bar points
  // at are replaced once more after the first render.
  const handleReady = useCallback(() => {
    // Highlighting and pagination can replace text nodes inside the same host.
    findIndexRef.current = null
    linesRef.current = null
    const pendingJump = pendingJumpRef.current
    if (pendingJump) {
      const lines = renderedLines()
      if (lines && pendingJump <= lines.length) {
        pendingJumpRef.current = null
        revealLine(pendingJump)
      }
    } else if (lineRef.current && !hasJumpedRef.current) {
      revealLine(lineRef.current)
    }
    if (findOpenRef.current) refreshFind()
    paintSelectedLines(selectedRangeRef.current)
  }, [revealLine, refreshFind, paintSelectedLines, renderedLines])

  // The find bar searches after a brief typing pause, and the first hit is scrolled to.
  useEffect(() => {
    if (!findOpen || !query) {
      matchesRef.current = []
      activeRef.current = 0
      setCount(0)
      setActive(0)
      clearHighlights()
      return
    }
    const timer = window.setTimeout(() => {
      const matches = findMatches(query)
      matchesRef.current = matches
      activeRef.current = 0
      setCount(matches.length)
      setActive(0)
      paintHighlights(matches, 0)
      scrollToMatch(matches[0])
    }, 100)
    return () => window.clearTimeout(timer)
  }, [findOpen, query, findMatches, scrollToMatch])

  // Opening a different line of the same file changes no code, so the snippet
  // does not report itself ready again.
  useEffect(() => {
    if (!line) return
    pendingJumpRef.current = null
    hasJumpedRef.current = false
    revealLine(line)
  }, [line, revealLine])

  const handleHost = useCallback((node: HTMLElement | null) => {
    findIndexRef.current = null
    linesRef.current = null
    paintedSelectionRef.current = null
    codeRef.current = node
    setCodeHost(node)
    // The code is the reading surface: focusable, so Ctrl+F and the arrow keys
    // work right after clicking the text instead of the toolbar.
    if (node) node.tabIndex = 0
  }, [])

  const handleMdHost = useCallback((node: HTMLDivElement | null) => {
    mdRef.current = node
    setMdHost(node)
  }, [])

  // A file page is unmounted when the reader opens another page; a tab that
  // loses their place in a long file is not a tab. The host is state, not just
  // a ref: highlighting can replace the element after the first paint, and the
  // offset has to be put back on whichever element is actually scrolling. The
  // offset is saved from the tracked reader position, never from a stale node's
  // cleanup, so a host swap cannot overwrite the place with 0.
  useEffect(() => {
    const markdown = content?.language === 'markdown' && !sourceMode
    // An HTML page scrolls inside its own frame, not in the code host. Using
    // the code host here would restore a place onto an element that is gone.
    const html = content?.language === 'html' && !sourceMode
    const node = markdown ? mdHost : html ? null : codeHost
    if (!node) return
    const key = `${file}#${markdown ? 'md' : 'code'}`
    const saved = line ? 0 : readFileScroll(key)
    if (saved > 0) node.scrollTop = saved
    let frame = 0
    const track = () => {
      scrollMemoryRef.current = { key, node, top: node.scrollTop }
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        rememberFileScroll(key, node.scrollTop)
      })
    }
    scrollMemoryRef.current = { key, node, top: node.scrollTop }
    node.addEventListener('scroll', track, { passive: true })
    return () => {
      node.removeEventListener('scroll', track)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [codeHost, mdHost, content, file, line, sourceMode])

  // Leaving the file (another file, another page, the panel closing) writes the
  // reader's last position into the one memory map.
  useEffect(() => {
    return () => {
      const entry = scrollMemoryRef.current
      if (entry) rememberFileScroll(entry.key, entry.top)
    }
  }, [file])

  const handleCodeClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (window.getSelection()?.toString()) return
    const target = event.target instanceof HTMLElement ? event.target : null
    const lineNode = target?.closest<HTMLElement>('.line')
    if (!lineNode || !codeRef.current) return
    const rect = lineNode.getBoundingClientRect()
    // Only clicks on the line-number gutter select lines so normal code selection is untouched.
    if (event.clientX - rect.left > 48) return
    const lineNumber = (renderedLines()?.indexOf(lineNode) ?? -1) + 1
    if (lineNumber < 1) return
    event.preventDefault()
    cursorLineRef.current = lineNumber
    setSelectedRange((current) => {
      if (event.shiftKey && current) {
        return {
          start: Math.min(current.anchor, lineNumber),
          end: Math.max(current.anchor, lineNumber),
          anchor: current.anchor
        }
      }
      if (current && current.start === lineNumber && current.end === lineNumber) {
        return null
      }
      return { start: lineNumber, end: lineNumber, anchor: lineNumber }
    })
  }, [renderedLines])

  const handleCodeKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
    if (!event.shiftKey || !['ArrowDown', 'ArrowUp', 'Home', 'End', ' '].includes(event.key)) return
    const lines = renderedLines()
    if (!lines || lines.length === 0) return
    event.preventDefault()
    const current = selectedRangeRef.current
    const base = Math.max(1, Math.min(lines.length, cursorLineRef.current || 1))
    let nextCursor = base
    if (event.key === 'ArrowDown') {
      nextCursor = current ? Math.min(lines.length, (cursorLineRef.current || current.end) + 1) : base
    } else if (event.key === 'ArrowUp') {
      nextCursor = current ? Math.max(1, (cursorLineRef.current || current.start) - 1) : base
    } else if (event.key === 'Home') {
      nextCursor = 1
    } else if (event.key === 'End') {
      nextCursor = lines.length
    }
    cursorLineRef.current = nextCursor
    const anchor = current ? current.anchor : base
    setSelectedRange({
      start: Math.min(anchor, nextCursor),
      end: Math.max(anchor, nextCursor),
      anchor
    })
    lines[nextCursor - 1]?.scrollIntoView({ block: 'nearest' })
  }, [renderedLines])
  const copy = async (what: 'file' | 'path'): Promise<boolean> => {
    if (!content) return false
    const text = what === 'file' ? content.content : relativePath(root ?? '', content.path)
    try {
      await navigator.clipboard.writeText(text)
      setCopied(what)
      window.setTimeout(() => setCopied((current) => (current === what ? null : current)), 1600)
      return true
    } catch {
      showToast(t('The clipboard is not available'), 'error')
      return false
    }
  }

  /**
   * The toolbar's refresh reads the file again without unmounting it: the
   * reader is looking at the code while it changes on disk, and a blank
   * "Loading…" for a read they asked for is worse than the old text.
   */
  const refreshFile = () => {
    if (refreshing) return
    const target = file
    const request = ++refreshRequestRef.current
    setRefreshing(true)
    window.pi.fs
      .read(target)
      .then((result) => {
        if (fileRef.current !== target || refreshRequestRef.current !== request) return
        if (!result.ok) {
          setContent(null)
          setError(result.reason)
          return
        }
        setError(null)
        setContent(result.file)
        // The find index belongs to the code that just went away; `onReady`
        // rebuilds it for the new one once highlighting lands.
        findIndexRef.current = null
        linesRef.current = null
      })
      .catch(() => {
        if (fileRef.current !== target || refreshRequestRef.current !== request) return
        setContent(null)
        setError('unreadable')
      })
      .finally(() => {
        if (refreshRequestRef.current === request) setRefreshing(false)
      })
  }

  /** The system's own application for this file, beside the app's reader. */
  const openWithDefaultApp = () => {
    if (!content) return
    void window.pi.fs.openWithDefaultApp(content.path).then(
      (failure) => {
        if (!failure) return
        showToast(
          t('Could not open the file: {message}').replace('{message}', () => t(failure)),
          'error'
        )
      },
      () => showToast(t('Could not open the file'), 'error')
    )
  }

  const askAboutFile = () => {
    if (!content) return
    const rel = relativePath(root ?? '', content.path).replace(/\\/g, '/')
    const target = selectedRange
      ? `@${rel}${formatLineRangeSuffix(selectedRange)}`
      : rel
    insertIntoComposer(t('Take a look at {file} and tell me').replace('{file}', () => target))
  }

  const applyJump = useCallback(() => {
    const wanted = Number.parseInt(jump, 10)
    const targetLine = jumpRevealTarget(wanted, lineCount)
    if (targetLine === null) return
    hasJumpedRef.current = true
    const lines = renderedLines()
    if (lines && targetLine <= lines.length) {
      pendingJumpRef.current = null
      revealLine(targetLine)
      return
    }
    pendingJumpRef.current = targetLine
    setJumpedLine(targetLine)
  }, [jump, lineCount, revealLine, renderedLines])

  /**
   * `Ctrl+F` means this file while the viewer has the keyboard. Stopping the
   * event keeps the conversation-level search from opening behind it.
   */
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === 'f'
    ) {
      event.preventDefault()
      event.stopPropagation()
      // Finding walks the numbered source, so a document reader is switched
      // over first; the find bar then searches the lines that just rendered.
      if ((content?.language === 'markdown' || content?.language === 'html') && !sourceMode) {
        setSourceMode(true)
      }
      openFind()
      return
    }
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey &&
      event.key === '/' &&
      !actionsMenuOpenRef.current
    ) {
      const target = event.target
      const editable =
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      if (!editable) {
        event.preventDefault()
        event.stopPropagation()
        if ((content?.language === 'markdown' || content?.language === 'html') && !sourceMode) {
          setSourceMode(true)
        }
        openFind()
        return
      }
    }
    if (
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      event.key === 'F3' &&
      findOpenRef.current &&
      !actionsMenuOpenRef.current
    ) {
      event.preventDefault()
      event.stopPropagation()
      step(event.shiftKey ? -1 : 1)
      return
    }
    // While the file-actions menu is open it owns Escape: leaving the key
    // unmarked lets it reach the popover, which closes the menu and marks it
    // itself. Clearing the find bar or a selection waits for the next press.
    if (event.key === 'Escape' && findOpenRef.current && !actionsMenuOpenRef.current) {
      event.preventDefault()
      event.stopPropagation()
      closeFind()
      return
    }
    if (event.key === 'Escape' && selectedRangeRef.current && !actionsMenuOpenRef.current) {
      event.preventDefault()
      event.stopPropagation()
      setSelectedRange(null)
    }
  }

  if (error) {
    return (
      <div className="drawer__empty" role="alert">
        <div>{readFailureMessage(error, t)}</div>
        {/* The path is the reading: a deleted row, a change list entry or a
            link can outlive the file it names, and the place is what says
            which one went. */}
        <div className="drawer__empty-path" title={file}>
          {file}
        </div>
        <button
          type="button"
          className="btn btn--sm drawer__empty-action"
          onClick={() => setReloadToken((token) => token + 1)}
        >
          {t('Try again')}
        </button>
      </div>
    )
  }
  if (!content) {
    return (
      <div className="drawer__empty" role="status">
        <span className="drawer__empty-loading">
          <span className="spinner" aria-hidden="true" />
          <span>{t('Loading…')}</span>
        </span>
      </div>
    )
  }

  const isMarkdown = content.language === 'markdown'
  const isHtml = content.language === 'html'
  // The source-only tools (find, line jump, wrap, line selection) need the
  // numbered code; a rendered document has none of them.
  const codeTools = (!isMarkdown && !isHtml) || sourceMode
  // The mounted page only grows while one file is on screen. Find mounts the
  // whole file (its search walks rendered lines) and closing the bar must not
  // unmount the lines the reader is standing on: that threw away their place
  // and the highlight they had just jumped to. A new file starts over.
  const revealThrough = revealed.file === file ? Math.max(revealed.through, wantedReveal) : wantedReveal

  /**
   * The bar names the file, so its own name is the part that must survive a
   * narrow panel: the place gives way first, and the whole address stays in the
   * tooltip. `relativePath` keeps a workspace file short; a file outside it
   * keeps its absolute directory, which is then the part that is truncated.
   */
  const crumb = splitPathForDisplay(relativePath(root ?? '', content.path))

  return (
    <div className="viewer" data-wrap={wrap ? 'true' : 'false'} onKeyDown={onKeyDown}>
      <div className="viewer__bar">
        <span className="viewer__crumb">
          <span className="viewer__crumb-path" title={content.path}>
            <FileIcon name={content.path} size={14} />
            {crumb.dir ? <span className="viewer__crumb-dir">{crumb.dir}</span> : null}
            <span className="viewer__crumb-name">{crumb.name}</span>
          </span>
        </span>
        {content.truncated ? <span className="change__badge">{t('truncated')}</span> : null}
        {line ? <span className="change__badge">{t('line')} {line}</span> : null}
        <span className="viewer__meta">{content.size ? formatBytes(content.size) : ''}</span>
        <div className="viewer__actions">
          {codeTools ? (
            <>
              <button
                type="button"
                className="ghost-btn"
                data-active={findOpen ? 'true' : 'false'}
                onClick={openFind}
                title={t('Search the file')}
                aria-label={t('Search the file')}
                aria-expanded={findOpen}
              >
                <Search size={14} />
              </button>
              <input
                className="fv-jump"
                value={jump}
                placeholder={t('Line #')}
                aria-label={t('Go to line')}
                title={t('Go to line')}
                inputMode="numeric"
                spellCheck={false}
                onChange={(event) => setJump(event.target.value.replace(/[^\d]/g, ''))}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    applyJump()
                  }
                }}
              />
              <button
                type="button"
                className="ghost-btn"
                data-active={wrap ? 'true' : 'false'}
                onClick={() => setWrap((value) => !value)}
                title={t('Wrap long lines')}
                aria-label={t('Wrap long lines')}
                aria-pressed={wrap}
              >
                <WrapText size={14} />
              </button>
              {selectedRange ? (
                <button
                  type="button"
                  className="ghost-btn fv-range-btn"
                  data-active="true"
                  title={t('Insert selected lines into composer')}
                  aria-label={t('Insert selected lines into composer')}
                  onClick={() => {
                    const rel = relativePath(root ?? '', content.path).replace(/\\/g, '/')
                    insertIntoComposer(`@${rel}${formatLineRangeSuffix(selectedRange)} `)
                  }}
                >
                  <MessageSquarePlus size={13} />
                  <span>
                    {selectedRange.start === selectedRange.end
                      ? `L${selectedRange.start}`
                      : `L${selectedRange.start}–L${selectedRange.end}`}
                  </span>
                </button>
              ) : null}
            </>
          ) : null}
          {/* The bar's primary cluster, kept on one line when the source
              tools wrap: the eye, refresh, copy, and the door out of the app
              are read together, the way the screenshot arranges them. */}
          <div className="viewer__primary">
            {isMarkdown || isHtml ? (
              <button
                type="button"
                className="ghost-btn viewer__preview-toggle"
                data-active={!sourceMode ? 'true' : 'false'}
                onClick={() => {
                  if (sourceMode) resetFind()
                  setSourceMode((value) => !value)
                }}
                title={sourceMode ? t('Preview rendered output') : t('Show source code')}
                aria-label={sourceMode ? t('Preview rendered output') : t('Show source code')}
                aria-pressed={!sourceMode}
              >
                <Eye size={15} />
              </button>
            ) : null}
            <button
              type="button"
              className="ghost-btn"
              onClick={refreshFile}
              disabled={refreshing}
              aria-busy={refreshing || undefined}
              title={refreshing ? t('Refreshing…') : t('Refresh the file')}
              aria-label={refreshing ? t('Refreshing…') : t('Refresh the file')}
            >
              <RefreshCw size={14} className={refreshing ? 'spin' : undefined} />
            </button>
            <button
              type="button"
              className="ghost-btn"
              onClick={() => void copy('file')}
              title={t('Copy the file')}
              aria-label={t('Copy the file')}
            >
              {copied === 'file' ? <Check size={14} /> : <Copy size={14} />}
            </button>
            {/* The far right of the bar is the door out of the app: the
                system's own application for the file, with the other
                file-wide actions under the split's chevron. */}
            <Popover
              align="right"
              width={220}
              renderTrigger={({ open, toggle, close }) => {
                actionsMenuOpenRef.current = open
                return (
                  <span className="viewer__open">
                    <button
                      type="button"
                      className="viewer__open-main"
                      onClick={() => {
                        // The action leaves the bar; an open menu over it goes
                        // with the click instead of staying up behind the
                        // window the system app brings forward.
                        if (open) close()
                        openWithDefaultApp()
                      }}
                      title={t('Open with default app')}
                      aria-label={t('Open with default app')}
                    >
                      <ExternalLink size={14} />
                    </button>
                    <button
                      type="button"
                      className="viewer__open-more"
                      onClick={toggle}
                      title={t('File actions')}
                      aria-label={t('File actions')}
                      aria-haspopup="menu"
                      aria-expanded={open}
                    >
                      <ChevronDown size={12} />
                    </button>
                  </span>
                )
              }}
            >
              {(close) => (
                <div role="menu" aria-label={t('File actions')}>
                  <button
                    className="popover__item"
                    role="menuitem"
                    onClick={() => {
                      close()
                      openWithDefaultApp()
                    }}
                  >
                    <ExternalLink size={13} /> {t('Open with default app')}
                  </button>
                  <button
                    className="popover__item"
                    role="menuitem"
                    onClick={() => {
                      close()
                      void window.pi.fs.reveal(content.path)
                    }}
                  >
                    <FolderOpen size={13} /> {t('Reveal in the file manager')}
                  </button>
                  <button
                    className="popover__item"
                    role="menuitem"
                    onClick={() => {
                      close()
                      void copy('path').then((done) => {
                        if (done) showToast(t('Copied to clipboard'))
                      })
                    }}
                  >
                    <Link2 size={13} /> {t('Copy the path of the file')}
                  </button>
                  <button
                    className="popover__item"
                    role="menuitem"
                    onClick={() => {
                      close()
                      askAboutFile()
                    }}
                  >
                    <MessageSquarePlus size={13} /> {t('Ask Pi about this file')}
                  </button>
                </div>
              )}
            </Popover>
          </div>
        </div>
      </div>

      {codeTools && findOpen ? (
        <div className="fv-find">
          <Search size={12} className="fv-find__icon" />
          <input
            ref={findInputRef}
            className="fv-find__input"
            value={query}
            placeholder={t('Search the file')}
            aria-label={t('Search the file')}
            spellCheck={false}
            onChange={(event) => {
              queryRef.current = event.target.value
              setQuery(event.target.value)
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
              if (event.key === 'Enter') {
                event.preventDefault()
                step(event.shiftKey ? -1 : 1)
              }
            }}
          />
          <span className="fv-find__count" role="status" aria-live="polite">
            {query
              ? count
                ? `${active + 1} ${t('of')} ${count}`
                : t('No matches')
              : ''}
          </span>
          <button
            type="button"
            className="icon-btn"
            disabled={!count}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => step(-1)}
            title={t('Go to the previous search hit')}
            aria-label={t('Go to the previous search hit')}
          >
            <ArrowUp size={12} />
          </button>
          <button
            type="button"
            className="icon-btn"
            disabled={!count}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => step(1)}
            title={t('Go to the next search hit')}
            aria-label={t('Go to the next search hit')}
          >
            <ArrowDown size={12} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={closeFind}
            title={t('Close search')}
            aria-label={t('Close search')}
          >
            <X size={12} />
          </button>
        </div>
      ) : null}

      {isMarkdown && !sourceMode ? (
        <div className="viewer__md" tabIndex={0} ref={handleMdHost}>
          <Markdown resolveImage={resolveImage} stripHtml>
            {content.content}
          </Markdown>
        </div>
      ) : isHtml && !sourceMode ? (
        // Scripts may run; the frame stays a unique origin, so a page cannot
        // read the app that opened it. Same-origin is the grant that would
        // let it, and it is deliberately absent.
        //
        // The document is served from `pi-preview:` (see the effect above),
        // which is what lets its own script run at all. Until that address
        // arrives — and if the gate refuses one — the text the viewer already
        // holds renders the page, just without its script.
        preview?.url ? (
          <iframe
            className="viewer__html"
            sandbox="allow-scripts allow-forms"
            referrerPolicy="no-referrer"
            src={preview.url}
            title={t('Preview')}
          />
        ) : (
          <iframe
            className="viewer__html"
            sandbox="allow-scripts allow-forms"
            referrerPolicy="no-referrer"
            srcDoc={preview ? content.content : ''}
            title={t('Preview')}
          />
        )
      ) : (
        <div className="viewer__code-wrap" onClick={handleCodeClick} onKeyDown={handleCodeKeyDown}>
          <CodeSnippet
            code={content.content}
            sourceLineCount={lineCount}
            language={content.language}
            className="viewer__code"
            onHost={handleHost}
            onReady={handleReady}
            revealLine={revealThrough}
          />
        </div>
      )}
    </div>
  )
}
