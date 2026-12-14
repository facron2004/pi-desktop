import { test } from 'node:test'
import assert from 'node:assert/strict'
import { preferredThinkingLevels, resolveThinkingLevel } from '../src/renderer/src/lib/thinking'

test('no levels means no effort position', () => {
  assert.equal(resolveThinkingLevel([], 'high', 'max'), undefined)
})

test('a supported live level wins', () => {
  assert.equal(resolveThinkingLevel(['low', 'medium', 'high'], 'medium', 'max'), 'medium')
})

test('a saved level is used when the live level is unsupported', () => {
  assert.equal(resolveThinkingLevel(['low', 'medium', 'high'], 'max', 'high'), 'high')
})

test('an unsupported level resolves to the nearest supported one', () => {
  assert.equal(resolveThinkingLevel(['low', 'medium', 'high', 'xhigh'], 'max', 'max'), 'xhigh')
  assert.equal(resolveThinkingLevel(['low', 'medium', 'high'], 'off', 'off'), 'low')
})

test('case-insensitive matching returns the level Pi reported', () => {
  assert.equal(resolveThinkingLevel(['Low', 'High'], 'high', 'max'), 'High')
})

test('an unknown preferred level falls back to the first supported level', () => {
  assert.equal(resolveThinkingLevel(['low', 'medium'], 'turbo', undefined), 'low')
})

test('the catalogue answers while a painted pick still has no live list', () => {
  // `setModel` paints `piState` before Pi hears the pick, so the live list is
  // empty and is not a reading of the model. The catalogue is — and for the
  // reported model (Hy4 flash (FREE) · WorkBuddy, reasoning on with only `high`
  // reachable) it names one level, which is the card's whole content.
  const levels = preferredThinkingLevels([], ['high'])
  assert.deepEqual(levels, ['high'])
  assert.equal(resolveThinkingLevel(levels, undefined, 'max'), 'high')
})

test('a live list wins over the catalogue once the process answers', () => {
  assert.deepEqual(preferredThinkingLevels(['low', 'medium'], ['high']), ['low', 'medium'])
})

test('no reading at all stays empty instead of guessing', () => {
  assert.deepEqual(preferredThinkingLevels([], []), [])
  assert.deepEqual(preferredThinkingLevels(undefined, undefined), [])
})
