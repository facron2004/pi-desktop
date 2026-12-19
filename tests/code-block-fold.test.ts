import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CODE_BLOCK_FOLD_LINES,
  codeBlockLineCount
} from '../src/renderer/src/lib/code-block-fold'

function lines(count: number): string {
  return Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n')
}

test('a fence counts its lines, not the newline that ends it', () => {
  assert.equal(codeBlockLineCount(''), 0)
  assert.equal(codeBlockLineCount('one'), 1)
  assert.equal(codeBlockLineCount('one\n'), 1)
  assert.equal(codeBlockLineCount('one\ntwo\n'), 2)
  assert.equal(codeBlockLineCount('one\r\ntwo\r\n'), 2)
  // A blank last line is a line: only the fence's own final newline is ignored.
  assert.equal(codeBlockLineCount('one\n\n'), 2)
})

test('a block folds only past the line limit', () => {
  assert.equal(CODE_BLOCK_FOLD_LINES, 20)
  const folds = (code: string) => codeBlockLineCount(code) > CODE_BLOCK_FOLD_LINES
  assert.equal(folds(lines(CODE_BLOCK_FOLD_LINES - 1)), false)
  assert.equal(folds(lines(CODE_BLOCK_FOLD_LINES)), false)
  assert.equal(folds(`${lines(CODE_BLOCK_FOLD_LINES)}\n`), false)
  assert.equal(folds(lines(CODE_BLOCK_FOLD_LINES + 1)), true)
  assert.equal(folds(`${lines(CODE_BLOCK_FOLD_LINES + 1)}\n`), true)
})
