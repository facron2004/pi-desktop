import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import fs from 'node:fs'
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { enrichModels, parseModel } from '../src/main/providers/metadata'
import {
  fetchProviderModels,
  MAX_PROVIDER_CATALOG_BYTES,
  MAX_PROVIDER_RESPONSE_BYTES,
  probeProvider
} from '../src/main/providers/network'
import { loadPresetModels, loadProviderPresets } from '../src/main/providers/presets'
import { ProviderStore } from '../src/main/providers/store'
import { providerControlsExtension } from '../src/main/pi/provider-controls'
import { mergeFetchedModels, modelsFromProfiles, resolveSavedModel, selectableModels } from '../src/shared/provider-models'
import type { ProviderApi, SaveProviderInput } from '../src/shared/providers'

const known = { id: 'gpt-known', name: 'Known model', contextWindow: 128000, maxTokens: 16384, reasoning: true,
  input: ['text', 'image'] as ('text' | 'image')[], cost: { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 } }

test('upstream parameters override catalog references and preserve false capabilities', () => {
  const [model] = enrichModels([{ id: 'gpt-known', context_length: 64000, max_output_tokens: 4096,
    reasoning: false, input: ['text'] }], [known])
  assert.equal(model.contextWindow, 64000)
  assert.equal(model.maxTokens, 4096)
  assert.equal(model.reasoning, false)
  assert.deepEqual(model.input, ['text', 'image'], 'a text-only proxy list must not erase catalog vision for the same id')
  assert.equal(model.sources?.input, 'catalog')
  assert.equal(model.name, 'Known model')
  assert.equal(model.sources?.name, 'catalog')
  assert.equal(model.sources?.contextWindow, 'upstream')
  assert.equal(model.cost, undefined, 'a proxy must not inherit another provider’s prices')
})

test('ID-only catalogs fill exact matches without guessing unknown model parameters', () => {
  const models = enrichModels([{ id: known.id }, { id: 'gpt-known-custom' }, { id: known.id }], [known])
  assert.equal(models.length, 2)
  assert.equal(models[0].contextWindow, 128000)
  assert.equal(models[0].sources?.contextWindow, 'catalog')
  assert.equal(models[1].contextWindow, undefined)
  assert.equal(models[1].reasoning, undefined)
})

test('OpenRouter metadata preserves modalities and converts per-token prices exactly once', () => {
  const model = parseModel({ id: 'org/model', context_length: 262144,
    top_provider: { max_completion_tokens: 32768 }, architecture: { input_modalities: ['text', 'image'] },
    supported_parameters: ['reasoning'], pricing: { prompt: '0.000003', completion: '0.000012' } })!
  assert.equal(model.maxTokens, 32768)
  assert.equal(model.reasoning, true)
  assert.deepEqual(model.input, ['text', 'image'])
  assert.deepEqual(model.cost, { input: 3, output: 12 })
  assert.equal(parseModel({ id: 'free', pricing: { prompt: '0', completion: '0' } })?.cost?.input, 0)
})

test('SenseNova catalogs publish output length, modalities, reasoning and tool support under their own names', () => {
  const model = parseModel({ id: 'sensenova-6.8-flash-lite', context_length: 262144, max_output_length: 65536,
    input_modalities: ['text', 'image'], output_modalities: ['text'],
    supported_features: ['tools', 'json_mode', 'reasoning'], supported_sampling_parameters: ['temperature', 'stop'],
    pricing: { prompt: '0', completion: '0', input_cache_read: '0' } })!
  assert.equal(model.contextWindow, 262144)
  assert.equal(model.maxTokens, 65536)
  assert.equal(model.reasoning, true)
  assert.equal(model.tools, true)
  assert.deepEqual(model.input, ['text', 'image'])
  assert.deepEqual(model.output, ['text'])
  assert.equal(model.sources?.maxTokens, 'upstream')
  assert.equal(model.sources?.tools, 'upstream')
  const without = parseModel({ id: 'plain', supported_features: ['json_mode'], output_modalities: ['image'] })!
  assert.equal(without.reasoning, false)
  assert.equal(without.tools, false)
  assert.deepEqual(without.output, ['image'])
  assert.equal(parseModel({ id: 'saved', tools: false, output: ['text'] })?.tools, false)
})

test('Anthropic and Gemini token limits are read from their actual response fields', () => {
  const claude = parseModel({ id: 'claude', display_name: 'Claude', max_input_tokens: 200000, max_tokens: 64000,
    capabilities: { thinking: { types: { adaptive: { supported: true }, disabled: { supported: true } } }, image_input: { supported: true } } })!
  assert.equal(claude.contextWindow, 200000)
  assert.equal(claude.reasoning, true)
  assert.deepEqual(claude.input, ['text', 'image'])
  const gemini = parseModel({ name: 'models/gemini', displayName: 'Gemini', inputTokenLimit: 1048576,
    outputTokenLimit: 65536, supportedGenerationMethods: ['generateContent'] })!
  assert.equal(gemini.id, 'gemini')
  assert.equal(gemini.maxTokens, 65536)
  assert.equal(parseModel({ name: 'models/embedding', supportedGenerationMethods: ['embedContent'] }), null)
})

function directory(t: { after: (cleanup: () => void) => void }) {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-providers-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

const input = (): SaveProviderInput => ({ name: 'My provider', api: 'openai-completions', baseUrl: 'https://example.com/v1/',
  apiKey: 'test-private-key', models: [{ id: 'custom', contextWindow: 64000, maxTokens: 4096 }], selectedModel: 'custom' })

test('provider saves preserve other providers, advanced model fields and credentials without exposing keys', t => {
  const root = directory(t)
  const other = { name: 'Existing', apiKey: '!keep-command', headers: { Secret: 'keep-header' }, models: [{ id: 'untouched' }] }
  writeFileSync(path.join(root, 'models.json'), JSON.stringify({ $schema: 'schema', providers: { other } }))
  writeFileSync(path.join(root, 'auth.json'), JSON.stringify({ oauth: { type: 'oauth', access: 'keep-access' } }))
  const store = new ProviderStore(root)
  const saved = store.save(input())
  assert.equal(saved.hasApiKey, true)
  assert.equal(JSON.stringify(saved).includes('test-private-key'), false)
  const before = JSON.parse(readFileSync(store.file, 'utf8'))
  assert.deepEqual(before.providers.other, other)
  before.providers[saved.id].models[0].compat = { supportsStore: false }
  before.providers[saved.id].headers = { Extra: 'preserve' }
  writeFileSync(store.file, JSON.stringify(before))
  const refreshed = store.list().find(provider => provider.id === saved.id)!
  store.save({ ...input(), id: saved.id, revision: refreshed.revision, apiKey: undefined,
    models: [{ id: 'custom', maxTokens: 2048 }], selectedModel: 'custom' })
  const after = JSON.parse(readFileSync(store.file, 'utf8'))
  assert.deepEqual(after.providers.other, other)
  assert.deepEqual(after.providers[saved.id].headers, { Extra: 'preserve' })
  assert.deepEqual(after.providers[saved.id].models[0].compat, { supportsStore: false })
  assert.equal(after.providers[saved.id].models[0].contextWindow, undefined, 'clearing a field restores Pi defaults')
  assert.equal(after.providers[saved.id].apiKey, 'test-private-key')
  assert.equal(after.providers[saved.id].models[0].sources, undefined)
  assert.equal(JSON.parse(readFileSync(path.join(root, 'auth.json'), 'utf8')).oauth.access, 'keep-access')
})

test('a model that prices cached reads declares a prompt-cache lifetime, and an explicit one wins', t => {
  const root = directory(t)
  const store = new ProviderStore(root)
  const priced = { id: 'cached', contextWindow: 128000,
    cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 } }
  const saved = store.save({ ...input(), models: [priced, { id: 'plain', contextWindow: 128000,
    cost: { input: 0.15, output: 0.6, cacheRead: 0, cacheWrite: 0 } }], selectedModel: 'cached' })
  const written: Array<{ id: string; promptCache?: unknown }> = JSON.parse(readFileSync(store.file, 'utf8')).providers[saved.id].models
  assert.deepEqual(written.find(model => model.id === 'cached')!.promptCache, { short: 300 },
    'a route that prices cached reads can cache, so Pi’s warmer must be eligible to keep it warm')
  assert.equal(written.find(model => model.id === 'plain')!.promptCache, undefined,
    'a route that prices no cached reads must not start warming')

  const before = JSON.parse(readFileSync(store.file, 'utf8'))
  before.providers[saved.id].models.find((model: { id: string }) => model.id === 'cached').promptCache = { short: 900 }
  writeFileSync(store.file, JSON.stringify(before))
  const refreshed = store.list().find(provider => provider.id === saved.id)!
  store.save({ ...input(), id: saved.id, revision: refreshed.revision, apiKey: undefined,
    models: [priced], selectedModel: 'cached' })
  assert.deepEqual(JSON.parse(readFileSync(store.file, 'utf8')).providers[saved.id].models[0].promptCache, { short: 900 },
    'an explicit lifetime survives an edit instead of being replaced by the default')
})

