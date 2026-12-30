import { EventEmitter } from 'node:events'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { FileHandle } from 'node:fs/promises'
import {
  isSideSessionKey,
  type AgentMode,
  type ClearedQueuePrompt,
  type ClearedRuntimeQueue,
  type ExtensionUiResponse,
  type PiCommand,
  type PiEvent,
  type PiState,
  type RpcTraceHint,
  type RuntimeEnsureOptions,
  type RuntimePromptEvent,
  type RuntimeQueueEvent,
  type RuntimeStartOptions,
  type RuntimeStatus,
  type SessionRuntimeRole
} from '@shared/types'
import { appendSessionName } from '../sessions'
import { isExternalToolName } from '../memory/policy'
import { markBoot } from './boot-timing'
import { CwdGate, InterprocessCwdGate, type CwdClaimMode } from './cwd-gate'
import { PiRpcPreSendError, isPreSendRpcError, isRpcCommandError } from './rpc-client'
import { canonicalSessionFile } from './session-file'
import { properLockfile } from '../proper-lockfile'

interface HeldSessionFileLock {
  ownerId: string
  release: () => Promise<void>
}

export class SessionFileLockError extends Error {}

/** How long an idle hot session keeps its process. Viewing it does not reset this. */
const WARM_MS = 10 * 60 * 1000
/** How long an unclaimed startup standby stays warm before retiring on its own. */
const STANDBY_TTL_MS = 30 * 1000
/** Debounce after a claim or workspace switch before warming a replacement standby. */
export const REPLENISH_STANDBY_DELAY_MS = 1_500
/** Idle lifetime of a replenished standby before it retires automatically. */
export const REPLENISH_STANDBY_TTL_MS = 90 * 1000
/** Minimum free system memory required before warming a replacement standby. */
export const REPLENISH_MIN_FREE_MEM_BYTES = Math.round(1.5 * 1024 * 1024 * 1024)
/** Max startup status notices buffered on an unclaimed standby runtime. */
const MAX_STANDBY_BUFFERED_EVENTS = 32
/** Grace after Pi's own dialog timeout before the approval stops holding its session. */
const DIALOG_TIMEOUT_GRACE_MS = 300
export const MAX_IDLE_RUNTIMES = 4
const CWD_QUEUE_POLL_MIN_MS = 50
const CWD_QUEUE_POLL_MAX_MS = 500
const CWD_RELEASE_RETRY_MS = 500
const MAX_QUEUED_JOBS_PER_CWD = 64
const MAX_QUEUED_JOBS_TOTAL = 256
const MAX_QUEUED_PAYLOAD_BYTES_TOTAL = 32 * 1024 * 1024

const WRITE_COMMANDS = new Set(['prompt', 'bash'])
const SESSION_CHANGE_COMMANDS = new Set(['fork', 'clone', 'new_session'])

function sameWorkingDirectory(left: string, right: string): boolean {
  if (!left || !right) return left === right
  return CwdGate.key(left) === CwdGate.key(right)
}

function estimatePayloadBytes(value: unknown): number {
  const pending = [value]
  const seen = new WeakSet<object>()
  let bytes = 0
  while (pending.length) {
    const item = pending.pop()
    if (typeof item === 'string') {
      bytes += Buffer.byteLength(item)
      continue
    }
    if (!item || typeof item !== 'object') {
      bytes += 8
      continue
    }
    if (seen.has(item)) continue
    seen.add(item)
    if (item instanceof ArrayBuffer) {
      bytes += item.byteLength
      continue
    }
    if (ArrayBuffer.isView(item)) {
      bytes += item.byteLength
      continue
    }
    if (Array.isArray(item)) {
      bytes += item.length * 2
      for (const child of item) pending.push(child)
      continue
    }
    for (const [key, child] of Object.entries(item)) {
      bytes += Buffer.byteLength(key) + 2
      pending.push(child)
    }
  }
  return bytes
}

/**
 * One Pi process the supervisor can start, talk to, and stop.
 *
 * `PiRuntime` is the production implementation. Tests pass a fake so two
 * sessions can be driven without spawning the CLI.
 */
export interface ManagedSessionRuntime extends EventEmitter {
  readonly isRunning: boolean
  readonly pid?: number
  readonly currentStatus: RuntimeStatus
  start(options: RuntimeStartOptions): Promise<{ ok: boolean; error?: string }>
  request<T = unknown>(
    command: string,
    payload?: Record<string, unknown>,
    timeoutMs?: number,
    trace?: RpcTraceHint
  ): Promise<T>
  /** Answer a pending extension dialog; false when no runtime was waiting for it. */
  respondUi(id: string, response: ExtensionUiResponse): boolean
  stop(): Promise<void>
  hasPendingUi?(id: string): boolean
  hasAnyPendingUi?(): boolean
}

export type SessionRuntimeFactory = () => ManagedSessionRuntime

export interface RuntimeSkillScope {
  trustProject: boolean
  piPath?: string
}

export interface StandbyBootOptions {
  cwd: string
  /** Unresolved cwd string passed by the renderer (or '' for projectless) for fast IPC match. */
  requestedCwd?: string
  /** Opaque registration metadata verified by the main process when the standby started. */
  cwdRegistration?: unknown
  model?: string
  thinkingLevel?: string
  customInstructions?: string
  defaultAgentMode?: AgentMode
  /** Spawn-time trust & CLI path so Tier-2 skill reuse never leaks mismatched skills. */
  trustProject?: boolean
  piPath?: string
  /** Main-process fingerprint of runtime-baked settings so config changes never reuse a stale standby. */
  configFingerprint?: string
  /** Optional idle lifetime before an unclaimed standby retires (defaults to 30s). */
  ttlMs?: number
}

export interface StandbyCwdHint {
  cwd: string
  requestedCwd?: string
  cwdRegistration?: unknown
}

export interface StandbyReplenishConfig {
  /** Build standby options for the current active workspace, or null to skip. */
  buildOptions: () => Promise<StandbyBootOptions | null> | StandbyBootOptions | null
  /** Debounce delay before warming the replacement standby (defaults to 1500 ms). */
  delayMs?: number
  /** Idle TTL for replenished standbys (defaults to 90 s). */
  ttlMs?: number
  /** Optional free-memory reader (defaults to `os.freemem`). */
  getFreeMemoryBytes?: () => number
}

interface StandbySlot {
  id: string
  cwd: string
  cwdKey: string
  requestedCwd?: string
  cwdRegistration?: unknown
  model: string
  thinkingLevel: string
  defaultAgentMode: AgentMode
  customInstructions: string
  trustProject?: boolean
  piPath: string
  configFingerprint: string
  runtime: ManagedSessionRuntime
  phase: 'starting' | 'ready' | 'claimed' | 'discarded'
  bufferedEvents: PiEvent[]
  /** Precomputed canonical key for Pi's announced sessionFile so claim does zero sync disk I/O. */
  announcedFileCanon?: string
  bootPromise: Promise<{ ok: boolean; error?: string }>
  spawnedPromise: Promise<void>
  retireTimer?: ReturnType<typeof setTimeout>
  detachListeners: () => void
}

type RequestPreflight = (ownerId: string, busy: boolean) => void

interface QueuedJob {
  key: string
  cwd: string
  command: string
  payload: Record<string, unknown>
  payloadBytes: number
  timeoutMs: number
  trace?: RpcTraceHint
  preflight?: RequestPreflight
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

interface RuntimeActivity {
  ownerId: string
  cwd: string
  role: SessionRuntimeRole
  /** Canonical key (`draft:…` or `.jsonl`) of bound Main session when `role === 'side'`. */
  parentKey?: string
  writes: number
  running: boolean
  settlements: number
  nameWrites: number
  /** This process started a conversation that had no session file (a new chat). */
  fresh: boolean
  /** Prompts that started a run on this process; the first one names a fresh conversation. */
  promptStarts: number
  /** The conversation used MCP, computer use, subagents or another outside tool. */
  externalContext: boolean
  /** True while this runtime has only been speculatively prewarmed for viewing. */
  prewarmOnly?: boolean
  /** Stop and queue recall can arrive during the workspace check or file binding. */
  openingPrompt?: { cancelled: boolean }
  /** Spawn-time project-trust flag and CLI path for skill-catalog reuse checks. */
  trustProject?: boolean
  piPath?: string
  binding?: Promise<void>
  finalizing?: boolean
  stopping?: Promise<void>
  changingSession?: boolean
  lastAccessed: number
}

/**
 * One Pi process per hot conversation.
 *
 * The map is keyed by the desktop session id: a JSONL path, or `draft:…`
 * until Pi assigns a file. Selecting a row never touches this class, and it
 * never sends `switch_session`. The old single-process path aborted the live
 * agent on every sidebar click, so it is not kept behind a flag.
 */
export class SessionSupervisor extends EventEmitter {
  private readonly runtimes = new Map<string, ManagedSessionRuntime>()
  private readonly starting = new Map<string, Promise<{ ok: boolean; error?: string }>>()
  private readonly startingCwds = new Map<string, string>()
  private readonly cancelledStarts = new Set<string>()
  private readonly aliases = new Map<string, string>()
  private readonly aliasesByTarget = new Map<string, Set<string>>()
  /** Canonical session-file identity → the runtime map key that may write it. */
  private readonly fileOwners = new Map<string, string>()
  /** Cross-process locks held while a runtime or session-file mutation owns a JSONL. */
  private readonly sessionFileLocks = new Map<string, HeldSessionFileLock>()
  /** In-flight lock acquisitions per canonical path so same-owner callers coalesce cleanly. */
  private readonly acquiringSessionFileLocks = new Map<
    string,
    { ownerId: string; promise: Promise<HeldSessionFileLock | undefined> }
  >()
  private readonly gate = new CwdGate()
  private readonly interprocessGate?: InterprocessCwdGate
  private readonly queued = new Map<string, QueuedJob[]>()
  private queuedJobCount = 0
  private queuedPayloadBytes = 0
  private readonly approvals = new Set<string>()
  /** Blocking dialog ids still open per process, so one timed-out card does not answer for another. */
  private readonly pendingDialogs = new WeakMap<ManagedSessionRuntime, Set<string>>()
  /** Pi resolves a `timeout`-carrying dialog itself; these are its deadlines, mirrored here. */
  private readonly dialogDeadlines = new WeakMap<ManagedSessionRuntime, Map<string, ReturnType<typeof setTimeout>>>()
  private readonly warmTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private queueDrainTimer?: ReturnType<typeof setTimeout>
  /** A drain pass is running; another one must not interleave with it. */
  private draining = false
  private drainAgain = false
  private queueDrainDelayMs = CWD_QUEUE_POLL_MIN_MS
  private readonly releasingCwds = new Set<{ ownerId: string; cwd: string; mode: CwdClaimMode; done: Promise<void> }>()
  private readonly stoppingCwds = new Map<string, number>()
  private readonly releasingOwners = new Map<string, number>()
  private readonly cwdReleaseRetries = new Map<string, { ownerId: string }>()
  private readonly activity = new WeakMap<ManagedSessionRuntime, RuntimeActivity>()
  private readonly sideByParent = new Map<string, Set<string>>()
  /** One speculative startup runtime booted while the window loads, ready for the first chat. */
  private standby?: StandbySlot
  /** Retired standby shutdowns still draining, awaited by full shutdown / stopCwd / CLI upgrade. */
  private readonly discardingStandbys = new Set<{ cwd: string; done: Promise<void> }>()
  private standbyReplenisher: StandbyReplenishConfig | null = null
  private standbyReplenishTimer?: ReturnType<typeof setTimeout>
  private standbyReplenishEpoch = 0
  private shuttingDown = false
  private cliUpgradeInProgress = false
  private accessClock = 0

  private touchRuntime(activity: RuntimeActivity): void {
    const stamp = Date.now() * 1000 + (++this.accessClock % 1000)
    activity.lastAccessed = stamp
    if (activity.prewarmOnly) return
    for (const peerKey of this.pairedKeysOf(activity.ownerId)) {
      const peerRuntime = this.runtimes.get(peerKey)
      const peerActivity = peerRuntime && this.activity.get(peerRuntime)
      if (!peerRuntime?.isRunning || !peerActivity || peerActivity.stopping || peerActivity.prewarmOnly) {
        continue
      }
      peerActivity.lastAccessed = stamp
      if (this.warmTimers.has(peerKey)) {
        this.scheduleWarm(peerKey)
      }
    }
  }

  private linkSideToParent(sideKey: string, parentKey: string | undefined): void {
    const canonSide = this.canonical(sideKey)
    this.unlinkSide(canonSide)
    if (!parentKey) return
    const canonParent = this.canonical(parentKey)
    let set = this.sideByParent.get(canonParent)
    if (!set) {
      set = new Set<string>()
      this.sideByParent.set(canonParent, set)
    }
    set.add(canonSide)
    const runtime = this.runtimes.get(canonSide)
    const activity = runtime && this.activity.get(runtime)
    if (activity) activity.parentKey = canonParent
  }

  private unlinkSide(sideKey: string): void {
    const canonSide = this.canonical(sideKey)
    for (const [parentKey, set] of this.sideByParent) {
      set.delete(sideKey)
      set.delete(canonSide)
      if (set.size === 0) this.sideByParent.delete(parentKey)
    }
  }

  private pairedKeysOf(key: string): string[] {
    const id = this.canonical(key)
    const runtime = this.runtimes.get(id)
    const activity = runtime && this.activity.get(runtime)
    const paired = new Set<string>()
    if (activity?.role === 'side' && activity.parentKey) {
      paired.add(this.canonical(activity.parentKey))
    }
    const sides = this.sideByParent.get(id)
    if (sides) {
      for (const sideKey of sides) paired.add(this.canonical(sideKey))
    }
    paired.delete(id)
    return [...paired]
  }

  constructor(private readonly factory: SessionRuntimeFactory, cwdLockDirectory?: string) {
    super()
    if (cwdLockDirectory) this.interprocessGate = new InterprocessCwdGate(cwdLockDirectory)
  }

  has(key: string): boolean {
    return this.runtimes.get(this.canonical(key))?.isRunning ?? false
  }

  /** True when a live, non-stopping runtime in this supervisor currently owns `file`. */
  hasHotSession(file: string): boolean {
    const fileOwner = this.fileOwners.get(canonicalSessionFile(file))
    const id = fileOwner ? this.canonical(fileOwner) : this.canonical(file)
    const runtime = this.runtimes.get(id)
    const activity = runtime && this.activity.get(runtime)
    return Boolean(runtime?.isRunning && activity && !activity.stopping)
  }

