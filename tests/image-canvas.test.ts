import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  arrange, bounds, editBoard, fit, HOME, isPicture, localPoint, markPath, parentAt, place,
  itemsInFrame, removeItem, resizePicture, selectionFrame, updateItem, world, zoomAt, type CanvasComment, type CanvasFile,
  type CanvasText, type Picture
} from '../src/renderer/src/lib/image-canvas'
import { canvasSubmission, describeSelection } from '../src/renderer/src/lib/canvas-prompt'

function picture(id: string, height = 160): Picture {
  return {
    id, name: id, blob: new Blob(), naturalWidth: 640, x: 0, y: 0,
    width: 320, height, marks: []
  }
}

test('zoom keeps the pixel under the pointer fixed, including at the scale limits', () => {
  const start = { x: 56, y: -220, zoom: 0.5 }
  const pointer = { x: -100, y: 24 }
  for (const scale of [0.001, 1.25, 500]) {
    assert.deepEqual(world(zoomAt(start, pointer, scale), pointer), world(start, pointer))
  }
  assert.deepEqual(fit([], { width: 360, height: 600 }), HOME)
})

test('a drop lands on its centre and a later thumbnail preserves manual positions', () => {
  const [first] = place([], [picture('a')], { x: -20, y: 80 })
  assert.equal(first.x, -180)
  assert.equal(first.y, 0)
  const [same, second] = place([first], [picture('b')])
  assert.equal(same, first)
  assert.ok(second.x > first.x + first.width)
})

test('grid rows clear the tallest picture, and fit keeps the whole grid in a narrow pane', () => {
  const grid = arrange([picture('a'), picture('b', 480), picture('c')])
  assert.ok(grid[2].y > grid[1].height)
  assert.equal(grid[0].x, grid[2].x)
  const size = { width: 360, height: 480 }
  const view = fit(grid, size)
  const area = bounds(grid)
  assert.equal(view.x, area.width / 2)
  assert.equal(view.y, area.height / 2)
  assert.ok(area.width * view.zoom <= size.width - 56)
  assert.ok(area.height * view.zoom <= size.height - 72)
})

test('marks stay local through resize and movement and are clipped to the picture', () => {
  const p = picture('a')
  const moved = { ...resizePicture(p, 640), x: 20, y: -40 }
  assert.equal(moved.height, 320)
  const corner = localPoint(moved, { x: 340, y: 120 })
  assert.deepEqual(corner, localPoint(p, { x: 160, y: 80 }))
  const end = localPoint(moved, { x: 999, y: 999 })
  assert.deepEqual(end, { x: 320, y: 160 })
  const mark = { color: '#fff', points: [corner, end] }
  assert.equal(markPath({ ...mark, kind: 'box' }), 'M160 80 H320 V160 H160 Z')
  assert.equal(markPath({ ...mark, kind: 'pen' }), 'M160 80 L320 160')
  assert.match(markPath({ ...mark, kind: 'arrow' }), /^M160 80 L320 160 M.+ L320 160 L/)
})

test('undo and redo restore the original snapshots and a fresh edit replaces the redo branch', () => {
  const first = [picture('a')]
  const second = [...first, picture('b')]
  const edited = editBoard({ past: [], present: first, future: [] }, second)
  const undone = editBoard(edited, 'undo')
  assert.equal(undone.present, first)
  assert.equal(editBoard(undone, 'redo').present, second)
  const replaced = editBoard(undone, [])
  assert.equal(editBoard(replaced, 'redo'), replaced)
})

test('comments and labels follow legacy pictures when moved, resized or arranged', () => {
  const photo = picture('photo')
  assert.ok(isPicture(photo))
  const comment: CanvasComment = {
    kind: 'comment', id: 'pin', parent: photo.id, messages: ['Here'], resolved: false,
    name: 'Here', x: 80, y: 80, width: 28, height: 28
  }
  const text: CanvasText = {
    kind: 'text', id: 'title', parent: photo.id, text: 'A', lines: ['A'], fontSize: 20,
    color: '#111111', name: 'A', x: 40, y: 40, width: 26, height: 35
  }
  const original = [photo, comment, text]
  const larger = updateItem(original, { ...resizePicture(photo, 640), x: 10, y: 20 })
  assert.deepEqual(larger[1], { ...comment, x: 170, y: 180 })
  assert.deepEqual(larger[2], { ...text, x: 90, y: 100 })
  assert.deepEqual(arrange(larger), original)
  assert.equal(parentAt(larger, { x: 172, y: 183 }), photo.id)
  const detached = removeItem(larger, photo.id)
  assert.deepEqual(detached[0], { ...comment, x: 170, y: 180, parent: undefined })
  assert.equal(arrange(detached).length, 2)
})

