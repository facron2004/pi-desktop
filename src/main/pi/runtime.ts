import { app } from 'electron'
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { encodeWorkspaceDir, resolveSessionFilePath, resolveSessionRoot, resolveSessionRoots } from '../sessions'
import {
  SIDE_CHAT_DIR_NAME,
  SIDE_CHAT_STATUS_KEY,
  SUBAGENT_EDITOR_CANCEL_STATUS_KEY,
  SUBAGENT_EDITOR_PENDING_STATUS_KEY
} from '@shared/types'
import type {
  ExtensionUiResponse,
  GoalExperience,
  ExtensionUiRequest,
  PermissionMode,
  PiEvent,
  PiState,
  RpcTraceHint,
  RuntimeStartOptions,
  RuntimeStatus,
  SessionRuntimeRole,
  SkillContextMode
} from '@shared/types'
import { resolvePiLaunch } from './locate'
import { formatProcessExit, PiRpcClient, PiRpcTimeoutError } from './rpc-client'
import { markBoot } from './boot-timing'
import { buildRpcArgs } from './rpc-args'
import { canAutoApprove, parseToolApproval, permissionExtension } from './permissions'
import { ensurePatientRetrySettingsAsync } from './retry-policy'
import { sideChatExtension } from './side-chat'
import { taskModesExtension } from './task-modes'
import { subagentExtension } from './subagent'
import { swarmExtension, swarmWorkerContextExtension } from './swarm'
import type { AgentPreset } from './agents'
import { computerUseCacheDir, computerUseExtension } from './computer-use'
import { browserUseExtension } from './browser-use'
import { imageToolExtension } from './image-tool'
import { normaliseImageOutputDir } from '../image-generation'
import { contextBreakdownExtension } from './context-breakdown'
import { generationTimingExtension } from './generation-timing'
import { hooksExtension } from './hooks'
import { HOOKS_FILE_NAME } from '@shared/hooks'
import { providerControlsExtension } from './provider-controls'
import { workspaceToolsExtension } from './workspace-tools'
import {
  allowlistedEnv,
  callerFrames,
  emitTrace,
  readTraceHint,
  redactArgv,
  rpcTraceEnabled,
  sessionObservation,
  shouldProbeState,
  type RpcOutboundMeta
} from './trace'

// Pi reads its first command after loading resources and awaiting session_start hooks.
const STARTUP_STATE_TIMEOUT_MS = 90_000
/**
 * Grace after Pi's own dialog timeout before the id stops being reported as
 * pending. Pi resolves a timed request on its own without publishing a cancel
 * record, so the client has to forget it on the deadline — and must not write
 * a late `extension_ui_response` for a request Pi already closed.
 */
const EXTENSION_UI_TIMEOUT_GRACE_MS = 300

export interface RuntimeOptions {
  customPiPath?: string
  getCustomPiPath?: () => string | undefined
  getSessionRoots?: () => readonly string[]
  getSessionDir?: (cwd: string, options?: { role?: SessionRuntimeRole }) => string | undefined
  /** Register a per-runtime capability token with the localhost Side Chat bridge. */
  registerSideChatBridge?: (
    sideOwnerId: string,
    parentSessionKey: string | undefined,
    cwd: string
  ) => Promise<{ bridgeUrl: string; bridgeToken: string; revoke: () => void }>
  /** Trust project-local configuration such as `.pi/settings.json`. */
  trustProject?: boolean
  /** The trust choice for the folder this process will run in. */
  getTrustProject?: (cwd?: string) => boolean
  getPermissionMode?: () => PermissionMode
  /** Read at process start. A later Settings change reaches a live process by command. */
  getComputerUse?: () => boolean
  /** Browser Use follows the same rule: start-time seed, then `/desktop-browser`. */
  getBrowserUse?: () => boolean
  /**
   * Whether installed skills are advertised in the system prompt. Seeded at
   * process start; a later Settings change arrives as `/desktop-skills`.
   */
  getSkillContext?: () => SkillContextMode
  /**
   * The app-wide browser bridge. Handed to every Pi process through its
   * environment; the static extension reads it when the tool is called, so a
   * conversation started before the browser was ever used still reaches it.
   */
  getBrowserBridge?: () => { url: string; token: string } | undefined
  /**
   * The app-wide scheduled-task bridge. A conversation's `desktop_schedule`
   * tool reaches the service through it; a scheduled run itself does not
   * receive the tool, so a task cannot quietly schedule another one.
   */
  getScheduleBridge?: () => { url: string; token: string } | undefined
  /**
   * Read at process start, and only used for a session Pi has never written:
   * a conversation that exists keeps the mode its own entries recorded.
   */
  getDefaultPlanMode?: () => boolean
  /**
   * Model and thinking level for a subagent whose tool call names neither.
   * Read when the extension is generated; empty follows the dispatching session.
   */
  getSubagentModel?: () => { model?: string; thinking?: string }
  /**
   * The folder generated pictures are saved in, relative to the project. Read
   * at process start and handed to the child through its environment: the
   * image tool is a static extension file shared by every conversation, so the
   * folder cannot be baked into its source.
   */
  getImageOutputDir?: () => string
  /**
   * Named agent presets readable from the workspace. Read when the extension
   * is generated, so a preset file change reaches the next conversation, not a
   * live one — the same lifecycle every other baked default has.
   */
  getAgentPresets?: (cwd: string) => AgentPreset[]
  /** A private lookup bound to this process's working folder. */
  getGoalMethods?: (cwd: string, sessionFile?: string) => GoalExperience[]
}

/**
 * Owns one Pi child process for one conversation.
 *
 * The supervisor holds one of these per hot session. Viewing another
 * conversation does not call `switch_session` and does not stop this process.
 * `start` only replaces the child that belongs to this instance.
 */
