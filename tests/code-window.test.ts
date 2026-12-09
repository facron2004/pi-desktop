import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CODE_LINE_PAGE, codeLineLimit } from '../src/renderer/src/lib/code-window'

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
    /const target = selectedRange\s*\?\s*`@\$\{rel\}\$\{formatLineRangeSuffix\(selectedRange\)\}`\s*:\s*rel[\s\S]{0,160}?insertIntoComposer\(t\('Take a look at \{file\} and tell me'\)\.replace\('\{file\}', target\)\)/
  )
})
