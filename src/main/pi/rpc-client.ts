import { execFile, spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { StringDecoder } from 'node:string_decoder'
import type { ExtensionUiResponse, PiEvent, RpcResponse } from '@shared/types'
import { describeCommand, type RpcCommandTrace, type RpcOutboundMeta } from './trace'
import { spawn } from './spawn'

export interface RpcRequest {
  type: string
  id?: string
  [key: string]: unknown
}

export interface RpcBootInfo {
  at: number
  pid?: number
  executablePath: string
  argv: string[]
  cwd: string
}

export interface PiRpcClientOptions {
  command: string
  args: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  /** Set only while development tracing is on. Sees the spawn that just happened. */
  onBoot?: (info: RpcBootInfo) => void
  /** Set only while development tracing is on. Sees each record about to be written. */
  onCommand?: (info: RpcCommandTrace) => void
}

interface Pending {
  inlineCommandId?: string
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer?: NodeJS.Timeout
}

const LF = 0x0a
const CR = 0x0d
const MAX_STDERR_LINES = 200
export const MAX_RPC_STDERR_TAIL_BYTES = 256 * 1024
export const MAX_RPC_PENDING_REQUESTS = 1024
export const MAX_RPC_QUEUED_WRITES = 1024
export const MAX_RPC_QUEUED_WRITE_BYTES = 64 * 1024 * 1024
// Fixed-size pages keep heavily fragmented stdout from creating an unbounded slice list.
const RPC_RECORD_BUFFER_PAGE_BYTES = 64 * 1024
/** A valid image message can exceed 32 MiB after base64 encoding. */
export const MAX_RPC_RECORD_BYTES = 64 * 1024 * 1024

interface QueuedWrite {
  line: string
  bytes: number
  requestId?: string
}

class RpcRecordTooLargeError extends Error {}

export type PreSendRpcErrorCode =
  | 'closed'
  | 'invalid-id'
  | 'duplicate-id'
  | 'pending-limit'
  | 'queue-timeout'
  | 'full'
  | 'too-large'
  | 'serialize'

/**
 * Error raised when a command was rejected locally before any bytes were
 * written to Pi's stdin. Callers must not treat the agent as running.
 */
export class PiRpcPreSendError extends Error {
  readonly code: PreSendRpcErrorCode
  readonly preSend = true

  constructor(message: string, code: PreSendRpcErrorCode) {
    super(message)
    this.name = 'PiRpcPreSendError'
    this.code = code
  }
}

export function isPreSendRpcError(error: unknown): boolean {
  return (
    error instanceof PiRpcPreSendError ||
    (typeof error === 'object' && error !== null && (error as { preSend?: unknown }).preSend === true)
  )
}

export class PiRpcTimeoutError extends Error {
  constructor(command: string) {
    super(`Timed out waiting for "${command}" response`)
    this.name = 'PiRpcTimeoutError'
  }
}

/**
 * Error raised when Pi answered an RPC request with an explicit
 * `{ type: 'response', success: false }` record. For `prompt`, Pi only sends
 * this error response when preflight failed and no agent turn started.
 */
export class PiRpcCommandError extends Error {
  readonly command?: string
  readonly rpcCommandError = true

  constructor(message: string, command?: string) {
    super(message)
    this.name = 'PiRpcCommandError'
    this.command = command
  }
}

export function isRpcCommandError(error: unknown): boolean {
  return (
    error instanceof PiRpcCommandError ||
    (typeof error === 'object' && error !== null && (error as { rpcCommandError?: unknown }).rpcCommandError === true)
  )
}

/** Format child exit status without leaking literal `code null` / `signal null`. */
export function formatProcessExit(code: number | null, signal: string | null): string {
  const parts: string[] = []
  if (code !== null) parts.push(`code ${code}`)
  if (signal) parts.push(`signal ${signal}`)
  return parts.join(', ')
}

function stderrTail(line: string): string {
  const bytes = Buffer.from(line, 'utf8')
  if (bytes.length <= MAX_RPC_STDERR_TAIL_BYTES) return line
  let start = bytes.length - MAX_RPC_STDERR_TAIL_BYTES
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1
  return bytes.subarray(start).toString('utf8')
}

function jsonStringByteLength(value: string, limit: number): number {
  let bytes = 2
  if (bytes > limit) throw new RpcRecordTooLargeError()
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code === 0x22 || code === 0x5c) bytes += 2
    else if (code <= 0x1f) bytes += code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index += 1
      } else bytes += 6
    } else if (code >= 0xdc00 && code <= 0xdfff) bytes += 6
    else if (code <= 0x7f) bytes += 1
    else if (code <= 0x7ff) bytes += 2
    else bytes += 3
    if (bytes > limit) throw new RpcRecordTooLargeError()
  }
  return bytes
}

