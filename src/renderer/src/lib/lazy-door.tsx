import { createElement, useEffect, useReducer, type ComponentType, type ElementType, type ReactNode } from 'react'
import { errorText } from './ipc-error'

/** The props of a component type, so the door keeps the dialog's own signature. */
type DoorPropsOf<T> = T extends ComponentType<infer P> ? P : never

/**
 * A failed dynamic import whose chunk no longer exists.
 *
 * `npm run build` replaces every hashed chunk in `out/`. A window that was
 * already running still names the previous entry's chunks, so the first page
 * it opens afterwards asks the disk for a file the build just removed. Loading
 * the same module again cannot help — that URL is gone — and the only way back
 * is to load the window from the new entry.
 */
export function isChunkLoadFailure(cause: unknown): boolean {
  const message = errorText(cause)
  return /Failed to (?:fetch|load) dynamically imported module|Unable to preload CSS|Failed to load module script|Importing a module script failed|error loading dynamically imported module|Loading chunk .+ failed|ChunkLoadError|ERR_FILE_NOT_FOUND|ERR_ABORTED/i.test(
    message
  )
}

interface RecoverableFailure extends Error {
  /** A chunk that is gone for good; Retry must reload the window instead. */
  doorReload?: boolean
  /** What the error boundary's Retry should do for this failure. */
  doorRetry?: () => void
}

function recoverableFailure(cause: unknown, retry: () => void): RecoverableFailure {
  const error = (cause instanceof Error ? cause : new Error(String(cause))) as RecoverableFailure
  const missingChunk = isChunkLoadFailure(cause)
  error.doorReload = missingChunk
  error.doorRetry = missingChunk ? () => window.location.reload() : retry
  return error
}

/**
 * A lazy door without React.lazy's suspense round-trip.
 *
 * React.lazy starts its loader at the first render and retries through the
 * scheduler when the promise resolves. Measured in this app, that first mount
 * cost ~320 ms even when every chunk (and every icon dependency) had already
 * been imported beforehand, while the second mount of the same dialog cost
 * ~11 ms — the loader was not the wait.
 *
 * This wrapper starts the loader in an effect and re-renders through its own
 * state instead, so a warm module opens on the next commit and a cold one is
 * just the module's own load time. It still splits the entry bundle: nothing is
 * imported until the door is opened or explicitly preloaded.
 */
export function lazyDoor<L extends { default: ElementType }>(
  load: () => Promise<L>,
  fallback: ReactNode = null
): ComponentType<DoorPropsOf<L['default']>> & { preload: () => void } {
  let loaded: ElementType | null = null
  let failure: RecoverableFailure | null = null
  let started = false
  const listeners = new Set<() => void>()
  let start: () => void = () => {}
  const retryLoad = (): void => {
    failure = null
    started = false
    for (const listener of listeners) listener()
    start()
  }
  start = (): void => {
    if (started) return
    started = true
    void load()
      .then((module) => {
        loaded = module.default
        for (const listener of listeners) listener()
        listeners.clear()
      })
      .catch((error: unknown) => {
        failure = recoverableFailure(error, retryLoad)
        // Keep the listeners: the error boundary's Retry has to be able to
        // bring this component back to life. Clearing them here made the
        // failure permanent, even when a later import would have succeeded.
        for (const listener of listeners) listener()
      })
  }
  function LazyDoor(props: DoorPropsOf<L['default']>) {
    const [, force] = useReducer((value: number) => value + 1, 0)
    const waiting = !loaded && !failure
    useEffect(() => {
      if (!waiting) return
      // A preload may finish between rendering the fallback and subscribing.
      if (loaded || failure) {
        force()
        return
      }
      listeners.add(force)
      start()
      return () => {
        listeners.delete(force)
      }
    }, [waiting])
    if (failure) throw failure
    if (loaded) return createElement(loaded as ComponentType<DoorPropsOf<L['default']>>, props)
    return <>{fallback}</>
  }
  return Object.assign(LazyDoor, { preload: start })
}
