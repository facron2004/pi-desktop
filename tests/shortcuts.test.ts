import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  SHORTCUTS,
  activeChords,
  activeKeys,
  chordsFor,
  conflictingShortcut,
  chordFromEvent,
  entriesForDisplay,
  formatChord,
  hasAnyCustomShortcut,
  isCustomizedShortcut,
  keysFor,
  matchesAnyShortcut,
  matchesShortcutSearch,
  serializeChords,
  withChordHint
} from '../src/renderer/src/lib/shortcuts'
import { translate } from '../src/renderer/src/lib/i18n'

function fakeKeyEvent(init: {
  key: string
  code?: string
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
}): KeyboardEvent {
  return {
    key: init.key,
    code: init.code ?? '',
    ctrlKey: Boolean(init.ctrlKey),
    metaKey: Boolean(init.metaKey),
    shiftKey: Boolean(init.shiftKey),
    altKey: Boolean(init.altKey)
  } as KeyboardEvent
}

test('multi-chord, legacy single-chord, and unbound shortcut bindings resolve cleanly', () => {
  const newChat = SHORTCUTS.find((entry) => entry.id === 'new-chat')!

  assert.deepEqual(activeChords(newChat, undefined), [['Ctrl', 'N']])
  assert.deepEqual(chordsFor('new-chat', { 'new-chat': ['Ctrl', 'Alt', 'N'] }), [
    ['Ctrl', 'Alt', 'N']
  ])
  assert.deepEqual(
    chordsFor('new-chat', {
      'new-chat': [
        ['Ctrl', 'N'],
        ['Ctrl', 'Shift', 'O'],
        ['Ctrl', 'Shift', 'L'],
        ['Ctrl', 'N']
      ]
    }),
    [
      ['Ctrl', 'N'],
      ['Ctrl', 'Shift', 'O'],
      ['Ctrl', 'Shift', 'L']
    ]
  )
  assert.deepEqual(chordsFor('new-chat', { 'new-chat': [] }), [])
  assert.deepEqual(keysFor('new-chat', { 'new-chat': [] }), [])
  assert.deepEqual(activeKeys(newChat, { 'new-chat': [['Ctrl', 'Shift', 'O'], ['Ctrl', 'N']] }), [
    'Ctrl',
    'Shift',
    'O'
  ])
})

test('matchesAnyShortcut matches every chord on an action and skips unbound actions', () => {
  const bindings = {
    'new-chat': [
      ['Ctrl', 'N'],
      ['Ctrl', 'Shift', 'O']
    ],
    'toggle-sidebar': []
  }

  assert.equal(
    matchesAnyShortcut(fakeKeyEvent({ key: 'n', ctrlKey: true }), 'new-chat', bindings),
    true
  )
  assert.equal(
    matchesAnyShortcut(
      fakeKeyEvent({ key: 'o', ctrlKey: true, shiftKey: true }),
      'new-chat',
      bindings
    ),
    true
  )
  assert.equal(
    matchesAnyShortcut(fakeKeyEvent({ key: 'b', ctrlKey: true }), 'toggle-sidebar', bindings),
    false
  )
})

test('conflictingShortcut respects multi-chords, unbound entries, and project switcher keys', () => {
  const bindings = {
    'new-chat': [
      ['Ctrl', 'N'],
      ['Ctrl', 'Shift', 'O']
    ],
    'focus-composer': []
  }

  assert.equal(conflictingShortcut('toggle-sidebar', ['Ctrl', 'Shift', 'O'], bindings)?.id, 'new-chat')
  assert.equal(conflictingShortcut('toggle-sidebar', ['Ctrl', 'K'], bindings), undefined)
  assert.equal(
    conflictingShortcut('toggle-sidebar', ['Ctrl', '1'], bindings)?.label,
    'Switch to another project'
  )
})

test('Ctrl or Meta Enter stays reserved for sending in both Composer modes', () => {
  for (const sendShortcut of ['enter', 'ctrlEnter'] as const) {
    const send = entriesForDisplay(sendShortcut).find((entry) => entry.label === 'Send the message')
    assert.ok(send)
    assert.equal(
      conflictingShortcut('toggle-sidebar', ['Ctrl', 'Enter'])?.label,
      send.label,
      `${sendShortcut} mode must reject an app binding on the send chord`
    )
  }

  assert.deepEqual(chordFromEvent(fakeKeyEvent({ key: 'Enter', ctrlKey: true })), ['Ctrl', 'Enter'])
  assert.deepEqual(chordFromEvent(fakeKeyEvent({ key: 'Enter', metaKey: true })), ['Ctrl', 'Enter'])
})

