import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Wave 19: a button's tooltip names the chord that does the same thing.
 *
 * The panel and rail toggles got chords last round; the corner buttons still
 * said only "Show tools panel". The tooltip now appends the reader's own
 * binding (a rebound shortcut must be what it shows), while the accessible name
 * stays the plain verb.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the toggles tooltips carry the bound chord, the aria labels do not', () => {
  const app = read('src/renderer/src/App.tsx')
  assert.match(app, /import \{ formatChord, keysFor, matchesAnyShortcut, type ShortcutId \}/)
  assert.match(app, /const withChord = useCallback\(/)
  assert.match(app, /keysFor\(id, shortcutBindings\)/)
  assert.match(app, /formatChord\(keys\)/)
  assert.match(app, /const keys = keysFor\(id, shortcutBindings\)\n\s+return keys\.length \? `\$\{label\} \(\$\{formatChord\(keys\)\}\)` : label/)

  // The panel toggle: the tooltip is withChord(...), the name stays plain.
  assert.match(app, /title=\{withChord\(\n\s+t\(changesOpen \? 'Hide tools panel' : 'Show tools panel'\),\n\s+'toggle-tools-panel'\n\s+\)\}/)
  assert.match(app, /aria-label=\{t\(changesOpen \? 'Hide tools panel' : 'Show tools panel'\)\}/)
  // The rail toggle: same shape.
  assert.match(app, /title=\{withChord\(\n\s+effectiveTaskRailOpen \? t\('Hide task status'\) : t\('Show task status'\),\n\s+'toggle-task-rail'\n\s+\)\}/)
  assert.match(app, /aria-label=\{effectiveTaskRailOpen \? t\('Hide task status'\) : t\('Show task status'\)\}/)
})