  /** Fast check for whether a ready runtime already owns `(sessionKey, cwd, sessionFile)`. */
  isReadyMatch(options: Pick<RuntimeEnsureOptions, 'sessionKey' | 'cwd' | 'sessionFile' | 'role'>): boolean {
    if (this.cliUpgradeInProgress || this.shuttingDown) return false
    const requestedId = this.canonical(options.sessionKey)
    const fileOwner = options.sessionFile
      ? this.fileOwners.get(canonicalSessionFile(options.sessionFile))
      : undefined
    const ownerId = fileOwner ? this.canonical(fileOwner) : requestedId
    if (this.starting.has(ownerId) || this.starting.has(requestedId)) return false
    const runtime = this.runtimes.get(ownerId)
    const activity = runtime && this.activity.get(runtime)
    if (!runtime?.isRunning || runtime.currentStatus.phase !== 'ready' || !activity || activity.stopping) {
      return false
    }
    const expectedRole: SessionRuntimeRole =
      options.role === 'side' || isSideSessionKey(options.sessionKey) || isSideSessionKey(options.sessionFile)
        ? 'side'
        : 'main'
    if (activity.role !== expectedRole) return false
    if (!sameWorkingDirectory(activity.cwd, options.cwd)) return false
    if (options.sessionFile) {
      const activeFile = runtime.currentStatus.sessionFile
      if (!activeFile || canonicalSessionFile(activeFile) !== canonicalSessionFile(options.sessionFile)) {
        return false
      }
    }
    return true
  }

  runningKeys(): string[] {
    return [...this.runtimes.keys()].filter((key) => this.runtimes.get(key)?.isRunning)
  }

  hasStandby(): boolean {
    return Boolean(this.standby && (this.standby.phase === 'starting' || this.standby.phase === 'ready'))
  }

  isStandbyReady(): boolean {
    return Boolean(this.standby && this.standby.phase === 'ready' && this.standby.runtime.isRunning)
  }

  standbyCwdHint(): StandbyCwdHint | undefined {
    const slot = this.standby
    if (!slot || (slot.phase !== 'starting' && slot.phase !== 'ready')) return undefined
    return {
      cwd: slot.cwd,
      requestedCwd: slot.requestedCwd,
      cwdRegistration: slot.cwdRegistration
    }
  }

