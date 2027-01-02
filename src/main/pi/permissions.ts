import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { ASK_USER_TOOL_NAME, SKILL_TOOL_NAME, type ToolApproval } from '@shared/types'

/** Use native realpath so Windows 8.3 short names expand to canonical long names. */
function resolveRealPath(target: string): string {
  return typeof realpathSync.native === 'function' ? realpathSync.native(target) : realpathSync(target)
}

/** Resolve existing ancestors too, so a new file beneath a symlink cannot escape. */
function realPath(target: string): string {
  const missing: string[] = []
  while (!lstatSync(target, { throwIfNoEntry: false })) {
    const parent = path.dirname(target)
    if (parent === target) throw new Error('No existing ancestor')
    missing.unshift(path.basename(target))
    target = parent
  }
  return path.join(resolveRealPath(target), ...missing)
}

function huggingFaceCredentialPaths(cwd: string, env: NodeJS.ProcessEnv): string[] {
  const resolveConfigPath = (value: string) => {
    const expanded = value.replace(/^~(?=$|[\\/])/, homedir())
    return path.resolve(cwd, expanded)
  }
  const cacheHome = env.HF_HOME
    ? resolveConfigPath(env.HF_HOME)
    : path.join(env.XDG_CACHE_HOME ? resolveConfigPath(env.XDG_CACHE_HOME) : path.join(homedir(), '.cache'), 'huggingface')
  return [
    env.HF_TOKEN_PATH ? resolveConfigPath(env.HF_TOKEN_PATH) : path.join(cacheHome, 'token'),
    path.join(cacheHome, 'stored_tokens')
  ]
}

const AUTO_APPROVE_TOOLS = new Set(['read', 'write', 'edit', 'grep', 'find', 'ls'])
const DEFAULTABLE_SEARCH_TOOLS = new Set(['grep', 'find', 'ls'])
const PROTECTED_PATH_SEGMENT =
  /^(?:\.git|\.pi|\.agents|node_modules|\.ssh|\.aws|\.docker|\.azure|\.kube|\.gnupg|\.env(?:\..*)?|\.envrc|\.npmrc|\.netrc|\.pypirc|\.git-credentials|auth\.json|application_default_credentials\.json|credentials(?:\.(?:json|ya?ml|toml|ini))?|service[-_]account(?:\.[^.]+)?|secrets?(?:\.(?:json|ya?ml|toml|ini))?|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.*\.(?:pem|key|p12|pfx|jks|keystore))$/i
const PROTECTED_SAMPLE_SEGMENTS = [
  '.git', '.pi', '.agents', 'node_modules',
  '.ssh', '.aws', '.docker', '.azure', '.kube', '.gnupg',
  '.env', '.env.local', '.env.production', '.envrc',
  '.npmrc', '.netrc', '.pypirc', '.git-credentials',
  'auth.json', 'application_default_credentials.json',
  'credentials', 'credentials.json', 'credentials.yaml', 'credentials.yml', 'credentials.toml', 'credentials.ini',
  'service-account', 'service-account.json', 'service_account.json', 'service-account.txt',
  'secret', 'secrets', 'secret.json', 'secrets.json', 'secrets.yaml', 'secrets.yml', 'secrets.toml', 'secrets.ini',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_rsa_sk', 'id_ed25519_sk',
  'cert.pem', 'priv.key', 'cert.p12', 'cert.pfx', 'trust.jks', 'app.keystore'
]
const MAX_BRACE_EXPANSIONS = 64
const MAX_GREP_SCAN_ENTRIES = 2000
const MAX_GREP_SCAN_DEPTH = 16

