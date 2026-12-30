import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { ProviderApi, ProviderConnection, ProviderModel, ProviderProfile, SaveProviderInput } from '@shared/providers'
import { parseModel, record } from './metadata'
import { normalizeConnection } from './network'
import { properLockfile } from '../proper-lockfile'

const providerLockWait = new Int32Array(new SharedArrayBuffer(4))

function readObject(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {}
  let value: unknown
  try { value = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) }
  catch { throw new Error(`Could not read ${path.basename(file)}. Check its JSON before editing providers.`) }
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Pi configuration must be a JSON object')
  return value as Record<string, unknown>
}

function writeContents(file: string, contents: string | Buffer): void {
  mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, contents, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, file)
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* the temporary file may not exist */ }
    throw error
  }
}

function revision(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function connectionOrigin(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null
  try {
    return new URL(rawUrl.trim()).origin.toLowerCase()
  } catch {
    return null
  }
}

function providerMap(document: Record<string, unknown>): Record<string, unknown> {
  if (document.providers !== undefined && (!document.providers || typeof document.providers !== 'object' || Array.isArray(document.providers))) {
    throw new Error('The providers field in models.json must be an object')
  }
  return record(document.providers)
}

/** Resolve interpolation, but never run a credential command from the settings UI. */
function resolveKey(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.startsWith('!')) return undefined
  return value.replace(/\$\$|\$!|\$\{([A-Za-z_][A-Za-z_0-9]*)\}|\$([A-Za-z_][A-Za-z_0-9]*)/g,
    (match, braced: string | undefined, plain: string | undefined) => match === '$$' ? '$' : match === '$!' ? '!' : process.env[braced ?? plain ?? ''] ?? '')
}

function literalKey(value: string): string {
  const escaped = value.replaceAll('$', () => '$$')
  return escaped.startsWith('!') ? `$${escaped}` : escaped
}

/** Capabilities Pi's models.json schema does not accept. They stay in the desktop sidecar. */
function withDesktopCapabilities(disk: ProviderModel, sidecar: ProviderModel): ProviderModel {
  const next: ProviderModel = { ...disk, sources: disk.sources ? { ...disk.sources } : {} }
  for (const field of ['tools', 'output'] as const) {
    if (next[field] === undefined && sidecar[field] !== undefined) {
      Object.assign(next, { [field]: sidecar[field] })
      next.sources = { ...next.sources, [field]: sidecar.sources?.[field] ?? 'saved' }
    }
  }
  return next
}

/**
 * The prompt-cache lifetime the desktop declares for a route that prices cached
 * reads.
 *
 * Pi's CacheWarmer stops before it schedules anything when the model declares no
 * lifetime ("cache lifetime unavailable"), so the desktop's own warming gate —
 * `cache_warming_decision` in `context-breakdown.ts`, which only fires while a
 * run is active and the prompt is at least 24K tokens — never got to decide
 * anything on a real route. Five minutes is the conservative end of the cache
 * lifetimes the OpenAI-compatible routes publish: warming at 90% of it (Pi's
 * delay) keeps a long tool step from re-prefilling the whole conversation.
 */
const DECLARED_CACHE_LIFETIME_SECONDS = 300

function modelForDisk(model: ProviderModel): Record<string, unknown> {
  const value: Record<string, unknown> = { id: model.id }
  for (const field of ['name', 'contextWindow', 'maxTokens', 'reasoning', 'input', 'cost'] as const) {
    if (model[field] !== undefined) value[field] = model[field]
  }
  // Pi requires every cost key when cost is set. Missing prices keep its defaults.
  if (model.cost) value.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...model.cost }
  return value
}

