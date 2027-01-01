/**
 * The one Markdown pipeline, with the parse cached per answer.
 *
 * `react-markdown` builds a fresh `unified` processor and parses the whole
 * document **on every render** — its comment about array identity is the array
 * of plugins, not a cache. A reopened conversation renders every settled answer
 * again, so a 400-turn remount paid the parse 400 times even though none of the
 * text had changed; typing in the in-thread search paid it again for every
 * answer on screen on every keystroke.
 *
 * This module is that pipeline, once: one processor per plugin set, and the
 * **hast tree cached per (plugin set, text)** so a re-render skips tokenizing,
 * remark plugins and `remark-rehype`, and only turns the tree into React
 * elements. The tree kept is the `post`-transform output of `react-markdown`
 * itself: raw HTML is turned into text and URLs are sanitised before caching.
 *
 * A **live tail** is the one text that must be parsed but not kept: the
 * streaming transcript hands over a different string on every animation frame,
 * so a kept tail would fill the whole cache with strings no render asks for
 * again and evict the settled answers the cache exists for. `StreamingText`
 * passes `streaming`, which becomes `keep: false` here.
 *
 * `tests/markdown-render.test.ts` compares the whole element tree with
 * `react-markdown`'s for a corpus of documents, and
 * `scripts/perf/markdown-cache.mjs` holds the counts in the gate.
 */
import { unified, type PluggableList, type Processor } from 'unified'
import remarkParse from 'remark-parse'
import remarkRehype from 'remark-rehype'
import { toJsxRuntime } from 'hast-util-to-jsx-runtime'
import { visit } from 'unist-util-visit'
import { urlAttributes } from 'html-url-attributes'
import { VFile } from 'vfile'
import type { Element, Root } from 'hast'
import { Fragment, jsx, jsxs } from 'react/jsx-runtime'
import type { ReactElement } from 'react'
import type { Components } from 'react-markdown'

/** How many characters of cached trees the process keeps, and how many answers. */
const MAX_CACHED_CHARS = 4_000_000
const MAX_CACHED_TREES = 1_000
/** A tree this large is parsed again rather than kept: one answer must not fill the cache. */
const MAX_CACHEABLE_CHARS = 200_000

/** The mdast→hast pipeline unified's generics describe for this stack. */
type MarkdownProcessor = Processor<Root, Root, Root, undefined, undefined>

interface CachedTree {
  tree: Root
  chars: number
  plainParagraphs?: readonly string[]
}

const processors = new WeakMap<PluggableList, MarkdownProcessor>()
const trees = new Map<string, CachedTree>()
let cachedChars = 0
let parses = 0
let hits = 0

/**
 * True when `text` contains any token that could activate one of the five
 * `remark-gfm` extensions (tables `|`, strikethrough `~`, task lists `[ ]`/`[x]`,
 * footnotes `[^`, or autolink literals `www.` / `http(s)://` / `mailto:` / `xmpp:` / `@`).
 *
 * Skipping `remark-gfm` when none of these characters appear produces an
 * identical hast tree while avoiding the GFM micromark hooks (~1.7x faster).
 */
