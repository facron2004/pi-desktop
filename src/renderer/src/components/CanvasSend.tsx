import { memo, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FileText, MessageCircle, Send, Type, X } from 'lucide-react'
import { useDialogFocus } from '../hooks/useDialogFocus'
import { canvasSubmission } from '../lib/canvas-prompt'
import { isPicture, type CanvasItem } from '../lib/image-canvas'
import { useT } from '../lib/i18n'
import { draftKeyOf, resolveEffectiveSessionModel, useAppStore } from '../store/useAppStore'

const ItemPreview = memo(function ItemPreview({ item }: { item: CanvasItem }) {
  const t = useT()
  const image = useRef<HTMLImageElement>(null)
  useLayoutEffect(() => {
    if (!isPicture(item) || !image.current) return
    const url = URL.createObjectURL(item.blob)
    image.current.src = url
    return () => URL.revokeObjectURL(url)
  }, [item])
  if (isPicture(item)) return <><img ref={image} alt="" /><span>{item.name}</span></>
  if (item.kind === 'file') return <><FileText size={17} /><span>{item.path || item.name}</span></>
  if (item.kind === 'text') return <><Type size={17} /><span>{item.text}</span></>
  return (
    <>
      <MessageCircle size={17} />
      <span>{item.resolved ? t('Resolved comment') + ' · ' : ''}{item.messages.join('\n↳ ')}</span>
    </>
  )
})

export function CanvasSend({ items, onClose, onSent }: {
  items: CanvasItem[]
  onClose: () => void
  onSent: () => void
}) {
  const t = useT()
  const dialog = useRef<HTMLDivElement>(null)
  const [included, setIncluded] = useState(() => new Set(items.map((item) => item.id)))
  const [instruction, setInstruction] = useState('')
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const busy = useRef(false)
  const target = useRef(useAppStore.getState().clientKey)
  const streaming = useAppStore((state) => state.isStreaming)
  const modelTextOnly = useAppStore((state) => {
    const model = resolveEffectiveSessionModel(state, undefined, state.models)
    // The saved-model fallback has an empty API and a fresh ['text'] array.
    // Only a real model record tells us which inputs this session accepts.
    return Boolean(model?.api && model.input?.length && !model.input.includes('image'))
  })
  const selected = items.filter((item) => included.has(item.id))
  const textOnly = modelTextOnly && selected.some(isPicture)
  useDialogFocus(dialog, () => { if (!busy.current) onClose() })

  async function send() {
    if (busy.current || !selected.length || textOnly) return
    busy.current = true
    setSending(true)
    setError('')
    try {
      const submission = await canvasSubmission(selected, instruction, t)
      const state = useAppStore.getState()
      if (!dialog.current) return
      if (target.current !== state.clientKey || state.hydratingSessionFile) {
        setError(t('The chat changed. Reopen the selection to send it.'))
        return
      }
      if (state.status.phase !== 'ready' && state.status.phase !== 'starting') {
        setError(t('Could not send the selection. Try again.'))
        return
      }
      const accepted = await state.submitComposerDraft(draftKeyOf(state), submission)
      if (!accepted) {
        setError(t('Could not send the selection. Try again.'))
        return
      }
      if (dialog.current) {
        state.showToast(t(state.isStreaming ? 'Queued for the next turn in main chat' : 'Sent to main chat'))
        onSent()
      }
    } catch (reason) {
      setError(reason instanceof Error ? t(reason.message) : t('Could not send the selection. Try again.'))
    } finally {
      busy.current = false
      setSending(false)
    }
  }

  return createPortal(
    <div className="modal-layer" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy.current && !sending) onClose()
    }} onPaste={(event) => event.stopPropagation()}
      onDrop={(event) => { event.preventDefault(); event.stopPropagation() }}>
      <div className="canvas-send" role="dialog" ref={dialog} aria-modal="true"
        aria-label={t('Send to AI')} tabIndex={-1} onKeyDown={(event) => {
          event.stopPropagation()
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
            event.preventDefault()
            void send()
          }
        }}>
        <header>
          <strong>{t('Send to AI')}</strong>
          <span>{selected.length} / {items.length}</span>
          <button className="icon-btn" type="button" disabled={sending} onClick={onClose} aria-label={t('Close')}>
            <X size={16} />
          </button>
        </header>
        <div className="canvas-send__items">
          {items.map((item) => (
            <label key={item.id}>
              <input type="checkbox" checked={included.has(item.id)} disabled={sending}
                onChange={() => {
                  const next = new Set(included)
                  if (next.has(item.id)) next.delete(item.id)
                  else next.add(item.id)
                  setIncluded(next)
                  setError('')
                }} />
              <ItemPreview item={item} />
            </label>
          ))}
        </div>
        <textarea autoFocus rows={3} value={instruction} disabled={sending}
          aria-label={t('Prompt for main chat')} placeholder={t('Review the selection and suggest next steps.')}
          onChange={(event) => setInstruction(event.target.value)} />
        {textOnly || error ? (
          <div role="alert">{textOnly ? t('Choose a model with image input or deselect the images.') : t(error)}</div>
        ) : null}
        <footer>
          <small>{t(streaming ? 'Queue in main chat' : 'Current main chat')}</small>
          <button type="button" className="btn btn--primary btn--sm"
            disabled={sending || selected.length === 0 || Boolean(textOnly)} onClick={() => void send()}>
            <Send size={14} />{t(sending ? 'Sending…' : 'Send')}
          </button>
        </footer>
      </div>
    </div>,
    document.body
  )
}