test('a list re-declares the cache lifetime a regenerated catalog dropped, and keeps an explicit one', async t => {
  const root = directory(t)
  const store = new ProviderStore(root)
  const priced = { id: 'cached', contextWindow: 128000,
    cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 } }
  const saved = store.save({ ...input(), models: [priced, { id: 'plain', contextWindow: 128000 }], selectedModel: 'cached' })
  const disk = () => JSON.parse(readFileSync(store.file, 'utf8')) as {
    providers: Record<string, { models: Array<{ id: string; promptCache?: { short?: number } }> }>
  }
  assert.deepEqual(disk().providers[saved.id].models.find(model => model.id === 'cached')!.promptCache, { short: 300 })

  // A tool that regenerates the catalog wholesale drops the desktop's
  // declaration (magpie rewrites models.json from its own route list).
  const regenerated = disk()
  delete regenerated.providers[saved.id].models.find(model => model.id === 'cached')!.promptCache
  regenerated.providers[saved.id].models.find(model => model.id === 'plain')!.promptCache = { short: 900 }
  writeFileSync(store.file, JSON.stringify(regenerated))

  const listed = await store.listAsync()
  assert.ok(listed.some(provider => provider.id === saved.id), 'the read still answered')
  const after = disk().providers[saved.id].models
  assert.deepEqual(after.find(model => model.id === 'cached')!.promptCache, { short: 300 },
    'the read that launches the app re-declares the lifetime a regenerated catalog dropped')
  assert.deepEqual(after.find(model => model.id === 'plain')!.promptCache, { short: 900 },
    'an explicit lifetime written by hand is not replaced by the default')
  const unchanged = readFileSync(store.file, 'utf8')
  await store.listAsync()
  assert.equal(readFileSync(store.file, 'utf8'), unchanged, 'a catalog that needs nothing writes nothing')
})

test('stale edits and invalid parameters cannot overwrite provider configuration', t => {
  const store = new ProviderStore(directory(t))
  const saved = store.save(input())
  const snapshot = readFileSync(store.file, 'utf8')
  assert.throws(() => store.save({ ...input(), id: saved.id, revision: 'outdated' }), /changed/)
  assert.throws(() => store.save({ ...input(), id: saved.id, revision: saved.revision, models: [{ id: 'custom', contextWindow: -1 }] }), /positive/)
  assert.equal(readFileSync(store.file, 'utf8'), snapshot)
})

test('the editor can read a saved key back without saving it onto the profile or running a credential command', t => {
  const root = directory(t)
  const store = new ProviderStore(root)
  const saved = store.save(input())
  assert.equal(store.savedKey(saved.id), 'test-private-key')
  assert.equal(JSON.stringify(saved).includes('test-private-key'), false)
  assert.equal(store.list().find(provider => provider.id === saved.id)?.apiKey, 'test-private-key')
  const escaped = store.save({ ...input(), name: 'Escaped', apiKey: 'a$b' })
  assert.equal(store.savedKey(escaped.id), 'a$b')
  writeFileSync(path.join(root, 'auth.json'), JSON.stringify({ [saved.id]: { type: 'api_key', key: 'from-auth' }, oauth: { type: 'oauth', access: 'keep-token' } }))
  assert.equal(store.savedKey(saved.id), 'from-auth')
  assert.equal(store.savedKey('oauth'), '')
  writeFileSync(store.file, JSON.stringify({ providers: { cmd: { name: 'Cmd', api: 'openai-completions', baseUrl: 'https://example.com/v1', apiKey: '!keep-command', models: [{ id: 'm' }] } } }))
  assert.equal(store.savedKey('cmd'), '')
  assert.equal(store.savedKey('../secret'), '')
})

test('non-credential edits preserve a Pi credential command without resolving it', t => {
  const root = directory(t)
  const store = new ProviderStore(root)
  const credentialCommand = '!printf dummy-test-credential'
  writeFileSync(store.file, JSON.stringify({ providers: { cmd: {
    name: 'Command credential',
    api: 'openai-completions',
    baseUrl: 'https://example.com/v1',
    apiKey: credentialCommand,
    models: [{ id: 'm', contextWindow: 64000 }]
  } } }))
  const current = store.list().find(provider => provider.id === 'cmd')!
  assert.equal(current.external, false, 'command credentials must not lock the whole provider editor')
  assert.equal(current.apiKey, undefined)

  const edit = (baseUrl: string, apiKey?: string) => store.save({
    id: 'cmd',
    revision: store.list().find(provider => provider.id === 'cmd')!.revision,
    name: 'Command credential',
    api: current.api,
    baseUrl,
    apiKey,
    models: [{ id: 'm', contextWindow: 32000 }],
    selectedModel: 'm'
  })
  // A new path on the same origin is an ordinary edit, so the command is kept.
  edit('https://example.com/v2')
  let saved = JSON.parse(readFileSync(store.file, 'utf8')).providers.cmd
  assert.equal(saved.apiKey, credentialCommand)
  assert.equal(saved.baseUrl, 'https://example.com/v2')
  assert.equal(saved.models[0].contextWindow, 32000)
  // A new origin must not carry the command (or the secret it produces) along.
  assert.throws(() => edit('https://new-endpoint.example/v1'), /Re-enter the API key after changing the base URL origin/)
  saved = JSON.parse(readFileSync(store.file, 'utf8')).providers.cmd
  assert.equal(saved.baseUrl, 'https://example.com/v2')
  assert.equal(saved.apiKey, credentialCommand)
  assert.equal(store.savedKey('cmd'), '', 'the editor never resolves or displays the command output')
})

