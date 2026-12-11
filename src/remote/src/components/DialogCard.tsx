import { useEffect, useState } from 'react'
import { MessageCircleQuestion } from 'lucide-react'
import { askChoiceOf } from '@shared/ask-choice'
import type { RemoteDialogRequest } from '@shared/types'
import { confirmDialogActions } from '../session-state'
import type { DialogResponse } from '../lib/api'

interface DialogCardProps {
  dialog: RemoteDialogRequest
  busy: boolean
  onAnswer: (response: DialogResponse) => void
}

/**
 * A blocking extension question, docked above the composer.
 *
 * It answers Pi's own request id, so the card is one deliberate act: an option
 * sends exactly the string Pi offered (never a rewritten one), and every path —
 * including Cancel — sends something, because a dialog with no answer blocks the
 * agent forever. A `confirm` is resolved through the same helper the old phone
 * page used, so a "Deny"/"取消" first option is never answered as confirmed.
 *
 * A choice's `(Recommended)` marker is the model's, not part of the choice: the
 * row shows the words and a tag, and the answer still sends the string as Pi
 * offered it, marker included.
 */
export function DialogCard({ dialog, busy, onAnswer }: DialogCardProps) {
  const [text, setText] = useState(dialog.prefill ?? '')
  const [pending, setPending] = useState<string | null>(null)

  useEffect(() => {
    setText(dialog.prefill ?? '')
    setPending(null)
  }, [dialog.id, dialog.prefill])

  useEffect(() => {
    if (!busy) setPending(null)
  }, [busy])

  const typed = dialog.method === 'input' || dialog.method === 'editor'

  return (
    <section className="m-dialog-card" data-dialog-card data-method={dialog.method} aria-label={busy ? '正在发送回答…' : 'Pi 在等待你的回答'} aria-busy={busy || undefined}>
      <header className="m-dialog-card__head">
        <MessageCircleQuestion size={16} aria-hidden="true" />
        <h2>{dialog.title || 'Pi 在等待你的回答'}</h2>
      </header>
      {dialog.message ? <p className="m-dialog-card__message">{dialog.message}</p> : null}

      {dialog.method === 'select' && dialog.options ? (
        <div className="m-dialog-card__options">
          {dialog.options.map((option, index) => {
            const choice = askChoiceOf(option)
            const mark = `option:${index}`
            const sending = busy && pending === mark
            return (
              <button
                key={`${index}:${option}`}
                type="button"
                className="m-dialog-card__option"
                data-dialog-option
                data-recommended={choice.recommended || undefined}
                disabled={busy}
                aria-busy={sending || undefined}
                onClick={() => {
                  if (busy) return
                  setPending(mark)
                  onAnswer({ value: option })
                }}
              >
                <span className="m-dialog-card__option-label">{sending ? `${choice.label} · 发送中…` : choice.label}</span>
                {choice.recommended ? <span className="m-dialog-card__option-rec">推荐</span> : null}
              </button>
            )
          })}
          <button
            type="button"
            className="m-dialog-card__option m-dialog-card__option--muted"
            disabled={busy}
            aria-busy={(busy && pending === 'cancel') || undefined}
            onClick={() => {
              if (busy) return
              setPending('cancel')
              onAnswer({ cancelled: true })
            }}
          >
            {busy && pending === 'cancel' ? '发送中…' : '取消'}
          </button>
        </div>
      ) : null}

      {dialog.method === 'confirm' ? (
        <div className="m-dialog-card__options">
          {confirmDialogActions(dialog.options).map((action, index) => (
            <button
              key={`${action.label}-${index}`}
              type="button"
              className="m-dialog-card__option"
              data-dialog-option
              disabled={busy}
              aria-busy={(busy && pending === `confirm:${index}`) || undefined}
              onClick={() => {
                if (busy) return
                setPending(`confirm:${index}`)
                onAnswer(action.response)
              }}
            >
              {busy && pending === `confirm:${index}` ? `${action.label} · 发送中…` : action.label}
            </button>
          ))}
        </div>
      ) : null}

      {typed ? (
        <form
          className="m-dialog-card__form"
          onSubmit={(event) => {
            event.preventDefault()
            if (!text.trim() || busy) return
            setPending('submit')
            onAnswer({ value: text })
          }}
        >
          {dialog.method === 'editor' ? (
            <textarea
              id="remote-dialog-answer"
              name="answer"
              aria-label="回答"
              rows={4}
              maxLength={32_000}
              value={text}
              disabled={busy}
              placeholder={dialog.placeholder || '输入回答…'}
              onChange={(event) => setText(event.target.value)}
            />
          ) : (
            <input
              id="remote-dialog-answer"
              name="answer"
              aria-label="回答"
              type="text"
              maxLength={2_000}
              value={text}
              disabled={busy}
              placeholder={dialog.placeholder || '输入回答…'}
              onChange={(event) => setText(event.target.value)}
            />
          )}
          <div className="m-dialog-card__actions">
            <button
              type="button"
              className="m-button m-button--ghost"
              disabled={busy}
              aria-busy={(busy && pending === 'cancel') || undefined}
              onClick={() => {
                if (busy) return
                setPending('cancel')
                onAnswer({ cancelled: true })
              }}
            >
              {busy && pending === 'cancel' ? '发送中…' : '取消'}
            </button>
            <button
              type="submit"
              className="m-button m-button--primary"
              disabled={busy || !text.trim()}
              aria-busy={(busy && pending === 'submit') || undefined}
            >
              {busy && pending === 'submit' ? '发送中…' : '发送'}
            </button>
          </div>
        </form>
      ) : null}
    </section>
  )
}
