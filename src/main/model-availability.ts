import { isSideSessionKey } from '@shared/types'
import { modelsFromProfiles } from '@shared/provider-models'
import type { ProviderProfile } from '@shared/providers'
import type { ModelInfo } from '@shared/types'
import type { SessionSupervisor } from './pi/supervisor'
import { getBuiltinModelSpecs } from './pi/model-catalog'

export interface AvailableModelSources {
  supervisor: Pick<SessionSupervisor, 'runningKeys' | 'sessionInfo' | 'request'>
  listProfiles: () => Promise<ProviderProfile[]>
  /** Pi's bundled provider catalog; injected by tests so no Electron path is needed. */
  builtinSpecs?: () => Promise<readonly string[]>
}

function specOf(model: { provider?: string; id?: string }): string {
  return model.provider && model.id ? `${model.provider}/${model.id}` : ''
}

/**
 * The `provider/id` models this app can start right now.
 *
 * A configured provider owns its model list: a model removed or disabled there
 * is gone even if a still-hot Pi process remembers it from launch. Providers
 * Pi itself owns (built-in auth providers and runtime-discovered catalogs) are
 * read from Pi's runtime and its bundled model data instead. The distinction
 * matters for scheduled tasks: Pi accepts an unknown id as a custom model and
 * keeps calling it, so the app has to be the one that says a model is gone.
 * The returned order is the picker's fallback order: configured models first,
 * then runtime-only models, then Pi's bundled remaining models.
 */
export async function listAvailableModelSpecs(sources: AvailableModelSources): Promise<string[]> {
  const profiles = await sources.listProfiles().catch(() => [])
  const configured = new Set(profiles.filter((profile) => !profile.external).map((profile) => profile.id))
  const disabled = new Set(
    profiles
      .filter((profile) => !profile.external)
      .flatMap((profile) =>
        profile.models
          .filter((model) => model.enabled === false)
          .map((model) => `${profile.id}/${model.id}`)
      )
  )
  const available: string[] = []
  const seen = new Set<string>()
  const add = (spec: string) => {
    if (!spec || seen.has(spec)) return
    seen.add(spec)
    available.push(spec)
  }

  for (const model of modelsFromProfiles(profiles)) {
    const spec = specOf(model)
    if (!disabled.has(spec)) add(spec)
  }

  const runtime: ModelInfo[] = []
  for (const key of sources.supervisor.runningKeys()) {
    if (isSideSessionKey(key) || sources.supervisor.sessionInfo(key)?.role === 'side') continue
    try {
      const data = await sources.supervisor.request<{ models?: ModelInfo[] }>(
        key,
        'get_available_models',
        {},
        2_500,
        { sourceAction: 'scheduled-models', uiSessionId: key }
      )
      if (Array.isArray(data?.models) && data.models.length > 0) {
        runtime.push(...data.models)
        break
      }
    } catch {
      // Try the next live runtime, then fall back to the on-disk catalog.
    }
  }
  for (const model of runtime) {
    if (model.provider && configured.has(model.provider)) continue
    const spec = specOf(model)
    if (!disabled.has(spec)) add(spec)
  }

  let builtin: readonly string[] = []
  try {
    builtin = await (sources.builtinSpecs ?? getBuiltinModelSpecs)()
  } catch {
    // A broken install without bundled data still validates against what it has.
  }
  for (const spec of builtin) {
    const slash = spec.indexOf('/')
    if (slash <= 0 || disabled.has(spec)) continue
    if (configured.has(spec.slice(0, slash))) continue
    add(spec)
  }
  return available
}