function validateModels(values: ProviderModel[], selected: string): ProviderModel[] {
  if (!Array.isArray(values) || !values.length || values.length > 10_000) throw new Error('Choose at least one model')
  const seen = new Set<string>()
  const models = values.map(value => {
    if (!value || typeof value.id !== 'string' || !value.id.trim() || seen.has(value.id.trim())) throw new Error('Model IDs must be nonempty and unique')
    seen.add(value.id.trim())
    for (const field of ['contextWindow', 'maxTokens'] as const) {
      if (value[field] !== undefined && (!Number.isSafeInteger(value[field]) || value[field]! <= 0)) throw new Error(`${field} must be a positive integer`)
    }
    if (value.reasoning !== undefined && typeof value.reasoning !== 'boolean') throw new Error('Reasoning must be true or false')
    if (value.tools !== undefined && typeof value.tools !== 'boolean') throw new Error('Tool support must be true or false')
    if (value.output !== undefined && (!Array.isArray(value.output) || !value.output.length || value.output.some(item => item !== 'text' && item !== 'image'))) {
      throw new Error('Output types must be text or image')
    }
    if (value.cost && Object.values(value.cost).some(price => typeof price !== 'number' || !Number.isFinite(price) || price < 0)) throw new Error('Model prices must be nonnegative numbers')
    const model = parseModel(value, 'saved')
    if (!model) throw new Error('Invalid model configuration')
    return { ...model, enabled: value.enabled !== false }
  })
  if (!models.some(model => model.id === selected.trim())) throw new Error('The selected model is not in the provider model list')
  if (!models.some(model => model.enabled !== false && model.id === selected.trim())) throw new Error('The selected model is not enabled')
  return models
}

export class ProviderStore {
  readonly file: string
  private readonly authFile: string
  /** Pi's schema rejects unknown model fields, and a listed model is selectable. Disabled models live here. */
  private readonly desktopFile: string
  private lockDepth = 0
  private authLockDepth = 0
  private asyncQueue: Promise<void> = Promise.resolve()
  private undoWrites?: Array<() => void>

  constructor(directory: string) {
    this.file = path.join(directory, 'models.json')
    this.authFile = path.join(directory, 'auth.json')
    this.desktopFile = path.join(directory, 'models.desktop.json')
  }

  /** Keep both locks held through publication and any rollback. */
  withMutation<T>(operation: () => T): T {
    if (this.undoWrites) return operation()
    return this.withLock(() => this.withAuthLock(() => this.runMutation(operation)))
  }

  /** Async variant for IPC handlers: waits on cross-process locks without blocking the event loop. */
  withMutationAsync<T>(operation: () => Promise<T> | T): Promise<T> {
    if (this.undoWrites) return Promise.resolve().then(operation)
    return this.enqueueAsync(() =>
      this.withLockAsync(() => this.withAuthLockAsync(() => this.runMutationAsync(operation)))
    )
  }

  private runMutation<T>(operation: () => T): T {
    const undoWrites: Array<() => void> = []
    this.undoWrites = undoWrites
    try {
      return operation()
    } catch (error) {
      this.rollbackWrites(error, undoWrites)
      throw error
    } finally {
      this.undoWrites = undefined
    }
  }

  private async runMutationAsync<T>(operation: () => Promise<T> | T): Promise<T> {
    const undoWrites: Array<() => void> = []
    this.undoWrites = undoWrites
    try {
      return await operation()
    } catch (error) {
      this.rollbackWrites(error, undoWrites)
      throw error
    } finally {
      this.undoWrites = undefined
    }
  }

  private rollbackWrites(error: unknown, undoWrites: Array<() => void>): void {
    const rollbackErrors: unknown[] = []
    for (const undo of undoWrites.reverse()) {
      try { undo() } catch (failure) { rollbackErrors.push(failure) }
    }
    if (rollbackErrors.length) {
      throw new AggregateError([error, ...rollbackErrors], 'Could not fully restore the previous provider configuration.', { cause: error })
    }
  }

