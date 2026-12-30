import { useEffect, useRef, useState } from 'react'
import { Check, ExternalLink, MessageCircle, RotateCcw, X } from 'lucide-react'
import type { CanvasComment, CanvasFile, CanvasText, Point, View } from '../lib/image-canvas'
import { fileCaption, makeText } from '../lib/image-canvas-io'
import { useT } from '../lib/i18n'
import { openProducedFile } from '../lib/open-artifact'
import { FileIcon } from './FileIcon'
import { ColorButton } from './ColorPicker'

export type Note = CanvasText | CanvasComment

export function openCanvasFile(item: CanvasFile) {
  if (item.path) {
    openProducedFile(item.name, item.path)
  } else if (item.blob) {
    const url = URL.createObjectURL(item.blob)
    const link = document.createElement('a')
    link.href = url
    link.download = item.name
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

export function CanvasLabel({ item, zoom, selected, onOpen }: {
  item: Note | CanvasFile
  zoom: number
  selected: boolean
  onOpen: () => void
}) {
  const t = useT()
  const isComment = item.kind === 'comment'
  const action = item.kind === 'file' ? (item.blob ? 'Save a copy' : 'Open file')
    : isComment ? 'Comment' : 'Edit text'
  const label = t(action) + ' · ' + (item.kind === 'file' ? item.path || item.name : item.name)
  return (
    <button type="button" className={`image-canvas__label image-canvas__${item.kind}`}
      data-item={item.id} data-selected={selected}
      data-resolved={isComment && item.resolved || undefined}
      title={label} aria-label={label}
      onClick={(event) => { if (event.detail === 0) onOpen() }}
      style={{
        left: item.x * zoom, top: item.y * zoom, width: item.width, height: item.height,
        transform: isComment ? 'translate(-12%, -88%)' : `scale(${zoom})`
      }}>
      {isComment ? (
        item.resolved ? <Check size={16} /> : <MessageCircle size={16} />
      ) : item.kind === 'file' ? (
        <>
          <FileIcon name={item.name} size={26} />
          <span><strong>{item.name}</strong><small>{fileCaption(item)}</small></span>
          <ExternalLink size={14} />
        </>
      ) : (
        <span style={{ fontSize: item.fontSize, color: item.color }}>{item.lines.join('\n')}</span>
      )}
    </button>
  )
}

export interface EditorTarget extends Point {
  kind: 'comment' | 'text'
  item?: Note
  parent?: string
  initial?: string
}

export function NoteEditor({ target, view, onSave, onClose, onFallbackFocus }: {
  target: EditorTarget
  view: View
  onSave: (item: Note) => void
  onClose: () => void
  onFallbackFocus?: () => void
}) {
  const t = useT()
  const { item, kind, x, y, parent } = target
  const thread = item?.kind === 'comment' ? item : undefined
  const label = item?.kind === 'text' ? item : undefined
  const [value, setValue] = useState(label?.text ?? target.initial ?? '')
  const [fontSize, setFontSize] = useState(label?.fontSize ?? 20)
  const [color, setColor] = useState(label?.color ?? '#202631')
  const dialog = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const replies = useRef<HTMLDivElement>(null)
  const fallbackRef = useRef(onFallbackFocus)
  fallbackRef.current = onFallbackFocus
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const node = dialog.current
    return () => {
      const active = document.activeElement
      if (active && active !== document.body && node && !node.contains(active)) return
      if (opener?.isConnected) opener.focus({ preventScroll: true })
      else fallbackRef.current?.()
    }
  }, [])
  useEffect(() => {
    input.current?.focus({ preventScroll: true })
    if (replies.current) replies.current.scrollTop = replies.current.scrollHeight
  }, [thread?.messages.length])
  const title = t(kind === 'comment' ? 'Comment' : label ? 'Edit text' : 'Add text')
  const submit = () => {
    const text = value.trim()
    if (!text) return
    if (kind === 'text') {
      const next = makeText(target, text, fontSize, color)
      onSave({ ...next, id: label?.id ?? next.id, parent })
    } else {
      const comment: CanvasComment = thread ?? {
        kind: 'comment', id: crypto.randomUUID(), parent, x, y, width: 28, height: 28,
        messages: [], resolved: false, name: text
      }
      onSave({ ...comment, messages: [...comment.messages, text], resolved: false })
    }
  }
  const dx = (x - view.x) * view.zoom
  const dy = (y - view.y) * view.zoom
  return (
    <div ref={dialog} className="canvas-note" role="dialog" aria-label={title} tabIndex={-1}
      style={{
        left: `clamp(8px, calc(50% + ${dx - 26}px), 100% - 304px)`,
        ...(dy > 20
          ? { bottom: `clamp(8px, calc(50% - ${dy}px + 32px), min(50% + 12px, max(8px, 100% - 228px)))` }
          : { top: `clamp(8px, calc(50% + ${dy}px + 10px), min(50% + 12px, max(8px, 100% - 228px)))` })
      }}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
        // A portaled popover opened from inside this editor (such as the text
        // color picker) owns keyboard navigation and Escape while it is open.
        if (dialog.current?.querySelector('.popover-wrap [aria-expanded="true"]')) return
        if (event.key === 'Escape') {
          event.preventDefault()
          onClose()
          return
        }
        if (event.key === 'Tab' && dialog.current) {
          const focusable = Array.from(dialog.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])'
          )).filter((el) => el.getClientRects().length > 0)
          if (!focusable.length) {
            event.preventDefault()
            dialog.current.focus()
            return
          }
          const first = focusable[0]
          const last = focusable[focusable.length - 1]
          const active = document.activeElement
          if (event.shiftKey && (active === first || active === dialog.current || !dialog.current.contains(active))) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && (active === last || active === dialog.current || !dialog.current.contains(active))) {
            event.preventDefault()
            first.focus()
          }
          return
        }
        if (event.key === 'Enter' && event.target === input.current && !event.shiftKey &&
          (kind === 'comment' || event.ctrlKey || event.metaKey)) {
          event.preventDefault()
          submit()
        }
      }}>
      <div className="canvas-note__row">
        <strong>{title}</strong>
        {thread ? (
          <button type="button" className="btn btn--sm"
            onClick={() => onSave({ ...thread, resolved: !thread.resolved })}>
            {thread.resolved ? <RotateCcw size={13} /> : <Check size={13} />}
            {t(thread.resolved ? 'Reopen' : 'Resolve')}
          </button>
        ) : null}
        <button type="button" className="icon-btn" aria-label={t('Close')} onClick={onClose}>
          <X size={15} />
        </button>
      </div>
      {thread ? (
        <div className="canvas-note__messages" ref={replies}>
          {thread.messages.map((text, index) => <p key={index}>{text}</p>)}
        </div>
      ) : null}
      <textarea ref={input} rows={kind === 'text' ? 3 : 2} maxLength={4000}
        aria-label={t(thread ? 'Reply' : kind === 'comment' ? 'Comment' : 'Text')}
        placeholder={t(thread ? 'Reply' : kind === 'comment' ? 'Add a comment' : 'Enter text')}
        value={value} onChange={(event) => setValue(event.target.value)} />
      <div className="canvas-note__row">
        {kind === 'text' ? (
          <>
            <ColorButton label={t('Text color')} value={color} onChange={setColor} />
            <select aria-label={t('Text size')} value={fontSize}
              onChange={(event) => setFontSize(Number(event.target.value))}>
              {[14, 16, 20, 24, 32, 40, 48].map((n) => <option key={n} value={n}>{n} px</option>)}
            </select>
          </>
        ) : <small>{t('Local until sent to AI')}</small>}
        <button type="button" className="btn btn--sm btn--primary" disabled={!value.trim()} onClick={submit}>
          {t(kind === 'text' ? 'Save' : thread ? 'Reply' : 'Post comment')}
        </button>
      </div>
    </div>
  )
}
