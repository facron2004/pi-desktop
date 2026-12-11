import test from 'node:test'
import assert from 'node:assert/strict'
import { parseThemeJson } from '../src/renderer/src/lib/theme-import'
import { prefersReducedMotion, setForcedReducedMotion } from '../src/renderer/src/lib/motion'

test('an exported theme round-trips into the settings it names', () => {
  const result = parseThemeJson(
    JSON.stringify({
      name: 'ChatGPT',
      theme: 'dark',
      themePreset: 'chatgpt',
      accentColor: '#4c9aff',
      customBg: '#16181d',
      customFg: '#f2f4f8',
      themeTone: 'contrast',
      fontFamily: 'system'
    })
  )
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.patch.theme, 'dark')
  assert.equal(result.patch.themePreset, 'chatgpt')
  assert.equal(result.patch.accentColor, '#4C9AFF')
  assert.equal(result.patch.customBg, '#16181D')
  assert.equal(result.patch.customFg, '#F2F4F8')
  assert.equal(result.patch.themeTone, 'contrast')
  assert.equal(result.patch.fontFamily, 'system')
})

test('default clears the preset and the colors it wrote', () => {
  const result = parseThemeJson(
    JSON.stringify({
      theme: 'light',
      themePreset: 'default',
      accentColor: '#292929',
      customBg: '#FFFFFF',
      customFg: '#242424'
    })
  )
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.patch.theme, 'light')
  assert.equal('themePreset' in result.patch, true)
  assert.equal(result.patch.themePreset, undefined)
  assert.equal(result.patch.accentColor, undefined)
  assert.equal(result.patch.customBg, undefined)
  assert.equal(result.patch.customFg, undefined)
})

test('colors without a preset make a custom theme', () => {
  const result = parseThemeJson(JSON.stringify({ accentColor: '#ff0000' }))
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.patch.themePreset, 'custom')
  assert.equal(result.patch.accentColor, '#FF0000')
})

test('a custom theme keeps its colors and font', () => {
  const result = parseThemeJson(
    JSON.stringify({
      themePreset: 'custom',
      accentColor: '#123456',
      fontFamily: 'Cascadia Code'
    })
  )
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.patch.themePreset, 'custom')
  assert.equal(result.patch.accentColor, '#123456')
  assert.equal(result.patch.fontFamily, 'Cascadia Code')
})

test('invalid JSON and a JSON with nothing usable are refused', () => {
  assert.deepEqual(parseThemeJson('not json'), { ok: false, error: 'json' })
  assert.deepEqual(parseThemeJson('[]'), { ok: false, error: 'shape' })
  assert.deepEqual(parseThemeJson('{}'), { ok: false, error: 'shape' })
  // Values the Appearance page cannot paint do not count as a theme.
  assert.deepEqual(
    parseThemeJson(JSON.stringify({ theme: 'sepia', accentColor: 'red', themeTone: 'loud' })),
    { ok: false, error: 'shape' }
  )
  // A short hex is not a colour the picker writes.
  assert.deepEqual(parseThemeJson(JSON.stringify({ accentColor: '#fff' })), {
    ok: false,
    error: 'shape'
  })
})

test('reduce motion can be forced without a window', () => {
  setForcedReducedMotion(false)
  assert.equal(prefersReducedMotion(), false)
  setForcedReducedMotion(true)
  assert.equal(prefersReducedMotion(), true)
  setForcedReducedMotion(false)
  assert.equal(prefersReducedMotion(), false)
})
