import test from 'node:test'
import assert from 'node:assert/strict'
import { terminalFontSize } from '../src/renderer/src/lib/terminal-font'

test('the terminal follows the app text size unless it has its own', () => {
  assert.equal(terminalFontSize(undefined), 12)
  assert.equal(terminalFontSize(1), 12)
  assert.equal(terminalFontSize(1.25), 15)
})

test('a terminal size is a whole number in the readable range', () => {
  assert.equal(terminalFontSize(1, 16), 16)
  assert.equal(terminalFontSize(1.5, 15.4), 15)
  assert.equal(terminalFontSize(1, 9), 9)
  assert.equal(terminalFontSize(1, 24), 24)
  // Out of range or unusable values fall back to the app text size.
  assert.equal(terminalFontSize(1, 8), 12)
  assert.equal(terminalFontSize(1, 25), 12)
  assert.equal(terminalFontSize(1, 0), 12)
  assert.equal(terminalFontSize(1, Number.NaN), 12)
})