function isProtectedRelativeParts(rawParts: string[]): boolean {
  const parts = rawParts.map((part) => part.replace(/[ .]+$/, ''))
  return (
    parts.some((part) => PROTECTED_PATH_SEGMENT.test(part)) ||
    parts.some(
      (part, index) =>
        part.toLowerCase() === '.config' && ['gcloud', 'gh'].includes(parts[index + 1]?.toLowerCase() ?? '')
    ) ||
    parts.some(
      (part, index) =>
        part.toLowerCase() === '.cache' &&
        parts[index + 1]?.toLowerCase() === 'huggingface' &&
        ['token', 'stored_tokens'].includes(parts[index + 2]?.toLowerCase() ?? '')
    )
  )
}

function expandBraces(pattern: string, backslashIsEscape: boolean): string[] | null {
  let patterns = [pattern]
  for (;;) {
    const next: string[] = []
    let expandedAny = false
    for (const current of patterns) {
      let open = -1
      let close = -1
      for (let i = 0; i < current.length; i += 1) {
        const ch = current[i]
        if (backslashIsEscape && ch === '\\') {
          i += 1
          continue
        }
        if (ch === '{') {
          open = i
        } else if (ch === '}') {
          if (open === -1) return null
          close = i
          break
        }
      }
      if (close === -1) {
        if (open !== -1) return null
        next.push(current)
        continue
      }
      expandedAny = true
      const prefix = current.slice(0, open)
      const suffix = current.slice(close + 1)
      const body = current.slice(open + 1, close)
      const alternatives: string[] = []
      let start = 0
      for (let i = 0; i < body.length; i += 1) {
        const ch = body[i]
        if (backslashIsEscape && ch === '\\') {
          i += 1
          continue
        }
        if (ch === ',') {
          alternatives.push(body.slice(start, i))
          start = i + 1
        }
      }
      alternatives.push(body.slice(start))
      for (const alt of alternatives) {
        next.push(prefix + alt + suffix)
        if (next.length > MAX_BRACE_EXPANSIONS) return null
      }
    }
    patterns = next
    if (!expandedAny) return patterns
  }
}

function escapeRegExpChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function globSegmentToRegex(segment: string, backslashIsEscape: boolean): RegExp | null {
  let source = '^'
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]
    if (backslashIsEscape && ch === '\\') {
      if (i + 1 >= segment.length) return null
      source += escapeRegExpChar(segment[++i])
      continue
    }
    if (ch === '*') {
      source += '.*'
      continue
    }
    if (ch === '?') {
      source += '.'
      continue
    }
    if (ch === '[') {
      let j = i + 1
      let body = ''
      if (j < segment.length && (segment[j] === '!' || segment[j] === '^')) {
        body += '^'
        j += 1
      }
      let closed = false
      const startContent = j
      for (; j < segment.length; j += 1) {
        const c = segment[j]
        if (backslashIsEscape && c === '\\') {
          if (j + 1 >= segment.length) return null
          body += escapeRegExpChar(segment[++j])
          continue
        }
        if (c === ']' && j > startContent) {
          closed = true
          break
        }
        if (c === '\\' || c === '[' || c === ']') {
          body += '\\' + c
        } else {
          body += c
        }
      }
      if (!closed) return null
      source += `[${body}]`
      i = j
      continue
    }
    source += escapeRegExpChar(ch)
  }
  source += '$'
  try {
    return new RegExp(source, 'i')
  } catch {
    return null
  }
}

function unescapeGlobSegment(segment: string, backslashIsEscape: boolean): string {
  if (!backslashIsEscape) return segment
  let out = ''
  for (let i = 0; i < segment.length; i += 1) {
    if (segment[i] === '\\' && i + 1 < segment.length) {
      out += segment[++i]
    } else {
      out += segment[i]
    }
  }
  return out
}

