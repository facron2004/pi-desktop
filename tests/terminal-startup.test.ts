import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EarlyTerminalExits } from '../src/renderer/src/lib/terminal-startup'
import { nextPtySize } from '../src/renderer/src/components/TerminalPanel'

test('early terminal exits are matched to their create response and consumed', () => {
  const pending = new EarlyTerminalExits()
  const siblingExit = { id: 'sibling', exitCode: 1 }
  const earlyExit = { id: 'new-terminal', exitCode: 0 }
  pending.record(siblingExit)
  pending.record(earlyExit)

  assert.deepEqual(pending.takeFor('new-terminal'), earlyExit)
  assert.equal(pending.takeFor('sibling'), undefined)
})

test('a PTY is told the grid create sent, then reconciled with the screen', () => {
  // The grid the create request handed the PTY. The panel's own measurement at
  // that moment is not the same fact: the answer can land after a resize.
  const created = { cols: 80, rows: 24 }

  // Nothing moved while create was in flight: the PTY already knows this grid.
  assert.equal(nextPtySize(created, 80, 24), null)

  // A resize landed before the session existed, so it had nothing to reach.
  // The create's answer still has to send the grid the reader is looking at.
  assert.deepEqual(nextPtySize(created, 120, 40), { cols: 120, rows: 40 })
  assert.deepEqual(nextPtySize(created, 80, 25), { cols: 80, rows: 25 })

  // A hidden pane measures 0×0 before its first layout; that is not a size.
  assert.equal(nextPtySize(null, 0, 0), null)
  assert.equal(nextPtySize(created, 0, 24), null)
  assert.equal(nextPtySize(created, 80, 0), null)

  // The first real measurement is always sent, and a later repeat is not.
  assert.deepEqual(nextPtySize(null, 80, 24), { cols: 80, rows: 24 })
})