const GFM_SYNTAX_RE = /[|~]|\[[ xX]\]|\[\^|(?:www\.|https?:\/\/|mailto:|xmpp:|@)/i

/**
 * Characters that can trigger any CommonMark inline construct, HTML entity,
 * backslash escape, fenced code block, blockquote, line-ending normalization,
 * tab expansion, or NUL replacement.
 */
const PLAIN_DISALLOWED_RE = /[*_`~[\]<>\\&!\r\t\0]/

/**
 * Line-level patterns that can trigger CommonMark block constructs (indented
 * code, ATX/setext headings, thematic breaks, unordered/ordered lists) or
 * leading/trailing space trimming and hard line breaks.
 */
const PLAIN_LINE_BLOCK_RE = /(?:^|\n)(?:[ #\-+=]|\d{1,9}[.)](?: |\n|$))| (?:\n|$)/

export function needsGfmParser(text: string): boolean {
  return GFM_SYNTAX_RE.test(text)
}

/**
 * Fast-path parser for plain prose when no remark plugins are active.
 * Returns the paragraph texts if CommonMark is guaranteed to parse `text`
 * exclusively into plain `<p>` elements, or null to fall back to unified.
 */
function tryPlainParagraphs(text: string): string[] | null {
  if (PLAIN_DISALLOWED_RE.test(text) || PLAIN_LINE_BLOCK_RE.test(text)) return null
  let start = 0
  let end = text.length
  while (start < end && text.charCodeAt(start) === 10) start += 1
  while (end > start && text.charCodeAt(end - 1) === 10) end -= 1
  if (start >= end) return []
  const body = start === 0 && end === text.length ? text : text.slice(start, end)
  if (!body.includes('\n\n')) return [body]
  return body.split(/\n{2,}/)
}

const SIMPLE_DISALLOWED_RE = /[_~[\]<>\\&!\r\t\0]/
const SIMPLE_LINE_BLOCK_RE = /(?:^|\n)(?:[ #\-+=]|\d{1,9}[.)](?: |\n|$))/

function simpleElement(tagName: string, children: Element['children']): Element {
  return { type: 'element', tagName, properties: {}, children }
}

function wordChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code > 127
}

const BOLD_NEIGHBOUR_PUNCTUATION = new Set(['。', '，', '、', '；', '：', '！', '？', '（', '）', '「', '」', '《', '》'])

function boldNeighbourBlocks(text: string, index: number): boolean {
  return wordChar(text.charCodeAt(index)) && !BOLD_NEIGHBOUR_PUNCTUATION.has(text[index]!)
}

/** Simple inline code and non-nested bold. Anything ambiguous uses unified. */
function simpleInline(text: string): Element['children'] | null {
  let tick = text.indexOf('`')
  let star = text.indexOf('*')
  if (tick < 0 && star < 0) return [{ type: 'text', value: text }]
  const out: Element['children'] = []
  let at = 0
  while (at < text.length) {
    if (tick >= 0 && tick < at) tick = text.indexOf('`', at)
    if (star >= 0 && star < at) star = text.indexOf('*', at)
    const next = tick < 0 ? star : star < 0 ? tick : Math.min(tick, star)
    if (next < 0) {
      out.push({ type: 'text', value: text.slice(at) })
      break
    }
    if (next > at) out.push({ type: 'text', value: text.slice(at, next) })
    if (next === tick) {
      const end = text.indexOf('`', next + 1)
      if (end <= next + 1 || text.charCodeAt(end + 1) === 96) return null
      const code = text.slice(next + 1, end)
      if (code.includes('\n') || code.includes('*') || code.charCodeAt(0) === 32 || code.charCodeAt(code.length - 1) === 32) return null
      out.push(simpleElement('code', [{ type: 'text', value: code }]))
      at = end + 1
    } else {
      if (text.charCodeAt(next + 1) !== 42) return null
      const end = text.indexOf('**', next + 2)
      if (end <= next + 2) return null
      const inner = text.slice(next + 2, end)
      if (inner.includes('*') || inner.includes('`') || inner.includes('\n')) return null
      if (!boldNeighbourBlocks(inner, 0) || !boldNeighbourBlocks(inner, inner.length - 1)) return null
      if (next > 0 && boldNeighbourBlocks(text, next - 1)) return null
      if (end + 2 < text.length && (boldNeighbourBlocks(text, end + 2) || text.charCodeAt(end + 2) === 42)) return null
      out.push(simpleElement('strong', [{ type: 'text', value: inner }]))
      at = end + 2
    }
  }
  return out
}

/**
 * Common answers made of prose, inline code, bold, headings and flat bullet
 * lists. Blocks must be separated by a blank line; mixed or nested blocks,
 * and every unsupported construct, keep the unified pipeline.
 */
function trySimpleBlocks(text: string): Root | null {
  if (text.length > MAX_CACHEABLE_CHARS || SIMPLE_DISALLOWED_RE.test(text) || / (?:\n|$)/.test(text)) return null
  let start = 0
  let end = text.length
  while (start < end && text.charCodeAt(start) === 10) start += 1
  while (end > start && text.charCodeAt(end - 1) === 10) end -= 1
  if (start >= end) return null
  const blocks = text.slice(start, end).split(/\n{2,}/)
  const children: Root['children'] = []
  for (const block of blocks) {
    if (children.length) children.push({ type: 'text', value: '\n' })
    if (block.charCodeAt(0) === 35) {
      let level = 0
      while (block.charCodeAt(level) === 35) level += 1
      if (level > 6 || block.charCodeAt(level) !== 32 || block.includes('\n')) return null
      const heading = block.slice(level + 1)
      if (!heading || (!wordChar(heading.charCodeAt(0)) && heading.charCodeAt(0) !== 96)) return null
      if (heading.includes('#')) return null
      const inline = simpleInline(heading)
      if (!inline) return null
      children.push(simpleElement('h' + level, inline))
    } else if (block.startsWith('- ')) {
      // Adjacent bullet lists separated by blank lines form one loose list,
      // whose items contain paragraphs. Leave that layout to unified.
      const previous = children[children.length - 2]
      if (previous && previous.type === 'element' && previous.tagName === 'ul') return null
      const items: Element['children'] = [{ type: 'text', value: '\n' }]
      for (const line of block.split('\n')) {
        if (!line.startsWith('- ')) return null
        const item = line.slice(2)
        if (!item || SIMPLE_LINE_BLOCK_RE.test(item)) return null
        const inline = simpleInline(item)
        if (!inline) return null
        items.push(simpleElement('li', inline), { type: 'text', value: '\n' })
      }
      children.push(simpleElement('ul', items))
    } else {
      if (SIMPLE_LINE_BLOCK_RE.test(block)) return null
      const inline = simpleInline(block)
      if (!inline) return null
      children.push(simpleElement('p', inline))
    }
  }
  return { type: 'root', children }
}

function buildPlainTree(paragraphs: readonly string[]): Root {
  const children: Root['children'] = []
  for (let i = 0; i < paragraphs.length; i += 1) {
    if (i > 0) children.push({ type: 'text', value: '\n' })
    children.push({
      type: 'element',
      tagName: 'p',
      properties: {},
      children: [{ type: 'text', value: paragraphs[i] }]
    })
  }
  return { type: 'root', children }
}

function postPlain(
  tree: Root,
  paragraphs: readonly string[],
  components: Components | undefined
): ReactElement {
  if (paragraphs.length === 0) return jsx(Fragment, {}) as ReactElement
  const P = components?.p ?? 'p'
  if (paragraphs.length === 1) {
    return jsx(Fragment, {
      children: jsx(P, { node: tree.children[0], children: paragraphs[0] }, 'p-0')
    }) as ReactElement
  }
  const children: (string | ReactElement)[] = new Array(paragraphs.length * 2 - 1)
  for (let i = 0; i < paragraphs.length; i += 1) {
    if (i > 0) children[i * 2 - 1] = '\n'
    children[i * 2] = jsx(
      P,
      { node: tree.children[i * 2], children: paragraphs[i] },
      `p-${i}`
    ) as ReactElement
  }
  return jsxs(Fragment, { children }) as ReactElement
}

/** The renderer pipeline's counters, for the unit tests and the perf gate. */
export function getMarkdownRenderStats(): {
  parses: number
  hits: number
  entries: number
  chars: number
} {
  return { parses, hits, entries: trees.size, chars: cachedChars }
}

/** Forget every parsed tree (tests). */
export function resetMarkdownRenderCache(): void {
  trees.clear()
  cachedChars = 0
  parses = 0
  hits = 0
}

const pluginSetIds = new WeakMap<PluggableList, number>()
let nextPluginSetId = 0

function pluginSetId(plugins: PluggableList): number {
  let id = pluginSetIds.get(plugins)
  if (id === undefined) {
    id = nextPluginSetId++
    pluginSetIds.set(plugins, id)
  }
  return id
}

/**
 * The processor for one plugin set.
 *
 * `unified` freezes a processor on its first run, so a second run of the same
 * processor is safe; building it once removes the plugin registration (and the
 * extension combination `remark-gfm` makes) from every parse but the first.
 */
function processorFor(remarkPlugins: PluggableList): MarkdownProcessor {
  const existing = processors.get(remarkPlugins)
  if (existing) return existing
  const created = unified()
    .use(remarkParse)
    .use(remarkPlugins)
    // The options `react-markdown` passes: raw HTML has to survive the
    // mdast→hast step for `post` to turn it into text.
    .use(remarkRehype, { allowDangerousHtml: true }) as unknown as MarkdownProcessor
  processors.set(remarkPlugins, created)
  return created
}

/** `react-markdown`'s default URL policy, without its `encode` step. */
function defaultUrlTransform(value: string): string {
  const colon = value.indexOf(':')
  const questionMark = value.indexOf('?')
  const numberSign = value.indexOf('#')
  const slash = value.indexOf('/')
  if (
    colon === -1 ||
    (slash !== -1 && colon > slash) ||
    (questionMark !== -1 && colon > questionMark) ||
    (numberSign !== -1 && colon > numberSign) ||
    /^(https?|ircs?|mailto|xmpp)$/i.test(value.slice(0, colon))
  ) {
    return value
  }
  return ''
}

/**
 * `react-markdown`'s `post`: neutralise raw HTML, sanitise URLs, then turn the
 * hast tree into React elements.
 *
 * Only publish a tree once this pass has succeeded. Components receive the
 * shared nodes through passNode and must treat them as read-only.
 */
function sanitizeTree(tree: Root): void {
  visit(tree, (node, index, parent) => {
    if (node.type === 'raw' && parent && typeof index === 'number') {
      parent.children[index] = { type: 'text', value: node.value }
      return index
    }
    if (node.type === 'element') {
      for (const key of Object.keys(node.properties)) {
        if (!Object.hasOwn(urlAttributes, key)) continue
        const test = urlAttributes[key]
        if (test !== null && !test.includes(node.tagName)) continue
        const value = node.properties[key]
        node.properties[key] = defaultUrlTransform(String(value || ''))
      }
    }
  })
}

function post(tree: Root, components: Components | undefined): ReactElement {
  return toJsxRuntime(tree, {
    Fragment,
    components,
    ignoreInvalidStyle: true,
    jsx,
    jsxs,
    passKeys: true,
    passNode: true
  }) as ReactElement
}

/** The hast tree for one document, parsed once and kept for the next render when `keep` is set. */
function treeFor(text: string, remarkPlugins: PluggableList, keep: boolean): CachedTree {
  const key = `${pluginSetId(remarkPlugins)}\u0000${text}`
  const cached = trees.get(key)
  if (cached) {
    // Least recently used: refresh the insertion order of the hit.
    trees.delete(key)
    trees.set(key, cached)
    hits += 1
    return cached
  }
  let entry: CachedTree
  const plainParagraphs = remarkPlugins.length === 0 ? tryPlainParagraphs(text) : null
  const simpleTree = remarkPlugins.length === 0 && plainParagraphs === null ? trySimpleBlocks(text) : null
  if (plainParagraphs !== null) {
    entry = { tree: buildPlainTree(plainParagraphs), chars: text.length, plainParagraphs }
  } else if (simpleTree !== null) {
    entry = { tree: simpleTree, chars: text.length }
  } else {
    const processor = processorFor(remarkPlugins)
    const file = new VFile({ value: text })
    const tree = processor.runSync(processor.parse(file), file) as unknown as Root
    sanitizeTree(tree)
    entry = { tree, chars: text.length }
  }
  parses += 1
  if (keep && text.length <= MAX_CACHEABLE_CHARS) {
    trees.set(key, entry)
    cachedChars += text.length
    while (trees.size > MAX_CACHED_TREES || cachedChars > MAX_CACHED_CHARS) {
      const oldest = trees.keys().next().value
      if (oldest === undefined) break
      const evicted = trees.get(oldest)
      if (evicted) cachedChars -= evicted.chars
      trees.delete(oldest)
    }
  }
  return entry
}

/**
 * Render one Markdown document.
 *
 * The returned elements are new every call (React needs them), but the parse
 * behind them is paid once per (plugin set, text) for the life of the process.
 *
 * `keep` false parses without inserting: the text is a live tail, and the next
 * frame will hand over a different one. A tail that happens to match a kept
 * tree still reads it — the refusal is about what streaming writes, not what it
 * may reuse.
 */
export function renderMarkdown(
  text: string,
  remarkPlugins: PluggableList,
  components: Components | undefined,
  keep = true
): ReactElement {
  if (!text) return jsx(Fragment, {}) as ReactElement
  const entry = treeFor(text, remarkPlugins, keep)
  if (entry.plainParagraphs !== undefined) {
    return postPlain(entry.tree, entry.plainParagraphs, components)
  }
  return post(entry.tree, components)
}