  /**
   * Read `get_commands` from an already-ready main runtime or ready standby
   * matching `cwd` (and spawn-time `trustProject` / `piPath` when supplied),
   * avoiding a cold Pi CLI spawn for skill discovery.
   */
  async queryReadyRuntimeCommands(
    cwd: string,
    expected?: RuntimeSkillScope
  ): Promise<PiCommand[] | undefined> {
    if (!cwd || this.shuttingDown || this.cliUpgradeInProgress) return undefined
    const wantPiPath = expected ? (expected.piPath?.trim() ?? '') : undefined
    const matchesScope = (trustProject: boolean | undefined, piPath: string | undefined): boolean => {
      if (!expected) return true
      return trustProject === expected.trustProject && (piPath ?? '') === wantPiPath
    }
    let candidate: ManagedSessionRuntime | undefined
    for (const runtime of this.runtimes.values()) {
      const activity = this.activity.get(runtime)
      if (
        !runtime.isRunning ||
        runtime.currentStatus.phase !== 'ready' ||
        !activity ||
        activity.role !== 'main' ||
        activity.stopping ||
        activity.changingSession ||
        !matchesScope(activity.trustProject, activity.piPath)
      ) {
        continue
      }
      if (sameWorkingDirectory(activity.cwd, cwd)) {
        candidate = runtime
        break
      }
    }
    if (!candidate) {
      const slot = this.standby
      if (
        slot &&
        slot.phase === 'ready' &&
        slot.runtime.isRunning &&
        sameWorkingDirectory(slot.cwd, cwd) &&
        matchesScope(slot.trustProject, slot.piPath)
      ) {
        candidate = slot.runtime
      }
    }
    if (!candidate) return undefined
    try {
      const data = await candidate.request<{ commands?: PiCommand[] }>(
        'get_commands',
        {},
        5_000,
        { sourceAction: 'skill-catalog' }
      )
      return Array.isArray(data?.commands) ? data.commands : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Configure automatic debounced standby replenishment after a standby is
   * claimed or the active workspace changes, guarded by free memory and the
   * idle runtime cap (`MAX_IDLE_RUNTIMES`).
   */
  configureStandbyReplenisher(config: StandbyReplenishConfig | null): void {
    this.cancelStandbyReplenish()
    this.standbyReplenisher = config
  }

  /** Cancel any scheduled or in-flight standby replenishment. */
  cancelStandbyReplenish(): void {
    this.standbyReplenishEpoch += 1
    if (this.standbyReplenishTimer !== undefined) {
      clearTimeout(this.standbyReplenishTimer)
      this.standbyReplenishTimer = undefined
    }
  }

  /** Schedule a debounced standby preboot if replenishment is configured. */
  scheduleStandbyReplenish(delayOverrideMs?: number): void {
    const config = this.standbyReplenisher
    if (!config || this.shuttingDown || this.cliUpgradeInProgress) return
    if (process.env.PI_DESKTOP_STANDBY === '0') return
    if (this.standbyReplenishTimer !== undefined) {
      clearTimeout(this.standbyReplenishTimer)
      this.standbyReplenishTimer = undefined
    }
    const epoch = ++this.standbyReplenishEpoch
    const delayMs = Math.max(0, delayOverrideMs ?? config.delayMs ?? REPLENISH_STANDBY_DELAY_MS)
    this.standbyReplenishTimer = setTimeout(() => {
      this.standbyReplenishTimer = undefined
      void this.runStandbyReplenish(epoch)
    }, delayMs)
    this.standbyReplenishTimer.unref?.()
  }

  private idleRuntimeCount(): number {
    let count = 0
    const seen = new Set<ManagedSessionRuntime>()
    for (const [id, runtime] of this.runtimes) {
      if (seen.has(runtime)) continue
      seen.add(runtime)
      if (this.isRuntimeIdle(id, runtime)) count += 1
    }
    return count
  }

  private async runStandbyReplenish(epoch: number): Promise<void> {
    const config = this.standbyReplenisher
    if (!config || epoch !== this.standbyReplenishEpoch) return
    if (this.shuttingDown || this.cliUpgradeInProgress) return
    if (process.env.PI_DESKTOP_STANDBY === '0') return
    if (this.hasStandby()) return
    if (this.idleRuntimeCount() >= MAX_IDLE_RUNTIMES) return
    const freeMem = (config.getFreeMemoryBytes ?? os.freemem)()
    if (freeMem < REPLENISH_MIN_FREE_MEM_BYTES) return

    let options: StandbyBootOptions | null
    try {
      options = await config.buildOptions()
    } catch {
      return
    }
    if (!options || epoch !== this.standbyReplenishEpoch) return
    if (this.shuttingDown || this.cliUpgradeInProgress) return
    if (process.env.PI_DESKTOP_STANDBY === '0') return
    if (this.hasStandby()) return
    if (this.idleRuntimeCount() >= MAX_IDLE_RUNTIMES) return
    this.prebootStandby({
      ...options,
      ttlMs: options.ttlMs ?? config.ttlMs ?? REPLENISH_STANDBY_TTL_MS
    })
  }

  /** Wait for the current standby boot to finish (diagnostic / test helper). */
  async waitForStandby(): Promise<boolean> {
    const slot = this.standby
    if (!slot) return false
    const result = await slot.bootPromise.catch(() => ({ ok: false }))
    return Boolean(result.ok && this.standby === slot && slot.phase === 'ready' && slot.runtime.isRunning)
  }

  /**
   * Wait briefly until the standby child process has been spawned so subsequent
   * synchronous window/tray creation overlaps with Pi's out-of-process boot.
   */
  async waitUntilStandbySpawned(timeoutMs = 150): Promise<void> {
    const slot = this.standby
    if (!slot || slot.phase === 'ready') return
    if (timeoutMs <= 0) {
      await slot.spawnedPromise
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        slot.spawnedPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
          timer.unref?.()
        })
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /**
   * Pre-boot one standby Pi process for the startup conversation while the
   * Electron window and renderer bundle are still loading.
   *
   * Nothing is emitted to the renderer until `ensure()` claims the slot with a
   * matching `(cwd, model, thinkingLevel, defaultAgentMode, customInstructions,
   * configFingerprint)` signature, so an unclaimed or mismatched standby is
   * invisible and retires cleanly on its own.
   */
  prebootStandby(options: StandbyBootOptions): boolean {
    if (this.shuttingDown || this.cliUpgradeInProgress) return false
    if (!options.cwd) return false
    if (this.stoppingCwds.size > 0 && [...this.stoppingCwds.keys()].some(root => this.gate.contains(root, options.cwd))) {
      return false
    }
    if (this.standby) void this.discardStandby(this.standby)

    const id = `standby:${randomUUID()}`
    const runtime = this.factory()
    const defaultAgentMode: AgentMode = options.defaultAgentMode === 'plan' ? 'plan' : 'default'
    const bufferedEvents: PiEvent[] = []
    let markSpawned!: () => void
    const spawnedPromise = new Promise<void>((resolve) => {
      markSpawned = resolve
    })

    const bootStartedAt = performance.now()
    markBoot('standby-start', { key: id, cwd: options.cwd })

    const slot: StandbySlot = {
      id,
      cwd: options.cwd,
      cwdKey: CwdGate.key(options.cwd),
      requestedCwd: options.requestedCwd,
      cwdRegistration: options.cwdRegistration,
      model: options.model ?? '',
      thinkingLevel: options.thinkingLevel ?? '',
      defaultAgentMode,
      customInstructions: options.customInstructions ?? '',
      trustProject: options.trustProject,
      piPath: options.piPath?.trim() ?? '',
      configFingerprint: options.configFingerprint ?? '',
      runtime,
      phase: 'starting',
      bufferedEvents,
      bootPromise: Promise.resolve({ ok: false }),
      spawnedPromise,
      detachListeners: () => {}
    }

    const onEvent = (event: PiEvent): void => {
      if (slot.phase !== 'starting' && slot.phase !== 'ready') return
      if (event.type === 'extension_ui_request') {
        const method = String((event as { method?: unknown }).method ?? '')
        if (method === 'select' || method === 'confirm' || method === 'input' || method === 'editor') {
          // A speculative standby has no visible UI; never leave a dialog hanging.
          void this.discardStandby(slot)
          return
        }
        if (method === 'setStatus' && bufferedEvents.length < MAX_STANDBY_BUFFERED_EVENTS) {
          bufferedEvents.push(event)
        }
      }
    }
    const onStatus = (_status: RuntimeStatus, processExited?: boolean): void => {
      if (processExited && (slot.phase === 'ready' || slot.phase === 'starting')) {
        void this.discardStandby(slot)
      }
    }
    const onStderr = (): void => {
      /* standby diagnostics stay silent unless claimed */
    }
    const onSpawned = (): void => {
      markSpawned()
    }
    runtime.on('event', onEvent)
    runtime.on('status', onStatus)
    runtime.on('stderr', onStderr)
    runtime.once('spawned', onSpawned)

    slot.detachListeners = (): void => {
      runtime.removeListener('event', onEvent)
      runtime.removeListener('status', onStatus)
      runtime.removeListener('stderr', onStderr)
      runtime.removeListener('spawned', onSpawned)
      markSpawned()
    }
    this.standby = slot

    slot.bootPromise = runtime.start({
      cwd: options.cwd,
      role: 'main',
      model: options.model,
      thinkingLevel: options.thinkingLevel,
      customInstructions: options.customInstructions,
      defaultAgentMode,
      trace: { sourceAction: 'standby-boot', uiSessionId: id }
    }).catch((error): { ok: boolean; error?: string } => ({
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    })).then(async (started) => {
      markSpawned()
      if (slot.phase === 'claimed') return started
      if (slot.phase !== 'starting' || this.standby !== slot || this.shuttingDown || this.cliUpgradeInProgress) {
        slot.phase = 'discarded'
        slot.detachListeners()
        if (this.standby === slot) this.standby = undefined
        await runtime.stop().catch(() => {})
        return { ok: false }
      }
      if (!started.ok || !runtime.isRunning) {
        slot.phase = 'discarded'
        slot.detachListeners()
        if (this.standby === slot) this.standby = undefined
        await runtime.stop().catch(() => {})
        return started
      }
      const announcedFile = runtime.currentStatus.sessionFile
      if (announcedFile) {
        // Compute canonical key while still idle in the background so claiming
        // this standby from `ensure()` executes purely in memory with zero disk I/O.
        slot.announcedFileCanon = canonicalSessionFile(announcedFile)
      }
      slot.phase = 'ready'
      markBoot('standby-ready', {
        key: id,
        cwd: options.cwd,
        ms: Math.round((performance.now() - bootStartedAt) * 100) / 100
      })
      const ttlMs = options.ttlMs ?? STANDBY_TTL_MS
      if (ttlMs > 0) {
        slot.retireTimer = setTimeout(() => {
          if (this.standby === slot && slot.phase === 'ready') {
            void this.discardStandby(slot)
          }
        }, ttlMs)
        slot.retireTimer.unref?.()
      }
      return { ok: true }
    })

    return true
  }

  /** Stop and clear the unclaimed standby runtime, if one is present. */
  async discardStandby(target?: StandbySlot): Promise<void> {
    const slot = target ?? this.standby
    if (!slot) return
    if (slot.phase === 'claimed') return
    if (this.standby === slot) this.standby = undefined
    if (slot.retireTimer !== undefined) {
      clearTimeout(slot.retireTimer)
      slot.retireTimer = undefined
    }
    if (slot.phase === 'discarded') return
    slot.phase = 'discarded'
    slot.detachListeners()
    const entry: { cwd: string; done: Promise<void> } = {
      cwd: slot.cwd,
      done: Promise.resolve()
    }
    entry.done = (async () => {
      try {
        await slot.runtime.stop().catch(() => {})
        await slot.bootPromise.catch(() => {})
        if (slot.runtime.isRunning) await slot.runtime.stop().catch(() => {})
      } finally {
        this.discardingStandbys.delete(entry)
      }
    })()
    this.discardingStandbys.add(entry)
    await entry.done
  }

  private matchesStandby(
    slot: StandbySlot,
    options: RuntimeEnsureOptions,
    configFingerprint?: string
  ): boolean {
    if (slot.phase !== 'ready' && slot.phase !== 'starting') return false
    if (options.sessionFile) return false
    if (!options.sessionKey.startsWith('draft:')) return false
    const role: SessionRuntimeRole =
      options.role === 'side' || isSideSessionKey(options.sessionKey) ? 'side' : 'main'
    if (role !== 'main') return false
    if (slot.cwd !== options.cwd && slot.cwdKey !== CwdGate.key(options.cwd)) return false
    if (slot.model !== (options.model ?? '')) return false
    if (slot.thinkingLevel !== (options.thinkingLevel ?? '')) return false
    if (slot.defaultAgentMode !== (options.defaultAgentMode ?? 'default')) return false
    if (slot.customInstructions !== (options.customInstructions ?? '')) return false
    if (slot.configFingerprint !== (configFingerprint ?? '')) return false
    return true
  }

  /** Stop idle Pi processes and block new work while the bundled CLI is replaced. */
  async prepareForCliUpgrade(): Promise<boolean> {
    if (
      this.cliUpgradeInProgress ||
      this.shuttingDown ||
      this.starting.size > 0 ||
      this.queuedJobCount > 0 ||
      [...this.runtimes.values()].some((runtime) => {
        const activity = this.activity.get(runtime)
        return activity?.running || activity?.writes || activity?.binding
      })
    ) return false

    this.cliUpgradeInProgress = true
    this.cancelStandbyReplenish()
    try {
      const stopped = await Promise.allSettled([
        ...this.runningKeys().map((key) => this.stop(key)),
        this.discardStandby(),
        ...[...this.discardingStandbys].map((entry) => entry.done)
      ])
      const failed = stopped.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failed) throw failed.reason
      return true
    } catch (error) {
      this.cliUpgradeInProgress = false
      throw error
    }
  }

  finishCliUpgrade(): void {
    this.cliUpgradeInProgress = false
  }

  /**
   * The folder and tool reach of one hot conversation. Memory generation uses
   * this after a run settles: a chat that only read and edited local files is
   * eligible, one that used MCP or computer use may not be.
   */
  sessionInfo(key: string): {
    cwd: string
    role: SessionRuntimeRole
    parentKey?: string
    externalContext: boolean
    running: boolean
    waitingForInput: boolean
    pid?: number
    trustProject?: boolean
    piPath?: string
  } | undefined {
    const id = this.canonical(key)
    const runtime = this.runtimes.get(id)
    if (!runtime) return undefined
    const activity = this.activity.get(runtime)
    if (!activity) return undefined
    return {
      cwd: activity.cwd,
      role: activity.role,
      ...(activity.parentKey ? { parentKey: this.canonical(activity.parentKey) } : {}),
      externalContext: activity.externalContext,
      running: activity.running || activity.writes > 0,
      waitingForInput: this.approvals.has(id),
      pid: runtime.pid,
      ...(activity.trustProject !== undefined ? { trustProject: activity.trustProject } : {}),
      ...(activity.piPath !== undefined ? { piPath: activity.piPath } : {})
    }
  }

  parentOf(key: string): string | undefined {
    const id = this.canonical(key)
    const runtime = this.runtimes.get(id)
    const activity = runtime && this.activity.get(runtime)
    return activity?.parentKey ? this.canonical(activity.parentKey) : undefined
  }

  sideKeysForParent(parentKey: string): string[] {
    const canonParent = this.canonical(parentKey)
    const set = this.sideByParent.get(canonParent)
    if (!set) return []
    return [...set].map((sideKey) => this.canonical(sideKey))
  }

  async stopSideForParent(parentKey: string): Promise<void> {
    const keys = this.sideKeysForParent(parentKey)
    if (keys.length === 0) return
    await Promise.all(keys.map((sideKey) => this.stop(sideKey)))
  }

  /** Desktop Git writes take an exclusive directory lock over agent runs. */
  async withCwdLock<T>(cwd: string, action: () => Promise<T>): Promise<T> {
    const key = `operation:${randomUUID()}`
    if (this.shuttingDown) throw new Error('Pi is shutting down.')
    if (cwd && this.releasingCwds.size > 0) {
      // The UI can receive agent_settled before the shared lease leaves disk.
      const cwdKey = CwdGate.key(cwd)
      const releases = [...this.releasingCwds]
        .filter((entry) => CwdGate.overlaps(cwdKey, entry.cwd))
        .map((entry) => entry.done)
      if (releases.length > 0) {
        await Promise.all(releases)
        if (this.shuttingDown) throw new Error('Pi is shutting down.')
      }
    }
    const claim = this.tryClaimCwdSync(cwd, key, 'exclusive')
    if (claim.status === 'conflict') {
      throw new Error('A conversation is working in this folder. Wait for it to finish before changing Git state.')
    }
    if (claim.status === 'lock_busy') {
      if (!(await this.finishClaimCwdAsync(claim, 'exclusive'))) {
        throw new Error('A conversation is working in this folder. Wait for it to finish before changing Git state.')
      }
    }
    try {
      if (this.shuttingDown) throw new Error('Pi is shutting down.')
      return await action()
    } finally {
      await this.release(key, cwd)
    }
  }

  /** A scheduled run may reopen an idle conversation to apply its launch choices. */
  async ensure(
    options: RuntimeEnsureOptions,
    scheduledRunIsCurrent?: () => boolean,
    configFingerprint?: string,
    skillScope?: RuntimeSkillScope
  ): Promise<{ ok: boolean; error?: string }> {
    markBoot('ensure', {
      key: options.sessionKey,
      cwd: options.cwd,
      prewarm: options.prewarm === true
    })
    const ensureStartedAt = performance.now()
    if (scheduledRunIsCurrent && !scheduledRunIsCurrent()) return { ok: false }
    if (this.cliUpgradeInProgress) return { ok: false, error: 'The Pi CLI is updating. Try again when it finishes.' }
    if (this.shuttingDown) return { ok: false, error: 'Pi is shutting down.' }
    if (this.stoppingCwds.size > 0 && [...this.stoppingCwds.keys()].some(root => this.gate.contains(root, options.cwd))) {
      return { ok: false, error: 'Working folder is being closed.' }
    }
    const requestedId = this.canonical(options.sessionKey)
    const fileOwner = options.sessionFile
      ? this.fileOwners.get(canonicalSessionFile(options.sessionFile))
      : undefined
    const ownerId = fileOwner ? this.canonical(fileOwner) : requestedId
    const current = this.runtimes.get(ownerId)
    const boundCwd = current
      ? this.activity.get(current)?.cwd ?? current.currentStatus.cwd
      : this.startingCwds.get(ownerId)
    if (
      (current && boundCwd === undefined) ||
      (boundCwd !== undefined && !sameWorkingDirectory(boundCwd, options.cwd))
    ) {
      return { ok: false, error: 'Conversation is already bound to another working folder.' }
    }
    const id = this.reserveSession(options)
    const existing = this.runtimes.get(id)
    const stopping = existing && this.activity.get(existing)?.stopping
    if (stopping) {
      await stopping
      return this.ensure(options, scheduledRunIsCurrent, configFingerprint, skillScope)
    }
    if (!this.starting.has(id) && existing?.isRunning && existing.currentStatus.phase === 'ready') {
      const activity = this.activity.get(existing)
      if (scheduledRunIsCurrent && (options.model || options.thinkingLevel)) {
        const state = await existing.request<PiState>('get_state', {}, 5_000, options.trace)
        if (!scheduledRunIsCurrent()) return { ok: false }
        if (
          this.runtimes.get(id) !== existing || !existing.isRunning || activity?.changingSession ||
          (options.sessionFile && state.sessionFile &&
            canonicalSessionFile(state.sessionFile) !== canonicalSessionFile(options.sessionFile))
        ) {
          return { ok: false, error: 'This conversation is changing sessions. Try again when it finishes.' }
        }
        const model = state.model
        const modelMatches = !options.model || options.model === model?.id ||
          (model && options.model === `${model.provider}/${model.id}`)
        const thinkingMatches = !options.thinkingLevel || model?.reasoning === false ||
          options.thinkingLevel === state.thinkingLevel
        if (!modelMatches || !thinkingMatches) {
          if (state.isStreaming || state.isCompacting || !this.isRuntimeIdle(id, existing)) {
            return { ok: false, error: 'This conversation already has an active run.' }
          }
          // Startup flags apply the task's choices without rewriting Pi defaults.
          await this.stop(id)
          return this.ensure(options, scheduledRunIsCurrent, configFingerprint, skillScope)
        }
      }
      if (activity) {
        if (activity.role === 'side' && options.parentSessionKey) {
          this.linkSideToParent(id, options.parentSessionKey)
        }
        if (!options.prewarm) {
          const wasPrewarm = activity.prewarmOnly
          activity.prewarmOnly = false
          this.touchRuntime(activity)
          // A speculative start announced the file Pi would write but never
          // bound the draft to it. The first real use is where a cold
          // conversation has always bound, so the draft keeps its identity
          // until somebody is actually going to write to it.
          if (wasPrewarm) await this.adoptAnnouncedFile(id, existing)
        } else if (activity.lastAccessed === 0) {
          this.touchRuntime(activity)
        }
      }
      this.pruneIdleRuntimes(id)
      markBoot('ensure-ready', { key: id, ms: Math.round((performance.now() - ensureStartedAt) * 100) / 100 })
      return { ok: true }
    }
    const pending = this.starting.get(id)
    if (pending) {
      if (!options.prewarm) {
        const startingRuntime = this.runtimes.get(id)
        const startingActivity = startingRuntime && this.activity.get(startingRuntime)
        if (startingActivity) startingActivity.prewarmOnly = false
      }
      const res = await pending
      if (res.ok && scheduledRunIsCurrent && (options.model || options.thinkingLevel)) {
        return this.ensure(options, scheduledRunIsCurrent, configFingerprint, skillScope)
      }
      const settledId = this.canonical(id)
      const settledRuntime = this.runtimes.get(settledId)
      const settledActivity = settledRuntime && this.activity.get(settledRuntime)
      if (settledActivity?.role === 'side' && options.parentSessionKey) {
        this.linkSideToParent(settledId, options.parentSessionKey)
      }
      if (!options.prewarm) {
        if (settledActivity) {
          settledActivity.prewarmOnly = false
          this.touchRuntime(settledActivity)
          await this.adoptAnnouncedFile(settledId, settledRuntime)
        }
      }
      markBoot('ensure-joined', {
        key: settledId,
        ms: Math.round((performance.now() - ensureStartedAt) * 100) / 100,
        prewarm: options.prewarm === true
      })
      return res
    }
    const standby = this.standby
    if (standby) {
      if (this.matchesStandby(standby, options, configFingerprint)) {
        if (standby.phase === 'ready' && standby.runtime.isRunning) {
          return this.claimReadyStandby(standby, id, options, ensureStartedAt, skillScope)
        }
        if (standby.phase === 'starting') {
          return this.adoptStartingStandby(standby, id, options, ensureStartedAt, skillScope)
        }
      } else if (options.role !== 'side' && !isSideSessionKey(options.sessionKey) && !isSideSessionKey(options.sessionFile)) {
        // The first main conversation did not use the startup standby (for
        // example, a reload restored an existing session or settings changed).
        // Retire the unused process in the background so it does not hold RAM.
        void this.discardStandby(standby)
      }
    }
    this.cancelledStarts.delete(id)
    this.startingCwds.set(id, options.cwd)
    const init = this.boot(id, options, skillScope)
    this.starting.set(id, init)
    try {
      const result = await init
      markBoot('ensure-started', {
        key: id,
        ms: Math.round((performance.now() - ensureStartedAt) * 100) / 100,
        prewarm: options.prewarm === true
      })
      return result
    } finally {
      this.starting.delete(id)
      this.startingCwds.delete(id)
      this.cancelledStarts.delete(id)
      this.pruneIdleRuntimes(this.canonical(id))
    }
  }

  private async claimReadyStandby(
    slot: StandbySlot,
    id: string,
    options: RuntimeEnsureOptions,
    ensureStartedAt: number,
    skillScope?: RuntimeSkillScope
  ): Promise<{ ok: boolean; error?: string }> {
    if (slot.retireTimer !== undefined) {
      clearTimeout(slot.retireTimer)
      slot.retireTimer = undefined
    }
    slot.phase = 'claimed'
    if (this.standby === slot) this.standby = undefined
    slot.detachListeners()

    const runtime = slot.runtime
    const activity: RuntimeActivity = {
      ownerId: id,
      cwd: options.cwd,
      role: 'main',
      writes: 0,
      running: false,
      settlements: 0,
      nameWrites: 0,
      fresh: true,
      promptStarts: 0,
      externalContext: false,
      prewarmOnly: options.prewarm === true,
      trustProject: slot.trustProject ?? skillScope?.trustProject,
      piPath: slot.trustProject !== undefined ? slot.piPath : (skillScope?.piPath?.trim() ?? slot.piPath),
      lastAccessed: 0
    }
    this.runtimes.set(id, runtime)
    this.activity.set(runtime, activity)
    this.attach(runtime)

    this.cancelledStarts.delete(id)
    this.startingCwds.set(id, options.cwd)
    const init = (async (): Promise<{ ok: boolean; error?: string }> => {
      const file = runtime.currentStatus.sessionFile
      try {
        if (file && file !== id && !activity.prewarmOnly) {
          await this.bindFile(id, file, true)
        } else if (file) {
          this.fileOwners.set(slot.announcedFileCanon ?? canonicalSessionFile(file), id)
        }
      } catch (error) {
        const owner = this.ownerOf(runtime) ?? id
        this.approvals.delete(owner)
        this.clearPendingDialogs(runtime)
        await runtime.stop().catch(() => {})
        if (this.runtimes.get(owner) === runtime) this.runtimes.delete(owner)
        if (this.runtimes.get(id) === runtime) this.runtimes.delete(id)
        await this.release(owner)
        await this.releaseFile(owner)
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }

      const owner = this.ownerOf(runtime) ?? id
      if (
        this.shuttingDown ||
        activity.stopping ||
        activity.finalizing ||
        this.cancelledStarts.has(id) ||
        !runtime.isRunning ||
        this.runtimes.get(owner) !== runtime
      ) {
        if (!activity.stopping && this.runtimes.get(owner) === runtime) {
          this.approvals.delete(owner)
          this.clearPendingDialogs(runtime)
          await runtime.stop().catch(() => {})
          if (this.runtimes.get(owner) === runtime) this.runtimes.delete(owner)
          if (this.runtimes.get(id) === runtime) this.runtimes.delete(id)
          await this.release(owner)
          await this.releaseFile(owner)
        }
        return { ok: false }
      }

      this.touchRuntime(activity)
      this.scheduleWarm(owner)

      for (const event of slot.bufferedEvents) {
        this.note(owner, runtime, event)
        this.emit('event', { ownerId: owner, event })
      }
      this.emit('status', { ownerId: owner, status: runtime.currentStatus })

      const elapsedMs = Math.round((performance.now() - ensureStartedAt) * 1000) / 1000
      markBoot('runtime-ready', { key: owner, ms: elapsedMs, prewarm: activity.prewarmOnly === true, standbyClaim: true })
      markBoot('ensure-claimed', { key: owner, ms: elapsedMs, prewarm: activity.prewarmOnly === true, standbyClaim: true })
      return { ok: true }
    })()

    this.starting.set(id, init)
    try {
      const result = await init
      if (result.ok) this.scheduleStandbyReplenish()
      return result
    } finally {
      this.starting.delete(id)
      this.startingCwds.delete(id)
      this.cancelledStarts.delete(id)
      this.pruneIdleRuntimes(this.canonical(id))
    }
  }

  private async adoptStartingStandby(
    slot: StandbySlot,
    id: string,
    options: RuntimeEnsureOptions,
    ensureStartedAt: number,
    skillScope?: RuntimeSkillScope
  ): Promise<{ ok: boolean; error?: string }> {
    if (slot.retireTimer !== undefined) {
      clearTimeout(slot.retireTimer)
      slot.retireTimer = undefined
    }
    slot.phase = 'claimed'
    if (this.standby === slot) this.standby = undefined
    slot.detachListeners()

    const runtime = slot.runtime
    const activity: RuntimeActivity = {
      ownerId: id,
      cwd: options.cwd,
      role: 'main',
      writes: 0,
      running: false,
      settlements: 0,
      nameWrites: 0,
      fresh: true,
      promptStarts: 0,
      externalContext: false,
      prewarmOnly: options.prewarm === true,
      trustProject: slot.trustProject ?? skillScope?.trustProject,
      piPath: slot.trustProject !== undefined ? slot.piPath : (skillScope?.piPath?.trim() ?? slot.piPath),
      lastAccessed: 0
    }
    this.runtimes.set(id, runtime)
    this.activity.set(runtime, activity)
    this.attach(runtime)
    for (const event of slot.bufferedEvents) {
      this.note(id, runtime, event)
      this.emit('event', { ownerId: id, event })
    }

    this.cancelledStarts.delete(id)
    this.startingCwds.set(id, options.cwd)
    const init = (async (): Promise<{ ok: boolean; error?: string }> => {
      const started = await slot.bootPromise
      if (activity.stopping || this.runtimes.get(id) !== runtime || this.cancelledStarts.has(id)) {
        if (this.runtimes.get(id) === runtime) {
          await runtime.stop().catch(() => {})
          this.runtimes.delete(id)
          await this.release(id)
          await this.releaseFile(id)
        }
        return { ok: false }
      }
      if (!started.ok || !runtime.isRunning) {
        const owner = this.ownerOf(runtime) ?? id
        this.approvals.delete(owner)
        this.clearPendingDialogs(runtime)
        await runtime.stop().catch(() => {})
        if (this.runtimes.get(owner) === runtime) this.runtimes.delete(owner)
        if (this.runtimes.get(id) === runtime) this.runtimes.delete(id)
        await this.release(owner)
        await this.releaseFile(owner)
        return started
      }
      const file = runtime.currentStatus.sessionFile
      try {
        if (file && file !== id && !activity.prewarmOnly) await this.bindFile(id, file, true)
        else if (file) this.fileOwners.set(canonicalSessionFile(file), id)
      } catch (error) {
        const owner = this.ownerOf(runtime) ?? id
        this.approvals.delete(owner)
        this.clearPendingDialogs(runtime)
        await runtime.stop().catch(() => {})
        if (this.runtimes.get(owner) === runtime) this.runtimes.delete(owner)
        if (this.runtimes.get(id) === runtime) this.runtimes.delete(id)
        await this.release(owner)
        await this.releaseFile(owner)
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
      const owner = this.ownerOf(runtime) ?? id
      if (
        this.shuttingDown ||
        activity.stopping ||
        activity.finalizing ||
        this.cancelledStarts.has(id) ||
        !runtime.isRunning ||
        this.runtimes.get(owner) !== runtime
      ) {
        if (!activity.stopping && this.runtimes.get(owner) === runtime) {
          this.approvals.delete(owner)
          this.clearPendingDialogs(runtime)
          await runtime.stop().catch(() => {})
          if (this.runtimes.get(owner) === runtime) this.runtimes.delete(owner)
          if (this.runtimes.get(id) === runtime) this.runtimes.delete(id)
          await this.release(owner)
          await this.releaseFile(owner)
        }
        return { ok: false }
      }
      this.touchRuntime(activity)
      this.scheduleWarm(owner)
      const elapsedMs = Math.round((performance.now() - ensureStartedAt) * 100) / 100
      markBoot('runtime-ready', { key: owner, ms: elapsedMs, prewarm: activity.prewarmOnly === true, standbyClaim: true })
      return { ok: true }
    })()

    this.starting.set(id, init)
    try {
      const result = await init
      markBoot('ensure-joined-standby', {
        key: this.canonical(id),
        ms: Math.round((performance.now() - ensureStartedAt) * 100) / 100,
        prewarm: options.prewarm === true
      })
      if (result.ok) this.scheduleStandbyReplenish()
      return result
    } finally {
      this.starting.delete(id)
      this.startingCwds.delete(id)
      this.cancelledStarts.delete(id)
      this.pruneIdleRuntimes(this.canonical(id))
    }
  }

  /** Submit to the exact idle process already holding the conversation. Only a
   * definite miss can fall back. Never retry an unconfirmed submission. */
  async promptPrewarmed(
    key: string, message: string, streamingBehavior: 'steer' | 'followUp', validateCwd: () => Promise<string>
  ) {
    const runtime = this.runtimes.get(key)
    const activity = runtime && this.activity.get(runtime)
    const draft = key.startsWith('draft:')
    if (!runtime || !activity || activity.role !== 'main' ||
        (draft && (!activity.prewarmOnly || !activity.fresh)) ||
        activity.openingPrompt || !this.isRuntimeIdle(key, runtime)) return null
    const pending = { cancelled: false }
    activity.openingPrompt = pending
    try {
      const cwd = await validateCwd()
      if (pending.cancelled) return { disposition: 'handled', cancelled: true }
      // A saved key can never start a process or open a file here. Match both
      // Pi's current path and our existing reservation after the async check.
      if (!draft && (runtime.currentStatus.sessionFile !== key ||
          this.fileOwners.get(canonicalSessionFile(key)) !== key)) return null
      const options = { sessionKey: key, cwd, sessionFile: draft ? undefined : key }
      if (this.runtimes.get(key) !== runtime || (draft && !activity.prewarmOnly) ||
          !this.isReadyMatch(options) || !this.isRuntimeIdle(key, runtime)) return null
      const ready = await this.ensure(options)
      if (pending.cancelled) return { disposition: 'handled', cancelled: true }
      if (!ready.ok) throw new Error(ready.error ?? 'Pi did not start')
      const owner = this.ownerOf(runtime)
      if (!owner || this.runtimes.get(owner) !== runtime || (!draft && owner !== key)) {
        throw new Error('The conversation changed before the prompt could be sent.')
      }
      const result = await this.request<{ disposition?: string; cancelled?: boolean }>(
        owner, 'prompt', { message, streamingBehavior }, 900_000,
        { sourceAction: 'prompt-send', uiSessionId: owner },
        () => {
          if (pending.cancelled) throw new PiRpcPreSendError('Prompt cancelled', 'closed')
        }
      )
      return result ?? {}
    } finally {
      delete activity.openingPrompt
    }
  }

  request<T = unknown>(
    key: string,
    command: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 30_000,
    trace?: RpcTraceHint,
    preflight?: RequestPreflight
  ): Promise<T> {
    return this.dispatchRequest(key, command, payload, timeoutMs, trace, preflight)
  }

  private async dispatchRequest<T>(
    key: string,
    command: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
    trace?: RpcTraceHint,
    preflight?: RequestPreflight,
    fromQueue = false
  ): Promise<T> {
    const id = this.canonical(key)
    if (this.cliUpgradeInProgress) throw new Error('The Pi CLI is updating. Try again when it finishes.')
    if (this.shuttingDown) throw new Error('Pi is shutting down.')
    const runtime = this.runtimes.get(id)
    const activity = runtime && this.activity.get(runtime)
    if (command === 'follow_up') {
      const cancelled = { disposition: 'handled', cancelled: true } as T
      if (!runtime?.isRunning || !activity?.running || activity.stopping || activity.changingSession) {
        return cancelled
      }
      // This request joins an existing run. Putting it in the project write
      // queue could forward it after that run finishes or the session changes.
      const settlements = activity.settlements
      const state = await runtime.request<Pick<PiState, 'isStreaming'>>('get_state', {}, 5_000, trace)
      if (
        !state?.isStreaming || !runtime.isRunning || !activity.running ||
        activity.stopping || activity.changingSession || activity.settlements !== settlements ||
        this.ownerOf(runtime) !== this.canonical(id)
      ) return cancelled
      this.touchRuntime(activity)
      return runtime.request<T>(command, payload, timeoutMs, trace)
    }
    if (!runtime?.isRunning || !activity || activity.stopping) {
      throw new Error('Pi is not running for this conversation.')
    }
    const writing = WRITE_COMMANDS.has(command)
    if (activity.openingPrompt && (command === 'clear_queue' || command === 'abort')) {
      activity.openingPrompt.cancelled = true
    }
    const changesSession = SESSION_CHANGE_COMMANDS.has(command)
    if (activity.changingSession && (writing || changesSession || command === 'set_session_name')) {
      throw new PiRpcPreSendError('This conversation is changing sessions. Try again when it finishes.', 'closed')
    }
    if (changesSession && (activity.running || activity.writes > 0 || this.hasQueuedJobs(id))) {
      throw new PiRpcPreSendError('Wait for the active run or queued work to finish before changing sessions.', 'closed')
    }
    this.touchRuntime(activity)
    // A read does not take the conversation over. `refreshState` polls a
    // process the moment it reports ready — a prewarmed draft would lose its
    // speculative mark there, before the reader has typed anything, and the
    // `get_state` below would bind the draft to a file nobody is written to.
    if (writing) activity.prewarmOnly = false
    if (command === 'abort' || command === 'abort_retry') {
      this.dropQueued(id)
      this.approvals.delete(id)
      this.clearPendingDialogs(runtime)
    }
    if (command === 'abort_bash') this.dropQueued(id, 'bash')
    const writeCwd = writing ? this.cwdOf(id) : undefined
    if (writing) {
      this.clearWarm(id)
      // Keep writes waiting for the registry mutex in the same cancellable
      // FIFO as writes blocked by a Git operation.
      if (writeCwd && !fromQueue && (this.queued.has(CwdGate.key(writeCwd)) || !this.claimCwd(writeCwd, id))) {
        return this.enqueue<T>({ key: id, cwd: writeCwd, command, payload, timeoutMs, trace, preflight })
      }
      activity.writes += 1
    }
    if (changesSession) activity.changingSession = true
    try {
      const sessionFile = command === 'prompt' ? runtime.currentStatus.sessionFile : undefined
      if (sessionFile) {
        await this.acquireSessionFileLock(
          sessionFile,
          id,
          () => !this.shuttingDown && !activity.stopping && !activity.finalizing && this.ownerOf(runtime) !== undefined
        )
        if (this.shuttingDown || activity.stopping || activity.finalizing || !runtime.isRunning || this.ownerOf(runtime) === undefined) {
          throw new Error('Pi is not running for this conversation.')
        }
      }
      preflight?.(this.ownerOf(runtime) ?? id, activity.running || activity.writes > (writing ? 1 : 0))
    } catch (error) {
      if (changesSession) activity.changingSession = false
      if (writing) {
        activity.writes -= 1
        await this.release(this.ownerOf(runtime) ?? id, writeCwd)
      }
      throw error
    }
    const settlements = activity.settlements
    if (command === 'set_session_name') activity.nameWrites += 1
    try {
      if (command === 'clear_queue') {
        return await this.clearPromptQueue(id, timeoutMs, trace) as T
      }
      if (command === 'prompt') markBoot('prompt-write', { key: id, cwd: activity.cwd })
      const result = await this.invoke<T>(id, command, payload, timeoutMs, trace)
      if (
        command === 'set_model' ||
        command === 'cycle_model' ||
        command === 'set_thinking_level' ||
        command === 'cycle_thinking_level'
      ) {
        const ownerId = this.ownerOf(runtime) ?? id
        this.emit('model-change', { ownerId, command, payload, result })
      }
      if (command === 'get_state' && this.ownerOf(runtime) === id && !activity.prewarmOnly) {
        const file = (result as PiState | undefined)?.sessionFile
        if (file && file !== id) {
          try {
            await this.bindFile(id, file)
          } catch (error) {
            if (error instanceof SessionFileLockError) await this.stop(id)
            throw error
          }
        }
      }
      if (command === 'prompt') {
        const disposition = (result as { disposition?: string } | undefined)?.disposition
        // Acceptance precedes completion. A handled extension or rejected steer
        // must not unlock an existing run, nor can a late ack reopen a settled one.
        if ((disposition === 'started' || disposition === 'queued') && activity.settlements === settlements) {
          activity.running = true
        }
      }
      // The title starts on the acceptance itself: Pi answers a prompt before
      // it begins the run, and the state read below (a round trip) must not
      // hold the naming up. A still-unbound draft names itself at its rekey.
      if (command === 'prompt') {
        this.emitPromptAccepted(runtime, activity, payload, result, settlements)
      }
      if (command === 'prompt' || changesSession) {
        const file = await this.rebindFromState(this.ownerOf(runtime) ?? id)
        if (file && command !== 'prompt') return { ...result, sessionFile: file } as T
      }
      return result
    } catch (error) {
      // A timed-out or transport-failed `prompt` does not prove Pi rejected the
      // turn, so keep the directory reserved until Pi settles or exits. Explicit
      // RPC command rejections (`PiRpcCommandError`, emitted only on preflight
      // failure before a turn starts), pre-send local rejections, and `bash`
      // commands (which never emit `agent_settled`) must not stick `running`.
      if (
        command === 'prompt' &&
        runtime.isRunning &&
        activity.settlements === settlements &&
        !isPreSendRpcError(error) &&
        !isRpcCommandError(error)
      ) {
        activity.running = true
      }
      throw error
    } finally {
      if (changesSession) activity.changingSession = false
      if (writing) {
        activity.writes -= 1
        await this.release(this.ownerOf(runtime) ?? id, writeCwd)
      }
    }
  }

  /**
   * Name a fresh conversation from its first prompt, at the moment Pi takes it.
   *
   * Pi persists a user message only at its `message_end`, so a reader who
   * reads the session file at `agent_start` is racing the write; that is why
   * the title used to wait for the settle. The prompt text is already here,
   * so the title service gets it directly. Only a conversation this process
   * started without a session file (a draft) is fresh: a resumed one keeps
   * its own history and is never named after its next prompt. A slash command
   * is skipped — Pi expands it into other words (a skill's own text, a mode
   * command), and `/desktop-…` is app plumbing — so those keep the file read.
   */
  private emitPromptAccepted(
    runtime: ManagedSessionRuntime,
    activity: RuntimeActivity,
    payload: Record<string, unknown>,
    result: unknown,
    settlements: number
  ): void {
    const disposition = (result as { disposition?: string } | undefined)?.disposition
    if (disposition !== 'started' || activity.settlements !== settlements) return
    activity.promptStarts += 1
    if (!activity.fresh || activity.promptStarts !== 1) return
    const message = typeof payload.message === 'string' ? payload.message : ''
    if (!message.trim() || message.startsWith('/')) return
    const ownerId = this.ownerOf(runtime)
    if (!ownerId) return
    this.emit('prompt', { ownerId, message } satisfies RuntimePromptEvent)
  }

  private async clearPromptQueue(id: string, timeoutMs: number, trace?: RpcTraceHint): Promise<ClearedRuntimeQueue> {
    const removed = this.dropQueued(id, 'prompt')
    // Internal commands can wait at the same gate but do not belong in a user draft.
    const internalActions = ['image-params', 'image-params-cancel', 'message-edit', 'message-undo', 'skill-context']
    const cleared: ClearedRuntimeQueue = { steering: [], followUp: [] }
    for (const { payload, trace } of removed) {
      if (internalActions.includes(trace?.sourceAction ?? '')) continue
      const text = String(payload.message ?? '')
      const images = Array.isArray(payload.images) ? payload.images.flatMap((image: unknown) => {
        const value = image as { data?: unknown; mimeType?: unknown } | null
        return typeof value?.data === 'string' && typeof value.mimeType === 'string'
          ? [{ data: value.data, mimeType: value.mimeType }]
          : []
      }) : []
      const prompt: ClearedQueuePrompt = images.length ? { text, images } : text
      const queue = payload.streamingBehavior === 'followUp' ? cleared.followUp : cleared.steering
      queue.push(prompt)
    }

    try {
      const queue = await this.invoke<{ steering?: string[]; followUp?: string[] } | undefined>(
        id, 'clear_queue', {}, timeoutMs, trace
      )
      return {
        steering: [...(queue?.steering ?? []), ...cleared.steering],
        followUp: [...(queue?.followUp ?? []), ...cleared.followUp]
      }
    } catch (error) {
      // These prompts were already cancelled at the gate. Return them even
      // when the independent clear operation in the Pi process failed.
      if (!cleared.steering.length && !cleared.followUp.length) throw error
      return { ...cleared, queueError: error instanceof Error ? error.message : String(error) }
    }
  }

  respondUi(key: string, id: string, response: ExtensionUiResponse): boolean {
    let targetKey: string | undefined = key ? this.canonical(key) : undefined
    let runtime = targetKey ? this.runtimes.get(targetKey) : undefined

    // If key wasn't given, or target runtime does not have this UI request,
    // look for the runtime that actually has this pending request id.
    if (!runtime || (runtime.hasPendingUi && !runtime.hasPendingUi(id))) {
      runtime = undefined
      targetKey = undefined
      for (const [rKey, r] of this.runtimes) {
        if (r.hasPendingUi?.(id)) {
          targetKey = rKey
          runtime = r
          break
        }
      }
    }

    if (runtime) {
      const activity = this.activity.get(runtime)
      if (activity) {
        activity.prewarmOnly = false
        this.touchRuntime(activity)
      }
      runtime.respondUi(id, response)
      this.dropPendingDialog(runtime, id)
      const stillPending = runtime.hasAnyPendingUi
        ? runtime.hasAnyPendingUi()
        : Boolean(runtime.hasPendingUi?.(id))
      if (targetKey && !stillPending) {
        this.approvals.delete(targetKey)
      }
      // Every surface that forwarded this dialog — the phone companion, the
      // IM channels — must learn it was answered, including when the desktop
      // answered it, so their copy of the dialog can close.
      const ownerId = targetKey ?? this.ownerOf(runtime)
      if (ownerId) this.emit('ui-responded', { ownerId, id })
      return true
    }
    return false
  }

  renameIfUnnamed(
    file: string,
    name: string,
    options?: { allowRunning?: boolean }
  ): Promise<boolean> {
    return this.rename(file, name, undefined, true, options)
  }

  async rename(
    file: string,
    name: string,
    handle?: FileHandle,
    onlyIfUnnamed = false,
    options?: { hotOnly?: boolean; allowRunning?: boolean }
  ): Promise<boolean> {
    const resolveTargetId = (): string => {
      const fileOwner = this.fileOwners.get(canonicalSessionFile(file))
      return fileOwner ? this.canonical(fileOwner) : this.canonical(file)
    }
    let id = resolveTargetId()
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const pendingStart = this.starting.get(id)
      if (pendingStart) {
        await pendingStart.catch(() => {})
        id = resolveTargetId()
        continue
      }
      const existing = this.runtimes.get(id)
      const pendingStop = existing && this.activity.get(existing)?.stopping
      if (pendingStop) {
        await pendingStop.catch(() => {})
        id = resolveTargetId()
        continue
      }
      break
    }

    const runtime = this.runtimes.get(id)
    const activity = runtime && this.activity.get(runtime)
    let renamed: boolean
    if (runtime?.isRunning && activity && !activity.stopping) {
      if (onlyIfUnnamed) {
        // A prompt-time title is written while its answer is streaming: the
        // run owning the file is not a reason to refuse a `set_session_name`,
        // which is the same door a manual rename uses mid-run. Everything
        // that protects a name the reader chose still applies.
        const allowRunning = options?.allowRunning === true
        if (!allowRunning && (activity.running || activity.writes > 0)) return false
        if (activity.changingSession) return false
        const nameWrites = activity.nameWrites
        const state = await runtime.request<PiState>('get_state', {}, 10_000, { sourceAction: 'auto-title' })
        // Pi can answer with a snapshot taken just before a manual rename.
        // Recheck locally before sending, with no await between check and send.
        if (
          !state?.sessionFile || canonicalSessionFile(state.sessionFile) !== canonicalSessionFile(file) ||
          state.sessionName || state.isCompacting || (!allowRunning && state.isStreaming) ||
          this.ownerOf(runtime) !== id || activity.stopping || activity.changingSession ||
          (!allowRunning && (activity.running || activity.writes > 0)) ||
          activity.nameWrites !== nameWrites
        ) return false
      }
      // Pi can already be writing the new session before the supervisor
      // updates its file owners. Use the same transition guard as other RPCs.
      await this.request(id, 'set_session_name', { name }, 30_000, { sourceAction: 'session-rename' })
      renamed = true
    } else if (options?.hotOnly) {
      return false
    } else {
      try {
        renamed = await this.withSessionFileMutation(file, () => appendSessionName(file, name, handle, onlyIfUnnamed))
      } catch (error) {
        if (onlyIfUnnamed && error instanceof SessionFileLockError) return false
        throw error
      }
    }
    // A cold rename only appends to the JSONL, and a hot one publishes its name
    // on the runtime stream. Neither re-reads the session list, so push one
    // signal for both: the sidebar and the title bar wear the new name at once.
    if (renamed) this.emit('rename', { file, name })
    return renamed
  }

  async stop(key?: string): Promise<void> {
    if (!key) {
      // Stopping every session is the app's shutdown path. The window can
      // still send IPC while other cleanup completes, so keep admission closed.
      this.shuttingDown = true
      this.cancelStandbyReplenish()
      if (this.queueDrainTimer) {
        clearTimeout(this.queueDrainTimer)
        this.queueDrainTimer = undefined
      }
      const pending = [...this.queued.values()].flat()
      this.queued.clear()
      this.queuedJobCount = 0
      this.queuedPayloadBytes = 0
      for (const job of pending) {
        this.emit('queued', { ownerId: this.canonical(job.key), cwd: job.cwd, queued: false } satisfies RuntimeQueueEvent)
        job.reject(new Error('Pi is shutting down.'))
      }
      try {
        const stopping = [...this.runtimes.keys()].map(id => this.stop(id))
        const starting = [...this.starting.values()]
        const standbys = [
          this.discardStandby(),
          ...[...this.discardingStandbys].map((entry) => entry.done)
        ]
        const results = await Promise.allSettled([...stopping, ...starting, ...standbys])
        const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
        if (failed) throw failed.reason
      } finally {
        const pendingLocks = [...this.acquiringSessionFileLocks.values()].map((entry) => entry.promise)
        if (pendingLocks.length > 0) await Promise.allSettled(pendingLocks)
        this.aliases.clear()
        this.aliasesByTarget.clear()
        this.fileOwners.clear()
        this.sideByParent.clear()
        for (const [file, lock] of this.sessionFileLocks) {
          await this.releaseSessionFileLock(file, lock.ownerId)
        }
      }
      return
    }
    const id = this.canonical(key)
    const runtime = this.runtimes.get(id)
    this.clearWarm(id)
    this.dropQueued(id)
    if (!runtime) {
      // A runtime that already failed to start has no map entry left for a
      // dialog deadline to resolve, so nothing else releases its approval.
      this.approvals.delete(id)
      const pending = this.starting.get(id)
      if (pending) {
        this.cancelledStarts.add(id)
        await pending.catch(() => {})
      }
      return
    }
    const activity = this.activity.get(runtime)!
    if (activity.stopping) {
      if (this.starting.has(id)) {
        this.cancelledStarts.add(id)
        const pendingStart = this.starting.get(id)
        await activity.stopping
        await pendingStart?.catch(() => {})
        return
      }
      return activity.stopping
    }
    const wasBusy = !activity.finalizing && (activity.running || activity.writes > 0)
    const settlementsAtStop = activity.settlements
    const starting = this.starting.get(id)
    const stopped = (async () => {
      try {
        if (wasBusy && runtime.isRunning) {
          try {
            await runtime.request('clear_queue', {}, 1000, { sourceAction: 'shutdown-clear-queue' })
          } catch {
            /* process shutdown below is the fallback */
          }
          if (activity.settlements === settlementsAtStop && runtime.isRunning) {
            try {
              await runtime.request('abort', {}, 7000, { sourceAction: 'shutdown-abort' })
            } catch {
              /* process shutdown below is the fallback */
            }
          }
        }
        await runtime.stop()
        await starting
        // A launch that was still in flight must not resurrect a stopped writer.
        if (runtime.isRunning) await runtime.stop()
        activity.finalizing = true
        await activity.binding?.catch(() => {})
        if (wasBusy && activity.settlements === settlementsAtStop) {
          // The transport was detached before shutdown, so Pi's final event
          // could not arrive (or abort did not settle it). Process exit confirms
          // that this run was stopped.
          this.emit('event', {
            ownerId: activity.ownerId,
            event: { type: 'agent_settled', aborted: true, runtimeStopped: true }
          })
        }
      } finally {
        activity.finalizing = true
        await activity.binding?.catch(() => {})
        const owner = activity.ownerId
        this.clearWarm(owner)
        this.dropQueued(owner)
        this.approvals.delete(owner)
        this.clearPendingDialogs(runtime)
        // Keep the stopping runtime discoverable until its session-file lock
        // is released. Use its current owner because an in-flight state read
        // may have rebound it while shutdown was waiting for Pi to exit.
        await this.releaseFile(owner)
        this.unlinkSide(id)
        this.unlinkSide(owner)
        if (this.runtimes.get(owner) === runtime) this.runtimes.delete(owner)
        activity.stopping = undefined
        await this.release(owner, activity.cwd)
      }
    })()
    activity.stopping = stopped
    return stopped
  }

  stopCwd(cwd: string): Promise<void>
  stopCwd<T>(cwd: string, afterStopped: () => T | Promise<T>): Promise<T>
  async stopCwd<T>(cwd: string, afterStopped?: () => T | Promise<T>): Promise<T | void> {
    const closing = CwdGate.key(cwd)
    this.cancelStandbyReplenish()
    this.stoppingCwds.set(closing, (this.stoppingCwds.get(closing) ?? 0) + 1)
    try {
      const keys = new Set([...this.runtimes.keys()].filter((key) => {
        const runtime = this.runtimes.get(key)
        return runtime?.currentStatus.cwd && this.gate.contains(cwd, runtime.currentStatus.cwd)
      }))
      for (const [key, startingCwd] of this.startingCwds) {
        if (this.gate.contains(cwd, startingCwd)) keys.add(key)
      }
      const standbyStops: Promise<void>[] = []
      if (this.standby && this.gate.contains(cwd, this.standby.cwd)) {
        standbyStops.push(this.discardStandby(this.standby))
      }
      for (const entry of this.discardingStandbys) {
        if (this.gate.contains(cwd, entry.cwd)) standbyStops.push(entry.done)
      }
      // Cancel every waiter before any old writer can exit and dispatch one.
      const results = await Promise.allSettled([...[...keys].map(key => this.stop(key)), ...standbyStops])
      // A failed stop must not reopen the folder while its other runs drain.
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failed) throw failed.reason
      return await afterStopped?.()
    } finally {
      const count = this.stoppingCwds.get(closing) ?? 0
      if (count <= 1) this.stoppingCwds.delete(closing)
      else this.stoppingCwds.set(closing, count - 1)
    }
  }

