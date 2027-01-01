import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement, isValidElement, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  getMarkdownRenderStats,
  needsGfmParser,
  renderMarkdown,
  resetMarkdownRenderCache
} from '../src/renderer/src/lib/markdown-render'

/**
 * The pipeline has to draw exactly what `react-markdown` drew.
 *
 * `lib/markdown-render.ts` is that library's pipeline with the parse cached, so
 * every difference between them is a rendering regression. The comparison is
 * the element tree both of them return — tags, attributes and text, walked in
 * order — with the same component objects on both sides, over a corpus of the
 * constructs the transcript actually receives. The `node` prop is left out of
 * the walk: both sides pass the hast node the element came from, and that tree
 * is not what is painted.
 */
function paint(node: ReactNode): string {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return JSON.stringify(String(node))
  if (Array.isArray(node)) return `[${node.map((child) => paint(child)).join(',')}]`
  if (!isValidElement(node)) return `?${String(node)}`
  const { type, props } = node as { type: unknown; props: Record<string, unknown> }
  const name =
    typeof type === 'string'
      ? type
      : typeof type === 'function'
        ? (type as { name?: string }).name || 'component'
        : 'fragment'
  const attributes = Object.keys(props)
    .filter((key) => key !== 'children' && key !== 'node')
    .sort()
    .map((key) => {
      const value = props[key]
      return `${key}=${typeof value === 'function' ? 'fn' : JSON.stringify(value)}`
    })
    .join(',')
  return `<${name} ${attributes}>${paint(props.children as ReactNode)}</${name}>`
}
const plugins = [remarkGfm]

const components: Components = {
  a: ({ href, children }) => createElement('a', { href, 'data-cls': 'link' }, children),
  code: ({ className, children }) =>
    createElement('code', { className, 'data-cls': 'code' }, children),
  pre: ({ children }) => createElement('pre', { 'data-cls': 'pre' }, children),
  table: ({ children }) => createElement('table', { 'data-cls': 'table' }, children),
  img: ({ src, alt }) => createElement('img', { src, alt, 'data-cls': 'image' })
}

const corpus: Record<string, string> = {
  'headings and emphasis':
    '# Title\n\nA paragraph with **bold**, *italic* and `inline code`.\n\n## Second\n\n- one\n- two\n',
  'ordered and nested lists':
    '1. first\n2. second\n   - nested\n   - nested two\n3. third\n\n> a quote\n> over two lines\n',
  table: '| left | center | right |\n| :--- | :---: | ---: |\n| a | b | c |\n| longer cell | 2 | 3 |\n',
  'fenced code': '```ts\nconst a = 1\nconst b = 2\n```\n\nAfter the fence.\n',
  'links and images':
    'A [safe link](https://example.com/a?b=1) and a [relative one](./docs/a.md).\n\n[unsafe](javascript:alert(1))\n\n![alt text](https://example.com/i.png)\n',
  'raw html': 'Before\n\n<div class="x">inside</div>\n\nAfter <b>bold html</b> inline.\n',
  'gfm strikethrough and task list':
    '~~struck~~ and a task list:\n\n- [x] done\n- [ ] not done\n\n- [ ] another\n',
  'hard and soft breaks': 'line one\nline two\n\nline three  \nline four\n',
  autolink: 'See <https://example.com> and <mailto:a@example.com>.\n',
  'unicode and cjk': '一条中文回答，包含 `代码` 与 [链接](https://example.com/中文)。\n\n- 项目一\n- 项目二\n',
  'empty document': '',
  'only a fence': '```\nplain\n```\n',
  'theoretical worst case': '`a` **b** _c_ [d](e) ![f](g) # h\n\n- i\n\n> j\n',
  footnotes: 'A claim[^1].\n\n[^1]: The note.\n'
}

const draw = (text: string, pluginsUsed = plugins, componentsUsed = components, keep = true) =>
  paint(renderMarkdown(text, pluginsUsed, componentsUsed, keep))

const drawReference = (text: string, pluginsUsed = plugins, componentsUsed = components) =>
  paint(
    ReactMarkdown({ children: text, remarkPlugins: pluginsUsed, components: componentsUsed })
  )

