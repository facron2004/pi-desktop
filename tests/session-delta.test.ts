import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SessionListDelta, SessionMeta } from '../src/shared/types'
import { applySessionDelta } from '../src/renderer/src/lib/session-delta'

/**
 * A refresh's delta against the list on screen.
 *
 * The main process answers a refresh with the rows it read again and the files that
 * left, so a library of six thousand conversations costs a turn one row instead of
 * every row. The merge is by file, it keeps every unchanged row's object (the
 * sidebar re-renders what changed and nothing else), and it refuses a delta whose
 * count disagrees with the list it was applied to — that is how a stale list is
 * noticed and asked for again.
 */

function row(file: string, updatedAt: number, extra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: file.replace(/\.jsonl$/, ''),
    file,
    cwd: 'C:/project',
    preview: 'question',
    updatedAt,
    messageCount: 2,
    ...extra
  }
}

function delta(changed: SessionMeta[], removed: string[], total: number): SessionListDelta {
  return { changed, removed, total }
}

test('a changed row replaces its own row and keeps the others as they were', () => {
  const first = row('C:/a.jsonl', 10)
  const second = row('C:/b.jsonl', 20)
  const third = row('C:/c.jsonl', 30)
  const current = [third, second, first]
  const grown = row('C:/b.jsonl', 40, { preview: 'grew' })
  const next = applySessionDelta(current, delta([grown], [], 3))
  assert.ok(next)
  // The order follows `updatedAt`: the row that grew is now the first.
  assert.deepEqual(next.map((entry) => entry.file), ['C:/b.jsonl', 'C:/c.jsonl', 'C:/a.jsonl'])
  assert.equal(next[0], grown, 'the changed row is the row that was read')
  assert.equal(next[1], third, 'an unchanged row keeps its object')
  assert.equal(next[2], first, 'an unchanged row keeps its object')
})

test('a new conversation is inserted, a removed file is dropped, and the count is checked', () => {
  const current = [row('C:/a.jsonl', 10), row('C:/b.jsonl', 20)]
  const added = row('C:/c.jsonl', 30, { preview: 'new' })
  const next = applySessionDelta(current, delta([added], ['C:/a.jsonl'], 2))
  assert.ok(next)
  assert.deepEqual(next.map((entry) => entry.file), ['C:/c.jsonl', 'C:/b.jsonl'])

  // The count says three rows but the merge produced two: the list on screen is
  // stale (it is missing a conversation), so the caller has to ask for all of it.
  assert.equal(applySessionDelta(current, delta([added], ['C:/a.jsonl'], 3)), null)
  // And a delta for a file the list never had cannot be applied either.
  assert.equal(applySessionDelta(current, delta([row('C:/d.jsonl', 40)], [], 2)), null)
})

test('an empty delta leaves the list alone', () => {
  const newer = row('C:/b.jsonl', 20)
  const older = row('C:/a.jsonl', 10)
  const current = [newer, older]
  const next = applySessionDelta(current, delta([], [], 2))
  assert.ok(next)
  assert.equal(next.length, 2)
  assert.equal(next[0], newer, 'the list keeps its order and its objects')
  assert.equal(next[1], older, 'the list keeps its order and its objects')
})