  /**
   * Pick the runtime that already owns this session file, or reserve it.
   *
   * Two keys for one JSONL — a draft and the path Pi just wrote, or the same
   * path spelled with different slashes — must not start two writers.
   */
  private reserveSession(options: RuntimeEnsureOptions): string {
    const requested = this.canonical(options.sessionKey)
    const file = options.sessionFile
    if (!file) return requested
    const canon = canonicalSessionFile(file)
    const owner = this.fileOwners.get(canon)
    if (owner) {
      const holder = this.canonical(owner)
      if (holder !== requested) this.setAlias(requested, holder)
      return holder
    }
    this.fileOwners.set(canon, requested)
    return requested
  }

  /**
   * Retire an existing non-running or errored runtime before `boot()` replaces
   * it, without awaiting `this.starting` (which is `boot()` itself). Emits
   * `agent_settled(crashed: true)` when a run was active so `activity.running`
   * and `CwdGate` cannot strand on the replacement.
   */
  private async retireStaleRuntime(id: string, runtime: ManagedSessionRuntime): Promise<void> {
    const activity = this.activity.get(runtime)
    if (!activity) {
      await runtime.stop().catch(() => {})
      if (this.runtimes.get(id) === runtime) this.runtimes.delete(id)
      return
    }
    if (activity.stopping) {
      await activity.stopping
      return
    }
    const crashed = !activity.finalizing && (activity.running || activity.writes > 0)
    const settlementsAtRetire = activity.settlements
    activity.running = false
    activity.finalizing = true
    const retiring = (async () => {
      try {
        await runtime.stop().catch(() => {})
        await activity.binding?.catch(() => {})
        if (crashed && activity.settlements === settlementsAtRetire) {
          this.emit('event', {
            ownerId: activity.ownerId,
            event: { type: 'agent_settled', aborted: false, crashed: true }
          })
        }
      } finally {
        const owner = activity.ownerId
        this.clearWarm(owner)
        this.dropQueued(owner)
        this.approvals.delete(owner)
        this.clearPendingDialogs(runtime)
        await this.releaseFile(owner)
        this.unlinkSide(id)
        this.unlinkSide(owner)
        if (this.runtimes.get(owner) === runtime) this.runtimes.delete(owner)
        if (this.runtimes.get(id) === runtime) this.runtimes.delete(id)
        activity.stopping = undefined
        await this.release(owner, activity.cwd)
      }
    })()
    activity.stopping = retiring
    await retiring
  }

