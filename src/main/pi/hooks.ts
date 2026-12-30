import { HOOK_EVENTS } from '@shared/hooks'

/**
 * The extension that runs the reader's hooks.
 *
 * It is generated once per process and reads `hooks.json` at event time, so a
 * change on the Settings page reaches the next event without restarting Pi.
 * Commands are fire-and-forget: a hook observes an event, it never blocks a
 * turn or changes a tool call. The basics travel as environment variables and
 * the event's bounded payload goes to the command's stdin as one JSON object.
 *
 * Nothing here writes to stdout: inside Pi that stream is the RPC protocol.
 */
export function hooksExtension(): string {
  return `import { readFileSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'

const HOOKS_FILE = process.env.PI_DESKTOP_HOOKS_FILE || ''
const EVENTS = ${JSON.stringify(HOOK_EVENTS)}
const MAX_PAYLOAD = 64 * 1024
let cacheKey = ''
let cacheRules = []

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function loadRules() {
  if (!HOOKS_FILE) return []
  let info
  try {
    info = statSync(HOOKS_FILE)
  } catch {
    return []
  }
  const key = info.mtimeMs + ':' + info.ctimeMs + ':' + info.size
  if (key === cacheKey) return cacheRules
  try {
    const parsed = JSON.parse(readFileSync(HOOKS_FILE, 'utf8'))
    const list = isRecord(parsed) && Array.isArray(parsed.hooks)
      ? parsed.hooks
      : Array.isArray(parsed) ? parsed : []
    cacheRules = list.filter((rule) =>
      isRecord(rule) &&
      rule.enabled !== false &&
      EVENTS.includes(rule.event) &&
      typeof rule.command === 'string' &&
      rule.command.trim().length > 0
    )
  } catch {
    cacheRules = []
  }
  // Even a broken file is cached under its current identity, so a corrupt
  // hooks.json does not get parsed again on every tool call.
  cacheKey = key
  return cacheRules
}

function toolOf(data) {
  if (!data || typeof data !== 'object') return ''
  if (typeof data.toolName === 'string') return data.toolName
  if (typeof data.tool === 'string') return data.tool
  return ''
}

function bounded(value, limit) {
  if (value === undefined || value === null) return undefined
  let text
  try {
    // Bound string values before the serialiser builds the whole document: a
    // tool result can hold megabytes of log, and a hook should not pay for
    // stringifying text it will never see.
    text = typeof value === 'string'
      ? value
      : JSON.stringify(value, (_key, item) =>
          typeof item === 'string' && item.length > limit ? item.slice(0, limit) + '…' : item
        )
  } catch {
    return undefined
  }
  if (typeof text !== 'string') return undefined
  return text.length > limit ? text.slice(0, limit) + '…' : text
}

function contentTextOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push('[image]')
  }
  return parts.join('\\n')
}

function payloadOf(event, data) {
  const tool = toolOf(data)
  if (event === 'tool_call') {
    return {
      event,
      tool,
      toolCallId: bounded(data && data.toolCallId, 128),
      input: bounded(data && data.input, 8192)
    }
  }
  if (event === 'tool_result') {
    const contentText = data && data.content !== undefined ? contentTextOf(data.content) : undefined
    const rawResult = contentText !== undefined
      ? contentText
      : data && (data.result !== undefined ? data.result : data.output)
    return {
      event,
      tool,
      toolCallId: bounded(data && data.toolCallId, 128),
      isError: Boolean(data && data.isError === true),
      result: bounded(rawResult, 4096)
    }
  }
  return { event }
}

function killTree(child) {
  if (!child || !child.pid) return
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      })
      killer.on('error', () => {})
      if (typeof killer.unref === 'function') killer.unref()
    } catch {}
    return
  }
  try {
    // The child is detached, so its pid is the process group.
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    try { child.kill('SIGKILL') } catch {}
  }
}

function run(rule, event, data) {
  const tool = toolOf(data)
  if (rule.tool && tool.toLowerCase() !== String(rule.tool).toLowerCase()) return
  const env = { ...process.env, PI_HOOK_EVENT: event }
  for (const key of Object.keys(env)) {
    if (/^PI_DESKTOP_(?:BROWSER|SCHEDULE)_BRIDGE_/i.test(key)) delete env[key]
  }
  if (tool) env.PI_HOOK_TOOL = tool
  let child
  try {
    child = spawn(rule.command, {
      shell: true,
      cwd: process.cwd(),
      env,
      // On Windows a detached shell child never hands its stdin pipe to the
      // command, so the hook would receive no payload at all. taskkill /T
      // walks the tree from the shell's pid; the detached process group is
      // only what killTree signals on POSIX.
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true
    })
  } catch (error) {
    try { console.error('[pi-desktop hooks] ' + (error && error.message ? error.message : error)) } catch {}
    return
  }
  child.on('error', (error) => {
    try { console.error('[pi-desktop hooks] ' + (error && error.message ? error.message : error)) } catch {}
  })
  try {
    const stdin = child.stdin
    if (stdin) {
      stdin.on('error', () => {})
      let body
      try { body = JSON.stringify(payloadOf(event, data)) } catch { body = JSON.stringify({ event }) }
      if (typeof body !== 'string') body = JSON.stringify({ event })
      stdin.end(body.length > MAX_PAYLOAD ? JSON.stringify({ event, truncated: true }) : body)
    }
  } catch {}
  const timeout = Math.max(1000, Math.min(60000, Number(rule.timeoutMs) || 10000))
  const timer = setTimeout(() => killTree(child), timeout)
  if (typeof timer.unref === 'function') timer.unref()
  child.on('exit', () => clearTimeout(timer))
  if (typeof child.unref === 'function') child.unref()
}

export default function registerHooks(pi) {
  for (const event of EVENTS) {
    pi.on(event, (data) => {
      const rules = loadRules()
      if (rules.length === 0) return
      for (const rule of rules) {
        if (rule.event === event) run(rule, event, data)
      }
    })
  }
}
`
}
