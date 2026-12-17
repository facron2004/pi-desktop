import { app, ipcMain } from 'electron'
import os from 'node:os'
import path from 'node:path'
import type { ProviderConnection, SaveProviderInput } from '@shared/providers'
import type { PiState } from '@shared/types'
import type { IpcContext } from '../ipc'
import { invalidateModelThinkingLevels } from '../pi/model-catalog'
import { loadModelCatalog } from './catalog'
import { fetchProviderModels, probeProvider, safeError } from './network'
import { loadPresetModels, loadProviderPresets } from './presets'
import { ProviderStore } from './store'

export function registerProviderIpc({ supervisor, settings }: IpcContext): void {
  const store = new ProviderStore(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'))
  const catalogDirectory = path.join(app.getAppPath(), 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data')
  ipcMain.handle('providers:list', () => store.listAsync())
  ipcMain.handle('providers:presets', () => loadProviderPresets(catalogDirectory))
  ipcMain.handle('providers:presetModels', (_event, preset: unknown) => loadPresetModels(catalogDirectory, preset))
  ipcMain.handle('providers:savedKey', (_event, id: unknown) => store.savedKeyAsync(typeof id === 'string' ? id : ''))
  ipcMain.handle('providers:models', async (_event, connection: ProviderConnection) => {
    let key = typeof connection?.apiKey === 'string' ? connection.apiKey : ''
    try {
      key = await store.keyAsync(connection, { requireMatchingOrigin: true })
      return await fetchProviderModels(connection, key, await loadModelCatalog(catalogDirectory))
    } catch (error) {
      // `safeError` takes the API key out of the message; a `cause` would carry
      // the unredacted error, and Node prints a cause when it inspects an error.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(safeError(error, key))
    }
  })
  ipcMain.handle('providers:probe', async (_event, connection: ProviderConnection, modelId?: string) => {
    let key = typeof connection?.apiKey === 'string' ? connection.apiKey : ''
    try {
      key = await store.keyAsync(connection, { requireMatchingOrigin: true })
      return await probeProvider(connection, key, modelId)
    } catch (error) {
      return {
        ok: false,
        latencyMs: 0,
        stage: modelId ? 'inference' : 'models',
        error: safeError(error, key)
      }
    }
  })
  ipcMain.handle('providers:save', async (_event, input: SaveProviderInput, sessionKey?: string) => {
    input = { ...input, selectedModel: typeof input?.selectedModel === 'string' ? input.selectedModel.trim() : '' }
    await settings.waitForLock?.()
    const { provider, settings: updated } = await store.withMutationAsync(() => {
      const provider = store.save(input)
      const updated = settings.patch({ provider: provider.id, model: `${provider.id}/${input.selectedModel}` })
      return { provider, settings: updated }
    })
    invalidateModelThinkingLevels()
    let applied = false
    let applyError: string | undefined
    if (sessionKey && supervisor.has(sessionKey)) {
      try {
        const key = sessionKey
        const state = await supervisor.request<PiState>(key, 'get_state', {}, undefined, {
          sourceAction: 'provider-save'
        })
        if (!state.isStreaming) {
          await supervisor.request(key, 'prompt', { message: '/desktop-refresh-models' }, undefined, {
            sourceAction: 'provider-save'
          })
          const latest = await supervisor.request<PiState>(key, 'get_state', {}, undefined, {
            sourceAction: 'provider-save'
          })
          if (!latest.isStreaming) {
            await supervisor.request(
              key,
              'set_model',
              { provider: provider.id, modelId: input.selectedModel },
              undefined,
              { sourceAction: 'provider-save' }
            )
            applied = true
          }
        }
      } catch (error) { applyError = safeError(error) }
    }
    return { provider, settings: updated, applied, applyError }
  })
  ipcMain.handle('providers:remove', async (_event, id: string) => {
    if (typeof id !== 'string') throw new Error('Invalid provider ID')
    await settings.waitForLock?.()
    const result = await store.withMutationAsync(() => {
      store.remove(id)
      const current = settings.get()
      const selected = current.provider === id || Boolean(current.model?.startsWith(`${id}/`))
      return { settings: selected ? settings.patch({ provider: undefined, model: undefined }) : current }
    })
    invalidateModelThinkingLevels()
    return result
  })
}
