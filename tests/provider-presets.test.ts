import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { ProviderPreset } from '../src/shared/providers'
import { hasPresetContent, presetKey, presetOptions, sameBaseUrl } from '../src/renderer/src/lib/provider-presets'

const preset = (patch: Partial<ProviderPreset> = {}): ProviderPreset => ({
  id: 'opencode',
  name: 'OpenCode Zen',
  api: 'openai-completions',
  baseUrl: 'https://opencode.ai/inference/openai/v1',
  ...patch
})

test('a preset row is the provider’s name, and only a repeated name names the API format', () => {
  const rows = presetOptions([
    preset(),
    preset({ api: 'openai-responses' }),
    preset({ id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com' })
  ])
  assert.deepEqual(rows.map(row => row.label), [
    'OpenCode Zen (Chat Completions)',
    'OpenCode Zen (Responses)',
    'DeepSeek'
  ], 'the address is filled by choosing the row, so it is not part of the label')
  assert.equal(new Set(rows.map(row => row.key)).size, 3, 'each endpoint and format is its own row')
})

test('a trailing slash is the same address', () => {
  assert.equal(sameBaseUrl('https://api.deepseek.com/', 'https://api.deepseek.com'), true)
  assert.equal(sameBaseUrl('  https://api.deepseek.com/v1/  ', 'https://api.deepseek.com/v1'), true)
  assert.equal(sameBaseUrl('https://api.deepseek.com/v1', 'https://api.deepseek.com'), false)
})

test('one endpoint and API format is one key', () => {
  assert.equal(presetKey(preset()), 'opencode\nopenai-completions\nhttps://opencode.ai/inference/openai/v1')
  assert.notEqual(presetKey(preset()), presetKey(preset({ api: 'openai-responses' })))
})

test('a draft a preset filled is recognised, so leaving the door can empty it', () => {
  assert.equal(hasPresetContent({ name: '', baseUrl: '', models: [] }), false, 'a blank form has nothing to clear')
  assert.equal(hasPresetContent({ name: 'Z.AI Coding CN', baseUrl: '', models: [] }), true, 'a preset names the provider')
  assert.equal(hasPresetContent({ name: '', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', models: [] }), true,
    'an address alone is still the preset’s endpoint')
  assert.equal(hasPresetContent({ name: '', baseUrl: '', models: [{ id: 'glm-5.3' }] }), true,
    'prefilled models belong to the preset too')
})

test('the custom door empties what the preset door wrote, and drops its pending read', () => {
  const hook = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/hooks/useProviders.ts'), 'utf8')
  const clear = hook.match(/const clearPreset = \(\) => \{([\s\S]*?)\n {2}\}/)?.[1] ?? ''
  assert.match(clear, /presetRequest\.current\+\+/, 'a slow preset read must not fill the form the reader now writes by hand')
  assert.match(clear, /hasPresetContent\(current\)/, 'a blank draft is left alone')
  assert.match(clear, /\.\.\.current, \.\.\.BLANK_CONNECTION/, 'the name, format, address and models go together')
  const editor = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/models/ProviderEditor.tsx'), 'utf8')
  assert.match(editor, /onClick=\{\(\) => \{ setMode\('custom'\); setPresetId\(''\); clearPreset\(\) \}\}/,
    'the custom tab is the door that clears the preset')
})

test('a dev window holding an older preload gets no presets, not a crashed page', () => {
  const hook = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/hooks/useProviders.ts'), 'utf8')
  assert.match(hook, /window\.pi\.providers\.presets\?\.\(\)/,
    'a renderer that hot-reloads ahead of its preload must not call a bridge method that may not exist')
})

test('the preset page keeps the key under a short picker and folds the prefilled models', () => {
  const editor = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/models/ProviderEditor.tsx'), 'utf8')
  assert.match(editor, /className="field provider-preset__picker"/, 'the provider picker is a short field, not the pane width')
  assert.match(editor, /<SettingsSelect[\s\S]{0,400}?className="provider-preset__select"/,
    'the picker is the app’s listbox, not a native select whose list is drawn by the OS')
  assert.doesNotMatch(editor, /<select\s+className="input settings-select"\s+value=\{selectedPreset/,
    'a native select opens the OS list, which carries none of the app’s menu surface')
  assert.match(editor, /<label className="field"><span className="provider-field-label">\{t\('API Key'\)\}/,
    'the key sits directly under the picker, not behind a chosen preset')
  const customStart = editor.indexOf('<details className="provider-custom-settings">')
  assert.ok(customStart >= 0, 'the preset details and models fold under one Custom settings row')
  const custom = editor.slice(customStart, editor.indexOf('</details>', customStart))
  assert.match(custom, /t\('Custom settings'\)/)
  assert.match(custom, /t\('Provider name'\)/)
  assert.match(custom, /t\('API format'\)/)
  assert.match(custom, /className="field provider-custom-settings__api"/,
    'the protocol picker is a short field, not the pane width')
  assert.match(custom, /Base URL/)
  assert.match(custom, /className="provider-custom-settings__models">\{modelList\}/,
    'the prefilled models live inside the same fold')
  const css = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/providers.css'), 'utf8')
  assert.match(css, /\.provider-editor \.field\.provider-preset__picker[^{}]*\{[^}]*max-width/,
    'the cap must outrank `.provider-editor .field { max-width: 100% }`, or the select fills the pane')
  assert.match(css, /\.provider-custom-settings\s*\{/)
  assert.match(css, /\.provider-custom-settings__api\s*\{[^}]*max-width: min\(100%, 22rem\);/,
    'the protocol picker is capped like the provider picker')
})
