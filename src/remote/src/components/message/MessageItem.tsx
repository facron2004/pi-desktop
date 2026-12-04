/**
 * One row of the transcript.
 *
 * The phone shows the same projection the desktop does (`ThreadItem`), but a
 * narrow column changes what a row is allowed to say. A tool call is a row with
 * an icon, a verb, an object and a state — the arguments and the output stay
 * behind a caret, and a long output is paged by lines rather than mounted whole.
 * Nothing here invents state: `proposed` means "not run", and a finished tool
 * stays finished.
 */
import { memo, useState } from 'react'
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronRight,
  CircleAlert,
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
import { Markdown } from '../../lib/markdown'
import { formatDuration, formatClock, remoteToolStatusLabel, toolLabel, toolStatusKind } from '../../lib/format'

const TOOL_PAGE_LINES = 40

function ToolGlyph({ name }: { name: string }) {
  const key = name.toLowerCase()
  const size = 15
  if (key === 'read') return <FileText size={size} />
  if (key === 'write' || key === 'edit') return <Pencil size={size} />
  if (key === 'bash' || key === 'powershell' || key.startsWith('terminal')) return <Terminal size={size} />
  if (key === 'ls') return <FolderOpen size={size} />
  if (key === 'grep' || key === 'find') return <Search size={size} />
  if (key === 'subagent' || key.startsWith('swarm')) return <Bot size={size} />
  if (key === 'generate_image') return <ImageIcon size={size} />
  if (key === 'desktop_todo') return <ListChecks size={size} />
  if (key.startsWith('mcp') || key.includes('__')) return <Plug size={size} />
  return <ChevronRight size={size} />
}

/** The line under a verb that says what the call acted on. */
function toolObject(tool: ToolItem): string {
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
  return object.length > 80 ? `${object.slice(0, 79)}…` : object
}

function PagedText({ text, empty }: { text: string; empty: string }) {
  const [pages, setPages] = useState(1)
  if (!text.trim()) return <p className="m-tool__empty">{empty}</p>
  const lines = text.split('\n')
  const visible = lines.slice(0, pages * TOOL_PAGE_LINES).join('\n')
  const remaining = lines.length - pages * TOOL_PAGE_LINES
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
  const output = item.progress || item.result || ''
  return (
    <div className="m-tool" data-tool-row data-status={kind}>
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
        <span className="m-tool__state">{remoteToolStatusLabel(item.status)}</span>
        {item.durationMs ? <span className="m-tool__time">{formatDuration(item.durationMs)}</span> : null}
        <ChevronRight size={15} className={open ? 'm-tool__caret m-tool__caret--open' : 'm-tool__caret'} />
      </button>
      {open ? (
        <div className="m-tool__body">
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
        <span className="m-tool__icon m-tool__icon--proposed" aria-hidden="true"><ToolGlyph name={name} /></span>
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
        <ChevronRight size={14} className={open ? 'm-tool__caret m-tool__caret--open' : 'm-tool__caret'} />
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
        <span>Pi</span>
        <time>{formatClock(item.timestamp)}</time>
        {item.model ? <span className="m-msg__model">{item.model}</span> : null}
      </div>
      {item.blocks.map((block, index) => {
        const key = `${item.id}-${index}`
        if (block.type === 'text') return <Markdown key={key} text={block.text} streaming={item.streaming} />
        if (block.type === 'thinking') return <ThinkingRow key={key} text={block.text} streaming={item.streaming} />
        if (block.type === 'image') return <div key={key} className="m-msg__image">图片</div>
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

export const MessageItem = memo(function MessageItem({
  item,
  toolIds
}: {
  item: ThreadItem
  toolIds: Set<string>
}) {
  if (item.kind === 'user') {
    return (
      <article className="m-msg m-msg--user" data-user-message>
        <div className="m-msg__meta"><span>你</span><time>{formatClock(item.timestamp)}</time></div>
        <div className="m-msg__body">{item.text}</div>
        {item.images.length > 0 ? <div className="m-msg__image">{item.images.length} 张图片（手机上不显示）</div> : null}
      </article>
    )
  }
  if (item.kind === 'assistant') return <AssistantRow item={item} toolIds={toolIds} />
  if (item.kind === 'tool') return <ToolRow item={item} />
  if (item.kind === 'bash') {
    return (
      <div className="m-tool" data-tool-row data-status={item.exitCode ? 'error' : 'ok'}>
        <div className="m-tool__head">
          <span className="m-tool__icon" aria-hidden="true"><Terminal size={15} /></span>
          <span className="m-tool__title"><strong>命令</strong><span className="m-tool__object">{item.command}</span></span>
          {item.exitCode !== undefined && item.exitCode !== 0 ? <span className="m-tool__state">退出 {item.exitCode}</span> : null}
        </div>
        {item.output ? <pre className="m-tool__output">{item.output.slice(0, 2_000)}</pre> : null}
      </div>
    )
  }
  if (item.kind === 'notice') {
    const glyph =
      item.level === 'error' ? <CircleAlert size={14} /> : item.level === 'warn' ? <AlertTriangle size={14} /> : item.level === 'success' ? <Check size={14} /> : <Info size={14} />
    return (
      <div className={`m-notice m-notice--${item.level}`} data-notice>
        {glyph}
        <span>{item.text}</span>
      </div>
    )
  }
  return null
})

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