export class PiRuntime extends EventEmitter {
  private client: PiRpcClient | null = null
  private status: RuntimeStatus = { phase: 'stopped' }
  private pendingApprovalIds = new Set<string>()
  private pendingUiRequestIds = new Set<string>()
  /** Dialog ids Pi will resolve by itself, keyed to the moment it does. */
  private uiDeadlines = new Map<string, ReturnType<typeof setTimeout>>()
  private pendingSubagentEditor?: { token: string; requestId?: string; cancelled: boolean }
  private aborting = false
  private abortSequence = 0
  /** Bumped on every start and stop so a superseded launch cannot publish status. */
  private generation = 0
  /** Scripts written for one process, removed once that process has exited. */
  private scratch = new Map<PiRpcClient, string[]>()
  /** Loopback bridge token revokers for Side Chat child processes. */
  private sideBridgeRevoke = new Map<PiRpcClient, () => void>()
  /** Epoch captured at spawn. `dispose` runs after `generation` has already moved on. */
  private epochs = new WeakMap<PiRpcClient, number>()
  /**
   * Last identity `get_state` reported for this process.
   * Command traces quote it as "before"; it is not a catalog of every session.
   */
  private observed: { sessionId?: string; sessionFile?: string; isStreaming?: boolean } = {}
  private readonly tracing: boolean

  constructor(private readonly options: RuntimeOptions = {}) {
    super()
    this.tracing = rpcTraceEnabled(process.env, app.isPackaged)
  }

  get currentStatus(): RuntimeStatus {
    return { ...this.status }
  }

  get isRunning(): boolean {
    return this.client?.running ?? false
  }

  get pid(): number | undefined {
    return this.client?.pid
  }

