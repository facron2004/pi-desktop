import assert from 'node:assert/strict'
import { test } from 'node:test'
import { commandDisplayName } from '../src/renderer/src/lib/command-label'

/**
 * Skills are named `skill:<name>` by Pi, and the list printed that namespace on
 * every row (`/skill:pdf`). A row is a name: the namespace is what Pi expands,
 * not something a reader needs to scan past — and no level word replaces it.
 */
test('a skill is printed by its own name', () => {
  assert.equal(commandDisplayName({ source: 'skill', name: 'skill:pdf' }), 'pdf')
  assert.equal(commandDisplayName({ source: 'skill', name: 'skill:release-notes' }), 'release-notes')
  // A skill Pi did not namespace (an older CLI) keeps its name rather than
  // losing characters to a prefix that is not there.
  assert.equal(commandDisplayName({ source: 'skill', name: 'pdf' }), 'pdf')
})

test('the other sources keep their own name', () => {
  assert.equal(commandDisplayName({ source: 'prompt', name: 'review' }), 'review')
  assert.equal(commandDisplayName({ source: 'extension', name: 'graph:build' }), 'graph:build')
  assert.equal(commandDisplayName({ source: 'app', name: 'rename' }), 'rename')
})