function patternInterpretationMatchesProtected(raw: string, backslashIsEscape: boolean): boolean {
  const normalized = (backslashIsEscape ? raw : raw.replaceAll('\\', '/')).replace(/^(?:\.\/)+/, '')
  const expanded = expandBraces(normalized, backslashIsEscape)
  if (!expanded) return true
  for (const pattern of expanded) {
    const segments = pattern.split('/').filter((seg) => seg.length > 0 && seg !== '.')
    if (segments.length === 0) continue
    if (segments.some((seg) => seg === '..')) return true
    if (segments[segments.length - 1] === '**') return true

    const compiled: (RegExp | null)[] = []
    for (const seg of segments) {
      if (seg === '**') {
        compiled.push(null)
        continue
      }
      const unescaped = unescapeGlobSegment(seg, backslashIsEscape).replace(/[ .]+$/, '')
      if (PROTECTED_PATH_SEGMENT.test(unescaped)) return true
      const re = globSegmentToRegex(seg, backslashIsEscape)
      if (!re) return true
      if (PROTECTED_SAMPLE_SEGMENTS.some((sample) => re.test(sample))) return true
      compiled.push(re)
    }

    // Catch multi-segment protected chains (.config/{gcloud,gh} and .cache/huggingface/{token,stored_tokens}).
    for (let i = 0; i < compiled.length; i += 1) {
      const first = compiled[i]
      if (!first) continue
      if (first.test('.config')) {
        for (let j = i + 1; j < compiled.length; j += 1) {
          const second = compiled[j]
          if (!second) continue
          if (second.test('gcloud') || second.test('gh')) return true
          if (j === i + 1) break
        }
      }
      if (first.test('.cache')) {
        for (let j = i + 1; j < compiled.length; j += 1) {
          const second = compiled[j]
          if (!second) continue
          if (second.test('huggingface')) {
            for (let k = j + 1; k < compiled.length; k += 1) {
              const third = compiled[k]
              if (!third) continue
              if (third.test('token') || third.test('stored_tokens')) return true
              if (k === j + 1) break
            }
          }
          if (j === i + 1) break
        }
      }
    }
  }
  return false
}

function hasUnsafeSearchPattern(value: unknown, allowNegation = false): boolean {
  if (value === undefined) return false
  if (typeof value !== 'string') return true
  if (value.includes('\0') || /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/.test(value)) return true
  const isNegated = allowNegation && value.startsWith('!') && !value.startsWith('!!')
  const candidate = isNegated ? value.slice(1) : value
  if (/^[@~]|^file:/i.test(candidate)) return true
  if (path.isAbsolute(candidate)) return true
  if (process.platform === 'win32' && (candidate.startsWith('/') || candidate.includes(':'))) return true
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(candidate)) return true
  if (isNegated) return false
  if (patternInterpretationMatchesProtected(candidate, true)) return true
  if (candidate.includes('\\') && patternInterpretationMatchesProtected(candidate, false)) return true
  return false
}

/**
 * Every spelling Pi's `readCandidates()` tries on disk (straight `'` -> curly
 * `’`, space before `AM.`/`PM.` -> `\u202F`, NFC -> NFD decomposition). Every
 * candidate must pass containment, hardlink, and protected-path checks.
 */