test('file references survive history, and resolving or replying never mutates an older thread', () => {
  const file: CanvasFile = {
    kind: 'file', id: 'brief', path: '/project/brief.md', name: 'brief.md',
    x: 0, y: 0, width: 256, height: 64
  }
  const thread: CanvasComment = {
    kind: 'comment', id: 'thread', parent: 'brief', messages: ['Check'], resolved: false,
    name: 'Check', x: 18, y: 24, width: 28, height: 28
  }
  const items = [file, thread]
  const reply = { ...thread, messages: [...thread.messages, 'OK'], resolved: true }
  const history = editBoard({ past: [], present: items, future: [] }, updateItem(items, reply))
  assert.deepEqual(history.present, [file, reply])
  assert.deepEqual(editBoard(history, 'undo').present, items)
  assert.equal(parentAt(items, { x: -4, y: 14 }), undefined)
  assert.equal(parentAt(items, { x: 4, y: 14 }), file.id)
})

const pin: CanvasComment = {
  kind: 'comment', id: 'pin', name: 'Align this', messages: ['Align this', 'Confirmed'],
  parent: 'source', resolved: true, x: 160, y: 80, width: 28, height: 28
}
const file: CanvasFile = {
  kind: 'file', id: 'file', name: 'notes file.md', path: 'C:\\drafts\\notes file.md',
  x: 400, y: 0, width: 256, height: 64
}
const translate = (value: string) => value

test('reverse marquee drags intersect whole items, using the visible pin size at each zoom', () => {
  const items = [picture('source'), pin, file]
  const box = selectionFrame({ x: 190, y: 61 }, { x: 175, y: 52 })
  assert.deepEqual(itemsInFrame(items, box, 1), ['source', 'pin'])
  assert.deepEqual(itemsInFrame(items, box, 2), ['source'])
  assert.deepEqual(itemsInFrame(items, selectionFrame({ x: -20, y: -20 }, { x: 440, y: 100 }), 1),
    ['source', 'pin', 'file'])
})

test('comments retain replies, resolution and local coordinates without leaking an excluded parent', () => {
  const context = describeSelection([picture('source'), pin], translate)
  assert.match(context, /#1 \(50%, 50%\)/)
  assert.match(context, /Resolved comment\nAlign this\n↳ Reply · Confirmed/)
  assert.doesNotMatch(describeSelection([pin], translate), /source|50%/)
})

test('canvas submissions reference files once, keep raw text, and cannot become a shell command', async () => {
  const note: CanvasText = {
    kind: 'text', text: 'first\nsecond', lines: ['not the original'], name: 'first', color: '#000',
    fontSize: 16, id: 'a', width: 200, height: 54, x: 0, y: 0
  }
  const result = await canvasSubmission([file, { ...file, id: 'other' }, note, pin], 'Compare', translate)
  assert.equal(result.kind, 'followUp')
  assert.equal(result.draft.files?.length, 1)
  assert.ok(result.text.startsWith('@"C:/drafts/notes file.md"'))
  assert.match(result.text, /Compare[\s\S]+first\nsecond[\s\S]+Confirmed/)
  assert.doesNotMatch(result.text, /not the original/)
  const command = await canvasSubmission([note], '!echo example', translate)
  assert.match(command.text, /^Canvas request\n!echo example/)
})

test('the canvas paints the app picker, never the browser colour input', () => {
  const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')
  const canvas = read('src/renderer/src/components/ImageCanvas.tsx')
  const notes = read('src/renderer/src/components/CanvasNotes.tsx')
  const picker = read('src/renderer/src/components/ColorPicker.tsx')
  assert.match(canvas, /<ColorButton label=\{t\('Annotation color'\)\}/)
  assert.match(notes, /<ColorButton label=\{t\('Text color'\)\}/)
  assert.doesNotMatch(canvas, /type="color"/)
  assert.doesNotMatch(notes, /type="color"/)
  assert.match(picker, /export function ColorButton\(/)
  // The picker draws itself, so the canvas does not depend on Settings
  // having loaded its stylesheet first.
  assert.match(picker, /import '\.\.\/styles\/appearance\.css'/)
})

test('pathless text copies are included and unsupported copies stop the whole submission', async () => {
  const copy = { ...file, path: '', blob: new Blob(['pasted document']) }
  assert.match((await canvasSubmission([copy], '', translate)).text, /pasted document/)
  await assert.rejects(canvasSubmission([file, { ...copy, blob: new Blob(['\u0000']) }], '', translate),
    /Add this file from disk/)
  await assert.rejects(canvasSubmission([], '', translate), /Select items/)
})
