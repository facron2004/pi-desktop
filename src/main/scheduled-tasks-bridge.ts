import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import path from 'node:path'
import type { ScheduledTask, ScheduledTaskInput, ScheduledTaskSchedule, Workspace } from '@shared/types'
import { canonicalPath } from './pi/session-file'
import type { ScheduledTaskService } from './scheduled-tasks'
import type { SettingsStore } from './settings'

/**
 * The token-guarded loopback door the `desktop_schedule` tool calls.
 *
 * The tool runs inside Pi, which cannot reach this app's scheduled-task
 * service directly. It carries the same shape as the Browser Use bridge: one
 * server per app, bound to 127.0.0.1 with an ephemeral port, a bearer token in
 * the child's environment. The conversation's directory is handed over as the
 * bridge's `cwd`, so a task created from a chat lands in that chat's project
 * without the model having to name it.
 */

/**
 * The service accepts a 100,000-character prompt. UTF-8 and JSON escaping can
 * spend several bytes per character, so the body is bounded by the larger
 * number rather than by the browser bridge's smaller tool payload.
 */
const MAX_BRIDGE_BODY = 1024 * 1024
const MAX_LISTED_PROJECTS = 12
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

export interface ScheduledTaskBridgeEndpoint {
  url: string
  token: string
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    'Cache-Control': 'no-store'
  })
  res.end(payload)
}

function safeTokenCompare(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_BRIDGE_BODY) throw new Error('Request payload exceeds maximum size.')
    chunks.push(buf)
  }
  if (total === 0) return {}
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Request body must be a JSON object.')
  }
  return parsed as Record<string, unknown>
}

function availableProjects(workspaces: readonly Workspace[]): string {
  if (workspaces.length === 0) return 'No project is registered yet; open one in the app first.'
  const names = workspaces.slice(0, MAX_LISTED_PROJECTS).map((workspace) => `"${workspace.name}"`).join(', ')
  return `Registered projects: ${names}${workspaces.length > MAX_LISTED_PROJECTS ? ', …' : ''}.`
}

/**
 * Resolve the project a task belongs to.
 *
 * A name the user picked wins; otherwise the conversation's own folder answers.
 * The model never passes a workspace id, so a task cannot be filed under a
 * project the app does not list.
 */
export function resolveScheduledTaskWorkspace(
  workspaces: readonly Workspace[],
  request: { cwd?: string; project?: string }
): Workspace {
  const project = request.project?.trim() ?? ''
  if (project) {
    // A project name is an identifier here, not prose: compare it with a
    // locale-independent fold so a Turkish dotless i cannot change the match.
    const wantedName = project.toLowerCase()
    const named = workspaces.filter((workspace) => workspace.name.trim().toLowerCase() === wantedName)
    if (named.length > 1) {
      throw new Error(`More than one project is named "${project}". Pass the project folder's path instead.`)
    }
    if (named.length === 1) return named[0]
    if (path.isAbsolute(project)) {
      const wantedPath = canonicalPath(project)
      const located = workspaces.find((workspace) => canonicalPath(workspace.path) === wantedPath)
      if (located) return located
    }
    throw new Error(`There is no registered project named or located at "${project}". ${availableProjects(workspaces)}`)
  }
  const cwd = request.cwd?.trim() ?? ''
  if (cwd) {
    const wanted = canonicalPath(cwd)
    const located = workspaces.find((workspace) => canonicalPath(workspace.path) === wanted)
    if (located) return located
  }
  throw new Error(
    'This conversation is not inside a registered project. Ask the user which project the task should run in and pass its name. ' +
    availableProjects(workspaces)
  )
}

function normalizeTime(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : ''
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(raw)
  if (!match) throw new Error('Pass time as HH:MM in the user\'s local time, for example 09:00.')
  return `${match[1].padStart(2, '0')}:${match[2]}`
}

function parseWeekday(value: unknown): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 6) return value
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : ''
  const named = WEEKDAY_NAMES.findIndex((name) => name.toLowerCase() === raw)
  if (named >= 0) return named
  if (/^[0-6]$/.test(raw)) return Number(raw)
  throw new Error('Pass weekday as 0 (Sunday) through 6 (Saturday) for a weekly task.')
}

/** Turn the tool's flat schedule fields into the service's schedule shape. */
export function parseScheduledTaskSchedule(input: Record<string, unknown>): ScheduledTaskSchedule {
  const kind = typeof input.kind === 'string' ? input.kind.trim().toLowerCase() : ''
  if (kind === 'once') {
    const at = typeof input.at === 'string' ? input.at.trim() : ''
    if (!at) throw new Error('Pass at, an ISO local date-time such as 2026-12-20T09:00, for a one-time task.')
    // A date-only string is parsed as UTC midnight, not the local midnight the
    // reader chose. The form has no date-only field either; ask for a time.
    if (/^\d{4}-\d{2}-\d{2}$/.test(at)) {
      throw new Error('The date needs a time: pass at as a local ISO date-time such as 2026-12-20T09:00.')
    }
    const when = new Date(at).getTime()
    if (!Number.isFinite(when)) throw new Error(`"${at}" is not a date and time this app can read.`)
    return { kind: 'once', at: when }
  }
  if (kind === 'daily') return { kind: 'daily', time: normalizeTime(input.time) }
  if (kind === 'weekly') {
    return { kind: 'weekly', time: normalizeTime(input.time), weekday: parseWeekday(input.weekday) }
  }
  throw new Error('Choose kind once, daily or weekly.')
}

