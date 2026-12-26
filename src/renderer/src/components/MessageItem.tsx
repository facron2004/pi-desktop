import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  CircleAlert,
  CircleCheck,
  Download,
  GitFork,
  Pencil,
  Info,
  TriangleAlert
} from 'lucide-react'
import type { SideChatReference } from '@shared/side-chat'
import type { NoticeItem, UserItem } from '../lib/thread'
import { formatClock } from '../lib/format'
import { Markdown } from './Markdown'
import { ImageButton } from './Lightbox'
import { useT } from '../lib/i18n'
import { stripImageAnnotations } from '../lib/message-text'
import { useAppStore } from '../store/useAppStore'
import { readMessageOpen, readProcessOpen, writeMessageOpen, writeProcessOpen } from '../lib/view-state'
import { mayOverflowPromptFold, promptOverflows, USER_PROMPT_FOLD_LINES } from '../lib/user-prompt-fold'
import { useConversationValue } from '../hooks/useConversationValue'
import { useThreadEnv } from './conversation/ThreadEnvContext'
import { SideChatRefChip } from './side-chat/SideChatRefChip'

const promptResizeCallbacks = new WeakMap<Element, Set<() => void>>()
let sharedPromptResizeObserver: ResizeObserver | null = null

function observePromptResize(elements: readonly Element[], callback: () => void): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {}
  if (!sharedPromptResizeObserver) {
    sharedPromptResizeObserver = new ResizeObserver((entries) => {
      const invoked = new Set<() => void>()
      for (let index = 0; index < entries.length; index += 1) {
        const callbacks = promptResizeCallbacks.get(entries[index].target)
        if (!callbacks) continue
        for (const fn of callbacks) {
          if (invoked.has(fn)) continue
          invoked.add(fn)
          fn()
        }
      }
    })
  }
  const observer = sharedPromptResizeObserver
  for (const element of elements) {
    let set = promptResizeCallbacks.get(element)
    if (!set) {
      set = new Set()
      promptResizeCallbacks.set(element, set)
      observer.observe(element)
    }
    set.add(callback)
  }
  return () => {
    for (const element of elements) {
      const set = promptResizeCallbacks.get(element)
      if (!set) continue
      set.delete(callback)
      if (set.size === 0) {
        promptResizeCallbacks.delete(element)
        observer.unobserve(element)
      }
    }
  }
}

