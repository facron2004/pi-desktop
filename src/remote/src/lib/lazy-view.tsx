/**
 * A route's module, loaded when the reader asks for it.
 *
 * The conversation is where Markdown, the reducer and the event normaliser
 * live — most of the bundle — while the home screen is what every launch
 * shows. Loading them together made a phone parse the whole reading engine
 * before it could paint a list. This door starts the import in an effect and
 * re-renders when it resolves, so the shell and the home bundle stay small.
 *
 * Deliberately not `React.lazy`: its first render throws away the loader
 * result and waits for a scheduler pass, which made every door cost a frame
 * more than the fetch (the desktop's `lazy-door.tsx` exists for the same
 * reason). A route is opened by a tap, so a small placeholder for the one
 * chunk is honest; it is only up when the module is genuinely cold.
 */
import { useEffect, useState, type ComponentType } from 'react'
import { LoaderCircle } from 'lucide-react'

export function lazyView<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>
): ComponentType<P> {
  return function LazyView(props: P) {
    const [Component, setComponent] = useState<ComponentType<P> | null>(null)

    useEffect(() => {
      let alive = true
      void load().then((module) => {
        if (alive) setComponent(() => module.default)
      })
      return () => {
        alive = false
      }
    }, [])

    if (!Component) {
      return (
        <div className="m-view-loading" role="status" aria-label="正在打开">
          <LoaderCircle size={18} className="m-view-loading__spin" aria-hidden="true" />
        </div>
      )
    }
    return <Component {...props} />
  }
}
