import { memo } from 'react'
import { MessagesSquare } from 'lucide-react'
import { useT } from '../../lib/i18n'

/**
 * What the side chat says before it has a turn.
 *
 * It used to offer preset starters (explain the live turn, summarize, diagnose,
 * break down, review) that sent a prepared prompt on the reader's behalf. The
 * panel no longer starts work for the reader: it says what it is for and leaves
 * the box empty, so a question in it is the reader's own.
 */
export const SideChatEmptyState = memo(function SideChatEmptyState() {
  const t = useT()

  return (
    <div className="side-empty">
      <div className="side-empty__inner">
        <span className="side-empty__glyph" aria-hidden="true">
          <MessagesSquare size={20} strokeWidth={1.6} aria-hidden="true" />
        </span>
        <h3 className="side-empty__title">{t('Side chat')}</h3>
        <p className="side-empty__desc">
          {t('Ask questions, break down tasks, or review changes without interrupting the main chat.')}
        </p>
      </div>
    </div>
  )
})