function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${field} must be text.`)
  const text = value.trim()
  return text || undefined
}

/** Validate one tool request into the input the scheduled-task service accepts. */
export function buildScheduledTaskInput(
  body: Record<string, unknown>,
  workspace: Workspace
): ScheduledTaskInput {
  const title = optionalText(body.title, 'title')
  const prompt = optionalText(body.prompt, 'prompt')
  if (!title) throw new Error('A task title is required.')
  if (!prompt) throw new Error('A task prompt is required.')
  const sessionMode = body.sessionMode
  if (sessionMode !== undefined && sessionMode !== 'new' && sessionMode !== 'reuse') {
    throw new Error('sessionMode is new (a fresh conversation per run) or reuse (continue the same one).')
  }
  const model = optionalText(body.model, 'model')
  const thinkingLevel = optionalText(body.thinkingLevel, 'thinkingLevel')
  return {
    title,
    prompt,
    workspaceId: workspace.id,
    schedule: parseScheduledTaskSchedule(body),
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(sessionMode === 'reuse' ? { sessionMode: 'reuse' as const } : {})
  }
}

function localMoment(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function describeSchedule(schedule: ScheduledTaskSchedule): string {
  if (schedule.kind === 'once') return `once at ${localMoment(schedule.at)}`
  if (schedule.kind === 'daily') return `every day at ${schedule.time}`
  return `every ${WEEKDAY_NAMES[schedule.weekday]} at ${schedule.time}`
}

/** What the model reads back after a creation: the row, in one sentence. */
export function scheduledTaskMessage(task: ScheduledTask, workspace: Workspace): string {
  return [
    `Created the scheduled task "${task.title}" (${describeSchedule(task.schedule)}, local time).`,
    task.nextRunAt !== undefined ? `Next run: ${localMoment(task.nextRunAt)}.` : '',
    `Project: ${workspace.name}.`,
    task.sessionMode === 'reuse'
      ? 'Every run continues the same conversation; the first run starts it.'
      : 'Every run starts a new conversation.',
    `Model: ${task.model ?? 'the app default'}.`,
    `Reasoning effort: ${task.thinkingLevel ?? 'the app default'}.`,
    'The user can pause, edit or delete it on the Scheduled tasks page.'
  ].filter(Boolean).join(' ')
}

interface ScheduledTaskBridgeOptions {
  service: ScheduledTaskService
  settings: SettingsStore
}

export class ScheduledTaskBridgeServer {
  private readonly service: ScheduledTaskService
  private readonly settings: SettingsStore
  private readonly token = randomBytes(32).toString('base64url')
  private server: Server | null = null
  private listening: Promise<ScheduledTaskBridgeEndpoint> | null = null
  private endpoint: ScheduledTaskBridgeEndpoint | null = null

  constructor(options: ScheduledTaskBridgeOptions) {
    this.service = options.service
    this.settings = options.settings
  }

  async start(): Promise<ScheduledTaskBridgeEndpoint> {
    if (this.endpoint) return this.endpoint
    if (this.listening) return this.listening
    this.listening = new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.handleRequest(req, res).catch((error: unknown) => {
          if (!res.headersSent) {
            sendJson(res, 500, { error: error instanceof Error ? error.message : 'Internal scheduled task bridge error' })
          }
        })
      })
      server.on('error', (error) => {
        if (!this.endpoint) {
          this.listening = null
          reject(error)
        }
      })
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (!address || typeof address === 'string') {
          server.close()
          this.listening = null
          reject(new Error('Could not bind the scheduled task bridge to 127.0.0.1'))
          return
        }
        server.unref()
        this.server = server
        this.endpoint = { url: `http://127.0.0.1:${address.port}`, token: this.token }
        resolve(this.endpoint)
      })
    })
    return this.listening
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url?.split('?')[0] ?? ''
    if (req.method !== 'POST' || url !== '/v1/schedule') {
      sendJson(res, 404, { error: 'Not found' })
      return
    }
    const auth = req.headers.authorization
    const provided = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    if (!provided || !safeTokenCompare(provided, this.token)) {
      sendJson(res, 401, { error: 'Unauthorized' })
      return
    }
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid JSON body' })
      return
    }
    try {
      const workspace = resolveScheduledTaskWorkspace(this.settings.get().workspaces, {
        cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
        project: typeof body.project === 'string' ? body.project : undefined
      })
      const task = this.service.createOne(buildScheduledTaskInput(body, workspace))
      sendJson(res, 200, {
        task,
        workspaceName: workspace.name,
        message: scheduledTaskMessage(task, workspace)
      })
    } catch (error) {
      // A refusal is for the model to act on (ask again, choose another
      // project), not a transport failure, so it rides on a 200 like the
      // browser bridge's own action errors.
      sendJson(res, 200, { error: error instanceof Error ? error.message : String(error) })
    }
  }

  async dispose(): Promise<void> {
    const server = this.server
    this.server = null
    this.endpoint = null
    this.listening = null
    if (!server) return
    server.closeIdleConnections?.()
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
  }
}