/** Stop JSON.stringify before it allocates a record larger than the write cap. */
function serializeRpcRecord(request: RpcRequest): { line: string; bytes: number } {
  let bytes = 1 // trailing LF
  const addBytes = (amount: number): void => {
    if (amount > MAX_RPC_QUEUED_WRITE_BYTES - bytes) throw new RpcRecordTooLargeError()
    bytes += amount
  }
  const json = JSON.stringify(request, (_key, value: unknown) => {
    if (typeof value === 'string') addBytes(jsonStringByteLength(value, MAX_RPC_QUEUED_WRITE_BYTES - bytes))
    else if (value === null) addBytes(4)
    else if (typeof value === 'boolean') addBytes(value ? 4 : 5)
    else if (typeof value === 'number') addBytes(JSON.stringify(value).length)
    else if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
      // Undefined object properties are omitted; arrays serialize them as null.
      addBytes(4)
    } else if (Array.isArray(value)) {
      addBytes(2 + Math.max(0, value.length - 1))
    } else if (typeof value === 'object') {
      const keys = Object.keys(value)
      addBytes(2 + keys.length + Math.max(0, keys.length - 1))
      for (const key of keys) addBytes(jsonStringByteLength(key, MAX_RPC_QUEUED_WRITE_BYTES - bytes) + 1)
    }
    return value
  })
  if (typeof json !== 'string') throw new TypeError('Pi RPC request did not serialize to JSON')
  const line = `${json}\n`
  const actualBytes = Buffer.byteLength(line, 'utf8')
  if (actualBytes > MAX_RPC_QUEUED_WRITE_BYTES) throw new RpcRecordTooLargeError()
  return { line, bytes: actualBytes }
}

function killProcessTree(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (process.platform === 'win32' && child.pid) {
    return new Promise((resolve) => {
      execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 10_000
      }, () => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL') } catch { /* the process may already have exited */ }
        }
        resolve()
      })
    })
  }

  try {
    if (child.pid) process.kill(-child.pid, 'SIGKILL')
    else child.kill('SIGKILL')
  } catch {
    try { child.kill('SIGKILL') } catch { /* the process may already have exited */ }
  }
  return Promise.resolve()
}

/**
 * JSONL client for Pi's RPC mode.
 *
 * Framing rules taken from the Pi protocol docs:
 *  - one JSON object per record, terminated by LF
 *  - records must only be split on LF; U+2028 / U+2029 are valid inside JSON
 *    strings, so `readline` must not be used
 *  - an optional CR before the LF is stripped
 *  - stdout carries protocol records only, stderr carries diagnostics
 */
const STDOUT_RECORDS_PER_TICK = 64
const RPC_EXIT_DRAIN_MS = 1_000

