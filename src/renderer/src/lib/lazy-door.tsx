import { createElement, useEffect, useReducer, type ComponentType, type ElementType, type ReactNode } from 'react'

/** The props of a component type, so the door keeps the dialog's own signature. */
type DoorPropsOf<T> = T extends ComponentType<infer P> ? P : never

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
 * imported until the door is opened.
 */
export function lazyDoor<L extends { default: ElementType }>(
  load: () => Promise<L>,
  fallback: ReactNode = null
): ComponentType<DoorPropsOf<L['default']>> {
  let loaded: ElementType | null = null
  let failure: unknown = null
  let started = false
  const listeners = new Set<() => void>()
  const start = (): void => {
    if (started) return
    started = true
    void load()
      .then((module) => {
        loaded = module.default
        for (const listener of listeners) listener()
        listeners.clear()
      })
      .catch((error: unknown) => {
        failure = error
        for (const listener of listeners) listener()
        listeners.clear()
      })
  }
  return function LazyDoor(props: DoorPropsOf<L['default']>) {
    const [, force] = useReducer((value: number) => value + 1, 0)
    useEffect(() => {
      if (loaded || failure) return
      listeners.add(force)
      start()
      return () => {
        listeners.delete(force)
      }
    }, [])
    if (failure) throw failure
    if (loaded) return createElement(loaded as ComponentType<DoorPropsOf<L['default']>>, props)
    return <>{fallback}</>
  }
}
