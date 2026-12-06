/**
 * Text a phone can read at arm's length.
 *
 * Nothing here touches the DOM or the network: these are the strings the audit
 * and the unit tests check, so they live together instead of inside the
 * components that happen to paint them.
 */
import { dateTimeFormat } from '@renderer/lib/intl'
import type { ToolStatus } from '@renderer/lib/thread'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

export function formatClock(timestamp: number): string {
  return dateTimeFormat(undefined, 'time', { hour: '2-digit', minute: '2-digit' }).format(timestamp)
}

/** `今天 14:32` / `昨天 09:10` / `3月2日` — a row needs a day, not a clock. */
export function formatRowTime(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return ''
  const startOfToday = new Date(now).setHours(0, 0, 0, 0)
  if (timestamp >= startOfToday) return formatClock(timestamp)
  if (timestamp >= startOfToday - DAY) return '昨天'
  return dateTimeFormat(undefined, 'day-numeric', { month: 'numeric', day: 'numeric' }).format(timestamp)
}

export function formatRelative(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return ''
  const delta = now - timestamp
  if (delta < MINUTE) return '刚刚'
  if (delta < HOUR) return `${Math.floor(delta / MINUTE)} 分钟前`
  if (delta < DAY) return `${Math.floor(delta / HOUR)} 小时前`
  if (delta < 7 * DAY) return `${Math.floor(delta / DAY)} 天前`
  return formatRowTime(timestamp, now)
}

/** The duration a tool or an answer took, at the scale a row has room for. */
export function formatDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1_000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(ms < 10_000 ? 1 : 0)}s`
  const minutes = Math.floor(ms / MINUTE)
  const seconds = Math.round((ms - minutes * MINUTE) / 1_000)
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

/** The same five words the desktop uses, so a phone and a desktop agree. */
export function remoteToolStatusLabel(status: string): string {
  if (status === 'ok') return '完成'
  if (status === 'error') return '错误'
  if (status === 'aborted') return '已中止'
  if (status === 'running') return '运行中'
  return '等待'
}

export function toolStatusKind(status: ToolStatus | string): 'ok' | 'error' | 'aborted' | 'running' | 'proposed' {
  if (status === 'ok' || status === 'error' || status === 'aborted' || status === 'running') return status
  return 'proposed'
}

const TOOL_LABELS: Record<string, string> = {
  read: '读取',
  write: '写入',
  edit: '编辑',
  bash: '执行命令',
  powershell: '执行命令',
  ls: '列出目录',
  grep: '搜索',
  find: '查找文件',
  subagent: '子任务',
  generate_image: '生成图片',
  computer: '操作界面',
  desktop_ask_user: '询问',
  desktop_todo: '待办',
  desktop_goal_finish: '目标'
}

export function toolLabel(toolName: string): string {
  const key = toolName.toLowerCase()
  const known = TOOL_LABELS[key]
  if (known) return known
  if (key.startsWith('mcp__') || key.includes('__')) return toolName.split('__').pop() || toolName
  return toolName.replace(/[_-]+/g, ' ')
}

/**
 * The trailing whitespace of a submitted prompt is not part of the message, so
 * the draft that produced it must clear even though the textarea still shows it.
 * Kept as a pure function: the composer's effect is easy to get wrong and this
 * is what `tests/ux-runtime-wave2.test.ts` holds.
 */
export function shouldClearSubmittedMessage(
  current: string,
  rawSubmitted: string,
  submittedMessage: string
): boolean {
  return current === rawSubmitted || current.trim() === submittedMessage
}

/** A one-line preview for a list row: Markdown syntax reads as noise there. */
export function previewLine(text: string, limit = 90): string {
  const collapsed = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*`_~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (collapsed.length <= limit) return collapsed
  return `${collapsed.slice(0, limit - 1)}…`
}
