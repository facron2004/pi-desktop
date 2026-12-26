import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { remarkSoftBreaks, type SoftBreakNode } from '../src/renderer/src/lib/remark-soft-breaks'
import { countComposerBreaks, detectMention } from '../src/renderer/src/lib/composer-input'

test('composer sizing stops at overflow and recomputes after deletes or replacements', () => {
  for (const limit of [1, 3, 5, 9, Infinity]) {
    for (const text of ['', 'abc', '\n'.repeat(6), '中文\n行\n\n结尾', 'a'.repeat(10000), 'row\n'.repeat(10000)]) {
      assert.equal(countComposerBreaks(text, limit), Math.min(limit, text.split('\n').length - 1))
    }
  }
})

test('file suggestions match the word at every caret position, including long and non-ASCII paths', () => {
  const text = '邮件 user@example.org\n@相对目录/' + '子'.repeat(128) +
    '\t@a@b @src/a.ts\u3000@末尾\n' + 'word '.repeat(100) + '@'
  for (let cursor = 0; cursor <= text.length; cursor++) {
    const prefix = text.slice(0, cursor)
    const match = /(?:^|\s)@([^@\s]*)$/u.exec(prefix)
    const expected = match ? { start: prefix.lastIndexOf('@'), query: match[1], cursor } : null
    assert.deepEqual(detectMention(text, cursor), expected, 'cursor ' + cursor)
  }
})

/**
 * The box at the bottom of the conversation, and what leaves it.
 *
 * Two rules are load-bearing here and neither needs a DOM:
 *
 * - the textarea grows with the prompt and then scrolls, with the height limit
 *   written once — as a line count in the stylesheet — instead of as a pixel
 *   constant in the component;
 * - a prompt keeps the line structure it was typed with. CommonMark reads a
 *   single newline as a space, so the reader's own message rendered as one
 *   paragraph; `breaks` is what turns their Enter into a `<br>`.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

const paragraphOf = (value: string): SoftBreakNode => ({
  type: 'root',
  children: [{ type: 'paragraph', children: [{ type: 'text', value }] }]
})

test('a soft newline becomes a break, so the bubble keeps the lines that were typed', () => {
  const tree = paragraphOf('first\nsecond\nthird')
  remarkSoftBreaks()(tree)
  assert.deepEqual(tree.children?.[0]?.children, [
    { type: 'text', value: 'first' },
    { type: 'break' },
    { type: 'text', value: 'second' },
    { type: 'break' },
    { type: 'text', value: 'third' }
  ])
})

test('a Windows line ending is one break, not two', () => {
  const tree = paragraphOf('first\r\nsecond')
  remarkSoftBreaks()(tree)
  assert.deepEqual(tree.children?.[0]?.children, [
    { type: 'text', value: 'first' },
    { type: 'break' },
    { type: 'text', value: 'second' }
  ])
})

test('text without a newline is left exactly as it was', () => {
  const node: SoftBreakNode = { type: 'text', value: 'one line' }
  const tree: SoftBreakNode = { type: 'root', children: [{ type: 'paragraph', children: [node] }] }
  remarkSoftBreaks()(tree)
  assert.equal(tree.children?.[0]?.children?.[0], node, 'a one-line prompt was rebuilt')
})

test('code keeps its newlines: they are code, not layout', () => {
  const code: SoftBreakNode = { type: 'code', value: 'line one\nline two' }
  const inlineCode: SoftBreakNode = { type: 'inlineCode', value: 'a\nb' }
  const tree: SoftBreakNode = { type: 'root', children: [code, { type: 'paragraph', children: [inlineCode] }] }
  remarkSoftBreaks()(tree)
  assert.equal(tree.children?.[0], code)
  assert.equal(tree.children?.[1]?.children?.[0], inlineCode)
})

test('nested nodes are walked: a list item keeps its breaks too', () => {
  const tree: SoftBreakNode = {
    type: 'root',
    children: [
      {
        type: 'list',
        children: [{ type: 'listItem', children: [{ type: 'paragraph', children: [{ type: 'text', value: 'a\nb' }] }] }]
      }
    ]
  }
  remarkSoftBreaks()(tree)
  assert.deepEqual(tree.children?.[0]?.children?.[0]?.children?.[0]?.children, [
    { type: 'text', value: 'a' },
    { type: 'break' },
    { type: 'text', value: 'b' }
  ])
})

test('only the reader message opts in', () => {
  const item = read('src/renderer/src/components/MessageItem.tsx')
  assert.match(item, /<Markdown breaks>/, 'the user bubble stopped keeping its line breaks')
  const reply = read('src/renderer/src/components/conversation/StreamingText.tsx')
  assert.doesNotMatch(reply, /\bbreaks\b/, 'a reply now turns its soft line endings into breaks')
  const markdown = read('src/renderer/src/components/Markdown.tsx')
  assert.match(
    markdown,
    /const REMARK_PLUGINS_BROKEN = \[\.\.\.REMARK_PLUGINS, remarkSoftBreaks\]/,
    'the breaks prop no longer reaches the remark pipeline'
  )
})

test('the box stops at five lines, and the stylesheet owns that number', () => {
  const css = read('src/renderer/src/styles/global.css')
  const block = /\.composer__input \{([^}]*)\}/.exec(css)?.[1] ?? ''
  assert.match(block, /--composer-lines: 5;/, 'the visible line count moved or disappeared')
  assert.match(
    block,
    /max-height: calc\(var\(--leading-composer\) \* var\(--composer-lines\) \+ var\(--sp-4\) \+ var\(--sp-2\)\);/,
    'the textarea limit is no longer a line count (a pixel height stops tracking the font scale)'
  )
  assert.doesNotMatch(block, /max-height: 240px/, 'the old ten-line limit came back')
})

test('the component reads that limit back instead of holding its own copy', () => {
  const composer = read('src/renderer/src/components/Composer.tsx')
  assert.doesNotMatch(composer, /\b240\b/, 'a pixel limit is still hard-coded in the composer')
  assert.match(
    composer,
    /const cap = sameBox && prev\.cap > 0 \? prev\.cap : composerMaxHeight\(node\)/,
    'the composer stopped reading the stylesheet limit'
  )
  assert.match(
    composer,
    /const limit = Number\.parseFloat\(getComputedStyle\(node\)\.maxHeight\)/,
    'the composer no longer resolves the limit from computed style'
  )
})
