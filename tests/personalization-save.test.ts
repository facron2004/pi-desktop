import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const read = (rel: string) => readFileSync(path.resolve(process.cwd(), rel), 'utf8')

test('Personalization instructions carry a visible Save control', () => {
  const page = read('src/renderer/src/components/settings/PersonalizationSettings.tsx')
  const screen = read('src/renderer/src/components/SettingsScreen.tsx')
  const css = read('src/renderer/src/styles/personalization.css')

  // The page owns the door: a primary Save with the draft's state beside it.
  assert.match(page, /dirty \? t\('Unsaved changes'\) : t\('Saved'\)/, 'the page must show whether the draft is saved')
  assert.match(page, /disabled=\{!dirty \|\| saving\}/, 'Save must disable while the draft matches the saved value, and while the write is in flight')
  assert.match(page, /saving \? t\('Saving…'\) : t\('Save'\)/, 'Save must say the write is in flight')
  assert.match(page, /import '\.\.\/\.\.\/styles\/personalization\.css'/, 'the page must load the stylesheet its actions row needs')

  // The shell keeps the draft, hands the page the dirty flag, and writes the
  // trimmed value when Save is pressed.
  assert.match(
    screen,
    /const instructionsDirty = customInstructions\.trim\(\) !== \(settings\.customInstructions\?\.trim\(\) \?\? ''\)/,
    'the shell must compare the draft with the saved value'
  )
  assert.match(
    screen,
    /await updateSettings\(\{ customInstructions: customInstructions\.trim\(\) \|\| undefined \}\)/,
    'Save must write the trimmed draft and wait for it'
  )
  assert.match(screen, /saving=\{savingInstructions\}/, 'the page must know the write is in flight')
  assert.match(screen, /dirty=\{instructionsDirty\}/, 'the page must receive the dirty flag')
  assert.match(screen, /onSave=\{\(\) => void saveInstructions\(\)\}/, 'the page must receive the save action')
  // The 400 ms autosave is gone; pressing Save must not race a timer.
  assert.doesNotMatch(
    screen,
    /window\.setTimeout\(\(\) => \{\s*void updateSettings\(\{ customInstructions: value \}\)\s*\}, 400\)/,
    'the autosave timer must be retired'
  )

  // Leaving the page still flushes an unsaved draft, so closing Settings
  // mid-edit cannot lose the last characters.
  assert.match(
    screen,
    /const value = customInstructionsRef\.current\.trim\(\) \|\| undefined/,
    'closing Settings must still flush an unsaved draft'
  )

  assert.match(css, /\.personalization-actions \{[\s\S]{0,120}?justify-content: flex-end;/, "the actions row must sit on the card's floor")
})
