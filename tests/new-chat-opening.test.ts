/**
 * A conversation opens before its first item exists.
 *
 * A prompt leaves the composer when it is accepted, and Pi echoes it back a
 * moment later — longer when its process is cold. The shell used to decide
 * between the transcript and the welcome screen on `items.length` alone, so a
 * freshly sent message drew the welcome screen in that window: the greeting a
 * brand new chat shows, with the prompt, the wait row and any failure banner
 * out of sight. The reader saw their message vanish and land back on a new
 * chat. `conversationOpening` is the missing half of that decision, and this
 * suite holds both the predicate and the wiring.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { conversationOpening, conversationStarted } from '../src/renderer/src/lib/worktree-name'

const app = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')

test('a conversation with an opening run or a failure is on screen', () => {
  // Nothing sent: this is a new chat, and the welcome screen is the right page.
  assert.equal(conversationOpening(undefined), false)
  assert.equal(conversationOpening({ isStreaming: false, run: { settled: true } }), false)
  // The prompt was accepted and the run is opening.
  assert.equal(conversationOpening({ isStreaming: true, run: { settled: false } }), true)
  assert.equal(conversationOpening({ isStreaming: false, run: { settled: false } }), true)
  // A send that failed settles its run and leaves the failure on the thread.
  assert.equal(conversationOpening({ isStreaming: false, run: { settled: true }, error: 'Pi did not start' }), true)
})

test('a started conversation and an opening one are different questions', () => {
  const prompt = [{ kind: 'user' }]
  assert.equal(conversationStarted(prompt), true)
  // The item list is empty while the prompt is still on its way to Pi, so the
  // first turn of a conversation cannot be judged by it.
  assert.equal(conversationStarted([]), false)
  assert.equal(conversationOpening({ isStreaming: true, run: { settled: false } }), true)
})

test('the shell draws the thread for a conversation that is still opening', () => {
  assert.match(
    app,
    /const runOpening = useAppStore/,
    'the shell has to read the viewed conversation’s opening state'
  )
  assert.match(
    app,
    /const showThread = hasItems \|\| historyLoading \|\| runOpening/,
    'a sent turn must show the transcript (its wait row), not the welcome screen'
  )
  assert.match(app, /!showThread \? <Welcome \/> : <Thread \/>/, 'the two pages are the same decision')
})
