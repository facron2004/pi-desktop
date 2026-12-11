import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { changeStats } from '../src/renderer/src/components/conversation/FileChangeRow'
import type { FileChange } from '../src/renderer/src/lib/changes'

const source = readFileSync(
  path.resolve('src/renderer/src/components/FileChangeSummary.tsx'),
  'utf8'
)

/**
 * One door to the review.
 *
 * The head used to print View changes twice: a text link under the file count
 * and the same words on the pill beside Undo. The link is gone. What sits
 * under the count is the size of the turn, summed the same way each row is.
 */
test('the change card offers View changes once, beside the line totals', () => {
  assert.equal(source.match(/t\('View changes'\)/g)?.length, 1)
  assert.match(source, /className="file-changes__review"/)
  assert.match(source, /loadingUndo \? t\('Previewing undo…'\) : t\('Undo'\)/)
  assert.match(source, /applyingUndo \? 'Applying…' : 'Undo this turn'/)
  assert.match(source, /className="file-changes__stats"/)
  assert.doesNotMatch(source, /file-changes__sublink/)
  assert.doesNotMatch(source, /ArrowUpRight/)
})

test('a turn total is the sum of each file’s own counts', () => {
  const write: FileChange = {
    path: 'a.txt',
    kind: 'write',
    edits: 1,
    diffs: [],
    content: 'one\ntwo\n',
    at: 1
  }
  const edit: FileChange = {
    path: 'b.txt',
    kind: 'edit',
    edits: 1,
    diffs: [{
      rows: [
        { kind: 'del', text: 'old', oldLine: 1, newLine: null },
        { kind: 'add', text: 'new', oldLine: null, newLine: 1 }
      ]
    }],
    at: 2
  }
  const written = changeStats(write)
  const edited = changeStats(edit)
  assert.deepEqual(
    { added: written.added + edited.added, removed: written.removed + edited.removed },
    { added: 3, removed: 1 }
  )
})
