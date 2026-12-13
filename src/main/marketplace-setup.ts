import { app } from 'electron'
import type { ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  MarketplaceSetupInput,
  MarketplaceSetupResult,
  MarketplaceSetupStatus
} from '@shared/marketplace'
import { findLocalPackage } from './local-packages'
import { killProcessTree, runPiCli } from './pi/cli'
import { spawn } from './pi/spawn'

/**
 * The finish step a package's manifest declares: an API key the CLI owns, or
 * an MCP server the app registers with Pi.
 *
 * The package id is resolved through the same scan that produced the card, so
 * a renderer can only run a setup the app itself ships. A key travels on the
 * child's stdin, never through argv, the environment, a log or the settings
 * file.
 */

const STATUS_TIMEOUT_MS = 15_000
const LOGIN_TIMEOUT_MS = 60_000
const MCP_TIMEOUT_MS = 120_000
const MAX_CAPTURE = 64 * 1024

interface CommandResult {
  code: number | null
  stdout: string
  stderr: string
}

function agentDirectory(): string {
  const configured = process.env.PI_CODING_AGENT_DIR
  return configured && configured.trim()
    ? path.resolve(configured.trim())
    : path.join(os.homedir(), '.pi', 'agent')
}

function trimOutput(value: string): string {
  return value.length > MAX_CAPTURE ? `${value.slice(0, MAX_CAPTURE)}\n[output truncated]` : value
}

function runCommand(
  command: string,
  args: string[],
  options: { input?: string; timeoutMs: number; cwd?: string } = { timeoutMs: STATUS_TIMEOUT_MS }
): Promise<CommandResult> {
  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    const finish = (result: CommandResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    let child: ChildProcess
    try {
      child = spawn(command, args, {
        cwd: options.cwd ?? app.getPath('userData'),
        env: process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true
      })
    } catch (cause) {
      resolve({
        code: null,
        stdout: '',
        stderr: cause instanceof Error ? cause.message : String(cause)
      })
      return
    }
    const timer = setTimeout(() => {
      killProcessTree(child, () =>
        finish({
          code: null,
          stdout: trimOutput(stdout),
          stderr: trimOutput(stderr) || `Timed out after ${options.timeoutMs} ms.`
        })
      )
    }, options.timeoutMs)
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE) stderr += chunk.toString('utf8')
    })
    child.on('error', (cause: Error) => {
      finish({ code: null, stdout: trimOutput(stdout), stderr: cause.message })
    })
    child.on('close', (code: number | null) => {
      finish({ code, stdout: trimOutput(stdout), stderr: trimOutput(stderr) })
    })
    child.stdin?.on('error', () => {
      /* the CLI may exit before reading; close reports it */
    })
    child.stdin?.end(options.input ?? undefined)
  })
}

function readMcpServers(): Record<string, unknown> {
  try {
    const file = path.join(agentDirectory(), 'mcp.json')
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const servers = (parsed as { mcpServers?: unknown }).mcpServers
    return typeof servers === 'object' && servers !== null && !Array.isArray(servers)
      ? (servers as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function mcpConfigured(name: string): boolean {
  const entry = readMcpServers()[name]
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false
  return (entry as { enabled?: unknown }).enabled !== false
}

function apiKeyConfigured(output: string): boolean {
  try {
    const parsed: unknown = JSON.parse(output.trim())
    if (typeof parsed === 'object' && parsed !== null) {
      const data = (parsed as { data?: unknown }).data
      if (typeof data === 'object' && data !== null) {
        return (data as { configured?: unknown }).configured === true
      }
    }
  } catch {
    /* a CLI that answers as prose is read below */
  }
  return /\bconfigured\b["'\s:]+true/i.test(output)
}

export async function marketplaceSetupStatus(id: string): Promise<MarketplaceSetupStatus> {
  const pkg = await findLocalPackage(id)
  const setup = pkg?.entry.setup
  if (!pkg || !setup) throw new Error('This package has no setup step.')
  if (setup.kind === 'mcp') {
    return {
      kind: 'mcp',
      configured: mcpConfigured(setup.server.name),
      detail: `${setup.server.name} · ${setup.server.command}`
    }
  }
  const result = await runCommand(setup.command, setup.statusArgs ?? ['auth', 'status'], {
    timeoutMs: STATUS_TIMEOUT_MS
  })
  const output = `${result.stdout}\n${result.stderr}`.trim()
  const configured = result.code === 0 && apiKeyConfigured(result.stdout)
  return {
    kind: 'api-key',
    configured,
    detail: configured
      ? 'Configured'
      : result.code === null
        ? output.split('\n').find((line) => line.trim()) ?? 'The setup command could not run.'
        : 'Not configured'
  }
}

export async function runMarketplaceSetup(
  id: string,
  input: MarketplaceSetupInput,
  options: { customPiPath?: string } = {}
): Promise<MarketplaceSetupResult> {
  const pkg = await findLocalPackage(id)
  const setup = pkg?.entry.setup
  if (!pkg || !setup) throw new Error('This package has no setup step.')

  if (setup.kind === 'mcp') {
    const args = ['mcp', 'add', setup.server.name]
    for (const [key, value] of Object.entries(setup.server.env ?? {})) {
      args.push('--env', `${key}=${value}`)
    }
    if (setup.server.description) args.push('--description', setup.server.description)
    args.push('--', setup.server.command, ...setup.server.args)
    const result = await runPiCli(args, {
      cwd: app.getPath('userData'),
      customPiPath: options.customPiPath,
      timeoutMs: MCP_TIMEOUT_MS
    })
    const configured = result.code === 0 && mcpConfigured(setup.server.name)
    return {
      ok: configured,
      configured,
      output: `${result.stdout}\n${result.stderr}`.trim()
    }
  }

  const key = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
  if (!key) throw new Error('Enter an API key first.')
  if (key.length > 4096 || /[\0\r\n]/.test(key)) throw new Error('That API key is not valid.')
  const login = await runCommand(setup.command, setup.loginArgs ?? ['auth', 'login', '--api-key-stdin', '--replace'], {
    input: `${key}\n`,
    timeoutMs: LOGIN_TIMEOUT_MS
  })
  const status = await marketplaceSetupStatus(id)
  const output = `${login.stdout}\n${login.stderr}`
    .replaceAll(key, '[redacted]')
    .trim()
  return {
    ok: login.code === 0 && status.configured,
    configured: status.configured,
    output: output || status.detail || ''
  }
}
