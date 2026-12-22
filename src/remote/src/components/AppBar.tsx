import type { ReactNode } from 'react'
import { ChevronLeft } from 'lucide-react'

interface AppBarProps {
  title: ReactNode
  subtitle?: string
  onBack?: () => void
  actions?: ReactNode
  /** The conversation bar swaps its title for the live state of the run. */
  compact?: boolean
}

/**
 * One bar for every view.
 *
 * It is sticky rather than fixed so it participates in the shell's flex column,
 * which is what keeps the transcript scrolling under it instead of behind it —
 * and it pads itself with the top safe-area inset so a notch never covers the
 * back button.
 */
export function AppBar({ title, subtitle, onBack, actions, compact }: AppBarProps) {
  return (
    <header className={compact ? 'm-bar m-bar--compact' : 'm-bar'}>
      <div className="m-bar__side">
        {onBack ? (
          <button type="button" className="m-bar__icon" onClick={onBack} aria-label="返回">
            <ChevronLeft size={22} aria-hidden="true" />
          </button>
        ) : null}
      </div>
      <div className="m-bar__title">
        <h1>{title}</h1>
        {subtitle ? <small>{subtitle}</small> : null}
      </div>
      <div className="m-bar__side m-bar__side--end">{actions}</div>
    </header>
  )
}