test('changing a saved provider’s base URL origin requires re-entering its key', t => {
  const root = directory(t)
  const store = new ProviderStore(root)
  const saved = store.save(input())
  const elsewhere = 'https://elsewhere.example/v1'
  assert.throws(() => store.save({
    ...input(), id: saved.id, revision: saved.revision, baseUrl: elsewhere, apiKey: undefined
  }), /Re-enter the API key after changing the base URL origin/)
  // A refused save writes nothing and never moves the stored key to the new host.
  const unchanged = JSON.parse(readFileSync(store.file, 'utf8')).providers[saved.id]
  assert.equal(unchanged.baseUrl, 'https://example.com/v1')
  assert.equal(unchanged.apiKey, 'test-private-key')
  // A whitespace-only field is an empty one: the old key would still be reused.
  assert.throws(() => store.save({
    ...input(), id: saved.id, revision: saved.revision, baseUrl: elsewhere, apiKey: '   '
  }), /Re-enter the API key after changing the base URL origin/)
  // Moving down a path of the same origin keeps the saved key.
  const moved = store.save({
    ...input(), id: saved.id, revision: saved.revision, baseUrl: 'https://example.com/v2', apiKey: undefined
  })
  assert.equal(moved.baseUrl, 'https://example.com/v2')
  assert.equal(store.savedKey(saved.id), 'test-private-key')
  // A newly typed key is the one door through a new origin.
  const changed = store.save({
    ...input(), id: saved.id, revision: moved.revision, baseUrl: elsewhere, apiKey: 'another-private-key'
  })
  assert.equal(changed.baseUrl, elsewhere)
  assert.equal(store.savedKey(saved.id), 'another-private-key')
})

test('an API key kept only in auth.json is guarded across base URL origins too', t => {
  const root = directory(t)
  const store = new ProviderStore(root)
  writeFileSync(store.file, JSON.stringify({ providers: { saved: {
    name: 'Saved', api: 'openai-completions', baseUrl: 'https://example.com/v1', models: [{ id: 'm' }]
  } } }))
  writeFileSync(path.join(root, 'auth.json'), JSON.stringify({ saved: { type: 'api_key', key: 'auth-private-key' } }))
  const current = store.list().find(provider => provider.id === 'saved')!
  assert.throws(() => store.save({
    id: 'saved', revision: current.revision, name: 'Saved', api: current.api,
    baseUrl: 'https://elsewhere.example/v1', apiKey: undefined,
    models: [{ id: 'm' }], selectedModel: 'm'
  }), /Re-enter the API key after changing the base URL origin/)
  assert.equal(JSON.parse(readFileSync(store.file, 'utf8')).providers.saved.baseUrl, 'https://example.com/v1')
  assert.equal(store.savedKey('saved'), 'auth-private-key')
})

test('literal API keys are escaped for Pi without evaluating commands or environment interpolation', t => {
  const store = new ProviderStore(directory(t))
  const key = '!not-a-command$LITERAL'
  const saved = store.save({ ...input(), apiKey: key })
  assert.equal(store.key({ id: saved.id, api: saved.api, baseUrl: saved.baseUrl }), key)
  assert.equal(JSON.parse(readFileSync(store.file, 'utf8')).providers[saved.id].apiKey, '$!not-a-command$$LITERAL')
})

test('malformed existing configuration is reported without overwriting it', t => {
  const store = new ProviderStore(directory(t))
  writeFileSync(store.file, '{ invalid test-private-key json')
  assert.throws(() => store.save(input()), error => error instanceof Error && !error.message.includes('test-private-key'))
  assert.equal(readFileSync(store.file, 'utf8'), '{ invalid test-private-key json')
  writeFileSync(store.file, '{"providers": ["invalid"]}')
  assert.throws(() => store.save(input()), /must be an object/)
  assert.equal(readFileSync(store.file, 'utf8'), '{"providers": ["invalid"]}')
})

test('base-URL-only overrides remain managed by Pi instead of becoming empty custom providers', t => {
  const store = new ProviderStore(directory(t))
  writeFileSync(store.file, JSON.stringify({ providers: { anthropic: { baseUrl: 'https://proxy.example.com' } } }))
  const provider = store.list()[0]
  assert.equal(provider.external, true)
  assert.equal(provider.id, 'anthropic')
})

test('explicit connection changes replace old model endpoints and the effective stored API key', t => {
  const root = directory(t)
  const store = new ProviderStore(root)
  const saved = store.save(input())
  const document = JSON.parse(readFileSync(store.file, 'utf8'))
  document.providers[saved.id].models[0].api = 'openai-completions'
  document.providers[saved.id].models[0].baseUrl = 'https://old-model-endpoint/v1'
  writeFileSync(store.file, JSON.stringify(document))
  writeFileSync(path.join(root, 'auth.json'), JSON.stringify({ [saved.id]: { type: 'api_key', key: 'old-key' }, untouched: { type: 'api_key', key: 'leave-alone' } }))
  const current = store.list()[0]
  store.save({ ...input(), id: saved.id, revision: current.revision, api: 'openai-responses', baseUrl: 'https://new-endpoint/v1', apiKey: 'new-key' })
  const updated = JSON.parse(readFileSync(store.file, 'utf8')).providers[saved.id]
  assert.equal(updated.api, 'openai-responses')
  assert.equal(updated.models[0].api, undefined)
  assert.equal(updated.models[0].baseUrl, undefined)
  assert.equal(store.key({ id: saved.id, api: 'openai-responses', baseUrl: updated.baseUrl }), 'new-key')
  assert.equal(JSON.parse(readFileSync(path.join(root, 'auth.json'), 'utf8')).untouched.key, 'leave-alone')
})

for (const blocked of ['models.desktop.json', 'auth.json']) {
  test(`a failed provider write to ${blocked} restores the previous configuration`, t => {
    const root = directory(t)
    const store = new ProviderStore(root)
    const saved = store.save(input())
    const authFile = path.join(root, 'auth.json')
    writeFileSync(authFile, JSON.stringify({
      [saved.id]: { type: 'api_key', key: 'original-test-key' },
      other: { type: 'api_key', key: 'other-test-key' }
    }))
    const files = [store.file, path.join(root, 'models.desktop.json'), authFile]
    const snapshots = files.map(file => readFileSync(file, 'utf8'))
    const next = {
      ...input(), id: saved.id, revision: saved.revision,
      baseUrl: 'https://other-endpoint.example/v1', apiKey: 'replacement-test-key'
    }
    const rename = fs.renameSync
    const write = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === path.join(root, blocked)) throw new Error('Simulated file write failure')
      rename(from, to)
    })
    syncBuiltinESMExports()
    try {
      assert.throws(() => store.save(next), /Simulated file write failure/)
    } finally {
      write.mock.restore()
      syncBuiltinESMExports()
    }
    assert.deepEqual(files.map(file => readFileSync(file, 'utf8')), snapshots)

    assert.equal(store.save(next).baseUrl, next.baseUrl)
    assert.equal(store.savedKey(saved.id), next.apiKey)
  })
}

