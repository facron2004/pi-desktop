import type { ImportProgress, ImportResult, ImportSourceId } from '@shared/types'
import { useAppStore } from '../store/useAppStore'
import { errorText } from './ipc-error'

/**
 * The one running conversation import.
 *
 * An import outlives the settings page: switching to another page unmounts the
 * component while the main process keeps converting files. The running state,
 * the progress and the last result therefore live at module scope (the same
 * shape `app-update.ts` uses for the installer), so a page that comes back
 * still knows an import is in flight and disables its own controls.
 */
export interface StorageImportState {
  running: boolean
  source: ImportSourceId | null
  sessionId?: string
  progress: ImportProgress | null
  result: ImportResult | null
  error: string | null
  /** Bumped once per finished run; the page reloads its scan when it changes. */
  completedSeq: number
}

let state: StorageImportState = {
  running: false,
  source: null,
  progress: null,
  result: null,
  error: null,
  completedSeq: 0
}

const listeners = new Set<() => void>()

export function getStorageImportState(): StorageImportState {
  return state
}

export function subscribeStorageImport(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function update(patch: Partial<StorageImportState>): void {
  state = { ...state, ...patch }
  for (const listener of listeners) listener()
}

let unsubscribeProgress: (() => void) | null = null
/** The last run a reader asked for, so a failed import can be tried again. */
let lastRequest: { source: ImportSourceId; sessionId?: string } | null = null

export async function startStorageImport(
  source: ImportSourceId,
  sessionId?: string
): Promise<void> {
  if (state.running) return
  if (typeof window.pi?.storage?.importSessions !== 'function') {
    // There is nothing to retry in a build without the bridge; keeping an older
    // request would make `Try again` replay something the reader did not press.
    lastRequest = null
    update({ error: 'The import settings are not available in this build.' })
    return
  }
  lastRequest = { source, sessionId }
  update({ running: true, source, sessionId, progress: null, result: null, error: null })
  if (typeof window.pi.storage.onImportProgress === 'function' && !unsubscribeProgress) {
    unsubscribeProgress = window.pi.storage.onImportProgress((progress) => {
      if (progress.source === state.source) update({ progress })
    })
  }
  try {
    const result = await window.pi.storage.importSessions(
      sessionId ? { source, sessionIds: [sessionId] } : { source }
    )
    update({ result, completedSeq: state.completedSeq + 1 })
    // The files are already on disk; a failed list refresh must not turn a
    // successful import into an error. The next listing finds them anyway.
    await useAppStore.getState().refreshSessions().catch(() => {})
  } catch (error) {
    update({ error: errorText(error) })
  } finally {
    update({ running: false, source: null, sessionId: undefined, progress: null })
    unsubscribeProgress?.()
    unsubscribeProgress = null
  }
}

/** Try the last request again, once the previous run has finished. */
export function retryStorageImport(): Promise<void> {
  if (!lastRequest || state.running) return Promise.resolve()
  return startStorageImport(lastRequest.source, lastRequest.sessionId)
}

/** Put a failed import's message away without starting another run. */
export function dismissStorageImportError(): void {
  if (state.error) update({ error: null })
}