export class PiRpcClient extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null
  private readonly decoder = new StringDecoder('utf8')
  private bufferedChunks: Buffer[] = []
  private bufferedBytes = 0
  private bufferedPage: Buffer | null = null
  private bufferedPageBytes = 0
  private discardingOversizedRecord = false
  private stopPromise?: Promise<void>
  private stdoutPauseTimer?: ReturnType<typeof setImmediate>
  private pending = new Map<string, Pending>()
  private sequence = 0
  private traceSequence = 0
  private writeQueue: QueuedWrite[] = []
  private writeQueueBytes = 0
  private draining = false
  private closed = false
  private readonly stderrLines: string[] = []
  private stderrBytes = 0
  /** Bytes of an unterminated stderr line; a chunk boundary is not a line break. */
  private stderrPartial = ''
  private stderrDecoderEnded = false

  constructor(private readonly options: PiRpcClientOptions) {
    super()
  }

  get stderrTail(): string[] {
    return [...this.stderrLines]
  }

  /**
   * Assemble stderr into complete lines.
   *
   * A pipe chunk ends wherever the writer paused, not at a line break: Pi
   * writes its diagnostic line and its stack frame separately, so treating a
   * chunk as a line emitted "Error: " and "boom" as two entries. The trailing
   * partial waits for the next chunk and is flushed when the stream ends.
   */
  private appendStderr(text: string): void {
    const lines = (this.stderrPartial + text).split(/\r?\n/)
    this.stderrPartial = lines.pop() ?? ''
    for (const line of lines) this.pushStderrLine(line)
    // An unterminated line is still a diagnostic, so the tail budget applies
    // to it too: a writer that never emits a newline (a one-line JSON dump, a
    // minified error page) must not grow this partial without bound, and every
    // chunk must not copy the whole accumulated string.
    if (Buffer.byteLength(this.stderrPartial, 'utf8') > MAX_RPC_STDERR_TAIL_BYTES) {
      this.stderrPartial = stderrTail(this.stderrPartial)
    }
  }

  private pushStderrLine(line: string): void {
    if (!line.trim()) return
    const retained = stderrTail(line)
    const bytes = Buffer.byteLength(retained, 'utf8')
    this.stderrLines.push(retained)
    this.stderrBytes += bytes
    while (
      this.stderrLines.length > MAX_STDERR_LINES ||
      this.stderrBytes > MAX_RPC_STDERR_TAIL_BYTES
    ) {
      const removed = this.stderrLines.shift()
      if (removed !== undefined) this.stderrBytes -= Buffer.byteLength(removed, 'utf8')
    }
    this.emit('stderr', retained)
  }

  /** Emit whatever the decoder and the unterminated line still hold. */
  private flushStderr(): void {
    if (!this.stderrDecoderEnded) {
      this.stderrDecoderEnded = true
      this.appendStderr(this.decoder.end())
    }
    const partial = this.stderrPartial
    this.stderrPartial = ''
    this.pushStderrLine(partial)
  }

  get running(): boolean {
    return this.child !== null && !this.closed
  }

  get pid(): number | undefined {
    return this.child?.pid
  }

  start(): void {
    if (this.child) return
    const { command, args, cwd, env } = this.options
    // The bundled CLI runs under Electron itself (`process.execPath`), which is
    // already an exact native executable — skip cross-spawn's sync PATH/shebang
    // inspection and keep cross-spawn only for user-configured commands/shims.
    const spawnProcess = command === process.execPath ? nodeSpawn : spawn
    const child = spawnProcess(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true
    })
    this.child = child
    this.closed = false
    this.options.onBoot?.({
      at: Date.now(),
      pid: child.pid,
      executablePath: command,
      argv: args,
      cwd
    })

    let recordsThisTurn = 0
    let resumeScheduled = false
    const scheduleResume = (): void => {
      if (resumeScheduled) return
      resumeScheduled = true
      this.stdoutPauseTimer = setImmediate(() => {
        resumeScheduled = false
        this.stdoutPauseTimer = undefined
        recordsThisTurn = 0
        if (!child.stdout.destroyed) child.stdout.resume()
      })
    }

    child.stdout.on('data', (chunk: Buffer) => {
      recordsThisTurn += this.consume(chunk)
      // Yield briefly after heavy bursts so IPC coalescing timers and UI stay responsive.
      if (recordsThisTurn >= STDOUT_RECORDS_PER_TICK && !child.stdout.destroyed) {
        child.stdout.pause()
        scheduleResume()
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      this.appendStderr(this.decoder.write(chunk))
    })

    child.stdin.on('error', (error: Error) => {
      if (this.closed) return
      this.closed = true
      this.clearWriteQueue()
      this.failAll(new Error(`Could not write to pi: ${error.message}`))
      if (this.listenerCount('error')) this.emit('error', error)
    })

    child.on('error', (error) => {
      this.closed = true
      this.clearWriteQueue()
      this.failAll(new Error(`Failed to start pi: ${error.message}`))
      if (this.listenerCount('error')) this.emit('error', error)
    })

    let exitDrainTimer: NodeJS.Timeout | undefined
    child.once('exit', () => {
      this.closed = true
      this.clearWriteQueue()
      // The process is gone; an unterminated last line is still a diagnostic.
      // `close` flushes again in case a final chunk lands after this point.
      this.flushStderr()
      // The close event follows the last output, but a descendant can keep
      // the inherited pipes open long after Pi itself has gone.
      exitDrainTimer = setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
      }, RPC_EXIT_DRAIN_MS)
    })
    child.once('close', (code, signal) => {
      if (exitDrainTimer) clearTimeout(exitDrainTimer)
      this.flushStderr()
      if (this.stdoutPauseTimer) {
        clearImmediate(this.stdoutPauseTimer)
        this.stdoutPauseTimer = undefined
      }
      this.closed = true
      this.child = null
      this.clearWriteQueue()
      const exitDetail = formatProcessExit(code, signal)
      this.failAll(new Error(exitDetail ? `pi exited (${exitDetail})` : 'pi exited'))
      this.emit('exit', { code, signal, pid: child.pid })
    })
  }

  /** Stop the child: close stdin for an orderly shutdown, then force kill. */
  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    const child = this.child
    if (!child) return
    this.closed = true
    if (this.stdoutPauseTimer) {
      clearImmediate(this.stdoutPauseTimer)
      this.stdoutPauseTimer = undefined
    }
    this.clearWriteQueue()
    this.failAll(new Error('pi stopped'))
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
    this.stopPromise = (async () => {
      const exited = new Promise<void>((resolve) => {
        let forcedKill: Promise<void> | undefined
        const timer = setTimeout(() => {
          forcedKill = killProcessTree(child)
        }, 3000)
        child.once('exit', () => {
          clearTimeout(timer)
          if (forcedKill) void forcedKill.then(resolve, resolve)
          else resolve()
        })
      })
      try {
        child.stdin.end()
      } catch {
        /* the pipe may already be gone */
      }
      if (child.stdout && !child.stdout.destroyed && child.stdout.isPaused()) {
        child.stdout.resume()
      }
      await exited
    })().finally(() => {
      this.stopPromise = undefined
    })
    await this.stopPromise
  }

  /**
   * Send a command and wait for its correlated response.
   * Commands that can legitimately take a long time (bash, compaction) pass
   * `timeoutMs: 0` to disable the deadline.
   */
  request<T = unknown>(
    request: RpcRequest,
    timeoutMs = 30_000,
    meta?: RpcOutboundMeta,
    inlineCommandId?: string
  ): Promise<T> {
    if (!this.child || this.closed) {
      this.trace(request, meta, false)
      return Promise.reject(new PiRpcPreSendError('pi process is not running', 'closed'))
    }
    const id = request.id ?? `pi-${++this.sequence}`
    if (!id) {
      this.trace(request, meta, false)
      return Promise.reject(new PiRpcPreSendError('Pi RPC request id must not be empty', 'invalid-id'))
    }
    if (this.pending.has(id)) {
      this.trace(request, meta, false)
      return Promise.reject(new PiRpcPreSendError(`Duplicate Pi RPC request id "${id}"`, 'duplicate-id'))
    }
    if (this.pending.size >= MAX_RPC_PENDING_REQUESTS) {
      this.trace(request, meta, false)
      return Promise.reject(new PiRpcPreSendError('Too many pending Pi RPC requests', 'pending-limit'))
    }
    return new Promise<T>((resolve, reject) => {
      const entry: Pending = { resolve: resolve as (v: unknown) => void, reject }
      if (request.type === 'bash' && inlineCommandId) entry.inlineCommandId = inlineCommandId
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return
          if (this.removeQueuedWrite(id)) {
            reject(new PiRpcPreSendError(`Timed out before sending "${request.type}" to Pi`, 'queue-timeout'))
          } else {
            reject(new PiRpcTimeoutError(request.type))
          }
        }, timeoutMs)
      }
      this.pending.set(id, entry)
      let result: 'queued' | 'closed' | 'full' | 'too-large'
      try {
        result = this.write({ ...request, id }, meta, id)
      } catch (error) {
        this.pending.delete(id)
        this.removeQueuedWrite(id)
        if (entry.timer) clearTimeout(entry.timer)
        const message = error instanceof Error ? error.message : String(error)
        reject(new PiRpcPreSendError(message, 'serialize'))
        return
      }
      if (result !== 'queued') {
        this.pending.delete(id)
        if (entry.timer) clearTimeout(entry.timer)
        reject(new PiRpcPreSendError(
          result === 'full'
            ? 'Pi RPC write queue is full'
            : result === 'too-large'
              ? `Pi RPC record exceeds the ${MAX_RPC_QUEUED_WRITE_BYTES / 1024 / 1024} MB limit`
              : 'pi process is not running',
          result
        ))
      }
    })
  }

  /** Fire-and-forget command (no response expected). */
  notify(request: RpcRequest, meta?: RpcOutboundMeta): void {
    const result = this.write(request, meta)
    if (result === 'full' || result === 'too-large') this.stopOnWriteQueueOverflow()
  }

  /**
   * Answer a blocking extension dialog.
   *
   * The record has to carry Pi's own request id, so it is written verbatim
   * instead of going through `request`, which would mint a new id and wait
   * for a response that never comes.
   */
  respondUi(id: string, response: ExtensionUiResponse, meta?: RpcOutboundMeta): void {
    const result = this.write({ ...response, type: 'extension_ui_response', id }, meta)
    if (result === 'full' || result === 'too-large') {
      this.stopOnWriteQueueOverflow()
    }
  }

  private trace(request: RpcRequest, meta: RpcOutboundMeta | undefined, delivered: boolean): void {
    if (!this.options.onCommand) return
    const described = describeCommand(request.type, request)
    this.options.onCommand({
      kind: 'command',
      at: Date.now(),
      traceId: `cmd-${++this.traceSequence}`,
      requestId: typeof request.id === 'string' ? request.id : undefined,
      ...described,
      sourceAction: meta?.sourceAction,
      uiSessionId: meta?.uiSessionId,
      beforePiSessionId: meta?.beforePiSessionId,
      beforePiSessionFile: meta?.beforePiSessionFile,
      runtimeEpoch: meta?.runtimeEpoch ?? 0,
      caller: meta?.caller,
      pid: this.child?.pid,
      delivered
    })
  }

  private write(
    request: RpcRequest,
    meta?: RpcOutboundMeta,
    requestId?: string
  ): 'queued' | 'closed' | 'full' | 'too-large' {
    const child = this.child
    if (!child || this.closed) {
      this.trace(request, meta, false)
      return 'closed'
    }
    let line: string
    let bytes: number
    try {
      const serialized = serializeRpcRecord(request)
      line = serialized.line
      bytes = serialized.bytes
    } catch (error) {
      if (!(error instanceof RpcRecordTooLargeError)) throw error
      this.trace(request, meta, false)
      return 'too-large'
    }
    if (
      bytes > MAX_RPC_QUEUED_WRITE_BYTES ||
      this.writeQueue.length >= MAX_RPC_QUEUED_WRITES ||
      this.writeQueueBytes + bytes > MAX_RPC_QUEUED_WRITE_BYTES
    ) {
      this.trace(request, meta, false)
      return 'full'
    }
    this.trace(request, meta, true)
    this.writeQueue.push({ line, bytes, requestId })
    this.writeQueueBytes += bytes
    this.pump()
    return 'queued'
  }

  private pump(): void {
    const child = this.child
    if (!child || this.closed || this.draining) return
    while (this.writeQueue.length > 0) {
      const queued = this.writeQueue.shift()!
      this.writeQueueBytes -= queued.bytes
      const flushed = child.stdin.write(queued.line)
      if (!flushed) {
        this.draining = true
        child.stdin.once('drain', () => {
          this.draining = false
          this.pump()
        })
        return
      }
    }
  }

  private removeQueuedWrite(requestId: string): boolean {
    const index = this.writeQueue.findIndex((write) => write.requestId === requestId)
    if (index === -1) return false
    const [removed] = this.writeQueue.splice(index, 1)
    this.writeQueueBytes -= removed.bytes
    return true
  }

  private clearWriteQueue(): void {
    this.writeQueue = []
    this.writeQueueBytes = 0
    this.draining = false
  }

  private stopOnWriteQueueOverflow(): void {
    this.emit('event', {
      type: 'client_notice',
      level: 'error',
      text: 'Pi RPC write limit was exceeded; stopping the process to avoid dropping a required command.'
    })
    void this.stop()
  }

  private consume(chunk: Buffer): number {
    let parsedCount = 0
    let start = 0
    if (this.discardingOversizedRecord) {
      const newline = chunk.indexOf(LF)
      if (newline === -1) return 0
      this.discardingOversizedRecord = false
      start = newline + 1
    }
    let index = chunk.indexOf(LF, start)
    while (index !== -1) {
      const segment = chunk.subarray(start, index)
      if (this.bufferedBytes + segment.length > MAX_RPC_RECORD_BYTES) {
        this.rejectOversizedRecord(false)
        start = index + 1
        index = chunk.indexOf(LF, start)
        continue
      }
      let line: Buffer
      if (this.bufferedBytes === 0) {
        line = segment
      } else {
        this.appendBuffered(segment)
        const chunks = this.bufferedChunks.slice()
        if (this.bufferedPageBytes > 0 && this.bufferedPage) {
          chunks.push(this.bufferedPage.subarray(0, this.bufferedPageBytes))
        }
        line = Buffer.concat(chunks, this.bufferedBytes)
        this.bufferedChunks = []
        this.bufferedBytes = 0
        this.bufferedPageBytes = 0
      }
      if (line.length > 0 && line[line.length - 1] === CR) line = line.subarray(0, line.length - 1)
      this.handleLine(line.toString('utf8'))
      parsedCount += 1
      start = index + 1
      index = chunk.indexOf(LF, start)
    }
    if (start < chunk.length) {
      const tail = chunk.subarray(start)
      if (this.bufferedBytes + tail.length > MAX_RPC_RECORD_BYTES) {
        this.rejectOversizedRecord(true)
      } else {
        this.appendBuffered(tail)
      }
    }
    return parsedCount
  }

  private appendBuffered(segment: Buffer): void {
    let offset = 0
    while (offset < segment.length) {
      if (!this.bufferedPage || this.bufferedPageBytes === RPC_RECORD_BUFFER_PAGE_BYTES) {
        if (this.bufferedPage) this.bufferedChunks.push(this.bufferedPage)
        this.bufferedPage = Buffer.allocUnsafe(RPC_RECORD_BUFFER_PAGE_BYTES)
        this.bufferedPageBytes = 0
      }
      const length = Math.min(RPC_RECORD_BUFFER_PAGE_BYTES - this.bufferedPageBytes, segment.length - offset)
      segment.copy(this.bufferedPage, this.bufferedPageBytes, offset, offset + length)
      this.bufferedPageBytes += length
      this.bufferedBytes += length
      offset += length
    }
  }

  private rejectOversizedRecord(discardUntilLf: boolean): void {
    this.bufferedChunks = []
    this.bufferedBytes = 0
    this.bufferedPageBytes = 0
    this.discardingOversizedRecord = discardUntilLf
    this.emit('protocol-error', {
      line: `Pi RPC record exceeded the ${MAX_RPC_RECORD_BYTES}-byte limit`
    })
  }

  private handleLine(line: string): void {
    if (!line.trim()) return
    let record: PiEvent & Partial<RpcResponse>
    try {
      record = JSON.parse(line)
    } catch (error) {
      this.emit('protocol-error', { line, error })
      return
    }
    if (typeof record?.type !== 'string' || !record.type) {
      this.emit('protocol-error', { line })
      return
    }
    if (record.type === 'response') {
      this.settle(record)
      return
    }
    // Pi echoes the wire id on each output chunk. Only the inline command
    // row uses the renderer's id. Responses still settle by the wire id.
    if (record.type === 'bash_execution_update' && typeof record.id === 'string') {
      const commandId = this.pending.get(record.id)?.inlineCommandId
      if (commandId) record.id = commandId
    }
    this.emit('event', record)
  }

  private settle(record: Partial<RpcResponse> & { type: 'response' }): void {
    const id = record.id
    if (!id) {
      // Parse failures and other id-less responses surface as protocol events.
      this.emit('event', { ...record, type: 'protocol_response' })
      return
    }
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    if (entry.timer) clearTimeout(entry.timer)
    if (record.success) {
      entry.resolve(record.data)
    } else {
      entry.reject(new PiRpcCommandError(record.error ?? `pi command "${record.command}" failed`, record.command))
    }
  }

  private failAll(error: Error): void {
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(error)
      this.pending.delete(id)
    }
  }
}