test('a failed settings write rolls back provider changes within the same mutation', t => {
  const root = directory(t)
  const store = new ProviderStore(root)
  const saved = store.save(input())
  const authFile = path.join(root, 'auth.json')
  writeFileSync(authFile, JSON.stringify({ [saved.id]: { type: 'api_key', key: 'original-test-key' } }))
  const files = [store.file, path.join(root, 'models.desktop.json'), authFile]
  const snapshots = files.map(file => readFileSync(file, 'utf8'))
  const edit = () => store.save({
    ...input(), id: saved.id, revision: saved.revision, apiKey: 'replacement-test-key'
  })
  for (const mutate of [edit, () => store.remove(saved.id)]) {
    assert.throws(() => store.withMutation(() => {
      mutate()
      throw new Error('Could not save the selected model')
    }), /Could not save the selected model/)
    assert.deepEqual(files.map(file => readFileSync(file, 'utf8')), snapshots)
  }
})

test('a failed first save leaves no provider definitions to duplicate on retry', t => {
  const root = directory(t)
  const store = new ProviderStore(root)
  assert.throws(() => store.withMutation(() => {
    store.save(input())
    throw new Error('Could not save the selected model')
  }), /Could not save the selected model/)
  assert.equal(existsSync(store.file), false)
  assert.equal(existsSync(path.join(root, 'models.desktop.json')), false)
  assert.equal(store.list().length, 0)
  store.save(input())
  assert.equal(store.list().length, 1)
})

test('removing a provider drops its models.json entry and api key, and leaves other credentials', t => {
  const root = directory(t)
  const store = new ProviderStore(root)
  const saved = store.save(input())
  writeFileSync(path.join(root, 'auth.json'), JSON.stringify({
    [saved.id]: { type: 'api_key', key: 'secret-key' },
    oauth: { type: 'oauth', access: 'keep-access' }
  }))
  store.remove(saved.id)
  const document = JSON.parse(readFileSync(store.file, 'utf8'))
  assert.equal(document.providers[saved.id], undefined)
  const auth = JSON.parse(readFileSync(path.join(root, 'auth.json'), 'utf8'))
  assert.equal(auth[saved.id], undefined)
  assert.equal(auth.oauth.access, 'keep-access')
  assert.throws(() => store.remove(saved.id), /managed by Pi/)
  const desktop = JSON.parse(readFileSync(path.join(root, 'models.desktop.json'), 'utf8'))
  assert.equal(desktop.providers[saved.id], undefined)
})

test('disabled models stay out of the picker and come back with their extra fields', t => {
  const root = directory(t)
  const store = new ProviderStore(root)
  const saved = store.save({ ...input(), models: [
    { id: 'keep', contextWindow: 1000 },
    { id: 'park', contextWindow: 2000, maxTokens: 50 }
  ], selectedModel: 'keep' })
  const document = JSON.parse(readFileSync(store.file, 'utf8'))
  const parked = document.providers[saved.id].models.find((model: { id: string }) => model.id === 'park')
  parked.compat = { supportsStore: false }
  writeFileSync(store.file, JSON.stringify(document))
  const current = store.list().find(provider => provider.id === saved.id)!
  assert.equal(current.models.find(model => model.id === 'park')?.enabled, true)
  const snapshot = readFileSync(store.file, 'utf8')
  assert.throws(() => store.save({ ...input(), id: saved.id, revision: current.revision, apiKey: undefined,
    models: [{ id: 'keep', enabled: true }, { id: 'park', enabled: false }], selectedModel: 'park' }), /not enabled/)
  assert.equal(readFileSync(store.file, 'utf8'), snapshot)
  store.save({ ...input(), id: saved.id, revision: current.revision, apiKey: undefined,
    models: [
      { id: 'keep', contextWindow: 1000, enabled: true },
      { id: 'park', contextWindow: 2000, maxTokens: 50, enabled: false }
    ], selectedModel: 'keep' })
  const after = JSON.parse(readFileSync(store.file, 'utf8')).providers[saved.id]
  assert.deepEqual(after.models.map((model: { id: string }) => model.id), ['keep'])
  assert.equal(after.models[0].enabled, undefined)
  const desktop = JSON.parse(readFileSync(path.join(root, 'models.desktop.json'), 'utf8'))
  const stored = desktop.providers[saved.id].models.find((model: { id: string }) => model.id === 'park')
  assert.equal(stored.enabled, false)
  assert.deepEqual(stored.compat, { supportsStore: false })
  const reloaded = store.list().find(provider => provider.id === saved.id)!
  assert.deepEqual(reloaded.models.map(model => model.id), ['keep', 'park'])
  assert.equal(reloaded.models[1].enabled, false)
  assert.equal(reloaded.models[1].contextWindow, 2000)
  store.save({ ...input(), id: saved.id, revision: reloaded.revision, apiKey: undefined,
    models: reloaded.models.map(model => ({ ...model, enabled: true })), selectedModel: 'keep' })
  const restored = JSON.parse(readFileSync(store.file, 'utf8')).providers[saved.id]
  assert.deepEqual(restored.models.find((model: { id: string }) => model.id === 'park').compat, { supportsStore: false })
})

test('a provider saved before model switches still lists every model as enabled', t => {
  const root = directory(t)
  const store = new ProviderStore(root)
  store.save(input())
  const desktop = path.join(root, 'models.desktop.json')
  writeFileSync(desktop, '{}')
  const model = store.list()[0].models[0]
  assert.equal(model.id, 'custom')
  assert.equal(model.enabled, true)
})

test('tool support and output modalities stay out of the Pi model file and come back from the desktop list', t => {
  const root = directory(t)
  const store = new ProviderStore(root)
  const saved = store.save({ ...input(), models: [{ id: 'custom', contextWindow: 64000, maxTokens: 4096,
    reasoning: true, tools: true, output: ['text', 'image'] }], selectedModel: 'custom' })
  const model = store.list().find(provider => provider.id === saved.id)!.models[0]
  assert.equal(model.tools, true)
  assert.deepEqual(model.output, ['text', 'image'])
  assert.equal(model.reasoning, true)
  const pi = JSON.parse(readFileSync(store.file, 'utf8')).providers[saved.id].models[0]
  assert.equal(pi.tools, undefined)
  assert.equal(pi.output, undefined)
  assert.equal(pi.maxTokens, 4096)
  assert.equal(pi.reasoning, true)
  const desktop = JSON.parse(readFileSync(path.join(root, 'models.desktop.json'), 'utf8')).providers[saved.id].models[0]
  assert.equal(desktop.tools, true)
  assert.deepEqual(desktop.output, ['text', 'image'])
})

