import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CODE_LINE_PAGE, codeLineLimit, updateLineSelection, viewerLineCount } from '../src/renderer/src/lib/code-window'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { splitPathForDisplay } from '../src/renderer/src/lib/path'

test('moving a selection changes only its edges unless the rendered lines were replaced', () => {
  const changes: string[] = []
  const page = () => Array.from({ length: 1000 }, (_, i) => ({
    setAttribute: () => changes.push('+' + i),
    removeAttribute: () => changes.push('-' + i)
  } as unknown as HTMLElement))
  const lines = page()
  const before = { lines, start: 1, end: 999 }
  const after = { lines, start: 0, end: 998 }
  updateLineSelection(before, after)
  updateLineSelection(after, after)
  assert.deepEqual(changes.splice(0), ['-998', '+0'])
  const one = { lines, start: 2, end: 3 }
  const other = { lines, start: 5, end: 6 }
  updateLineSelection(null, one)
  updateLineSelection(one, other)
  updateLineSelection(other, { ...other, lines: page() })
  assert.deepEqual(changes, ['+2', '-2', '+5', '-5', '+5'])
})

test('viewer navigation counts trailing empty lines and treats CRLF as one break', () => {
  assert.equal(viewerLineCount(''), 0)
  assert.equal(viewerLineCount('one'), 1)
  assert.equal(viewerLineCount('a\r\n\r\nb\n'), 4)
  assert.equal(viewerLineCount('x\n'.repeat(200_000)), 200_001)
})

test('a short file is mounted whole', () => {
  assert.equal(codeLineLimit(12), 12)
  assert.equal(codeLineLimit(0), 0)
})

test('a long file mounts one page until the reader asks for more', () => {
  assert.equal(CODE_LINE_PAGE, 400)
  assert.equal(codeLineLimit(8000), 400)
  assert.equal(codeLineLimit(8000, 0, 2), 800)
  assert.equal(codeLineLimit(8000, 900), 900)
  assert.equal(codeLineLimit(8000, 9000), 8000)
})

test('a page added after a jump still adds a page', () => {
  // The window has to grow past the line the reader jumped to; with a bare
  // `pages * CODE_LINE_PAGE` maximum the control did nothing for the first
  // fifteen clicks after a jump into an 8 000-line file.
  assert.equal(codeLineLimit(8000, 900, 2), 1300)
  assert.equal(codeLineLimit(8000, 900, 3), 1700)
  assert.equal(codeLineLimit(8000, 6000, 2), 6400)
})

test('a value that cannot be a line count falls back to the first page', () => {
  assert.equal(codeLineLimit(8000, Number.NaN), 400)
  assert.equal(codeLineLimit(8000, 0, Number.NaN), 400)
  assert.equal(codeLineLimit(Number.NaN), 0)
})

test('FileViewer jumpRevealTarget expands code window on Go to line and Ask Pi includes selected range', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const viewer = readFileSync(resolve(process.cwd(), 'src/renderer/src/components/FileViewer.tsx'), 'utf8')
  const snippet = readFileSync(resolve(process.cwd(), 'src/renderer/src/components/CodeSnippet.tsx'), 'utf8')

  assert.match(viewer, /export function jumpRevealTarget\(wantedLine: number, totalLines: number\): number \| null/)
  assert.match(viewer, /setJumpedLine\(/)
  assert.match(viewer, /Math\.max\(line \?\? 0,\s*jumpedLine \?\? 0,\s*findOpen \? lineCount : 0\)/)
  assert.match(viewer, /pendingJumpRef\.current/)
  assert.match(viewer, /hasJumpedRef\.current/)
  assert.match(snippet, /\[code, html, limit, onReady\]/)

  assert.match(viewer, /function formatLineRangeSuffix\(/)
  assert.match(
    viewer,
    /const target = selectedRange\s*\?\s*`@\$\{rel\}\$\{formatLineRangeSuffix\(selectedRange\)\}`\s*:\s*rel[\s\S]{0,160}?insertIntoComposer\(t\('Take a look at \{file\} and tell me'\)\.replace\('\{file\}', \(\) => target\)\)/
  )
})

test('a path is split for the file bar: the place gives way, the name does not', () => {
  // The bar names a file, so the name is the last thing allowed to truncate.
  assert.deepEqual(splitPathForDisplay('src/renderer/app.tsx'), {
    dir: 'src/renderer',
    name: 'app.tsx'
  })
  assert.deepEqual(splitPathForDisplay('E:\\Program\\Pi Desktop\\AGENTS.md'), {
    dir: 'E:\\Program\\Pi Desktop',
    name: 'AGENTS.md'
  })
  // A bare name has no place to show, and a directory's trailing separator is
  // never part of its own name.
  assert.deepEqual(splitPathForDisplay('README.md'), { dir: '', name: 'README.md' })
  assert.deepEqual(splitPathForDisplay('src/renderer/'), { dir: 'src', name: 'renderer' })
})

test('a file that is still opening says it is loading', () => {
  const viewer = readFileSync(resolve(process.cwd(), 'src/renderer/src/components/FileViewer.tsx'), 'utf8')
  assert.match(
    viewer,
    /if \(!content\) \{[\s\S]{0,280}?className="drawer__empty" role="status"[\s\S]{0,200}?t\('Loading…'\)/
  )
})

test('the file bar names the file instead of printing its address', () => {
  const viewer = readFileSync(resolve(process.cwd(), 'src/renderer/src/components/FileViewer.tsx'), 'utf8')
  const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/file-viewer.css'), 'utf8')
  assert.match(viewer, /const crumb = splitPathForDisplay\(relativePath\(root \?\? '', content\.path\)\)/)
  // The address is the tooltip; the row itself carries the two halves.
  assert.match(viewer, /<span className="viewer__crumb-path" title=\{content\.path\}>/)
  assert.match(viewer, /<span className="viewer__crumb-dir">\{crumb\.dir\}<\/span>/)
  assert.match(viewer, /<span className="viewer__crumb-name">\{crumb\.name\}<\/span>/)
  assert.doesNotMatch(viewer, /viewer__crumb-text/, 'the bar still prints one long path')
  // The directory is the half that truncates; the name keeps its width.
  assert.match(css, /\.viewer__crumb-dir \{[^}]*text-overflow: ellipsis;/)
  assert.match(css, /\.viewer__crumb-name \{[^}]*flex: 0 0 auto;/)
})
