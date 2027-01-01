import { app } from 'electron'
import { readdir, readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/**
 * What a model says about reasoning effort.
 *
 * This is deliberately a local read of Pi's own data files instead of an
 * import of `@earendil-works/pi-coding-agent`: that package pulls the whole
 * agent bundle in, and the first picker render paid several seconds for it.
 * `models.json` and the generated provider catalogs carry the same
 * `reasoning`/`thinkingLevelMap` fields, and reading them is a few
 * milliseconds.
 */
export interface ThinkingModel {
  reasoning?: boolean
  thinkingLevelMap?: Record<string, unknown>
}

interface ModelCatalogOptions {
  /** Directory of Pi's generated provider catalogs. */
  builtinDirectory?: string
  /** Pi's models.json. */
  modelsFile?: string
}

interface ProviderRules {
  models: Map<string, ThinkingModel>
  overrides: Map<string, ThinkingModel>
}

const EXTENDED_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

let builtinCatalogPromise: Promise<Map<string, ThinkingModel>> | undefined
let modelsFilePromise: Promise<Map<string, ProviderRules>> | undefined
let loadedModelsFile: string | undefined
let loadedModelsSignature: string | undefined
/** Bumped whenever the local catalog is replaced, so an in-flight lookup cannot cache across it. */
let catalogGeneration = 0
const levelCache = new Map<string, string[]>()

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function thinkingLevelMap(value: unknown): Record<string, unknown> | undefined {
  const raw = record(value)
  return raw ? { ...raw } : undefined
}

function defaultBuiltinDirectory(): string {
  return path.join(
    app.getAppPath(),
    'node_modules',
    '@earendil-works',
    'pi-ai',
    'dist',
    'providers',
    'data'
  )
}

function defaultModelsFile(): string {
  const env = process.env.PI_CODING_AGENT_DIR
  const directory = env && env.trim() ? path.resolve(env.trim()) : path.join(os.homedir(), '.pi', 'agent')
  return path.join(directory, 'models.json')
}

/**
 * A cheap identity for `models.json` on disk.
 *
 * External tools (magpie, editors) rewrite this file while the app is running.
 * A path-keyed cache served the file as the app first read it, so a model they
 * added was looked up in the old rules and came back as "no reasoning levels"
 * — an empty list that was then cached forever — until the app restarted.
 */
async function modelsFileSignature(file: string): Promise<string> {
  try {
    const info = await stat(file)
    return `${info.mtimeMs}:${info.ctimeMs}:${info.size}`
  } catch {
    return 'missing'
  }
}

async function loadBuiltinCatalog(directory: string): Promise<Map<string, ThinkingModel>> {
  const models = new Map<string, ThinkingModel>()
  try {
    const files = (await readdir(directory)).filter((file) => file.endsWith('.json') && !file.startsWith('.'))
    const parsedFiles = await Promise.all(
      files.map(async (file): Promise<unknown> => {
        try {
          return JSON.parse((await readFile(path.join(directory, file), 'utf8')).replace(/^\uFEFF/, ''))
        } catch {
          return undefined
        }
      })
    )
    for (const data of parsedFiles) {
      const groups = record(data)
      if (!groups) continue
      for (const group of Object.values(groups)) {
        const entries = record(group)
        if (!entries) continue
        for (const value of Object.values(entries)) {
          const raw = record(value)
          if (!raw || typeof raw.id !== 'string' || typeof raw.provider !== 'string') continue
          const key = `${raw.provider}\n${raw.id}`
          if (!models.has(key)) {
            models.set(key, {
              reasoning: raw.reasoning === true,
              thinkingLevelMap: thinkingLevelMap(raw.thinkingLevelMap)
            })
          }
        }
      }
    }
  } catch {
    // A custom Pi installation without the bundled catalog is not an error.
  }
  return models
}

async function loadModelsFile(file: string): Promise<Map<string, ProviderRules>> {
  const providers = new Map<string, ProviderRules>()
  try {
    const data = record(JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')))
    const entries = record(data?.providers)
    if (!entries) return providers
    for (const [providerId, value] of Object.entries(entries)) {
      const config = record(value)
      if (!config) continue
      const models = new Map<string, ThinkingModel>()
      for (const entry of Array.isArray(config.models) ? config.models : []) {
        const raw = record(entry)
        if (!raw || typeof raw.id !== 'string' || !raw.id.trim()) continue
        models.set(raw.id, {
          reasoning: raw.reasoning === true,
          thinkingLevelMap: thinkingLevelMap(raw.thinkingLevelMap)
        })
      }
      const overrides = new Map<string, ThinkingModel>()
      const overrideEntries = record(config.modelOverrides)
      for (const [modelId, entry] of Object.entries(overrideEntries ?? {})) {
        const raw = record(entry)
        if (!raw) continue
        overrides.set(modelId, {
          reasoning: typeof raw.reasoning === 'boolean' ? raw.reasoning : undefined,
          thinkingLevelMap: thinkingLevelMap(raw.thinkingLevelMap)
        })
      }
      providers.set(providerId, { models, overrides })
    }
  } catch {
    // Missing or unreadable models.json just means "no local override".
  }
  return providers
}

function getBuiltinCatalog(directory: string): Promise<Map<string, ThinkingModel>> {
  builtinCatalogPromise ??= loadBuiltinCatalog(directory)
  return builtinCatalogPromise
}

/**
 * Every built-in `provider/id` Pi ships, without its model metadata.
 *
 * The provider editor and the scheduled-task runner need different slices of
 * the same bundled catalog: one asks what effort a model supports, the other
 * whether a model the app no longer lists still exists in Pi at all.
 */
export async function getBuiltinModelSpecs(options: ModelCatalogOptions = {}): Promise<string[]> {
  const catalog = await getBuiltinCatalog(options.builtinDirectory ?? defaultBuiltinDirectory())
  return [...catalog.keys()].map((key) => key.replace('\n', '/'))
}

async function ensureModelsFile(file: string): Promise<Map<string, ProviderRules>> {
  const signature = await modelsFileSignature(file)
  if (!modelsFilePromise || loadedModelsFile !== file || loadedModelsSignature !== signature) {
    loadedModelsFile = file
    loadedModelsSignature = signature
    catalogGeneration += 1
    levelCache.clear()
    modelsFilePromise = loadModelsFile(file)
  }
  return modelsFilePromise
}

async function lookupModel(
  provider: string,
  modelId: string,
  options: ModelCatalogOptions,
  providers: Map<string, ProviderRules>
): Promise<ThinkingModel | undefined> {
  const config = providers.get(provider)
  let rule = config?.models.get(modelId)
  if (!rule) {
    const builtin = await getBuiltinCatalog(options.builtinDirectory ?? defaultBuiltinDirectory())
    rule = builtin.get(`${provider}\n${modelId}`)
  }
  const override = config?.overrides.get(modelId)
  if (override) {
    rule = {
      reasoning: override.reasoning ?? rule?.reasoning ?? false,
      thinkingLevelMap: override.thinkingLevelMap
        ? { ...(rule?.thinkingLevelMap ?? {}), ...override.thinkingLevelMap }
        : rule?.thinkingLevelMap
    }
  }
  return rule
}

/** Pi's own rule: reasoning models offer off through high unless mapped out. */
export function supportedThinkingLevels(model: ThinkingModel): string[] {
  if (!model.reasoning) return ['off']
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level]
    if (mapped === null) return false
    if (level === 'xhigh' || level === 'max') return mapped !== undefined
    return true
  })
}

/** Read Pi's supported effort list from its local data, without starting an agent. */
export async function getModelThinkingLevels(
  provider: string,
  modelId: string,
  options: ModelCatalogOptions = {}
): Promise<string[]> {
  if (!provider.trim() || !modelId.trim()) return []
  // Check the file first: a cached [] from an older models.json must not
  // outlive the file that made it true.
  const providers = await ensureModelsFile(options.modelsFile ?? defaultModelsFile())
  const key = `${provider}\n${modelId}`
  const cached = levelCache.get(key)
  if (cached) return cached
  const generation = catalogGeneration
  const model = await lookupModel(provider, modelId, options, providers)
  const levels = model ? supportedThinkingLevels(model) : []
  // A lookup that overlapped a catalog replacement belongs to the old file:
  // answer this call with it, but do not let it poison the new cache.
  if (generation === catalogGeneration) levelCache.set(key, levels)
  return levels
}

/** Re-read local catalogs after the provider editor changes models.json. */
export function invalidateModelThinkingLevels(): void {
  builtinCatalogPromise = undefined
  modelsFilePromise = undefined
  loadedModelsFile = undefined
  loadedModelsSignature = undefined
  catalogGeneration += 1
  levelCache.clear()
}