test('the cached pipeline draws exactly what react-markdown drew', () => {
  for (const [name, text] of Object.entries(corpus)) {
    resetMarkdownRenderCache()
    const painted = draw(text)
    assert.equal(painted, drawReference(text), name)
    assert.equal(draw(text), painted, `${name} changed on remount`)
    if (text) assert.ok(painted.length > 10, `${name} painted nothing`)
  }
  // A few shapes have to be there for the comparison to mean anything.
  assert.match(draw(corpus.table), /<table /)
  assert.match(draw(corpus['fenced code']), /<code /)
  assert.match(draw(corpus['links and images']), /href="https:\/\/example\.com\/a\?b=1"/)
  // An unsafe protocol is refused by the policy on the first parse.
  assert.match(draw(corpus['links and images']), /href=""/)
})

test('the same document is parsed once and reused', () => {
  resetMarkdownRenderCache()
  const first = draw(corpus.table)
  const firstStats = getMarkdownRenderStats()
  const second = draw(corpus.table)
  const secondStats = getMarkdownRenderStats()
  assert.equal(firstStats.parses, 1)
  assert.equal(firstStats.hits, 0)
  assert.equal(second, first, 'the second draw changed the document')
  assert.equal(secondStats.parses, 1, 'the second draw parsed the document again')
  assert.equal(secondStats.hits, 1)
  assert.equal(secondStats.entries, 1)
})

test('a different plugin set is a different parse', () => {
  resetMarkdownRenderCache()
  const withGfm = draw(corpus.table, plugins)
  const withoutGfm = draw(corpus.table, [])
  assert.notEqual(withGfm, withoutGfm, 'the plugin set made no difference to the drawing')
  assert.equal(getMarkdownRenderStats().parses, 2)
  assert.equal(draw(corpus.table, plugins), withGfm, 'the cached draw changed with a second plugin set')
  assert.equal(getMarkdownRenderStats().hits, 1)
})

test('a reopened transcript parses each answer once, not once per mount', () => {
  resetMarkdownRenderCache()
  const answers = Object.values(corpus).filter((text) => text.length > 0)
  // The first mount: one parse each.
  const painted = answers.map((text) => draw(text))
  assert.equal(getMarkdownRenderStats().parses, answers.length)
  // The remount: the same answers, drawn again from the kept trees.
  const again = answers.map((text) => draw(text))
  const stats = getMarkdownRenderStats()
  assert.deepEqual(again, painted)
  assert.equal(stats.parses, answers.length, 'the remount parsed the answers again')
  assert.equal(stats.hits, answers.length)
})

test('a live tail is parsed but never kept, so streaming cannot evict settled answers', () => {
  resetMarkdownRenderCache()
  const answers = Object.values(corpus).filter((text) => text.length > 0)
  const painted = answers.map((text) => draw(text))
  const settled = getMarkdownRenderStats()
  assert.equal(settled.parses, answers.length)
  assert.equal(settled.entries, answers.length)

  // The streaming transcript renders a growing tail on every frame, and every
  // frame's string is different. Those renders are keep-false.
  for (const text of answers.slice(0, 3)) {
    const step = Math.max(1, Math.floor(text.length / 8))
    for (let cut = 1; cut <= text.length; cut += step) {
      draw(text.slice(0, cut), plugins, components, false)
    }
  }
  const streamed = getMarkdownRenderStats()
  assert.ok(streamed.parses > settled.parses, 'the streamed tails were not parsed')
  assert.equal(streamed.entries, settled.entries, 'a streamed tail entered the settled cache')

  // The settled trees survived the stream: re-rendering them parses nothing.
  const again = answers.map((text) => draw(text))
  const afterStream = getMarkdownRenderStats()
  assert.deepEqual(again, painted)
  assert.equal(afterStream.parses, streamed.parses, 'the stream evicted a settled answer')
  assert.equal(afterStream.entries, answers.length)
})

