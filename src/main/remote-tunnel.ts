/**
 * The app-managed public tunnel: a Cloudflare quick tunnel in front of the
 * phone server.
 *
 * The desktop has no backend of its own, so "reach this Pi from anywhere" is
 * either a network the reader already owns (Tailscale, a VPN) or a tunnel that
 * someone runs. This module is the one the app can run for them: `cloudflared
 * tunnel --url http://127.0.0.1:<port>` asks Cloudflare for a throwaway
 * `https://<words>.trycloudflare.com` origin with no account and no config,
 * and prints that origin on stderr. HTTPS is the point as much as the public
 * route: a secure context is what lets Android install the page as an app and
 * the worker cache the shell.
 *
 * Two rules keep this honest:
 *
 * - The tunnel is a separate process the app owns. It is started only while
 *   remote access is on and the reader asked for it, and it is stopped by the
 *   same switch that stops the server. A pid we do not have is not a tunnel.
 * - The origin is only known once `cloudflared` says it. Until then the state
 *   is `starting`, and a process that dies before then is an error — never a
 *   half-on tunnel the settings page would paint as working.
 *
 * The CLI is the reader's own installation (`winget install Cloudflare.
 * cloudflared`, `brew install cloudflared`); the app does not download and
 * execute a binary it found on the internet. A missing CLI is a plain error
 * with the setting still off, which is why `spawn` carries the reason instead
 * of crashing the process.
 */
import { spawn, type SpawnOptions } from 'node:child_process'
import type { RemoteAccessTunnelStatus } from '@shared/types'

/** How long `cloudflared` may take to announce an origin. */
export const TUNNEL_START_TIMEOUT_MS = 30_000
/** `cloudflared` narrates to stderr; only the head of it can matter. */
const MAX_LOG_CHARS = 64 * 1024
/** A quick tunnel's origin. The words are random, the suffix is fixed. */
const TRY_CLOUDFLARE_ORIGIN = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i

export interface TunnelChild {
  pid?: number
  stdout?: { on(event: 'data', listener: (chunk: Buffer | string) => void): void } | null
  stderr?: { on(event: 'data', listener: (chunk: Buffer | string) => void): void } | null
  on(event: 'exit', listener: (code: number | null, signal: string | null) => void): void
  on(event: 'error', listener: (error: Error) => void): void
  kill(signal?: NodeJS.Signals): boolean
}

export interface CloudflareTunnelOptions {
  /** Start the CLI. Tests pass a fake child. */
  spawnProcess?: (port: number) => TunnelChild
  /** End the process tree. Tests pass a recorder. */
  killProcess?: (child: TunnelChild) => void
  startTimeoutMs?: number
}

/** The public origin a line of `cloudflared` output names, if it names one. */
export function parseTunnelOrigin(text: string): string | undefined {
  const match = TRY_CLOUDFLARE_ORIGIN.exec(text)
  return match ? match[0] : undefined
}

function chunkText(chunk: Buffer | string): string {
  return typeof chunk === 'string' ? chunk : chunk.toString('utf8')
}

function spawnCloudflared(port: number): TunnelChild {
  const options: SpawnOptions = {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  }
  return spawn(
    'cloudflared',
    ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'],
    options
  ) as unknown as TunnelChild
}

function killTree(child: TunnelChild): void {
  const pid = child.pid
  if (process.platform === 'win32' && pid) {
    // `cloudflared` may have spawned connection helpers; Windows kills a tree
    // with taskkill, and the app itself must not spawn synchronously.
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      })
      killer.on('error', () => {})
    } catch {
      /* the process is gone already */
    }
    return
  }
  try {
    child.kill('SIGTERM')
  } catch {
    /* the process is gone already */
  }
}

/**
 * One quick tunnel, owned by one RemoteAccessService.
 *
 * `start` resolves once the CLI is launched — not once the origin exists.
 * The settings page polls `status()` and paints `starting` until the URL
 * arrives, because a quick tunnel can take a few seconds to register.
 */
export class CloudflareTunnel {
  private child: TunnelChild | null = null
  private generation = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private current: RemoteAccessTunnelStatus = { state: 'off' }
  private readonly options: CloudflareTunnelOptions

  constructor(options: CloudflareTunnelOptions = {}) {
    this.options = options
  }

  status(): RemoteAccessTunnelStatus {
    return { ...this.current }
  }

  async start(port: number): Promise<void> {
    // Reset without yielding: `start` used to `await this.stop()`, and a
    // concurrent stop (the reader turning the tunnel off while a start was in
    // flight) landed in that microtask gap — after it returned, the resumed
    // start spawned a child nobody owned, leaving a public tunnel running
    // while every other copy of the state said it was off.
    this.clearTimer()
    this.stopNow()
    if (!Number.isInteger(port) || port <= 0) {
      this.current = { state: 'error', error: 'Remote access is not listening on a local port.' }
      return
    }
    const generation = ++this.generation
    this.current = { state: 'starting' }
    const spawnProcess = this.options.spawnProcess ?? spawnCloudflared
    let child: TunnelChild
    try {
      child = spawnProcess(port)
    } catch (error) {
      this.current = { state: 'error', error: tunnelStartError(error) }
      return
    }
    this.child = child
    let log: string[] = []

    const append = (chunk: Buffer | string): void => {
      if (generation !== this.generation) return
      const text = chunkText(chunk)
      if (!text) return
      log.push(text)
      let joined = log.join('')
      if (joined.length > MAX_LOG_CHARS) {
        joined = joined.slice(-MAX_LOG_CHARS)
        log = [joined]
      }
      const origin = parseTunnelOrigin(joined)
      if (origin && this.current.state !== 'running') {
        this.clearTimer()
        this.current = { state: 'running', url: origin }
      }
    }
    child.stderr?.on('data', append)
    child.stdout?.on('data', append)

    child.on('error', (error: Error) => {
      if (generation !== this.generation) return
      this.clearTimer()
      this.child = null
      this.current = { state: 'error', error: tunnelStartError(error) }
    })
    child.on('exit', (_code, _signal) => {
      if (generation !== this.generation) return
      this.clearTimer()
      this.child = null
      if (this.current.state === 'running') {
        this.current = {
          state: 'error',
          url: this.current.url,
          error: 'The public tunnel stopped. Turn it off and on to start a new one.'
        }
      } else if (this.current.state === 'starting') {
        this.current = { state: 'error', error: 'The public tunnel exited before it was ready.' }
      }
    })

    const timeout = this.options.startTimeoutMs ?? TUNNEL_START_TIMEOUT_MS
    this.timer = setTimeout(() => {
      if (generation !== this.generation || this.current.state !== 'starting') return
      this.current = {
        state: 'error',
        error: 'The public tunnel did not report an address in time.'
      }
      this.kill(child)
      if (this.child === child) this.child = null
    }, timeout)
    this.timer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopNow()
  }

  /** The synchronous body of `stop`, so `start` can reset without a yield. */
  private stopNow(): void {
    this.clearTimer()
    const child = this.child
    this.child = null
    this.generation += 1
    this.current = { state: 'off' }
    if (child) this.kill(child)
  }

  private kill(child: TunnelChild): void {
    const killProcess = this.options.killProcess ?? killTree
    try {
      killProcess(child)
    } catch {
      /* nothing left to end */
    }
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }
}

function tunnelStartError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT') {
    return 'Cloudflare Tunnel is not installed. Install cloudflared to use a public address.'
  }
  const message = error instanceof Error && error.message ? error.message : String(error)
  return `The public tunnel could not start: ${message}`
}
