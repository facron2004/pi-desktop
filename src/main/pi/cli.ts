import { app } from 'electron'
import { execFile, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { AuthStatus } from '@shared/types'
import { resolvePiLaunch } from './locate'
import { spawn } from './spawn'
import { windowsSystemDirectory } from '../windows-system'

export interface CliResult {
  code: number | null
  stdout: string
  stderr: string
}

const CLI_TIMEOUT_MS = 10_000
/** How long a killed tree may take to release the child's pipes before they are dropped. */
export const PROCESS_TREE_CLOSE_WAIT_MS = 5_000
const MAX_CLI_OUTPUT_CHARS = 1024 * 1024
const CLI_OUTPUT_TRUNCATION_NOTICE = `\n[Pi CLI output truncated at ${MAX_CLI_OUTPUT_CHARS} characters]`
let activeBundledCommands = 0
let bundledMaintenanceDone: Promise<void> | undefined
let resolveBundledMaintenance: (() => void) | undefined
let resolveBundledCommandsDrained: (() => void) | undefined
const WINDOWS_CHILD_PROCESS_PRELOAD = `
const childProcess = require('node:child_process')
const { syncBuiltinESMExports } = require('node:module')

for (const method of ['spawn', 'spawnSync']) {
  const original = childProcess[method]
  childProcess[method] = function (...args) {
    if (Array.isArray(args[1]) || args[1] === undefined || args[1] === null) {
      const options = args[2]
      if (options && typeof options === 'object') {
        args[2] = { ...options, windowsHide: true }
      } else {
        if (args.length < 2) args[1] = []
        args[2] = { windowsHide: true }
      }
    } else if (typeof args[1] === 'object') {
      args[1] = { ...args[1], windowsHide: true }
    }
    return Reflect.apply(original, this, args)
  }
}
syncBuiltinESMExports()
`

interface CapturedOutput {
  text: string
  truncated: boolean
}

function appendCliOutput(capture: CapturedOutput, text: string): void {
  if (capture.truncated) return
  const remaining = MAX_CLI_OUTPUT_CHARS - capture.text.length
  if (text.length > remaining) {
    capture.text += text.slice(0, remaining)
    capture.truncated = true
  } else {
    capture.text += text
  }
}

function cliOutput(capture: CapturedOutput): string {
  return capture.truncated ? `${capture.text}${CLI_OUTPUT_TRUNCATION_NOTICE}` : capture.text
}

/**
 * Wait for the child's `close`, but never longer than the tree-wait deadline.
 *
 * A descendant that inherited the child's stdio keeps `close` from firing even
 * after the child itself is gone. Its pipes are dropped at the deadline so the
 * caller's `done` still runs: that callback releases the bundled-CLI command
 * and resolves the one-shot call, and a missing `close` used to leave both
 * pending for the app's whole life.
 */
function waitForChildClose(child: ChildProcess): Promise<void> {
  const closed =
    (child.exitCode !== null || child.signalCode !== null) &&
    [child.stdin, child.stdout, child.stderr].every((stream) => !stream || stream.destroyed)
  if (closed) return Promise.resolve()
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer)
      child.removeListener('close', finish)
      resolve()
    }
    const timer = setTimeout(() => {
      child.stdin?.destroy()
      child.stdout?.destroy()
      child.stderr?.destroy()
      finish()
    }, PROCESS_TREE_CLOSE_WAIT_MS)
    child.once('close', finish)
  })
}

export function killProcessTree(child: ChildProcess, done: () => void): void {
  const killChild = () => {
    try { child.kill('SIGKILL') } catch { /* the process may already have exited */ }
  }
  const waitForProcessGroupExit = async (pid: number): Promise<void> => {
    // A process group can keep one member that cannot die (a D-state child or
    // a process stuck in an uninterruptible call). Waiting on it forever would
    // leave the caller — and CLI maintenance — pending for the app's lifetime.
    const deadline = Date.now() + PROCESS_TREE_CLOSE_WAIT_MS
    for (;;) {
      try {
        process.kill(-pid, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
      }
      if (Date.now() >= deadline) return
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
    }
  }
  if (process.platform === 'win32' && child.pid) {
    const systemDir = windowsSystemDirectory(process.env, 'taskkill.exe')
    const taskkill = systemDir ? path.join(systemDir, 'taskkill.exe') : 'taskkill.exe'
    execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      timeout: 10_000
    }, () => {
      if (child.exitCode === null && child.signalCode === null) killChild()
      void waitForChildClose(child).then(done)
    })
    return
  }
  if (!child.pid) {
    killChild()
    done()
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    killChild()
  }
  void Promise.all([waitForProcessGroupExit(child.pid), waitForChildClose(child)]).then(done)
}