test('fetching merges upstream configuration without dropping manual edits or disabled models', () => {
  const existing = [
    { id: 'kept', enabled: false, contextWindow: 1000, sources: { contextWindow: 'manual' as const } },
    { id: 'note', name: 'Mine' },
    { id: '', name: 'draft' }
  ]
  const merged = mergeFetchedModels(existing, [
    { id: 'kept', contextWindow: 99999, maxTokens: 10, sources: { contextWindow: 'upstream', maxTokens: 'upstream' } },
    { id: 'new', name: 'New', contextWindow: 32000 }
  ])
  assert.deepEqual(merged.map(model => model.id), ['kept', 'new', 'note', ''])
  assert.equal(merged[0].enabled, false)
  assert.equal(merged[0].contextWindow, 1000)
  assert.equal(merged[0].maxTokens, 10)
  assert.equal(merged[0].sources?.contextWindow, 'manual')
  assert.equal(merged[0].sources?.maxTokens, 'upstream')
  assert.equal(merged[1].enabled, true)
  assert.equal(merged[1].contextWindow, 32000)
  assert.equal(merged[2].name, 'Mine')
  assert.equal(merged[3].name, 'draft')
  const kept = mergeFetchedModels(
    [{ id: 'kept', output: ['text'], sources: { output: 'manual' } }],
    [{ id: 'kept', tools: true, output: ['text', 'image'], maxTokens: 65536, reasoning: true }]
  )
  assert.deepEqual(kept[0].output, ['text'])
  assert.equal(kept[0].sources?.output, 'manual')
  assert.equal(kept[0].tools, true)
  assert.equal(kept[0].maxTokens, 65536)
  assert.equal(kept[0].reasoning, true)
  const keptVision = mergeFetchedModels(
    [{ id: 'deepseek-flash', maxTokens: 384000, input: ['text', 'image'], sources: { maxTokens: 'saved', input: 'saved' } }],
    [{ id: 'deepseek-flash', input: ['text'], reasoning: true }]
  )
  assert.equal(keptVision[0].maxTokens, 384000, 'an omitted output cap must not erase the saved one')
  assert.deepEqual(keptVision[0].input, ['text', 'image'])
  assert.equal(keptVision[0].reasoning, true)
  const keptCap = mergeFetchedModels(
    [{ id: 'deepseek-flash', maxTokens: 384000, sources: { maxTokens: 'saved' } }],
    [{ id: 'deepseek-flash', maxTokens: 65536 }]
  )
  assert.equal(keptCap[0].maxTokens, 384000, 'a smaller upstream cap must not shrink a saved output length')
})

/**
 * Ports Undici refuses to fetch ("bad port"), so a loopback server on one of
 * them fails before a request is sent.
 *
 * `listen(0)` normally avoids them because the OS hands out a high ephemeral
 * port, but a machine whose dynamic port range starts lower (Windows lets it be
 * configured) can be given, say, 6000 — and then this suite fails with
 * "fetch failed: bad port", which reads like a bug in the code under test.
 */
const UNDICI_BLOCKED_PORTS = new Set([5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080])

async function server(t: { after: (cleanup: () => Promise<void>) => void }, handler: (request: IncomingMessage, response: ServerResponse, body: Record<string, unknown>) => void) {
  const instance = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    response.setHeader('content-type', 'application/json')
    handler(request, response, text ? JSON.parse(text) : {})
  })
  let port = 0
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise<void>(resolve => instance.listen(0, '127.0.0.1', resolve))
    port = (instance.address() as { port: number }).port
    if (!UNDICI_BLOCKED_PORTS.has(port)) break
    await new Promise<void>(resolve => instance.close(() => resolve()))
    port = 0
  }
  assert.ok(port > 0, 'could not bind a loopback port that fetch accepts')
  t.after(() => new Promise<void>(resolve => { instance.closeAllConnections(); instance.close(() => resolve()) }))
  return `http://127.0.0.1:${port}`
}

test('real HTTP discovery follows pagination, sends authentication and keeps supplied parameters', async t => {
  const base = await server(t, (request, response) => {
    assert.equal(request.headers.authorization, 'Bearer private-test-key')
    const second = request.url?.includes('after_id=first')
    response.end(JSON.stringify({ data: [{ id: second ? 'second' : 'first', context_length: second ? 32000 : 64000 }],
      has_more: !second, last_id: second ? 'second' : 'first' }))
  })
  const models = await fetchProviderModels({ api: 'openai-completions', baseUrl: `${base}/v1` }, 'private-test-key')
  assert.deepEqual(models.map(model => model.id), ['first', 'second'])
  assert.equal(models[1].contextWindow, 32000)
})

test('provider discovery checks the model count before spreading a large page', async t => {
  const base = await server(t, (_request, response) => {
    response.end(JSON.stringify({ data: Array.from({ length: 150_000 }, (_, index) => ({ id: `model-${index}` })) }))
  })

  await assert.rejects(
    fetchProviderModels({ api: 'openai-completions', baseUrl: `${base}/v1` }, 'key'),
    /model list exceeds 10,000 entries/
  )
})

test('provider discovery stops a chunked response above the per-response byte limit', async t => {
  const base = await server(t, (_request, response) => {
    response.setHeader('transfer-encoding', 'chunked')
    response.write(Buffer.alloc(MAX_PROVIDER_RESPONSE_BYTES, 0x78))
    response.end(Buffer.from('x'))
  })

  await assert.rejects(
    fetchProviderModels({ api: 'openai-completions', baseUrl: `${base}/v1` }, 'key'),
    /8 MB limit/
  )
})

test('provider discovery bounds the total bytes read across paginated responses', async t => {
  let requests = 0
  const page = (id: string) => {
    const value = { data: [{ id }], has_more: true, last_id: id, padding: '' }
    const paddingBytes = MAX_PROVIDER_RESPONSE_BYTES - Buffer.byteLength(JSON.stringify(value))
    return JSON.stringify({ ...value, padding: 'x'.repeat(paddingBytes) })
  }
  const base = await server(t, (request, response) => {
    requests += 1
    response.end(page(request.url?.includes('after_id=first') ? 'second' : 'first'))
  })

  await assert.rejects(
    fetchProviderModels({ api: 'openai-completions', baseUrl: `${base}/v1` }, 'key'),
    /16 MB limit/
  )
  assert.equal(MAX_PROVIDER_CATALOG_BYTES, MAX_PROVIDER_RESPONSE_BYTES * 2)
  assert.equal(requests, 2, 'the exhausted budget must reject before requesting another page')
})

test('connectivity probes validate all four actual inference protocols', async t => {
  const seen: string[] = []
  const base = await server(t, (request, response, body) => {
    seen.push(request.url!)
    if (body.model) assert.equal(body.model, 'test-model')
    if (request.url === '/v1/chat/completions') {
      assert.equal(request.headers.authorization, 'Bearer key')
      response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
    } else if (request.url === '/v1/responses') {
      assert.equal(body.max_output_tokens, 16)
      response.end(JSON.stringify({ status: 'completed', output: [{ type: 'message' }] }))
    } else if (request.url === '/v1/messages') {
      assert.equal(request.headers['x-api-key'], 'key')
      assert.equal(request.headers['anthropic-version'], '2023-06-01')
      response.end(JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: 'OK' }] }))
    } else {
      assert.equal(request.headers['x-goog-api-key'], 'key')
      response.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] }))
    }
  })
  for (const api of ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'] as ProviderApi[]) {
    const result = await probeProvider({ api, baseUrl: `${base}${api.startsWith('openai') ? '/v1' : ''}` }, 'key', 'test-model')
    assert.equal(result.ok, true, `${api}: ${result.error}`)
    assert.equal(result.stage, 'inference')
  }
  assert.equal(seen.length, 4)
})

