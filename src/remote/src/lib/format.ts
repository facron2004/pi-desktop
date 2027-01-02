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
  swarm_spawn: '创建成员',
  swarm_task: '指派任务',
  swarm_message: '留言成员',
  swarm_collect: '收集结果',
  swarm_status: '蜂群状态',
  swarm_integrate: '合入蜂群',
  swarm_revert: '撤回成员',
  swarm_disband: '解散蜂群',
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

function argString(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function compactLine(value: string, limit = 80): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

/** Extract the concise target shown under a tool row's label on mobile. */
export function toolFullObject(
  toolName: string,
  args: Record<string, unknown> | undefined
): string {
  const record = args ?? {}
  const key = toolName.toLowerCase()
  if (key.startsWith('swarm_')) {
    if (key === 'swarm_integrate') {
      const head = argString(record.head).slice(0, 8)
      const checks = Array.isArray(record.checks)
        ? record.checks.map((entry) => argString(entry)).filter(Boolean)
        : []
      const checkSummary = checks.length > 2
        ? `${checks.slice(0, 2).join(', ')} +${checks.length - 2}`
        : checks.join(', ')
      return compactLine([head, checkSummary].filter(Boolean).join(' · '))
    }
    if (key === 'swarm_revert' || key === 'swarm_disband') {
      return compactLine(argString(record.name))
    }
    if (key === 'swarm_status') {
      const offset = typeof record.diffOffset === 'number' && Number.isFinite(record.diffOffset)
        ? Math.max(0, Math.trunc(record.diffOffset))
        : undefined
      return offset === undefined ? '' : offset > 0 ? `diff @ ${offset}` : 'diff'
    }
    if (key === 'swarm_collect') {
      const names = Array.isArray(record.names)
        ? record.names.map((entry) => argString(entry)).filter(Boolean)
        : [argString(record.name)].filter(Boolean)
      const who = names.length > 3
        ? `${names.slice(0, 3).join(', ')} +${names.length - 3}`
        : names.join(', ')
      const waitMode = argString(record.waitMode)
      return compactLine([who, waitMode === 'any' ? '任意完成' : ''].filter(Boolean).join(' · '))
    }
    if (key === 'swarm_spawn') {
      return compactLine([argString(record.name), argString(record.role) || argString(record.model)].filter(Boolean).join(' · '))
    }
    if (key === 'swarm_task') {
      if (Array.isArray(record.tasks)) {
        const entries = record.tasks.filter(
          (entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
        )
        const names = entries.map((entry) => argString(entry.name)).filter(Boolean)
        const backlogCount = Array.isArray(record.backlog)
          ? record.backlog.filter((entry) => typeof entry === 'string' && entry.trim()).length
          : 0
        if (entries.length === 1 && backlogCount === 0) {
          return compactLine([names[0] ?? '', argString(entries[0].task)].filter(Boolean).join(' · '))
        }
        const countPart = entries.length > 0 ? `${entries.length} 项任务` : ''
        const backlogPart = backlogCount > 0 ? `+${backlogCount} 待领` : ''
        const counts = [countPart, backlogPart].filter(Boolean).join(' ')
        const who = names.length > 3
          ? `${names.slice(0, 3).join(', ')} +${names.length - 3}`
          : names.join(', ')
        return compactLine([counts, who].filter(Boolean).join(' · '))
      }
      return compactLine([argString(record.name), argString(record.task)].filter(Boolean).join(' · '))
    }
    if (key === 'swarm_message') {
      return compactLine([argString(record.name), argString(record.message)].filter(Boolean).join(' · '))
    }
    return compactLine([argString(record.name), argString(record.task) || argString(record.message)].filter(Boolean).join(' · '))
  }
  for (const field of ['path', 'file_path', 'filePath', 'command', 'pattern', 'query', 'url', 'description']) {
    const value = record[field]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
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
