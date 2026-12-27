/**
 * One row of the transcript.
 *
 * The phone shows the same projection the desktop does (`ThreadItem`), but a
 * narrow column changes what a row is allowed to say. A tool call is a compact
 * row — icon, verb, object, state, duration — and its arguments and output stay
 * behind a caret, paged by lines rather than mounted whole. Nothing here
 * invents state: `proposed` means "not run", and a finished tool stays finished.
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronRight,
  CircleAlert,
  Copy,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Info,
  ListChecks,
  Pencil,
  Plug,
  Search,
  Terminal,
  X
} from 'lucide-react'
import type { AssistantItem, ThreadItem, ToolItem } from '@renderer/lib/thread'
import { formatReadLineRange, readLineRangeOf } from '@shared/read-range'
import { Markdown } from '../../lib/markdown'
import { copyText } from '../../lib/mobile'
import { formatDuration, formatClock, remoteToolStatusLabel, toolLabel, toolStatusKind } from '../../lib/format'

type MessageImage = { data: string; mimeType: string }

/**
 * The pictures a prompt carried, drawn as pictures.
 *
 * A dashed placeholder that says "1 张图片" told the reader nothing about what
 * they sent; the thumbnail is the receipt. Tapping one opens it full-screen,
 * because a phone's read of a screenshot is the picture itself. The overlay is
 * portalled to `body`: a fixed layer inside the transcript's scroll container
 * would be clipped to it.
 */
export function MessageImages({ images, align }: { images: readonly MessageImage[]; align?: 'start' }) {
  const [preview, setPreview] = useState<MessageImage | null>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const openerRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!preview) {
      const opener = openerRef.current
      if (opener) {
        openerRef.current = null
        if (opener.isConnected) opener.focus({ preventScroll: true })
      }
      return
    }
    if (!dialog) return
    if (!dialog.open) dialog.showModal()
    closeRef.current?.focus({ preventScroll: true })
    return () => {
      if (dialog.open) dialog.close()
    }
  }, [preview])

  if (images.length === 0) return null
  return (
    <>
      <div className="m-msg__images" data-count={images.length} data-align={align}>
        {images.map((image, index) => (
          <button
            key={index}
            type="button"
            className="m-msg__image-button"
            aria-label="查看图片"
            onClick={(event) => {
              openerRef.current = event.currentTarget
              setPreview(image)
            }}
          >
            <img src={`data:${image.mimeType};base64,${image.data}`} alt="图片" loading="lazy" />
          </button>
        ))}
      </div>
      {preview
        ? createPortal(
            <dialog
              ref={dialogRef}
              className="m-lightbox"
              aria-label="图片预览"
              onCancel={(event) => {
                event.preventDefault()
                setPreview(null)
              }}
              onClick={(event) => {
                if (event.target === dialogRef.current) setPreview(null)
              }}
            >
              <img src={`data:${preview.mimeType};base64,${preview.data}`} alt="图片预览" />
              <button
                ref={closeRef}
                type="button"
                className="m-lightbox__close"
                aria-label="关闭图片"
                onClick={() => setPreview(null)}
              >
                <X size={20} aria-hidden="true" />
              </button>
              <span className="m-lightbox__hint" aria-hidden="true">点击空白处关闭</span>
            </dialog>,
            document.body
          )
        : null}
    </>
  )
}

/**
 * Copy this answer's Markdown.
 *
 * The session sheet copies the whole conversation; the one thing a phone does
 * constantly is take one answer somewhere else. It is drawn only on a settled
 * answer with text, because copying half a streamed sentence helps nobody.
 */
function CopyAnswer({ item }: { item: AssistantItem }) {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle')
  // Short-circuit while streaming so 60fps text deltas never filter/join/trim
  // the growing answer only to discard it.
  const text = useMemo(() => {
    if (item.streaming) return ''
    return item.blocks
      .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
      .map((block) => block.text)
      .join('\n\n')
      .trim()
  }, [item.streaming, item.blocks])

  useEffect(() => {
    if (state === 'idle') return
    const timer = setTimeout(() => setState('idle'), 1_600)
    return () => clearTimeout(timer)
  }, [state])

  if (item.streaming || !text) return null
  return (
    <button
      type="button"
      className={
        state === 'done'
          ? 'm-msg__copy m-msg__copy--done'
          : state === 'failed'
            ? 'm-msg__copy m-msg__copy--failed'
            : 'm-msg__copy'
      }
      data-copy-answer
      data-copy-state={state}
      aria-label={state === 'done' ? '已复制回答' : state === 'failed' ? '复制失败' : '复制回答'}
      onClick={() => {
        void copyText(text).then((ok) => setState(ok ? 'done' : 'failed'))
      }}
    >
      {state === 'done' ? (
        <Check size={13} aria-hidden="true" />
      ) : state === 'failed' ? (
        <CircleAlert size={13} aria-hidden="true" />
      ) : (
        <Copy size={13} aria-hidden="true" />
      )}
    </button>
  )
}

