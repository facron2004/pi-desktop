import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

/**
 * The sidebar's scrollbar starts where its list starts.
 *
 * The body scrolls the 「项目」 section head together with the rows, so the
 * track ran from the body's top edge and the thumb hung above the label while
 * the first project row began a head's height lower. The track is inset by the
 * body's top padding plus the head's 32px; that height is half the measured
 * value, so it is part of the contract below.
 */
const root = path.resolve(process.cwd())
const css = readFileSync(path.join(root, 'src/renderer/src/styles/global.css'), 'utf8')

const rule = (selector: RegExp) => selector.exec(css)?.[1] ?? ''

test('the scrollbar track starts at the first list row, not at the head', () => {
  const track = rule(/\.sidebar__body::-webkit-scrollbar-track \{([\s\S]*?)\}/)
  assert.match(
    track,
    /margin-top:\s*calc\(var\(--sp-5\) \+ 32px\)/,
    'the thumb hangs above the first project row again'
  )
})

test('the section head keeps the height the inset is measured from', () => {
  const head = rule(/\.sidebar__section-head \{([\s\S]*?)\}/)
  assert.match(
    head,
    /min-height:\s*32px/,
    'the head changed height, so the track no longer lands on the first row'
  )
})

test('a narrow window keeps the same alignment', () => {
  // The body's padding-top drops to --sp-4 under 760px, and the inset follows
  // it; a fixed 16px there would start the thumb 4px above the first row.
  const start = css.indexOf('@media (max-width: 760px)')
  assert.notEqual(start, -1, 'the narrow-window block is gone')
  const next = css.indexOf('@media', start + 1)
  const narrow = css.slice(start, next === -1 ? undefined : next)
  assert.match(narrow, /\.sidebar__body \{[\s\S]*?padding: var\(--sp-4\) var\(--sp-3\) var\(--sp-7\);/)
  assert.match(
    narrow,
    /\.sidebar__body::-webkit-scrollbar-track \{\s*margin-top: calc\(var\(--sp-4\) \+ 32px\);/,
    'the narrow body moved its padding but not the scrollbar'
  )
})
