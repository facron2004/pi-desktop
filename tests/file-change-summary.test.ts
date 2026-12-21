import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server.browser'
import { changeStats } from '../src/renderer/src/components/conversation/FileChangeRow'
import { TurnArtifacts } from '../src/renderer/src/components/conversation/TurnArtifacts'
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

test('a turn shows what it produced above what it changed', () => {
  const thread = readFileSync(
    path.resolve('src/renderer/src/components/Thread.tsx'),
    'utf8'
  )
  const artifacts = readFileSync(
    path.resolve('src/renderer/src/components/conversation/TurnArtifacts.tsx'),
    'utf8'
  )
  const css = readFileSync(
    path.resolve('src/renderer/src/styles/conversation-stream.css'),
    'utf8'
  )
  // The artifact card is the turn's first closing statement, the change card
  // the second: one is what the run made, the other what it changed.
  const artifactAt = thread.indexOf('<TurnArtifacts')
  const changesAt = thread.indexOf('<FileChangeSummary')
  assert.ok(artifactAt >= 0 && changesAt > artifactAt, 'the artifact card must sit above the change card')
  assert.match(thread, /turnArtifacts\.length > 0 && !liveTail/)
  assert.match(thread, /artifactsOfTurn\(turn\.tools, workspacePath\)/)

  assert.match(artifacts, /className="turn-artifacts"/)
  assert.match(artifacts, /t\('Artifacts'\)/)
  assert.match(artifacts, /count === 1 \? 'artifact' : 'artifacts'/)
  // Only a document or a picture is an artifact: a source file is already the
  // change card's row, and the rail's deliverables are the wider list.
  assert.match(artifacts, /isArtifactName\(file\.name\)/)
  // Both kinds are a tile in the same frame; a picture reads its bytes, a
  // document wears its file-type mark.
  assert.match(artifacts, /isImageName\(file\.name\)/)
  assert.match(artifacts, /<FileIcon name=\{file\.name\} size=\{22\} \/>/)
  // The tile is the door to the panel; the frame reads the picture itself.
  assert.match(artifacts, /title=\{file\.path\}/)
  assert.match(artifacts, /readImageDataUrl\(target\)/)
  assert.match(artifacts, /openProducedFile\(file\.name, target\)/)

  assert.match(css, /\.turn-artifacts \{/)
  assert.match(css, /\.turn-artifacts__list \{[\s\S]{0,200}?display: flex;/)
  assert.match(css, /\.turn-artifacts__frame \{[\s\S]{0,400}?place-items: center;/)
  assert.match(css, /\.turn-artifacts__image \{[\s\S]{0,200}?object-fit: contain;/)
  assert.match(css, /\.turn-artifacts__preview:focus-visible \{/)
})

test('the artifact card tiles produced documents and pictures and leaves other files alone', () => {
  const html = renderToStaticMarkup(
    createElement(TurnArtifacts, {
      files: [
        { name: 'timeline.ts', dir: '', path: 'src/timeline.ts', target: 'C:/work/src/timeline.ts' },
        { name: 'report.md', dir: '', path: 'report.md', target: 'C:/work/report.md' },
        { name: 'shot.png', dir: 'output', path: 'output/shot.png', target: 'C:/work/output/shot.png' }
      ]
    })
  )
  assert.match(html, /class="turn-artifacts"/)
  assert.match(html, /Artifacts/)
  assert.match(html, /2 artifacts/)
  // A produced source file is the change card's row, not an artifact tile.
  assert.doesNotMatch(html, /timeline\.ts/)
  // A picture carries the full path as its tooltip and a frame that is loading
  // until the bytes arrive; a document wears its file-type mark in the frame.
  assert.match(html, /title="output\/shot\.png"/)
  assert.match(html, /shot\.png/)
  assert.match(html, /data-kind="picture"/)
  assert.match(html, /data-state="loading"/)
  assert.match(html, /title="report\.md"/)
  assert.match(html, /report\.md/)
  assert.match(html, /data-kind="document"/)
  assert.equal((html.match(/class="turn-artifacts__preview"/g) ?? []).length, 2)
})

test('a turn with no produced artifact draws no artifact card', () => {
  const html = renderToStaticMarkup(
    createElement(TurnArtifacts, {
      files: [
        { name: 'timeline.ts', dir: '', path: 'src/timeline.ts', target: 'C:/work/src/timeline.ts' }
      ]
    })
  )
  assert.equal(html, '')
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
