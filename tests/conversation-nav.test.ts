import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { neighbourConversation } from '../src/renderer/src/lib/conversation-nav'
import { SHORTCUTS, chordsFor } from '../src/renderer/src/lib/shortcuts'
import { translate } from '../src/renderer/src/lib/i18n'

/**
 * Wave 8: the keyboard can move between conversations.
 *
 * `Alt+↑/↓` already jumped between turns, but the only way to reach another
 * conversation was the pointer or the launcher, which opens a dialog rather
 * than stepping to the neighbour. `Ctrl+Alt+↑/↓` walks the conversations the
 * sidebar is drawing, in the order it draws them (project folds, pins and the
 * archived filter included), wrapping at both ends.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the step wraps at both ends and starts at the visible edge', () => {
  const files = ['a.jsonl', 'b.jsonl', 'c.jsonl']
  assert.equal(neighbourConversation(files, 'b.jsonl', 1), 'c.jsonl')
  assert.equal(neighbourConversation(files, 'b.jsonl', -1), 'a.jsonl')
  assert.equal(neighbourConversation(files, 'c.jsonl', 1), 'a.jsonl', 'the last row does not dead-end')
  assert.equal(neighbourConversation(files, 'a.jsonl', -1), 'c.jsonl', 'the first row does not dead-end')
  // An active conversation that is not in the list (a folded project, a
  // draft) starts at the edge the key points at.
  assert.equal(neighbourConversation(files, 'gone.jsonl', 1), 'a.jsonl')
  assert.equal(neighbourConversation(files, 'gone.jsonl', -1), 'c.jsonl')
  assert.equal(neighbourConversation(files, null, 1), 'a.jsonl')
  assert.equal(neighbourConversation(files, null, -1), 'c.jsonl')
  assert.equal(neighbourConversation(['only.jsonl'], 'only.jsonl', 1), 'only.jsonl')
  assert.equal(neighbourConversation([], 'a.jsonl', 1), undefined)
})

test('Ctrl+Alt+arrows are the two conversation chords', () => {
  assert.deepEqual(chordsFor('previous-chat', {}), [['Ctrl', 'Alt', '↑']])
  assert.deepEqual(chordsFor('next-chat', {}), [['Ctrl', 'Alt', '↓']])
  for (const id of ['previous-chat', 'next-chat'] as const) {
    assert.ok(SHORTCUTS.find((entry) => entry.id === id)?.label, `${id} has no label in the shortcut list`)
  }
  assert.equal(translate('Go to the previous conversation', 'zh-CN'), '上一个对话')
  assert.equal(translate('Go to the next conversation', 'zh-CN'), '下一个对话')
})

test('the shell asks the sidebar to step, and the sidebar walks the rows it draws', () => {
  const app = read('src/renderer/src/App.tsx')
  assert.match(app, /matches\('previous-chat'\) \|\| matches\('next-chat'\)/, 'the shell never listens for the chords')
  assert.match(app, /new CustomEvent\('pi:step-conversation'/, 'the shell does not ask the sidebar to step')
  assert.match(app, /detail: \{ step: matches\('next-chat'\) \? 1 : -1 \}/, 'the shell sends the wrong direction')

  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  assert.match(sidebar, /addEventListener\('pi:step-conversation'/, 'the sidebar never receives the request')
  assert.match(
    sidebar,
    /querySelectorAll<HTMLElement>\('\.session-item\[data-session-file\]'\)/,
    'the sidebar steps through a list other than the rows it draws'
  )
  assert.match(sidebar, /neighbourConversation\(files, active, step\)/, 'the step does not use the shared rule')
  assert.match(sidebar, /flatSessions\(/, 'a folded project has no fallback list')
  assert.match(sidebar, /void selectSession\(target\)/, 'the target conversation is never opened')
})