const TOOL_PAGE_LINES = 40

function ToolGlyph({ name }: { name: string }) {
  const key = name.toLowerCase()
  const size = 15
  if (key === 'read') return <FileText size={size} aria-hidden="true" />
  if (key === 'write' || key === 'edit') return <Pencil size={size} aria-hidden="true" />
  if (key === 'bash' || key === 'powershell' || key.startsWith('terminal')) return <Terminal size={size} aria-hidden="true" />
  if (key === 'ls') return <FolderOpen size={size} aria-hidden="true" />
  if (key === 'grep' || key === 'find') return <Search size={size} aria-hidden="true" />
  if (key === 'subagent' || key.startsWith('swarm')) return <Bot size={size} aria-hidden="true" />
  if (key === 'generate_image') return <ImageIcon size={size} aria-hidden="true" />
  if (key === 'desktop_todo') return <ListChecks size={size} aria-hidden="true" />
  if (key.startsWith('mcp') || key.includes('__')) return <Plug size={size} aria-hidden="true" />
  return <ChevronRight size={size} aria-hidden="true" />
}

/** The unclipped target of a tool call (full command or path) for expanded inspection. */
function toolFullObject(tool: ToolItem): string {
  const args = tool.args ?? {}
  const pick = (...keys: string[]): string => {
    for (const key of keys) {
      const value = args[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
    return ''
  }
  const object = pick('path', 'file_path', 'filePath', 'command', 'pattern', 'query', 'url', 'description')
  if (!object) return ''
  if (tool.toolName !== 'read') return object
  const range = readLineRangeOf(args, tool.result, {
    error: tool.status === 'error',
    preview: tool.resultTruncated === true,
    details: tool.details
  })
  return range ? `${object} (第 ${formatReadLineRange(range)} 行)` : object
}

/** The line under a verb that says what the call acted on. */
function toolObject(tool: ToolItem): string {
  const full = toolFullObject(tool)
  if (!full) return ''
  return full.length > 80 ? `${full.slice(0, 79)}…` : full
}

function ToolOutputHeader({ target, output }: { target: string; output: string }) {
  const [copyState, setCopyState] = useState<'idle' | 'done' | 'failed'>('idle')
  useEffect(() => {
    if (copyState === 'idle') return
    const timer = setTimeout(() => setCopyState('idle'), 1_600)
    return () => clearTimeout(timer)
  }, [copyState])

  const hasOutput = output.trim().length > 0
  if (!target && !hasOutput) return null
  const label = copyState === 'done' ? '已复制' : copyState === 'failed' ? '失败' : '复制'
  return (
    <div className="m-tool__body-head">
      <span className="m-tool__full-object">{target || '输出'}</span>
      {hasOutput ? (
        <button
          type="button"
          className="m-tool__copy"
          data-copied={copyState === 'done' ? 'true' : undefined}
          data-failed={copyState === 'failed' ? 'true' : undefined}
          aria-label={copyState === 'idle' ? '复制输出' : label}
          onClick={() => void copyText(output).then((ok) => setCopyState(ok ? 'done' : 'failed'))}
        >
          {copyState === 'done' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{label}</span>
        </button>
      ) : null}
    </div>
  )
}

/**
 * Slice the first `limit` newline-separated lines and count total lines without
 * allocating a full `text.split('\n')` array on 100k-line outputs.
 */
function sliceHeadLines(text: string, limit: number): { visible: string; remaining: number } {
  let count = 1
  let cut = -1
  let offset = 0
  while (true) {
    const newline = text.indexOf('\n', offset)
    if (newline < 0) break
    if (count === limit) cut = newline
    count += 1
    offset = newline + 1
  }
  if (cut < 0) return { visible: text, remaining: 0 }
  return { visible: text.slice(0, cut), remaining: count - limit }
}

function PagedText({ text, empty }: { text: string; empty: string }) {
  const [pages, setPages] = useState(1)
  if (!text.trim()) return <p className="m-tool__empty">{empty}</p>
  const { visible, remaining } = sliceHeadLines(text, pages * TOOL_PAGE_LINES)
  return (
    <>
      <pre className="m-tool__output">{visible}</pre>
      {remaining > 0 ? (
        <button type="button" className="m-tool__more" onClick={() => setPages((value) => value + 1)}>
          还有 {remaining} 行 · 加载更多
        </button>
      ) : null}
    </>
  )
}

const ToolRow = memo(function ToolRow({ item }: { item: ToolItem }) {
  const [open, setOpen] = useState(false)
  const kind = toolStatusKind(item.status)
  const object = toolObject(item)
  const fullObject = open ? toolFullObject(item) : ''
  const output = item.progress || item.result || ''
  return (
    <div className="m-tool" data-tool-row data-status={kind} data-open={open || undefined}>
      <button
        type="button"
        className="m-tool__head"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        <span className={`m-tool__icon m-tool__icon--${kind}`} aria-hidden="true">
          <ToolGlyph name={item.toolName} />
        </span>
        <span className="m-tool__title">
          <strong>{toolLabel(item.toolName)}</strong>
          {object ? <span className="m-tool__object">{object}</span> : null}
        </span>
        <span className="m-tool__trail">
          <span className="m-tool__state">{remoteToolStatusLabel(item.status)}</span>
          {item.durationMs ? <span className="m-tool__time">{formatDuration(item.durationMs)}</span> : null}
        </span>
        <ChevronRight size={15} className={open ? 'm-tool__caret m-tool__caret--open' : 'm-tool__caret'} aria-hidden="true" />
      </button>
      {open ? (
        <div className="m-tool__body">
          <ToolOutputHeader target={fullObject} output={output} />
          <PagedText text={output} empty="没有输出。" />
        </div>
      ) : null}
    </div>
  )
})

const ToolCallChip = memo(function ToolCallChip({ name, argsText }: { name: string; argsText?: string }) {
  return (
    <div className="m-tool m-tool--static" data-tool-row data-status="proposed">
      <span className="m-tool__head">
        <span className="m-tool__icon m-tool__icon--aborted" aria-hidden="true"><ToolGlyph name={name} /></span>
        <span className="m-tool__title"><strong>{toolLabel(name)}</strong></span>
        <span className="m-tool__state">未执行</span>
      </span>
      {argsText ? <pre className="m-tool__output">{argsText.slice(0, 400)}</pre> : null}
    </div>
  )
})

function ThinkingRow({ text, streaming }: { text: string; streaming: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="m-thinking" data-thinking-row data-open={open}>
      <button type="button" className="m-thinking__head" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
        <span className={streaming ? 'm-dot m-dot--live' : 'm-dot'} aria-hidden="true" />
        <span>{streaming ? '正在思考' : '思考过程'}</span>
        <ChevronRight size={13} className={open ? 'm-tool__caret m-tool__caret--open' : 'm-tool__caret'} aria-hidden="true" />
      </button>
      {open ? <p className="m-thinking__body">{text}</p> : null}
    </div>
  )
}

const AssistantRow = memo(function AssistantRow({
  item,
  toolIds
}: {
  item: AssistantItem
  toolIds: Set<string>
}) {
  return (
    <article className="m-msg m-msg--assistant" data-assistant-message>
      <div className="m-msg__meta">
        <span className="m-msg__mark" aria-hidden="true">›</span>
        <span className="m-msg__name">Pi</span>
        <time>{formatClock(item.timestamp)}</time>
        <span className="m-msg__meta-end">
          {item.model ? <span className="m-msg__model">{item.model}</span> : null}
          <CopyAnswer item={item} />
        </span>
      </div>
      {item.blocks.map((block, index) => {
        const key = `${item.id}-${index}`
        if (block.type === 'text') return <Markdown key={key} text={block.text} streaming={item.streaming} />
        if (block.type === 'thinking') {
          // The server strips reasoning; the projection still builds a block
          // for it. A disclosure that opens an empty paragraph is worse than
          // saying the thought is not carried.
          return block.text
            ? <ThinkingRow key={key} text={block.text} streaming={item.streaming} />
            : <div key={key} className="m-thinking m-thinking--redacted" data-thinking-row>思考已省略</div>
        }
        if (block.type === 'image') {
          return block.data
            ? <MessageImages key={key} images={[block]} align="start" />
            : <div key={key} className="m-msg__image">图片</div>
        }
        if (block.type === 'toolCall') {
          // A tool call with a tool row of its own is drawn there, once. Only a
          // call the reducer never turned into a row gets the static chip.
          if (toolIds.has(block.id)) return null
          return <ToolCallChip key={key} name={block.name} argsText={block.argsText} />
        }
        return null
      })}
      {item.error ? <p className="m-msg__error">{item.error}</p> : null}
    </article>
  )
})

/**
 * Zero-layout fold threshold for long pasted prompts on narrow phone screens.
 * Avoids synchronous `offsetHeight` reads while preventing a pasted log or PRD
 * from pushing Pi's reply screens below the viewport.
 */
const USER_PROMPT_FOLD_CHARS = 380
const USER_PROMPT_FOLD_NEWLINES = 10

function shouldFoldUserPrompt(text: string): boolean {
  if (text.length > USER_PROMPT_FOLD_CHARS) return true
  let newlines = 0
  let offset = 0
  while (newlines <= USER_PROMPT_FOLD_NEWLINES) {
    const next = text.indexOf('\n', offset)
    if (next < 0) return false
    newlines += 1
    offset = next + 1
  }
  return true
}

const UserRow = memo(function UserRow({
  item
}: {
  item: Extract<ThreadItem, { kind: 'user' }>
}) {
  const foldable = useMemo(() => shouldFoldUserPrompt(item.text), [item.text])
  const [expanded, setExpanded] = useState(false)
  const folded = foldable && !expanded
  return (
    <article className="m-msg m-msg--user" data-user-message>
      <div className="m-msg__meta"><span className="m-msg__name">你</span><time>{formatClock(item.timestamp)}</time></div>
      <div className={folded ? 'm-msg__body m-msg__body--folded' : 'm-msg__body'}>{item.text}</div>
      {foldable ? (
        <button
          type="button"
          className="m-msg__fold"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起' : '展开全文'}
        </button>
      ) : null}
      <MessageImages images={item.images} />
    </article>
  )
})

export const MessageItem = memo(function MessageItem({
  item,
  toolIds
}: {
  item: ThreadItem
  toolIds: Set<string>
}) {
  if (item.kind === 'user') return <UserRow item={item} />
  if (item.kind === 'assistant') return <AssistantRow item={item} toolIds={toolIds} />
  if (item.kind === 'tool') return <ToolRow item={item} />
  if (item.kind === 'bash') return <BashRow item={item} />
  if (item.kind === 'notice') {
    const glyph =
      item.level === 'error' ? (
        <CircleAlert size={14} aria-hidden="true" />
      ) : item.level === 'warn' ? (
        <AlertTriangle size={14} aria-hidden="true" />
      ) : item.level === 'success' ? (
        <Check size={14} aria-hidden="true" />
      ) : (
        <Info size={14} aria-hidden="true" />
      )
    return (
      <div className={`m-notice m-notice--${item.level}`} data-notice>
        {glyph}
        <span>{item.text}</span>
      </div>
    )
  }
  return null
})

/** A command row: the command, its outcome, and the output behind a caret. */
function BashRow({ item }: { item: Extract<ThreadItem, { kind: 'bash' }> }) {
  const [open, setOpen] = useState(false)
  const failed = item.exitCode !== undefined && item.exitCode !== 0
  return (
    <div className="m-tool" data-tool-row data-status={failed ? 'error' : 'ok'}>
      <button type="button" className="m-tool__head" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
        <span className={`m-tool__icon ${failed ? 'm-tool__icon--error' : 'm-tool__icon--ok'}`} aria-hidden="true">
          <Terminal size={15} />
        </span>
        <span className="m-tool__title">
          <strong>命令</strong>
          <span className="m-tool__object">{item.command}</span>
        </span>
        {failed ? <span className="m-tool__state">退出 {item.exitCode}</span> : null}
        <ChevronRight size={15} className={open ? 'm-tool__caret m-tool__caret--open' : 'm-tool__caret'} aria-hidden="true" />
      </button>
      {open ? (
        <div className="m-tool__body">
          <ToolOutputHeader target={item.command} output={item.output ?? ''} />
          <PagedText text={item.output ?? ''} empty="没有输出。" />
        </div>
      ) : null}
    </div>
  )
}

/** The reader's prompt, painted before the stream has echoed it back. */
export function PendingUserRow({ text, images }: { text: string; images?: MessageImage[] }) {
  return (
    <article className="m-msg m-msg--user m-msg--pending" data-user-message data-pending>
      <div className="m-msg__meta"><span className="m-msg__name">你</span></div>
      <div className="m-msg__body">{text}</div>
      <MessageImages images={images ?? []} />
    </article>
  )
}

/** A thin divider: Pi continued in the same conversation without the reader. */
export function RoundBreakRow() {
  return (
    <div className="m-round-break" aria-hidden="true">
      <span />
      <X size={11} />
      <span />
    </div>
  )
}