/** Block new bundled CLI processes and wait for existing one-shot commands to exit. */
export async function beginBundledPiCliMaintenance(): Promise<() => void> {
  if (bundledMaintenanceDone) throw new Error('Pi CLI maintenance is already in progress.')
  bundledMaintenanceDone = new Promise<void>((resolve) => {
    resolveBundledMaintenance = resolve
  })
  if (activeBundledCommands > 0) {
    await new Promise<void>((resolve) => {
      resolveBundledCommandsDrained = resolve
    })
  }

  let finished = false
  return () => {
    if (finished) return
    finished = true
    const resolve = resolveBundledMaintenance
    resolveBundledMaintenance = undefined
    resolveBundledCommandsDrained = undefined
    bundledMaintenanceDone = undefined
    resolve?.()
  }
}

export function isBundledPiCliMaintenanceInProgress(): boolean {
  return bundledMaintenanceDone !== undefined
}

function releaseBundledCommand(): void {
  activeBundledCommands -= 1
  if (activeBundledCommands !== 0) return
  const resolve = resolveBundledCommandsDrained
  resolveBundledCommandsDrained = undefined
  resolve?.()
}

/** Hold the bundled CLI package in place while a direct Pi child is running. */
export async function acquireBundledPiCliCommand(): Promise<() => void> {
  while (bundledMaintenanceDone) await bundledMaintenanceDone
  activeBundledCommands += 1
  let released = false
  return () => {
    if (released) return
    released = true
    releaseBundledCommand()
  }
}

function waitForBundledMaintenance(maintenance: Promise<void>, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (ready: boolean): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      resolve(ready)
    }
    const onAbort = (): void => finish(false)
    if (signal?.aborted) {
      finish(false)
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    void maintenance.then(() => finish(true))
  })
}

/**
 * Pi's package manager starts npm and git as child processes of the CLI. The
 * outer process is hidden by `windowsHide`, but Pi does not set that option on
 * its own children during installation, so preload a hook for that CLI run.
 */
function hideNestedWindows(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') return env

  // Keep the preload outside app.asar so child Node processes can load it.
  const preloadPath = path.join(app.getPath('userData'), 'windows-hide-child-processes.cjs')
  mkdirSync(path.dirname(preloadPath), { recursive: true })
  if (
    !existsSync(preloadPath) ||
    readFileSync(preloadPath, 'utf8') !== WINDOWS_CHILD_PROCESS_PRELOAD
  ) {
    writeFileSync(preloadPath, WINDOWS_CHILD_PROCESS_PRELOAD, 'utf8')
  }
  const preloadOption = `--require="${preloadPath.replace(/\\/g, '/')}"`
  return {
    ...env,
    NODE_OPTIONS: [env.NODE_OPTIONS?.trim(), preloadOption].filter(Boolean).join(' ')
  }
}