  private enqueueAsync<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.asyncQueue.then(operation, operation)
    this.asyncQueue = run.then(() => undefined, () => undefined)
    return run
  }

  private ensureAuthFile(): void {
    mkdirSync(path.dirname(this.authFile), { recursive: true })
    if (!existsSync(this.authFile)) {
      try {
        writeFileSync(this.authFile, '{}', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      } catch (error) {
        if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'EEXIST') throw error
      }
    }
  }

  private async withLockAsync<T>(operation: () => Promise<T> | T): Promise<T> {
    if (this.lockDepth > 0) return await operation()
    mkdirSync(path.dirname(this.file), { recursive: true })
    const release = await properLockfile.lock(this.file, {
      realpath: false,
      retries: { retries: 25, minTimeout: 20, maxTimeout: 100 }
    })
    this.lockDepth = 1
    try {
      return await operation()
    } finally {
      this.lockDepth = 0
      try {
        await release()
      } catch (error) {
        console.error('[pi-desktop] could not release provider configuration lock:', error)
      }
    }
  }

  private async withAuthLockAsync<T>(operation: () => Promise<T> | T): Promise<T> {
    if (this.authLockDepth > 0) return await operation()
    this.ensureAuthFile()
    // Match Pi's default realpath behavior so aliases share the same lock.
    const release = await properLockfile.lock(this.authFile, {
      retries: { retries: 25, minTimeout: 20, maxTimeout: 100 }
    })
    this.authLockDepth = 1
    try {
      return await operation()
    } finally {
      this.authLockDepth = 0
      try {
        await release()
      } catch (error) {
        console.error('[pi-desktop] could not release Pi auth lock:', error)
      }
    }
  }

  private writeDocument(file: string, data: Record<string, unknown>): void {
    let previous: Buffer | undefined
    try { previous = readFileSync(file) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    writeContents(file, `${JSON.stringify(data, null, 2)}\n`)
    // Atomic replacement leaves the prior file intact if the write throws.
    this.undoWrites!.push(() => {
      if (previous) writeContents(file, previous)
      else unlinkSync(file)
    })
  }

  private withLock<T>(operation: () => T): T {
    if (this.lockDepth > 0) return operation()
    mkdirSync(path.dirname(this.file), { recursive: true })
    let release: () => void
    for (let attempt = 0; ; attempt += 1) {
      try {
        release = properLockfile.lockSync(this.file, { realpath: false, retries: 0 })
        break
      } catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code?: unknown }).code)
          : undefined
        if (code !== 'ELOCKED' || attempt >= 49) throw error
        Atomics.wait(providerLockWait, 0, 0, 10)
      }
    }
    this.lockDepth = 1
    try {
      return operation()
    } finally {
      this.lockDepth = 0
      try {
        release()
      } catch (error) {
        console.error('[pi-desktop] could not release provider configuration lock:', error)
      }
    }
  }

  /** Pi uses this same proper-lockfile lock for auth.json reads and writes. */
  private withAuthLock<T>(operation: () => T): T {
    if (this.authLockDepth > 0) return operation()
    mkdirSync(path.dirname(this.authFile), { recursive: true })
    if (!existsSync(this.authFile)) {
      try {
        writeFileSync(this.authFile, '{}', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      } catch (error) {
        if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'EEXIST') throw error
      }
    }
    let release: () => void
    for (let attempt = 0; ; attempt += 1) {
      try {
        // Match Pi's default realpath behavior so aliases share the same lock.
        release = properLockfile.lockSync(this.authFile, { retries: 0 })
        break
      } catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code?: unknown }).code)
          : undefined
        if (code !== 'ELOCKED' || attempt >= 49) throw error
        Atomics.wait(providerLockWait, 0, 0, 10)
      }
    }
    this.authLockDepth = 1
    try {
      return operation()
    } finally {
      this.authLockDepth = 0
      try {
        release()
      } catch (error) {
        console.error('[pi-desktop] could not release Pi auth lock:', error)
      }
    }
  }

  private writeAuthObject(data: Record<string, unknown>): void {
    const file = existsSync(this.authFile) ? realpathSync(this.authFile) : this.authFile
    this.writeDocument(file, data)
  }

  private configured(id?: string): Record<string, unknown> {
    const providers = providerMap(readObject(this.file))
    return id && Object.hasOwn(providers, id) ? record(providers[id]) : {}
  }

  private credential(id?: string): Record<string, unknown> {
    const credentials = readObject(this.authFile)
    return id && Object.hasOwn(credentials, id) ? record(credentials[id]) : {}
  }

  list(): ProviderProfile[] {
    return this.withLock(() => this.withAuthLock(() => this.listUnlocked()))
  }

  listAsync(): Promise<ProviderProfile[]> {
    return this.enqueueAsync(() =>
      this.withLockAsync(() => this.withAuthLockAsync(async () => {
        const profiles = this.listUnlocked()
        // Best effort and idempotent: a catalog regenerated by another tool
        // (magpie rewrites models.json wholesale) drops the desktop's
        // prompt-cache lifetime, and Pi's CacheWarmer then answers "cache
        // lifetime unavailable" without ever scheduling a refresh — which is
        // how a 4–30 minute tool step silently re-prefills the whole prefix.
        // Re-declare it the same way an editor save would, once, on the read a
        // launch always makes. The synchronous list() stays a pure read.
        try { this.declareCacheLifetimesUnlocked() } catch { /* a locked or unwritable catalog keeps the read */ }
        return profiles
      }))
    )
  }

  /**
   * Declare the default prompt-cache lifetime on every priced route that lost
   * it. Must run under this store's locks and async queue (a caller already
   * inside them); rolls the file back when the write fails. An explicit
   * lifetime on disk always wins; unpriced routes are left alone (a route that
   * never prices cached reads may not cache at all, and warming a non-caching
   * provider re-prefills at full price).
   */
  private declareCacheLifetimesUnlocked(): void {
    const undoWrites: Array<() => void> = []
    this.undoWrites = undoWrites
    try {
      const document = readObject(this.file)
      const providers = providerMap(document)
      let changed = false
      for (const value of Object.values(providers)) {
        const models = Array.isArray(record(value).models) ? record(value).models as unknown[] : []
        for (const model of models) {
          const entry = record(model)
          const cost = record(entry.cost)
          if (entry.promptCache === undefined && typeof cost.cacheRead === 'number' && cost.cacheRead > 0) {
            entry.promptCache = { short: DECLARED_CACHE_LIFETIME_SECONDS }
            changed = true
          }
        }
      }
      if (changed) this.writeDocument(this.file, { ...document, providers })
    } catch (error) {
      this.rollbackWrites(error, undoWrites)
      throw error
    } finally {
      this.undoWrites = undefined
    }
  }

  private listUnlocked(): ProviderProfile[] {
    const providers = providerMap(readObject(this.file))
    const entries = Object.entries(providers)
    if (entries.length === 0) return []
    const desktopDocument = this.desktopDocument()
    const authDocument = readObject(this.authFile)
    return entries.map(([id, value]) => {
      const raw = record(value)
      const auth = Object.hasOwn(authDocument, id) ? record(authDocument[id]) : {}
      const profile = this.profileFrom(id, raw, desktopDocument, auth)
      if (profile.external) return profile
      const apiKey = this.savedKeyFrom(id, raw, auth)
      return apiKey ? { ...profile, apiKey } : profile
    })
  }

  /** Editor catalog. A missing or unreadable file only hides disabled models; Pi's own list still loads. */
  private desktopDocument(): Record<string, unknown> | undefined {
    try { return readObject(this.desktopFile) }
    catch { return undefined }
  }

  private withDisabled(
    id: string,
    disk: ProviderModel[],
    document: Record<string, unknown> | undefined = this.desktopDocument()
  ): ProviderModel[] {
    if (!document) return disk
    const providers = record(document.providers)
    if (!Object.hasOwn(providers, id)) return disk
    const rawModels = record(providers[id]).models
    if (!Array.isArray(rawModels) || !rawModels.length) return disk
    // The sidecar is a lookup table, never the order. models.json is both the
    // list Pi offers and the order the upstream publishes it in, so a model the
    // upstream has just gained takes its own place there instead of being
    // appended behind every row this app saved before it — the sidecar lists
    // models in the order they were edited, which is not the provider's order.
    const parked = new Map<string, { model: ProviderModel; enabled: boolean }>()
    for (const value of rawModels) {
      const parsed = parseModel(value, 'saved')
      if (!parsed || parked.has(parsed.id)) continue
      parked.set(parsed.id, { model: parsed, enabled: record(value).enabled !== false })
    }
    const models: ProviderModel[] = []
    const seen = new Set<string>()
    for (const model of disk) {
      if (seen.has(model.id)) continue
      seen.add(model.id)
      const sidecar = parked.get(model.id)
      // Presence in models.json is what Pi actually offers. A sidecar flag cannot
      // outvote that, and a model missing there is not selectable yet.
      // Pi's schema has no tools or output-modality fields, so those live only in the sidecar.
      const merged = sidecar ? withDesktopCapabilities(model, sidecar.model) : model
      models.push(sidecar?.enabled === false ? { ...merged, enabled: false } : merged)
    }
    // A row only the sidecar knows is not offered by Pi, so it is parked disabled at the end.
    for (const [key, sidecar] of parked) {
      if (seen.has(key)) continue
      models.push({ ...sidecar.model, enabled: false })
    }
    return models
  }

  private forgetDesktop(id: string): void {
    const document = this.desktopDocument()
    if (!document) return
    const providers = record(document.providers)
    if (!Object.hasOwn(providers, id)) return
    const rest = { ...providers }
    delete rest[id]
    this.writeDocument(this.desktopFile, { ...document, providers: rest })
  }

  private profile(id: string, raw: Record<string, unknown>): ProviderProfile {
    return this.profileFrom(id, raw, this.desktopDocument(), this.credential(id))
  }

  private profileFrom(
    id: string,
    raw: Record<string, unknown>,
    desktopDocument: Record<string, unknown> | undefined,
    auth: Record<string, unknown>
  ): ProviderProfile {
    const disk = (Array.isArray(raw.models) ? raw.models : []).map(model => parseModel(model, 'saved')).filter((model): model is ProviderModel => model !== null)
      .map(model => ({ ...model, enabled: true }))
    const models = this.withDisabled(id, disk, desktopDocument)
    const api = typeof raw.api === 'string' ? raw.api : typeof record((raw.models as unknown[] | undefined)?.[0]).api === 'string' ? String(record((raw.models as unknown[])[0]).api) : 'openai-completions'
    return {
      id, name: typeof raw.name === 'string' ? raw.name : id,
      api: api as ProviderApi,
      baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
      hasApiKey: Boolean(raw.apiKey || (auth.type === 'api_key' && auth.key)),
      models, revision: revision(raw),
      external: Boolean(auth.type && auth.type !== 'api_key') || (!raw.api && !models.length) || !['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'].includes(api)
    }
  }

  key(
    connection: ProviderConnection,
    options?: { requireMatchingOrigin?: boolean }
  ): string {
    return this.withLock(() => this.withAuthLock(() => this.keyUnlocked(connection, options)))
  }

  keyAsync(
    connection: ProviderConnection,
    options?: { requireMatchingOrigin?: boolean }
  ): Promise<string> {
    return this.enqueueAsync(() =>
      this.withLockAsync(() => this.withAuthLockAsync(() => this.keyUnlocked(connection, options)))
    )
  }

  private keyUnlocked(
    connection: ProviderConnection,
    options?: { requireMatchingOrigin?: boolean }
  ): string {
    if (connection.apiKey?.trim()) return connection.apiKey.trim()
    const configured = this.configured(connection.id)
    if (options?.requireMatchingOrigin) {
      const savedOrigin = connectionOrigin(configured.baseUrl)
      const requestedOrigin = connectionOrigin(connection.baseUrl)
      if (!savedOrigin || !requestedOrigin || savedOrigin !== requestedOrigin) {
        throw new Error('Re-enter the API key after changing the base URL origin.')
      }
    }
    const auth = this.credential(connection.id)
    const key = auth.type === 'api_key' && typeof auth.key === 'string' ? auth.key : resolveKey(configured.apiKey)
    if (!key) throw new Error('Enter an API key. Pi sign-in and credential commands remain managed by Pi.')
    return key
  }

  private savedKeyFrom(
    id: string,
    configured: Record<string, unknown>,
    auth: Record<string, unknown>
  ): string {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(id) || ['constructor', 'prototype'].includes(id)) return ''
    if (auth.type && auth.type !== 'api_key') return ''
    const key = auth.type === 'api_key' && typeof auth.key === 'string' ? auth.key : resolveKey(configured.apiKey)
    return key?.trim() ?? ''
  }

  /** The key the editor shows. A `!` credential command is left for Pi to run; this UI does not. */
  savedKey(id: string): string {
    return this.withLock(() => this.withAuthLock(() => this.savedKeyUnlocked(id)))
  }

  savedKeyAsync(id: string): Promise<string> {
    return this.enqueueAsync(() =>
      this.withLockAsync(() => this.withAuthLockAsync(() => this.savedKeyUnlocked(id)))
    )
  }

  private savedKeyUnlocked(id: string): string {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(id) || ['constructor', 'prototype'].includes(id)) return ''
    const auth = this.credential(id)
    if (auth.type && auth.type !== 'api_key') return ''
    const key = auth.type === 'api_key' && typeof auth.key === 'string' ? auth.key : resolveKey(this.configured(id).apiKey)
    return key?.trim() ?? ''
  }

  save(input: SaveProviderInput): ProviderProfile {
    return this.withMutation(() => this.saveUnlocked(input))
  }

  private saveUnlocked(input: SaveProviderInput): ProviderProfile {
    const connection = normalizeConnection(input)
    const name = input.name?.trim()
    if (!name) throw new Error('Enter a provider name')
    const document = readObject(this.file)
    const providers = providerMap(document)
    const stem = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'provider'
    const id = input.id || `${stem.slice(0, 40)}-${randomUUID().slice(0, 8)}`
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(id) || ['constructor', 'prototype'].includes(id)) throw new Error('Invalid provider ID')
    const previous = Object.hasOwn(providers, id) ? record(providers[id]) : undefined
    if (previous && input.revision !== revision(previous)) throw new Error('Provider configuration changed. Reload it before saving.')
    const models = validateModels(input.models, input.selectedModel)
    // A saved key belongs to the origin it was entered under. `key()` would
    // silently reuse it for a new host, and the credential-command branch below
    // would carry a command (and the secret it produces) along the same way, so
    // an origin change needs a freshly typed key — the refusal `keyUnlocked`
    // already makes for a read, applied before either file is written.
    if (previous && !input.apiKey?.trim() && connectionOrigin(previous.baseUrl) !== connectionOrigin(connection.baseUrl)) {
      throw new Error('Re-enter the API key after changing the base URL origin.')
    }
    // A Pi credential command is opaque to this editor. An empty key field means
    // "keep it"; resolving it here would both reject ordinary connection/model
    // edits and risk confusing a command with a literal user-entered key.
    const keepCredentialCommand = !input.apiKey?.trim() &&
      typeof previous?.apiKey === 'string' && previous.apiKey.startsWith('!')
    const key = keepCredentialCommand ? '' : this.key({ ...connection, id: input.id })
    // Read the sidecar before either file changes. A corrupt catalog must not
    // truncate models.json and then fail while parking the disabled models.
    const desktopDocument = readObject(this.desktopFile)
    if (desktopDocument.providers !== undefined && (!desktopDocument.providers || typeof desktopDocument.providers !== 'object' || Array.isArray(desktopDocument.providers))) {
      throw new Error('The providers field in the desktop model list must be an object')
    }
    const desktopProviders = record(desktopDocument.providers)
    const parked = new Map((Array.isArray(record(desktopProviders[id]).models) ? record(desktopProviders[id]).models as unknown[] : []).map(value => [String(record(value).id), record(value)]))
    const oldModels = new Map((Array.isArray(previous?.models) ? previous.models : []).map(value => [record(value).id, record(value)]))
    const compose = (model: ProviderModel): { pi: Record<string, unknown>; desktop: Record<string, unknown> } => {
      const old = { ...parked.get(model.id), ...oldModels.get(model.id) }
      if (previous && previous.api !== connection.api) delete old.api
      if (previous && previous.baseUrl !== connection.baseUrl) delete old.baseUrl
      const cost = record(old.cost)
      for (const field of ['name', 'contextWindow', 'maxTokens', 'reasoning', 'input', 'output', 'tools', 'cost', 'enabled', 'sources']) delete old[field]
      const normalized = modelForDisk(model)
      if (normalized.cost) normalized.cost = { ...cost, ...record(normalized.cost) }
      const pi = { ...old, ...normalized }
      // A route that prices cached reads is a route that caches. An explicit
      // lifetime already on disk wins: the retention tier belongs to the
      // catalog or to whoever wrote it by hand.
      const diskCost = record(normalized.cost)
      if (pi.promptCache === undefined && typeof diskCost.cacheRead === 'number' && diskCost.cacheRead > 0) {
        pi.promptCache = { short: DECLARED_CACHE_LIFETIME_SECONDS }
      }
      const desktop: Record<string, unknown> = { ...pi, enabled: model.enabled !== false }
      if (model.tools !== undefined) desktop.tools = model.tools
      if (model.output !== undefined) desktop.output = model.output
      return { pi, desktop }
    }
    const written = models.map(model => ({ enabled: model.enabled !== false, ...compose(model) }))
    const next = {
      ...previous, name, baseUrl: connection.baseUrl, api: connection.api,
      apiKey: input.apiKey?.trim() ? literalKey(key) : previous?.apiKey ?? literalKey(key),
      models: written.filter(model => model.enabled).map(model => model.pi)
    }
    // Validate credentials before either provider file changes. A newly typed
    // key can bypass `key()`'s auth.json read, which otherwise failed only
    // after models.json and the desktop sidecar had already been written.
    readObject(this.authFile)
    this.writeDocument(this.file, { ...document, providers: { ...providers, [id]: next } })
    this.writeDocument(this.desktopFile, {
      ...desktopDocument,
      providers: { ...desktopProviders, [id]: { models: written.map(model => model.desktop) } }
    })
    // Stored API-key credentials precede models.json in Pi. Keep an explicitly
    // replaced key in sync without changing credentials belonging to other providers.
    if (input.apiKey?.trim() && this.credential(id).type === 'api_key') {
      const credentials = readObject(this.authFile)
      this.writeAuthObject({ ...credentials, [id]: { ...record(credentials[id]), key } })
    }
    return this.profile(id, next)
  }

  /** Drop a provider written into models.json. Pi sign-in credentials stay. */
  remove(id: string): void {
    this.withMutation(() => this.removeUnlocked(id))
  }

  private removeUnlocked(id: string): void {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(id)) throw new Error('Invalid provider ID')
    const document = readObject(this.file)
    const providers = providerMap(document)
    if (!Object.hasOwn(providers, id)) throw new Error('This provider is managed by Pi')
    // Do not partially remove a provider if its credential file is unreadable.
    readObject(this.authFile)
    const rest = { ...providers }
    delete rest[id]
    this.writeDocument(this.file, { ...document, providers: rest })
    this.forgetDesktop(id)
    if (!existsSync(this.authFile)) return
    const credentials = readObject(this.authFile)
    if (record(credentials[id]).type !== 'api_key') return
    const remaining = { ...credentials }
    delete remaining[id]
    this.writeAuthObject(remaining)
  }
}
