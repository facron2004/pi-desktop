import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { listSelectionAfter } from '../src/renderer/src/lib/list-keys'
import { pointerMoved } from '../src/renderer/src/lib/pointer-hover'

/**
 * The composer's two lists only honoured Up/Down. A project's `@` list runs to
 * thousands of rows and the command list to dozens (21 app commands before any
 * skill or extension adds one), so reaching the last row meant holding the
 * arrow key — and the box's Home/End moved the caret instead of the highlight.
 */

test('up and down still wrap around the list', () => {
  assert.equal(listSelectionAfter('ArrowDown', 0, 3), 1)
  assert.equal(listSelectionAfter('ArrowDown', 2, 3), 0)
  assert.equal(listSelectionAfter('ArrowUp', 0, 3), 2)
  assert.equal(listSelectionAfter('ArrowUp', 2, 3), 1)
})

test('home and end jump to the ends from anywhere', () => {
  assert.equal(listSelectionAfter('Home', 7, 21), 0)
  assert.equal(listSelectionAfter('End', 0, 21), 20)
  assert.equal(listSelectionAfter('End', 20, 21), 20)
})

test('page keys move by the rows the list shows, and stop at the ends', () => {
  assert.equal(listSelectionAfter('PageDown', 0, 21, 8), 8)
  assert.equal(listSelectionAfter('PageDown', 16, 21, 8), 20)
  assert.equal(listSelectionAfter('PageUp', 20, 21, 8), 12)
  assert.equal(listSelectionAfter('PageUp', 3, 21, 8), 0)
  // A page of zero or a fraction still moves at least one row.
  assert.equal(listSelectionAfter('PageDown', 0, 21, 0), 1)
  assert.equal(listSelectionAfter('PageDown', 0, 21, 2.9), 2)
})

test('an index outside the list is brought inside before the move', () => {
  assert.equal(listSelectionAfter('ArrowDown', 99, 3), 0)
  assert.equal(listSelectionAfter('PageUp', 99, 3, 2), 0)
  assert.equal(listSelectionAfter('ArrowUp', -4, 3), 2)
})

test('a key that is not a list key is left to the textarea', () => {
  // Home/End/PageUp/PageDown with no list open are the draft's own keys; the
  // caller only reaches this function while a list is up.
  assert.equal(listSelectionAfter('Enter', 0, 3), undefined)
  assert.equal(listSelectionAfter('Escape', 0, 3), undefined)
  assert.equal(listSelectionAfter('a', 0, 3), undefined)
  assert.equal(listSelectionAfter('Home', 0, 0), undefined, 'an empty list has nowhere to move')
})

test('both lists read their page step from their own rows, and the composer wires the keys', () => {
  const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')
  const composer = read('src/renderer/src/components/Composer.tsx')
  const palette = read('src/renderer/src/components/CommandPalette.tsx')
  const mention = read('src/renderer/src/components/FileMention.tsx')
  assert.match(palette, /className="palette__list" data-list-rows/, 'the command list does not mark its rows')
  assert.match(mention, /className="mention__list" ref=\{listRef\} data-list-rows/, 'the file list does not mark its rows')
  assert.match(composer, /listRows\(commandListId\)/, 'the command list key handling does not read the palette rows')
  assert.match(composer, /listRows\(mentionListId\)/, 'the file list key handling does not read its rows')
  assert.equal(
    [...composer.matchAll(/listSelectionAfter\(/g)].length,
    2,
    'both the command palette and the file list must move through the shared rule'
  )
})

/**
 * The box is the combobox: `role="combobox"`, `aria-controls` the open list and
 * `aria-activedescendant` names the highlighted row. The rows themselves are
 * therefore not Tab stops, and Shift+Tab walks back out of the box instead of
 * accepting whatever row it happened to point at.
 */
test('the rows are not Tab stops, and Shift+Tab leaves instead of accepting', () => {
  const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')
  const composer = read('src/renderer/src/components/Composer.tsx')
  const palette = read('src/renderer/src/components/CommandPalette.tsx')
  const mention = read('src/renderer/src/components/FileMention.tsx')
  for (const [name, source] of [['command palette', palette], ['file list', mention]]) {
    assert.match(
      source,
      /role="option"[\s\S]{0,400}?tabIndex=\{-1\}/,
      `a ${name} row is a Tab stop of its own`
    )
  }
  assert.match(composer, /role="combobox"/, 'the input box is no longer the combobox')
  assert.equal(
    [...composer.matchAll(/event\.key === 'Tab' && event\.shiftKey/g)].length,
    2,
    'both lists must let Shift+Tab leave the box'
  )
  assert.equal(
    [...composer.matchAll(/event\.key === 'Tab' \|\| \(event\.key === 'Enter' && !event\.shiftKey\)\)/g)].length,
    2,
    'plain Tab must still accept the highlighted row in both lists'
  )
})

/**
 * The lists scroll the active row into view, so a row slides under a pointer
 * that is standing still. The browser then dispatches `mouseover`/`mouseenter`
 * for it, and both lists used to take that as a selection: End reached the last
 * of 21 commands, the list scrolled, and the row under the still pointer put
 * the highlight back on 15. A real move carries a new position; a scroll under
 * a still pointer repeats the old one. Hover therefore follows `onMouseMove`
 * and only when the position actually changed.
 */
test('a scroll under a still pointer is not a pointer move', () => {
  assert.equal(pointerMoved(null, { x: 755, y: 550 }), true, 'the first sample is a real position')
  assert.equal(
    pointerMoved({ x: 755, y: 550 }, { x: 755, y: 550 }),
    false,
    'a repeated position is a scroll moving a row under the pointer, not a move'
  )
  assert.equal(pointerMoved({ x: 755, y: 550 }, { x: 756, y: 550 }), true, 'a horizontal move counts')
  assert.equal(pointerMoved({ x: 755, y: 550 }, { x: 755, y: 551 }), true, 'a vertical move counts')
})

test('both lists follow a moved pointer and never a synthesized enter', () => {
  const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')
  const palette = read('src/renderer/src/components/CommandPalette.tsx')
  const mention = read('src/renderer/src/components/FileMention.tsx')
  for (const [name, source] of [
    ['command palette', palette],
    ['file list', mention]
  ]) {
    assert.match(source, /const hoverSelection = useHoverSelection\(onActiveChange\)/, `${name} does not use the shared hover guard`)
    assert.match(source, /\{\.\.\.hoverSelection\(index\)\}/, `${name} does not apply the hover guard to its rows`)
    assert.doesNotMatch(source, /onMouseEnter=/, `${name} still follows a scroll-induced enter`)
  }
  const guard = read('src/renderer/src/lib/pointer-hover.ts')
  assert.match(guard, /onMouseMove\(event/, 'the hover guard must listen to a real move')
  assert.match(guard, /if \(moved\) onActiveChange\(index\)/, 'the hover guard must ignore a repeated position')
})