  private async boot(
    id: string,
    options: RuntimeEnsureOptions,
    skillScope?: RuntimeSkillScope
  ): Promise<{ ok: boolean; error?: string }> {
    const stale = this.runtimes.get(id)
    if (stale) {
      await this.retireStaleRuntime(id, stale)
      if (this.shuttingDown) {
        await this.releaseFile(id)
        return { ok: false, error: 'Pi is shutting down.' }
      }
      if (this.cancelledStarts.has(id)) {
        await this.releaseFile(id)
        return { ok: false }
      }
      if (options.sessionFile) {
        this.fileOwners.set(canonicalSessionFile(options.sessionFile), id)
      }
    }

    try {
      if (options.sessionFile) {
        await this.acquireSessionFileLock(
          options.sessionFile,
          id,
          () => !this.shuttingDown && !this.cancelledStarts.has(id)
        )
      }
    } catch (error) {
      await this.releaseFile(id)
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }

    // Shutdown may begin while opening the existing session's cross-process
    // lock. Do not launch a new writer after the global stop snapshot.
    if (this.shuttingDown) {
      await this.releaseFile(id)
      return { ok: false, error: 'Pi is shutting down.' }
    }
    if (this.cancelledStarts.has(id)) {
      await this.releaseFile(id)
      return { ok: false }
    }

    const role: SessionRuntimeRole =
      options.role === 'side' || isSideSessionKey(id) || isSideSessionKey(options.sessionFile)
        ? 'side'
        : 'main'
    const parentKey =
      role === 'side' && options.parentSessionKey ? this.canonical(options.parentSessionKey) : undefined
    const runtime = this.factory()
    this.runtimes.set(id, runtime)
    const activity: RuntimeActivity = {
      ownerId: id,
      cwd: options.cwd,
      role,
      parentKey,
      writes: 0,
      running: false,
      settlements: 0,
      nameWrites: 0,
      fresh: !options.sessionFile && id.startsWith('draft:'),
      promptStarts: 0,
      externalContext: false,
      prewarmOnly: options.prewarm === true,
      ...(skillScope
        ? { trustProject: skillScope.trustProject, piPath: skillScope.piPath?.trim() ?? '' }
        : {}),
      lastAccessed: 0
    }
    this.activity.set(runtime, activity)
    if (role === 'side' && parentKey) this.linkSideToParent(id, parentKey)
    this.attach(runtime)
    let started: { ok: boolean; error?: string }
    try {
      started = await runtime.start({
        cwd: options.cwd,
        sessionFile: options.sessionFile,
        role,
        parentSessionKey: parentKey,
        model: options.model,
        thinkingLevel: options.thinkingLevel,
        customInstructions: options.customInstructions,
        defaultAgentMode: options.defaultAgentMode,
        trace: { ...options.trace, sourceAction: options.trace?.sourceAction ?? 'ensure', uiSessionId: id }
      })
    } catch (error) {
      started = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    if (this.activity.get(runtime)?.stopping || this.runtimes.get(id) !== runtime) return { ok: false }
    if (!started.ok) {
      // A dialog asked during startup (an extension's `session_start`
      // question) belongs to the runtime that just failed. Once its map entry
      // is gone the deadline can no longer resolve an owner, so a timed one
      // would strand `approvals` for the rest of the app's life. Take the
      // owner before the deletion: a bind may have moved it to another key.
      const owner = this.ownerOf(runtime) ?? id
      this.approvals.delete(owner)
      this.clearPendingDialogs(runtime)
      await runtime.stop()
      this.runtimes.delete(id)
      this.unlinkSide(id)
      await this.release(id)
      await this.releaseFile(id)
      return started
    }
    const file = runtime.currentStatus.sessionFile
    try {
      // A speculative start owns the file it would write, but it does not
      // rename the draft to that path: nothing is on disk yet, and the reader
      // may never send the prompt this process was warmed for. The bind waits
      // for the first real use (`adoptAnnouncedFile`).
      if (file && file !== id && options.prewarm !== true) await this.bindFile(id, file, true)
      else if (file) this.fileOwners.set(canonicalSessionFile(file), id)
    } catch (error) {
      // Same strand as a failed start: the bind may already have moved the
      // approval (and the map entry) to the announced session file, so the
      // owner is read before the runtime is retired.
      const owner = this.ownerOf(runtime) ?? id
      this.approvals.delete(owner)
      this.clearPendingDialogs(runtime)
      await runtime.stop()
      if (this.runtimes.get(id) === runtime) this.runtimes.delete(id)
      this.unlinkSide(id)
      await this.release(id)
      await this.releaseFile(id)
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    const owner = this.ownerOf(runtime) ?? id
    if (
      this.shuttingDown ||
      activity.stopping ||
      activity.finalizing ||
      this.cancelledStarts.has(id) ||
      !runtime.isRunning ||
      this.runtimes.get(owner) !== runtime
    ) {
      return { ok: false }
    }
    this.touchRuntime(activity)
    this.scheduleWarm(owner)
    return { ok: true }
  }

  private attach(runtime: ManagedSessionRuntime): void {
    runtime.on('event', (event: PiEvent) => {
      const ownerId = this.ownerOf(runtime)
      if (!ownerId) return
      this.note(ownerId, runtime, event)
      this.emit('event', { ownerId, event })
    })
    runtime.on('status', (status: RuntimeStatus, processExited?: boolean) => {
      const ownerId = this.ownerOf(runtime)
      if (!ownerId) return
      const activity = this.activity.get(runtime)!
      if (status.phase === 'error' && activity.writes > 0) {
        // The request that hit the transport error may still be executing in Pi.
        activity.running = true
      }
      if (processExited && !activity.stopping && !activity.finalizing) {
        // A closed RPC transport can still have a live child. Only a confirmed
        // exit retires the runtime and releases its session-file lock.
        const crashed = activity.running || activity.writes > 0
        activity.running = false
        activity.finalizing = true
        this.approvals.delete(ownerId)
        this.clearPendingDialogs(runtime)
        if (crashed) {
          this.emit('event', {
            ownerId,
            event: { type: 'agent_settled', aborted: false, crashed: true }
          })
        }
        void this.stop(ownerId).catch((error) => {
          console.error('[pi-desktop] could not retire an exited Pi process:', error)
        })
      }
      this.emit('status', { ownerId, status })
    })
    runtime.on('stderr', (line: string) => {
      const ownerId = this.ownerOf(runtime)
      if (ownerId) this.emit('stderr', { ownerId, line })
    })
  }

  private ownerOf(runtime: ManagedSessionRuntime): string | undefined {
    const key = this.activity.get(runtime)?.ownerId
    return key && this.runtimes.get(key) === runtime ? key : undefined
  }

  /**
   * Track a blocking dialog so its deadline can release the conversation.
   *
   * A `timeout`-carrying request is answered by Pi itself, without a cancel
   * record. Keeping the id would leave `waitingForInput` true for the rest of
   * the process's life and stop the warm timer from ever retiring it.
   */
  private trackPendingDialog(runtime: ManagedSessionRuntime, request: { id?: string; timeout?: number }): void {
    if (!request.id) return
    const id = request.id
    const pending = this.pendingDialogs.get(runtime) ?? new Set<string>()
    this.pendingDialogs.set(runtime, pending)
    pending.add(id)
    const timeout = request.timeout
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) return
    const deadlines = this.dialogDeadlines.get(runtime) ?? new Map<string, ReturnType<typeof setTimeout>>()
    this.dialogDeadlines.set(runtime, deadlines)
    if (deadlines.has(id)) return
    const timer = setTimeout(() => {
      deadlines.delete(id)
      pending.delete(id)
      if (pending.size > 0) return
      const owner = this.ownerOf(runtime)
      if (!owner) return
      this.approvals.delete(owner)
      // Pi may have finished the run while the dialog ran out: an idle process
      // gets the retirement timer again now that nothing is waiting on it.
      if (this.isRuntimeIdle(owner, runtime) && !this.warmTimers.has(owner)) this.scheduleWarm(owner)
    }, timeout + DIALOG_TIMEOUT_GRACE_MS)
    timer.unref?.()
    deadlines.set(id, timer)
  }

  private dropPendingDialog(runtime: ManagedSessionRuntime, id: string): void {
    this.pendingDialogs.get(runtime)?.delete(id)
    const deadlines = this.dialogDeadlines.get(runtime)
    const timer = deadlines?.get(id)
    if (!timer) return
    clearTimeout(timer)
    deadlines?.delete(id)
  }

  private clearPendingDialogs(runtime: ManagedSessionRuntime): void {
    this.pendingDialogs.delete(runtime)
    const deadlines = this.dialogDeadlines.get(runtime)
    if (!deadlines) return
    for (const timer of deadlines.values()) clearTimeout(timer)
    this.dialogDeadlines.delete(runtime)
  }

  private note(ownerId: string, runtime: ManagedSessionRuntime, event: PiEvent): void {
    const activity = this.activity.get(runtime)!
    if (event.type === 'tool_execution_start' && isExternalToolName(event.toolName)) {
      activity.externalContext = true
    }
    if (event.type === 'extension_ui_request') {
      const req = event as unknown as { method?: string; sessionKey?: string; id?: string; timeout?: number }
      if (!req.sessionKey) req.sessionKey = ownerId
      const method = req.method
      if (method === 'select' || method === 'confirm' || method === 'input' || method === 'editor') {
        this.approvals.add(ownerId)
        this.trackPendingDialog(runtime, req)
      }
    }
    if (event.type === 'agent_settled') {
      activity.running = false
      activity.settlements += 1
      this.touchRuntime(activity)
      this.approvals.delete(ownerId)
      this.clearPendingDialogs(runtime)
      this.releaseFromEvent(ownerId)
      this.scheduleWarm(ownerId)
    } else if (event.type === 'agent_start') {
      activity.running = true
      this.clearWarm(ownerId)
    }
  }

  private async invoke<T>(
    id: string,
    command: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
    trace?: RpcTraceHint
  ): Promise<T> {
    const key = this.canonical(id)
    const runtime = this.runtimes.get(key)
    if (!runtime?.isRunning) {
      throw new Error('Pi is not running for this conversation.')
    }
    return runtime.request<T>(command, payload, timeoutMs, trace)
  }

  private queueHolderInfo(
    cwd: string,
    mode: CwdClaimMode = 'shared',
    excludeOwnerId?: string
  ): Pick<RuntimeQueueEvent, 'holderOwnerId' | 'holderCwd' | 'externalHolder'> {
    const key = CwdGate.key(cwd)
    const local = this.gate.holderInfoResolved(key, mode, excludeOwnerId)
    if (local) {
      return { holderOwnerId: local.ownerId, holderCwd: local.cwd, externalHolder: false }
    }
    const ext = this.interprocessGate?.externalHolderResolved(key, mode)
    if (ext) {
      return { holderCwd: ext.cwd, externalHolder: true }
    }
    if (excludeOwnerId && (this.releasingOwners.get(excludeOwnerId) ?? 0) > 0) {
      return { holderCwd: key, externalHolder: false }
    }
    return this.interprocessGate ? { externalHolder: true } : {}
  }

  private emitQueueWaitersUpdated(jobs: QueuedJob[]): void {
    if (jobs.length === 0) return
    for (let index = 0; index < jobs.length; index += 1) {
      const job = jobs[index]!
      const ownerId = this.canonical(job.key)
      this.emit('queued', {
        ownerId,
        cwd: job.cwd,
        queued: true,
        position: index + 1,
        ...this.queueHolderInfo(job.cwd, 'shared', ownerId)
      } satisfies RuntimeQueueEvent)
    }
  }

  private enqueue<T>(job: Omit<QueuedJob, 'resolve' | 'reject' | 'payloadBytes'>): Promise<T> {
    const cwd = CwdGate.key(job.cwd)
    const list = this.queued.get(cwd) ?? []
    const payloadBytes = estimatePayloadBytes(job.payload)
    if (
      list.length >= MAX_QUEUED_JOBS_PER_CWD ||
      this.queuedJobCount >= MAX_QUEUED_JOBS_TOTAL ||
      this.queuedPayloadBytes + payloadBytes > MAX_QUEUED_PAYLOAD_BYTES_TOTAL
    ) {
      throw new Error('The working-folder queue is full. This request was not sent; wait for the active run or clear queued work.')
    }
    const promise = new Promise<T>((resolve, reject) => {
      list.push({
        ...job,
        payloadBytes,
        resolve: (value) => resolve(value as T),
        reject
      })
    })
    this.queued.set(cwd, list)
    this.queuedJobCount += 1
    this.queuedPayloadBytes += payloadBytes
    const ownerId = this.canonical(job.key)
    this.emit('queued', {
      ownerId,
      cwd: job.cwd,
      queued: true,
      position: list.length,
      ...this.queueHolderInfo(job.cwd, 'shared', ownerId)
    } satisfies RuntimeQueueEvent)
    this.queueDrainDelayMs = CWD_QUEUE_POLL_MIN_MS
    this.scheduleQueueDrain()
    return promise
  }

  private dropQueued(key: string, command?: string): QueuedJob[] {
    const id = this.canonical(key)
    const removed: QueuedJob[] = []
    for (const [cwd, jobs] of this.queued) {
      const kept: QueuedJob[] = []
      let changed = false
      for (const job of jobs) {
        const jobOwner = this.canonical(job.key)
        if (jobOwner === id && (!command || job.command === command)) {
          removed.push(job)
          changed = true
          this.queuedJobCount -= 1
          this.queuedPayloadBytes -= job.payloadBytes
          this.emit('queued', { ownerId: jobOwner, cwd: job.cwd, queued: false } satisfies RuntimeQueueEvent)
          job.resolve({ disposition: 'handled', cancelled: true })
        } else kept.push(job)
      }
      if (kept.length) {
        this.queued.set(cwd, kept)
        if (changed) this.emitQueueWaitersUpdated(kept)
      } else {
        this.queued.delete(cwd)
      }
    }
    if (this.queued.size === 0 && this.queueDrainTimer) {
      clearTimeout(this.queueDrainTimer)
      this.queueDrainTimer = undefined
    }
    return removed
  }

  private hasConflictingRelease(cwdKey: string, mode: CwdClaimMode): boolean {
    for (const entry of this.releasingCwds) {
      if (!CwdGate.overlaps(cwdKey, entry.cwd)) continue
      if (mode === 'exclusive' || entry.mode === 'exclusive') return true
    }
    return false
  }

  private tryClaimCwdSync(
    cwd: string,
    key: string,
    mode: CwdClaimMode = 'shared'
  ):
    | { status: 'acquired' | 'conflict' }
    | { status: 'lock_busy'; id: string; ownerId: string; previousMode: CwdClaimMode | undefined } {
    if (!cwd) return { status: 'acquired' }
    const id = CwdGate.key(cwd)
    const ownerId = this.canonical(key)
    if (
      (this.releasingOwners.get(ownerId) ?? 0) > 0 ||
      this.hasConflictingRelease(id, mode)
    ) {
      return { status: 'conflict' }
    }
    const previousMode = this.gate.modeFor(id, ownerId)
    if (!this.gate.claimResolved(id, ownerId, mode)) return { status: 'conflict' }
    if (!this.interprocessGate) return { status: 'acquired' }
    try {
      const result = this.interprocessGate.tryAcquireResolvedSync(id, ownerId, mode)
      if (result === 'acquired') return { status: 'acquired' }
      if (result === 'lock_busy') return { status: 'lock_busy', id, ownerId, previousMode }
      if (previousMode) this.gate.setKeyMode(id, ownerId, previousMode)
      else this.gate.releaseKey(id, ownerId)
      return { status: 'conflict' }
    } catch (error) {
      if (previousMode) this.gate.setKeyMode(id, ownerId, previousMode)
      else this.gate.releaseKey(id, ownerId)
      throw error
    }
  }

  private async finishClaimCwdAsync(
    pending: { id: string; ownerId: string; previousMode: CwdClaimMode | undefined },
    mode: CwdClaimMode
  ): Promise<boolean> {
    const rollback = () => {
      const currentOwner = this.canonical(pending.ownerId)
      if (pending.previousMode) {
        this.gate.setKeyMode(pending.id, currentOwner, pending.previousMode)
        if (currentOwner !== pending.ownerId) this.gate.setKeyMode(pending.id, pending.ownerId, pending.previousMode)
      } else {
        this.gate.releaseKey(pending.id, currentOwner)
        if (currentOwner !== pending.ownerId) this.gate.releaseKey(pending.id, pending.ownerId)
      }
    }
    try {
      const acquired = await this.interprocessGate!.acquireResolvedAsync(pending.id, this.canonical(pending.ownerId), mode)
      if (acquired) return true
      rollback()
      return false
    } catch (error) {
      rollback()
      throw error
    }
  }

  private claimCwd(cwd: string, key: string, mode: CwdClaimMode = 'shared'): boolean {
    const result = this.tryClaimCwdSync(cwd, key, mode)
    if (result.status === 'acquired') return true
    if (result.status === 'lock_busy') {
      if (result.previousMode) this.gate.setKeyMode(result.id, result.ownerId, result.previousMode)
      else this.gate.releaseKey(result.id, result.ownerId)
    }
    return false
  }

  private async release(key: string, stoppedCwd?: string, retrying = false): Promise<void> {
    const id = this.canonical(key)
    const runtime = this.runtimes.get(id)
    const activity = runtime && this.activity.get(runtime)
    if (activity && (activity.writes > 0 || activity.running || activity.stopping)) return
    const cwd = CwdGate.key(stoppedCwd ?? this.cwdOf(id) ?? '')
    if (!cwd || !this.gate.holds(id)) return
    const currentOwnerId = (): string => activity?.ownerId ?? this.canonical(id)
    this.releasingOwners.set(id, (this.releasingOwners.get(id) ?? 0) + 1)
    if (this.interprocessGate) {
      let markReleased!: () => void
      const released = new Promise<void>((resolve) => { markReleased = resolve })
      const releaseTokens = this.gate.entriesFor(id).map((entry) => ({ ...entry, ownerId: id, done: released }))
      for (const token of releaseTokens) this.releasingCwds.add(token)
      try {
        await this.interprocessGate.releaseOwner(id)
        const reboundId = currentOwnerId()
        if (reboundId !== id) {
          await this.interprocessGate.releaseOwner(reboundId)
        }
      } catch (error) {
        // Keep the lease until it can be removed from disk. Rebinding the
        // lease to a different conversation file also moves its retry.
        const ownerId = currentOwnerId()
        if (!this.cwdReleaseRetries.has(ownerId)) {
          if (!retrying) console.error('[pi-desktop] could not release project directory lock; retrying:', error)
          const retry = { ownerId }
          this.cwdReleaseRetries.set(ownerId, retry)
          setTimeout(() => {
            const owner = retry.ownerId
            if (this.cwdReleaseRetries.get(owner) !== retry) return
            this.cwdReleaseRetries.delete(owner)
            void this.release(owner, cwd, true).then(() => {
              this.pruneIdleRuntimes(this.canonical(owner))
            }).catch((retryError) => {
              console.error('[pi-desktop] could not retry project directory release:', retryError)
            })
          }, CWD_RELEASE_RETRY_MS).unref()
        }
        return
      } finally {
        const resolved = currentOwnerId()
        const releaseKey = this.releasingOwners.has(resolved) ? resolved : id
        const count = this.releasingOwners.get(releaseKey) ?? 0
        if (count <= 1) this.releasingOwners.delete(releaseKey)
        else this.releasingOwners.set(releaseKey, count - 1)
        for (const token of releaseTokens) this.releasingCwds.delete(token)
        markReleased()
      }
    } else {
      const count = this.releasingOwners.get(id) ?? 0
      if (count <= 1) this.releasingOwners.delete(id)
      else this.releasingOwners.set(id, count - 1)
    }
    const ownerId = currentOwnerId()
    if ((this.releasingOwners.get(ownerId) ?? 0) > 0 || (ownerId !== id && (this.releasingOwners.get(id) ?? 0) > 0)) {
      return
    }
    // A continuation or another writer may have become active while the
    // cross-process registry lock was being acquired. Keep the local gate
    // until that writer settles as well.
    if (activity && (activity.writes > 0 || activity.running || activity.stopping)) return
    this.gate.releaseOwner(ownerId)
    if (ownerId !== id) this.gate.releaseOwner(id)
    if (this.shuttingDown) return
    this.queueDrainDelayMs = CWD_QUEUE_POLL_MIN_MS
    void this.drainQueued()
    if (runtime?.isRunning) this.scheduleWarm(ownerId)
  }

  private releaseFromEvent(key: string): void {
    void this.release(key).then(() => {
      this.pruneIdleRuntimes(this.canonical(key))
    }).catch((error) => {
      console.error('[pi-desktop] could not release project activity lock:', error)
    })
  }

  /**
   * Start queued writes as soon as no exclusive working-directory lock blocks
   * them. One pass at a time: two interleaved passes would hand the same prompt
   * to Pi twice.
   *
   * A throw here must not escape: both call sites are `void`-ed timers, and an
   * unhandled rejection quits the app (app-main installs that handler), while
   * the queue itself would be stranded with no timer left to drain it.
   */
  private async drainQueued(): Promise<void> {
    if (this.draining) {
      this.drainAgain = true
      return
    }
    this.draining = true
    try {
      await this.drainOnce()
    } catch (error) {
      console.error('[pi-desktop] queued prompt drain failed:', error)
      this.scheduleQueueDrain()
    } finally {
      this.draining = false
      if (this.drainAgain) {
        this.drainAgain = false
        this.scheduleQueueDrain()
      }
    }
  }

  private async drainOnce(): Promise<void> {
    if (this.shuttingDown || this.cliUpgradeInProgress) return
    let dispatchedAny = false
    for (const [cwd, jobs] of [...this.queued]) {
      while (jobs.length > 0) {
        const next = jobs[0]!
        const owner = this.canonical(next.key)
        const runtime = this.runtimes.get(owner)
        const activity = runtime && this.activity.get(runtime)
        if (!runtime?.isRunning || !activity || activity.stopping) {
          jobs.shift()
          this.queuedJobCount -= 1
          this.queuedPayloadBytes -= next.payloadBytes
          this.emit('queued', { ownerId: owner, cwd: next.cwd, queued: false } satisfies RuntimeQueueEvent)
          next.reject(new Error('Pi is not running for this conversation.'))
          continue
        }
        // Claim BOTH the local gate and the interprocess gate BEFORE dequeuing
        // so cross-process contention preserves strict FIFO order without churn.
        let claimed: boolean
        try {
          claimed = this.claimCwd(next.cwd, owner, 'shared')
        } catch (error) {
          console.error('[pi-desktop] queued prompt could not inspect project lock:', error)
          break
        }
        if (!claimed) break
        jobs.shift()
        this.queuedJobCount -= 1
        this.queuedPayloadBytes -= next.payloadBytes
        dispatchedAny = true
        this.emit('queued', { ownerId: owner, cwd: next.cwd, queued: false } satisfies RuntimeQueueEvent)
        void this.dispatchRequest(next.key, next.command, next.payload, next.timeoutMs, next.trace, next.preflight, true)
          .then(next.resolve, (error) => {
            const currentRuntime = this.runtimes.get(owner)
            const currentActivity = currentRuntime && this.activity.get(currentRuntime)
            if (
              !currentRuntime?.isRunning ||
              !currentActivity ||
              currentActivity.stopping ||
              this.shuttingDown ||
              this.cliUpgradeInProgress
            ) {
              void this.release(owner, next.cwd).catch(() => {})
            }
            next.reject(error)
          })
      }
      if (jobs.length === 0) this.queued.delete(cwd)
      else this.emitQueueWaitersUpdated(jobs)
    }
    if (dispatchedAny) this.queueDrainDelayMs = CWD_QUEUE_POLL_MIN_MS
    this.scheduleQueueDrain()
  }

  private scheduleQueueDrain(): void {
    // Poll whether or not a cross-process registry is configured: a queued
    // prompt is a reader waiting on screen, and the only other thing that
    // drains the queue is someone else's release.
    if (this.shuttingDown || this.queued.size === 0) {
      if (this.queueDrainTimer) clearTimeout(this.queueDrainTimer)
      this.queueDrainTimer = undefined
      return
    }
    if (this.queueDrainTimer) return
    const delay = this.queueDrainDelayMs
    this.queueDrainDelayMs = Math.min(CWD_QUEUE_POLL_MAX_MS, delay * 2)
    this.queueDrainTimer = setTimeout(() => {
      this.queueDrainTimer = undefined
      try {
        void this.drainQueued()
      } catch (error) {
        console.error('[pi-desktop] queued prompt drain failed:', error)
        this.scheduleQueueDrain()
      }
    }, delay)
    // Deliberately not unref'd: this timer only exists while a request is
    // queued, and that caller is awaiting the request's promise. An unref'd
    // poll would let a bare process exit with the queued command unresolved.
  }

  private async rebindFromState(id: string): Promise<string | undefined> {
    const key = this.canonical(id)
    const runtime = this.runtimes.get(key)
    if (!runtime?.isRunning) return
    try {
      const state = await runtime.request<PiState>('get_state', {}, 10_000, { sourceAction: 'bind-file' })
      if (state?.sessionFile && state.sessionFile !== key) await this.bindFile(key, state.sessionFile)
      return state?.sessionFile
    } catch (error) {
      if (error instanceof SessionFileLockError) {
        await this.stop(key)
        throw error
      }
      /* the command already finished; the file can be learned on the next get_state */
    }
  }

  /**
   * Bind a draft to the session file Pi announced, once the reader uses it.
   *
   * A speculative start knows the JSONL path it would write, but nothing exists
   * on disk until the first message. Binding the draft to that path while the
   * process only warms would move the transcript, the composer draft and the
   * sidebar's idea of the conversation onto a file that cannot be listed or
   * reopened — and an unsent prompt would be left behind an unreachable key.
   * The bind therefore waits for the first real use (a send), which is the same
   * moment a cold conversation has always bound: `ensure` without `prewarm`.
   */
  private async adoptAnnouncedFile(
    id: string,
    runtime: ManagedSessionRuntime | undefined
  ): Promise<void> {
    if (!runtime?.isRunning || !id.startsWith('draft:')) return
    const file = runtime.currentStatus.sessionFile
    if (!file || file === id) return
    try {
      await this.bindFile(id, file, true)
    } catch {
      // A file lock that cannot be acquired is reported by the command that
      // needed it; `ensure` is not the place to invent an error the send can
      // explain better.
    }
  }

  private bindFile(from: string, file: string, startup = false): Promise<void> {
    const runtime = this.runtimes.get(from)
    const activity = runtime && this.activity.get(runtime)
    if (!runtime || !activity || from === file || activity.finalizing) return Promise.resolve()
    const previous = activity.binding ?? Promise.resolve()
    const binding = previous.then(
      () => this.bindFileNow(runtime, activity, from, file, startup),
      () => this.bindFileNow(runtime, activity, from, file, startup)
    )
    const tracked = binding.finally(() => {
      if (activity.binding === tracked) activity.binding = undefined
    })
    activity.binding = tracked
    return tracked
  }

  private async bindFileNow(
    runtime: ManagedSessionRuntime,
    activity: RuntimeActivity,
    from: string,
    file: string,
    startup: boolean
  ): Promise<void> {
    if (activity.finalizing || this.ownerOf(runtime) !== from || from === file) return
    await this.acquireSessionFileLock(
      file,
      from,
      () => !this.shuttingDown && !activity.stopping && !activity.finalizing && this.ownerOf(runtime) === from
    )
    if (activity.finalizing || this.ownerOf(runtime) !== from) {
      // Another state read may have rebound this runtime while the lock was
      // being acquired. Do not leave a second map entry or an orphaned lock.
      await this.releaseSessionFileLock(file, from)
      return
    }
    this.runtimes.delete(from)
    this.runtimes.set(file, runtime)
    activity.ownerId = file
    // A fork moves this process, but the original JSONL remains a separate chat.
    // Only drafts and alternate spellings of the same file are aliases.
    for (const alias of [...(this.aliasesByTarget.get(from) ?? [])]) this.setAlias(alias, file)
    const replace = startup && !from.startsWith('draft:') && canonicalSessionFile(from) !== canonicalSessionFile(file)
    const migrateIdentity = replace || from.startsWith('draft:') || canonicalSessionFile(from) === canonicalSessionFile(file)
    if (migrateIdentity) {
      this.setAlias(from, file)
    }
    if (activity.role === 'side') {
      for (const [, set] of this.sideByParent) {
        if (set.delete(from)) set.add(file)
      }
      if (activity.parentKey) {
        activity.parentKey = this.canonical(activity.parentKey)
      }
    } else if (migrateIdentity) {
      const boundSides = this.sideByParent.get(from)
      if (boundSides) {
        this.sideByParent.delete(from)
        const nextSet = this.sideByParent.get(file) ?? new Set<string>()
        for (const sideKey of boundSides) {
          const canonSide = this.canonical(sideKey)
          nextSet.add(canonSide)
          const sideRuntime = this.runtimes.get(canonSide)
          const sideActivity = sideRuntime && this.activity.get(sideRuntime)
          if (sideActivity) sideActivity.parentKey = file
        }
        if (nextSet.size > 0) this.sideByParent.set(file, nextSet)
      }
    }
    this.gate.retarget(from, file)
    this.interprocessGate?.retargetOwner(from, file)
    const releaseRetry = this.cwdReleaseRetries.get(from)
    if (releaseRetry) {
      this.cwdReleaseRetries.delete(from)
      releaseRetry.ownerId = file
      this.cwdReleaseRetries.set(file, releaseRetry)
    }
    const releasingCount = this.releasingOwners.get(from)
    if (releasingCount) {
      this.releasingOwners.delete(from)
      this.releasingOwners.set(file, (this.releasingOwners.get(file) ?? 0) + releasingCount)
    }
    for (const token of this.releasingCwds) {
      if (token.ownerId === from) token.ownerId = file
    }
    if (this.approvals.has(from)) {
      this.approvals.delete(from)
      this.approvals.add(file)
    }
    this.clearWarm(from)
    this.scheduleWarm(file)
    if (migrateIdentity) {
      for (const jobs of this.queued.values()) {
        for (const job of jobs) {
          if (job.key === from) job.key = file
        }
      }
    } else {
      // The original conversation still owns these requests after a branch.
      this.dropQueued(from)
    }
    for (const [locked, owner] of this.fileOwners) {
      if (owner === from) this.fileOwners.delete(locked)
    }
    const fileKey = canonicalSessionFile(file)
    this.fileOwners.set(fileKey, file)
    for (const [locked, sessionLock] of this.sessionFileLocks) {
      if (sessionLock.ownerId !== from) continue
      if (locked === fileKey) sessionLock.ownerId = file
      else await this.releaseSessionFileLock(locked, from)
    }
    this.emit('rekey', { from, to: file, ...(replace ? { replace: true } : {}) })
  }

  private async releaseFile(key: string): Promise<void> {
    const id = this.canonical(key)
    for (const [file, owner] of this.fileOwners) {
      if (owner === id || this.canonical(owner) === id) this.fileOwners.delete(file)
    }
    const inFlight = [...this.acquiringSessionFileLocks.values()]
      .filter((entry) => entry.ownerId === id || this.canonical(entry.ownerId) === id)
      .map((entry) => entry.promise)
    if (inFlight.length > 0) await Promise.allSettled(inFlight)
    const locks = [...this.sessionFileLocks].filter(([, lock]) =>
      lock.ownerId === id || this.canonical(lock.ownerId) === id
    )
    await Promise.all(locks.map(([file, lock]) => this.releaseSessionFileLock(file, lock.ownerId)))
    this.clearAliasesForTarget(id)
  }

  async withSessionFileMutation<T>(file: string, action: () => Promise<T>): Promise<T> {
    const ownerId = `mutation:${randomUUID()}`
    const lock = await this.acquireSessionFileLock(file, ownerId)
    try {
      return await action()
    } finally {
      if (lock) await this.releaseSessionFileLock(canonicalSessionFile(file), ownerId)
    }
  }

  private async acquireSessionFileLock(
    file: string,
    ownerId: string,
    verifyOwner?: () => boolean
  ): Promise<HeldSessionFileLock | undefined> {
    const key = canonicalSessionFile(file)
    const sameOwner = (left: string, right: string) => left === right || this.canonical(left) === this.canonical(right)
    const held = this.sessionFileLocks.get(key)
    if (held) {
      if (sameOwner(held.ownerId, ownerId)) return held
      throw new SessionFileLockError('This conversation is already open in another Pi Desktop process.')
    }
    const inFlight = this.acquiringSessionFileLocks.get(key)
    if (inFlight) {
      if (sameOwner(inFlight.ownerId, ownerId)) {
        const acquired = await inFlight.promise
        if (acquired && verifyOwner && !verifyOwner()) {
          await this.releaseSessionFileLock(key, acquired.ownerId)
          return undefined
        }
        return acquired
      }
      throw new SessionFileLockError('This conversation is already open in another Pi Desktop process.')
    }
    if (!existsSync(file) && (!path.isAbsolute(file) || !existsSync(path.dirname(file)))) return undefined

    const lock: HeldSessionFileLock = { ownerId, release: async () => {} }
    const isMutation = ownerId.startsWith('mutation:')
    const pending = (async (): Promise<HeldSessionFileLock | undefined> => {
      try {
        lock.release = await properLockfile.lock(key, {
          realpath: false,
          retries: 0,
          onCompromised: () => {
            void this.stop(lock.ownerId).catch(() => {})
          }
        })
      } catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code?: unknown }).code)
          : undefined
        if (code === 'ELOCKED') {
          throw new SessionFileLockError('This conversation is already open in another Pi Desktop process.')
        }
        throw new Error(`Could not lock this conversation: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
      }
      const ownerInvalid =
        (!isMutation && (this.shuttingDown || this.cancelledStarts.has(this.canonical(ownerId)))) ||
        (verifyOwner ? !verifyOwner() : false)
      if (ownerInvalid) {
        try {
          await lock.release()
        } catch (error) {
          console.error('[pi-desktop] could not release a session file lock:', error)
        }
        return undefined
      }
      this.sessionFileLocks.set(key, lock)
      return lock
    })()
    const entry = { ownerId, promise: pending }
    this.acquiringSessionFileLocks.set(key, entry)
    try {
      return await pending
    } finally {
      if (this.acquiringSessionFileLocks.get(key) === entry) {
        this.acquiringSessionFileLocks.delete(key)
      }
    }
  }

  private async releaseSessionFileLock(file: string, ownerId?: string): Promise<void> {
    const key = canonicalSessionFile(file)
    const lock = this.sessionFileLocks.get(key)
    if (!lock || (ownerId && lock.ownerId !== ownerId)) return
    try {
      await lock.release()
    } catch (error) {
      console.error('[pi-desktop] could not release a session file lock:', error)
    } finally {
      if (this.sessionFileLocks.get(key) === lock) this.sessionFileLocks.delete(key)
    }
  }

  private cwdOf(key: string): string | undefined {
    const runtime = this.runtimes.get(this.canonical(key))
    return runtime && this.activity.get(runtime)?.cwd
  }

  private canonical(key: string): string {
    const seen = new Set<string>()
    let current = key
    while (this.aliases.has(current) && !seen.has(current)) {
      seen.add(current)
      current = this.aliases.get(current) ?? current
    }
    return current
  }

  private setAlias(alias: string, target: string): void {
    const previous = this.aliases.get(alias)
    if (previous === target) return
    if (previous) {
      const previousAliases = this.aliasesByTarget.get(previous)
      previousAliases?.delete(alias)
      if (previousAliases?.size === 0) this.aliasesByTarget.delete(previous)
    }
    this.aliases.set(alias, target)
    const targetAliases = this.aliasesByTarget.get(target) ?? new Set<string>()
    targetAliases.add(alias)
    this.aliasesByTarget.set(target, targetAliases)
  }

  private clearAliasesForTarget(target: string): void {
    const pending = [target]
    const cleared = new Set<string>()
    while (pending.length > 0) {
      const current = pending.pop()!
      if (cleared.has(current)) continue
      cleared.add(current)
      const aliases = this.aliasesByTarget.get(current)
      this.aliasesByTarget.delete(current)
      if (!aliases) continue
      for (const alias of aliases) {
        if (this.aliases.get(alias) === current) this.aliases.delete(alias)
        pending.push(alias)
      }
    }
  }

  private scheduleWarm(key: string): void {
    this.clearWarm(key)
    const timer = setTimeout(() => {
      // The id may have moved from `draft:…` to a JSONL path since the timer
      // was armed. Follow that alias, and never retire a session that is
      // writing or waiting on the user.
      const id = this.canonical(key)
      this.warmTimers.delete(key)
      if (this.gate.holds(id) || this.approvals.has(id) || [...this.queued.values()].some(jobs => jobs.some(job => this.canonical(job.key) === id))) return
      const runtime = this.runtimes.get(id)
      if (!runtime?.isRunning || this.activity.get(runtime)?.changingSession) return
      void this.stop(id).catch((error) => {
        console.error('[pi-desktop] could not retire an idle Pi process:', error)
      })
    }, WARM_MS)
    timer.unref?.()
    this.warmTimers.set(key, timer)
  }

  private clearWarm(key: string): void {
    const timer = this.warmTimers.get(key)
    if (!timer) return
    clearTimeout(timer)
    this.warmTimers.delete(key)
  }

  private hasQueuedJobs(key: string): boolean {
    const id = this.canonical(key)
    for (const jobs of this.queued.values()) {
      for (const job of jobs) {
        if (this.canonical(job.key) === id) return true
      }
    }
    return false
  }

  private isRuntimeIdle(id: string, runtime: ManagedSessionRuntime): boolean {
    if (!runtime.isRunning) return false
    const activity = this.activity.get(runtime)
    if (!activity) return false
    if (
      activity.running || activity.writes > 0 || activity.stopping ||
      activity.finalizing || activity.binding || activity.changingSession
    ) return false
    const canon = this.canonical(id)
    const owner = this.canonical(activity.ownerId)
    if (this.gate.holds(canon) || this.gate.holds(owner)) return false
    if (this.approvals.has(canon) || this.approvals.has(owner)) return false
    if (this.hasQueuedJobs(canon) || this.hasQueuedJobs(owner)) return false
    return true
  }

  private pruneIdleRuntimes(excludeId?: string): void {
    if (this.shuttingDown || this.cliUpgradeInProgress) return
    const idle: { id: string; lastAccessed: number; prewarmOnly: boolean }[] = []
    const seenRuntimes = new Set<ManagedSessionRuntime>()
    const protectedIds = new Set<string>()
    if (excludeId) {
      protectedIds.add(excludeId)
      protectedIds.add(this.canonical(excludeId))
      for (const peerKey of this.pairedKeysOf(excludeId)) {
        protectedIds.add(peerKey)
      }
    }

    for (const [id, runtime] of this.runtimes) {
      if (seenRuntimes.has(runtime)) continue
      seenRuntimes.add(runtime)
      if (this.isRuntimeIdle(id, runtime)) {
        const activity = this.activity.get(runtime)
        idle.push({
          id,
          lastAccessed: activity?.lastAccessed ?? 0,
          prewarmOnly: Boolean(activity?.prewarmOnly)
        })
      } else {
        for (const peerKey of this.pairedKeysOf(id)) {
          protectedIds.add(peerKey)
        }
      }
    }

    if (idle.length <= MAX_IDLE_RUNTIMES) return

    // Evict speculative prewarmed idle runtimes before user-activated sessions.
    idle.sort((a, b) => {
      if (a.prewarmOnly !== b.prewarmOnly) return a.prewarmOnly ? -1 : 1
      return a.lastAccessed - b.lastAccessed
    })

    const excess = idle.length - MAX_IDLE_RUNTIMES
    let evicted = 0
    for (const candidate of idle) {
      if (evicted >= excess) break
      const canon = this.canonical(candidate.id)
      if (protectedIds.has(candidate.id) || protectedIds.has(canon)) {
        continue
      }
      if (this.starting.has(canon) || this.starting.has(candidate.id)) continue
      evicted++
      void this.stop(candidate.id).catch((error) => {
        console.error('[pi-desktop] could not retire LRU idle Pi process:', error)
      })
    }
  }
}