test('Gemini pagination and OpenAI token-field fallback follow upstream responses', async t => {
  let posts = 0
  const base = await server(t, (request, response, body) => {
    if (request.method === 'GET') {
      const second = request.url?.includes('pageToken=next')
      response.end(JSON.stringify({ models: [{ name: `models/${second ? 'second' : 'first'}`, inputTokenLimit: 1000,
        supportedGenerationMethods: ['generateContent'] }], ...(second ? {} : { nextPageToken: 'next' }) }))
    } else if (posts++ === 0) {
      assert.equal(body.max_tokens, 16)
      response.statusCode = 400
      response.end(JSON.stringify({ error: { message: 'max_tokens unsupported; use max_completion_tokens' } }))
    } else {
      assert.equal(body.max_completion_tokens, 16)
      assert.equal(body.max_tokens, undefined)
      response.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }))
    }
  })
  const models = await fetchProviderModels({ api: 'google-generative-ai', baseUrl: base }, 'key')
  assert.deepEqual(models.map(model => model.id), ['first', 'second'])
  assert.equal((await probeProvider({ api: 'openai-completions', baseUrl: base }, 'key', 'model')).ok, true)
  assert.equal(posts, 2)
})

test('401 failures redact secrets and HTTP 200 HTML or unrelated JSON never count as connectivity', async t => {
  const base = await server(t, (request, response) => {
    if (request.url?.startsWith('/unauthorized')) {
      response.statusCode = 401
      response.end(JSON.stringify({ error: { message: 'bad private-secret-key' } }))
    } else if (request.url?.startsWith('/html')) response.end('<html>Login</html>')
    else response.end(JSON.stringify({ success: true }))
  })
  for (const prefix of ['unauthorized', 'html', 'unrelated']) {
    const result = await probeProvider({ api: 'openai-completions', baseUrl: `${base}/${prefix}` }, 'private-secret-key', 'model')
    assert.equal(result.ok, false)
    assert.equal(result.error?.includes('private-secret-key'), false)
  }
})

test('only an unambiguous Pi docs relocation keeps the previous system prefix', () => {
  const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>()
  const source = providerControlsExtension().replace('export default function', 'return function')
  const install = new Function('process', source)({ argv: ['node', 'cli'], env: { PI_DESKTOP_BUNDLED_CLI: 'cli' } })
  install({ on: hooks.set.bind(hooks), registerCommand() {} })
  const send = hooks.get('before_provider_request')!
  const model = { provider: 'magpie', api: 'openai-completions', id: 'marvis/deepseek-v4.1-flash-external' }
  const docs = (root: string) => [
    '<docs>', 'Pi documentation (read only when needed):',
    '- Main documentation: ' + root + '\\README.md', '- Additional docs: ' + root + '\\docs',
    '- Examples: ' + root + '\\examples (extensions, custom tools, SDK)', '</docs>'
  ].join('\n')
  const old = docs('C:\\SDK-old')
  const current = docs('C:\\SDK-new')
  const system = (section: string) => ({ role: 'system', content: 'Instructions\n\n' + section })
  const user = { role: 'user', content: 'Start' }
  const answer = { role: 'assistant', content: 'Answer' }
  const question = { role: 'user', content: [{ type: 'text', text: 'Continue' }] }
  const messages = [system(current), user, answer, question]
  const payload = { model: model.id, messages, tools: [{ name: 'read' }] }
  const initial = { role: 'system', sections: { docs: old } }
  const prev = { ...answer, ...model, model: model.id, stopReason: 'stop', content: [{ type: 'text', text: 'Answer' }] }
  const update = { role: 'system', sections: { docs: current }, content: '' }
  const branch = (delta: unknown = update, prior: unknown = prev) =>
    [initial, user, prior, delta, { role: 'user', content: 'Continue' }].map(message => ({ type: 'message', message }))
  function apply(entries: unknown[] = branch(), wire = messages, selection: unknown = model) {
    return send({ payload: { ...payload, messages: wire } }, { model: selection, sessionManager: { getBranch: () => entries } })
  }
  const moved = { role: 'system', content: 'Updated system prompt section "docs":\n\n' + current }
  assert.deepEqual(apply(), { ...payload, messages: [system(old), user, answer, moved, question] })
  assert.deepEqual(messages, [system(current), user, answer, question])
  const second = { ...answer, content: 'Second answer' }
  const follow = { role: 'user', content: 'Next question' }
  const back = { ...moved, content: 'Updated system prompt section "docs":\n\n' + old }
  const roundTrip = [...branch(), ...[{ ...prev, content: second.content }, initial, follow]
    .map(message => ({ type: 'message', message }))]
  const wire = [system(old), user, answer, question, second, follow]
  assert.deepEqual(apply(roundTrip, wire), { ...payload,
    messages: [system(old), user, answer, moved, question, second, back, follow] })
  // A docs delta can land before its question is recorded. The incremental
  // reader must complete that pair on the next append and recheck every wire.
  const chain = roundTrip.map((entry, i) => ({ ...entry, id: String(i), parentId: i ? String(i - 1) : null }))
  let length = 3
  let scans = 0
  const sessionManager = {
    getBranch() { scans++; return chain.slice(0, length) },
    getLeafEntry: () => chain[length - 1],
    getEntry: (id: string) => chain[Number(id)]
  }
  const incremental = (list = messages) => send({ payload: { ...payload, messages: list } }, { model, sessionManager })
  assert.equal(incremental(), undefined)
  length = 4
  assert.equal(incremental(), undefined)
  length = 5
  assert.deepEqual(incremental(), { ...payload, messages: [system(old), user, answer, moved, question] })
  length = chain.length
  assert.deepEqual(incremental(wire), { ...payload,
    messages: [system(old), user, answer, moved, question, second, back, follow] })
  assert.equal(incremental([...wire, answer, question]), undefined)
  assert.equal(scans, 1)
  assert.equal(apply(branch(), [system(old), user, answer, question]), undefined)
  assert.ok(incremental(wire))
  length = 3
  assert.equal(incremental(), undefined)
  assert.equal(scans, 3, 'switching managers and rewinding each rebuild once')
  assert.equal(apply(roundTrip, [system(old), user, second, follow, answer, question]), undefined)
  assert.equal(apply(roundTrip, [system(old), user, second, follow]), undefined)
  assert.equal(apply(roundTrip, [...wire, answer, question]), undefined)
  assert.equal(apply([...roundTrip, { type: 'branch_summary' }], wire), undefined)
  assert.equal(apply([...roundTrip.slice(0, -3), { type: 'compaction' }, ...roundTrip.slice(-3)], wire), undefined)
  const rules = { type: 'message', message: { role: 'system', sections: { rules: 'Updated' } } }
  const reset = [...roundTrip.slice(0, -3), rules, ...roundTrip.slice(-3)]
  assert.deepEqual(apply(reset, wire), { ...payload, messages: [...messages, second, back, follow] })
  // Older system updates in long-lived sessions are already in the cached head.
  const previous = docs('C:\\SDK-previous')
  const older = branch()
  older.splice(1, 0,
    { type: 'message', message: { role: 'system', sections: { docs: previous, project: 'Current project' } } },
    { type: 'message', message: { role: 'system', sections: { rules: 'Current rules' } } })
  const active = (section: string) => ({ role: 'system', content: 'Current project\nCurrent rules\n\n' + section })
  assert.deepEqual(apply(older, [active(current), user, answer, question]),
    { ...payload, messages: [active(previous), user, answer, moved, question] })
  assert.equal(apply([...older, { type: 'message', message: { role: 'system', sections: { rules: 'Changed' } } },
    { type: 'message', message: user }]), undefined)
  assert.equal(apply(branch(), [system(old), user, answer, question]), undefined)
  assert.equal(apply(branch(), [...messages, answer, question]), undefined)
  assert.equal(apply(branch(), [system(current), user, answer, user]), undefined)
  assert.equal(apply([...branch(), { type: 'compaction' }]), undefined)
  assert.equal(apply(branch({ ...update, sections: { docs: current, project: 'new rules' } })), undefined)
  assert.equal(apply(branch({ ...update, toolsAdded: ['edit'] })), undefined)
  const edited = current.replace('needed', 'requested')
  assert.equal(apply(branch({ ...update, sections: { docs: edited } }), [system(edited), user, answer, question]), undefined)
  assert.equal(apply(branch(update, { ...prev, model: 'other' })), undefined)
  assert.equal(apply(branch(), messages, { ...model, provider: 'other' }), undefined)
  assert.equal(apply(branch(), messages, { ...model, compat: { supportsMidConvoSystemMessages: true } }), undefined)
  assert.equal(send({ payload }, { model }), undefined)
})

