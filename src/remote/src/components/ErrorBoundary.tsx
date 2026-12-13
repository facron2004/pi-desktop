/**
 * The phone's last line of defence.
 *
 * One uncaught error in a render unmounts the whole React tree, and on a phone
 * that is a blank page under a home-screen icon — no address bar, no reload
 * button, nothing to read. The desktop has carried a root boundary for the same
 * reason; this is the phone's. It shows what broke and the two ways out: the
 * app reloads (a stale chunk or a one-off failure heals) or the view is retried
 * in place (the store and the pairing survive).
 */
import { Component, type ReactNode } from 'react'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

export class RemoteErrorBoundary extends Component<Props, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  override componentDidCatch(error: Error): void {
    // The phone has no terminal to watch; the browser console is the record.
    console.error('[pi-remote] render failed:', error)
  }

  retry = (): void => {
    this.setState({ error: null })
  }

  override render(): ReactNode {
    const error = this.state.error
    if (!error) return this.props.children
    return (
      <div className="m-crash" role="alert">
        <h1 className="m-crash__title">页面出了点问题</h1>
        <p className="m-crash__message">{error.message || String(error)}</p>
        <div className="m-crash__actions">
          <button
            type="button"
            className="m-button m-button--primary"
            onClick={() => window.location.reload()}
          >
            重新加载
          </button>
          <button type="button" className="m-button m-button--ghost" onClick={this.retry}>
            重试
          </button>
        </div>
      </div>
    )
  }
}
