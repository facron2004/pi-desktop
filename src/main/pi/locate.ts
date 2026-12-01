import { app } from 'electron'
import { statSync } from 'node:fs'
import path from 'node:path'
import { isNewerVersion } from '../app-updates'
import { piCliVersionAtEntry, readPiCliOverlay } from './cli-overlay'

export type PiSource = 'custom' | 'bundled' | 'path' | 'none'

function isExistingFile(target: string): boolean {
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
}

const LAUNCH_CACHE_TTL_MS = 10_000
let cachedLaunch: { key: string; expiresAt: number; spec: PiLaunchSpec } | undefined

/** Forget the resolved launch: a CLI was installed, replaced or removed. */
export function forgetPiLaunchCache(): void {
  cachedLaunch = undefined
}

function launchCacheHit(key: string): PiLaunchSpec | undefined {
  const entry = cachedLaunch
  if (!entry || entry.key !== key || Date.now() >= entry.expiresAt) return undefined
  const { spec } = entry
  if (spec.source === 'none') return undefined
  if (spec.command && spec.source !== 'bundled' && !isExistingFile(spec.command)) return undefined
  if (spec.prefixArgs[0] && !isExistingFile(spec.prefixArgs[0])) return undefined
  return { ...spec, prefixArgs: [...spec.prefixArgs], env: { ...spec.env } }
}

export interface PiLaunchSpec {
  /** Executable to spawn. */
  command: string
  /** Arguments that always precede the RPC flags. */
  prefixArgs: string[]
  source: PiSource
  /** Human readable description of where the binary came from. */
  display: string
  /** Extra environment for the child process. */
  env: NodeJS.ProcessEnv
}

const CLI_RELATIVE = path.join(
  'node_modules',
  '@earendil-works',
  'pi-coding-agent',
  'dist',
  'bundle',
  'cli.js'
)

/** Pi requires Node.js >= 22.19. */
const MIN_NODE_MAJOR = 22
const MIN_NODE_MINOR = 19

function isScriptFile(target: string): boolean {
  return /\.(c|m)?js$/i.test(target)
}

/**
 * The asar archive hides the real files from `require`, so a bundled CLI that
 * has to be executed from disk has to live in the unpacked archive.
 */
function unpackedPath(): string {
  const appPath = app.getAppPath()
  return appPath.endsWith('app.asar')
    ? appPath.replace(/app\.asar$/, 'app.asar.unpacked')
    : appPath
}

/** The CLI the installed files carry; this is what the release shipped. */
function findShippedBundledCli(): string | null {
  // Inside a packaged app the CLI lives in the unpacked asar directory: files
  // inside the archive cannot be executed, so the unpacked copy wins.
  const candidates = [
    path.join(unpackedPath(), CLI_RELATIVE),
    path.join(app.getAppPath(), CLI_RELATIVE)
  ]
  for (const candidate of candidates) {
    if (isExistingFile(candidate)) return candidate
  }
  return null
}

/** What the cache key sees of an installed CLI overlay; none in a checkout. */
function overlayCacheKey(): string {
  if (!app.isPackaged) return ''
  try {
    return readPiCliOverlay()?.entry ?? ''
  } catch {
    return ''
  }
}

/**
 * The bundled CLI the app should launch.
 *
 * A packaged app can install a newer CLI into its own data folder without
 * touching the files the installer verified. That copy wins only while it is
 * newer than the one the app ships: after a release brings a newer agent, the
 * shipped copy is the right one again and the older overlay is ignored (the
 * next successful install removes it).
 */
export function findBundledCli(): string | null {
  const shipped = findShippedBundledCli()
  if (!app.isPackaged) return shipped
  const overlay = readPiCliOverlay()
  if (!overlay) return shipped
  if (!shipped) return overlay.entry
  const shippedVersion = piCliVersionAtEntry(shipped)
  if (!shippedVersion || isNewerVersion(overlay.version, shippedVersion)) return overlay.entry
  return shipped
}

function findOnPath(executable: string): string | null {
  const pathEnv = process.env.PATH ?? ''
  const exts =
    process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      const candidate = path.join(dir, executable + ext)
      if (isExistingFile(candidate)) return candidate
    }
  }
  return null
}

export function currentNodeVersion(): string {
  return process.versions.node
}

function nodeSatisfiesPi(): boolean {
  const [major, minor] = process.versions.node.split('.').map((n) => parseInt(n, 10))
  if (Number.isNaN(major)) return false
  if (major > MIN_NODE_MAJOR) return true
  return major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR
}

/**
 * Resolve how to launch the Pi CLI.
 *
 * Priority:
 *  1. an explicit path from the user settings
 *  2. the CLI bundled with the app
 *  3. a `pi` executable on PATH
 */
export function resolvePiLaunch(customPath?: string): PiLaunchSpec {
  const appPath = (() => { try { return app.getAppPath() } catch { return '' } })()
  const cacheKey = `${customPath?.trim() ?? ''}|${process.env.PATH ?? ''}|${appPath}|${process.env.NODE_OPTIONS ?? ''}|${overlayCacheKey()}`
  const hit = launchCacheHit(cacheKey)
  if (hit) return hit

  const remember = (spec: PiLaunchSpec): PiLaunchSpec => {
    cachedLaunch = { key: cacheKey, expiresAt: Date.now() + LAUNCH_CACHE_TTL_MS, spec }
    return { ...spec, prefixArgs: [...spec.prefixArgs], env: { ...spec.env } }
  }

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    // Pi writes protocol records to stdout; keep Node quiet about the bundle.
    NODE_OPTIONS: process.env.NODE_OPTIONS ?? ''
  }

  if (customPath && customPath.trim()) {
    const target = customPath.trim()
    if (isScriptFile(target)) {
      const node = nodeSatisfiesPi() ? process.execPath : findOnPath('node')
      if (node && isExistingFile(target)) {
        return remember({
          command: node,
          prefixArgs: [target],
          source: 'custom',
          display: target,
          env: node === process.execPath ? { ...baseEnv, ELECTRON_RUN_AS_NODE: '1' } : baseEnv
        })
      }
    } else if (isExistingFile(target)) {
      return remember({
        command: target,
        prefixArgs: [],
        source: 'custom',
        display: target,
        env: baseEnv
      })
    }
  }

  const bundled = findBundledCli()
  if (bundled) {
    if (nodeSatisfiesPi()) {
      return remember({
        command: process.execPath,
        prefixArgs: [bundled],
        source: 'bundled',
        display: bundled,
        env: { ...baseEnv, ELECTRON_RUN_AS_NODE: '1' }
      })
    }
    const systemNode = findOnPath('node')
    if (systemNode) {
      return remember({
        command: systemNode,
        prefixArgs: [bundled],
        source: 'bundled',
        display: `${systemNode} ${bundled}`,
        env: baseEnv
      })
    }
  }

  const onPath = findOnPath('pi')
  if (onPath) {
    return remember({
      command: onPath,
      prefixArgs: [],
      source: 'path',
      display: onPath,
      env: baseEnv
    })
  }

  return remember({
    command: '',
    prefixArgs: [],
    source: 'none',
    display: 'not found',
    env: baseEnv
  })
}
