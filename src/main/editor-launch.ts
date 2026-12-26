import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'

export interface EditorLaunchSpec {
  executable: string
  args: string[]
  env?: NodeJS.ProcessEnv
}

export interface WindowsWhereInvocation {
  executable: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
}

const NEGATIVE_CACHE_TTL_MS = 15_000
const MAX_EDITOR_CACHE_ENTRIES = 64
const PATH_SCAN_BATCH_SIZE = 16
const ALLOWED_WINDOWS_EXTENSIONS = new Set(['.exe', '.cmd', '.bat'])

type CachedEditorTemplate =
  | { kind: 'exe'; executable: string; mtimeMs: number; size: number }
  | {
      kind: 'wrapper'
      wrapperPath: string
      wrapperMtimeMs: number
      wrapperSize: number
      executable: string
      cli: string
    }
  | { kind: 'missing'; cachedAt: number }

const editorSpecCache = new Map<string, CachedEditorTemplate>()
let editorCacheHits = 0
let editorPathScans = 0

/** Clear the in-memory editor resolution cache (tests and benchmarks). */
export function clearEditorLaunchCacheForTests(): void {
  editorSpecCache.clear()
  editorCacheHits = 0
  editorPathScans = 0
}

/** Resolution counters for diagnostics and performance gates. */
export function getEditorLaunchStats(): {
  cacheHits: number
  pathScans: number
  entries: number
} {
  return {
    cacheHits: editorCacheHits,
    pathScans: editorPathScans,
    entries: editorSpecCache.size
  }
}

function windowsPathEnv(env: NodeJS.ProcessEnv): string {
  return env.PATH ?? env.Path ?? ''
}

function windowsPathExtEnv(env: NodeJS.ProcessEnv): string {
  return env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD'
}

/**
 * Parse drive-qualified or UNC directories from a Windows `PATH` string.
 *
 * Relative entries (including `.`), drive-root-relative entries (`\bin`), and
 * empty segments are dropped so neither CWD nor CWD's drive can ever shadow a
 * real editor binary — matching `NoDefaultCurrentDirectoryInExePath=1`.
 */
const WINDOWS_QUALIFIED_PATH_RE = /^(?:[a-zA-Z]:[\\/]|\\\\)/

function parseWindowsPathDirectories(pathValue: string): string[] {
  const dirs: string[] = []
  const seen = new Set<string>()
  for (const segment of pathValue.split(';')) {
    const trimmed = segment.trim().replace(/^"+|"+$/g, '').trim()
    if (!trimmed || !WINDOWS_QUALIFIED_PATH_RE.test(trimmed)) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    dirs.push(trimmed)
  }
  return dirs
}

function parseWindowsSearchExtensions(pathExtValue: string): string[] {
  const extensions: string[] = []
  const seen = new Set<string>()
  for (const part of pathExtValue.split(';')) {
    const ext = part.trim().toLowerCase()
    if (!ALLOWED_WINDOWS_EXTENSIONS.has(ext) || seen.has(ext)) continue
    seen.add(ext)
    extensions.push(ext)
  }
  for (const fallback of ['.exe', '.cmd', '.bat']) {
    if (!seen.has(fallback)) extensions.push(fallback)
  }
  return extensions
}

/**
 * Locate matching Windows `.exe`/`.cmd`/`.bat` files for `command` along `PATH`
 * without spawning `where.exe` and without ever searching the working directory.
 */
export async function findWindowsCommandInPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { stopOnFirstDir?: boolean } = {}
): Promise<string[]> {
  if (!/^[a-zA-Z0-9._-]+$/.test(command)) return []
  const dirs = parseWindowsPathDirectories(windowsPathEnv(env))
  if (dirs.length === 0) return []
  const explicitExt = path.win32.extname(command).toLowerCase()
  const names = ALLOWED_WINDOWS_EXTENSIONS.has(explicitExt)
    ? [command]
    : parseWindowsSearchExtensions(windowsPathExtEnv(env)).map((ext) => `${command}${ext}`)

  const found: string[] = []
  for (let start = 0; start < dirs.length; start += PATH_SCAN_BATCH_SIZE) {
    const batch = dirs.slice(start, start + PATH_SCAN_BATCH_SIZE)
    const perDir = await Promise.all(
      batch.map(async (dir) => {
        const matches: string[] = []
        const checks = await Promise.all(
          names.map(async (name) => {
            const candidate = path.win32.join(dir, name)
            try {
              const info = await stat(candidate)
              return info.isFile() ? candidate : null
            } catch {
              return null
            }
          })
        )
        for (const candidate of checks) {
          if (candidate) matches.push(candidate)
        }
        return matches
      })
    )
    for (const matches of perDir) {
      if (matches.length === 0) continue
      found.push(...matches)
      if (options.stopOnFirstDir) return found
    }
  }
  return found
}