test('only the active bundled API is warmed, once, with no provider calls', async () => {
  const cli = path.resolve('test bundle', 'cli.js')
  const folder = path.join(path.dirname(cli), 'chunks')
  const imported: string[] = []
  const entries = [
    'openai-completions-ABC12345.js', 'openai-codex-responses-XYZ12345.js',
    'openai-responses-ABC12345.js', 'openai-responses-DEF12345.js',
    'openai-completions-local.js', 'google-generative-ai-XYZ12345.js', 'other-ABC12345.js'
  ]
  const load = async (name: string) => {
    if (name === 'node:path') return path
    if (name === 'node:url') return { pathToFileURL }
    if (name === 'node:fs/promises') return {
      readdir: async (dir: string) => {
        assert.equal(dir, folder)
        return entries.map(name => ({ name, isFile: () => !name.startsWith('google-') }))
      }
    }
    imported.push(name)
    if (name.includes('codex')) throw new Error('optional module unavailable')
  }
  const timers = new Set<() => void>()
  const flush = async () => {
    for (const fire of timers) fire()
    timers.clear()
    await new Promise(resolve => setImmediate(resolve))
  }
  function register(entry: string) {
    const hooks = new Map<string, (event: unknown, ctx?: unknown) => unknown>()
    const source = providerControlsExtension().replace('export default function', 'return function')
      .replaceAll('import(', 'load(')
    const install = new Function('process', 'load', 'setTimeout', 'clearTimeout', source)({
      argv: ['node', entry], env: { PI_DESKTOP_BUNDLED_CLI: cli }
    }, load, (fire: () => void) => {
      timers.add(fire)
      return Object.assign(fire, { unref() {} })
    }, (fire: () => void) => timers.delete(fire))
    install({ on: hooks.set.bind(hooks), registerCommand() {} })
    return hooks
  }
  assert.equal(register('custom.js').size, 0)
  const hooks = register(cli)
  const start = hooks.get('session_start')!
  const select = hooks.get('model_select')!
  for (const stop of ['before_agent_start', 'session_shutdown']) {
    start({}, { model: { api: 'openai-completions' } })
    hooks.get(stop)!({})
    await flush()
    assert.equal(imported.length, 0)
  }
  assert.equal(start({}, { model: { api: 'openai-completions' } }), undefined)
  await flush()
  for (const api of ['openai-completions', 'openai-responses', 'other', '../other', 'google-generative-ai']) {
    select({ model: { api } })
    await flush()
  }
  assert.deepEqual(imported, [pathToFileURL(path.join(folder, entries[0])).href])
  assert.equal(select({ model: { api: 'openai-codex-responses' } }), undefined)
  await flush()
  assert.equal(imported[1], pathToFileURL(path.join(folder, entries[1])).href)
})

test('the provider reload command is idle-only and refreshes Pi without starting inference', async () => {
  type Context = { isIdle: () => boolean; modelRegistry: { refresh: (options: { allowNetwork: boolean }) => Promise<void>; getError: () => string | undefined } }
  let handler: (_args: string, ctx: Context) => Promise<void>
  const install = new Function(providerControlsExtension().replace('export default function', 'return function'))() as (api: { registerCommand: (name: string, command: { handler: typeof handler }) => void }) => void
  install({ registerCommand: (_name, command) => { handler = command.handler } })
  let refreshes = 0
  const ctx: Context = { isIdle: () => false, modelRegistry: { refresh: async options => { assert.equal(options.allowNetwork, false); refreshes++ }, getError: () => undefined } }
  await assert.rejects(() => handler('', ctx), /working/)
  assert.equal(refreshes, 0)
  ctx.isIdle = () => true
  await handler!('', ctx)
  assert.equal(refreshes, 1)
})

test('saved providers still identify a model when Pi has not reported one', () => {
  const models = modelsFromProfiles([{
    id: 'sensetime', name: 'sensetime', api: 'openai-completions', baseUrl: 'https://example.com/v1', hasApiKey: true,
    models: [
      { id: 'deepseek-flash', name: 'deepseek-flash', reasoning: true, input: ['text'], enabled: true },
      { id: 'parked', enabled: false }
    ]
  }])
  assert.deepEqual(models.map(model => model.provider + '/' + model.id), ['sensetime/deepseek-flash'])
  const saved = resolveSavedModel('sensetime/deepseek-flash', undefined, models)
  assert.equal(saved?.provider, 'sensetime')
  assert.equal(saved?.id, 'deepseek-flash')
  const pending = resolveSavedModel('sensetime/not-listed-yet', 'sensetime', [])
  assert.equal(pending?.provider, 'sensetime')
  assert.equal(pending?.id, 'not-listed-yet')
  assert.equal(resolveSavedModel(undefined, undefined, models), undefined)
})

test('model selection keeps the saved order inside a provider and Pi’s metadata and identity', () => {
  const catalog = modelsFromProfiles([{
    id: 'added', name: 'Added', api: 'openai-completions', baseUrl: 'https://example.com/v1', hasApiKey: true,
    models: [{ id: 'shared-model' }, { id: 'new/slash-model' }, { id: 'disabled', enabled: false }]
  }])
  const native = [
    { ...catalog[0], provider: 'native', contextWindow: 128000 },
    { ...catalog[0], contextWindow: 64000 },
    { ...catalog[0], id: 'disabled' },
    { ...catalog[0], id: 'runtime-only' }
  ]
  const models = selectableModels(native, catalog, ['added/disabled'])
  assert.deepEqual(models.map(model => `${model.provider}/${model.id}`), [
    'native/shared-model', 'added/shared-model', 'added/new/slash-model', 'added/runtime-only'
  ], 'the saved catalog is the provider’s own order, so a model Pi’s stale list never heard of lands in it, not after it')
  assert.equal(models[0], native[0])
  assert.equal(models[1], native[1], 'Pi keeps the resolved defaults when saved parameters are incomplete')
  assert.deepEqual(selectableModels([], catalog, ['added/disabled']), catalog)
  assert.deepEqual(selectableModels(native, [], []), native, 'Pi-managed providers need no desktop catalog')
  // A model upstream just gained: Pi already lists it (its own launch-time copy
  // of the catalog), the saved catalog puts it first. The catalog order wins.
  const gained = [
    { ...catalog[0], id: 'older' },
    { ...catalog[0], id: 'gained-model' }
  ]
  const saved = modelsFromProfiles([{
    id: 'added', name: 'Added', api: 'openai-completions', baseUrl: 'https://example.com/v1', hasApiKey: true,
    models: [{ id: 'gained-model' }, { id: 'shared-model' }, { id: 'older' }]
  }])
  assert.deepEqual(selectableModels(gained, saved, []).map(model => model.id), ['gained-model', 'shared-model', 'older'])
})

