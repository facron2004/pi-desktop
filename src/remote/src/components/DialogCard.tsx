import { useEffect, useRef, useState } from 'react'
import { MessageCircleQuestion } from 'lucide-react'
import { askChoiceOf } from '@shared/ask-choice'
import type { RemoteDialogRequest } from '@shared/types'
import { confirmDialogActions } from '../session-state'
import type { DialogResponse } from '../lib/api'

interface DialogCardProps {
  dialog: RemoteDialogRequest
  /** Total open blocking questions queued for this conversation. */
  queueCount?: number
  busy: boolean
  onAnswer: (response: DialogResponse) => void
}

/**
 * A blocking extension question, docked on the composer.
 *
 * It answers Pi's own request id, so the card is one deliberate act: an option
 * sends exactly the string Pi offered (never a rewritten one), and every path —
 * including Cancel — sends something, because a dialog with no answer blocks the
 * agent forever. A `confirm` is resolved through the same helper the old phone
 * page used, so a "Deny"/"取消" first option is never answered as confirmed.
 *
 * A `select` also offers the reader's own words below its choices. Pi resolves
 * the dialog with whatever string comes back, so an answer outside the list is
 * a real answer, not a cancellation — the desktop's docked card has the same
 * door, and typing clears the picked option so only one answer is ever shown.
 *
 * A choice's `(Recommended)` marker is the model's, not part of the choice: the
 * row shows the words and a tag, and the answer still sends the string as Pi
 * offered it, marker included.
 */
export function DialogCard({ dialog, queueCount = 1, busy, onAnswer }: DialogCardProps) {
  const cardRef = useRef<HTMLElement>(null)
  const [text, setText] = useState(dialog.prefill ?? '')
  const [pending, setPending] = useState<string | null>(null)
  const [picked, setPicked] = useState<number | null>(null)
  const [typed, setTyped] = useState('')

  // A question arrives while the reader may be typing; nothing else on the
  // page says it did. Move the keyboard into the card (it is behind the
  // composer in DOM order, so Tab would never reach it) and hand it back to
  // the composer when the card goes away and nothing else took it.
  useEffect(() => {
    cardRef.current?.focus()
  }, [dialog.id])

  useEffect(() => {
    return () => {
      requestAnimationFrame(() => {
        if (document.querySelector('[data-dialog-card]')) return
        const active = document.activeElement
        if (active && active !== document.body) return
        ;(document.getElementById('remote-composer') as HTMLTextAreaElement | null)?.focus()
      })
    }
  }, [])

  useEffect(() => {
    setText(dialog.prefill ?? '')
    setPending(null)
    setPicked(null)
    setTyped('')
  }, [dialog.id, dialog.prefill])

  useEffect(() => {
    if (!busy) setPending(null)
  }, [busy])

  const typedMethod = dialog.method === 'input' || dialog.method === 'editor'
  const choice = dialog.method === 'select'

  return (
    <section
      ref={cardRef}
      className="m-dialog-card"
      data-dialog-card
      data-method={dialog.method}
      tabIndex={-1}
      aria-label={busy ? '正在发送回答…' : 'Pi 在等待你的回答'}
      aria-busy={busy || undefined}
    >
      <div className="m-sr-only" role="status" aria-live="assertive" aria-atomic="true">
        {`Pi 在等待你的回答${dialog.title ? `：${dialog.title}` : ''}`}
      </div>
      <header className="m-dialog-card__head">
        <MessageCircleQuestion size={16} aria-hidden="true" />
        <h2>{dialog.title || 'Pi 在等待你的回答'}</h2>
        {queueCount > 1 ? (
          <span className="m-dialog-card__queue" aria-label={`还有 ${queueCount} 个问题待回答`}>
            1 / {queueCount}
          </span>
        ) : null}
      </header>
      <div className="m-dialog-card__scroll">
      {dialog.summary ? (
        <p className="m-dialog-card__summary" data-dialog-summary>{dialog.summary}</p>
      ) : null}
      {dialog.message ? <p className="m-dialog-card__message">{dialog.message}</p> : null}

      {choice ? (
        <>
          {dialog.options && dialog.options.length > 0 ? (
            <div className="m-dialog-card__options">
              {dialog.options.map((option, index) => {
                const ask = askChoiceOf(option)
                const mark = `option:${index}`
                const sending = busy && pending === mark
                return (
                  <button
                    key={`${index}:${option}`}
                    type="button"
                    className="m-dialog-card__option"
                    data-dialog-option
                    data-recommended={ask.recommended || undefined}
                    data-picked={picked === index || undefined}
                    disabled={busy}
                    aria-busy={sending || undefined}
                    onClick={() => {
                      if (busy) return
                      setPicked(index)
                      setTyped('')
                      setPending(mark)
                      onAnswer({ value: option })
                    }}
                  >
                    <span className="m-dialog-card__number" aria-hidden="true">{index + 1}</span>
                    <span className="m-dialog-card__option-label">
                      {sending ? `${ask.label} · 发送中…` : ask.label}
                    </span>
                    {ask.recommended ? <span className="m-dialog-card__option-rec">推荐</span> : null}
                  </button>
                )
              })}
            </div>
          ) : null}

          <form
            className="m-dialog-card__form"
            onSubmit={(event) => {
              event.preventDefault()
              const answer = typed.trim()
              if (!answer || busy) return
              setPicked(null)
              setPending('typed')
              onAnswer({ value: answer })
            }}
          >
            <div className="m-dialog-card__answer" data-active={typed.trim() ? 'true' : undefined}>
              <input
                id="remote-dialog-answer"
                name="answer"
                aria-label="回答"
                type="text"
                maxLength={2_000}
                value={typed}
                disabled={busy}
                placeholder="或写下你的回答…"
                onChange={(event) => {
                  setTyped(event.target.value)
                  setPicked(null)
                }}
              />
              <button type="submit" disabled={busy || !typed.trim()} aria-busy={(busy && pending === 'typed') || undefined}>
                {busy && pending === 'typed' ? '发送中…' : '发送'}
              </button>
            </div>
          </form>
        </>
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
              <span className="m-dialog-card__number" aria-hidden="true">{index + 1}</span>
              <span className="m-dialog-card__option-label">
                {busy && pending === `confirm:${index}` ? `${action.label} · 发送中…` : action.label}
              </span>
            </button>
          ))}
        </div>
      ) : null}

      {typedMethod ? (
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
      </div>
      {choice ? (
        <div className="m-dialog-card__foot">
          <button
            type="button"
            className="m-dialog-card__cancel"
            disabled={busy}
            aria-busy={(busy && pending === 'cancel') || undefined}
            onClick={() => {
              if (busy) return
              setPending('cancel')
              onAnswer({ cancelled: true })
            }}
          >
            {busy && pending === 'cancel' ? '正在取消…' : '取消'}
          </button>
        </div>
      ) : null}
    </section>
  )
}
