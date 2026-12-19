import { memo, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { useAppStore } from '../../store/useAppStore'
import { useSessionMetaSlice } from '../../lib/conversation-scope'
import { useT } from '../../lib/i18n'
import { ConfirmDialog } from '../ConfirmDialog'

export interface SideChatHeaderProps {
  sideSessionKey?: string
  onClear: () => void | Promise<unknown>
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
  const slice = useSessionMetaSlice(sideSessionKey)
  const resolvedSideKey = sideSessionKey ?? slice.sessionKey
  const sideHasItems = slice.hasItems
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
  const canClear = sideHasItems || sideStreaming || hasDraftOrRefs

  const [confirmClearOpen, setConfirmClearOpen] = useState(false)
  const [clearing, setClearing] = useState(false)

  const handleRequestClear = () => {
    if (!canClear) return
    // A clear starts a fresh side slot and drops whatever this one holds: rows,
    // a running answer, an unsent prompt, the attached references. It used to
    // ask only when there were rows, so a side chat whose only content was a
    // typed prompt was wiped without a word.
    setConfirmClearOpen(true)
  }

  const clearLabel = t('Clear side chat')
  const clearTitle = canClear
    ? clearLabel
    : `${clearLabel} — ${t('This conversation has no messages yet.')}`

  return (
    <header className="side-chat__head">
      <div className="side-chat__head-actions">
        <button
          type="button"
          className="icon-btn side-chat__clear-btn"
          aria-disabled={!canClear || undefined}
          title={clearTitle}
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
          confirmLabel={clearing ? 'Clearing…' : 'Clear side chat'}
          confirmBusy={clearing}
          confirmDisabled={clearing}
          tone="danger"
          onConfirm={() => {
            if (clearing) return
            setClearing(true)
            void Promise.resolve(onClear()).finally(() => {
              setClearing(false)
              setConfirmClearOpen(false)
            })
          }}
          onCancel={() => {
            if (clearing) return
            setConfirmClearOpen(false)
          }}
        />
      ) : null}
    </header>
  )
})
