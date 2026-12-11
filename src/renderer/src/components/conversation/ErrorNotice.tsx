import { CircleAlert, X } from 'lucide-react'
import { useT } from '../../lib/i18n'

export interface ErrorNoticeProps {
  /** The error text shown to the reader. */
  message: string
  /** The full error, when `message` is a friendlier summary. */
  title?: string
}

/**
 * The failed answer's reason.
 *
 * A failure is a quiet flag, not a report: the 2px danger rule in the margin
 * is the mark, the message keeps the reading ink, and the failed run summary
 * directly above carries the state word. The row paints no surface, holds no
 * controls and repeats no glyph — a second danger mark and a red wash under a
 * summary that already says "Failed" said it three times before the reason. A
 * provider error can be a paragraph, so the text clamps to two lines and the
 * full message stays in its tooltip.
 */
export function ErrorNotice({ message, title }: ErrorNoticeProps) {
  return (
    <div className="notice" data-level="error" role="alert" title={title ?? message}>
      <span className="notice__text">{message}</span>
    </div>
  )
}

export interface ThreadErrorBannerProps {
  /** The error text shown to the reader. */
  message: string
  onRetry?: () => void
  retrying?: boolean
  onDismiss?: () => void
  /** Extra surface class, e.g. the welcome screen's `welcome__error`. */
  className?: string
}

/**
 * The conversation-health failure.
 *
 * A transport, session or start failure is not an assistant message, so it
 * sits below the turns as a full-width strip: the same 2px danger rule as the
 * failed answer, one hairline above it, the message in reading ink, and the
 * recovery pair. There is no run summary above this strip to carry the state,
 * so it keeps one danger glyph; the ruled row below a summary does not, or the
 * transcript would repeat the same mark twice. It is clamped like the inline
 * notice: two lines of error and a way to dismiss it.
 */
export function ThreadErrorBanner({
  message,
  onRetry,
  retrying = false,
  onDismiss,
  className
}: ThreadErrorBannerProps) {
  const t = useT()
  return (
    <div
      className={className ? `thread-error-banner ${className}` : 'thread-error-banner'}
      role="alert"
    >
      <div className="thread-error-banner__content">
        <CircleAlert size={16} className="thread-error-banner__icon" aria-hidden="true" />
        <span className="thread-error-banner__text" title={t(message)}>{t(message)}</span>
      </div>
      {onRetry || onDismiss ? (
        <div className="thread-error-banner__actions">
          {onRetry ? (
            <button
              type="button"
              className="btn btn--sm thread-error-banner__retry"
              disabled={retrying}
              aria-busy={retrying || undefined}
              onClick={onRetry}
            >
              {t(retrying ? 'Restarting…' : 'Try again')}
            </button>
          ) : null}
          {onDismiss ? (
            <button
              type="button"
              className="icon-btn thread-error-banner__dismiss"
              onClick={onDismiss}
              aria-label={t('Dismiss')}
              title={t('Dismiss')}
            >
              <X size={14} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