test('a tail is kept only by the render that happens once it has settled', () => {
  resetMarkdownRenderCache()
  const tail = `${corpus.table}\nstill being written`
  const streamed = draw(tail, plugins, components, false)
  assert.equal(getMarkdownRenderStats().parses, 1)
  assert.equal(getMarkdownRenderStats().entries, 0, 'a keep-false render filled the cache')
  // The next frame is a different string, so it parses again — a tail is
  // parsed, never reused, and the cache is kept for answers.
  assert.equal(draw(tail, plugins, components, false), streamed)
  assert.equal(getMarkdownRenderStats().parses, 2)
  assert.equal(getMarkdownRenderStats().entries, 0)
  // `streaming` flips false at text_end; that render is the settled one.
  assert.equal(draw(tail), streamed)
  assert.equal(getMarkdownRenderStats().parses, 3)
  assert.equal(getMarkdownRenderStats().entries, 1)
  assert.equal(draw(tail), streamed)
  assert.equal(getMarkdownRenderStats().parses, 3)
  assert.equal(getMarkdownRenderStats().hits, 1)
})

test('a keep-false render still reuses a kept tree', () => {
  resetMarkdownRenderCache()
  const settled = draw(corpus.table)
  assert.equal(draw(corpus.table, plugins, components, false), settled)
  const stats = getMarkdownRenderStats()
  assert.equal(stats.parses, 1)
  assert.equal(stats.hits, 1)
  assert.equal(stats.entries, 1)
})

test('a document too large to keep is drawn correctly and parsed again', () => {
  resetMarkdownRenderCache()
  // Over MAX_CACHEABLE_CHARS: one answer must not fill the cache.
  const huge = `${Array.from({ length: 25_000 }, (_, index) => `- line ${index}`).join('\n')}\n`
  assert.ok(huge.length > 200_000)
  const first = draw(huge)
  const second = draw(huge)
  assert.equal(second, first)
  assert.equal(getMarkdownRenderStats().parses, 2)
  assert.equal(getMarkdownRenderStats().entries, 0)
})

test('needsGfmParser detects all five GFM constructs and skips plain CommonMark', () => {
  assert.equal(needsGfmParser('| a | b |\n| - | - |'), true, 'table')
  assert.equal(needsGfmParser('~~deleted~~'), true, 'strikethrough')
  assert.equal(needsGfmParser('- [ ] todo'), true, 'unchecked task list')
  assert.equal(needsGfmParser('- [x] done'), true, 'checked task list')
  assert.equal(needsGfmParser('- [X] done'), true, 'uppercase checked task list')
  assert.equal(needsGfmParser('note[^1]'), true, 'footnote')
  assert.equal(needsGfmParser('visit www.example.com'), true, 'www autolink')
  assert.equal(needsGfmParser('see https://example.com'), true, 'https autolink')
  assert.equal(needsGfmParser('see http://example.com'), true, 'http autolink')
  assert.equal(needsGfmParser('mail me@example.com'), true, 'email autolink')
  assert.equal(needsGfmParser('mailto:me@example.com'), true, 'mailto autolink')
  assert.equal(needsGfmParser('xmpp:foo@bar'), true, 'xmpp autolink')
  assert.equal(needsGfmParser('# Title\n\nParagraph with **bold**, *italic*, `src/a.ts`, and [link](/path).\n\n```ts\nconst x = 1\n```'), false)
})

test('plain CommonMark pipeline matches remarkGfm identically whenever needsGfmParser is false', () => {
  for (const [name, source] of Object.entries(corpus)) {
    if (needsGfmParser(source)) continue
    resetMarkdownRenderCache()
    const withGfm = paint(renderMarkdown(source, plugins, components, true))
    const withoutGfm = paint(renderMarkdown(source, [], components, true))
    assert.equal(withoutGfm, withGfm, `plain pipeline diverged from remarkGfm on ${name}`)
  }
})

