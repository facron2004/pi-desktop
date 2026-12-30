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
 *
 * A phone opens a conversation exactly when its network has just changed, so
 * the fetch can fail (a dropped Wi-Fi, a stale page naming an evicted chunk).
 * The failure is a state with a retry, not a spinner nobody can leave: an
 * unhandled rejection used to keep the spinner up for as long as the tab
 * lived, and there was no door back to the list.
 */
import { useEffect, useState, type ComponentType } from 'react'
import { LoaderCircle } from 'lucide-react'
import { HOME_ROUTE } from './route'
import { useAppStore } from './store'

export function lazyView<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>
): ComponentType<P> {
  return function LazyView(props: P) {
    const [Component, setComponent] = useState<ComponentType<P> | null>(null)
    const [failed, setFailed] = useState(false)
    const [attempt, setAttempt] = useState(0)

    useEffect(() => {
      let alive = true
      setFailed(false)
      void load().then(
        (module) => {
          if (alive) setComponent(() => module.default)
        },
        () => {
          if (alive) setFailed(true)
        }
      )
      return () => {
        alive = false
      }
      // `load` is the door's own loader (an outer scope, not a prop): the
      // retry counter is the one dependency that changes.
    }, [attempt])

    if (!Component) {
      if (failed) {
        return (
          <div className="m-view-loading m-view-loading--failed" role="alert">
            <p>对话没能打开。</p>
            <div className="m-view-loading__actions">
              <button
                type="button"
                className="m-button m-button--primary"
                onClick={() => setAttempt((value) => value + 1)}
              >
                重试
              </button>
              <button
                type="button"
                className="m-button"
                onClick={() => window.location.reload()}
              >
                重新加载
              </button>
              <button
                type="button"
                className="m-button m-button--ghost"
                onClick={() => {
                  const state = useAppStore.getState()
                  if (state.route.view === 'conversation' || state.route.view === 'project') {
                    state.goBack()
                  } else {
                    state.navigate(HOME_ROUTE, { replace: true })
                  }
                }}
              >
                返回
              </button>
            </div>
          </div>
        )
      }
      return (
        <div className="m-view-loading" role="status" aria-label="正在打开">
          <LoaderCircle size={18} className="m-view-loading__spin" aria-hidden="true" />
        </div>
      )
    }
    return <Component {...props} />
  }
}
