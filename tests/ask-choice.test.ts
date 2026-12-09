import { test } from 'node:test'
import assert from 'node:assert/strict'
import { askChoiceLabel, askChoiceOf } from '../src/shared/ask-choice'

/**
 * A question's option strings are the only place a recommendation can travel.
 *
 * Pi's `select` hands the client one bare string per option, so the model says
 * which choice it advises by ending that label with `(Recommended)` — Codex's
 * convention, and the one the ask tool's own instructions state. Everything
 * that draws an option reads it back off here, so a change to what counts as a
 * marker changes the card, the transcript and the phone together.
 */

test('a trailing marker is read off the label it was written into', () => {
  assert.deepEqual(askChoiceOf('Whole workspace (Recommended)'), {
    label: 'Whole workspace',
    recommended: true
  })
  // The marker is the model's, so it may arrive in either language the UI is
  // written in, with the full-width brackets a Chinese sentence uses.
  assert.deepEqual(askChoiceOf('全部工作区（推荐）'), { label: '全部工作区', recommended: true })
  assert.deepEqual(askChoiceOf('Current module (recommended)'), { label: 'Current module', recommended: true })
  // Surrounding whitespace is never part of a choice.
  assert.deepEqual(askChoiceOf('  A (RECOMMENDED)  '), { label: 'A', recommended: true })
})

test('a choice without a marker is its own label', () => {
  assert.deepEqual(askChoiceOf('Summary and verification'), {
    label: 'Summary and verification',
    recommended: false
  })
  assert.deepEqual(askChoiceOf('  Summary only  '), { label: 'Summary only', recommended: false })
  // Mentioning a recommendation in the middle of a choice is not a marker: the
  // rule reads the end of the label, which is where the model is told to put it.
  assert.deepEqual(askChoiceOf('Recommend the fix (fast)'), {
    label: 'Recommend the fix (fast)',
    recommended: false
  })
})

test('a label that is only the marker keeps its text', () => {
  // Stripping would leave an empty row with nothing to read or answer, so the
  // text stays as it came and nothing claims to be the recommendation.
  assert.deepEqual(askChoiceOf('(Recommended)'), { label: '(Recommended)', recommended: false })
  assert.deepEqual(askChoiceOf('（ 推荐 ）'), { label: '（ 推荐 ）', recommended: false })
})

test('the label helper is the same reading', () => {
  for (const option of ['A (Recommended)', 'B', ' C ', '（推荐）请选我']) {
    assert.equal(askChoiceLabel(option), askChoiceOf(option).label, `${option} read two ways`)
  }
})
