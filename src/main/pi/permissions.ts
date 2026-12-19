import { lstatSync, realpathSync, statSync } from 'node:fs'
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

function hasUnsafeSearchPattern(value: unknown): boolean {
  if (value === undefined) return false
  if (typeof value !== 'string') return true
  if (/^[@~]|^file:/i.test(value)) return true
  if (path.isAbsolute(value)) return true
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value)) return true
  return false
}

export function canAutoApprove(approval: ToolApproval, cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (approval.toolSource !== 'builtin' || !AUTO_APPROVE_TOOLS.has(approval.toolName)) return false
  if (approval.toolName === 'find' && hasUnsafeSearchPattern(approval.input.pattern)) return false
  if (approval.toolName === 'grep' && hasUnsafeSearchPattern(approval.input.glob)) return false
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
    const target = path.resolve(workingDirectory, raw)
    const sessionRoot = resolveRealPath(cwd)
    const root = resolveRealPath(workingDirectory)
    const inside = (relative: string) => relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    if (!inside(path.relative(sessionRoot, root))) return false
    const lexical = path.relative(workingDirectory, target)
    const realTarget = realPath(target)
    const resolved = path.relative(root, realTarget)
    if (!inside(lexical) || !inside(resolved)) return false
    const configuredHfCredentials = huggingFaceCredentialPaths(workingDirectory, env).map(realPath)
    if (configuredHfCredentials.some((credential) => [target, realTarget].some((candidate) => inside(path.relative(credential, candidate))))) return false
    const absolute = path.relative(path.parse(root).root, realTarget)
    const file = statSync(target, { throwIfNoEntry: false })
    if (file?.isFile() && file.nlink > 1) return false
    const protectedPath = /^(?:\.git|\.pi|\.agents|node_modules|\.ssh|\.aws|\.docker|\.azure|\.kube|\.gnupg|\.env(?:\..*)?|\.envrc|\.npmrc|\.netrc|\.pypirc|\.git-credentials|auth\.json|application_default_credentials\.json|credentials(?:\.(?:json|ya?ml|toml|ini))?|service[-_]account(?:\.[^.]+)?|secrets?(?:\.(?:json|ya?ml|toml|ini))?|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.*\.(?:pem|key|p12|pfx|jks|keystore))$/i
    return ![absolute, lexical, resolved].some((relative) => {
      const parts = relative.split(path.sep).map((part) => part.replace(/[ .]+$/, ''))
      return parts.some((part) => protectedPath.test(part)) ||
        parts.some((part, index) =>
          part.toLowerCase() === '.config' && ['gcloud', 'gh'].includes(parts[index + 1]?.toLowerCase())
        ) ||
        parts.some((part, index) =>
          part.toLowerCase() === '.cache' &&
          parts[index + 1]?.toLowerCase() === 'huggingface' &&
          ['token', 'stored_tokens'].includes(parts[index + 2]?.toLowerCase())
        )
    })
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
    // The swarm roster tools only move work between this app's own processes;
    // each worker's own tool calls are approved separately in its child.
    for (const name of ['swarm_spawn', 'swarm_task', 'swarm_collect', 'swarm_message', 'swarm_status', 'swarm_disband']) {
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
    const { toolName, input, toolSource, cwd } = value as Record<string, unknown>
    if (typeof toolName !== 'string' || !input || typeof input !== 'object' || Array.isArray(input)) return
    if (toolSource !== undefined && typeof toolSource !== 'string') return
    if (cwd !== undefined && (typeof cwd !== 'string' || !path.isAbsolute(cwd))) return
    return {
      toolName,
      input: input as Record<string, unknown>,
      ...(typeof toolSource === 'string' ? { toolSource } : {}),
      ...(typeof cwd === 'string' ? { cwd } : {})
    }
  } catch {
    return undefined
  }
}