test('a model the upstream has just gained keeps its own place in the provider list', t => {
  const root = directory(t)
  writeFileSync(path.join(root, 'models.json'), JSON.stringify({
    providers: {
      one: { name: 'One', api: 'openai-completions', baseUrl: 'https://one.example/v1', apiKey: 'k',
        models: [{ id: 'first' }, { id: 'just-added' }, { id: 'last' }] }
    }
  }))
  writeFileSync(path.join(root, 'models.desktop.json'), JSON.stringify({
    providers: {
      // The order this app last saved: the newer row is not in it at all.
      one: { models: [{ id: 'first', tools: true }, { id: 'last', enabled: false }, { id: 'gone', enabled: false }] }
    }
  }))
  const models = new ProviderStore(root).list().find(provider => provider.id === 'one')!.models
  assert.deepEqual(models.map(model => model.id), ['first', 'just-added', 'last', 'gone'],
    'models.json is the provider’s order; only a row the sidecar alone knows is parked at the end')
  assert.equal(models[0].tools, true, 'the sidecar still supplies the capabilities Pi’s schema cannot hold')
  assert.equal(models[1].enabled, true, 'a model upstream added is selectable')
  assert.equal(models[2].enabled, false, 'a sidecar disable stays on the row in its own place')
  assert.equal(models[3].enabled, false)
})

test('ProviderStore.list reads desktop sidecars, auth credentials, and command keys accurately across many providers', t => {
  const root = directory(t)
  writeFileSync(path.join(root, 'models.json'), JSON.stringify({
    providers: {
      alpha: { name: 'Alpha', api: 'openai-completions', baseUrl: 'https://a.example/v1', apiKey: 'key-a', models: [{ id: 'a1' }, { id: 'a2' }] },
      beta: { name: 'Beta', api: 'anthropic-messages', baseUrl: 'https://b.example/v1', apiKey: '!secret-cmd', models: [{ id: 'b1' }] },
      gamma: { name: 'Gamma', api: 'openai-responses', baseUrl: 'https://g.example/v1', models: [{ id: 'g1' }] },
      oauthp: { name: 'OAuthP', api: 'openai-completions', baseUrl: 'https://o.example/v1', models: [{ id: 'o1' }] }
    }
  }))
  writeFileSync(path.join(root, 'auth.json'), JSON.stringify({
    gamma: { type: 'api_key', key: 'auth-key-g' },
    oauthp: { type: 'oauth', access: 'tok' }
  }))
  writeFileSync(path.join(root, 'models.desktop.json'), JSON.stringify({
    providers: {
      alpha: { models: [{ id: 'a1', enabled: false }, { id: 'a2', enabled: true, tools: true }] }
    }
  }))

  const listed = new ProviderStore(root).list()
  const byId = new Map(listed.map(p => [p.id, p]))
  assert.equal(byId.get('alpha')?.apiKey, 'key-a')
  assert.equal(byId.get('alpha')?.models.find(m => m.id === 'a1')?.enabled, false)
  assert.equal(byId.get('alpha')?.models.find(m => m.id === 'a2')?.tools, true)
  assert.equal(byId.get('beta')?.hasApiKey, true)
  assert.equal(byId.get('beta')?.apiKey, undefined, 'credential command keys must never be leaked')
  assert.equal(byId.get('gamma')?.apiKey, 'auth-key-g')
  assert.equal(byId.get('oauthp')?.external, true)
  assert.equal(byId.get('oauthp')?.apiKey, undefined)
})

test('provider presets read Pi’s catalog once per endpoint and API format', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-provider-presets-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = path.join(root, 'data')
  fs.mkdirSync(data, { recursive: true })
  writeFileSync(path.join(root, 'deepseek.js'), [
    'export function deepseekProvider() {',
    '  return createProvider({',
    '    id: "deepseek",',
    '    name: "DeepSeek",',
    '    baseUrl: "https://api.deepseek.com",',
    '    api: openAICompletionsApi(),',
    '  })',
    '}'
  ].join('\n'))
  writeFileSync(path.join(data, 'deepseek.json'), JSON.stringify({
    'openai-completions': {
      first: { id: 'first', provider: 'deepseek', api: 'openai-completions', baseUrl: 'https://api.deepseek.com/' },
      second: { id: 'second', provider: 'deepseek', api: 'openai-completions', baseUrl: 'https://api.deepseek.com' }
    },
    'bedrock-converse-stream': {
      bedrock: { id: 'bedrock', provider: 'amazon-bedrock', api: 'bedrock-converse-stream', baseUrl: 'https://bedrock.example.com' }
    }
  }))
  writeFileSync(path.join(data, 'cloudflare-ai-gateway.json'), JSON.stringify({
    'openai-completions': {
      gateway: { id: 'gateway', provider: 'cloudflare-ai-gateway', api: 'openai-completions',
        baseUrl: 'https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/compat' }
    }
  }))
  writeFileSync(path.join(data, 'acme.json'), JSON.stringify({
    'anthropic-messages': {
      claude: { id: 'claude', provider: 'acme-gateway', baseUrl: 'https://api.acme.test/v1' }
    }
  }))

  const presets = await loadProviderPresets(data)
  assert.deepEqual(presets.map(preset => [preset.name, preset.api, preset.baseUrl]), [
    ['Acme Gateway', 'anthropic-messages', 'https://api.acme.test/v1'],
    ['DeepSeek', 'openai-completions', 'https://api.deepseek.com']
  ], 'unsupported formats and account-templated addresses are not presets, and the name comes from Pi’s provider module')
  assert.equal(await loadProviderPresets(data), presets, 'the catalog is read once per directory')

  const deepseek = presets[1]
  assert.deepEqual((await loadPresetModels(data, deepseek)).map(model => model.id).sort(), ['first', 'second'],
    'a preset carries the models Pi lists for that endpoint, so only the key is left to type')
  assert.deepEqual(await loadPresetModels(data, { ...deepseek, baseUrl: 'https://elsewhere.test/v1' }), [],
    'the renderer cannot ask for a model list the catalog does not name')
})

test('a missing Pi catalog answers no presets instead of failing the editor', async () => {
  assert.deepEqual(await loadProviderPresets(path.join(tmpdir(), 'pi-presets-that-do-not-exist')), [])
})