  async start(options: RuntimeStartOptions): Promise<{ ok: boolean; error?: string }> {
    const generation = ++this.generation
    const trace = readTraceHint(options.trace)
    const bootStartedAt = Date.now()
    const bootKey = trace?.uiSessionId ?? options.sessionFile ?? 'draft'
    markBoot('runtime-start', { key: bootKey, cwd: options.cwd })
    this.observed = {}
    this.pendingApprovalIds.clear()
    this.pendingUiRequestIds.clear()
    this.clearAllUiDeadlines()
    this.pendingSubagentEditor = undefined
    this.aborting = false
    this.abortSequence += 1
    // "starting" goes out before the old process is touched. Waiting for it
    // to exit, and publishing "stopped" while we wait, is the flash of
    // "Lost connection" on every project switch.
    this.setStatus({ phase: 'starting', cwd: options.cwd })
    const previous = this.client
    this.client = null
    if (previous) await this.dispose(previous)
    if (generation !== this.generation) return { ok: false }

    // The IPC check can go stale while the supervisor acquires the writer lock.
    let sessionFile: string | undefined
    if (options.sessionFile !== undefined) {
      const verified = await resolveSessionFilePath(
        options.sessionFile,
        this.options.getSessionRoots?.() ?? resolveSessionRoots()
      )
      if (!verified || verified !== options.sessionFile) {
        const error = 'Conversation file changed before Pi could reopen it.'
        if (generation !== this.generation) return { ok: false }
        this.setStatus({ phase: 'error', cwd: options.cwd, error })
        return { ok: false, error }
      }
      sessionFile = verified
    }

    const customPiPath = this.options.getCustomPiPath ? this.options.getCustomPiPath() : this.options.customPiPath
    const trustProject = this.options.getTrustProject
      ? this.options.getTrustProject(options.cwd)
      : this.options.trustProject === true

    const launch = resolvePiLaunch(customPiPath)
    if (launch.source === 'none') {
      const error =
        'Could not find the Pi CLI. Install it with "npm i -g @earendil-works/pi-coding-agent" or set a custom path in Settings.'
      if (generation !== this.generation) return { ok: false }
      this.setStatus({ phase: 'error', cwd: options.cwd, error })
      return { ok: false, error }
    }

    // A fresh path per process. Reusing one file makes the new launch wait
    // until the process that still has it open — the one we just retired —
    // lets go of it, which on Windows is the whole shutdown.
    const isSide = options.role === 'side'
    const scratchId = randomUUID()
    const userData = app.getPath('userData')
    const expectedStaticFiles = staticExtensionPaths(userData)
    const customInstructionsFile = path.join(userData, `pi-desktop-instructions-${scratchId}.md`)
    const permissionFile = path.join(userData, `pi-desktop-permissions-${scratchId}.mjs`)
    const sideChatFile = path.join(userData, `pi-desktop-side-chat-${scratchId}.mjs`)
    const subagentPermissionFile = path.join(userData, `pi-desktop-subagent-permissions-${scratchId}.mjs`)
    const modeFile = path.join(userData, `pi-desktop-task-modes-${scratchId}.mjs`)
    const subagentFile = path.join(userData, `pi-desktop-subagent-${scratchId}.mjs`)
    const swarmFile = path.join(userData, `pi-desktop-swarm-${scratchId}.mjs`)
    const permissionTitle = `pi-desktop-permissions-${scratchId}`
    const historyTitle = !isSide && trace?.sourceAction !== 'scheduled-task' && this.options.getGoalMethods
      ? `pi-desktop-goal-history-${scratchId}` : undefined
    const files: string[] = []
    let staticFiles: StaticExtensionFilePaths
    let revokeSideBridge: (() => void) | undefined
    try {
      await mkdir(userData, { recursive: true })
      const [resolvedStaticFiles] = await Promise.all([
        ensureStaticExtensionFiles(userData),
        // A 429 has to outlast the provider's rate window. Pi reads the budget
        // once, when this process starts, so prepare it in parallel with the
        // extension files instead of serially afterwards.
        ensurePatientRetrySettingsAsync().catch(() => {
          /* an unreadable settings file keeps Pi's own budget */
        }),
        (async () => {
          const writes: [string, string][] = []
          // `sessionFile` is undefined when Pi has nothing to resume; only the
          // main conversation inherits a seed. The conversation's own choice
          // outranks the setting: an app-driven chat (creating a scheduled task
          // in conversation) needs working tools even when new chats default to
          // Plan Mode. A task that runs on a schedule is never a planning
          // conversation either — it has work to do, and Plan Mode would leave
          // it the read-only tools.
          const defaultMode =
            !isSide && !sessionFile
              ? trace?.sourceAction === 'scheduled-task' || options.defaultAgentMode === 'default'
                ? 'default'
                : options.defaultAgentMode === 'plan'
                  ? 'plan'
                  : this.options.getDefaultPlanMode?.() === true ? 'plan' : 'default'
              : 'default'
          if (isSide) {
            const sideOwnerId = trace?.uiSessionId || sessionFile || `draft:side:${scratchId}`
            const bridge = this.options.registerSideChatBridge
              ? await this.options.registerSideChatBridge(sideOwnerId, options.parentSessionKey, options.cwd)
              : { bridgeUrl: 'http://127.0.0.1:0', bridgeToken: '', revoke: () => {} }
            revokeSideBridge = bridge.revoke
            files.push(sideChatFile)
            writes.push([
              sideChatFile,
              sideChatExtension({
                bridgeUrl: bridge.bridgeUrl,
                bridgeToken: bridge.bridgeToken,
                extensionPath: sideChatFile,
                parentSessionKey: options.parentSessionKey
              })
            ])
          }
          files.push(permissionFile, subagentPermissionFile, modeFile, subagentFile, swarmFile)
          writes.push(
            [
              permissionFile,
              permissionExtension(
                permissionTitle,
                true,
                modeFile,
                swarmFile,
                expectedStaticFiles.computer,
                expectedStaticFiles.image,
                isSide ? sideChatFile : undefined,
                expectedStaticFiles.browser
              )
            ],
            [subagentPermissionFile, permissionExtension(permissionTitle, false)],
            [
              modeFile,
              taskModesExtension(
                this.options.getComputerUse?.() === true,
                defaultMode,
                modeFile,
                this.options.getBrowserUse?.() === true,
                // A task that runs on a schedule does not schedule more work:
                // its approvals would also have to wait for a window nobody
                // opened for it.
                trace?.sourceAction !== 'scheduled-task',
                this.options.getSkillContext?.() ?? 'on-demand',
                swarmFile,
                historyTitle
              )
            ],
            [
              subagentFile,
              subagentExtension(
                this.options.getSubagentModel?.() ?? {},
                subagentPermissionFile,
                permissionTitle,
                trustProject,
                { command: launch.command, prefixArgs: launch.prefixArgs },
                // Named agent presets are project data, not Settings, but they cross
                // the same boundary: read here once per process, verified and bounded
                // by the loader, so the generated extension never re-opens a file.
                this.options.getAgentPresets?.(options.cwd) ?? [],
                expectedStaticFiles.workspaceTools
              )
            ],
            [
              swarmFile,
              swarmExtension({
                defaults: this.options.getSubagentModel?.() ?? {},
                agents: this.options.getAgentPresets?.(options.cwd) ?? [],
                workerContextPath: expectedStaticFiles.swarmWorker,
                permissionExtensionPath: subagentPermissionFile,
                permissionTitle,
                trustProject,
                fallbackInvocation: { command: launch.command, prefixArgs: launch.prefixArgs },
                workspaceToolsExtensionPath: expectedStaticFiles.workspaceTools
              })
            ]
          )
          if (options.customInstructions?.trim()) {
            files.push(customInstructionsFile)
            writes.push([customInstructionsFile, options.customInstructions.trim()])
          }
          for (const filePath of files) activeScratchEntries.add(path.basename(filePath))
          await Promise.all(writes.map(([filePath, content]) => writeFile(filePath, content, 'utf8')))
        })()
      ])
      staticFiles = resolvedStaticFiles
    } catch (error) {
      revokeSideBridge?.()
      await this.deleteFiles(files)
      if (generation !== this.generation) return { ok: false }
      const message = `Could not prepare runtime configuration: ${error instanceof Error ? error.message : String(error)}`
      this.setStatus({ phase: 'error', cwd: options.cwd, error: message })
      return { ok: false, error: message }
    }
    if (generation !== this.generation) {
      revokeSideBridge?.()
      await this.deleteFiles(files)
      return { ok: false }
    }

    markBoot('runtime-prepared', { key: bootKey, ms: Date.now() - bootStartedAt })
    const args = [
      ...launch.prefixArgs,
      ...buildRpcArgs(
        { ...options, sessionFile },
        trustProject,
        options.customInstructions?.trim() ? customInstructionsFile : undefined,
        permissionFile,
        modeFile,
        staticFiles.provider,
        subagentFile,
        staticFiles.computer,
        staticFiles.contextBreakdown,
        staticFiles.generationTiming,
        staticFiles.image,
        swarmFile,
        // A side conversation is a normal working conversation: the extension
        // adds the main-conversation digest and its inspect tools, and nothing
        // else. Restricting the loadout here used to make it a second, weaker
        // agent — the pane now reads and writes like the conversation beside it.
        isSide ? { sideChatFile } : undefined,
        staticFiles.hooks,
        staticFiles.browser
      )
    ]
    const configuredSessionDir = this.options.getSessionDir?.(options.cwd, { role: options.role })?.trim()
    const sessionDir =
      configuredSessionDir ||
      (isSide
        ? path.join(
            (this.options.getSessionRoots?.() ?? resolveSessionRoots())[0] ?? resolveSessionRoot(),
            SIDE_CHAT_DIR_NAME,
            encodeWorkspaceDir(options.cwd)
          )
        : undefined)
    if (sessionDir) {
      const resolvedSessionDir = path.resolve(sessionDir)
      if (isSide) {
        await mkdir(resolvedSessionDir, { recursive: true }).catch(() => {})
      }
      args.push('--session-dir', resolvedSessionDir)
    }

    if (generation !== this.generation) {
      revokeSideBridge?.()
      await this.deleteFiles(files)
      return { ok: false }
    }

    const traceOn = this.tracing
    // The image tool reads this at call time. Subagent processes spawned from
    // this one inherit it, so a delegated `generate_image` lands in the same
    // folder as the conversation's own.
    const browserBridge = this.options.getBrowserBridge?.()
    const scheduleBridge =
      trace?.sourceAction !== 'scheduled-task' ? this.options.getScheduleBridge?.() : undefined
    const baseLaunchEnv: NodeJS.ProcessEnv = { ...launch.env }
    for (const key of Object.keys(baseLaunchEnv)) {
      if (/^PI_DESKTOP_(?:BROWSER|SCHEDULE)_BRIDGE_/i.test(key)) delete baseLaunchEnv[key]
    }
    const childEnv = {
      ...baseLaunchEnv,
      // Only the app's bundled Pi has a known module layout. Never infer an
      // import path from a project, custom executable or inherited environment.
      PI_DESKTOP_BUNDLED_CLI: launch.source === 'bundled' ? launch.prefixArgs[0] : '',
      PI_DESKTOP_IMAGE_OUTPUT_DIR: normaliseImageOutputDir(this.options.getImageOutputDir?.()),
      // The generated hooks extension reads the settings page's file at event
      // time; the page and the extension share this path, not a second copy.
      PI_DESKTOP_HOOKS_FILE: path.join(userData, HOOKS_FILE_NAME),
      // Cached precompiled Computer Use helper binary inside Electron's userData.
      PI_DESKTOP_COMPUTER_CACHE_DIR: computerUseCacheDir(userData),
      // Browser Use's static extension reads these when the tool is called. A
      // process started before the browser exists still gets the endpoint; the
      // bridge is app-wide, so there is no per-process registration.
      ...(browserBridge
        ? {
            PI_DESKTOP_BROWSER_BRIDGE_URL: browserBridge.url,
            PI_DESKTOP_BROWSER_BRIDGE_TOKEN: browserBridge.token
          }
        : {}),
      // `desktop_schedule` reaches the app's scheduled-task service the same
      // way. The conversation's own folder travels with it, so the task's
      // project defaults to the chat it was created in.
      ...(scheduleBridge
        ? {
            PI_DESKTOP_SCHEDULE_BRIDGE_URL: scheduleBridge.url,
            PI_DESKTOP_SCHEDULE_BRIDGE_TOKEN: scheduleBridge.token,
            PI_DESKTOP_SCHEDULE_BRIDGE_CWD: options.cwd
          }
        : {})
    }
    const client = new PiRpcClient({
      command: launch.command,
      args,
      cwd: options.cwd,
      env: childEnv,
      onBoot: traceOn
        ? (info) => {
            emitTrace({
              kind: 'boot',
              at: info.at,
              runtimeEpoch: generation,
              pid: info.pid,
              executablePath: info.executablePath,
              argv: redactArgv(info.argv),
              cwd: info.cwd,
              envKeyAllowlist: allowlistedEnv(childEnv),
              uiSessionId: trace?.uiSessionId,
              requestedSessionPath: options.sessionFile,
              sourceAction: trace?.sourceAction
            })
          }
        : undefined,
      onCommand: traceOn ? (info) => emitTrace(info) : undefined
    })
    this.epochs.set(client, generation)

    let permissionsReady = false
    let modesReady = false
    let sideChatReady = false
    this.aborting = false
    client.on('event', (event: PiEvent) => {
      // A newer launch owns the wire. This process is only still exiting.
      if (this.generation !== generation) return
      if (event.type === 'agent_start') this.aborting = false
      if (event.type === 'agent_settled') {
        // The abort is over once the run settles. A stop on a streaming run
        // settles without a new `agent_start`, so leaving the flag set would
        // auto-reject every later approval and dialog until the next prompt.
        this.aborting = false
        this.pendingApprovalIds.clear()
        this.pendingUiRequestIds.clear()
        this.clearAllUiDeadlines()
        this.pendingSubagentEditor = undefined
      }
      let cancelSubagentEditorRequestId: string | undefined
      if (event.type === 'extension_ui_request') {
        const request = event as unknown as ExtensionUiRequest
        if (request.method === 'setStatus' && request.statusKey === 'pi-desktop-mode') modesReady = true
        if (request.method === 'setStatus' && request.statusKey === SIDE_CHAT_STATUS_KEY) {
          sideChatReady = request.statusText === 'ready'
          return
        }
        if (request.method === 'setStatus' && request.statusKey === SUBAGENT_EDITOR_PENDING_STATUS_KEY) {
          const token = typeof request.statusText === 'string' && request.statusText
            ? request.statusText
            : undefined
          if (token) this.pendingSubagentEditor = { token, cancelled: false }
          else if (this.pendingSubagentEditor && !this.pendingSubagentEditor.requestId) {
            this.pendingSubagentEditor = undefined
          }
          return
        }
        if (request.method === 'setStatus' && request.statusKey === SUBAGENT_EDITOR_CANCEL_STATUS_KEY) {
          const pending = this.pendingSubagentEditor
          if (pending && pending.token === request.statusText) {
            pending.cancelled = true
            if (pending.requestId) {
              this.emit('event', {
                ...request,
                statusText: JSON.stringify({ requestId: pending.requestId })
              })
            }
          }
          return
        }
        // Like the permission channel, this private request is answered here
        // on Pi's own id. The extension never chooses a folder or reads the
        // memory file, and no request reaches the renderer.
        if (historyTitle && request.method === 'input' && request.title === historyTitle) {
          let value = '[]'
          try {
            if (!this.aborting) {
              const file = this.observed.sessionFile ?? this.status.sessionFile ?? sessionFile
              value = JSON.stringify(this.options.getGoalMethods?.(options.cwd, file) ?? [])
            }
          } catch { /* Optional history must never block a goal. */ }
          client.respondUi(request.id, { value })
          return
        }
        if (request.method === 'setStatus' && request.statusKey === permissionTitle) {
          permissionsReady = request.statusText === 'ready'
          return
        }
        if (request.method === 'confirm' && request.title === permissionTitle) {
          const approval = parseToolApproval(request.message)
          if (!approval || this.aborting) {
            client.respondUi(request.id, { confirmed: false })
            return
          }
          const mode = this.options.getPermissionMode?.() ?? 'ask'
          if (mode === 'full' || (mode === 'auto' && canAutoApprove(approval, options.cwd, launch.env))) {
            client.respondUi(request.id, { confirmed: true })
            return
          }
          this.pendingApprovalIds.add(request.id)
          this.trackUiDeadline(request.id, request.timeout)
          this.emit('event', {
            ...request,
            title: 'Approve tool operation?',
            message: 'Pi is waiting for your approval before running this tool.',
            approval
          })
          return
        }
        if (['select', 'confirm', 'input', 'editor'].includes(request.method)) {
          if (this.aborting) {
            this.pendingSubagentEditor = undefined
            client.respondUi(request.id, { confirmed: false, cancelled: true }, this.outbound('extension-ui-cancel'))
            return
          }
          if (request.method === 'editor' && this.pendingSubagentEditor && !this.pendingSubagentEditor.requestId) {
            this.pendingSubagentEditor.requestId = request.id
            if (this.pendingSubagentEditor.cancelled) cancelSubagentEditorRequestId = request.id
          }
          this.pendingUiRequestIds.add(request.id)
          this.trackUiDeadline(request.id, request.timeout)
        }
      }
      this.emit('event', event)
      if (cancelSubagentEditorRequestId) {
        this.emit('event', {
          ...event,
          method: 'setStatus',
          statusKey: SUBAGENT_EDITOR_CANCEL_STATUS_KEY,
          statusText: JSON.stringify({ requestId: cancelSubagentEditorRequestId })
        })
      }
    })
    client.on('stderr', (line: string) => this.emit('stderr', line))
    client.on('protocol-error', (payload: { line: string }) => {
      this.emit('event', {
        type: 'client_notice',
        level: 'warn',
        text: `Unparsable record from pi: ${payload.line.slice(0, 200)}`
      })
    })
    this.scratch.set(client, files)
    if (revokeSideBridge) this.sideBridgeRevoke.set(client, revokeSideBridge)
    client.on('error', (error: Error) => {
      if (this.generation !== generation || this.client !== client) return
      this.setStatus({ phase: 'error', cwd: options.cwd, error: error.message })
    })
    client.on('exit', ({ code, signal, pid }: { code: number | null; signal: string | null; pid?: number }) => {
      if (this.tracing) {
        const ownsWire = this.client === client && this.generation === generation
        emitTrace({
          kind: 'exit',
          at: Date.now(),
          runtimeEpoch: generation,
          pid,
          code,
          signal,
          // A replaced process exiting is not the live runtime dying.
          current: ownsWire
        })
      }
      // A client that was replaced or stopped on purpose exits on purpose.
      if (this.client !== client || this.generation !== generation) return
      // Still coming up: the failed request below reports the error.
      // Publishing "stopped" here is what the UI reads as a lost connection.
      if (this.status.phase === 'starting') return
      this.pendingApprovalIds.clear()
      this.pendingUiRequestIds.clear()
      this.clearAllUiDeadlines()
      this.pendingSubagentEditor = undefined
      this.setStatus({
        phase: 'stopped',
        cwd: options.cwd,
        error:
          code === 0
            ? undefined
            : describeExit(client.stderrTail, code, signal)
      }, true)
    })

    try {
      client.start()
      markBoot('runtime-spawn', { key: bootKey, ms: Date.now() - bootStartedAt })
      this.emit('spawned')
      if (generation !== this.generation) {
        void this.dispose(client)
        return { ok: false }
      }
      this.client = client
      const state = await client.request<PiState>(
        { type: 'get_state' },
        STARTUP_STATE_TIMEOUT_MS,
        this.outbound(trace?.sourceAction ?? 'runtime-start', trace)
      )
      markBoot('runtime-state', { key: bootKey, ms: Date.now() - bootStartedAt })
      this.observe(state)
      // A newer start may have replaced this client while it was coming up.
      if (generation !== this.generation || this.client !== client) return { ok: false }
      if (!permissionsReady) throw new Error('Pi did not load its tool approval controls. Restart the runtime to try again.')
      if (!modesReady) throw new Error('Pi did not load its task mode controls. Restart the runtime to try again.')
      if (isSide && !sideChatReady) {
        throw new Error('Pi did not load its Side Chat controls. Restart the runtime to try again.')
      }
      if (generation !== this.generation || this.client !== client) return { ok: false }
      this.setStatus({
        phase: 'ready',
        cwd: options.cwd,
        sessionFile: state?.sessionFile,
        sessionId: state?.sessionId
      })
      markBoot('runtime-ready', { key: bootKey, ms: Date.now() - bootStartedAt })
      return { ok: true }
    } catch (error) {
      // The client was replaced while it was starting: the newer one owns
      // the status now, so this failure is not worth reporting.
      if (generation !== this.generation || (this.client !== null && this.client !== client)) {
        return { ok: false }
      }
      const message = error instanceof PiRpcTimeoutError
        ? 'Pi did not start in time. Try again.'
        : error instanceof Error ? error.message : String(error)
      // Pi usually explains itself on stderr before it gives up; prefer real
      // error lines over trailing stack frames.
      const tail = summarizeStderr(client.stderrTail, 2)
      if (this.client === client) this.client = null
      await this.dispose(client)
      if (generation !== this.generation) return { ok: false }
      this.setStatus({
        phase: 'error',
        cwd: options.cwd,
        error: tail.length > 0 ? `${message}: ${tail.join(' ')}` : message
      })
      return { ok: false, error: this.status.error }
    }
  }

