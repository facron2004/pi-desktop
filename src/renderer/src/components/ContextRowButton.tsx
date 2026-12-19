import { createContext, useContext, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import type { ContextAnchor } from '@shared/types'
import { useT } from '../lib/i18n'

export const ContextNavigate = createContext<(anchor: ContextAnchor) => void>(() => {})

/** The chevron previews in place. Only rows with a transcript counterpart
 * split off their label as a direct link to the conversation. */
export function ContextRowButton({ anchor, open, toggle, children }: {
  anchor?: ContextAnchor
  open: boolean
  toggle: () => void
  children: ReactNode
}) {
  const t = useT()
  const navigate = useContext(ContextNavigate)
  const preview = open ? t('Collapse preview') : t('Expand preview')
  const jump = anchor?.kind === 'tool' || anchor?.kind === 'bash'
    ? t('Show and expand in conversation') : t('Show in conversation')
  return (
    <div className="context-row__actions">
      <button type="button" aria-expanded={open} onClick={toggle}
        title={anchor ? preview : undefined} aria-label={anchor ? preview : undefined}>
        <ChevronRight size={14} aria-hidden="true" />
        {!anchor && children}
      </button>
      {anchor && (
        <button type="button" className="context-row__jump" title={jump} onClick={() => navigate(anchor)}>
          {children}
        </button>
      )}
    </div>
  )
}