function setCachedTemplate(key: string, entry: CachedEditorTemplate): void {
  editorSpecCache.delete(key)
  if (editorSpecCache.size >= MAX_EDITOR_CACHE_ENTRIES) {
    const oldest = editorSpecCache.keys().next().value
    if (oldest !== undefined) editorSpecCache.delete(oldest)
  }
  editorSpecCache.set(key, entry)
}

async function validateCachedTemplate(
  cached: CachedEditorTemplate,
  target: string,
  env: NodeJS.ProcessEnv
): Promise<{ hit: true; spec: EditorLaunchSpec | null } | { hit: false }> {
  if (cached.kind === 'missing') {
    if (Date.now() - cached.cachedAt < NEGATIVE_CACHE_TTL_MS) {
      return { hit: true, spec: null }
    }
    return { hit: false }
  }
  if (cached.kind === 'exe') {
    try {
      const info = await stat(cached.executable)
      if (info.isFile() && info.mtimeMs === cached.mtimeMs && info.size === cached.size) {
        return { hit: true, spec: { executable: cached.executable, args: [target] } }
      }
    } catch {
      /* executable moved or removed */
    }
    return { hit: false }
  }
  try {
    const [wrapperInfo, exeInfo, cliInfo] = await Promise.all([
      stat(cached.wrapperPath),
      stat(cached.executable),
      stat(cached.cli)
    ])
    if (
      wrapperInfo.isFile() &&
      wrapperInfo.mtimeMs === cached.wrapperMtimeMs &&
      wrapperInfo.size === cached.wrapperSize &&
      exeInfo.isFile() &&
      cliInfo.isFile()
    ) {
      return {
        hit: true,
        spec: {
          executable: cached.executable,
          args: [cached.cli, target],
          env: { ...env, VSCODE_DEV: '', ELECTRON_RUN_AS_NODE: '1' }
        }
      }
    }
  } catch {
    /* wrapper, executable, or CLI script moved or removed */
  }
  return { hit: false }
}

/**
 * Build an explicit System32 `where.exe` invocation that refuses CWD lookup.
 *
 * Without an explicit System32 path, safe `cwd`, and
 * `NoDefaultCurrentDirectoryInExePath=1`, a malicious `code.exe`/`code.cmd` in
 * the process working directory can shadow the real editor binary.
 */
export function windowsWhereInvocation(
  command: string,
  env: NodeJS.ProcessEnv = process.env
): WindowsWhereInvocation {
  const systemRoot = env.SystemRoot?.trim() || 'C:\\Windows'
  return {
    executable: path.win32.join(systemRoot, 'System32', 'where.exe'),
    args: [command],
    cwd: systemRoot,
    env: { ...env, NoDefaultCurrentDirectoryInExePath: '1' }
  }
}

/** Resolve the app and CLI entrypoint from a Windows editor's standard .cmd wrapper. */
export function windowsEditorLaunchSpec(wrapperPath: string, target: string): EditorLaunchSpec | null {
  try {
    const source = readFileSync(wrapperPath, 'utf8')
    const launch = source.match(/"([^"\r\n]+\.exe)"\s+"([^"\r\n]+\.js)"/i)
    if (!launch?.[1] || !launch[2]) return null

    const expand = (reference: string): string | null => {
      if (reference.includes('%') && !/^%~dp0/i.test(reference)) return null
      const relative = reference.replace(/^%~dp0/i, '')
      return path.resolve(path.dirname(wrapperPath), relative)
    }
    const executable = expand(launch[1])
    const cli = expand(launch[2])
    if (!executable || !cli || !existsSync(executable) || !existsSync(cli)) return null

    return {
      executable,
      args: [cli, target],
      env: { ...process.env, VSCODE_DEV: '', ELECTRON_RUN_AS_NODE: '1' }
    }
  } catch {
    return null
  }
}