  async request<T = unknown>(
    command: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 30_000,
    trace?: RpcTraceHint
  ): Promise<T> {
    if (command === 'extension_ui_response') {
      throw new Error('Extension UI responses must use runtime:respondUi.')
    }
    if (!this.client || !this.client.running) {
      throw new Error('Pi is not running. Open a workspace to start a session.')
    }
    const isAbort = command === 'abort' || command === 'abort_retry'
    let abortSeq: number | undefined
    if (isAbort) {
      abortSeq = ++this.abortSequence
      this.aborting = true
      for (const id of this.pendingApprovalIds) {
        this.client.respondUi(id, { confirmed: false }, this.outbound('approval-cancel', trace))
      }
      this.pendingApprovalIds.clear()
      for (const id of this.pendingUiRequestIds) {
        this.client.respondUi(id, { confirmed: false, cancelled: true }, this.outbound('extension-ui-cancel', trace))
      }
      this.pendingUiRequestIds.clear()
      this.clearAllUiDeadlines()
      this.pendingSubagentEditor = undefined
    }
    const hint = readTraceHint(trace)
    const request: Record<string, unknown> & { type: string; id?: string } = {
      ...payload,
      type: command
    }
    delete request.id
    const inlineCommandId = command === 'bash' && typeof payload.id === 'string' &&
      payload.id.startsWith('inline-bash-') ? payload.id : undefined
    let result: T
    try {
      result = await this.client.request<T>(
        request,
        timeoutMs,
        this.outbound(hint?.sourceAction ?? command, hint, command),
        inlineCommandId
      )
    } finally {
      // Pi's `abort` awaits `waitForIdle()` before replying and `abort_retry`
      // is synchronous. When either runs on an idle or already-settled session
      // no `agent_settled` follows, so clear the flag once this exact abort
      // resolves instead of silently rejecting later extension dialogs.
      if (abortSeq !== undefined && this.abortSequence === abortSeq) {
        this.aborting = false
      }
    }
    if (command === 'get_state') this.observe(result)
    if (this.tracing && shouldProbeState(command) && hint?.sourceAction !== 'state-probe' && hint?.sourceAction !== 'shutdown-abort') {
      await this.probeAfter(command)
    }
    return result
  }