function readCandidateSpellings(raw: string): string[] {
  const decomposed = raw.normalize('NFD')
  const amPm = (value: string) => value.replace(/ (AM|PM)\./gi, '\u202F$1.')
  return [...new Set([
    raw,
    amPm(raw),
    decomposed,
    amPm(decomposed),
    raw.replace(/'/g, '\u2019'),
    decomposed.replace(/'/g, '\u2019'),
    amPm(raw).replace(/'/g, '\u2019'),
    amPm(decomposed).replace(/'/g, '\u2019')
  ])]
}

/**
 * Pi's builtin `grep` passes `--hidden` to ripgrep, which searches dotfiles and
 * `.git/` directly inside the search root. Require confirmation whenever a
 * directory grep could touch any protected file or directory (or exceeds the
 * bounded scan cap).
 */
function directoryContainsProtectedEntry(
  realDir: string,
  configuredHfCredentials: readonly string[],
  inside: (relative: string) => boolean
): boolean {
  const rootPrefix = path.parse(realDir).root
  const queue: [string, number][] = [[realDir, 0]]
  let seen = 0
  while (queue.length > 0) {
    const [currentDir, depth] = queue.shift()!
    let entries
    try {
      entries = readdirSync(currentDir, { withFileTypes: true })
    } catch {
      return true
    }
    for (const entry of entries) {
      seen += 1
      if (seen > MAX_GREP_SCAN_ENTRIES) return true
      const fullPath = path.join(currentDir, entry.name)
      const relFromFsRoot = path.relative(rootPrefix, fullPath)
      if (isProtectedRelativeParts(relFromFsRoot.split(path.sep))) return true
      if (
        configuredHfCredentials.some(
          (credential) =>
            inside(path.relative(credential, fullPath)) || inside(path.relative(fullPath, credential))
        )
      ) {
        return true
      }
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (depth >= MAX_GREP_SCAN_DEPTH) return true
        queue.push([fullPath, depth + 1])
      }
    }
  }
  return false
}

export function canAutoApprove(approval: ToolApproval, cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (approval.toolSource !== 'builtin' || !AUTO_APPROVE_TOOLS.has(approval.toolName)) return false
  if (approval.toolName === 'find' && hasUnsafeSearchPattern(approval.input.pattern, false)) return false
  if (approval.toolName === 'grep' && hasUnsafeSearchPattern(approval.input.glob, true)) return false
  const raw =
    approval.input.path === undefined && DEFAULTABLE_SEARCH_TOOLS.has(approval.toolName)
      ? '.'
      : approval.input.path
  if (typeof raw !== 'string' || !raw || /^[@~]|^file:/i.test(raw)) return false
  // Pi expands these spellings before using them. Ambiguous paths need approval.
  if (/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/.test(raw)) return false
  if (process.platform === 'win32' && (raw.startsWith('/') || raw.replace(/^[a-z]:/i, '').includes(':'))) return false
  try {
    const workingDirectory = approval.cwd ?? cwd
    const sessionRoot = resolveRealPath(cwd)
    const root = resolveRealPath(workingDirectory)
    const inside = (relative: string) => relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    if (!inside(path.relative(sessionRoot, root))) return false
    const configuredHfCredentials = huggingFaceCredentialPaths(workingDirectory, env).map(realPath)
    const fsRoot = path.parse(root).root
    for (const candidateRaw of readCandidateSpellings(raw)) {
      const target = path.resolve(workingDirectory, candidateRaw)
      const lexical = path.relative(workingDirectory, target)
      const realTarget = realPath(target)
      const resolved = path.relative(root, realTarget)
      if (!inside(lexical) || !inside(resolved)) return false
      if (configuredHfCredentials.some((credential) => [target, realTarget].some((candidate) => inside(path.relative(credential, candidate))))) return false
      const absolute = path.relative(fsRoot, realTarget)
      const file = statSync(target, { throwIfNoEntry: false })
      if (file?.isFile() && file.nlink > 1) return false
      if ([absolute, lexical, resolved].some((relative) => isProtectedRelativeParts(relative.split(path.sep)))) {
        return false
      }
      if (approval.toolName === 'grep' && file?.isDirectory()) {
        if (directoryContainsProtectedEntry(realTarget, configuredHfCredentials, inside)) return false
      }
    }
    return true
  } catch {
    return false
  }
}

/**
 * A private dialog title keeps ordinary extension confirmations out of this gate.
 *
 * `taskModeExtensionPath`, `swarmExtensionPath`, `computerExtensionPath`, and
 * `imageExtensionPath` are the generated files this app writes for its own
 * extensions. A tool is exempt by **source**, never by name alone: any other
 * extension — a global Pi package, a project extension — may register a tool
 * called `swarm_task`, `desktop_todo`, `computer`, or `generate_image`, and an
 * exemption matched on the name would let it run without the confirmation every
 * other tool needs. A name that resolves to another source falls through to
 * `decide`, so a squatted name costs a dialog instead of a silent approval.
 */
export function permissionExtension(
  title: string,
  exemptDesktopTools = true,
  taskModeExtensionPath?: string,
  swarmExtensionPath?: string,
  computerExtensionPath?: string,
  imageExtensionPath?: string,
  sideChatExtensionPath?: string,
  browserExtensionPath?: string
): string {
  const ownedTools: Record<string, string> = {}
  if (exemptDesktopTools) {
    for (const name of ['desktop_goal_finish', 'exit_plan_mode', 'desktop_todo', ASK_USER_TOOL_NAME, SKILL_TOOL_NAME]) {
      if (taskModeExtensionPath) ownedTools[name] = taskModeExtensionPath
    }
    // Worker calls use child approvals. Keep swarm_integrate OUT of this
    // exemption: its check commands and main update require normal approval.
    for (const name of ['swarm_spawn', 'swarm_task', 'swarm_collect', 'swarm_message', 'swarm_status', 'swarm_revert', 'swarm_disband']) {
      if (swarmExtensionPath) ownedTools[name] = swarmExtensionPath
    }
    // Switches the user turned on deliberately. `computer` is only offered after
    // the Settings switch, and a per-click dialog would make the observe/act loop
    // unusable; `generate_image` is the composer's own action. Both are verified
    // by extension source path so third-party extensions cannot squat the names.
    if (computerExtensionPath) ownedTools.computer = computerExtensionPath
    // Browser Use is the same bargain one step further out: the Plugins switch
    // is the approval, and a confirmation per navigate/click would make a page
    // walk unusable. Matched by source path, so a foreign `browser` tool still
    // asks.
    if (browserExtensionPath) ownedTools.browser = browserExtensionPath
    if (imageExtensionPath) ownedTools.generate_image = imageExtensionPath
    // Side Chat main-context inspection tools call back over localhost with a
    // per-process capability token. Verified strictly by extension source path.
    if (sideChatExtensionPath) {
      for (const name of ['inspect_main_conversation', 'inspect_main_changes']) {
        ownedTools[name] = sideChatExtensionPath
      }
    }
  }
  return `export default function (pi) {
    let pending = Promise.resolve();
    const ownedTools = new Map(Object.entries(${JSON.stringify(ownedTools)}));
    // The values the reader approved must not change. A container, though, has
    // to stay extensible: Pi and other extensions add fields to a tool's input
    // after this hook (a bash tool without a timeout gets one injected, for
    // instance), and freezing the object made that harmless write throw
    // "Cannot add property timeout, object is not extensible" — every bash call
    // in the app failed before it ran. So each approved value is made
    // non-writable while the objects and arrays around them accept new items.
    const lockedOptionalFields = {
      grep: ['path', 'glob', 'pattern', 'cwd'],
      find: ['path', 'pattern', 'cwd'],
      ls: ['path', 'cwd']
    };
    function protect(value, seen = new WeakSet()) {
      if (!value || typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
      const keys = Array.isArray(value)
        ? Array.from({ length: value.length }, (_, index) => index)
        : Object.keys(value);
      for (const key of keys) {
        protect(value[key], seen);
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !descriptor.configurable) continue;
        Object.defineProperty(value, key, {
          value: descriptor.value,
          writable: false,
          enumerable: descriptor.enumerable,
          configurable: false
        });
      }
    }
    function lockOptionalFields(toolName, input) {
      const fields = lockedOptionalFields[toolName];
      if (!fields || !input || typeof input !== 'object' || Array.isArray(input)) return;
      for (const field of fields) {
        const descriptor = Object.getOwnPropertyDescriptor(input, field);
        if (!descriptor) {
          Object.defineProperty(input, field, {
            value: undefined,
            writable: false,
            enumerable: false,
            configurable: false
          });
        } else if (descriptor.configurable) {
          Object.defineProperty(input, field, {
            value: descriptor.value,
            writable: false,
            enumerable: descriptor.enumerable,
            configurable: false
          });
        } else if (descriptor.writable || descriptor.set) {
          throw new Error('Could not lock tool input field: ' + field);
        }
      }
    }
    function sourcePathOf(name) {
      // The first registration wins here, so a squatted name resolves to the
      // foreign tool and the call is confirmed instead of exempted.
      return pi.getAllTools().find(tool => tool.name === name)?.sourceInfo?.path;
    }
    pi.on('session_start', (_event, ctx) => ctx.ui.setStatus(${JSON.stringify(title)}, 'ready'));${!exemptDesktopTools ? `
    // Detached subagent/swarm children on POSIX sit in their own process group,
    // so a SIGKILL of the parent Pi process cannot reach them via -parentPid.
    // Watch ppid directly so orphaned children tear down their own process group.
    const watchParentPid = Number(process.env.PI_DESKTOP_WATCH_PARENT_PID);
    if (process.platform !== 'win32' && Number.isSafeInteger(watchParentPid) && watchParentPid > 1 && process.ppid === watchParentPid) {
      const parentWatchTimer = setInterval(() => {
        if (process.ppid !== watchParentPid) {
          clearInterval(parentWatchTimer);
          try { process.kill(-process.pid, 'SIGKILL'); } catch {}
          process.exit(1);
        }
      }, 2000);
      if (typeof parentWatchTimer.unref === 'function') parentWatchTimer.unref();
      pi.on('session_shutdown', () => clearInterval(parentWatchTimer));
    }` : ''}
    pi.on('tool_call', (event, ctx) => {
      // Mode, swarm, and desktop-owned tools record session state or run their
      // own approval, verified strictly against the generated extension path.
      const ownedPath = ownedTools.get(event.toolName);
      if (ownedPath && sourcePathOf(event.toolName) === ownedPath) return;
      const decide = async () => {
        if (ctx.signal?.aborted || !ctx.hasUI) return { block: true, reason: 'Tool approval is unavailable', terminate: true };
        try {
          const tool = pi.getAllTools().find(tool => tool.name === event.toolName);
          const toolSource = tool?.sourceInfo?.source;
          const approval = {toolName:event.toolName,input:event.input,cwd:ctx.cwd};
          if (typeof toolSource === 'string') approval.toolSource = toolSource;
          const allowed = await ctx.ui.confirm(${JSON.stringify(title)}, JSON.stringify(approval));
          if (allowed && !ctx.signal?.aborted) {
            // Later extension hooks run after this approval: they may add to the
            // input, but what the reader approved cannot be rewritten, and the
            // object itself cannot be swapped for another one. An input that
            // cannot be protected is not an approval at all, so the call is
            // refused instead of running on a promise that no longer holds.
            try {
              protect(event.input);
              lockOptionalFields(event.toolName, event.input);
              Object.defineProperty(event, 'input', {
                value: event.input,
                writable: false,
                enumerable: true,
                configurable: false
              });
            } catch {
              return { block: true, reason: 'The approved tool input could not be protected', terminate: true };
            }
            return;
          }
        } catch {}
        return { block: true, reason: 'The user did not approve this tool operation', terminate: true };
      };
      const result = pending.then(decide);
      pending = result.then(() => {}, () => {});
      return result;
    });
  }`
}

export function parseToolApproval(message?: string): ToolApproval | undefined {
  try {
    const value: unknown = JSON.parse(message ?? '')
    if (!value || typeof value !== 'object') return
    const { toolName, input, toolSource, cwd, workerName } = value as Record<string, unknown>
    if (typeof toolName !== 'string' || !input || typeof input !== 'object' || Array.isArray(input)) return
    if (toolSource !== undefined && typeof toolSource !== 'string') return
    if (cwd !== undefined && (typeof cwd !== 'string' || !path.isAbsolute(cwd))) return
    if (workerName !== undefined && (typeof workerName !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(workerName))) {
      return
    }
    return {
      toolName,
      input: input as Record<string, unknown>,
      ...(typeof toolSource === 'string' ? { toolSource } : {}),
      ...(typeof cwd === 'string' ? { cwd } : {}),
      ...(typeof workerName === 'string' ? { workerName } : {})
    }
  } catch {
    return undefined
  }
}
