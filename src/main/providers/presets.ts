import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { PROVIDER_APIS, type ProviderApi, type ProviderModel, type ProviderPreset } from '@shared/providers'
import { parseModel } from './metadata'

interface ProviderCatalog {
  presets: ProviderPreset[]
  /** What each endpoint serves, keyed by the preset's own identity. */
  models: Map<string, ProviderModel[]>
}

/** One read per catalog directory; the catalog changes only with the app's files. */
const catalogs = new Map<string, Promise<ProviderCatalog>>()

/**
 * The addresses Pi ships in its own provider catalog, offered as starting
 * points in the provider editor. They are read from the catalog rather than
 * copied into this app, so a Pi update that adds or moves an endpoint changes
 * the presets with it.
 */
export async function loadProviderPresets(directory: string): Promise<ProviderPreset[]> {
  return (await loadCatalog(directory)).presets
}

/**
 * The models Pi's catalog lists for one preset endpoint. A preset is meant to
 * need only an API key, so the editor fills these in instead of making the
 * reader fetch a list first. A selection the catalog does not name answers
 * nothing: the renderer cannot ask for a path this reader never chose.
 */
export async function loadPresetModels(directory: string, selection: unknown): Promise<ProviderModel[]> {
  const raw = record(selection)
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const api = supported(raw.api) ? raw.api : undefined
  const baseUrl = endpoint(raw.baseUrl)
  if (!id || !api || !baseUrl) return []
  const catalog = await loadCatalog(directory)
  return catalog.models.get(presetKey(id, api, baseUrl)) ?? []
}

function presetKey(id: string, api: ProviderApi, baseUrl: string): string {
  return `${id}\n${api}\n${baseUrl}`
}

function loadCatalog(directory: string): Promise<ProviderCatalog> {
  const key = path.resolve(directory)
  let request = catalogs.get(key)
  if (!request) {
    request = readCatalog(key)
    catalogs.set(key, request)
  }
  return request
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function supported(value: unknown): value is ProviderApi {
  return typeof value === 'string' && (PROVIDER_APIS as readonly string[]).includes(value)
}

/**
 * A preset needs an address the editor can save: a real http(s) endpoint with
 * no account placeholder. Cloudflare's gateway URL waits for an account id and
 * Azure's is empty until the resource exists, so neither is a usable default.
 */
function endpoint(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[{}]/.test(value)) return undefined
  let url: URL
  try { url = new URL(value.trim()) } catch { return undefined }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return undefined
  return url.toString().replace(/\/+$/, '')
}

async function readCatalog(directory: string): Promise<ProviderCatalog> {
  const empty: ProviderCatalog = { presets: [], models: new Map() }
  let files: string[]
  try {
    files = (await readdir(directory)).filter(name => name.endsWith('.json') && !name.startsWith('.'))
  } catch {
    // A custom Pi installation without the bundled catalog simply has no presets.
    return empty
  }
  const documents = await Promise.all(files.map(async file => {
    try { return JSON.parse((await readFile(path.join(directory, file), 'utf8')).replace(/^\uFEFF/, '')) }
    catch { return undefined }
  }))
  const found = new Map<string, ProviderPreset>()
  const served = new Map<string, Map<string, ProviderModel>>()
  for (const document of documents) {
    for (const [groupName, group] of Object.entries(record(document))) {
      for (const value of Object.values(record(group))) {
        const raw = record(value)
        const api = supported(raw.api) ? raw.api : supported(groupName) ? groupName : undefined
        const baseUrl = endpoint(raw.baseUrl)
        const id = typeof raw.provider === 'string' ? raw.provider.trim() : ''
        if (!api || !baseUrl || !id) continue
        const key = presetKey(id, api, baseUrl)
        if (!found.has(key)) found.set(key, { id, api, baseUrl, name: id })
        const model = parseModel(raw, 'catalog')
        if (!model) continue
        let models = served.get(key)
        if (!models) served.set(key, models = new Map())
        if (!models.has(model.id)) models.set(model.id, model)
      }
    }
  }
  if (!found.size) return empty
  // A preset with no model the picker could offer would open an empty editor.
  const usable = [...found].filter(([key]) => served.get(key)?.size)
  if (!usable.length) return empty
  const names = await providerNames(directory, new Set(usable.map(([, preset]) => preset.id)))
  const models = new Map<string, ProviderModel[]>()
  for (const [key, entries] of served) {
    models.set(key, [...entries.values()].sort((a, b) =>
      (a.name ?? a.id).localeCompare(b.name ?? b.id) || a.id.localeCompare(b.id)))
  }
  return {
    presets: usable
      .map(([, preset]) => ({ ...preset, name: names.get(preset.id) ?? displayName(preset.id) }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.baseUrl.localeCompare(b.baseUrl) || a.api.localeCompare(b.api)),
    models
  }
}

/**
 * Pi names providers in the small wrapper module beside `data/` (the model data
 * itself carries only the id). The wrapper is generated, and its `name` is the
 * label Pi shows, so it is the one worth wearing here.
 */
async function providerNames(dataDirectory: string, ids: Set<string>): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  const root = path.dirname(dataDirectory)
  let files: string[]
  try {
    files = (await readdir(root)).filter(name => name.endsWith('.js') && !name.endsWith('.models.js'))
  } catch {
    return names
  }
  const sources = await Promise.all(files.map(async file => {
    try { return await readFile(path.join(root, file), 'utf8') } catch { return '' }
  }))
  const declared = /\bcreateProvider\(\{\s*id:\s*"([^"]+)",\s*name:\s*"([^"]+)"/g
  for (const source of sources) {
    for (const match of source.matchAll(declared)) {
      if (ids.has(match[1]) && !names.has(match[1])) names.set(match[1], match[2])
    }
  }
  return names
}

function displayName(id: string): string {
  return id.split('-').map(part => part ? `${part[0].toUpperCase()}${part.slice(1)}` : part).join(' ')
}