/** Run the Pi CLI once and capture its output. */
export function runPiCli(
  args: string[],
  options: {
    cwd?: string
    customPiPath?: string
    timeoutMs?: number
    input?: string
    signal?: AbortSignal
    allowDuringMaintenance?: boolean
    /**
     * Called with each decoded chunk as it arrives, before the command ends.
     *
     * A long command — `pi install` is the one that matters — prints its own
     * progress, and a caller that shows it can tell the reader the work is
     * moving instead of leaving a spinner that looks stuck.
     */
    onOutput?: (chunk: string) => void
  } = {}
): Promise<CliResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ code: null, stdout: '', stderr: 'Command cancelled' })
  }
  const launch = resolvePiLaunch(options.customPiPath)
  if (bundledMaintenanceDone && launch.source !== 'custom' && !options.allowDuringMaintenance) {
    const maintenance = bundledMaintenanceDone
    return waitForBundledMaintenance(maintenance, options.signal).then((ready) =>
      ready ? runPiCli(args, options) : { code: null, stdout: '', stderr: 'Command cancelled' }
    )
  }
  if (launch.source === 'none') {
    return Promise.resolve({
      code: null,
      stdout: '',
      stderr: 'Pi CLI not found. Install it or set a custom path in Settings.'
    })
  }
  const trackBundledCommand = launch.source === 'bundled' && !options.allowDuringMaintenance
  // A workspace folder can disappear between listing it and running a CLI
  // command. Windows spawn reports that as "spawn <exe> ENOENT", which looks
  // like a missing binary; fall back to a cwd that certainly exists instead.
  const requestedCwd = options.cwd && options.cwd.trim() ? options.cwd.trim() : ''
  const cwd = requestedCwd && existsSync(requestedCwd) ? requestedCwd : process.cwd()
  return new Promise((resolve) => {
    const child = spawn(launch.command, [...launch.prefixArgs, ...args], {
      cwd,
      env: args[0] === 'install' ? hideNestedWindows(launch.env) : launch.env,
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true
    })
    if (trackBundledCommand) activeBundledCommands += 1
    if (options.input !== undefined) {
      child.stdin?.on('error', () => {
        /* the child may exit before consuming its prompt; close handles it */
      })
      child.stdin?.end(options.input, 'utf8')
    }
    const stdout: CapturedOutput = { text: '', truncated: false }
    const stderr: CapturedOutput = { text: '', truncated: false }
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
    let settled = false
    let activeCommandReleased = false
    let outputFinalized = false
    const releaseActiveCommand = (): void => {
      if (!trackBundledCommand || activeCommandReleased) return
      activeCommandReleased = true
      releaseBundledCommand()
    }
    const finishOutput = () => {
      if (outputFinalized) return
      outputFinalized = true
      appendCliOutput(stdout, stdoutDecoder.end())
      appendCliOutput(stderr, stderrDecoder.end())
    }
    const result = (code: number | null, stderrFallback = ''): CliResult => ({
      code,
      stdout: cliOutput(stdout),
      stderr: cliOutput(stderr) || stderrFallback
    })

    // eslint-disable-next-line prefer-const -- its single assignment is below; `cleanup` above clears it first.
    let timeout: NodeJS.Timeout
    let onAbort: (() => void) | undefined
    const cleanup = () => {
      clearTimeout(timeout)
      if (onAbort) options.signal?.removeEventListener('abort', onAbort)
    }
    const terminate = (reason: string) => {
      if (settled) return
      settled = true
      cleanup()
      killProcessTree(child, () => {
        finishOutput()
        releaseActiveCommand()
        resolve(result(null, reason))
      })
    }
    timeout = setTimeout(
      () => terminate(`Command timed out after ${options.timeoutMs ?? CLI_TIMEOUT_MS}ms`),
      options.timeoutMs ?? CLI_TIMEOUT_MS
    )

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = stdoutDecoder.write(chunk)
      appendCliOutput(stdout, text)
      if (text) options.onOutput?.(text)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = stderrDecoder.write(chunk)
      appendCliOutput(stderr, text)
      if (text) options.onOutput?.(text)
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      cleanup()
      finishOutput()
      releaseActiveCommand()
      resolve(result(null, error.message))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      finishOutput()
      releaseActiveCommand()
      resolve(result(code))
    })
    if (options.signal) {
      onAbort = () => terminate('Command cancelled')
      options.signal.addEventListener('abort', onAbort, { once: true })
      if (options.signal.aborted) onAbort()
    }
  })
}