test('serializeChords and customization detection round-trip defaults and multi-chords', () => {
  const newChat = SHORTCUTS.find((entry) => entry.id === 'new-chat')!

  assert.equal(serializeChords(newChat, [['Ctrl', 'N']]), undefined)
  assert.deepEqual(serializeChords(newChat, [['Ctrl', 'Alt', 'N']]), ['Ctrl', 'Alt', 'N'])
  assert.deepEqual(
    serializeChords(newChat, [
      ['Ctrl', 'N'],
      ['Ctrl', 'Shift', 'O']
    ]),
    [
      ['Ctrl', 'N'],
      ['Ctrl', 'Shift', 'O']
    ]
  )
  assert.deepEqual(serializeChords(newChat, []), [])

  assert.equal(isCustomizedShortcut(newChat, { 'new-chat': [['Ctrl', 'N']] }), false)
  assert.equal(isCustomizedShortcut(newChat, { 'new-chat': [] }), true)
  assert.equal(
    hasAnyCustomShortcut({
      'new-chat': [
        ['Ctrl', 'N'],
        ['Ctrl', 'Shift', 'O']
      ]
    }),
    true
  )
  assert.equal(hasAnyCustomShortcut(undefined), false)
})

test('formatChord and search match English, localized labels, and compact chord queries', () => {
  assert.equal(formatChord(['Ctrl', 'Shift', 'P']), 'Ctrl + Shift + P')
  assert.equal(formatChord(['Ctrl', 'Shift', 'P'], 'darwin'), '⌘ + Shift + P')

  const focusComposer = SHORTCUTS.find((entry) => entry.id === 'focus-composer')!
  const zh = (text: string) => translate(text, 'zh-CN')

  assert.equal(matchesShortcutSearch(focusComposer, '聚焦', undefined, zh), true)
  assert.equal(matchesShortcutSearch(focusComposer, 'composer', undefined, zh), true)
  assert.equal(matchesShortcutSearch(focusComposer, 'ctrl k', undefined, zh), true)
  assert.equal(matchesShortcutSearch(focusComposer, 'ctrl+k', undefined, zh), true)
  assert.equal(matchesShortcutSearch(focusComposer, '未设置', { 'focus-composer': [] }, zh), true)
  assert.equal(matchesShortcutSearch(focusComposer, 'nonexistent', undefined, zh), false)
})

test('entriesForDisplay reflects sendShortcut mode in Composing', () => {
  const ctrlEnterEntries = entriesForDisplay('ctrlEnter')
  const send = ctrlEnterEntries.find((entry) => entry.label === 'Send the message')
  const newline = ctrlEnterEntries.find((entry) => entry.label === 'Insert a line break')

  assert.deepEqual(send?.keys, ['Ctrl', 'Enter'])
  assert.deepEqual(newline?.keys, ['Enter'])
})

/**
 * The window-level handler must not act on a view-changing chord while the
 * reader is typing, and the composer is the one textarea that keeps them.
 *
 * Both sides matter: a guard that forgets the composer would take `Ctrl+N` away
 * from the main input, and one that forgets the other fields drops a task
 * prompt (measured: the page left and the draft vanished).
 */