export interface EditorLaunchOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  runWhere?: (invocation: WindowsWhereInvocation) => Promise<string>
}

/** Resolve a configured editor without asking a shell to parse the file path. */
export async function editorLaunchSpec(
  opener: string,
  target: string,
  options: EditorLaunchOptions = {}
): Promise<EditorLaunchSpec | null> {
  const command = opener === 'vscode' ? 'code' : opener
  if (!/^[a-zA-Z0-9._-]+$/.test(command)) return null
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return { executable: command, args: [target] }

  const env = options.env ?? process.env
  const useDirectPathScan = !options.runWhere
  const cacheKey = `${command.toLowerCase()}\0${windowsPathEnv(env)}\0${windowsPathExtEnv(env)}`

  if (useDirectPathScan) {
    const cached = editorSpecCache.get(cacheKey)
    if (cached) {
      const validated = await validateCachedTemplate(cached, target, env)
      if (validated.hit) {
        editorCacheHits += 1
        return validated.spec
      }
      editorSpecCache.delete(cacheKey)
    }
  }

  let candidates: string[]
  if (useDirectPathScan) {
    editorPathScans += 1
    candidates = await findWindowsCommandInPath(command, env)
  } else {
    const invocation = windowsWhereInvocation(command, env)
    try {
      const stdout = await options.runWhere!(invocation)
      candidates = stdout
        .split(/\r?\n/)
        .map((candidate) => candidate.trim())
        .filter(Boolean)
    } catch {
      return null
    }
  }

  for (const candidate of candidates) {
    const extension = path.extname(candidate).toLowerCase()
    if (extension === '.exe') {
      if (useDirectPathScan) {
        try {
          const info = await stat(candidate)
          if (info.isFile()) {
            setCachedTemplate(cacheKey, {
              kind: 'exe',
              executable: candidate,
              mtimeMs: info.mtimeMs,
              size: info.size
            })
          }
        } catch {
          /* skip caching if stat raced */
        }
      }
      return { executable: candidate, args: [target] }
    }
    if (extension === '.cmd' || extension === '.bat') {
      const wrapped = windowsEditorLaunchSpec(candidate, target)
      if (wrapped) {
        if (useDirectPathScan) {
          try {
            const info = await stat(candidate)
            if (info.isFile() && wrapped.args[0]) {
              setCachedTemplate(cacheKey, {
                kind: 'wrapper',
                wrapperPath: candidate,
                wrapperMtimeMs: info.mtimeMs,
                wrapperSize: info.size,
                executable: wrapped.executable,
                cli: wrapped.args[0]
              })
            }
          } catch {
            /* skip caching if stat raced */
          }
        }
        return wrapped.env ? { ...wrapped, env: { ...env, VSCODE_DEV: '', ELECTRON_RUN_AS_NODE: '1' } } : wrapped
      }
    }
  }
  if (useDirectPathScan) {
    setCachedTemplate(cacheKey, { kind: 'missing', cachedAt: Date.now() })
  }
  return null
}

/** Start a detached process with shell parsing disabled. */
export async function spawnEditor(spec: EditorLaunchSpec): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    try {
      const child = spawn(spec.executable, spec.args, {
        detached: true,
        env: spec.env ?? process.env,
        shell: false,
        stdio: 'ignore',
        windowsHide: true
      })
      child.once('error', () => resolve(false))
      child.once('spawn', () => {
        child.unref()
        resolve(true)
      })
    } catch {
      resolve(false)
    }
  })
}

/** Start a configured editor, reporting whether its process launched. */
export async function launchEditor(opener: string, target: string): Promise<boolean> {
  const spec = await editorLaunchSpec(opener, target)
  return spec ? await spawnEditor(spec) : false
}