test('plain-paragraph fast path matches react-markdown across prose and CommonMark boundaries', () => {
  const cases = [
    'Simple single paragraph.',
    'First line\nsecond line in same paragraph.',
    'First paragraph.\n\nSecond paragraph.\n\n\nThird paragraph.',
    '\n\nLeading and trailing blank lines.\n\n',
    '\n\n',
    '中文回答第一段。\n\n中文回答第二段，包含数字 100% 和路径 src/a.ts。',
    '1. ordered list item',
    '1) paren ordered list item',
    '1.not-a-list',
    '- unordered list item',
    '+ plus list item',
    '# Heading',
    'Setext\n---',
    'Setext\n===',
    '~~~\ncode fence\n~~~',
    '    indented code',
    'trailing hard break  \nnext line',
    'trailing space ',
    ' leading space',
    'tab\tcharacter',
    'crlf\r\nline',
    'nul\0byte',
    'inline *em* and _em_ and `code` and &amp; and \\* and <b>raw</b> and [a](b) and ![i](u)',
  ]
  const customComponents: Components = {
    ...components,
    p: ({ children }) => createElement('p', { 'data-cls': 'paragraph' }, children)
  }
  for (const sample of cases) {
    resetMarkdownRenderCache()
    const cold = paint(renderMarkdown(sample, [], customComponents, true))
    const warm = paint(renderMarkdown(sample, [], customComponents, true))
    const ref = drawReference(sample, [], customComponents)
    assert.equal(cold, ref, `cold mismatch for ${JSON.stringify(sample)}`)
    assert.equal(warm, ref, `warm mismatch for ${JSON.stringify(sample)}`)
  }
})

test('simple headings, bullet lists, inline code and bold match react-markdown', () => {
  const tick = String.fromCharCode(96)
  const t = (value: string) => value.replaceAll('@', tick)
  const cases = [
    'Open @src/a.ts@ and read it.',
    '@code@',
    '@code@@other@ and @third@.',
    '**Bold** and **重点**。中文（**内容**）结束。',
    '# One\n\n## Two @file.ts@\n\n### Three\n\n#### Four\n\n##### Five\n\n###### Six **bold**',
    '- first @a@\n- **second** item\n- third',
    '\n\n## Heading\n\nParagraph with @code@.\nContinued **bold** line.\n\n\n- item\n\n',
    '- first @a@\n\n- second',
    '- first\n- second\n\n- third **bold**',
    '- first\n\nParagraph between lists.\n\n- second',
    'Heading with closing # #',
    '####### Seven',
    '# Heading\nfollowing paragraph',
    '- item\n  - nested',
    '- item\nparagraph continuation',
    '- - nested list',
    '- # heading inside item',
    '- ---',
    '- ===',
    'Paragraph\n- list\n\n@code@',
    'Paragraph\n===\n\nMore @code@',
    '@unclosed',
    '@@double@@',
    '@ padded @ and @ leading@ and @trailing @',
    '@multi\nline@',
    '**unclosed',
    '***triple***',
    'word**bold**word',
    '** bold ** and **bold**',
    'a **bold *nested*** text',
    '**outer @code@**',
    '@code**@ **bold**',
    '**first****second**',
    '***',
    'heading\n---',
    'Use @code@ and [link](https://example.com).',
    'Use **bold** | table',
    'Line @code@\r\nnext',
    'Trailing @code@ ',
    'Emoji 😀 @代码@ and **加粗**。'
  ].map(t)
  const custom: Components = {
    ...components,
    code: ({ children }) => createElement('code', { 'data-cls': 'custom-code' }, children),
    strong: ({ children }) => createElement('strong', { 'data-cls': 'custom-strong' }, children)
  }
  for (const sample of cases) {
    resetMarkdownRenderCache()
    const ref = drawReference(sample, [], custom)
    assert.equal(draw(sample, [], custom, false), ref, 'uncached mismatch for ' + JSON.stringify(sample))
    assert.equal(draw(sample, [], custom, true), ref, 'cold mismatch for ' + JSON.stringify(sample))
    assert.equal(draw(sample, [], custom, true), ref, 'cached mismatch for ' + JSON.stringify(sample))
    assert.equal(draw(sample, plugins, custom, false), drawReference(sample, plugins, custom), 'plugin mismatch for ' + JSON.stringify(sample))
  }
})