test('the app-wide chord guard keeps fields and exempts the composer', () => {
  const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')
  const app = read('src/renderer/src/App.tsx')
  const fields = read('src/renderer/src/lib/editing-field.ts')
  const thread = read('src/renderer/src/components/Thread.tsx')
  assert.match(app, /isEditingField\(document\.activeElement\)/, 'the app no longer checks the field')
  assert.match(fields, /element instanceof HTMLInputElement/, 'inputs are no longer fields')
  assert.match(fields, /element instanceof HTMLSelectElement/, 'selects are no longer fields')
  assert.match(fields, /element\.isContentEditable/, 'editable regions are no longer fields')
  assert.match(
    fields,
    /HTMLTextAreaElement\) return !isComposerInput\(element\)/,
    'a textarea is not treated as a field, or the composer lost its exemption'
  )
  assert.match(fields, /composer__input/, 'the composer exemption lost its selector')
  // Opening a layer is allowed from a field; changing the view is not.
  assert.match(app, /!matches\('command-palette'\)/, 'the palette is blocked from a field')
  assert.match(app, /!matches\('open-settings'\)/, 'settings are blocked from a field')
  // The terminal is a field for every other chord, but opening it puts the
  // keyboard in the shell — its own toggle has to bring it back out.
  assert.match(
    app,
    /!matches\('toggle-terminal'\)/,
    'the terminal chord is blocked while the terminal itself holds the keyboard'
  )
  // Closing the terminal from inside it removes the control that had focus;
  // the panel's door takes the keyboard back instead of <body>.
  assert.match(app, /requestAnimationFrame\(\(\) => panelToggleRef\.current\?\.focus\(\)\)/)
  assert.match(app, /if \(changesOpen && panelView === 'terminal'\) \{[\s\S]{0,160}?closeChanges\(\)/)
  // A modal swallowed every chord but the launcher's, so the chord that opened
  // the shortcut list or the session tree could not close it again.
  assert.match(app, /shortcutsOpen && matches\('shortcut-list'\)/)
  assert.match(app, /sessionTreeOpen && matches\('session-tree'\)/)
  // Settings is a page of the shell now, not a modal, so it does not need that
  // branch: the chord toggles the page like the other desk pages do. Closing
  // asks the mounted screen for its exit beat instead of unmounting the page
  // under the animation (`setDeskPage(null)` is still the door when no screen
  // has mounted yet).
  assert.match(
    app,
    /const toggleSettings = useCallback\(\(\) => \{[\s\S]{0,520}?if \(useAppStore\.getState\(\)\.deskPage === 'settings'\) \{[\s\S]{0,320}?setSettingsCloseSignal\(\(value\) => value \+ 1\)[\s\S]{0,520}?setDeskPage\('settings'\)/,
    'the settings chord no longer toggles the page through its exit beat'
  )
  assert.match(
    app,
    /if \(matches\('open-settings'\)\) \{\s*event\.preventDefault\(\)\s*toggleSettings\(\)/,
    'the settings chord does not reach the page'
  )
  // `Ctrl+F` is a view change too: a find box or a rename keeps it.
  assert.match(
    thread,
    /if \(isEditingField\(document\.activeElement\)\) return/,
    'the conversation search no longer checks whether a field owns the keyboard'
  )
  // And so are the turn jumps: `Alt+Up/Down` must not scroll from a field.
  assert.match(
    thread,
    /Turn jumps scroll the reading surface[\s\S]{0,240}?if \(isEditingField\(document\.activeElement\)\) return/,
    'the turn jumps no longer check whether a field owns the keyboard'
  )
})

test('the conversation search has a chord of its own', () => {
  const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')
  // The dialog's only door used to be a button inside the sidebar head, so a
  // collapsed sidebar — or a reader without a pointer — could not search at all.
  const search = SHORTCUTS.find((entry) => entry.id === 'search-chats')
  assert.ok(search, 'the conversation search left the shortcut table')
  assert.deepEqual(search!.keys, ['Ctrl', 'Shift', 'F'])
  const app = read('src/renderer/src/App.tsx')
  assert.match(
    app,
    /if \(matches\('search-chats'\)\) \{[\s\S]{0,240}?setSidebarOpen\(true\)[\s\S]{0,160}?setSidebarSearchSignal/
  )
  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  assert.match(sidebar, /if \(focusSearchSignal > 0\) setSearchOpen\(true\)/)
})

test('chordFromEvent falls back to physical code for macOS Option dead keys, composed glyphs, and IME punctuation', () => {
  // macOS Option+E / Option+` produce 'Dead'
  assert.deepEqual(
    chordFromEvent(fakeKeyEvent({ key: 'Dead', code: 'KeyE', altKey: true })),
    ['Alt', 'E']
  )
  assert.deepEqual(
    chordFromEvent(fakeKeyEvent({ key: 'Dead', code: 'Backquote', altKey: true })),
    ['Alt', '`']
  )
  // macOS Option+P produces composed Unicode 'π'
  assert.deepEqual(
    chordFromEvent(fakeKeyEvent({ key: 'π', code: 'KeyP', altKey: true })),
    ['Alt', 'P']
  )
  // CJK IME punctuation chords produce 'Process' or fullwidth glyphs ('，')
  assert.deepEqual(
    chordFromEvent(fakeKeyEvent({ key: 'Process', code: 'Slash', ctrlKey: true })),
    ['Ctrl', '/']
  )
  assert.deepEqual(
    chordFromEvent(fakeKeyEvent({ key: '，', code: 'Comma', ctrlKey: true })),
    ['Ctrl', ',']
  )
  // Dead/Process without a mappable physical code remains unbindable (null)
  assert.equal(chordFromEvent(fakeKeyEvent({ key: 'Dead', altKey: true })), null)
  assert.equal(chordFromEvent(fakeKeyEvent({ key: 'Process', ctrlKey: true })), null)
  // Matching works through the same physical code fallback
  assert.equal(
    matchesAnyShortcut(
      fakeKeyEvent({ key: '，', code: 'Comma', ctrlKey: true }),
      'open-settings'
    ),
    true
  )
  assert.equal(
    matchesAnyShortcut(
      fakeKeyEvent({ key: 'Process', code: 'Slash', ctrlKey: true }),
      'shortcut-list'
    ),
    true
  )
})

test('a shortcut write names the row until the settings file answers', () => {
  const list = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/ShortcutsList.tsx'), 'utf8')
  const page = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/settings/ShortcutsSettings.tsx'), 'utf8')
  assert.match(list, /savingId === id/)
  assert.match(list, /t\('Updating…'\)/)
  assert.match(list, /if \(!entry\.id \|\| savingId \|\| locked\) return/)
  assert.match(page, /resetting \? 'Resetting…' : 'Reset all'/)
  assert.match(page, /if \(busy\) return/)
})

test('ShortcutsList restores focus within the row after removing a chord or resetting to defaults', () => {
  const source = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/ShortcutsList.tsx'), 'utf8')
  assert.match(source, /data-shortcut-row=\{id\}/)
  assert.match(source, /const focusShortcutRow = useCallback\(/)
  assert.match(source, /focusShortcutRow\(entry\.id, slotIndex\)/)
  assert.match(source, /focusShortcutRow\(id\)/)
})

test('withChordHint formats macOS glyphs when given darwin platform and FileViewer ignores Shift+Ctrl+F', () => {
  assert.equal(withChordHint('New chat', 'new-chat', undefined, 'darwin'), 'New chat (⌘ + N)')
  assert.equal(
    withChordHint('Commands', 'open-commands', undefined, 'darwin'),
    'Commands (⌘ + ⌥ + K)'
  )
  assert.equal(withChordHint('New chat', 'new-chat', undefined, 'win32'), 'New chat (Ctrl + N)')
  assert.equal(withChordHint('New chat', 'new-chat', { 'new-chat': [] }, 'darwin'), 'New chat')

  const menuBar = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/AppMenuBar.tsx'), 'utf8')
  assert.match(
    menuBar,
    /withChordHint\(sidebarOpen \? t\('Hide sidebar'\) : t\('Show sidebar'\), 'toggle-sidebar', shortcutBindings, platform\)/
  )

  const fileViewer = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/FileViewer.tsx'), 'utf8')
  assert.match(
    fileViewer,
    /\(event\.ctrlKey \|\| event\.metaKey\) &&[\s\S]{0,60}!event\.altKey &&[\s\S]{0,60}!event\.shiftKey &&[\s\S]{0,60}event\.key\.toLowerCase\(\) === 'f'/
  )
})

test('ShortcutsList wires / search focus (guarded while recording) and ArrowDown/ArrowUp into editable rows', () => {
  const source = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/ShortcutsList.tsx'), 'utf8')
  assert.ok(source.includes('if (!searchable || recording) return'))
  assert.ok(source.includes("event.key !== '/'"))
  assert.ok(source.includes('searchRef.current?.select()'))
  assert.ok(source.includes("event.key !== 'ArrowDown' && event.key !== 'ArrowUp'"))
  assert.ok(source.includes('.shortcut-pill--editable:not(:disabled)'))
})

test('ArchivedSessionsSettings wires / search focus and ArrowDown/ArrowUp into archived rows', () => {
  const source = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/ArchivedSessionsSettings.tsx'), 'utf8')
  assert.ok(source.includes("event.key !== '/'"))
  assert.ok(source.includes('searchRef.current?.select()'))
  assert.ok(source.includes('handleSearchNavKey(event)'))
  assert.ok(source.includes("event.key !== 'ArrowDown' && event.key !== 'ArrowUp'"))
})
