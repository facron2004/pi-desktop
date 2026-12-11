import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  ProjectCheck, ProjectCheckBatch, ProjectCheckLog, ProjectCheckResult, ProjectChecksSnapshot
} from '@shared/project-checks'
import type { Workspace } from '@shared/types'
import { walkProjectFiles } from './file-search'
import { findGitWorktreeRoot, readStatus } from './git'
import { killProcessTree } from './pi/cli'
import { isPathWithin } from './workspace-files'

const LOG_LIMIT = 96 * 1024
const RUN_LIMIT = 4
const RESULT_LIMIT = 64
const CHECK_TIMEOUT_MS = 30 * 60 * 1000
const STATUS_CACHE_MS = 4000
const HISTORY_VERSION = 1
const HISTORY_BYTES = 8 * 1024 * 1024

function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

async function fileStamp(file: string): Promise<string> {
  const info = await lstat(file, { bigint: true })
  return `${info.mode}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
}

/**
 * Git already detects changes against HEAD and excludes ignored output. Stamp
 * the dirty files as well: an already-modified file can change again without
 * changing its porcelain status. Other folders use the bounded project walk.
 */
export async function projectCheckRevision(cwd: string): Promise<string | undefined> {
  try {
    const folder = await realpath(cwd)
    const root = await findGitWorktreeRoot(folder)
    const status = root ? await readStatus(folder, { counts: false }) : undefined
    const entries: string[] = []
    if (root && status?.isRepo) {
      const inProject = (file: string) => isPathWithin(folder, path.resolve(root, file))
      const files = status.files.filter(file => inProject(file.path) || (file.oldPath && inProject(file.oldPath)))
      for (let offset = 0; offset < files.length; offset += 8) {
        const batch = await Promise.all(files.slice(offset, offset + 8).map(async file => {
          const target = path.resolve(root, file.path)
          const stamp = await fileStamp(target).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error
            return ''
          })
          return JSON.stringify([file.path, file.oldPath, file.index, file.worktree, stamp])
        }))
        entries.push(...batch)
      }
      entries.sort()
      entries.unshift(JSON.stringify([status.head, status.branch]))
    } else {
      if (status?.error) return
      let failed = false
      const walk = await walkProjectFiles(folder, async file => {
        try {
          entries.push(JSON.stringify([path.relative(folder, file.full), await fileStamp(file.full)]))
        } catch {
          failed = true
        }
        return !failed
      })
      if (walk.truncated || failed) return
      entries.sort()
    }
    return fingerprint(JSON.stringify(entries))
  } catch {
    return undefined
  }
}

interface SavedCheckRun {
  commandFingerprint: string
  result: ProjectCheckResult
  log: ProjectCheckLog
  revision?: string
}

interface CheckRun extends SavedCheckRun {
  command: string
  child?: ChildProcess
  termination?: Promise<void>
}

type WithCheckLock = (action: () => Promise<void>) => Promise<void>
type VerifyCheck = (check: ProjectCheck) => void

interface ActiveProjectChecks {
  task: Promise<void>
  batch?: ProjectCheckBatch
  current?: CheckRun
}

function isSavedCheckRun(value: unknown): value is SavedCheckRun {
  const run = value as Partial<SavedCheckRun> | null
  const result = run?.result
  const log = run?.log
  return Boolean(
    result && ['passed', 'failed', 'stopped', 'stale'].includes(result.status) &&
    typeof result.runId === 'string' && Number.isFinite(result.startedAt) &&
    Number.isFinite(result.finishedAt) && (result.exitCode === null || Number.isInteger(result.exitCode)) &&
    (result.staleReason === undefined || ['changedDuringRun', 'changedAfterRun', 'unverified'].includes(result.staleReason)) &&
    log && typeof log.output === 'string' && log.output.length <= LOG_LIMIT &&
    typeof log.truncated === 'boolean' &&
    typeof run?.commandFingerprint === 'string' && /^[a-f0-9]{64}$/.test(run.commandFingerprint) &&
    (run.revision === undefined || (typeof run.revision === 'string' && /^[a-f0-9]{64}$/.test(run.revision)))
  )
}

async function loadCheckHistory(file: string): Promise<Map<string, SavedCheckRun>> {
  const runs = new Map<string, SavedCheckRun>()
  const handle = await open(file, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > HISTORY_BYTES) return runs
    const bytes = Buffer.alloc(info.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) return runs
      offset += bytesRead
    }
    const saved = JSON.parse(bytes.toString('utf8')) as { version?: unknown; runs?: unknown } | null
    if (saved?.version !== HISTORY_VERSION || !Array.isArray(saved.runs)) return runs
    for (const entry of saved.runs.slice(-RESULT_LIMIT)) {
      if (!Array.isArray(entry)) continue
      const [key, run] = entry as [unknown, unknown]
      if (typeof key === 'string' && /^[a-f0-9]{64}$/.test(key) && isSavedCheckRun(run)) runs.set(key, run)
    }
    return runs
  } finally {
    await handle.close()
  }
}

/** One latest result per command, shared by every conversation in its project. */
export class ProjectCheckService {
  private readonly runs = new Map<string, CheckRun>()
  private completed = new Map<string, SavedCheckRun>()
  private readonly activeProjects = new Map<string, ActiveProjectChecks>()
  private readonly reading = new Map<string, { at: number; revision: Promise<string | undefined> }>()
  private loading?: Promise<void>
  private writing = Promise.resolve()
  private disposed = false
  private readonly readRevision: (cwd: string) => Promise<string | undefined>
  private readonly historyFile?: string

  constructor(options: { historyFile?: string; readRevision?: (cwd: string) => Promise<string | undefined> } = {}) {
    this.historyFile = options.historyFile
    this.readRevision = options.readRevision ?? projectCheckRevision
  }

  private projectKey(workspace: Workspace) {
    return `${workspace.id}\0${workspace.path}`
  }

  private checkKey(workspace: Workspace, check: ProjectCheck) {
    return fingerprint(`${this.projectKey(workspace)}\0${check.id}`)
  }

  private runFor(workspace: Workspace, check: ProjectCheck): SavedCheckRun | undefined {
    const key = this.checkKey(workspace, check)
    const run = this.runs.get(key) ?? this.completed.get(key)
    return run?.commandFingerprint === fingerprint(check.command) ? run : undefined
  }

  private restore(): Promise<void> | undefined {
    const file = this.historyFile
    if (!file) return
    this.loading ??= loadCheckHistory(file).then(runs => { this.completed = runs }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') console.warn('[pi-desktop] could not restore project checks:', error.message)
    })
    return this.loading
  }

  private save(): Promise<void> {
    const file = this.historyFile
    if (!file) return this.writing
    this.writing = this.writing.then(async () => {
      const prefix = `{"version":${HISTORY_VERSION},"runs":[`
      const entries: string[] = []
      let bytes = Buffer.byteLength(prefix) + 2
      for (const entry of [...this.completed].reverse()) {
        const record = JSON.stringify(entry)
        bytes += Buffer.byteLength(record) + 1
        if (bytes > HISTORY_BYTES) break
        entries.push(record)
      }
      const temporary = `${file}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, prefix + entries.reverse().join(',') + ']}', { mode: 0o600, flag: 'wx' })
        await rename(temporary, file)
      } finally {
        await unlink(temporary).catch(() => {})
      }
    }).catch((error: unknown) => {
      console.warn('[pi-desktop] could not save project checks:', error instanceof Error ? error.message : String(error))
    })
    return this.writing
  }

  async list(workspace: Workspace): Promise<Record<string, ProjectCheckResult>> {
    await this.restore()
    const key = this.projectKey(workspace)
    const checks = workspace.checks ?? []
    const completed = new Set(checks.map(check => this.runFor(workspace, check)).filter((run): run is SavedCheckRun =>
      Boolean(run && (run.result.status === 'passed' || run.result.status === 'failed') && run.revision !== undefined)
    ))
    let revision: string | undefined
    if (completed.size) {
      let cached = this.reading.get(key)
      if (!cached || Date.now() - cached.at >= STATUS_CACHE_MS) {
        cached = { at: Date.now(), revision: this.readRevision(workspace.path).catch(() => undefined) }
        if (this.reading.size >= RESULT_LIMIT) this.reading.delete(this.reading.keys().next().value!)
        this.reading.set(key, cached)
      }
      revision = await cached.revision
    }

    let changed = false
    const results = Object.fromEntries(checks.flatMap(check => {
      const run = this.runFor(workspace, check)
      if (!run) return []
      let result: ProjectCheckResult = { ...run.result }
      // A run can finish while the revision read is pending. Compare only the
      // completed results that were present when that read was requested.
      if (completed.has(run) && result.status !== 'stale' && revision !== run.revision) {
        result = { ...result, status: 'stale', staleReason: revision === undefined ? 'unverified' : 'changedAfterRun' }
        if (revision !== undefined) {
          run.result = { ...result }
          changed = true
        }
      }
      return [[check.id, result]]
    }))
    if (changed) void this.save()
    return results
  }

  async snapshot(workspace: Workspace): Promise<ProjectChecksSnapshot> {
    const results = await this.list(workspace)
    const batch = this.activeProjects.get(this.projectKey(workspace))?.batch
    return { results, batch: batch ? { ...batch, queuedIds: [...batch.queuedIds] } : undefined }
  }

  async log(workspace: Workspace, check: ProjectCheck, expectedRunId?: string): Promise<ProjectCheckLog | null> {
    await this.restore()
    const run = this.runFor(workspace, check)
    return run && (expectedRunId === undefined || run.result.runId === expectedRunId) ? { ...run.log } : null
  }

  stop(workspace: Workspace, check: ProjectCheck, runId: unknown): void {
    const run = this.runs.get(this.checkKey(workspace, check))
    if (!run || run.command !== check.command || run.result.runId !== runId ||
        run.result.status !== 'running' || run.termination) return
    run.result.status = 'stopping'
    this.terminate(run)
  }

  stopAll(workspace: Workspace, runId: unknown): void {
    const active = this.activeProjects.get(this.projectKey(workspace))
    const batch = active?.batch
    if (!batch || batch.runId !== runId || batch.stopping) return
    batch.stopping = true
    batch.queuedIds = []
    // The active definition belongs to the batch even if a settings edit just removed it.
    const run = active?.current
    if (run?.result.status === 'running' && !run.termination) {
      run.result.status = 'stopping'
      this.terminate(run)
    }
  }

  run(workspace: Workspace, check: ProjectCheck, withLock: WithCheckLock, verify?: VerifyCheck): Promise<void> {
    return this.runChecks(workspace, [check], withLock, verify)
  }

  runAll(workspace: Workspace, withLock: WithCheckLock, verify?: VerifyCheck): Promise<void> {
    const checks = workspace.checks ?? []
    return this.runChecks(workspace, checks, withLock, verify, {
      runId: randomUUID(), queuedIds: checks.map(check => check.id), stopping: false
    })
  }

  private async runChecks(
    workspace: Workspace, checks: ProjectCheck[], withLock: WithCheckLock, verify?: VerifyCheck, batch?: ProjectCheckBatch
  ): Promise<void> {
    const projectKey = this.projectKey(workspace)
    if (!checks.length) throw new Error('This project check is unavailable.')
    if (this.disposed) throw new Error('Pi is shutting down.')
    if (this.activeProjects.has(projectKey)) throw new Error('A check is already running in this project.')
    if (this.activeProjects.size >= RUN_LIMIT) throw new Error('Too many project checks are running.')
    const task = (async () => {
      await this.restore()
      await withLock(async () => {
        if (this.disposed) throw new Error('Pi is shutting down.')
        for (const check of checks) {
          if (this.disposed || batch?.stopping) break
          verify?.(check)
          batch?.queuedIds.shift()
          await this.runCheck(workspace, check, active)
          if (!this.disposed) void this.save()
        }
      })
      await this.writing
    })().finally(() => { this.activeProjects.delete(projectKey) })
    const active: ActiveProjectChecks = { task, batch }
    this.activeProjects.set(projectKey, active)
    await task
  }

  private async runCheck(workspace: Workspace, check: ProjectCheck, active: ActiveProjectChecks): Promise<void> {
    const key = this.checkKey(workspace, check)
    const run: CheckRun = {
      command: check.command, commandFingerprint: fingerprint(check.command),
      result: { runId: randomUUID(), status: 'running', startedAt: Date.now() },
      log: { output: '', truncated: false }
    }
    this.runs.set(key, run)
    active.current = run
    let exitCode: number | null = null
    try {
      run.revision = await this.readRevision(workspace.path)
      if (!this.disposed && run.result.status !== 'stopping') exitCode = await this.execute(workspace.path, run)
    } catch (error) {
      this.append(run, error instanceof Error ? error.message : String(error))
    } finally {
      const revisionAfter = !this.disposed && run.result.status !== 'stopping' && exitCode !== null && run.revision !== undefined
        ? await this.readRevision(workspace.path).catch(() => undefined)
        : undefined
      // The shell can close before its process tree finishes terminating.
      if (run.termination) await run.termination
      const stopped = run.result.status === 'stopping'
      const staleReason = revisionAfter !== undefined && revisionAfter !== run.revision ? 'changedDuringRun' :
        exitCode === 0 && revisionAfter === undefined ? 'unverified' : undefined
      const status = stopped ? 'stopped' : staleReason ? 'stale' : exitCode !== 0 ? 'failed' : 'passed'
      if (!this.disposed) {
        this.completed.delete(key)
        this.completed.set(key, {
          commandFingerprint: run.commandFingerprint,
          result: {
            ...run.result, status, finishedAt: Date.now(), exitCode: stopped ? null : exitCode,
            ...(staleReason && !stopped ? { staleReason } : {})
          },
          log: run.log,
          revision: run.revision
        })
        if (this.completed.size > RESULT_LIMIT) this.completed.delete(this.completed.keys().next().value!)
      }
      this.runs.delete(key)
      active.current = undefined
      this.reading.delete(this.projectKey(workspace))
    }
  }

  private append(run: CheckRun, text: string) {
    const combined = run.log.output + text
    run.log.truncated ||= combined.length > LOG_LIMIT
    run.log.output = combined.slice(-LOG_LIMIT)
  }

  private terminate(run: CheckRun): Promise<void> | undefined {
    const child = run.child
    if (child) run.termination ??= new Promise(resolve => killProcessTree(child, resolve))
    return run.termination
  }

  private execute(cwd: string, run: CheckRun): Promise<number | null> {
    // The saved command is explicitly launched by the reader. It is never
    // assembled from paths, settings fields, or model output.
    const child = spawn(run.command, {
      cwd, shell: true, windowsHide: true, detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    run.child = child
    const append = (text: string) => this.append(run, text)
    child.stdout.setEncoding('utf8').on('data', append)
    child.stderr.setEncoding('utf8').on('data', append)
    return new Promise((resolve) => {
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        append('\nProject check timed out.\n')
        this.terminate(run)
      }, CHECK_TIMEOUT_MS)
      timer.unref()
      child.once('error', error => append(error.message))
      child.once('close', (code, signal) => {
        clearTimeout(timer)
        if (signal && !timedOut && run.result.status !== 'stopping') append(`\n${signal}\n`)
        run.child = undefined
        resolve(timedOut ? null : code)
      })
    })
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const run of this.runs.values()) this.terminate(run)
    await Promise.allSettled([...this.activeProjects.values()].map(active => active.task))
    await this.writing
  }
}