export const UserMessage = memo(function UserMessage({
  item,
  onCopy,
  copied,
  onEdit,
  onFork,
  onCancelEdit,
  onSubmitEdit,
  editing
}: {
  item: UserItem
  onCopy: (id: string, text: string) => void
  copied: string | null
  onEdit?: (item: UserItem) => void
  /** Start a new conversation before this prompt, with it back in the box. */
  onFork?: (item: UserItem) => void
  /** Leave the in-place editor without touching the conversation. */
  onCancelEdit?: () => void
  /** Send the edited prompt again, on the session it belongs to. */
  onSubmitEdit?: (item: UserItem, text: string) => void | Promise<unknown>
  /** This message is being edited in place. */
  editing?: boolean
}) {
  const t = useT()
  const { language, threadKey } = useThreadEnv()
  const clockLanguage = language === 'zh-CN' ? 'zh-CN' : 'en'
  const sideRefs = (item as UserItem & { sideRefs?: SideChatReference[] }).sideRefs
  // A long prompt keeps a fixed height and offers the rest behind one control.
  // The reader pasted a brief, not a second page: an uncapped bubble pushed
  // every answer below it off the screen (a real 1 000-line PRD did), so the
  // body clamps to `--user-msg-fold-lines` lines. The expansion is a view
  // preference, so it lives in view-state with the process fold, and it
  // survives a remount the way every other expansion in the stream does.
  const [promptOpen, setPromptOpen] = useConversationValue(
    `${threadKey}\0prompt-fold\0${item.id}`,
    () => readMessageOpen(threadKey, item.id) === true
  )
  const [promptOverflowing, setPromptOverflowing] = useState(false)
  const promptBodyRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (editing || !item.text || !mayOverflowPromptFold(item.text)) {
      setPromptOverflowing(false)
      return
    }
    const body = promptBodyRef.current
    const text = body?.querySelector<HTMLElement>('.md')
    if (!body || !text) return
    // The cap is the stylesheet's (line count × the bubble's line box), so a
    // font-scale preset keeps the same number of visible lines. `offsetHeight`
    // is the content's own box, unclamped by the body's `max-height`, which is
    // what makes this measurement right in both states.
    const measure = () => {
      // Never force Blink to unlock an off-screen `content-visibility: auto`
      // turn just to measure a prompt the reader has not scrolled to yet.
      if (
        typeof body.checkVisibility === 'function' &&
        !body.checkVisibility({ contentVisibilityAuto: true })
      ) {
        return
      }
      const lineHeight = Number.parseFloat(getComputedStyle(text).lineHeight)
      setPromptOverflowing(promptOverflows(text.offsetHeight, lineHeight))
    }
    measure()
    // The prompt is static once sent, but its width follows the panel and the
    // reader's font size, and a Markdown picture can finish loading later.
    const stopResize = observePromptResize([text, body], measure)
    const turn = body.closest<HTMLElement>('.turn:not([data-live="true"])')
    const onVisibility = (event: Event) => {
      if ((event as Event & { skipped?: boolean }).skipped === false) measure()
    }
    turn?.addEventListener('contentvisibilityautostatechange', onVisibility)
    return () => {
      stopResize()
      turn?.removeEventListener('contentvisibilityautostatechange', onVisibility)
    }
  }, [editing, item.text])
  const togglePrompt = () => {
    const next = !promptOpen
    setPromptOpen(next)
    writeMessageOpen(threadKey, item.id, next ? true : undefined)
  }
  // The editor obeys the reader's send shortcut, the same setting the composer
  // does, so a reader who sends with Ctrl+Enter does not send by accident here.
  /**
   * The in-place editor's own text.
   *
   * Editing a sent prompt happens where the prompt is: opening the editor
   * changes nothing in the session, Cancel puts the message back, and only Send
   * rewinds the branch and sends the edited text. The old flow rewound on the
   * pencil press and moved the prompt to the composer, so a click — even a
   * mistaken one — hid every later message before the reader had decided
   * anything.
   */
  const [draft, setDraft] = useState(item.text)
  const [sending, setSending] = useState(false)
  const editorRef = useRef<HTMLTextAreaElement>(null)
  const editButtonRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!editing) {
      setSending(false)
      return
    }
    setDraft(item.text)
    const input = editorRef.current
    if (!input) return
    // Open on the existing prompt, caret at its end, ready to type.
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
  }, [editing, item.text])
  const closeEditor = () => {
    // A send already rewinding the branch is not a Cancel: closing here would
    // hide the editor while the write is still going.
    if (sending) return
    onCancelEdit?.()
    // Escape and Cancel both close the editor; the keyboard returns to the
    // control that opened it (the row is repainted after this state change).
    requestAnimationFrame(() => editButtonRef.current?.focus())
  }
  const submitEdit = () => {
    if (!onSubmitEdit || sending) return
    const text = draft.trim()
    if (!text && item.images.length === 0) return
    setSending(true)
    void Promise.resolve(onSubmitEdit(item, text)).finally(() => setSending(false))
  }
  return (
    <div
      className="user-msg"
      data-search-chunk={item.id}
      // An interjection that Pi is holding reads as sent: the agent has it and
      // will read it at its next step, and the composer is already empty. Only
      // a prompt still on its way to Pi (a folder waiting behind another
      // conversation) is the bubble that has to admit it has not arrived.
      data-pending={item.pending && !item.steering ? 'true' : undefined}
      data-editing={editing ? 'true' : undefined}
    >
      <div className="user-msg__content">
        <div className="user-msg__bubble">
          {sideRefs && sideRefs.length > 0 ? (
            <div className="user-msg__refs">
              {sideRefs.map((ref) => (
                <SideChatRefChip key={ref.id} reference={ref} compact />
              ))}
            </div>
          ) : null}
          {item.images.length > 0 ? (
            <div className="user-msg__images" data-count={item.images.length}>
              {item.images.map((image, index) => (
                <ImageButton
                  key={`${item.id}-${index}`}
                  // The picture itself, not a mark: the bubble is where the
                  // reader checks what they sent. The strip bounds the
                  // thumbnail so it cannot push the prompt off the screen, and
                  // the click still opens the whole picture.
                  src={`data:${image.mimeType};base64,${image.data}`}
                  alt="attachment"
                  inline={{ data: image.data, mimeType: image.mimeType }}
                />
              ))}
            </div>
          ) : null}
          {editing ? (
            <div className="user-msg__editor">
              <textarea
                ref={editorRef}
                className="user-msg__editor-input"
                value={draft}
                rows={1}
                spellCheck={false}
                aria-label={t('Edit message')}
                disabled={sending}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    closeEditor()
                    return
                  }
                  // Enter sends under the composer's own send setting, and
                  // Shift+Enter is always a new line: this box is one prompt's
                  // editor, not the chat box at the bottom.
                  if (event.key !== 'Enter' || event.shiftKey) return
                  const sendShortcut = useAppStore.getState().settings.sendShortcut ?? 'enter'
                  const withModifier = event.ctrlKey || event.metaKey
                  const sends =
                    sendShortcut === 'ctrlEnter' ? withModifier : !withModifier && !event.altKey
                  if (!sends) return
                  event.preventDefault()
                  submitEdit()
                }}
              />
              <div className="user-msg__editor-actions">
                <button type="button" className="btn btn--sm" disabled={sending} onClick={closeEditor}>
                  {t('Cancel')}
                </button>
                <button
                  type="button"
                  className="btn btn--sm btn--primary"
                  onClick={submitEdit}
                  disabled={sending || (!draft.trim() && item.images.length === 0)}
                  aria-busy={sending || undefined}
                >
                  {t(sending ? 'Sending…' : 'Send')}
                </button>
              </div>
            </div>
          ) : item.text ? (
            <>
              <div
                className="user-msg__body"
                ref={promptBodyRef}
                data-open={promptOpen ? 'true' : undefined}
                data-fold={promptOverflowing ? 'true' : undefined}
                // The stylesheet's cap reads this number, and the measurement
                // uses the same constant, so the two cannot drift.
                style={{ '--user-msg-fold-lines': String(USER_PROMPT_FOLD_LINES) } as CSSProperties}
              >
                {/* A prompt is quoted, not written: the lines the reader typed
                    are the lines the bubble shows. A reply keeps the standard
                    Markdown reading, where one newline inside a paragraph is a
                    space. */}
                <Markdown breaks>
                  {item.images.length > 0 ? stripImageAnnotations(item.text) : item.text}
                </Markdown>
              </div>
              {promptOverflowing ? (
                <button
                  type="button"
                  className="user-msg__fold"
                  aria-expanded={promptOpen}
                  onClick={togglePrompt}
                >
                  <ChevronDown size={12} className="caret" data-open={promptOpen} aria-hidden="true" />
                  {t(promptOpen ? 'Show less' : 'Show more')}
                </button>
              ) : null}
            </>
          ) : null}
        </div>
        {editing ? null : (
          <div className="user-msg__actions">
            {/* A prompt that Pi has not taken yet can be waiting for another
                conversation's run in the same folder. Saying so keeps the empty
                composer from reading as "nothing was sent". An interjection is
                not that: Pi holds it for the run it interrupted, so it carries
                the moment it was written. */}
            {item.pending && !item.steering ? (
              <span className="user-msg__pending" role="status">
                {t('Waiting to send')}
              </span>
            ) : (
              <span className="user-msg__time">{formatClock(item.timestamp, undefined, clockLanguage)}</span>
            )}
            {item.pending ? null : (
              <>
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() => onCopy(item.id, item.text)}
                  aria-label={t(copied === item.id ? 'Copied' : 'Copy your message')}
                >
                  {copied === item.id ? <Check size={12} /> : <Copy size={12} />}
                </button>
                {onFork ? (
                  <button
                    type="button"
                    className="ghost-btn ghost-btn--fork"
                    onClick={() => onFork(item)}
                    aria-label={t('Fork from this prompt')}
                  >
                    <GitFork size={12} />
                  </button>
                ) : null}
                {onEdit ? (
                  <button
                    type="button"
                    ref={editButtonRef}
                    className="ghost-btn ghost-btn--edit"
                    onClick={() => onEdit(item)}
                    disabled={editing}
                    aria-label={t('Edit message')}
                  >
                    <Pencil size={12} />
                  </button>
                ) : null}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
})

/**
 * The assistant text moved to `conversation/StreamingText` so the document
 * block has its own module. The old export name stays: callers and the thread
 * import `AssistantText` from here.
 */
export { StreamingText as AssistantText } from './conversation/StreamingText'

/**
 * A picture the model produced.
 *
 * Some models answer with an image instead of text. It arrives as base64 in
 * the message, so it can be shown and written to disk without a round trip.
 */
export const AssistantImage = memo(function AssistantImage({ data, mimeType, blockKey }: { data: string; mimeType: string; blockKey?: string }) {
  const [saved, setSaved] = useState(false)
  const [saving, setSaving] = useState(false)
  const t = useT()

  const save = async () => {
    if (saving) return
    setSaving(true)
    try {
      const path = await window.pi.fs.saveImage(data, mimeType)
      if (!path) return
      setSaved(true)
      window.setTimeout(() => setSaved(false), 1600)
    } catch {
      /* the user may have cancelled the dialog */
    } finally {
      setSaving(false)
    }
  }

  return (
    <figure className="assistant__image" data-search-chunk={blockKey}>
      <ImageButton
        src={`data:${mimeType};base64,${data}`}
        alt={t('The picture the model produced')}
        inline={{ data, mimeType }}
      />
      <figcaption>
        <button
          type="button"
          className="ghost-btn"
          onClick={() => void save()}
          disabled={saving}
          aria-busy={saving || undefined}
        >
          {saved ? <Check size={12} /> : <Download size={12} />}
          {saving ? t('Saving…') : saved ? t('Saved') : t('Save')}
        </button>
      </figcaption>
    </figure>
  )
})

export const ThinkingBlock = memo(
  function ThinkingBlock({
    rowId,
    parts,
    streaming
  }: {
    /** Identity of this stretch (the assistant message and block it started at). */
    rowId: string
    parts: string[]
    streaming?: boolean
  }) {
    const t = useT()
    const { threadKey } = useThreadEnv()
    const disclosureKey = `thinking-${rowId}`
    const bodyId = useId()
    const [open, setOpen] = useConversationValue(
      `${threadKey}\0${disclosureKey}`,
      () => readProcessOpen(threadKey, disclosureKey) === true
    )

    const toggle = () => {
      const next = !open
      setOpen(next)
      writeProcessOpen(threadKey, disclosureKey, next ? true : undefined)
    }
    // Each reasoning step is its own paragraph, so the gap between steps is the
    // block's own spacing instead of the full blank line a `pre-wrap` `\n\n`
    // reserves. Blank lines inside one step are split too: Pi sometimes delivers
    // a whole stretch of reasoning as one block. Defer splitting while collapsed
    // so long hidden reasoning does not burn CPU on every streamed frame.
    const paragraphs = useMemo(
      () =>
        open
          ? parts
              .flatMap((part) => part.split(/\n[ \t]*\n/))
              .map((paragraph) => paragraph.trim())
              .filter(Boolean)
          : [],
      [open, parts]
    )
    return (
      <div className="thinking" data-open={open} data-streaming={streaming ? 'true' : undefined}>
        <button
          type="button"
          className="thinking__head"
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          onClick={toggle}
        >
          <ChevronRight size={13} className="caret" data-open={open} aria-hidden="true" />
          <span className="thinking__title">{t('Thinking content')}</span>
        </button>
        {open ? (
          <div className="thinking__body" id={bodyId} role="region" aria-label={t('Thinking content')} tabIndex={0}>
            {paragraphs.map((paragraph, index) => (
              <p key={index} className="thinking__text">{paragraph}</p>
            ))}
          </div>
        ) : null}
      </div>
    )
  },
  (previous, next) =>
    previous.rowId === next.rowId &&
    previous.streaming === next.streaming &&
    previous.parts.length === next.parts.length &&
    previous.parts.every((part, index) => part === next.parts[index])
)

const NOTICE_ICONS = {
  info: Info,
  warn: TriangleAlert,
  error: CircleAlert,
  success: CircleCheck
} as const

export const NoticeMessage = memo(function NoticeMessage({ item }: { item: NoticeItem }) {
  const t = useT()
  const Icon = NOTICE_ICONS[item.level]
  return (
    <div
      className={item.source === 'retry' ? 'notice notice--retry' : 'notice'}
      data-level={item.level}
      title={t(item.text)}
    >
      <Icon size={14} className="notice__icon" aria-hidden="true" />
      <span className="notice__text">{t(item.text)}</span>
    </div>
  )
})
