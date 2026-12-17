import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { formatReadLineRange, readLineRangeOf } from '../src/shared/read-range'
import { summarizeTool } from '../src/renderer/src/lib/tool-renderers'

const read = (rel: string): string => readFileSync(path.resolve(process.cwd(), rel), 'utf8')

const tool = (overrides: Record<string, unknown>) => ({
  id: 't', kind: 'tool' as const, toolCallId: 't', toolName: 'read',
  args: {}, status: 'ok' as const, order: 1, timestamp: 0, ...overrides
})

test('a ranged read names the lines its arguments asked for', () => {
  assert.deepEqual(readLineRangeOf({ path: 'a.ts', offset: 12, limit: 20 }), { start: 12, end: 31 })
  assert.equal(formatReadLineRange({ start: 12, end: 31 }), '12–31')
  assert.equal(formatReadLineRange({ start: 12, end: 12 }), '12')
  assert.equal(formatReadLineRange({ start: 12 }), '12')
})

test('a read from the top counts the lines its result returned', () => {
  const result = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
  assert.deepEqual(readLineRangeOf({ path: 'a.ts' }, result), { start: 1, end: 40 })
  assert.equal(formatReadLineRange({ start: 1, end: 40 }), '1–40')
})

test('a continuation notice beats counting the returned text', () => {
  const truncated = `first\nsecond\n\n[Showing lines 1-2 of 900. Use offset=3 to continue.]`
  assert.deepEqual(readLineRangeOf({ path: 'a.ts' }, truncated), { start: 1, end: 2, partial: true })
  const limited = `line 11\nline 12\n\n[88 more lines in file. Use offset=13 to continue.]`
  assert.deepEqual(readLineRangeOf({ path: 'a.ts', offset: 11, limit: 2 }, limited), { start: 11, end: 12, partial: true })
})

test('Pi details trim a limit larger than the rest of the file and mark truncation', () => {
  const details = { truncation: { truncated: true, outputLines: 5, totalLines: 500 } }
  assert.deepEqual(readLineRangeOf({ path: 'a.ts', offset: 101 }, 'x'.repeat(10), { details }), {
    start: 101,
    end: 105,
    partial: true
  })
})

test('a picture read and a failed read have no line range', () => {
  assert.equal(readLineRangeOf({ path: 'shot.png' }, 'Read image file [image/png]'), undefined)
  assert.equal(readLineRangeOf({ path: 'photo.JPG', offset: 1, limit: 5 }), undefined)
  assert.equal(readLineRangeOf({ path: 'a.ts', offset: 5, limit: 10 }, 'error', { error: true }), undefined)
})

test('a preview result is not counted as the whole file', () => {
  assert.deepEqual(readLineRangeOf({ path: 'a.ts', offset: 200 }, 'partial text', { preview: true }), { start: 200 })
  assert.deepEqual(readLineRangeOf({ path: 'a.ts' }, 'partial text', { preview: true }), undefined)
})

test('summarizeTool carries the range only for reads', () => {
  const ranged = summarizeTool(tool({ args: { path: 'src/a.ts', offset: 10, limit: 5 } }))
  assert.equal(ranged.range, '10–14')
  assert.equal(ranged.detail, 'src/a.ts')
  const whole = summarizeTool(tool({ args: { path: 'src/a.ts' }, result: 'a\nb\nc\n' }))
  assert.equal(whole.range, '1–3')
  const edit = summarizeTool(tool({ toolName: 'edit', args: { path: 'src/a.ts' } }))
  assert.equal(edit.range, undefined)
  const image = summarizeTool(tool({ args: { path: 'shot.png' }, result: 'Read image file [image/png]' }))
  assert.equal(image.range, undefined)
})

test('the row, the snippet gutter and the phone all draw the read range', () => {
  const card = read('src/renderer/src/components/ToolCard.tsx')
  assert.match(card, /className="tool-link__range"/)
  assert.match(card, /className="tool__range"/)
  const streamCss = read('src/renderer/src/styles/conversation-stream.css')
  assert.match(streamCss, /\.tool-link__range \{[\s\S]{0,240}?font-variant-numeric: tabular-nums;/)
  const globalCss = read('src/renderer/src/styles/global.css')
  assert.match(globalCss, /\.tool__range \{[\s\S]{0,240}?font-variant-numeric: tabular-nums;/)
  assert.match(globalCss, /counter-reset: snippet-line var\(--snippet-line-start, 0\);/)
  const snippet = read('src/renderer/src/components/CodeSnippet.tsx')
  assert.match(snippet, /startLine = 1/)
  assert.match(snippet, /'--snippet-line-start'/)
  const panel = read('src/renderer/src/components/conversation/ToolResultPanel.tsx')
  assert.match(panel, /startLine=\{readStartLine\}/)
  const phone = read('src/remote/src/components/message/MessageItem.tsx')
  assert.match(phone, /readLineRangeOf\(args, tool\.result/)
  assert.match(phone, /formatReadLineRange\(range\)/)
  const i18n = read('src/renderer/src/lib/i18n.ts')
  assert.match(i18n, /'lines \{range\}': '第 \{range\} 行'/)
})
