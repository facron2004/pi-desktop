import { Component, type ReactNode } from 'react'
import { useAppStore } from '../store/useAppStore'
import { translate } from '../lib/i18n'
import { dismissStartupScreen } from '../lib/startup-screen'

interface State {
  error: Error | null
  copied: boolean
}

/** An error a lazy door marked with its own way back (see `lib/lazy-door.tsx`). */
interface RecoverableError extends Error {
  doorReload?: boolean
  doorRetry?: () => void
}

/**
 * The renderer's last line of defence.
 *
 * One uncaught error in a render or an effect unmounts the whole React tree,
 * which leaves a blank window with nothing to read. The boundary keeps the
 * failure visible instead: what broke, where, and one way back.
 */
export interface ErrorBoundaryProps {
  children: ReactNode
  fallback?: ReactNode | ((error: Error, retry: () => void) => ReactNode)
  scope?: string
  inline?: boolean
  /** Clear a caught error automatically when the bounded view/content changes. */
  resetKey?: string | number
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, State> {
  override state: State = { error: null, copied: false }
  private copyTimer: number | null = null

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error, copied: false }
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null, copied: false })
    }
  }

  override componentWillUnmount() {
    if (this.copyTimer !== null) {
      window.clearTimeout(this.copyTimer)
      this.copyTimer = null
    }
  }

  override componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    if (!this.props.scope && !this.props.inline) dismissStartupScreen()
    // The dev console surfaces renderer errors to the terminal, so the same
    // message lands next to the app's own logs.
    console.error(`[pi-desktop] error in ${this.props.scope ?? 'interface'}:`, error, info.componentStack)
  }

  retry = () => {
    const error = this.state.error as RecoverableError | null
    if (error?.doorRetry) {
      error.doorRetry()
      // A missing chunk cannot be imported again: `doorRetry` reloads the
      // window, so resetting this boundary's state afterwards would only
      // repaint the fallback for a frame that is about to disappear.
      if (error.doorReload) return
    }
    this.setState({ error: null, copied: false })
  }

  copyError = () => {
    const error = this.state.error
    if (!error) return
    const language = useAppStore.getState().settings.language ?? 'en'
    const t = (text: string) => translate(text, language)
    const detail = error.stack
      ? `${error.message || String(error)}\n\n${error.stack}`
      : error.message || String(error)
    void navigator.clipboard
      .writeText(detail)
      .then(() => {
        this.setState({ copied: true })
        if (this.copyTimer !== null) window.clearTimeout(this.copyTimer)
        this.copyTimer = window.setTimeout(() => {
          this.copyTimer = null
          this.setState({ copied: false })
        }, 1600)
      })
      .catch(() => {
        useAppStore.getState().showToast(t('The clipboard is not available'), 'error')
      })
  }

  override render() {
    const error = this.state.error
    if (!error) return this.props.children

    if (this.props.fallback) {
      if (typeof this.props.fallback === 'function') {
        return this.props.fallback(error, this.retry)
      }
      return this.props.fallback
    }

    const language = useAppStore.getState().settings.language ?? 'en'
    const t = (text: string) => translate(text, language)

    if (this.props.inline || this.props.scope) {
      // `scope` is a label key: regions pass a translated noun ("Sidebar"), the
      // transcript passes its own English scope ("turn"), and a key that does
      // not exist simply reads as itself.
      const scope = this.props.scope ? t(this.props.scope) : ''
      const message = scope
        ? t('Failed to render {scope}').replace('{scope}', scope)
        : t('Failed to render this section')
      const reloadWindow = Boolean((error as RecoverableError).doorReload)
      return (
        <div className="component-error-fallback" role="alert">
          <span
            className="component-error-fallback__message"
            title={error.message || String(error)}
          >
            {message}
          </span>
          <button type="button" className="btn btn--sm" onClick={this.retry}>
            {t(reloadWindow ? 'Reload the window' : 'Retry')}
          </button>
        </div>
      )
    }

    return (
      <div className="crash-screen" role="alert">
        <div className="crash-screen__card">
          <h1 className="crash-screen__title">{t('The interface hit an error')}</h1>
          <p className="crash-screen__message">{error.message || String(error)}</p>
          {error.stack ? <pre className="crash-screen__stack">{error.stack}</pre> : null}
          <div className="crash-screen__actions">
            <button
              type="button"
              className="btn"
              onClick={() => window.location.reload()}
            >
              {t('Reload the window')}
            </button>
            <button
              type="button"
              className="btn"
              onClick={this.copyError}
            >
              {this.state.copied ? t('Copied') : t('Copy error')}
            </button>
          </div>
        </div>
      </div>
    )
  }
}