  /**
   * Answer a blocking extension dialog so the agent can continue.
   * Silently ignored when the runtime is already gone.
   */
  respondUi(id: string, response: ExtensionUiResponse): boolean {
    this.clearUiDeadline(id)
    const knownApproval = this.pendingApprovalIds.delete(id)
    const knownDialog = this.pendingUiRequestIds.delete(id)
    if (!knownApproval && !knownDialog) return false
    if (knownDialog) {
      if (this.pendingSubagentEditor?.requestId === id) this.pendingSubagentEditor = undefined
    }
    this.client?.respondUi(id, response, this.outbound('extension-ui-response'))
    // Reported so a caller can tell "answered Pi" from "Pi had already settled
    // this dialog" (its own timeout, a desktop answer elsewhere).
    return true
  }

  hasPendingUi(id: string): boolean {
    return this.pendingApprovalIds.has(id) || this.pendingUiRequestIds.has(id)
  }

  hasAnyPendingUi(): boolean {
    return this.pendingApprovalIds.size > 0 || this.pendingUiRequestIds.size > 0
  }

  /**
   * Forget a dialog when Pi's own deadline passes.
   *
   * The request carried `timeout`, so Pi answers it agent-side and publishes no
   * cancel record. Keeping the id would leave `hasPendingUi` true for the rest
   * of the process's life — the supervisor would never read the conversation as
   * idle and never retire the process — while answering it late would write an
   * `extension_ui_response` for a request Pi has already closed.
   */
  private trackUiDeadline(id: string, timeout: unknown): void {
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) return
    if (this.uiDeadlines.has(id)) return
    const timer = setTimeout(() => {
      this.uiDeadlines.delete(id)
      this.forgetUiRequest(id)
    }, timeout + EXTENSION_UI_TIMEOUT_GRACE_MS)
    timer.unref?.()
    this.uiDeadlines.set(id, timer)
  }

  private forgetUiRequest(id: string): void {
    this.pendingApprovalIds.delete(id)
    this.pendingUiRequestIds.delete(id)
    if (this.pendingSubagentEditor?.requestId === id) this.pendingSubagentEditor = undefined
  }

  private clearUiDeadline(id: string): void {
    const timer = this.uiDeadlines.get(id)
    if (timer === undefined) return
    clearTimeout(timer)
    this.uiDeadlines.delete(id)
  }

  private clearAllUiDeadlines(): void {
    for (const timer of this.uiDeadlines.values()) clearTimeout(timer)
    this.uiDeadlines.clear()
  }

  async stop(): Promise<void> {
    const generation = ++this.generation
    this.aborting = false
    this.abortSequence += 1
    if (this.client?.running) {
      for (const id of this.pendingApprovalIds) {
        try {
          this.client.respondUi(id, { confirmed: false }, this.outbound('approval-cancel'))
        } catch {
          /* client closing */
        }
      }
      for (const id of this.pendingUiRequestIds) {
        try {
          this.client.respondUi(id, { confirmed: false, cancelled: true }, this.outbound('extension-ui-cancel'))
        } catch {
          /* client closing */
        }
      }
    }
    this.pendingApprovalIds.clear()
    this.pendingUiRequestIds.clear()
    this.clearAllUiDeadlines()
    this.pendingSubagentEditor = undefined
    const client = this.client
    this.client = null
    if (client) await this.dispose(client)
    // A start() that began while this process was exiting owns the status now.
    if (this.generation !== generation) return
    // Retirement after an unexpected exit keeps the diagnostics already reported.
    if (this.status.phase !== 'stopped') this.setStatus({ phase: 'stopped' })
  }

  /**
   * Drop a process without telling the UI it disconnected.
   *
   * Listeners come off first: Pi keeps writing for a moment after it is
   * asked to stop, and that must not land on the project that replaced it.
   */
  private async dispose(client: PiRpcClient): Promise<void> {
    if (this.tracing) {
      // Listeners come off before the process exits, so the exit trace below
      // never sees an intentional stop. Record that stop here instead.
      emitTrace({
        kind: 'shutdown',
        at: Date.now(),
        runtimeEpoch: this.epochs.get(client),
        pid: client.pid,
        reason: 'dispose'
      })
    }
    this.epochs.delete(client)
    this.detach(client)
    const files = this.scratch.get(client)
    this.scratch.delete(client)
    const revoke = this.sideBridgeRevoke.get(client)
    this.sideBridgeRevoke.delete(client)
    revoke?.()
    await client.stop()
    await this.deleteFiles(files ?? [])
    if (!legacyRuntimeFilesCleaned) {
      legacyRuntimeFilesCleaned = true
      await this.deleteFiles(LEGACY_RUNTIME_FILES.map((name) => path.join(app.getPath('userData'), name)))
    }
  }

  private detach(client: PiRpcClient): void {
    client.removeAllListeners('event')
    client.removeAllListeners('stderr')
    client.removeAllListeners('protocol-error')
    client.removeAllListeners('error')
    client.removeAllListeners('exit')
  }

  private async deleteFiles(files: string[]): Promise<void> {
    if (files.length === 0) return
    await Promise.all(
      files.map((file) =>
        unlink(file)
          .catch(() => {
            // The process may still be releasing the file, or it was already removed.
          })
          .finally(() => {
            activeScratchEntries.delete(path.basename(file))
          })
      )
    )
  }

  private setStatus(status: RuntimeStatus, processExited = false): void {
    this.status = status
    this.emit('status', status, processExited)
  }

  private observe(state: unknown): void {
    const next = sessionObservation(state)
    if (next.sessionId || next.sessionFile || next.isStreaming !== undefined) this.observed = next
    if (this.status.phase === 'ready' && state && typeof state === 'object') {
      const record = state as { sessionFile?: unknown; sessionId?: unknown }
      const hasFile = 'sessionFile' in record
      const hasId = 'sessionId' in record
      if (hasFile || hasId) {
        const sessionFile = hasFile ? next.sessionFile : this.status.sessionFile
        const sessionId = hasId ? next.sessionId : this.status.sessionId
        if (sessionFile !== this.status.sessionFile || sessionId !== this.status.sessionId) {
          this.status = { ...this.status, sessionFile, sessionId }
        }
      }
    }
  }

  /** Identity attached to one outbound record. Caller frames only for session mutations. */
  private outbound(sourceAction: string, trace?: RpcTraceHint, command?: string): RpcOutboundMeta {
    const hint = readTraceHint(trace)
    return {
      sourceAction: hint?.sourceAction ?? sourceAction,
      uiSessionId: hint?.uiSessionId,
      beforePiSessionId: this.observed.sessionId,
      beforePiSessionFile: this.observed.sessionFile,
      runtimeEpoch: this.generation,
      ...(this.tracing && command && shouldProbeState(command)
        ? { caller: callerFrames(new Error().stack) }
        : {})
    }
  }

  /**
   * Ask the live process who it is after a session mutation.
   *
   * The probe is a diagnostic `get_state`, not a switch. A failure here must
   * not fail the command that already completed.
   */
  private async probeAfter(command: string): Promise<void> {
    const client = this.client
    if (!client?.running) return
    try {
      const state = await client.request<PiState>({ type: 'get_state' }, 10_000, {
        sourceAction: 'state-probe',
        runtimeEpoch: this.generation,
        beforePiSessionId: this.observed.sessionId,
        beforePiSessionFile: this.observed.sessionFile
      })
      this.observe(state)
      const observed = sessionObservation(state)
      emitTrace({
        kind: 'state_probe',
        at: Date.now(),
        afterCommand: command,
        runtimeEpoch: this.generation,
        pid: client.pid,
        ok: true,
        ...observed
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'state probe failed'
      emitTrace({
        kind: 'state_probe',
        at: Date.now(),
        afterCommand: command,
        runtimeEpoch: this.generation,
        pid: client.pid,
        ok: false,
        error: message.slice(0, 200)
      })
    }
  }
}

/**
 * Explain why Pi stopped.
 *
 * The exit code alone is useless; the diagnostics Pi wrote to stderr say what
 * actually went wrong, so the last few lines are passed on to the UI.
 */
/** The fixed names older builds wrote. Removed once the process that held them has exited. */
const LEGACY_RUNTIME_FILES = [
  'pi-desktop-instructions.md',
  'pi-desktop-permissions.mjs',
  'pi-desktop-task-modes.mjs',
  'pi-desktop-providers.mjs',
  'pi-desktop-subagent.mjs'
]
let legacyRuntimeFilesCleaned = false

interface StaticExtensionSources {
  swarmWorker: string
  workspaceTools: string
  provider: string
  computer: string
  browser: string
  image: string
  contextBreakdown: string
  generationTiming: string
  hooks: string
}

interface StaticExtensionFilePaths {
  dir: string
  readyMarker: string
  swarmWorker: string
  workspaceTools: string
  provider: string
  computer: string
  browser: string
  image: string
  contextBreakdown: string
  generationTiming: string
  hooks: string
}

interface StaticExtensionCacheDescriptor {
  dirName: string
  sources: StaticExtensionSources
  byteLengths: Record<keyof StaticExtensionSources, number>
}

const STATIC_EXT_CACHE_PREFIX = 'pi-desktop-ext-cache-'
const activeScratchEntries = new Set<string>()
const staticExtensionInFlight = new Map<string, Promise<StaticExtensionFilePaths>>()
const staticExtensionSettled = new Map<string, StaticExtensionFilePaths>()
let staticExtensionCache: StaticExtensionCacheDescriptor | undefined

function getStaticExtensionCache(): StaticExtensionCacheDescriptor {
  if (!staticExtensionCache) {
    const sources: StaticExtensionSources = {
      swarmWorker: swarmWorkerContextExtension(),
      workspaceTools: workspaceToolsExtension(),
      provider: providerControlsExtension(),
      computer: computerUseExtension(),
      browser: browserUseExtension(),
      image: imageToolExtension(),
      contextBreakdown: contextBreakdownExtension(),
      generationTiming: generationTimingExtension(),
      hooks: hooksExtension()
    }
    const hash = createHash('sha256')
    hash.update('pi-desktop-static-ext-v1\0')
    const byteLengths = {} as Record<keyof StaticExtensionSources, number>
    for (const [key, value] of Object.entries(sources) as [keyof StaticExtensionSources, string][]) {
      hash.update(key)
      hash.update('\0')
      hash.update(value)
      hash.update('\0')
      byteLengths[key] = Buffer.byteLength(value, 'utf8')
    }
    const dirName = `${STATIC_EXT_CACHE_PREFIX}${hash.digest('hex').slice(0, 16)}`
    activeScratchEntries.add(dirName)
    staticExtensionCache = { dirName, sources, byteLengths }
  }
  return staticExtensionCache
}

function staticExtensionPaths(userData: string): StaticExtensionFilePaths {
  const { dirName } = getStaticExtensionCache()
  const dir = path.join(userData, dirName)
  return {
    dir,
    readyMarker: path.join(dir, '.ready'),
    swarmWorker: path.join(dir, 'pi-desktop-swarm-worker.mjs'),
    workspaceTools: path.join(dir, 'pi-desktop-workspace-tools.mjs'),
    provider: path.join(dir, 'pi-desktop-providers.mjs'),
    computer: path.join(dir, 'pi-desktop-computer.mjs'),
    browser: path.join(dir, 'pi-desktop-browser.mjs'),
    image: path.join(dir, 'pi-desktop-image.mjs'),
    contextBreakdown: path.join(dir, 'pi-desktop-context-breakdown.mjs'),
    generationTiming: path.join(dir, 'pi-desktop-generation-timing.mjs'),
    hooks: path.join(dir, 'pi-desktop-hooks.mjs')
  }
}

function hasExpectedFileSize(filePath: string, expectedBytes: number): boolean {
  try {
    const stats = statSync(filePath)
    return stats.isFile() && stats.size === expectedBytes
  } catch {
    return false
  }
}

function allStaticExtensionFilesValid(paths: StaticExtensionFilePaths): boolean {
  if (!existsSync(paths.readyMarker)) return false
  const { byteLengths } = getStaticExtensionCache()
  return (
    hasExpectedFileSize(paths.swarmWorker, byteLengths.swarmWorker) &&
    hasExpectedFileSize(paths.workspaceTools, byteLengths.workspaceTools) &&
    hasExpectedFileSize(paths.provider, byteLengths.provider) &&
    hasExpectedFileSize(paths.computer, byteLengths.computer) &&
    hasExpectedFileSize(paths.browser, byteLengths.browser) &&
    hasExpectedFileSize(paths.image, byteLengths.image) &&
    hasExpectedFileSize(paths.contextBreakdown, byteLengths.contextBreakdown) &&
    hasExpectedFileSize(paths.generationTiming, byteLengths.generationTiming) &&
    hasExpectedFileSize(paths.hooks, byteLengths.hooks)
  )
}

async function writeFileAtomic(target: string, content: string): Promise<void> {
  const temp = `${target}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, content, 'utf8')
    await rename(temp, target)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

export async function ensureStaticExtensionFiles(userData: string): Promise<StaticExtensionFilePaths> {
  const paths = staticExtensionPaths(userData)
  const { dir } = paths

  // Coalesce concurrent startups unconditionally while a write is in flight so
  // two launches never race to truncate and overwrite the same static files.
  const inFlight = staticExtensionInFlight.get(dir)
  if (inFlight) return inFlight

  const settled = staticExtensionSettled.get(dir)
  if (settled && allStaticExtensionFilesValid(settled)) return settled

  // Reuse an immutable content-hashed directory left by a previous launch so
  // V8's compile cache stays warm and launch does zero redundant writes.
  if (allStaticExtensionFilesValid(paths)) {
    staticExtensionSettled.set(dir, paths)
    return paths
  }

  const task = (async () => {
    const { sources } = getStaticExtensionCache()
    await mkdir(dir, { recursive: true })
    await Promise.all([
      writeFileAtomic(paths.swarmWorker, sources.swarmWorker),
      writeFileAtomic(paths.workspaceTools, sources.workspaceTools),
      writeFileAtomic(paths.provider, sources.provider),
      writeFileAtomic(paths.computer, sources.computer),
      writeFileAtomic(paths.browser, sources.browser),
      writeFileAtomic(paths.image, sources.image),
      writeFileAtomic(paths.contextBreakdown, sources.contextBreakdown),
      writeFileAtomic(paths.generationTiming, sources.generationTiming),
      writeFileAtomic(paths.hooks, sources.hooks)
    ])
    await writeFileAtomic(paths.readyMarker, 'v1\n')
    staticExtensionSettled.set(dir, paths)
    return paths
  })().finally(() => {
    if (staticExtensionInFlight.get(dir) === task) staticExtensionInFlight.delete(dir)
  })
  staticExtensionInFlight.set(dir, task)
  return task
}

export function isActiveRuntimeScratchEntry(name: string): boolean {
  return name === getStaticExtensionCache().dirName || activeScratchEntries.has(name)
}

export async function cleanupStaticExtensionCache(): Promise<void> {
  // Keep the content-hashed cache directory on disk so the next launch hits
  // both existing files and V8's compile cache; stale hashes are swept on boot.
  staticExtensionInFlight.clear()
  staticExtensionSettled.clear()
}

/** Prefer real error lines over trailing stack frames when explaining a Pi crash. */
export function summarizeStderr(stderr: readonly string[], maxLines = 2): string[] {
  const trimmed = stderr.map((line) => line.trim()).filter(Boolean)
  if (trimmed.length === 0) return []
  const nonStack = trimmed.filter((line) =>
    !/^at\s+/.test(line) &&
    !/^Node\.js\s+v\d/i.test(line) &&
    !/^\^+$/.test(line)
  )
  const errorLines = nonStack.filter((line) =>
    /^(?:[A-Za-z]*Error|FATAL|Exception|ERR_[\w]+):/i.test(line) ||
    /\b(?:Error|EACCES|ENOENT|EISDIR|ECONNREFUSED|EADDRINUSE):/i.test(line)
  )
  if (errorLines.length > 0) return errorLines.slice(-maxLines)
  if (nonStack.length > 0) return nonStack.slice(-maxLines)
  return trimmed.slice(-maxLines)
}

export function describeExit(stderr: string[], code: number | null, signal: string | null): string {
  const tail = summarizeStderr(stderr, 3)
  const detail = formatProcessExit(code, signal)
  const reason = detail ? `pi stopped unexpectedly (${detail})` : 'pi stopped unexpectedly'
  return tail.length > 0 ? `${reason}: ${tail.join(' ')}` : reason
}
