import { memo, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { useAppStore } from '../../store/useAppStore'
import { useSessionViewSlice } from '../../lib/conversation-scope'
import { useT } from '../../lib/i18n'
import { ConfirmDialog } from '../ConfirmDialog'

export interface SideChatHeaderProps {
  sideSessionKey?: string
  onClear: () => void
}

/**
 * The side chat's own header.
 *
 * It used to carry two starters — *Review* (run a review prompt over the
 * changed files) and *Break down* (turn the live goal or checklist into
 * sub-steps) — which sent a prepared prompt on the reader's behalf. Nothing in
 * the panel starts work for the reader any more, so what is left is the one
 * control the main chat has no equivalent for: clearing the side slot.
 */
export const SideChatHeader = memo(function SideChatHeader({
  sideSessionKey,
  onClear
}: SideChatHeaderProps) {
  const t = useT()
  const slice = useSessionViewSlice(sideSessionKey)
  const resolvedSideKey = sideSessionKey ?? slice.sessionKey
  const sideItemCount = slice.items.length
  const sideStreaming = slice.isStreaming
  const hasDraftOrRefs = useAppStore((state) => {
    if (!resolvedSideKey) return false
    const draft = state.drafts[resolvedSideKey]
    const quotes = state.sideQuotes?.[resolvedSideKey]
    return Boolean(
      draft?.text.trim() ||
        (draft?.images?.length ?? 0) > 0 ||
        (draft?.files?.length ?? 0) > 0 ||
        (quotes?.length ?? 0) > 0
    )
  })
  const canClear = sideItemCount > 0 || sideStreaming || hasDraftOrRefs

  const [confirmClearOpen, setConfirmClearOpen] = useState(false)

  const handleRequestClear = () => {
    if (!canClear) return
    if (sideItemCount > 0) {
      setConfirmClearOpen(true)
      return
    }
    onClear()
  }

  const clearLabel = t('Clear side chat')

  return (
    <header className="side-chat__head">
      <div className="side-chat__head-actions">
        <button
          type="button"
          className="icon-btn side-chat__clear-btn"
          aria-disabled={!canClear || undefined}
          title={clearLabel}
          aria-label={clearLabel}
          onClick={(event) => {
            if (!canClear) {
              event.preventDefault()
              return
            }
            handleRequestClear()
          }}
          onKeyDown={(event) => {
            if (!canClear && (event.key === 'Enter' || event.key === ' ')) {
              event.preventDefault()
            }
          }}
        >
          <RotateCcw size={14} aria-hidden="true" />
        </button>
      </div>

      {confirmClearOpen ? (
        <ConfirmDialog
          title={t('Clear this side chat?')}
          body={t(
            'This starts a fresh side chat for the current conversation. The main conversation is not affected.'
          )}
          confirmLabel={t('Clear side chat')}
          tone="danger"
          onConfirm={() => {
            setConfirmClearOpen(false)
            onClear()
          }}
          onCancel={() => setConfirmClearOpen(false)}
        />
      ) : null}
    </header>
  )
})
