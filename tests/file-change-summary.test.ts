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
  // Each artifact is the card: the list carries no section head, no label and
  // no count above the artifacts themselves.
  assert.doesNotMatch(artifacts, /turn-artifacts__head|turn-artifacts__title|turn-artifacts__count/)
  assert.doesNotMatch(artifacts, /t\('Artifacts'\)/)
  assert.doesNotMatch(artifacts, /'artifact' : 'artifacts'/)
  // Only a document or a picture is an artifact: a source file is already the
  // change card's row, and the rail's deliverables are the wider list.
  assert.match(artifacts, /isArtifactName\(file\.name\)/)
  // A picture paints itself in the frame; a document renders the top of its
  // own text into the frame (Markdown as typeset, HTML as the page, other
  // text as lines). The HTML glance is the page, and the row's click opens it.
  assert.match(artifacts, /isImageName\(file\.name\)/)
  assert.match(artifacts, /readImageDataUrl\(target\)/)
  assert.match(artifacts, /window\.pi\.fs\s*\n?\s*\.read\(target\)/)
  assert.match(artifacts, /const render = html \? 'html' : markdown \? 'markdown' : 'text'/)
  assert.match(artifacts, /data-render=\{render\}/)
  assert.match(artifacts, /className="turn-artifacts__html"/)
  assert.match(artifacts, /sandbox=""/)
  // The row carries name, `FORMAT · size`, and the arrow that is the door; the
  // size comes from the bridge without reading the bytes.
  assert.match(artifacts, /fileSize\(target\)/)
  assert.match(artifacts, /formatBytes\(size\)/)
  assert.match(artifacts, /ArrowUpRight/)
  assert.match(artifacts, /openProducedFile\(file\.name, target\)/)
  assert.match(artifacts, /title=\{file\.path\}/)

  assert.match(css, /\.turn-artifacts \{[\s\S]{0,200}?flex-direction: column;/)
  assert.doesNotMatch(css, /\.turn-artifacts__list|\.turn-artifacts__head|\.turn-artifacts__count/)
  // The row is the card: the same sheet and hairline as the change card.
  assert.match(css, /\.turn-artifacts__row \{[\s\S]{0,500}?align-items: center;/)
  assert.match(css, /\.turn-artifacts__row \{[\s\S]{0,500}?border: 1px solid var\(--border-strong\);/)
  assert.match(css, /\.turn-artifacts__row \{[\s\S]{0,500}?border-radius: var\(--r-md\);/)
  assert.match(css, /\.turn-artifacts__row \{[\s\S]{0,500}?background: var\(--surface-canvas\);/)
  assert.match(css, /\.turn-artifacts__frame \{[\s\S]{0,400}?place-items: center;/)
  assert.match(css, /\.turn-artifacts__image \{[\s\S]{0,200}?object-fit: contain;/)
  assert.match(css, /\.turn-artifacts__page \{[\s\S]{0,300}?transform: scale\(0\.5\);/)
  assert.match(css, /\.turn-artifacts__page\[data-render='markdown'\] \{[\s\S]{0,300}?transform: scale\(0\.25\);/)
  assert.match(css, /\.turn-artifacts__page\[data-render='html'\] \{[\s\S]{0,300}?transform: scale\(0\.25\);/)
  assert.match(css, /\.turn-artifacts__html \{[\s\S]{0,240}?pointer-events: none;/)
  assert.match(css, /\.turn-artifacts__row:focus-visible \{/)
})

test('the artifact card rows name each document and picture and leave other files alone', () => {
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
  // No head above the cards: no label and no count in the markup.
  assert.doesNotMatch(html, /Artifacts/)
  assert.doesNotMatch(html, /2 artifacts/)
  // A produced source file is the change card's row, not an artifact row.
  assert.doesNotMatch(html, /timeline\.ts/)
  // Each row carries the full path as its tooltip, its name, its format and a
  // frame that is loading until the bytes arrive.
  assert.match(html, /title="output\/shot\.png"/)
  assert.match(html, /shot\.png/)
  assert.match(html, /data-kind="picture"/)
  assert.match(html, /title="report\.md"/)
  assert.match(html, /report\.md/)
  assert.match(html, /data-kind="document"/)
  assert.match(html, /turn-artifacts__meta">MD</)
  assert.match(html, /turn-artifacts__meta">PNG</)
  assert.match(html, /turn-artifacts__arrow/)
  assert.equal((html.match(/class="turn-artifacts__row"/g) ?? []).length, 2)
  assert.equal((html.match(/data-state="loading"/g) ?? []).length, 2)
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