/** Check whether credentials for a provider are usable. */
export async function checkAuth(
  provider: string | undefined,
  customPiPath?: string
): Promise<AuthStatus> {
  if (!provider) {
    return { ready: false, state: 'unknown', detail: 'No provider selected' }
  }
  const args = ['auth', 'check', '--provider', provider, '--json']
  const result = await runPiCli(args, { customPiPath })
  const output = `${result.stdout}\n${result.stderr}`.trim()
  if (!output) {
    return { provider, ready: false, state: 'unknown', detail: result.stderr || 'No response' }
  }
  try {
    const parsed = JSON.parse(output) as {
      state?: string
      status?: string
      ready?: boolean
      provider?: string
      detail?: string
      message?: string
    }
    const state = String(parsed.state ?? parsed.status ?? '').toLowerCase()
    const ready = parsed.ready ?? state === 'ready'
    return {
      provider: parsed.provider ?? provider,
      ready,
      state: (state === 'ready' || state === 'not_ready' || state === 'invalid'
        ? state
        : 'unknown') as AuthStatus['state'],
      detail: parsed.detail ?? parsed.message
    }
  } catch {
    const lower = output.toLowerCase()
    const state: AuthStatus['state'] = lower.includes('ready')
      ? 'ready'
      : lower.includes('invalid')
        ? 'invalid'
        : 'not_ready'
    return { provider, ready: state === 'ready', state, detail: output.slice(0, 300) }
  }
}

interface CachedPiVersion {
  dev: bigint
  ino: bigint
  mtimeNs: bigint
  size: bigint
  version: string
}

const piVersionCache = new Map<string, CachedPiVersion>()

function fileStamp(file: string): { dev: bigint; ino: bigint; mtimeNs: bigint; size: bigint } | undefined {
  try {
    const stats = statSync(file, { bigint: true })
    return { dev: stats.dev, ino: stats.ino, mtimeNs: stats.mtimeNs, size: stats.size }
  } catch {
    return undefined
  }
}

function readBundledPiPackageVersion(cliEntryPath: string): string | undefined {
  if (!cliEntryPath) return undefined
  const packageJsonPath = path.resolve(path.dirname(cliEntryPath), '..', '..', 'package.json')
  const stamp = fileStamp(packageJsonPath)
  if (!stamp) return undefined
  const cached = piVersionCache.get(packageJsonPath)
  if (
    cached &&
    cached.dev === stamp.dev &&
    cached.ino === stamp.ino &&
    cached.mtimeNs === stamp.mtimeNs &&
    cached.size === stamp.size
  ) {
    return cached.version
  }
  try {
    const parsed = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { name?: unknown; version?: unknown }
    if (
      parsed.name === '@earendil-works/pi-coding-agent' &&
      typeof parsed.version === 'string' &&
      /^\d+\.\d+\.\d+/.test(parsed.version.trim())
    ) {
      const version = parsed.version.trim()
      piVersionCache.set(packageJsonPath, { ...stamp, version })
      return version
    }
  } catch {
    /* Fall back to running --version below. */
  }
  return undefined
}

/** Read the installed Pi version, used for the About panel. */
export async function piVersion(
  customPiPath?: string,
  options: { allowDuringMaintenance?: boolean } = {}
): Promise<string | undefined> {
  const launch = resolvePiLaunch(customPiPath)
  if (launch.source === 'none') return undefined
  if (launch.source === 'bundled') {
    if (bundledMaintenanceDone && !options.allowDuringMaintenance) {
      const ready = await waitForBundledMaintenance(bundledMaintenanceDone)
      if (!ready) return undefined
      return piVersion(customPiPath, options)
    }
    const fast = readBundledPiPackageVersion(launch.prefixArgs[0] ?? '')
    if (fast) return fast
  }

  const targetFile = launch.prefixArgs[0] || launch.command
  const stamp = targetFile ? fileStamp(targetFile) : undefined
  const cacheKey = `${launch.command}\0${launch.prefixArgs.join('\0')}`
  if (stamp) {
    const cached = piVersionCache.get(cacheKey)
    if (
      cached &&
      cached.dev === stamp.dev &&
      cached.ino === stamp.ino &&
      cached.mtimeNs === stamp.mtimeNs &&
      cached.size === stamp.size
    ) {
      return cached.version
    }
  }

  const result = await runPiCli(['--version'], { customPiPath, ...options })
  const value = result.stdout.trim() || result.stderr.trim()
  const version = value ? value.split('\n')[0] : undefined
  if (version && result.code === 0 && stamp) {
    piVersionCache.set(cacheKey, { ...stamp, version })
  }
  return version
}
