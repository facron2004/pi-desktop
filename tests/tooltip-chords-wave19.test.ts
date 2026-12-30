import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { withChordHint } from '../src/renderer/src/lib/shortcuts'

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
  assert.match(app, /import \{ matchesAnyShortcut, withChordHint, type ShortcutId \}/)
  assert.match(app, /const withChord = useCallback\(/)
  assert.match(app, /withChordHint\(label, id, shortcutBindings\)/)

  // The panel toggle: the tooltip is withChord(...), the name stays plain.
  assert.match(app, /title=\{withChord\(\n\s+t\(changesOpen \? 'Hide tools panel' : 'Show tools panel'\),\n\s+'toggle-tools-panel'\n\s+\)\}/)
  assert.match(app, /aria-label=\{t\(changesOpen \? 'Hide tools panel' : 'Show tools panel'\)\}/)
  // The rail toggle: same shape.
  assert.match(app, /title=\{withChord\(\n\s+effectiveTaskRailOpen \? t\('Hide task status'\) : t\('Show task status'\),\n\s+'toggle-task-rail'\n\s+\)\}/)
  assert.match(app, /aria-label=\{effectiveTaskRailOpen \? t\('Hide task status'\) : t\('Show task status'\)\}/)
})

test('the same hint helper serves the sidebar controls', () => {
  assert.equal(withChordHint('New chat', 'new-chat'), 'New chat (Ctrl + N)')
  assert.equal(withChordHint('Settings', 'open-settings'), 'Settings (Ctrl + ,)')
  assert.equal(
    withChordHint('New chat', 'new-chat', { 'new-chat': ['Ctrl', 'Shift', 'N'] }),
    'New chat (Ctrl + Shift + N)',
    "a rebound action advertises the reader's binding"
  )
  assert.equal(withChordHint('New chat', 'new-chat', { 'new-chat': [] }), 'New chat', 'unbound stays plain')

  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  assert.match(sidebar, /import \{ withChordHint \} from '\.\.\/lib\/shortcuts'/)
  assert.match(sidebar, /const shortcutBindings = useAppStore\(\(state\) => state\.settings\.shortcutBindings\)/)
  assert.match(sidebar, /const platform = useAppStore\(\(state\) => state\.info\?\.platform\)/)
  assert.match(sidebar, /title=\{withChordHint\(t\('New chat'\), 'new-chat', shortcutBindings, platform\)\}/)
  assert.match(sidebar, /title=\{withChordHint\(t\('Settings'\), 'open-settings', shortcutBindings, platform\)\}/)
  // Accessible names stay the plain verb.
  assert.match(sidebar, /aria-label=\{t\('New chat'\)\}/)

  // The shell's own helper now delegates to the shared one instead of keeping a
  // second implementation of the same rule.
  const app = read('src/renderer/src/App.tsx')
  assert.match(app, /withChordHint\(label, id, shortcutBindings\)/)
})
