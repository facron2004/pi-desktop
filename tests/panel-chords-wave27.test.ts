import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Wave 27: every page card and tab in the tools panel names its chord.
 *
 * The panel's home page already showed chords for side chat and terminal, but
 * the six pages that got chords in Waves 22-23 were cards without a key. One
 * view→shortcut map now feeds both the cards and an open tab's tooltip, from the
 * reader's own bindings.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the panel derives each page chord from the one shortcut table', () => {
  const panel = read('src/renderer/src/components/ToolPanel.tsx')
  assert.match(panel, /const PAGE_SHORTCUT: Partial<Record<Exclude<ToolPanelView, 'start'>, ShortcutId>> = \{/)
  for (const [view, id] of [
    ['side-chat', 'toggle-side-chat'],
    ['terminal', 'toggle-terminal'],
    ['files', 'open-files'],
    ['browser', 'open-browser'],
    ['changes', 'open-changes'],
    ['review', 'open-review'],
    ['music', 'open-music'],
    ['images', 'open-images'],
    ['swarm', 'open-swarm']
  ] as const) {
    assert.match(
      panel,
      new RegExp(`(?:'${view}'|${view}): '${id}'`),
      `${view} has no chord mapping`
    )
  }
  assert.match(panel, /const id = PAGE_SHORTCUT\[entry\.view\]\n\s+return id \? keysFor\(id, shortcutBindings\)\.join\('\+'\) : entry\.shortcut/)
  assert.match(panel, /const tabTitle = \(view: Exclude<ToolPanelView, 'start'> \| null, text: string\) => \{/)
  assert.match(panel, /return id \? withChordHint\(text, id, shortcutBindings\) : text/)
  assert.match(panel, /title=\{tabTitle\(tab\.view, t\(meta\?\.description \?\? 'New tab'\)\)\}/)
})
